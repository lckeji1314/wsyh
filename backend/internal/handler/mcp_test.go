package handler

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"gorm.io/gorm"
	"yingce/backend/internal/auth"
	"yingce/backend/internal/database"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/service"
)

func TestMCPInstallationPromptExchangePolicyAndIP(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := database.Open(database.Config{Driver: "sqlite", DSN: ":memory:"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err = database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.User{ID: "install-user", Username: "install-user", Role: model.UserRoleUser, Status: model.UserStatusActive},
		&model.AuthSession{ID: "install-session", UserID: "install-user", TokenHash: auth.HashToken("test-cookie"), ExpiresAt: time.Now().Add(time.Hour)},
	} {
		if err = db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	dataDir := t.TempDir()
	// Avoid the Windows hard-link publishing path in unrelated settings setup.
	if err = os.WriteFile(filepath.Join(dataDir, ".settings-key"), []byte(strings.Repeat("k", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	svc := service.New(repository.New(db), dataDir)
	t.Cleanup(func() { _ = svc.Close() })
	usage, err := svc.AccountFileStorageUsage("install-user")
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Create(&model.Resource{ID: "install-over-capacity", UserID: "install-user", ObjectKey: "install-over-capacity", Status: model.ResourceStatusReady, Size: usage.TotalBytes + 1}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err = repository.New(db).MarkUserStorageOverLimit("install-user", time.Now().Add(-8*24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if usage, err = svc.AccountFileStorageUsage("install-user"); err != nil || !usage.ReadOnly {
		t.Fatalf("installation fixture did not enter storage read-only state: usage=%#v err=%v", usage, err)
	}
	previous := runtimeService
	ConfigureRuntime(svc)
	t.Cleanup(func() { ConfigureRuntime(previous) })
	router := gin.New()
	api := router.Group("/api")
	api.Use(StorageReadOnlyGuard(svc))
	RegisterMCPServerRoutes(api, svc)
	request := func(method, path string, body any, bearer, ip string, cookie bool, want int) *httptest.ResponseRecorder {
		t.Helper()
		encoded, _ := json.Marshal(body)
		req := httptest.NewRequest(method, "https://canvas.example.com"+path, strings.NewReader(string(encoded)))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if ip != "" {
			req.Header.Set("X-Visitor-IP", ip)
		}
		if cookie {
			req.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: "install-session.test-cookie"})
		}
		out := httptest.NewRecorder()
		router.ServeHTTP(out, req)
		if out.Code != want {
			t.Fatalf("%s %s: status %d want %d", method, path, out.Code, want)
		}
		return out
	}
	decode := func(out *httptest.ResponseRecorder, value any) {
		t.Helper()
		var envelope struct {
			Data json.RawMessage `json:"data"`
		}
		if err := json.Unmarshal(out.Body.Bytes(), &envelope); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(envelope.Data, value); err != nil {
			t.Fatal(err)
		}
	}
	var created service.MCPAccessTokenCreated
	decode(request("POST", "/api/mcp-access/tokens", map[string]any{"name": "Automatic Agent", "scopes": []string{"read", "write", "skills"}, "canvasIds": []string{}, "allowedIPs": []string{"203.0.113.0/24", "2001:db8::/32"}, "expiresInDays": 30}, "", "", true, 200), &created)
	if !strings.HasPrefix(created.Token, "wsyh_mcp_") || created.AccessToken.Revision != 1 {
		t.Fatal("new token prefix/revision missing")
	}
	if _, err := svc.AuthenticateMCPAccessToken(created.Token, "203.0.113.22"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.AuthenticateMCPAccessToken(created.Token, "2001:db8::42"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.AuthenticateMCPAccessToken(created.Token); err == nil {
		t.Fatal("IP restriction accepted missing source")
	}
	if _, err := svc.AuthenticateMCPAccessToken(strings.Replace(created.Token, "wsyh_mcp_", "yc_mcp_", 1), "203.0.113.22"); err == nil {
		t.Fatal("legacy prefix accepted")
	}
	request("POST", "/api/mcp", map[string]any{}, created.Token, "198.51.100.2", false, 403)
	var network struct {
		VisitorIP  string `json:"visitorIP"`
		Recognized bool   `json:"recognized"`
	}
	decode(request("GET", "/api/mcp-access/network", nil, "", "::ffff:203.0.113.22", true, 200), &network)
	if network.VisitorIP != "203.0.113.22" || !network.Recognized {
		t.Fatal("trusted IP normalization failed")
	}
	installInput := map[string]any{"tokenId": created.AccessToken.ID, "expectedRevision": 1, "endpoint": "https://canvas.example.com/api/mcp"}
	var installation service.MCPInstallationCreated
	decode(request("POST", "/api/mcp-access/installations", installInput, "", "", true, 200), &installation)
	if installation.Status != "pending" || installation.GuideSHA256 == "" || strings.Contains(installation.Prompt, created.Token) {
		t.Fatal("invalid installation receipt")
	}
	ticket := regexp.MustCompile(`wsyh_setup_[A-Za-z0-9_-]{43}`).FindString(installation.Prompt)
	if ticket == "" || strings.Contains(installation.GuideURL, ticket) {
		t.Fatal("ticket missing or leaked into URL")
	}
	guide := request("GET", "/api/mcp-install/guide/"+installation.GuideSHA256+".md", nil, "", "", false, 200)
	if fmt.Sprintf("%x", sha256.Sum256(guide.Body.Bytes())) != installation.GuideSHA256 {
		t.Fatal("guide digest mismatch")
	}
	request("GET", "/api/mcp-install/guide/"+strings.Repeat("0", 64)+".md", nil, "", "", false, 404)
	claim := map[string]any{"claimId": "claim-stable-00000000000001", "clientName": "Codex", "guideSHA256": installation.GuideSHA256}
	request("POST", "/api/mcp-install/redeem", claim, ticket, "198.51.100.1", false, 403)
	badClaim := map[string]any{"claimId": "claim-stable-00000000000001", "clientName": "Codex", "guideSHA256": strings.Repeat("0", 64)}
	request("POST", "/api/mcp-install/redeem", badClaim, ticket, "203.0.113.22", false, 400)
	var credential service.MCPInstallationCredential
	decode(request("POST", "/api/mcp-install/redeem", claim, ticket, "203.0.113.22", true, 200), &credential)
	if !strings.HasPrefix(credential.Credential, "wsyh_mcp_") || credential.Credential == created.Token || credential.Endpoint != installInput["endpoint"] {
		t.Fatal("invalid client credential")
	}
	var replay service.MCPInstallationCredential
	decode(request("POST", "/api/mcp-install/redeem", claim, ticket, "203.0.113.22", false, 200), &replay)
	if replay.Credential != credential.Credential || replay.CredentialID != credential.CredentialID {
		t.Fatal("retry created another credential")
	}
	claim["claimId"] = "claim-second-00000000000002"
	request("POST", "/api/mcp-install/redeem", claim, ticket, "203.0.113.22", false, 409)
	var status service.MCPInstallationView
	decode(request("GET", "/api/mcp-access/installations/"+installation.ID, nil, "", "", true, 200), &status)
	if status.Status != "claimed" {
		t.Fatal("claim misreported as connected")
	}
	principal, err := svc.AuthenticateMCPAccessToken(credential.Credential, "203.0.113.22")
	if err != nil {
		t.Fatal(err)
	}
	initialize := map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{"protocolVersion": "2025-03-26", "capabilities": map[string]any{}, "clientInfo": map[string]any{"name": "storage-readonly-test", "version": "1"}}}
	request("POST", "/api/mcp", initialize, credential.Credential, "203.0.113.22", true, 200)
	if _, err := svc.MCPCallTool(context.Background(), principal, "capabilities_get", json.RawMessage(`{}`)); err != nil {
		t.Fatalf("storage read-only state blocked MCP reads: %v", err)
	}
	_, writeErr := svc.MCPCallTool(context.Background(), principal, "canvas_create", json.RawMessage(`{"title":"Blocked canvas","idempotencyKey":"storage-readonly-create"}`))
	var storageErr *service.AppError
	if !errors.As(writeErr, &storageErr) || storageErr.Reason != kernel.ReasonStorageReadOnly {
		t.Fatalf("MCP write bypassed storage read-only state: %v", writeErr)
	}
	decode(request("GET", "/api/mcp-access/installations/"+installation.ID, nil, "", "", true, 200), &status)
	if status.Status != "claimed" {
		t.Fatal("authentication alone marked connection success")
	}
	if err := svc.MarkMCPInstallationConnected(principal); err != nil {
		t.Fatal(err)
	}
	decode(request("GET", "/api/mcp-access/installations/"+installation.ID, nil, "", "", true, 200), &status)
	if status.Status != "connected" || status.ConnectedAt == nil {
		t.Fatal("verified client not marked connected")
	}
	var stored model.MCPClientCredential
	if err = db.First(&stored, "id = ?", credential.CredentialID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.TokenHash != auth.HashToken(credential.Credential) {
		t.Fatal("client credential not hash-only")
	}
	var grant model.MCPInstallGrant
	if err = db.First(&grant, "id = ?", installation.ID).Error; err != nil {
		t.Fatal(err)
	}
	if grant.TicketHash != auth.HashToken(ticket) || strings.Contains(grant.CredentialCiphertext, credential.Credential) {
		t.Fatal("install secret not protected")
	}
	update := map[string]any{"name": "Edited authorization", "scopes": []string{"read", "skills"}, "canvasIds": []string{}, "allowedIPs": []string{"2001:db8::/32"}, "expiresAt": time.Now().Add(48 * time.Hour).UTC(), "expectedRevision": 1}
	var edited service.MCPAccessTokenView
	decode(request("PATCH", "/api/mcp-access/tokens/"+created.AccessToken.ID, update, "", "", true, 200), &edited)
	if edited.Revision != 2 || edited.Name != "Edited authorization" {
		t.Fatal("authorization edit failed")
	}
	request("PATCH", "/api/mcp-access/tokens/"+created.AccessToken.ID, update, "", "", true, 409)
	if err = svc.ValidateMCPAccessPrincipal(principal); err == nil {
		t.Fatal("stale principal retained old permissions")
	}
	if _, err = svc.AuthenticateMCPAccessToken(credential.Credential, "203.0.113.22"); err == nil {
		t.Fatal("new IP restriction not enforced")
	}
	latest, err := svc.AuthenticateMCPAccessToken(credential.Credential, "2001:db8::a")
	if err != nil {
		t.Fatal(err)
	}
	if latest.HasScope("write") {
		t.Fatal("removed permission remained effective")
	}
	decode(request("GET", "/api/mcp-access/installations/"+installation.ID, nil, "", "", true, 200), &status)
	if status.Status != "invalidated" {
		t.Fatal("edited authorization did not invalidate prior install receipt")
	}
	request("POST", "/api/mcp-install/redeem", map[string]any{"claimId": "claim-stable-00000000000001", "clientName": "Codex", "guideSHA256": installation.GuideSHA256}, ticket, "2001:db8::a", false, 409)
	installInput["expectedRevision"] = 2
	installInput["endpoint"] = "https://other.example.com/api/mcp"
	request("POST", "/api/mcp-access/installations", installInput, "", "", true, 400)
	installInput["endpoint"] = "https://canvas.example.com/api/mcp"
	var expiring service.MCPInstallationCreated
	decode(request("POST", "/api/mcp-access/installations", installInput, "", "", true, 200), &expiring)
	expiredTicket := regexp.MustCompile(`wsyh_setup_[A-Za-z0-9_-]{43}`).FindString(expiring.Prompt)
	if err = db.Model(&model.MCPInstallGrant{}).Where("id = ?", expiring.ID).UpdateColumn("expires_at", time.Now().UTC().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	request("POST", "/api/mcp-install/redeem", map[string]any{"claimId": "claim-expired-000000000001", "clientName": "Codex", "guideSHA256": expiring.GuideSHA256}, expiredTicket, "2001:db8::a", false, 401)
	if err = db.Model(&model.MCPInstallGrant{}).Where("id = ?", installation.ID).UpdateColumn("expires_at", time.Now().UTC().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	if err = repository.New(db).CleanupMCPInstallGrants(time.Now().UTC(), 100); err != nil {
		t.Fatal(err)
	}
	grant = model.MCPInstallGrant{}
	if err = db.First(&grant, "id = ?", installation.ID).Error; err != nil {
		t.Fatal(err)
	}
	if grant.CredentialCiphertext != "" {
		var remaining int64
		db.Model(&model.MCPInstallGrant{}).Where("id = ? AND expires_at <= ? AND credential_ciphertext <> ''", installation.ID, time.Now().UTC()).Count(&remaining)
		t.Fatalf("expired encrypted delivery not cleared (matching rows=%d expires=%s)", remaining, grant.ExpiresAt.UTC().Format(time.RFC3339Nano))
	}
	if _, err = svc.AuthenticateMCPAccessToken(credential.Credential, "2001:db8::a"); err != nil {
		t.Fatal("ticket expiry revoked client credential")
	}
	listed := request("GET", "/api/mcp-access/tokens", nil, "", "", true, 200)
	for _, secret := range []string{ticket, credential.Credential, created.Token, stored.TokenHash} {
		if strings.Contains(listed.Body.String(), secret) {
			t.Fatal("list disclosed credential")
		}
	}
	request("DELETE", "/api/mcp-access/tokens/"+created.AccessToken.ID, nil, "", "", true, 200)
	if _, err = svc.AuthenticateMCPAccessToken(credential.Credential, "2001:db8::a"); err == nil {
		t.Fatal("parent revocation did not revoke child")
	}
}

func TestMCPHTTPAuthenticationOwnershipAndSecretEnvelope(t *testing.T) {
	gin.SetMode(gin.TestMode)
	t.Setenv("CANVAS_MCP_ALLOWED_PRIVATE_HOSTS", "127.0.0.1")
	db, err := database.Open(database.Config{Driver: "sqlite", DSN: ":memory:"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	for _, item := range []any{
		&model.User{ID: "mcp-user", Username: "mcp-user", Role: model.UserRoleUser, Status: model.UserStatusActive},
		&model.User{ID: "mcp-admin", Username: "mcp-admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive},
		&model.AuthSession{ID: "mcp-user-session", UserID: "mcp-user", TokenHash: auth.HashToken("http-test"), ExpiresAt: time.Now().Add(time.Hour)},
		&model.AuthSession{ID: "mcp-admin-session", UserID: "mcp-admin", TokenHash: auth.HashToken("http-test"), ExpiresAt: time.Now().Add(time.Hour)},
		&model.MCPConnection{ID: "foreign", UserID: "other", Scope: "user", Name: "另一用户", Transport: "streamable_http", ServerURL: "http://127.0.0.1/mcp", ToolsJSON: "[]", AllowedToolsJSON: "[]"},
	} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	dataDir := t.TempDir()
	if err = os.WriteFile(filepath.Join(dataDir, ".settings-key"), []byte(strings.Repeat("k", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	svc := service.New(repository.New(db), dataDir)
	t.Cleanup(func() { _ = svc.Close() })
	previous := runtimeService
	ConfigureRuntime(svc)
	t.Cleanup(func() { ConfigureRuntime(previous) })
	router := gin.New()
	RegisterMCPRoutes(router.Group("/api"), svc)
	request := func(method, path, body, session string, wantStatus int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		if session != "" {
			r.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: session + ".http-test"})
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != wantStatus {
			t.Fatalf("%s %s: got %d, want %d: %s", method, path, w.Code, wantStatus, w.Body.String())
		}
		var envelope struct {
			Code int `json:"code"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &envelope); err != nil || ((wantStatus < 400) != (envelope.Code == 0)) {
			t.Fatalf("HTTP and business status disagree: %s", w.Body.String())
		}
		return w
	}
	valid := `{"name":"个人连接","transport":"streamable_http","serverUrl":"http://127.0.0.1/mcp","parameters":{}}`
	for _, tc := range []struct {
		method, path, body, session string
		status                      int
	}{
		{"GET", "/api/agent/mcp/catalog", "", "", 401},
		{"GET", "/api/agent/mcp/connections", "", "mcp-user-session", 200},
		{"GET", "/api/admin/mcp/connections", "", "mcp-user-session", 403},
		{"POST", "/api/admin/mcp/connections", valid, "mcp-user-session", 403},
		{"PUT", "/api/agent/mcp/connections/foreign", valid, "mcp-user-session", 404},
		{"DELETE", "/api/agent/mcp/connections/foreign", "", "mcp-user-session", 404},
		{"POST", "/api/agent/mcp/connections/foreign/test", "", "mcp-user-session", 404},
		{"POST", "/api/agent/mcp/connections", strings.TrimSuffix(valid, "}") + `,"userId":"other"}`, "mcp-user-session", 400},
		{"POST", "/api/agent/mcp/connections", strings.TrimSuffix(valid, "}") + `,"command":"arbitrary-process"}`, "mcp-user-session", 400},
		{"POST", "/api/agent/mcp/connections", strings.TrimSuffix(valid, "}") + `,"enabled":true}`, "mcp-user-session", 400},
	} {
		request(tc.method, tc.path, tc.body, tc.session, tc.status)
	}
	credential := "http-test-" + strings.Repeat("z", 24)
	body, _ := json.Marshal(map[string]any{"name": "个人连接", "transport": "streamable_http", "serverUrl": "http://127.0.0.1/mcp", "parameters": map[string]string{"token": credential}})
	w := request("POST", "/api/agent/mcp/connections", string(body), "mcp-user-session", 200)
	if strings.Contains(w.Body.String(), credential) {
		t.Fatal("creation response disclosed the secret parameter")
	}
	var saved struct {
		Data service.MCPConnectionView `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &saved); err != nil || saved.Data.ID == "" || saved.Data.Scope != "user" || len(saved.Data.ConfiguredSecrets) != 1 {
		t.Fatalf("invalid connection response: %s", w.Body.String())
	}
	var stored model.MCPConnection
	if err := db.Where("id = ?", saved.Data.ID).First(&stored).Error; err != nil || stored.UserID != "mcp-user" || strings.Contains(stored.ParametersCiphertext, credential) {
		t.Fatalf("connection owner/encryption invariant failed: owner=%q err=%v", stored.UserID, err)
	}
	request("DELETE", "/api/agent/mcp/connections/"+saved.Data.ID, "", "mcp-user-session", 200)
	request("GET", "/api/admin/mcp/connections", "", "mcp-admin-session", 200)
}

type mcpServerTestTransport struct{ token string }

func (t mcpServerTestTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	copy := req.Clone(req.Context())
	copy.Header = req.Header.Clone()
	copy.Header.Set("Authorization", "Bearer "+t.token)
	return http.DefaultTransport.RoundTrip(copy)
}

type mcpServerFixture struct {
	t       *testing.T
	db      *gorm.DB
	svc     *service.Service
	ctx     context.Context
	cookie  string
	request func(method, target, body, token, session string, status int) *httptest.ResponseRecorder
	connect func(string) *mcp.ClientSession
	call    func(*mcp.ClientSession, string, any) map[string]any
	fails   func(*mcp.ClientSession, string, any, bool)
}

func newMCPServerFixture(t *testing.T) *mcpServerFixture {
	t.Helper()
	gin.SetMode(gin.TestMode)
	db, err := database.Open(database.Config{Driver: "sqlite", DSN: ":memory:"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	for _, user := range []model.User{
		{ID: "mcp-external-user", Username: "mcp-external-user", Role: model.UserRoleUser, Status: model.UserStatusActive},
		{ID: "mcp-external-other", Username: "mcp-external-other", Role: model.UserRoleUser, Status: model.UserStatusActive},
		{ID: "mcp-external-admin", Username: "mcp-external-admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive},
	} {
		if err := db.Create(&user).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Create(&model.AuthSession{ID: "mcp-external-session", UserID: "mcp-external-user", TokenHash: auth.HashToken("cookie-only-test"), ExpiresAt: time.Now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	svc := service.New(repository.New(db), t.TempDir())
	t.Cleanup(func() { _ = svc.Close() })
	previous := runtimeService
	ConfigureRuntime(svc)
	t.Cleanup(func() { ConfigureRuntime(previous) })
	router := gin.New()
	RegisterMCPServerRoutes(router.Group("/api"), svc)
	RegisterEcommerceRoutes(router.Group("/api"), svc)
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	cookie := "mcp-external-session.cookie-only-test"
	request := func(method, target, body, token, session string, status int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, target, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if session != "" {
			req.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: session})
		}
		out := httptest.NewRecorder()
		router.ServeHTTP(out, req)
		if out.Code != status {
			t.Fatalf("%s %s status=%d, want %d: %s", method, target, out.Code, status, out.Body.String())
		}
		return out
	}
	var credentials []string
	connect := func(raw string) *mcp.ClientSession {
		t.Helper()
		client := mcp.NewClient(&mcp.Implementation{Name: "yingce-mcp-test", Version: "1"}, nil)
		session, err := client.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: server.URL + "/api/mcp", HTTPClient: &http.Client{Transport: mcpServerTestTransport{token: raw}}, MaxRetries: -1, DisableStandaloneSSE: true}, nil)
		if err != nil {
			t.Fatal(err)
		}
		credentials = append(credentials, raw, auth.HashToken(raw))
		t.Cleanup(func() { _ = session.Close() })
		return session
	}
	call := func(session *mcp.ClientSession, name string, args any) map[string]any {
		t.Helper()
		result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
		if err != nil {
			t.Fatalf("tool %s: %v", name, err)
		}
		if result.IsError {
			payload, _ := json.Marshal(result)
			t.Fatalf("tool %s failed: %s", name, payload)
		}
		payload, err := json.Marshal(result.StructuredContent)
		if err != nil {
			t.Fatal(err)
		}
		if slices.ContainsFunc(credentials, func(secret string) bool { return strings.Contains(string(payload), secret) }) {
			t.Fatal("tool response disclosed authentication data")
		}
		var value map[string]any
		if err := json.Unmarshal(payload, &value); err != nil {
			t.Fatalf("tool %s returned non-object structured content: %s", name, payload)
		}
		return value
	}
	fails := func(session *mcp.ClientSession, name string, args any, requireToolError bool) {
		t.Helper()
		result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
		if requireToolError && (err != nil || result == nil || !result.IsError) {
			t.Fatalf("tool %s should return an MCP isError result; result=%v err=%v", name, result, err)
		}
		if err == nil && (result == nil || !result.IsError) {
			t.Fatalf("tool %s unexpectedly accepted forbidden input", name)
		}
		if result != nil {
			payload, _ := json.Marshal(result)
			if slices.ContainsFunc(credentials, func(secret string) bool { return strings.Contains(string(payload), secret) }) {
				t.Fatal("error result disclosed authentication data")
			}
		}
	}
	return &mcpServerFixture{t: t, db: db, svc: svc, ctx: ctx, cookie: cookie, request: request, connect: connect, call: call, fails: fails}
}

func TestMCPServerDirectToolsAuthenticationAndIdempotency(t *testing.T) {
	f := newMCPServerFixture(t)
	db, svc, ctx, cookie := f.db, f.svc, f.ctx, f.cookie
	request, connect, call, fails := f.request, f.connect, f.call, f.fails
	request(http.MethodPost, "/api/mcp", `{}`, "", "", http.StatusUnauthorized)
	request(http.MethodPost, "/api/mcp", `{}`, "", cookie, http.StatusUnauthorized)
	request(http.MethodPost, "/api/mcp", `{}`, "invalid-test-token", cookie, http.StatusUnauthorized)
	request(http.MethodGet, "/api/mcp-access/tokens", "", "invalid-test-token", "", http.StatusUnauthorized)
	request(http.MethodPost, "/api/mcp-access/tokens", `{"name":"Invalid","scopes":[],"expiresInDays":7}`, "", cookie, http.StatusBadRequest)
	request(http.MethodPost, "/api/mcp-access/tokens", `{"name":"Invalid","scopes":["read"],"expiresInDays":0}`, "", cookie, http.StatusBadRequest)
	request(http.MethodPost, "/api/mcp-access/tokens", `{"name":"Invalid","scopes":["read"],"expiresInDays":366}`, "", cookie, http.StatusBadRequest)
	request(http.MethodPost, "/api/mcp-access/tokens", `{"name":"Invalid","scopes":["read"],"expiresInDays":7,"userId":"mcp-external-other"}`, "", cookie, http.StatusBadRequest)
	preview := request(http.MethodPost, "/api/mcp-access/capabilities/preview", `{"scopes":["read","write","resources"],"restricted":true}`, "", cookie, http.StatusOK)
	if !strings.Contains(preview.Body.String(), `"name":"canvas_apply_ops"`) || strings.Contains(preview.Body.String(), `"name":"resource_list"`) || strings.Contains(preview.Body.String(), `"name":"canvas_create"`) {
		t.Fatal("restricted preview drifted from tool discovery")
	}
	request(http.MethodPost, "/api/mcp-access/capabilities/preview", `{"scopes":["bad"]}`, "", cookie, http.StatusBadRequest)
	createdResponse := request(http.MethodPost, "/api/mcp-access/tokens", `{"name":"External test","scopes":["read","write","skills","resources"],"canvasIds":[],"expiresInDays":7}`, "", cookie, http.StatusOK)
	var created struct {
		Data service.MCPAccessTokenCreated `json:"data"`
	}
	if err := json.Unmarshal(createdResponse.Body.Bytes(), &created); err != nil || created.Data.Token == "" || created.Data.AccessToken.ID == "" {
		t.Fatal("token creation did not return a one-time token and token identity")
	}
	var storedToken model.MCPAccessToken
	if err := db.First(&storedToken, "id = ?", created.Data.AccessToken.ID).Error; err != nil {
		t.Fatal(err)
	}
	if storedToken.TokenHash == created.Data.Token || storedToken.TokenHash != auth.HashToken(created.Data.Token) || strings.Contains(storedToken.ScopesJSON, created.Data.Token) {
		t.Fatal("token storage disclosed or incorrectly hashed the credential")
	}
	listed := request(http.MethodGet, "/api/mcp-access/tokens", "", "", cookie, http.StatusOK)
	if strings.Contains(listed.Body.String(), created.Data.Token) || strings.Contains(listed.Body.String(), storedToken.TokenHash) {
		t.Fatal("token list disclosed the credential or hash")
	}
	client := connect(created.Data.Token)
	tools, err := client.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(tools.Tools))
	for _, tool := range tools.Tools {
		names = append(names, tool.Name)
	}
	for _, name := range []string{"canvas_create", "canvas_apply_ops", "canvas_preview_edits", "canvas_get_state", "skills_list", "skill_search", "skill_read_file"} {
		if !slices.Contains(names, name) {
			t.Fatalf("missing authorized MCP tool %q", name)
		}
	}
	if slices.Contains(names, "generate_media") || slices.Contains(names, "assistant_start") {
		t.Fatal("tool discovery exposed unauthorized generation or an assistant loop")
	}
	canvas := call(client, "canvas_create", map[string]any{"title": "MCP direct canvas", "idempotencyKey": "mcp-create-test-1"})
	canvasID, _ := canvas["canvasId"].(string)
	if canvasID == "" || canvas["committed"] != true {
		t.Fatalf("canvas create returned no committed identity: %v", canvas)
	}
	replay := call(client, "canvas_create", map[string]any{"title": "MCP direct canvas", "idempotencyKey": "mcp-create-test-1"})
	if replay["canvasId"] != canvasID {
		t.Fatal("idempotent canvas creation produced a different canvas")
	}
	fails(client, "canvas_create", map[string]any{"title": "Changed", "idempotencyKey": "mcp-create-test-1"}, true)
	snapshot := call(client, "canvas_get_state", map[string]any{"canvasId": canvasID})
	hash, _ := snapshot["snapshotHash"].(string)
	if hash == "" {
		t.Fatalf("canvas read returned no snapshot hash: %v", snapshot)
	}
	mutation := map[string]any{"canvasId": canvasID, "snapshotHash": hash, "idempotencyKey": "mcp-node-test-1", "ops": []any{map[string]any{"type": "add_node", "id": "mcp-note-1", "nodeType": "text", "title": "Shot notes", "content": "One close-up shot"}}}
	dry := map[string]any{"canvasId": canvasID, "operation": "canvas_apply_ops", "snapshotHash": hash, "ops": mutation["ops"]}
	planned := call(client, "canvas_preview_edits", dry)
	if planned["committed"] != false || planned["snapshotHash"] != hash || planned["counts"].(map[string]any)["add_node"] != float64(1) || planned["affectedNodeIds"].([]any)[0] != "mcp-note-1" {
		t.Fatalf("incorrect canvas preview %#v", planned)
	}
	if current := call(client, "canvas_get_state", map[string]any{"canvasId": canvasID}); current["snapshotHash"] != hash || current["totalNodes"] != float64(0) {
		t.Fatal("preview changed the document")
	}
	var previewRecords int64
	if err := db.Model(&model.MCPOperation{}).Where("canvas_id = ?", canvasID).Count(&previewRecords).Error; err != nil || previewRecords != 1 {
		t.Fatalf("preview created an operation %d: %v", previewRecords, err)
	}
	fails(client, "canvas_preview_edits", map[string]any{"canvasId": canvasID, "operation": "canvas_apply_ops", "snapshotHash": hash, "ops": []any{}}, true)
	fails(client, "canvas_preview_edits", map[string]any{"canvasId": canvasID, "operation": "canvas_apply_ops", "snapshotHash": hash, "ops": mutation["ops"], "mode": "grid"}, true)
	write := call(client, "canvas_apply_ops", mutation)
	if write["committed"] != true {
		t.Fatal("node mutation did not return a committed receipt")
	}
	call(client, "canvas_apply_ops", mutation)
	var project model.CanvasProject
	if err := db.First(&project, "id = ? AND user_id = ?", canvasID, "mcp-external-user").Error; err != nil {
		t.Fatal(err)
	}
	var document struct {
		Nodes []map[string]any `json:"nodes"`
	}
	if err := json.Unmarshal([]byte(project.PayloadJSON), &document); err != nil || len(document.Nodes) != 1 || document.Nodes[0]["id"] != "mcp-note-1" {
		t.Fatalf("node write/replay did not persist exactly one node: %s", project.PayloadJSON)
	}
	mutation["ops"] = []any{map[string]any{"type": "add_node", "id": "mcp-note-2", "nodeType": "text", "content": "Changed request"}}
	fails(client, "canvas_apply_ops", mutation, true)
	mutation["idempotencyKey"] = "mcp-stale-new-key"
	fails(client, "canvas_apply_ops", mutation, true)
	dry["ops"] = mutation["ops"]
	fails(client, "canvas_preview_edits", dry, true)
	snapshot = call(client, "canvas_get_state", map[string]any{"canvasId": canvasID})
	call(client, "canvas_apply_ops", map[string]any{"canvasId": canvasID, "snapshotHash": snapshot["snapshotHash"], "idempotencyKey": "mcp-prose-reference", "ops": []any{map[string]any{"type": "add_node", "id": "fake-resource-reference", "nodeType": "text", "content": "resource:outside-allowed-canvas"}}})
	restrictedContentToken, err := svc.CreateMCPAccessToken("mcp-external-user", service.MCPAccessTokenInput{Name: "Restricted resource reader", Scopes: []string{"read", "resources"}, CanvasIDs: []string{canvasID}, ExpiresInDays: 1})
	if err != nil {
		t.Fatal(err)
	}
	restrictedContentClient := connect(restrictedContentToken.Token)
	layoutSnapshot := call(restrictedContentClient, "canvas_get_state", map[string]any{"canvasId": canvasID})
	layoutPreview := call(restrictedContentClient, "canvas_preview_edits", map[string]any{"canvasId": canvasID, "operation": "canvas_arrange_nodes", "snapshotHash": layoutSnapshot["snapshotHash"], "mode": "column"})
	if layoutPreview["committed"] != false || layoutPreview["counts"].(map[string]any)["move_node"] == nil {
		t.Fatalf("bad layout preview: %#v", layoutPreview)
	}
	if next := call(client, "canvas_get_state", map[string]any{"canvasId": canvasID}); next["snapshotHash"] != layoutSnapshot["snapshotHash"] {
		t.Fatal("layout preview changed canvas")
	}
	fails(restrictedContentClient, "resource_read", map[string]any{"canvasId": canvasID, "resourceId": "outside-allowed-canvas"}, true)
	fails(restrictedContentClient, "canvas_read_text", map[string]any{"canvasId": canvasID, "nodeId": "fake-resource-reference"}, true)
	fails(client, "canvas_get_state", map[string]any{"canvasId": canvasID, "unknownField": true}, false)
	fails(client, "skills_list", map[string]any{"offset": 1e100}, false)
	for _, id := range []string{"shoe", "other", "foreign"} {
		owner := "mcp-external-user"
		if id == "foreign" {
			owner = "mcp-external-other"
		}
		if err := db.Create(&model.Resource{ID: "file-" + id, UserID: owner, Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png", Width: 480, Height: 240}).Error; err != nil {
			t.Fatal(err)
		}
		payload := fmt.Sprintf(`{"id":"asset-%s","kind":"image","title":"%s","data":{"storageKey":"resource:file-%s"},"metadata":{"prompt":"do not include this prompt"}}`, id, id, id)
		if err := db.Create(&model.Asset{ID: "asset-" + id, UserID: owner, Kind: "image", Title: id, FolderID: "my-folder", PayloadJSON: payload}).Error; err != nil {
			t.Fatal(err)
		}
	}
	list := call(client, "resource_list", map[string]any{"page": 1, "kind": "image", "limit": 1, "folderId": "my-folder"})
	if list["hasMore"] != true || list["total"] != float64(2) {
		t.Fatalf("asset page %v", list)
	}
	searchAssets := call(client, "resource_list", map[string]any{"query": "shoe", "kind": "image", "folderId": "my-folder"})
	found, _ := json.Marshal(searchAssets)
	if !strings.Contains(string(found), "file-shoe") || strings.Contains(string(found), "do not include") || strings.Contains(string(found), "other") {
		t.Fatalf("asset search includes wrong metadata %s", found)
	}
	fails(restrictedContentClient, "resource_list", map[string]any{"page": 1}, false)
	snapshot = call(client, "canvas_get_state", map[string]any{"canvasId": canvasID})
	assetWrite := map[string]any{"canvasId": canvasID, "idempotencyKey": "mcp-asset-write", "snapshotHash": snapshot["snapshotHash"], "assetIds": []string{"asset-shoe", "asset-foreign"}}
	fails(client, "canvas_add_assets", assetWrite, true)
	assetWrite["assetIds"] = []string{"asset-shoe"}
	fails(restrictedContentClient, "canvas_add_assets", assetWrite, false)
	assetReceipt := call(client, "canvas_add_assets", assetWrite)
	if assetReceipt["committed"] != true {
		t.Fatalf("asset write failed %v", assetReceipt)
	}
	call(client, "canvas_add_assets", assetWrite)
	assetWrite["idempotencyKey"] = "stale-asset-write"
	fails(client, "canvas_add_assets", assetWrite, true)
	if err := db.Where("id = ?", canvasID).First(&project).Error; err != nil || strings.Count(project.PayloadJSON, `"assetId":"asset-shoe"`) != 1 || !strings.Contains(project.PayloadJSON, `"storageKey":"resource:file-shoe"`) {
		t.Fatalf("asset replay did not create exactly one owned binding: %v %s", err, project.PayloadJSON)
	}
	history := request(http.MethodGet, "/api/mcp-access/operations?kind=history&type=assets&status=completed&canvasId="+canvasID, "", "", cookie, http.StatusOK)
	if !strings.Contains(history.Body.String(), `"toolName":"canvas_add_assets"`) || !strings.Contains(history.Body.String(), `"source":"External test"`) || !strings.Contains(history.Body.String(), `"nodeId"`) || strings.Contains(history.Body.String(), "canvas_apply_ops") || strings.Contains(history.Body.String(), "idempotencyKey") {
		t.Fatalf("unexpected history %s", history.Body.String())
	}
	request(http.MethodGet, "/api/mcp-access/operations?kind=history&status=bogus", "", "", cookie, http.StatusBadRequest)
	operations := request(http.MethodGet, "/api/mcp-access/operations", "", "", cookie, http.StatusOK)
	if !strings.Contains(operations.Body.String(), "canvas_create") || !strings.Contains(operations.Body.String(), "canvas_apply_ops") {
		t.Fatal("MCP operations history omitted a completed canvas creation or edit")
	}
	if strings.Contains(operations.Body.String(), created.Data.Token) || strings.Contains(operations.Body.String(), storedToken.TokenHash) {
		t.Fatal("MCP operations history disclosed authentication data")
	}
	filtered := request(http.MethodGet, "/api/mcp-access/operations?kind=generation&page=1", "", "", cookie, http.StatusOK)
	if strings.Contains(filtered.Body.String(), "canvas_apply_ops") || !strings.Contains(filtered.Body.String(), `"pendingCount":0`) || !strings.Contains(filtered.Body.String(), `"hasMore":false`) {
		t.Fatal("generation-only approval page did not use the summary contract")
	}
	request(http.MethodGet, "/api/mcp-access/operations?page=0", "", "", cookie, http.StatusBadRequest)
	request(http.MethodGet, "/api/mcp-access/operations/batch?ids=missing", "", "", cookie, http.StatusNotFound)
	request(http.MethodPost, "/api/mcp-access/operations/decision", `{"operationIds":["missing"],"decision":"approve"}`, "", cookie, http.StatusBadRequest)
	badPage, err := client.CallTool(ctx, &mcp.CallToolParams{Name: "operation_list", Arguments: map[string]any{"page": 0}})
	if err != nil || !badPage.IsError {
		t.Fatalf("expected tool feedback: %v", err)
	}
	detail, _ := json.Marshal(badPage.StructuredContent)
	if !strings.Contains(string(detail), `"field":"page"`) || !strings.Contains(string(detail), `"requiredAction":"correct_arguments"`) {
		t.Fatalf("missing field feedback: %s", detail)
	}
	if result := call(restrictedContentClient, "operation_list", map[string]any{}); len(result["items"].([]any)) != 0 {
		t.Fatal("operation_list included another connection's receipt")
	}
	if err := db.Create(&model.CanvasProject{ID: "mcp-foreign-canvas", UserID: "mcp-external-other", Title: "Foreign private title", PayloadJSON: `{"nodes":[],"connections":[]}`}).Error; err != nil {
		t.Fatal(err)
	}
	fails(client, "canvas_get_state", map[string]any{"canvasId": "mcp-foreign-canvas"}, true)
	fails(client, "canvas_preview_edits", map[string]any{"canvasId": "mcp-foreign-canvas", "operation": "canvas_arrange_nodes", "snapshotHash": "foreign"}, true)
	t.Run("merchant script sync respects ecommerce scope", func(t *testing.T) {
		const userID = "mcp-external-user"
		const projectID = "merchant-one"
		const path = "/api/ecommerce/projects/merchant-one/mcp-script"
		var admin model.User
		if err := db.First(&admin, "id = ?", "mcp-external-admin").Error; err != nil {
			t.Fatal(err)
		}
		settings, err := svc.FeatureAvailability()
		if err != nil {
			t.Fatal(err)
		}
		settings.EcommerceEnabled, settings.EcommerceVideoEnabled = true, true
		if _, err := svc.UpdateFeatureAvailability(&admin, settings.FeatureAvailability); err != nil {
			t.Fatal(err)
		}
		for _, row := range []model.EcommerceProject{
			{ID: projectID, UserID: userID, Name: "Lantern", DraftJSON: `{"productName":"Lantern","description":"shop https://example.invalid/temp?token=private","imageModel":"private-model"}`, PlanJSON: `{"images":[{"id":"hero","goal":"Launch","sourceDraft":{"apiKey":"private-key"}}],"previousImages":[{"id":"private-old-image"}]}`},
			{ID: "merchant-other", UserID: "mcp-external-other", Name: "private-other", DraftJSON: "{}", PlanJSON: "{}"},
		} {
			if err := db.Create(&row).Error; err != nil {
				t.Fatal(err)
			}
		}
		issue := func(scopes []string, canvases []string) (*mcp.ClientSession, *service.MCPAccessTokenCreated) {
			token, err := svc.CreateMCPAccessToken(userID, service.MCPAccessTokenInput{Name: "commerce", Scopes: scopes, CanvasIDs: canvases, ExpiresInDays: 1})
			if err != nil {
				t.Fatal(err)
			}
			return connect(token.Token), token
		}
		shop, token := issue([]string{"ecommerce"}, nil)
		limited, _ := issue([]string{"ecommerce", "read"}, []string{canvasID})
		args := map[string]any{"projectId": projectID}
		fails(client, "ecommerce_product_read", args, false)
		fails(client, "ecommerce_script_read", args, false)
		fails(limited, "ecommerce_project_list", map[string]any{}, false)
		fails(limited, "ecommerce_script_read", args, false)
		fails(shop, "ecommerce_product_read", map[string]any{"projectId": "merchant-other"}, true)
		fails(shop, "ecommerce_script_read", map[string]any{"projectId": "merchant-other"}, true)
		for _, name := range []string{"ecommerce_project_list", "ecommerce_product_read", "ecommerce_plan_read"} {
			input := args
			if name == "ecommerce_project_list" {
				input = map[string]any{}
			}
			raw, _ := json.Marshal(call(shop, name, input))
			if !strings.Contains(string(raw), "Lantern") || strings.Contains(string(raw), "private") || strings.Contains(string(raw), "https://") {
				t.Fatalf("unsafe %s: %s", name, raw)
			}
		}
		if empty := call(shop, "ecommerce_script_read", args); empty["shared"] != false || empty["sharedAt"] != "" || len(empty["shots"].([]any)) != 0 {
			t.Fatalf("unexpected initial script: %#v", empty)
		}
		request(http.MethodGet, path, "", "", "", http.StatusUnauthorized)
		request(http.MethodGet, "/api/ecommerce/projects/merchant-other/mcp-script", "", "", cookie, http.StatusNotFound)
		request(http.MethodPut, path, `{}`, "", cookie, http.StatusBadRequest)
		request(http.MethodPut, path, `{"shots":null}`, "", cookie, http.StatusBadRequest)
		request(http.MethodPut, path, `{"shots":[{"seconds":5,"description":"test","sourceUrl":"private"}]}`, "", cookie, http.StatusBadRequest)
		body := `{"expectedSharedAt":"","shots":[{"goal":"Intro","description":"Lamp","voiceover":"Hello","seconds":5}]}`
		request(http.MethodPut, path, body, token.Token, "", http.StatusUnauthorized)
		request(http.MethodPut, path, body, "", cookie, http.StatusOK)
		request(http.MethodPut, path, body, "", cookie, http.StatusOK)
		request(http.MethodPut, path, `{"expectedSharedAt":"","shots":[]}`, "", cookie, http.StatusConflict)
		shared := call(shop, "ecommerce_script_read", args)
		if shared["shared"] != true || shared["shots"].([]any)[0].(map[string]any)["voiceover"] != "Hello" {
			t.Fatalf("invalid synced storyboard: %#v", shared)
		}
		ordinary := request(http.MethodGet, "/api/ecommerce/projects/merchant-one", "", "", cookie, http.StatusOK)
		if strings.Contains(ordinary.Body.String(), "Hello") {
			t.Fatal("regular project exposed script")
		}
		if err := db.Create(&model.Task{ID: "commerce-result", UserID: userID, ProjectID: projectID, Type: "canvas_image", Status: model.TaskStatusSucceeded, ResultJSON: `{"url":"resource:file-shoe"}`}).Error; err != nil {
			t.Fatal(err)
		}
		fails(client, "task_get", map[string]any{"taskId": "commerce-result"}, true)
		results := call(shop, "ecommerce_results_list", args)["items"].([]any)
		if len(results) != 1 || results[0].(map[string]any)["resourceId"] != nil {
			t.Fatalf("resource permission bypass %#v", results)
		}
		files, _ := issue([]string{"ecommerce", "resources", "read"}, nil)
		if call(files, "ecommerce_results_list", args)["items"].([]any)[0].(map[string]any)["resourceId"] != "file-shoe" {
			t.Fatal("missing owned output")
		}
		grant := token.AccessToken
		if _, err = svc.UpdateMCPAccessToken(userID, grant.ID, service.MCPAccessTokenUpdate{
			Name: grant.Name, Scopes: []string{"read"}, ExpectedRevision: grant.Revision, ExpiresAt: grant.ExpiresAt,
		}); err != nil {
			t.Fatal(err)
		}
		fails(shop, "ecommerce_script_read", args, false)
		if call(files, "ecommerce_script_read", args)["sharedAt"] != shared["sharedAt"] {
			t.Fatal("removing one grant changed the synced script")
		}
		request(http.MethodDelete, path, fmt.Sprintf(`{"expectedSharedAt":%q}`, shared["sharedAt"]), "", cookie, http.StatusNotFound)
		request(http.MethodPut, path, fmt.Sprintf(`{"expectedSharedAt":%q,"shots":[]}`, shared["sharedAt"]), "", cookie, http.StatusOK)
		cleared := call(files, "ecommerce_script_read", args)
		if cleared["shared"] != false || cleared["sharedAt"] == "" || cleared["sharedAt"] == shared["sharedAt"] || len(cleared["shots"].([]any)) != 0 {
			t.Fatalf("incorrect cleared version: %#v", cleared)
		}
		request(http.MethodPut, path, body, "", cookie, http.StatusConflict)
		settings.EcommerceEnabled, settings.EcommerceVideoEnabled = false, false
		if _, err := svc.UpdateFeatureAvailability(&admin, settings.FeatureAvailability); err != nil {
			t.Fatal(err)
		}
		fails(files, "ecommerce_product_read", args, false)
		fails(files, "ecommerce_script_read", args, false)
	})
	readonly, err := svc.CreateMCPAccessToken("mcp-external-user", service.MCPAccessTokenInput{Name: "Read only", Scopes: []string{"read", "skills"}, CanvasIDs: []string{canvasID}, ExpiresInDays: 7})
	if err != nil {
		t.Fatal(err)
	}
	reader := connect(readonly.Token)
	readTools, err := reader.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, tool := range readTools.Tools {
		if tool.Name == "canvas_create" || tool.Name == "canvas_apply_ops" || tool.Name == "skill_add" {
			t.Fatalf("read-only token discovered write tool %q", tool.Name)
		}
	}
	call(reader, "canvas_get_state", map[string]any{"canvasId": canvasID})
	fails(reader, "canvas_create", map[string]any{"title": "Forbidden", "idempotencyKey": "mcp-forbidden-create"}, false)
	other := call(client, "canvas_create", map[string]any{"title": "Other own canvas", "idempotencyKey": "mcp-create-test-2"})
	fails(reader, "canvas_get_state", map[string]any{"canvasId": other["canvasId"]}, true)
	skill, err := svc.CreateSkill("mcp-external-admin", service.SkillMutationRequest{SkillName: "MCP storyboard workflow", Description: "Plan storyboard continuity", Instruction: "# Storyboard workflow\n\nRead the script and preserve continuity.", Tag: "drama"})
	if err != nil {
		t.Fatal(err)
	}
	fails(reader, "skill_read_file", map[string]any{"skillId": skill.SkillID, "readRef": skill.ReadRef, "path": "SKILL.md"}, true)
	if _, err := svc.SetSkillAdded("mcp-external-user", skill.SkillID, true); err != nil {
		t.Fatal(err)
	}
	library := call(reader, "skills_list", map[string]any{})
	items, _ := library["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("expected only the installed skill in this user's catalog: %v", library)
	}
	search := call(reader, "skill_search", map[string]any{"keyword": "storyboard"})
	matches, _ := search["matches"].([]any)
	if len(matches) != 1 {
		t.Fatalf("installed skill search failed: %v", search)
	}
	entry, _ := matches[0].(map[string]any)
	listedSkill, _ := items[0].(map[string]any)
	ref, _ := entry["readRef"].(string)
	if ref == "" || ref == skill.VersionID || ref != listedSkill["readRef"] || ref == skill.ReadRef {
		t.Fatalf("skill read references must agree in the same account only: %v, %v", listedSkill, entry)
	}
	content := call(reader, "skill_read_file", map[string]any{"skillId": skill.SkillID, "readRef": ref, "path": "SKILL.md"})
	for _, view := range []map[string]any{listedSkill, entry, content} {
		for _, key := range []string{"version", "versionId", "contentHash", "scriptCandidates"} {
			if _, ok := view[key]; ok {
				t.Fatalf("MCP returned internal skill field %q", key)
			}
		}
	}
	skillText, _ := content["content"].(string)
	if !strings.Contains(skillText, "preserve continuity") {
		t.Fatalf("skill body is missing: %v", content)
	}
	fails(reader, "skill_read_file", map[string]any{"skillId": skill.SkillID, "readRef": "stale-ref", "path": "SKILL.md"}, true)
	fails(reader, "skill_read_file", map[string]any{"skillId": skill.SkillID, "readRef": ref, "path": "../private.txt"}, true)
	if _, err := svc.SetSkillAdded("mcp-external-user", skill.SkillID, false); err != nil {
		t.Fatal(err)
	}
	fails(reader, "skill_read_file", map[string]any{"skillId": skill.SkillID, "readRef": ref, "path": "SKILL.md"}, true)
	principal, err := svc.AuthenticateMCPAccessToken(created.Data.Token)
	if err != nil {
		t.Fatal(err)
	}
	request(http.MethodDelete, "/api/mcp-access/tokens/"+created.Data.AccessToken.ID, "", "", cookie, http.StatusOK)
	request(http.MethodPost, "/api/mcp", `{}`, created.Data.Token, cookie, http.StatusUnauthorized)
	if err := svc.ValidateMCPAccessPrincipal(principal); err == nil {
		t.Fatal("revoked authorization remained valid at the business boundary")
	}
	if _, err := client.ListTools(ctx, nil); err == nil {
		t.Fatal("existing MCP client could still discover tools after revocation")
	}
}

// Exercise the cookie-authenticated API separately from the MCP bearer transport.
func (f *mcpServerFixture) access(method, path, session string, body any, status int) map[string]any {
	f.t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		f.t.Fatal(err)
	}
	out := f.request(method, "/api/mcp-access"+path, string(raw), "", session, status)
	var envelope struct {
		Code int
		Data map[string]any
	}
	if err := json.Unmarshal(out.Body.Bytes(), &envelope); err != nil || (status < 400) != (envelope.Code == 0) {
		f.t.Fatalf("%s %s: invalid business envelope, code=%d err=%v", method, path, envelope.Code, err)
	}
	return envelope.Data
}

func (f *mcpServerFixture) grant(session string, scopes []string, canvases ...string) (*mcp.ClientSession, string, string) {
	f.t.Helper()
	data := f.access(http.MethodPost, "/tokens", session, service.MCPAccessTokenInput{
		Name: "Work test", Scopes: scopes, CanvasIDs: canvases, ExpiresInDays: 1,
	}, http.StatusOK)
	raw, _ := data["token"].(string)
	if raw == "" {
		f.t.Fatal("MCP token was not issued")
	}
	return f.connect(raw), raw, data["accessToken"].(map[string]any)["id"].(string)
}

func TestMCPServerWorkScopesAndDiscovery(t *testing.T) {
	f := newMCPServerFixture(t)
	var admin model.User
	if err := f.db.First(&admin, "id = ?", "mcp-external-admin").Error; err != nil {
		t.Fatal(err)
	}
	settings, err := f.svc.FeatureAvailability()
	if err != nil {
		t.Fatal(err)
	}
	settings.LocalBridgeEnabled, settings.ShortDramaEnabled = true, true
	settings.EcommerceEnabled, settings.EcommerceVideoEnabled = true, true
	if _, err := f.svc.UpdateFeatureAvailability(&admin, settings.FeatureAvailability); err != nil {
		t.Fatal(err)
	}
	legacy := []string{"read", "write", "generate", "skills", "resources", "projects", "memory", "ecommerce"}
	all := append(slices.Clone(legacy), "account", "drama_read", "drama_write", "remake_read", "remake_write", "digital_human_read", "digital_human_write", "transfer", "team_transfer", "bridge_read", "bridge_run")
	original, _, _ := f.grant(f.cookie, legacy)
	canvas := f.call(original, "canvas_create", map[string]any{"title": "Scoped", "idempotencyKey": "work-scopes-canvas"})
	canvasID := canvas["canvasId"].(string)
	limited, _, _ := f.grant(f.cookie, legacy, canvasID)
	full, _, _ := f.grant(f.cookie, all)
	scopes := f.call(full, "capabilities_get", map[string]any{})["scopes"].([]any)
	if len(scopes) != 19 {
		t.Fatalf("unexpected scope count %v", scopes)
	}
	for _, scope := range all {
		if !slices.Contains(scopes, any(scope)) {
			t.Errorf("capabilities_get omitted %s", scope)
		}
	}
	for _, scope := range []string{"drama_write", "remake_write", "digital_human_write", "transfer", "team_transfer", "bridge_run"} {
		f.access(http.MethodPost, "/tokens", f.cookie, service.MCPAccessTokenInput{
			Name: "Missing dependency", Scopes: []string{scope}, ExpiresInDays: 1,
		}, http.StatusBadRequest)
	}
	f.access(http.MethodPost, "/tokens", f.cookie, service.MCPAccessTokenInput{
		Name: "Conflicting scopes", Scopes: all, CanvasIDs: []string{canvasID}, ExpiresInDays: 1,
	}, http.StatusBadRequest)

	// The preview must agree with all pages of tools/list, including the read-only hints.
	for _, tc := range []struct {
		client               *mcp.ClientSession
		scopes               []string
		restricted, extended bool
	}{{original, legacy, false, false}, {limited, all, true, false}, {full, all, false, true}} {
		preview := f.access(http.MethodPost, "/capabilities/preview", f.cookie, map[string]any{"scopes": tc.scopes, "restricted": tc.restricted}, http.StatusOK)
		expected, discovered := map[string]bool{}, map[string]bool{}
		for _, item := range preview["items"].([]any) {
			tool := item.(map[string]any)
			name := tool["name"].(string)
			if _, duplicate := expected[name]; duplicate {
				t.Fatalf("duplicate tool %s", name)
			}
			expected[name] = tool["readOnly"].(bool)
		}
		for tool, err := range tc.client.Tools(f.ctx, nil) {
			if err != nil {
				t.Fatal(err)
			}
			if tool.Annotations == nil || tool.InputSchema == nil {
				t.Fatalf("incomplete MCP definition for %s", tool.Name)
			}
			discovered[tool.Name] = tool.Annotations.ReadOnlyHint
		}
		t.Logf("discovered %d tools (restricted=%t extended=%t)", len(discovered), tc.restricted, tc.extended)
		if !maps.Equal(expected, discovered) {
			t.Fatalf("preview differs from discovery, expected %v, got %v", expected, discovered)
		}
		for _, name := range []string{
			"account_whoami", "account_balance", "model_catalog", "model_schema", "model_quote", "work_get", "work_list", "work_task_list",
			"drama_list", "drama_start", "remake_template_save", "remake_analyze", "persona_save", "persona_generate",
			"transfer_export", "transfer_team_copy", "bridge_device_list", "bridge_media_inspect",
		} {
			if _, ok := discovered[name]; ok != tc.extended {
				t.Errorf("tool %s visible=%t, want %t", name, ok, tc.extended)
			}
		}
		if !discovered["drama_get_context"] {
			t.Error("existing canvas drama context is missing")
		}
		if !tc.extended {
			f.fails(tc.client, "account_whoami", map[string]any{}, false)
			f.fails(tc.client, "bridge_device_list", map[string]any{}, false)
		}
	}
	if user := f.call(full, "account_whoami", map[string]any{}); user["userId"] != "mcp-external-user" {
		t.Fatal("MCP account did not match the grant owner")
	}
	if devices := f.call(full, "bridge_device_list", map[string]any{}); len(devices["devices"].([]any)) != 0 {
		t.Fatal("unpaired user saw a device")
	}
}

func (f *mcpServerFixture) pendingWork(work map[string]any, consent bool) (string, map[string]any) {
	f.t.Helper()
	id, _ := work["workId"].(string)
	if id == "" || work["status"] != "pending" {
		f.t.Fatalf("expected a pending work receipt, got %v", work)
	}
	path := "/works/" + id
	detail := f.access(http.MethodGet, path, f.cookie, nil, http.StatusOK)
	summary, _ := detail["summary"].(map[string]any)
	fingerprint, _ := detail["fingerprint"].(string)
	if detail["id"] != id || detail["status"] != "pending" || fingerprint == "" || summary["personConsent"] != consent ||
		summary["amountMicrocredits"] != float64(0) || summary["capMicrocredits"] != float64(0) {
		f.t.Fatalf("invalid approval detail: %v", detail)
	}
	return path, map[string]any{
		"decision": "approve", "fingerprint": fingerprint, "personConsent": consent,
		"amountMicrocredits": 0, "capMicrocredits": 0,
	}
}

func TestMCPServerWorkSweepAfterRestart(t *testing.T) {
	f := newMCPServerFixture(t)
	repo := repository.New(f.db)
	now := time.Now().UTC()
	stale := now.Add(-10 * time.Minute)
	cases := []struct {
		id, status, want    string
		lastUpdate, expires time.Time
	}{
		{"abandoned", "executing", "failed", stale, stale},
		{"recent", "executing", "executing", now, stale},
		{"eligible", "executing", "executing", stale, now.Add(time.Minute)},
		{"approval", "pending", "expired", stale, stale},
		{"transfer", "awaiting_web", "expired", stale, stale},
		{"queued", "submitted", "submitted", stale, stale},
	}
	for _, tc := range cases {
		row := model.MCPWorkAction{ID: tc.id, UserID: "mcp-external-user", SourceType: "mcp", SourceID: "source", IdempotencyKey: tc.id, ArgumentsJSON: "{}", Status: tc.status, UpdatedAt: tc.lastUpdate, ExpiresAt: tc.expires}
		if err := f.db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		if err := repo.SweepMCPWork(now); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range cases {
		row, err := repo.MCPWorkAction("mcp-external-user", tc.id)
		if err != nil {
			t.Fatal(err)
		}
		if row.Status != tc.want || (row.ArgumentsJSON == "") != (tc.status != tc.want) {
			t.Errorf("%s status=%s, arguments cleared=%t", tc.id, row.Status, row.ArgumentsJSON == "")
		}
	}
}

func TestMCPServerWorkTemplateApprovalAndReplay(t *testing.T) {
	f := newMCPServerFixture(t)
	const otherCookie = "work-other.other-test"
	if err := f.db.Create(&model.AuthSession{ID: "work-other", UserID: "mcp-external-other", TokenHash: auth.HashToken("other-test"), ExpiresAt: time.Now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	scopes := []string{"remake_read", "remake_write"}
	client, token, grantID := f.grant(f.cookie, scopes)
	second, _, _ := f.grant(f.cookie, scopes)
	foreign, _, _ := f.grant(otherCookie, scopes)
	create := map[string]any{
		"name": "试用", "idempotencyKey": "records-test-001",
		"data": map[string]any{"kind": "text", "plan": map[string]any{
			"kind": "text", "summary": "演示", "prompt": "介绍{{主题}}", "shots": []any{},
		}},
	}
	first := f.call(client, "remake_template_save", create)
	result, _ := first["result"].(map[string]any)
	id, _ := result["recordId"].(string)
	if id == "" || first["status"] != "completed" || result["version"] != float64(1) || result["name"] != "试用" {
		t.Fatalf("template was not created directly: %v", first)
	}
	retry := f.call(client, "remake_template_save", create)
	if retry["workId"] != first["workId"] || !reflect.DeepEqual(result, retry["result"]) {
		t.Fatalf("creation retry did not return the same receipt: %v", retry)
	}
	if rows := f.call(client, "remake_template_list", map[string]any{})["items"].([]any); len(rows) != 1 {
		t.Fatalf("creation retry left %d templates", len(rows))
	}
	create["name"] = "更换内容"
	f.fails(client, "remake_template_save", create, true)
	record := map[string]any{"recordId": id}
	f.fails(foreign, "remake_template_get", record, true)
	rename := map[string]any{"recordId": id, "version": 1, "name": "演示模板", "idempotencyKey": "records-test-002"}
	f.fails(foreign, "remake_template_save", rename, true)
	pending := f.call(client, "remake_template_save", rename)
	path, approve := f.pendingWork(pending, false)
	decision := path + "/decision"
	work := map[string]any{"workId": pending["workId"]}
	if replay := f.call(client, "remake_template_save", rename); replay["workId"] != pending["workId"] || replay["status"] != "pending" {
		t.Fatalf("pending retry created a second approval: %v", replay)
	}
	f.fails(second, "work_get", work, true)
	f.fails(foreign, "work_get", work, true)
	if items := f.call(second, "work_list", map[string]any{})["items"].([]any); len(items) != 0 {
		t.Fatal("a second grant saw another grant's receipts")
	}
	page := f.access(http.MethodGet, "/works?status=pending", f.cookie, nil, http.StatusOK)
	if items := page["items"].([]any); len(items) != 1 || items[0].(map[string]any)["id"] != pending["workId"] {
		t.Fatalf("wrong pending work page: %v", page)
	}
	if other := f.access(http.MethodGet, "/works", otherCookie, nil, http.StatusOK); len(other["items"].([]any)) != 0 {
		t.Fatal("another account saw private work")
	}
	f.access(http.MethodGet, path, otherCookie, nil, http.StatusNotFound)
	f.access(http.MethodPost, decision, otherCookie, approve, http.StatusNotFound)
	body, _ := json.Marshal(approve)
	f.request(http.MethodPost, "/api/mcp-access"+decision, string(body), token, "", http.StatusUnauthorized)
	for field, value := range map[string]any{"amountMicrocredits": 1, "capMicrocredits": 1, "fingerprint": strings.Repeat("0", 64)} {
		invalid := maps.Clone(approve)
		invalid[field] = value
		f.access(http.MethodPost, decision, f.cookie, invalid, http.StatusConflict)
	}
	if current := f.call(client, "remake_template_get", record); current["version"] != float64(1) || current["name"] != "试用" {
		t.Fatalf("unapproved rename was applied: %v", current)
	}

	// Both proposals reference v1. Approving the rename must invalidate the older deletion.
	remove := map[string]any{"recordId": id, "version": 1, "idempotencyKey": "records-test-delete-v1"}
	stalePath, staleApproval := f.pendingWork(f.call(client, "remake_template_delete", remove), false)
	approved := f.access(http.MethodPost, decision, f.cookie, approve, http.StatusOK)
	for _, receipt := range []map[string]any{
		approved,
		f.access(http.MethodPost, decision, f.cookie, approve, http.StatusOK),
		f.call(client, "work_get", work),
		f.call(client, "remake_template_save", rename),
	} {
		saved, _ := receipt["result"].(map[string]any)
		if receipt["workId"] != pending["workId"] || receipt["status"] != "completed" || saved["recordId"] != id || saved["version"] != float64(2) || saved["name"] != "演示模板" {
			t.Fatalf("expected the approved v2 receipt on replay: %v", receipt)
		}
	}
	f.access(http.MethodPost, stalePath+"/decision", f.cookie, staleApproval, http.StatusConflict)
	rename["idempotencyKey"] = "records-test-stale"
	f.fails(client, "remake_template_save", rename, true)
	versions := f.call(client, "remake_template_versions", record)["items"].([]any)
	if len(versions) != 2 || versions[0].(map[string]any)["version"] != float64(2) || versions[1].(map[string]any)["version"] != float64(1) {
		t.Fatalf("approval replay changed the revision history: %v", versions)
	}
	before := f.call(client, "remake_template_get", map[string]any{"recordId": id, "version": 1})
	after := f.call(client, "remake_template_get", record)
	if before["name"] != "试用" || after["name"] != "演示模板" || !reflect.DeepEqual(before["data"], after["data"]) {
		t.Fatalf("renaming lost template content or history: before=%v after=%v", before, after)
	}

	remove["version"], remove["idempotencyKey"] = 2, "records-test-delete-v2"
	revokedPath, revokedApproval := f.pendingWork(f.call(client, "remake_template_delete", remove), false)
	f.access(http.MethodDelete, "/tokens/"+grantID, f.cookie, nil, http.StatusOK)
	f.access(http.MethodPost, revokedPath+"/decision", f.cookie, revokedApproval, http.StatusConflict)
	if current := f.call(second, "remake_template_get", record); current["version"] != float64(2) {
		t.Fatal("revoked approval changed the template")
	}
}

func TestMCPServerWorkPersonaRequiresOwnerConsent(t *testing.T) {
	f := newMCPServerFixture(t)
	client, _, _ := f.grant(f.cookie, []string{"digital_human_read", "digital_human_write", "resources"})
	profile := map[string]any{"source": "authorized", "consent": true}
	args := map[string]any{"name": "授权人物", "profile": profile, "idempotencyKey": "persona-test-consent"}
	f.fails(client, "persona_save", args, true)
	delete(profile, "consent")
	path, approve := f.pendingWork(f.call(client, "persona_save", args), true)
	decision := path + "/decision"
	approve["personConsent"] = false
	f.access(http.MethodPost, decision, f.cookie, approve, http.StatusBadRequest)
	reject := maps.Clone(approve)
	reject["decision"] = "reject"
	if result := f.access(http.MethodPost, decision, f.cookie, reject, http.StatusOK); result["status"] != "rejected" {
		t.Fatalf("persona proposal was not rejected: %v", result)
	}
	approve["personConsent"] = true
	f.access(http.MethodPost, decision, f.cookie, approve, http.StatusConflict)
	if retry := f.call(client, "persona_save", args); retry["status"] != "rejected" {
		t.Fatal("replay reopened a rejected persona proposal")
	}
	if rows := f.call(client, "persona_record_list", map[string]any{})["items"].([]any); len(rows) != 0 {
		t.Fatal("a persona was saved without explicit owner consent")
	}
}

// 一个授权允许多次安装，同名客户端也必须分别取得网站确认。
type mcpTrustClient struct {
	session                                             *mcp.ClientSession
	installationID, credentialID, tokenID, connectionID string
}

func (f *mcpServerFixture) trustToken(scopes []string, canvasIDs ...string) string {
	f.t.Helper()
	created := f.access(http.MethodPost, "/tokens", f.cookie, service.MCPAccessTokenInput{
		Name: "按需创作", TrustMode: true, Scopes: scopes, CanvasIDs: canvasIDs, ExpiresInDays: 1,
	}, http.StatusOK)
	if raw, _ := created["token"].(string); raw != "" {
		f.t.Fatal("trust policy returned a reusable parent credential")
	}
	token, _ := created["accessToken"].(map[string]any)
	id, _ := token["id"].(string)
	if id == "" || token["trustMode"] != true || token["revision"] != float64(1) {
		f.t.Fatal("missing trust policy or revision")
	}
	return id
}

func (f *mcpServerFixture) installTrustClient(tokenID string) mcpTrustClient {
	f.t.Helper()
	const origin = "https://canvas.example.com"
	input, err := json.Marshal(service.MCPInstallationInput{TokenID: tokenID, ExpectedRevision: 1, Endpoint: origin + "/api/mcp"})
	if err != nil {
		f.t.Fatal(err)
	}
	response := f.request(http.MethodPost, origin+"/api/mcp-access/installations", string(input), "", f.cookie, http.StatusOK)
	var install struct {
		Data service.MCPInstallationCreated
	}
	if err = json.Unmarshal(response.Body.Bytes(), &install); err != nil {
		f.t.Fatal(err)
	}
	ticket := regexp.MustCompile(`wsyh_setup_[A-Za-z0-9_-]{43}`).FindString(install.Data.Prompt)
	if ticket == "" || install.Data.ID == "" {
		f.t.Fatal("missing installation ticket")
	}
	claim, err := json.Marshal(service.MCPInstallationClaim{ClaimID: "claim-" + install.Data.ID, ClientName: "Codex", GuideSHA256: install.Data.GuideSHA256})
	if err != nil {
		f.t.Fatal(err)
	}
	response = f.request(http.MethodPost, "/api/mcp-install/redeem", string(claim), ticket, "", http.StatusOK)
	var redeemed struct {
		Data service.MCPInstallationCredential
	}
	if err = json.Unmarshal(response.Body.Bytes(), &redeemed); err != nil {
		f.t.Fatal(err)
	}
	cred := redeemed.Data
	if cred.Credential == "" || cred.CredentialID == "" || cred.TokenID != tokenID {
		f.t.Fatal("missing installed client identity")
	}
	status := f.access(http.MethodGet, "/installations/"+install.Data.ID, f.cookie, nil, http.StatusOK)
	connectionID, _ := status["accessRequestId"].(string)
	if status["status"] != "awaiting_trust" || status["clientName"] != "Codex" || connectionID == "" {
		f.t.Fatalf("installation was not awaiting trust: %v", status["status"])
	}
	// 远程 MCP 客户端只能请求确认，不能代替网站登录用户批准自己。
	f.request(http.MethodPost, "/api/mcp-access/trust/requests/"+connectionID+"/decision", `{"decision":"always","tokenRevision":1}`, cred.Credential, "", http.StatusUnauthorized)
	return mcpTrustClient{session: f.connect(cred.Credential), installationID: install.Data.ID,
		credentialID: cred.CredentialID, tokenID: tokenID, connectionID: connectionID}
}

func (f *mcpServerFixture) awaitingTrust(c mcpTrustClient, feature string, result map[string]any) string {
	f.t.Helper()
	id, _ := result["requestId"].(string)
	link, _ := result["approvalUrl"].(string)
	if result["status"] != "access_required" || result["feature"] != feature || id == "" || !strings.Contains(link, "accessRequest="+id) {
		f.t.Fatalf("missing %s approval request, status=%v feature=%v", feature, result["status"], result["feature"])
	}
	if result["items"] != nil || result["canvasId"] != nil || result["workId"] != nil {
		f.t.Fatal("unapproved tool returned business data")
	}
	queue := f.access(http.MethodGet, "/trust", f.cookie, nil, http.StatusOK)
	for _, entry := range queue["pending"].([]any) {
		row := entry.(map[string]any)
		if row["id"] != id {
			continue
		}
		if row["feature"] != feature || row["clientName"] != "Codex" || row["credentialId"] != c.credentialID || row["tokenId"] != c.tokenID || row["tokenRevision"] != float64(1) {
			f.t.Fatal("approval did not identify the exact installation and policy revision")
		}
		return id
	}
	f.t.Fatalf("missing %s request in website queue", feature)
	return ""
}

func (f *mcpServerFixture) trustDecision(id, decision string) {
	f.t.Helper()
	result := f.access(http.MethodPost, "/trust/requests/"+id+"/decision", f.cookie, map[string]any{"decision": decision, "tokenRevision": 1}, http.StatusOK)
	if result["ok"] != true {
		f.t.Fatalf("unexpected decision receipt for %s", decision)
	}
}

func TestMCPClientTrustConnectionConsent(t *testing.T) {
	f := newMCPServerFixture(t)
	const otherCookie = "trust-other.other-test"
	if err := f.db.Create(&model.AuthSession{ID: "trust-other", UserID: "mcp-external-other", TokenHash: auth.HashToken("other-test"), ExpiresAt: time.Now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	tokenID := f.trustToken([]string{"read", "write", "resources"})
	first := f.installTrustClient(tokenID)
	empty := map[string]any{}
	pending := f.awaitingTrust(first, "connection", f.call(first.session, "capabilities_get", empty))
	if pending != first.connectionID {
		t.Fatal("installation and capabilities returned different approval requests")
	}
	create := map[string]any{"title": "信任测试", "idempotencyKey": "trust-create-canvas"}
	if blocked := f.awaitingTrust(first, "connection", f.call(first.session, "canvas_create", create)); blocked != pending {
		t.Fatal("retry created another connection request")
	}
	var count int64
	if err := f.db.Model(&model.CanvasProject{}).Where("user_id = ?", "mcp-external-user").Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("write before connection approval: count=%d err=%v", count, err)
	}
	path := "/trust/requests/" + pending + "/decision"
	f.access(http.MethodPost, path, otherCookie, map[string]any{"decision": "always", "tokenRevision": 1}, http.StatusNotFound)
	f.access(http.MethodPost, path, f.cookie, map[string]any{"decision": "always", "tokenRevision": 2}, http.StatusConflict)
	f.trustDecision(pending, "reject")
	if result := f.call(first.session, "capabilities_get", empty); result["status"] != "access_rejected" {
		t.Fatal("connection rejection was ignored")
	}
	if status := f.access(http.MethodGet, "/installations/"+first.installationID, f.cookie, nil, http.StatusOK); status["status"] != "rejected" {
		t.Fatal("rejection did not reach the installation page")
	}

	second := f.installTrustClient(tokenID)
	connection := f.awaitingTrust(second, "connection", f.call(second.session, "capabilities_get", empty))
	f.trustDecision(connection, "once")
	// 工具发现与连接验证都不能提前消耗本次业务调用。
	if _, err := second.session.ListTools(f.ctx, nil); err != nil {
		t.Fatal(err)
	}
	if result := f.call(second.session, "capabilities_get", empty); result["tools"] == nil {
		t.Fatal("trusted client did not receive capabilities")
	}
	if status := f.access(http.MethodGet, "/installations/"+second.installationID, f.cookie, nil, http.StatusOK); status["status"] != "connected" {
		t.Fatal("accepted connection was not verified")
	}
	canvas := f.call(second.session, "canvas_create", create)
	if canvas["committed"] != true {
		t.Fatal("approved write did not run")
	}
	next := f.awaitingTrust(second, "connection", f.call(second.session, "canvas_get_state", map[string]any{"canvasId": canvas["canvasId"]}))
	if next == connection {
		t.Fatal("consumed one-time connection was reused")
	}
}

func TestMCPClientTrustFeatureIsolationAndRevoke(t *testing.T) {
	f := newMCPServerFixture(t)
	scopes := []string{"read", "resources", "digital_human_read", "digital_human_write"}
	tokenID := f.trustToken(scopes)
	first, second := f.installTrustClient(tokenID), f.installTrustClient(tokenID)
	if first.credentialID == second.credentialID {
		t.Fatal("separate installations shared a credential")
	}
	for _, c := range []mcpTrustClient{first, second} {
		pending := f.awaitingTrust(c, "connection", f.call(c.session, "capabilities_get", map[string]any{}))
		f.trustDecision(pending, "always")
	}
	list := func(c mcpTrustClient) map[string]any {
		t.Helper()
		return f.call(c.session, "persona_record_list", map[string]any{"page": 1})
	}
	mustList := func(c mcpTrustClient) {
		t.Helper()
		if rows, ok := list(c)["items"].([]any); !ok || len(rows) != 0 {
			t.Fatal("expected an approved empty persona list")
		}
	}
	once := f.awaitingTrust(first, "digital_human", list(first))
	if again := f.awaitingTrust(first, "digital_human", list(first)); again != once {
		t.Fatal("one pending operation produced duplicate prompts")
	}
	f.trustDecision(once, "once")
	// 不同参数不能使用这次批准，也不能替换待执行的原请求。
	f.fails(first.session, "persona_record_list", map[string]any{"page": 2}, true)
	mustList(first)
	always := f.awaitingTrust(first, "digital_human", list(first))
	if always == once {
		t.Fatal("one-time consent was reused")
	}
	f.trustDecision(always, "always")
	mustList(first)
	mustList(first)
	other := f.awaitingTrust(second, "digital_human", list(second))
	if other == always {
		t.Fatal("same-named installations shared feature trust")
	}
	f.trustDecision(other, "always")
	mustList(second)
	// 信任只允许申请写入，不能代替肖像、声音和动作的本人确认。
	proposal := f.call(first.session, "persona_save", map[string]any{
		"name": "授权人物", "profile": map[string]any{"source": "authorized"}, "idempotencyKey": "trust-persona-save",
	})
	f.pendingWork(proposal, true)
	mustList(first)
	if result := f.access(http.MethodPost, "/trust/requests/"+always+"/revoke", f.cookie, map[string]any{"tokenRevision": 1}, http.StatusOK); result["ok"] != true {
		t.Fatal("feature revocation failed")
	}
	if work := f.access(http.MethodGet, "/works/"+proposal["workId"].(string), f.cookie, nil, http.StatusOK); work["status"] != "revoked" {
		t.Fatal("revocation did not cancel the pending persona proposal")
	}
	if id := f.awaitingTrust(first, "digital_human", list(first)); id == always {
		t.Fatal("revoked feature grant remained usable")
	}
	mustList(second)
	result := f.access(http.MethodPost, "/trust/clients/"+first.credentialID+"/revoke", f.cookie, map[string]any{"tokenId": tokenID, "tokenRevision": 1}, http.StatusOK)
	if result["ok"] != true {
		t.Fatal("client revocation failed")
	}
	f.fails(first.session, "capabilities_get", map[string]any{}, false)
	mustList(second)
	if status := f.access(http.MethodGet, "/installations/"+first.installationID, f.cookie, nil, http.StatusOK); status["status"] != "invalidated" {
		t.Fatal("revoked installation still valid")
	}

	// 编辑授权不能把旧修订的同意沿用到新策略。
	f.access(http.MethodPatch, "/tokens/"+tokenID, f.cookie, map[string]any{
		"name": "授权调整", "scopes": scopes, "canvasIds": []string{}, "allowedIPs": []string{},
		"expiresAt": time.Now().UTC().Add(12 * time.Hour), "expectedRevision": 1,
	}, http.StatusOK)
	if pending := list(second); pending["status"] != "access_required" || pending["feature"] != "connection" || pending["items"] != nil {
		t.Fatal("old client consent survived a policy revision")
	}
}

func TestMCPClientTrustRespectsScopeCeiling(t *testing.T) {
	f := newMCPServerFixture(t)
	manual, _, _ := f.grant(f.cookie, []string{"read", "write"})
	mine := f.call(manual, "canvas_create", map[string]any{"title": "已选画布", "idempotencyKey": "trust-canvas-chosen"})
	other := f.call(manual, "canvas_create", map[string]any{"title": "其它画布", "idempotencyKey": "trust-canvas-other"})
	f.fails(manual, "persona_record_list", map[string]any{}, false)
	c := f.installTrustClient(f.trustToken([]string{"read"}, mine["canvasId"].(string)))
	f.trustDecision(f.awaitingTrust(c, "connection", f.call(c.session, "capabilities_get", map[string]any{})), "always")
	if state := f.call(c.session, "canvas_get_state", map[string]any{"canvasId": mine["canvasId"]}); state["snapshotHash"] == nil {
		t.Fatal("selected canvas not accessible")
	}
	f.fails(c.session, "canvas_get_state", map[string]any{"canvasId": other["canvasId"]}, true)
	f.fails(c.session, "canvas_create", map[string]any{"title": "无权限", "idempotencyKey": "trust-canvas-denied"}, false)
	f.fails(c.session, "persona_record_list", map[string]any{}, false)
	if pending := f.access(http.MethodGet, "/trust", f.cookie, nil, http.StatusOK)["pending"]; pending != nil && len(pending.([]any)) != 0 {
		t.Fatal("manual or restricted authorization requested out-of-policy access")
	}
}
