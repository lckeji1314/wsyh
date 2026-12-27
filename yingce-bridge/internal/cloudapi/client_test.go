package cloudapi

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"yingce/bridge/internal/identity"
	"yingce/bridge/internal/protocol"
)

func TestClientAutoRefreshOn401(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubB64 := base64.RawStdEncoding.EncodeToString(pub)
	privB64 := base64.RawStdEncoding.EncodeToString(priv)

	refreshCalled := 0
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/bridge/v1/whoami":
			if r.Header.Get("Authorization") == "Bearer expired-token" {
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 401, "msg": "token expired"})
				return
			}
			if r.Header.Get("Authorization") != "Bearer fresh-token" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{"userId": "u_1", "username": "alice"},
			})
		case "/api/bridge/device-tokens/refresh":
			refreshCalled++
			var req struct {
				DeviceID     string `json:"deviceId"`
				RefreshToken string `json:"refreshToken"`
				Timestamp    int64  `json:"timestamp"`
				Signature    string `json:"signature"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatalf("bad refresh body: %v", err)
			}
			msg := protocol.TokenRefreshMessage(req.DeviceID, protocol.HashToken(req.RefreshToken), req.Timestamp)
			if err := protocol.VerifySignature(pubB64, msg, req.Signature); err != nil {
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 401, "msg": "bad sig"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"accessToken":  "fresh-token",
					"refreshToken": "rotated-refresh-token",
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	store, err := identity.NewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveBinding(&identity.ServerBinding{
		ServerOrigin: srv.URL,
		DeviceID:     "dev_1",
		PublicKey:    pubB64,
		PairedAt:     time.Now().UTC(),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.SaveSecrets(srv.URL, &identity.SecretBundle{
		PrivateKeyB64: privB64,
		AccessToken:   "expired-token",
		RefreshToken:  "initial-refresh-token",
	}); err != nil {
		t.Fatal(err)
	}

	c := New(store)
	var out struct {
		UserID   string `json:"userId"`
		Username string `json:"username"`
	}
	if err := c.DoJSON(context.Background(), http.MethodGet, "/whoami", nil, &out); err != nil {
		t.Fatalf("DoJSON failed after refresh: %v", err)
	}
	if out.Username != "alice" || refreshCalled != 1 {
		t.Fatalf("unexpected out=%#v refreshCalled=%d", out, refreshCalled)
	}
	sec, _, err := store.LoadSecrets(srv.URL)
	if err != nil || sec.AccessToken != "fresh-token" || sec.RefreshToken != "rotated-refresh-token" {
		t.Fatalf("expected rotated secrets persisted, got %#v %v", sec, err)
	}
}

func TestWorkingContextPersistence(t *testing.T) {
	dir := t.TempDir()
	if err := SaveContext(dir, WorkingContext{DefaultCanvasID: "c_1", DefaultDramaID: "d_2"}); err != nil {
		t.Fatal(err)
	}
	if got := ResolveCanvasID(dir, ""); got != "c_1" {
		t.Fatalf("got %q want c_1", got)
	}
	if got := ResolveCanvasID(dir, "c_explicit"); got != "c_explicit" {
		t.Fatalf("got %q want c_explicit", got)
	}
	if got := ResolveDramaID(dir, ""); got != "d_2" {
		t.Fatalf("got %q want d_2", got)
	}
}

func bridgeTestClient(t *testing.T, handler http.HandlerFunc) *Client {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	store, err := identity.NewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveBinding(&identity.ServerBinding{ServerOrigin: srv.URL, DeviceID: "test-device"}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.ClearBinding() })
	if _, err := store.SaveSecrets(srv.URL, &identity.SecretBundle{AccessToken: "test-token"}); err != nil {
		t.Fatal(err)
	}
	return New(store)
}

func TestDramaApprovalAndLookup(t *testing.T) {
	client := bridgeTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if r.Method == http.MethodPost {
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /api/bridge/v1/dramas/quote":
			if len(body) != 1 || body["projectId"] != "d1" {
				t.Errorf("unexpected quote request: %#v", body)
			}
			_, _ = w.Write([]byte(`{"code":0,"data":{"estimate":{"priced":false}}}`))
			return
		case "POST /api/bridge/v1/dramas/requests":
			if body["sourceText"] != "第一集" || body["inputFormat"] != "script" || body["autoStart"] != true ||
				body["maxCredits"] != 0.125 || body["idempotencyKey"] != "create-1" {
				t.Errorf("unexpected create request: %#v", body)
			}
		case "POST /api/bridge/v1/dramas/d1/requests":
			if body["action"] != "retry" || body["scope"] != "videos" || body["maxCredits"] != 5.0 || body["idempotencyKey"] != "retry-001" {
				t.Errorf("unexpected retry request: %#v", body)
			}
		case "GET /api/bridge/v1/operations/op1":
			_, _ = w.Write([]byte(`{"code":0,"data":{"id":"op1","status":"completed","result":{"projectId":"d1"}}}`))
			return
		default:
			t.Errorf("unexpected endpoint: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write([]byte(`{"code":0,"data":{"id":"op1","status":"pending","approvalUrl":"/mcp?work=op1"}}`))
	})
	ctx := t.Context()
	if _, err := client.QuoteDrama(ctx, DramaQuote{ProjectID: "d1"}); err != nil {
		t.Fatal(err)
	}
	op, err := client.CreateDrama(ctx, DramaCreate{Name: "新剧", SourceText: "第一集", InputFormat: "script", AutoStart: true, MaxCredits: 0.125, IdempotencyKey: "create-1"})
	if err != nil || op.Status != "pending" || op.ApprovalURL != "/mcp?work=op1" {
		t.Fatalf("unexpected create receipt: %#v %v", op, err)
	}
	op, err = client.RequestDramaAction(ctx, DramaAction{DramaID: "d1", Action: "retry", Scope: "videos", MaxCredits: 5, IdempotencyKey: "retry-001"})
	if err != nil || op.Status != "pending" {
		t.Fatalf("unexpected retry receipt: %#v %v", op, err)
	}
	op, err = client.GetOperation(ctx, op.ID)
	if err != nil || op.Status != "completed" || string(op.Result) != `{"projectId":"d1"}` {
		t.Fatalf("unexpected operation result: %#v %v", op, err)
	}
}

func TestDramaInvalidArgumentsBeforeRequest(t *testing.T) {
	client := bridgeTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("invalid request reached %s", r.URL.Path)
		w.WriteHeader(http.StatusBadRequest)
	})
	for _, raw := range []string{`{"scope":null}`, `{"scope":" "}`, `{"scope":"video"}`, `{"scope":""}`,
		`{"maxCredits":0}`, `{"maxCredits":null}`, `{"maxCredits":1.000000000000000001}`, `{"maxCredits":9007199254.740992}`} {
		var action DramaAction
		if err := json.Unmarshal([]byte(raw), &action); err == nil {
			t.Errorf("accepted invalid input %s", raw)
		}
	}
	var valid DramaAction
	if err := json.Unmarshal([]byte(`{"scope":"videos","maxCredits":0.000001}`), &valid); err != nil || valid.Scope != "videos" || valid.MaxCredits != 0.000001 {
		t.Fatalf("valid retry parameters failed: %#v %v", valid, err)
	}
	for _, limit := range []DramaCredits{0, -1, 0.0000001} {
		_, err := client.CreateDrama(t.Context(), DramaCreate{Name: "新剧", SourceText: "正文", AutoStart: true, MaxCredits: limit, IdempotencyKey: "create-1"})
		if ExitCodeOf(err) != ExitInvalidArgs {
			t.Errorf("accepted invalid limit %v: %v", limit, err)
		}
	}
	if _, err := client.RequestDramaAction(t.Context(), DramaAction{DramaID: "d1", Action: "start", MaxCredits: 5}); ExitCodeOf(err) != ExitInvalidArgs {
		t.Errorf("accepted missing idempotency key: %v", err)
	}
}

func TestGetTaskWaitAndResult(t *testing.T) {
	var calls atomic.Int32
	client := bridgeTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/api/bridge/v1/tasks/t1" {
			t.Errorf("unexpected endpoint: %s %s", r.Method, r.URL.Path)
		}
		if calls.Add(1) < 3 {
			_, _ = w.Write([]byte(`{"code":0,"data":{"id":"t1","status":"running","progress":30}}`))
			return
		}
		_, _ = w.Write([]byte(`{"code":0,"data":{"id":"t1","status":"succeeded","resultStatus":"partial","text":"剧本","textTruncated":true,"resources":[{"resourceId":"r1","mediaType":"image","mimeType":"image/png"}]}}`))
	})
	query := TaskQuery{TaskID: "t1", Wait: true, Interval: "1s", Timeout: "5s"}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	_, err := client.GetTask(ctx, query, func(TaskResult) { cancel() })
	if !errors.Is(err, context.Canceled) || calls.Load() != 1 {
		t.Fatalf("unexpected cancellation: %v calls=%d", err, calls.Load())
	}
	task, err := client.GetTask(t.Context(), query, nil)
	if err != nil || calls.Load() != 3 || task.Status != "succeeded" || task.ResultStatus != "partial" ||
		task.Text != "剧本" || !task.TextTruncated || len(task.Resources) != 1 || task.Resources[0].ResourceID != "r1" {
		t.Fatalf("unexpected terminal result: %#v %v calls=%d", task, err, calls.Load())
	}
}

func TestConnectorEnvironmentAliases(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("YINGCE_CANVAS_ID", "existing-canvas")
	t.Setenv("YINGCE_DRAMA_ID", "existing-drama")
	t.Setenv("YINGCE_BRIDGE_HOME", dir)
	t.Setenv("CONNECTOR_CANVAS_ID", "")
	t.Setenv("CONNECTOR_DRAMA_ID", "")
	t.Setenv("CONNECTOR_HOME", "")
	if ResolveCanvasID(dir, "") != "existing-canvas" || ResolveDramaID(dir, "") != "existing-drama" || identity.DefaultDir() != dir {
		t.Fatal("existing variable aliases ignored")
	}
	t.Setenv("CONNECTOR_CANVAS_ID", "active-canvas")
	t.Setenv("CONNECTOR_DRAMA_ID", "active-drama")
	newDir := t.TempDir()
	t.Setenv("CONNECTOR_HOME", newDir)
	if ResolveCanvasID(dir, "") != "active-canvas" || ResolveDramaID(dir, "") != "active-drama" || identity.DefaultDir() != newDir {
		t.Fatal("preferred variables ignored")
	}
	if ResolveCanvasID(dir, "explicit") != "explicit" || ResolveDramaID(dir, "explicit") != "explicit" {
		t.Fatal("explicit arguments must win")
	}
}
