package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/pquerna/otp/totp"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/service"
)

func totpHTTP(t *testing.T, router http.Handler, method, path, body string, cookie *http.Cookie, status int) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, "https://example.test/api"+path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != status {
		var failure struct{ Msg string }
		_ = json.Unmarshal(rec.Body.Bytes(), &failure)
		t.Fatalf("%s %s got %d, want %d: %s", method, path, rec.Code, status, failure.Msg)
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("%s %s must not be cached", method, path)
	}
	return rec
}

func totpResponseCookie(t *testing.T, rec *httptest.ResponseRecorder, name string, age int) *http.Cookie {
	t.Helper()
	for _, cookie := range rec.Result().Cookies() {
		if cookie.Name != name {
			continue
		}
		if !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteLaxMode || cookie.Domain != "" || cookie.MaxAge != age {
			t.Fatalf("invalid attributes for %s", name)
		}
		if age > 0 && (cookie.Value == "" || strings.Contains(rec.Body.String(), cookie.Value)) {
			t.Fatalf("%s missing credential or exposed it in the response", name)
		}
		return cookie
	}
	t.Fatalf("missing cookie %s", name)
	return nil
}

func TestTOTPLoginAndPolicyHTTP(t *testing.T) {
	router, db, _ := profileHandlerFixture(t, "sqlite")
	if err := db.Model(&model.User{}).Where("id = ?", "profile-user").Update("role", model.UserRoleAdmin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Where("user_id = ?", "profile-user").Delete(&model.AuthSession{}).Error; err != nil {
		t.Fatal(err)
	}
	login := totpHTTP(t, router, "POST", "/auth/login", `{"username":"profile-user","password":"old-password","acceptedTerms":true}`, nil, 200)
	var pending struct{ Data map[string]string }
	if json.Unmarshal(login.Body.Bytes(), &pending) != nil || len(pending.Data) != 1 || pending.Data["totp"] != "setup" || len(login.Result().Cookies()) != 1 {
		t.Fatal("password step must only return the pending setup")
	}
	challenge := totpResponseCookie(t, login, totpCookieName, 300)
	if challenge.Path != "/api/auth/totp" {
		t.Fatal("verification cookie is not restricted to the challenge endpoints")
	}
	var count int64
	if err := db.Model(&model.AuthSession{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("password step must not issue a session")
	}
	if err := db.Model(&model.LoginLog{}).Where("result = ?", "success").Count(&count).Error; err != nil || count != 0 {
		t.Fatal("password step must not log a successful login")
	}
	setup := totpHTTP(t, router, "GET", "/auth/totp/challenge", "", challenge, 200)
	var data struct {
		Data struct{ TOTP, Secret, URI string }
	}
	if json.Unmarshal(setup.Body.Bytes(), &data) != nil || data.Data.TOTP != "setup" || data.Data.Secret == "" || !strings.HasPrefix(data.Data.URI, "otpauth://totp/") {
		t.Fatal("invalid authenticator setup response")
	}
	code, err := totp.GenerateCode(data.Data.Secret, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	verified := totpHTTP(t, router, "POST", "/auth/totp/verify", `{"code":"`+code+`"}`, challenge, 200)
	totpResponseCookie(t, verified, totpCookieName, -1)
	admin := totpResponseCookie(t, verified, service.SessionCookieName, 12*3600)
	var done struct {
		Data struct {
			User          model.User
			RecoveryCodes []string
		}
	}
	if json.Unmarshal(verified.Body.Bytes(), &done) != nil || done.Data.User.ID != "profile-user" || len(done.Data.RecoveryCodes) != 10 || strings.Contains(verified.Body.String(), data.Data.Secret) {
		t.Fatal("setup must return the account and recovery codes once")
	}
	totpHTTP(t, router, "GET", "/auth/totp/challenge", "", challenge, 410)
	totpHTTP(t, router, "GET", "/admin/settings/totp", "", admin, 200)
	totpHTTP(t, router, "PUT", "/admin/settings/totp", `{"enabled":true}`, admin, 400)
	totpHTTP(t, router, "PUT", "/admin/settings/totp", `{"enabled":true,"requireAdmin":true,"requireUser":false,"allowUserDisable":true}`, admin, 200)
}

func TestTOTPOAuthRedirect(t *testing.T) {
	rec := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(rec)
	ctx.Request = httptest.NewRequest(http.MethodGet, "https://example.test/api/auth/oidc/callback", nil)
	const next = "/create?project=one&tab=two"
	redirectLogin(ctx, &service.AuthSessionResult{TOTP: "verify", Challenge: "test-pending-ticket"}, next)
	location, err := url.Parse(rec.Header().Get("Location"))
	if err != nil || rec.Code != http.StatusFound || location.Path != "/login" || location.Query().Get("totp") != "1" || location.Query().Get("next") != next {
		t.Fatal("pending OAuth login lost its return path")
	}
	cookie := totpResponseCookie(t, rec, totpCookieName, 300)
	if len(rec.Result().Cookies()) != 1 || strings.Contains(location.String(), cookie.Value) {
		t.Fatal("pending OAuth login must only set an HttpOnly pending cookie")
	}
}

func TestLoginLogsPasswordAndLogoutLifecycle(t *testing.T) {
	router, db, _ := profileHandlerFixture(t)
	rec := profileRequest(router, "POST", "/api/auth/login", `{"username":"profile-user","password":"old-password","acceptedTerms":true}`, "")
	if rec.Code != 200 {
		t.Fatalf("login: %d %s", rec.Code, rec.Body.String())
	}
	var cookie string
	for _, c := range rec.Result().Cookies() {
		if c.Name == service.SessionCookieName {
			cookie = c.Value
		}
	}
	if cookie == "" {
		t.Fatal("missing session")
	}
	var logs []map[string]any
	if err := db.Table("login_logs").Order("created_at").Find(&logs).Error; err != nil {
		t.Fatal(err)
	}
	if len(logs) != 1 || logs[0]["event"] != "login" || logs[0]["result"] != "success" || logs[0]["method"] != "password" {
		t.Fatalf("login logs: %#v", logs)
	}
	for i := 0; i < 2; i++ {
		rec = profileRequest(router, "POST", "/api/auth/logout", "", cookie)
		if rec.Code != 200 {
			t.Fatalf("logout: %d %s", rec.Code, rec.Body.String())
		}
	}
	logs = nil
	if err := db.Table("login_logs").Order("created_at").Find(&logs).Error; err != nil {
		t.Fatal(err)
	}
	if len(logs) != 2 || logs[1]["event"] != "logout" || logs[0]["session_ref"] != logs[1]["session_ref"] {
		t.Fatalf("logout logs: %#v", logs)
	}
}

func TestLoginLogsUseOnlyVisitorIP(t *testing.T) {
	for _, visitorIP := range []string{"203.0.113.10", "2001:db8::10", ""} {
		t.Run("visitor="+visitorIP, func(t *testing.T) {
			router, db, _ := profileHandlerFixture(t, "sqlite")
			request := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(`{"username":"profile-user","password":"old-password","acceptedTerms":true}`))
			request.Header.Set("Content-Type", "application/json")
			request.Header.Set("X-Forwarded-For", "198.51.100.20")
			request.Header.Set("X-Real-IP", "198.51.100.21")
			request.RemoteAddr = "192.0.2.30:1234"
			if visitorIP != "" {
				request.Header.Set("X-Visitor-IP", visitorIP)
			}
			response := httptest.NewRecorder()
			router.ServeHTTP(response, request)
			if response.Code != http.StatusOK {
				t.Fatalf("login: %d %s", response.Code, response.Body.String())
			}
			var logs []model.LoginLog
			if err := db.Find(&logs).Error; err != nil {
				t.Fatal(err)
			}
			if len(logs) != 1 || logs[0].Result != "success" || logs[0].IP != visitorIP {
				t.Fatalf("login must store only X-Visitor-IP %q: %#v", visitorIP, logs)
			}
		})
	}
}

func TestLoginLogsForgedAndExpiredLogoutDoNotRevokeOrLog(t *testing.T) {
	router, db, cookie := profileHandlerFixture(t)
	for _, value := range []string{"profile-session.forged-token", "", "invalid"} {
		rec := profileRequest(router, "POST", "/api/auth/logout", "", value)
		if rec.Code != 200 {
			t.Fatalf("invalid logout: %d", rec.Code)
		}
	}
	var count int64
	db.Model(&model.AuthSession{}).Where("id = ?", "profile-session").Count(&count)
	if count != 1 {
		t.Fatal("forged token revoked a real session")
	}
	db.Model(&model.LoginLog{}).Count(&count)
	if count != 0 {
		t.Fatal("invalid logout generated success logs")
	}
	db.Model(&model.AuthSession{}).Where("id = ?", "profile-session").Update("expires_at", time.Now().Add(-time.Hour))
	profileRequest(router, "POST", "/api/auth/logout", "", cookie)
	db.Model(&model.LoginLog{}).Count(&count)
	if count != 0 {
		t.Fatal("expired session logged as active logout")
	}
}

func TestLogoutExpectedUserDoesNotRevokeAnotherAccount(t *testing.T) {
	router, db, cookie := profileHandlerFixture(t)
	call := func(value, expected string, status int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/api/auth/logout", nil)
		if value != "" {
			req.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: value})
		}
		req.Header.Set("X-Canvas-Expected-User", expected)
		out := httptest.NewRecorder()
		router.ServeHTTP(out, req)
		if out.Code != status {
			t.Fatalf("logout status = %d, want %d", out.Code, status)
		}
		return out
	}
	if out := call(cookie, "previous-account", http.StatusForbidden); len(out.Result().Cookies()) != 0 {
		t.Fatal("rejected stale-account logout cleared the current account cookie")
	}
	call("profile-session.forged-token", "previous-account", http.StatusOK)
	call("", "previous-account", http.StatusOK)
	var count int64
	if err := db.Model(&model.AuthSession{}).Where("id = ?", "profile-session").Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("stale or forged logout changed the active session: count=%d err=%v", count, err)
	}
	if out := profileRequest(router, http.MethodGet, "/api/auth/profile", "", cookie); out.Code != http.StatusOK {
		t.Fatalf("active session stopped working: %d", out.Code)
	}
	call(cookie, "profile-user", http.StatusOK)
	call(cookie, "profile-user", http.StatusOK)
	if err := db.Model(&model.AuthSession{}).Where("id = ?", "profile-session").Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("owner logout did not revoke the session: count=%d err=%v", count, err)
	}
}

func TestCurrentUserForgedTokenDoesNotDeleteValidSession(t *testing.T) {
	router, db, cookie := profileHandlerFixture(t)
	if out := profileRequest(router, http.MethodGet, "/api/auth/profile", "", "profile-session.forged-token"); out.Code != http.StatusUnauthorized {
		t.Fatalf("forged token status = %d, want 401", out.Code)
	}
	var count int64
	if err := db.Model(&model.AuthSession{}).Where("id = ?", "profile-session").Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("forged token deleted a valid session: count=%d err=%v", count, err)
	}
	if out := profileRequest(router, http.MethodGet, "/api/auth/profile", "", cookie); out.Code != http.StatusOK {
		t.Fatalf("valid token rejected after forged attempt: %d", out.Code)
	}
}

func TestLoginLogsWriteFailureRollsBackSessionChanges(t *testing.T) {
	router, db, cookie := profileHandlerFixture(t)
	if err := db.Exec(`CREATE TRIGGER reject_success_login_log BEFORE INSERT ON login_logs WHEN NEW.result = 'success' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`).Error; err != nil {
		t.Fatal(err)
	}
	for _, req := range []struct{ path, body, cookie string }{
		{"/api/auth/login", `{"username":"profile-user","password":"old-password","acceptedTerms":true}`, ""},
		{"/api/auth/logout", "", cookie},
	} {
		rec := profileRequest(router, "POST", req.path, req.body, req.cookie)
		if rec.Code != 500 {
			t.Fatalf("write failure %s: %d %s", req.path, rec.Code, rec.Body.String())
		}
		if len(rec.Result().Cookies()) != 0 {
			t.Fatal("failed auth changed session cookie")
		}
	}
	var count int64
	if err := db.Model(&model.AuthSession{}).Count(&count).Error; err != nil || count != 2 {
		t.Fatalf("session transaction: %d %v", count, err)
	}
	if err := db.Model(&model.LoginLog{}).Where("result = ?", "success").Count(&count).Error; err != nil || count != 0 {
		t.Fatal("failed operation logged as success")
	}
}

func TestLoginLogsRejectedJSONAndSessionRefresh(t *testing.T) {
	router, db, cookie := profileHandlerFixture(t)
	bad := profileRequest(router, "POST", "/api/auth/login", "{broken-json", "")
	if bad.Code != 400 {
		t.Fatalf("bad JSON: %d", bad.Code)
	}
	for i := 0; i < 2; i++ {
		profileRequest(router, "GET", "/api/auth/session", "", cookie)
	}
	var events []model.LoginLog
	if err := db.Find(&events).Error; err != nil {
		t.Fatal(err)
	}
	if len(events) != 1 || events[0].Result != "failed" || events[0].Method != "password" || events[0].Account != "" {
		t.Fatalf("rejection/refresh: %#v", events)
	}
}

func TestLoginLogsAdminAccessAndFailedLogin(t *testing.T) {
	router, db, cookie := profileHandlerFixture(t)
	svc := service.New(repository.New(db), t.TempDir())
	t.Cleanup(func() { _ = svc.Close() })
	RegisterAdminRoutes(router.Group("/api"), svc)
	for _, path := range []string{"/api/admin/login-logs", "/api/admin/login-logs/missing"} {
		if rec := profileRequest(router, "GET", path, "", ""); rec.Code != 401 {
			t.Fatalf("anonymous %s: %d", path, rec.Code)
		}
		if rec := profileRequest(router, "GET", path, "", cookie); rec.Code != 403 {
			t.Fatalf("member %s: %d", path, rec.Code)
		}
	}
	rec := profileRequest(router, "POST", "/api/auth/login", `{"username":"unknown@example.com","password":"never-store-this","acceptedTerms":true}`, "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("failed login: %d", rec.Code)
	}
	if err := db.Model(&model.User{}).Where("id = ?", "profile-user").Update("role", model.UserRoleAdmin).Error; err != nil {
		t.Fatal(err)
	}
	rec = profileRequest(router, "GET", "/api/admin/login-logs?result=failed&method=password", "", cookie)
	if rec.Code != 200 {
		t.Fatalf("admin: %d %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "never-store-this") || strings.Contains(rec.Body.String(), "unknown@example.com") {
		t.Fatal("sensitive login input exposed")
	}
	var body struct {
		Data struct {
			Logs []struct {
				ID     string  `json:"id"`
				UserID *string `json:"userId"`
			}
			Total int
		}
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Data.Total != 1 || len(body.Data.Logs) != 1 || body.Data.Logs[0].UserID != nil {
		t.Fatalf("failed page: %s", rec.Body.String())
	}
	detail := profileRequest(router, "GET", "/api/admin/login-logs/"+body.Data.Logs[0].ID, "", cookie)
	if detail.Code != 200 {
		t.Fatalf("detail: %d", detail.Code)
	}
	if bad := profileRequest(router, "GET", "/api/admin/login-logs?event=invalid", "", cookie); bad.Code != 400 {
		t.Fatalf("invalid filter: %d", bad.Code)
	}
	for _, query := range []string{"method=invalid", "result=invalid", "ip=invalid", "from=invalid", "from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z", "page=-1"} {
		if bad := profileRequest(router, "GET", "/api/admin/login-logs?"+query, "", cookie); bad.Code != 400 {
			t.Fatalf("invalid query %s: %d", query, bad.Code)
		}
	}
	if missing := profileRequest(router, "GET", "/api/admin/login-logs/missing", "", cookie); missing.Code != 404 {
		t.Fatalf("missing detail: %d", missing.Code)
	}
}
