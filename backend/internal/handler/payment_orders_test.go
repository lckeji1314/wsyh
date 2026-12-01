package handler

import (
	"bytes"
	"encoding/json"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/auth"
	"yingce/backend/internal/database"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func TestPaymentInvoiceHTTPApplicationIssueAndPrivateDownload(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	for _, user := range []model.User{
		{ID: "invoice-user", Username: "invoice-user", Role: model.UserRoleUser, Status: model.UserStatusActive},
		{ID: "invoice-other", Username: "invoice-other", Role: model.UserRoleUser, Status: model.UserStatusActive},
		{ID: "invoice-admin", Username: "invoice-admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive},
	} {
		if err := db.Create(&user).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&model.AuthSession{ID: user.ID, UserID: user.ID, TokenHash: auth.HashToken("token"), ExpiresAt: time.Now().Add(time.Hour)}).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, order := range []model.PaymentOrder{
		{ID: "invoice-paid", UserID: "invoice-user", ProductName: "积分套餐", ProductKind: model.TopupProductKindCredits, MerchantOrderNo: "invoice-paid", IdempotencyKey: "invoice-paid", Status: model.PaymentOrderCredited, AmountFen: 1000, Currency: "CNY", ChargeAmountFen: 1001, ChargeCurrency: "CNY", CreditsMicrocredits: 110_000_000},
		{ID: "invoice-pending", UserID: "invoice-user", ProductKind: model.TopupProductKindStorage, MerchantOrderNo: "invoice-pending", IdempotencyKey: "invoice-pending", Status: model.PaymentOrderPending, ChargeAmountFen: 1000, ChargeCurrency: "CNY"},
	} {
		if err := db.Create(&order).Error; err != nil {
			t.Fatal(err)
		}
	}
	svc := service.New(repository.New(db), t.TempDir())
	t.Cleanup(func() { _ = svc.Close() })
	previous := runtimeService
	ConfigureRuntime(svc)
	t.Cleanup(func() { ConfigureRuntime(previous) })
	router := gin.New()
	RegisterPaymentInvoiceRoutes(router.Group("/api"), svc)
	call := func(method, path, actor string, body []byte, contentType string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "/api"+path, bytes.NewReader(body))
		if actor != "" {
			req.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: actor + ".token"})
		}
		if contentType != "" {
			req.Header.Set("Content-Type", contentType)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}
	application := map[string]any{"revision": 0, "buyerType": "company", "invoiceType": "special", "title": "示例科技有限公司", "taxNumber": "91310000123456789X", "email": "invoice@example.invalid", "paymentOrderId": "invoice-pending", "chargeAmountFen": 1}
	encode := func(v any) []byte {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	path := "/payments/orders/invoice-paid/invoice"
	for _, check := range []struct {
		method, path, actor string
		status              int
	}{
		{"GET", path, "", 401}, {"GET", path, "invoice-other", 404}, {"GET", "/admin/payments/invoices", "invoice-user", 403},
		{"PUT", "/payments/orders/invoice-pending/invoice", "invoice-user", 409},
	} {
		if w := call(check.method, check.path, check.actor, encode(application), "application/json"); w.Code != check.status {
			t.Fatalf("%s %s: %d %s", check.method, check.path, w.Code, w.Body.String())
		}
	}
	var result struct {
		Data struct{ Invoice model.PaymentInvoiceRequest }
	}
	readInvoice := func(w *httptest.ResponseRecorder) model.PaymentInvoiceRequest {
		if w.Code != 200 {
			t.Fatalf("invoice request: %d %s", w.Code, w.Body.String())
		}
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result.Data.Invoice
	}
	invoice := readInvoice(call("PUT", path, "invoice-user", encode(application), "application/json"))
	if invoice.PaymentOrderID != "invoice-paid" || invoice.Order.ChargeAmountFen != 1001 || invoice.Status != "pending" {
		t.Fatalf("client changed authoritative order: %+v", invoice)
	}
	if w := call("PUT", path, "invoice-user", encode(application), "application/json"); w.Code != 409 {
		t.Fatalf("duplicate application: %d %s", w.Code, w.Body.String())
	}
	adminPath := "/admin/payments/invoices/" + invoice.ID
	invoice = readInvoice(call("PATCH", adminPath, "invoice-admin", encode(map[string]any{"revision": invoice.Revision, "status": "rejected", "rejectionReason": "请核对抬头"}), "application/json"))
	application["revision"] = invoice.Revision
	invoice = readInvoice(call("PUT", path, "invoice-user", encode(application), "application/json"))
	invoice = readInvoice(call("PATCH", adminPath, "invoice-admin", encode(map[string]any{"revision": invoice.Revision, "status": "processing"}), "application/json"))
	application["revision"] = invoice.Revision
	if w := call("PUT", path, "invoice-user", encode(application), "application/json"); w.Code != 409 {
		t.Fatalf("processing application mutable: %d", w.Code)
	}
	var content bytes.Buffer
	form := multipart.NewWriter(&content)
	for k, v := range map[string]string{"revision": fmt.Sprint(invoice.Revision), "invoiceNumber": "01234567890123456789", "invoiceDate": "2026-12-01", "invoiceAmountFen": "1001"} {
		if err := form.WriteField(k, v); err != nil {
			t.Fatal(err)
		}
	}
	part, err := form.CreateFormFile("file", "invoice.pdf")
	if err != nil {
		t.Fatal(err)
	}
	pdf := []byte("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF")
	if _, err = part.Write(pdf); err != nil {
		t.Fatal(err)
	}
	if err = form.Close(); err != nil {
		t.Fatal(err)
	}
	invoice = readInvoice(call("POST", adminPath+"/issue", "invoice-admin", content.Bytes(), form.FormDataContentType()))
	if invoice.Status != "issued" || invoice.InvoiceAmountFen != 1001 {
		t.Fatalf("issue: %+v", invoice)
	}
	w := call("GET", path+"/file", "invoice-user", nil, "")
	if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), pdf) || w.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatalf("private download: %d %s", w.Code, w.Body.String())
	}
	if w := call("GET", path+"/file", "invoice-other", nil, ""); w.Code != 404 {
		t.Fatalf("other user accessed PDF: %d", w.Code)
	}
	invoice = readInvoice(call("POST", adminPath+"/send", "invoice-admin", encode(map[string]any{"revision": invoice.Revision}), "application/json"))
	if invoice.Status != "issued" || invoice.DeliveryStatus != "failed" {
		t.Fatalf("unconfigured email lost issued state: %+v", invoice)
	}
	var count int64
	if err := db.Model(&model.PaymentInvoiceRequest{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("application count=%d %v", count, err)
	}
	var order model.PaymentOrder
	if err := db.First(&order, "id = ?", "invoice-paid").Error; err != nil || order.ChargeAmountFen != 1001 || order.CreditsMicrocredits != 110_000_000 {
		t.Fatalf("invoice changed payment: %+v %v", order, err)
	}
}

func TestPaymentOrdersHTTPScopesAndPaginates(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	for _, record := range []any{
		&model.User{ID: "member", Username: "member", Email: "member@example.invalid", Role: model.UserRoleUser, Status: model.UserStatusActive},
		&model.AuthSession{ID: "session", UserID: "member", TokenHash: auth.HashToken("token"), ExpiresAt: time.Now().Add(time.Hour)},
		&model.TopupProduct{ID: "storage", Name: "Storage", Kind: model.TopupProductKindStorage, Revision: 2, AmountFen: 100, Currency: "CNY", StorageBytes: 1 << 30, Enabled: true},
	} {
		if err := db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	for i, owner := range []string{"member", "member", "other"} {
		id := fmt.Sprintf("order-%d", i)
		order := model.PaymentOrder{ID: id, UserID: owner, IdempotencyKey: id, MerchantOrderNo: id, Status: model.PaymentOrderPending, CreatedAt: time.Unix(int64(i), 0), ExpiresAt: time.Now().Add(time.Hour), CheckoutMode: "qr_code", CheckoutValue: "checkout-" + id}
		if err := db.Create(&order).Error; err != nil {
			t.Fatal(err)
		}
	}
	router := gin.New()
	svc := service.New(repository.New(db), t.TempDir())
	t.Cleanup(func() { _ = svc.Close() })
	previousRuntime := runtimeService
	ConfigureRuntime(svc)
	t.Cleanup(func() { ConfigureRuntime(previousRuntime) })
	RegisterPaymentRoutes(router.Group("/api"), svc)
	call := func(path string, authenticated bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		if authenticated {
			req.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: "session.token"})
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}
	if w := call("/api/payments/orders", false); w.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous: %d %s", w.Code, w.Body.String())
	}
	for _, version := range []string{"", `,"productRevision":1`} {
		req := httptest.NewRequest(http.MethodPost, "/api/payments/orders", strings.NewReader(`{"productId":"storage","providerId":"none","idempotencyKey":"stale"`+version+"}"))
		req.Header.Set("Content-Type", "application/json")
		req.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: "session.token"})
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		var response struct {
			Code   int
			Reason string
		}
		if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil || w.Code != http.StatusConflict || response.Code != http.StatusConflict || response.Reason != "payment_product_changed" {
			t.Fatalf("product revision conflict: %d %s err=%v", w.Code, w.Body.String(), err)
		}
	}
	if w := call("/api/payments/orders?page=invalid", true); w.Code != http.StatusBadRequest {
		t.Fatalf("pagination: %d %s", w.Code, w.Body.String())
	}
	for page, wantID := range []string{"order-1", "order-0", ""} {
		w := call(fmt.Sprintf("/api/payments/orders?page=%d&pageSize=1&userId=other", page+1), true)
		var response struct {
			Code int
			Data struct {
				Orders   []service.PaymentOrderView
				Total    int
				Page     int
				PageSize int
			}
		}
		if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil || w.Code != http.StatusOK || response.Code != 0 || response.Data.Total != 2 || response.Data.Page != page+1 || response.Data.PageSize != 1 {
			t.Fatalf("list: %d %s err=%v", w.Code, w.Body.String(), err)
		}
		if wantID == "" {
			if response.Data.Orders == nil || len(response.Data.Orders) != 0 {
				t.Fatalf("empty page: %+v", response.Data)
			}
		} else if len(response.Data.Orders) != 1 || response.Data.Orders[0].ID != wantID || response.Data.Orders[0].Checkout.Value != "checkout-"+wantID {
			t.Fatalf("own recoverable order: %+v", response.Data)
		}
	}
	if w := call("/api/payments/orders/order-2", true); w.Code != http.StatusNotFound {
		t.Fatalf("foreign checkout: %d %s", w.Code, w.Body.String())
	}
}
