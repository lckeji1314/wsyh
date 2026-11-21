package handler

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/auth"
	"yingce/backend/internal/model"
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func TestUserDataIncrementalRoutesAreRegistered(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	RegisterUserDataRoutes(router.Group("/api"), &service.Service{})
	wanted := map[string]bool{
		"GET /api/canvas-projects":      false,
		"GET /api/canvas-projects/:id":  false,
		"POST /api/assets/batch":        false,
		"POST /api/assets/batch-delete": false,
	}
	for _, route := range router.Routes() {
		key := route.Method + " " + route.Path
		if _, exists := wanted[key]; exists {
			wanted[key] = true
		}
	}
	for route, found := range wanted {
		if !found {
			t.Errorf("missing route: %s", route)
		}
	}
}

func TestUserInspirationWriteRoutesRequireLoginAndDisableCaching(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	RegisterUserInspirationRoutes(router.Group("/api"), &service.Service{})
	for _, route := range []struct{ method, path string }{
		{"POST", "/api/inspirations"}, {"PUT", "/api/inspirations/user:test"}, {"DELETE", "/api/inspirations/user:test"},
	} {
		recorder := httptest.NewRecorder()
		router.ServeHTTP(recorder, httptest.NewRequest(route.method, route.path, nil))
		if recorder.Code != 401 || recorder.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s %s: status=%d cache=%q", route.method, route.path, recorder.Code, recorder.Header().Get("Cache-Control"))
		}
	}
}

func TestUserInspirationHTTPPrivatePublicLifecycle(t *testing.T) {
	t.Setenv("REDIS_URL", "")
	router, db, ownerCookie := profileHandlerFixture(t, "sqlite")
	RegisterUserInspirationRoutes(router.Group("/api"), runtimeService)
	RegisterInspirationFeedRoutes(router.Group("/api"), runtimeService)
	for _, role := range []model.UserRole{model.UserRoleUser, model.UserRoleAdmin} {
		id := "inspiration-" + string(role)
		if err := db.Create(&model.User{ID: id, Username: id, Role: role, Status: model.UserStatusActive}).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&model.AuthSession{ID: id, UserID: id, TokenHash: auth.HashToken("inspiration-http-token"), ExpiresAt: time.Now().Add(time.Hour)}).Error; err != nil {
			t.Fatal(err)
		}
	}
	readerCookie := "inspiration-user.inspiration-http-token"
	adminCookie := "inspiration-admin.inspiration-http-token"
	request := func(method, route, body, cookie string, want int) json.RawMessage {
		t.Helper()
		response := profileRequest(router, method, route, body, cookie)
		var envelope struct {
			Code int             `json:"code"`
			Data json.RawMessage `json:"data"`
		}
		if err := json.Unmarshal(response.Body.Bytes(), &envelope); err != nil || response.Code != want || (want < 400) != (envelope.Code == 0) {
			t.Fatalf("%s %s: status=%d body=%s error=%v", method, route, response.Code, response.Body.String(), err)
		}
		if strings.HasPrefix(route, "/api/inspirations") && response.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("user inspiration response must not be cached: %s %s", method, route)
		}
		return envelope.Data
	}
	list := func(cookie string, wantIDs ...string) {
		t.Helper()
		var payload struct {
			Entries []model.UserInspiration `json:"entries"`
		}
		data := request("GET", "/api/inspirations", "", cookie, 200)
		if err := json.Unmarshal(data, &payload); err != nil {
			t.Fatal(err)
		}
		if len(payload.Entries) != len(wantIDs) {
			t.Fatalf("list entries=%s, want IDs=%v", data, wantIDs)
		}
		for index, id := range wantIDs {
			if payload.Entries[index].ID != id {
				t.Fatalf("list entry ID=%s, want %s", payload.Entries[index].ID, id)
			}
		}
	}
	privateDraft := `{"title":"HTTP 私有灵感","description":"私有正文不得泄露","mode":"image","image":"https://example.com/cover.png","prompt":"仅作者可见","ownerId":"inspiration-user"}`
	created := request("POST", "/api/inspirations", privateDraft, ownerCookie, 200)
	var entry model.UserInspiration
	if err := json.Unmarshal(created, &entry); err != nil || entry.OwnerID != "profile-user" || entry.Visibility != "private" || !strings.HasPrefix(entry.ID, "user:") {
		t.Fatalf("create contract=%s, error=%v", created, err)
	}
	route := "/api/inspirations/" + entry.ID
	list(ownerCookie, entry.ID)
	list("")
	request("GET", route, "", "", 404)
	for _, cookie := range []string{readerCookie, adminCookie} {
		list(cookie)
		request("GET", route, "", cookie, 404)
		request("PUT", route, privateDraft, cookie, 404)
		request("DELETE", route, "", cookie, 404)
	}
	publicDraft := strings.TrimSuffix(privateDraft, "}") + `,"visibility":"public"}`
	request("PUT", route, publicDraft, ownerCookie, 200)
	list("", entry.ID)
	request("GET", route, "", "", 200)
	request("POST", "/api/inspirations", publicDraft, "", 401)
	request("PUT", route, privateDraft, "", 401)
	request("DELETE", route, "", "", 401)
	request("GET", route, "", "invalid-session", 401)
	for _, expectedUser := range []string{"guest", "another-account"} {
		response := httptest.NewRecorder()
		req := httptest.NewRequest("GET", route, nil)
		req.Header.Set("X-Canvas-Expected-User", expectedUser)
		router.ServeHTTP(response, req)
		wantStatus := 200
		if expectedUser != "guest" {
			wantStatus = 401
		}
		if response.Code != wantStatus {
			t.Fatalf("guest read with expected user %q: status=%d body=%s", expectedUser, response.Code, response.Body.String())
		}
	}
	request("PATCH", "/api/admin/settings/inspiration-feed", `{"hallEnabled":false,"enabled":false}`, adminCookie, 200)
	var feed struct {
		HallEnabled bool              `json:"hallEnabled"`
		Entries     []json.RawMessage `json:"entries"`
	}
	if err := json.Unmarshal(request("GET", "/api/public/inspirations/feed", "", "", 200), &feed); err != nil || feed.HallEnabled || len(feed.Entries) != 0 {
		t.Fatalf("disabled external feed=%#v, error=%v", feed, err)
	}
	for _, cookie := range []string{readerCookie, adminCookie} {
		list(cookie, entry.ID)
		data := request("GET", route, "", cookie, 200)
		if err := json.Unmarshal(data, &entry); err != nil || entry.Visibility != "public" || entry.Prompt != "仅作者可见" {
			t.Fatalf("public detail=%s, error=%v", data, err)
		}
		request("PUT", route, privateDraft, cookie, 403)
		request("DELETE", route, "", cookie, 403)
	}
	request("PUT", route, privateDraft, ownerCookie, 200)
	list("")
	request("GET", route, "", "", 404)
	for _, cookie := range []string{readerCookie, adminCookie} {
		list(cookie)
		request("GET", route, "", cookie, 404)
	}
	list(ownerCookie, entry.ID)
	var deleted struct {
		OK bool `json:"ok"`
	}
	if err := json.Unmarshal(request("DELETE", route, "", ownerCookie, 200), &deleted); err != nil || !deleted.OK {
		t.Fatalf("delete contract=%#v, error=%v", deleted, err)
	}
	list(ownerCookie)
	request("GET", route, "", ownerCookie, 404)
	request("GET", route, "", "", 404)
}

func TestCanvasProjectResponseETagChangesWithRevisionMetadata(t *testing.T) {
	project := &model.CanvasProject{Revision: 7, UpdatedAt: time.Date(2026, 9, 28, 12, 0, 0, 123000000, time.UTC)}
	first := canvasProjectResponseETag(project)
	if first != `W/"canvas-7"` {
		t.Fatalf("unexpected canvas ETag: %s", first)
	}
	if !ifNoneMatch(`"canvas-7"`, first) || !ifNoneMatch(first, first) {
		t.Fatal("strong and weak validators should match for conditional GET")
	}
	project.Revision++
	if first == canvasProjectResponseETag(project) {
		t.Fatal("revision change must invalidate the canvas ETag")
	}
}

func TestAcceptsGzipHonorsQualityAndWildcard(t *testing.T) {
	for _, test := range []struct {
		header string
		want   bool
	}{
		{header: "gzip, br", want: true},
		{header: "gzip;q=0, *;q=1", want: false},
		{header: "br, *;q=0.5", want: true},
		{header: "br, gzip;q=0.2", want: true},
		{header: "br, gzip;q=0", want: false},
	} {
		if got := acceptsGzip(test.header); got != test.want {
			t.Errorf("acceptsGzip(%q) = %v, want %v", test.header, got, test.want)
		}
	}
}

func TestOkCanvasProjectCompressesLargeResponses(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)
	ctx.Request = httptest.NewRequest("GET", "/api/canvas-projects/canvas", nil)
	ctx.Request.Header.Set("Accept-Encoding", "gzip")
	project := json.RawMessage(`{"nodes":["` + strings.Repeat("x", 2048) + `"]}`)

	okCanvasProject(ctx, project)

	if got := recorder.Header().Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", got)
	}
	reader, err := gzip.NewReader(bytes.NewReader(recorder.Body.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if err := reader.Close(); err != nil {
		t.Fatal(err)
	}
	if !json.Valid(body) {
		t.Fatalf("decompressed response is not valid JSON: %s", body)
	}
}
