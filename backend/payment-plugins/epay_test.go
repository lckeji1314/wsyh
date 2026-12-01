package paymentplugins

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"
)

func TestEpayV1CreateAndVerifyNotification(t *testing.T) {
	const key = "epay-test-key"
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != "/mapi.php" {
			t.Fatalf("request = %s %s", request.Method, request.URL.Path)
		}
		values := mustEpayForm(t, request)
		if values["device"] != "pc" || values["type"] != "alipay" {
			t.Fatalf("form = %#v", values)
		}
		if !epaySafetyEquals(values["sign"], epayMD5Sign(values, key)) {
			t.Fatalf("sign = %#v", values)
		}
		// BOM 前缀应被剥离
		_, _ = writer.Write([]byte("\xEF\xBB\xBF" + `{"code":1,"msg":"ok","trade_no":"EPAY-1","qrcode":"https://pay.example/qr/1"}`))
	}))
	defer server.Close()

	provider := NewEpayProvider(server.Client())
	config := Config{"pid": "1001", "key": key, "gateway": server.URL, "checkoutMode": "qr_code"}
	checkout, err := provider.CreateOrder(context.Background(), config, CreateRequest{
		MerchantOrderNo: "ORDER-1", Description: "充值 10 积分", AmountFen: 100,
		Currency: "CNY", NotifyURL: "https://merchant.example/pay/notify",
	})
	if err != nil {
		t.Fatal(err)
	}
	if checkout.Mode != "qr_code" || checkout.Value != "https://pay.example/qr/1" || checkout.AmountFen != 0 {
		t.Fatalf("checkout = %#v", checkout)
	}

	values := map[string]string{
		"pid": "1001", "trade_no": "EPAY-1", "out_trade_no": "ORDER-1", "type": "alipay",
		"name": "充值 10 积分", "money": "1.00", "trade_status": "TRADE_SUCCESS", "endtime": "2026-09-19 12:01:00",
	}
	values["sign"] = epayMD5Sign(values, key)
	form := url.Values{}
	for name, value := range values {
		form.Set(name, value)
	}
	notification, err := provider.VerifyNotification(context.Background(), config, nil, []byte(form.Encode()))
	if err != nil {
		t.Fatal(err)
	}
	if !notification.Paid || notification.AmountFen != 100 || notification.ProviderTradeNo != "EPAY-1" {
		t.Fatalf("notification = %#v", notification)
	}
}

func TestEpayV1QRCodeCheckoutAmountAcrossRPC(t *testing.T) {
	for _, tc := range []struct {
		name      string
		money     string
		amountFen int64
		invalid   bool
	}{
		{name: "absent"},
		{name: "string", money: `"1.23"`, amountFen: 123},
		{name: "number", money: `1.23`, amountFen: 123},
		{name: "integer", money: `2`, amountFen: 200},
		{name: "one_decimal", money: `"1.2"`, amountFen: 120},
		{name: "smallest", money: `"0.01"`, amountFen: 1},
		{name: "large_exact_number", money: `90071992547409.91`, amountFen: 9007199254740991},
		{name: "maximum", money: `"92233720368547758.07"`, amountFen: 9223372036854775807},
		{name: "empty", money: `""`, invalid: true},
		{name: "null", money: `null`, invalid: true},
		{name: "non_numeric", money: `"invalid"`, invalid: true},
		{name: "boolean", money: `true`, invalid: true},
		{name: "object", money: `{}`, invalid: true},
		{name: "zero", money: `0`, invalid: true},
		{name: "negative", money: `-1`, invalid: true},
		{name: "precision", money: `1.001`, invalid: true},
		{name: "overflow", money: `"92233720368547758.08"`, invalid: true},
		{name: "signed_fraction", money: `"1.-1"`, invalid: true},
		{name: "signed_integer", money: `"+1"`, invalid: true},
		{name: "missing_fraction", money: `"1."`, invalid: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				if values := mustEpayForm(t, request); values["money"] != "1.00" {
					t.Errorf("outgoing amount changed: %q", values["money"])
				}
				body := `{"code":1,"qrcode":"https://pay.example/qr/1"`
				if tc.money != "" {
					body += `,"money":` + tc.money
				}
				_, _ = io.WriteString(writer, body+"}")
			}))
			defer server.Close()
			request, err := json.Marshal(map[string]any{
				"version": rpcVersion, "operation": "create_order",
				"config":  Config{"pid": "1001", "key": "test-key", "gateway": server.URL, "submitMode": "api", "checkoutMode": "qr_code"},
				"request": CreateRequest{MerchantOrderNo: "ORDER-1", AmountFen: 100, Currency: "CNY", NotifyURL: "https://merchant.example/notify"},
			})
			if err != nil {
				t.Fatal(err)
			}
			var output bytes.Buffer
			if err := RunRPC(NewEpayProvider(server.Client()), bytes.NewReader(request), &output); err != nil {
				t.Fatal(err)
			}
			var response struct {
				OK   bool     `json:"ok"`
				Code string   `json:"code"`
				Data Checkout `json:"data"`
			}
			if err := json.Unmarshal(output.Bytes(), &response); err != nil {
				t.Fatal(err)
			}
			if tc.invalid {
				if response.OK || response.Code != "epay_invalid_checkout_amount" {
					t.Fatalf("invalid amount accepted: %+v", response)
				}
				return
			}
			if !response.OK || response.Data.Mode != "qr_code" || response.Data.Value != "https://pay.example/qr/1" || response.Data.AmountFen != tc.amountFen {
				t.Fatalf("checkout = %+v, want amount %d", response, tc.amountFen)
			}
			if bytes.Contains(output.Bytes(), []byte(`"amountFen"`)) != (tc.amountFen != 0) {
				t.Fatalf("optional amount field does not match response: %s", output.String())
			}
		})
	}
}

func TestEpayRedirectCheckoutDoesNotOverrideAmount(t *testing.T) {
	for _, tc := range []struct{ name, mode, body string }{
		{"redirect", "redirect", `{"code":1,"qrcode":"https://pay.example/qr/1","money":"1.23"}`},
		{"qr_falls_back_to_redirect", "qr_code", `{"code":1,"payurl":"https://pay.example/pay/1","money":"1.23"}`},
		{"redirect_ignores_invalid_amount", "redirect", `{"code":1,"payurl":"https://pay.example/pay/1","money":"invalid"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
				_, _ = io.WriteString(writer, tc.body)
			}))
			defer server.Close()
			checkout, err := NewEpayProvider(server.Client()).CreateOrder(context.Background(), Config{"pid": "1001", "key": "test-key", "gateway": server.URL, "submitMode": "api", "checkoutMode": tc.mode}, CreateRequest{
				MerchantOrderNo: "ORDER-1", AmountFen: 100, Currency: "CNY", NotifyURL: "https://merchant.example/notify",
			})
			if err != nil || checkout.Mode != "redirect" || checkout.AmountFen != 0 {
				t.Fatalf("redirect checkout changed: %+v, %v", checkout, err)
			}
		})
	}
}

func TestEpayV1QueryAndLocalClose(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/api.php" || request.URL.Query().Get("act") != "order" {
			t.Fatalf("request = %s %s", request.Method, request.URL.String())
		}
		_, _ = writer.Write([]byte(`{"code":1,"out_trade_no":"ORDER-2","trade_no":"EPAY-2","status":0,"money":"2.00"}`))
	}))
	defer server.Close()

	provider := NewEpayProvider(server.Client())
	config := Config{"pid": "1001", "key": "key", "gateway": server.URL}
	result, err := provider.QueryOrder(context.Background(), config, QueryRequest{MerchantOrderNo: "ORDER-2"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Paid || result.AmountFen != 200 || result.ProviderTradeNo != "EPAY-2" {
		t.Fatalf("result = %#v", result)
	}
	closed, err := provider.CloseOrder(context.Background(), config, CloseRequest{MerchantOrderNo: "ORDER-2"})
	if err != nil {
		t.Fatal(err)
	}
	if !closed.Closed || closed.Paid {
		t.Fatalf("closed = %#v", closed)
	}
}

func TestEpayV2CreateUsesRSASignature(t *testing.T) {
	privateKey, publicKey := testRSAKeyPair(t)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/api/pay/create" {
			t.Fatalf("path = %s", request.URL.Path)
		}
		values := mustEpayForm(t, request)
		if err := rsaSHA256Verify(publicKey, []byte(epayCanonical(values)), values["sign"]); err != nil {
			t.Fatalf("sign: %v", err)
		}
		_, _ = writer.Write([]byte(`{"code":0,"pay_info":"https://pay.example/v2/1","money":"1.23"}`))
	}))
	defer server.Close()

	provider := NewEpayProvider(server.Client())
	config := Config{
		"pid": "1001", "version": "1", "gateway": server.URL, "checkoutMode": "qr_code",
		"privateKey": testPrivatePEM(privateKey), "platformPublicKey": testPublicPEM(&privateKey.PublicKey),
	}
	checkout, err := provider.CreateOrder(context.Background(), config, CreateRequest{
		MerchantOrderNo: "ORDER-V2", AmountFen: 100, Currency: "CNY", NotifyURL: "https://merchant.example/notify",
	})
	if err != nil {
		t.Fatal(err)
	}
	if checkout.Mode != "redirect" || checkout.Value != "https://pay.example/v2/1" || checkout.AmountFen != 0 {
		t.Fatalf("checkout = %#v", checkout)
	}
}

func TestEpayRejectsUnsafeGatewayAndMissingBills(t *testing.T) {
	provider := NewEpayProvider(http.DefaultClient)
	if err := provider.ValidateConfig(Config{"pid": "1001", "key": "key", "gateway": "https://user:pass@example.invalid"}); err == nil {
		t.Fatal("expected unsafe gateway error")
	}
	_, err := provider.DownloadTradeBill(context.Background(), Config{}, time.Now())
	if !errors.Is(err, ErrTradeBillNotFound) {
		t.Fatalf("error = %v", err)
	}
	if isEpayURL("javascript:alert(1)") || !isEpayURL("weixin://dl/business/?t=1") {
		t.Fatal("isEpayURL scheme rules mismatch")
	}
}

func mustEpayForm(t *testing.T, request *http.Request) map[string]string {
	t.Helper()
	body, err := io.ReadAll(request.Body)
	if err != nil {
		t.Fatal(err)
	}
	form, err := url.ParseQuery(string(body))
	if err != nil {
		t.Fatal(err)
	}
	values := make(map[string]string, len(form))
	for name, items := range form {
		if len(items) > 0 {
			values[name] = items[0]
		}
	}
	return values
}
