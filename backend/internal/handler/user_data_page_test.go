package handler

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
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
	for _, route := range router.Routes() {
		if strings.Contains(route.Path, "/revisions/") && strings.Contains(route.Path, "/resources/") {
			t.Fatalf("retired inspiration media proxy is still registered: %s", route.Path)
		}
	}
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

func TestUserInspirationHTTPPublicLifecycle(t *testing.T) {
	t.Setenv("REDIS_URL", "")
	router, db, ownerCookie := profileHandlerFixture(t, "sqlite")
	RegisterUserInspirationRoutes(router.Group("/api"), runtimeService)
	RegisterSiteMetadataRoutes(router, runtimeService)
	checkHome := func(title string) {
		t.Helper()
		// 即使携带作者身份，首页也只能使用匿名公开列表。
		response := profileRequest(router, "GET", "/_home/summary", "", ownerCookie)
		body := response.Body.String()
		if response.Code != 200 || !strings.Contains(body, "<h1>万世映画</h1>") || !strings.Contains(body, "自由画布") ||
			strings.Contains(body, "所有人可见") || strings.Contains(body, "profile-user") ||
			strings.Contains(body, "HTTP 公开灵感") != (title != "") ||
			(title != "" && (!strings.Contains(body, title) || !strings.Contains(body, "https://example.com/work.png"))) {
			t.Fatalf("unexpected public home for %q: %s", title, body)
		}
	}
	if err := db.Model(&model.User{}).Where("id = ?", "profile-user").Updates(map[string]any{"display_name": "灵感作者", "avatar_mode": "custom", "avatar_version": "preview-avatar"}).Error; err != nil {
		t.Fatal(err)
	}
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
	const staleCookie = "removed-session.old-token"
	const recommended = "/api/inspirations?page=1&pageSize=24&media=all&feed=recommended"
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
	draft := `{"title":"HTTP 公开灵感","mode":"image","workUrl":"https://example.com/work.png","prompt":"所有人可见"}`
	created := request("POST", "/api/inspirations", draft, ownerCookie, 200)
	var entry model.UserInspiration
	if err := json.Unmarshal(created, &entry); err != nil || entry.OwnerID != "profile-user" || !strings.HasPrefix(entry.ID, "user:") || entry.Image != "https://example.com/work.png" || entry.WorkURL != "https://example.com/work.png" || entry.Status != model.InspirationPending {
		t.Fatalf("create contract=%s, error=%v", created, err)
	}
	route := "/api/inspirations/" + entry.ID
	preview := func(cookie, status, title string, revision int64) {
		t.Helper()
		data := request("GET", route+"/preview", "", cookie, 200)
		var result model.UserInspiration
		if err := json.Unmarshal(data, &result); err != nil || result.ID != entry.ID || result.OwnerID != entry.OwnerID || result.Title != title || result.Mode != "image" || result.Image != entry.Image || result.WorkURL != entry.WorkURL || result.Prompt != "所有人可见" || result.Status != status || result.Revision != revision {
			t.Fatalf("preview contract=%s, error=%v", data, err)
		}
		if result.Author == nil || result.Author.ID != entry.OwnerID || result.Author.Name != "灵感作者" || result.Author.AvatarURL == "" {
			t.Fatalf("preview lost author: %#v", result.Author)
		}
	}
	list(ownerCookie, entry.ID)
	list(readerCookie)
	list("")
	checkHome("")
	request("GET", route, "", "", 404)
	preview(ownerCookie, model.InspirationPending, entry.Title, 1)
	request("GET", route+"/preview", "", "", 404)
	request("GET", route+"/preview", "", readerCookie, 404)
	request("GET", "/api/admin/inspirations?status=pending&page=1&pageSize=20", "", readerCookie, 403)
	var adminListed struct {
		Entries  []model.UserInspiration `json:"entries"`
		Total    int64                   `json:"total"`
		Page     int                     `json:"page"`
		PageSize int                     `json:"pageSize"`
	}
	adminRaw := request("GET", "/api/admin/inspirations?status=pending&page=1&pageSize=20", "", adminCookie, 200)
	if err := json.Unmarshal(adminRaw, &adminListed); err != nil || adminListed.Total != 1 || adminListed.Page != 1 || adminListed.PageSize != 20 || len(adminListed.Entries) != 1 || adminListed.Entries[0].ID != entry.ID || adminListed.Entries[0].Prompt != "" || adminListed.Entries[0].References == nil || len(adminListed.Entries[0].References) != 0 {
		t.Fatalf("admin pending list=%s, parsed=%#v, error=%v", adminRaw, adminListed, err)
	}
	request("POST", "/api/admin/inspirations/"+entry.ID+"/review", `{"revision":1,"approved":true}`, readerCookie, 403)
	request("POST", "/api/admin/inspirations/"+entry.ID+"/review", `{"revision":1,"approved":true}`, adminCookie, 200)
	for _, query := range []string{`{"page":1,"pageSize":24,"feed":"favorites","favoriteIds":["` + entry.ID + `"],"media":"image"}`, `{"feed":"favorites","favoriteIds":[]}`} {
		var page struct {
			Entries []model.UserInspiration `json:"entries"`
		}
		data := request("POST", "/api/inspirations/query", query, "", 200)
		if err := json.Unmarshal(data, &page); err != nil {
			t.Fatal(err)
		}
		want := 1
		if query == `{"feed":"favorites","favoriteIds":[]}` {
			want = 0
		}
		if len(page.Entries) != want {
			t.Fatalf("filtered query %s returned %d entries, want %d", query, len(page.Entries), want)
		}
	}
	list(readerCookie, entry.ID)
	list(adminCookie, entry.ID)
	list("", entry.ID)
	checkHome(entry.Title)
	preview("", model.InspirationApproved, entry.Title, 1)
	preview(readerCookie, model.InspirationApproved, entry.Title, 1)
	var listed struct {
		Entries []map[string]any `json:"entries"`
	}
	if err := json.Unmarshal(request("GET", "/api/inspirations", "", "", 200), &listed); err != nil || len(listed.Entries) != 1 {
		t.Fatalf("read list: %#v, %v", listed, err)
	}
	for _, key := range []string{"prompt", "references", "canvas", "canvasId", "coverResourceId", "workResourceId"} {
		if _, present := listed.Entries[0][key]; present {
			t.Fatalf("list unexpectedly contains %s: %#v", key, listed.Entries[0])
		}
	}
	if listed.Entries[0]["image"] != "https://example.com/work.png" || listed.Entries[0]["workUrl"] != "https://example.com/work.png" {
		t.Fatalf("list lost preview URLs: %#v", listed.Entries[0])
	}
	listedAuthor, valid := listed.Entries[0]["author"].(map[string]any)
	if !valid || listedAuthor["id"] != entry.OwnerID || listedAuthor["name"] != "灵感作者" || listedAuthor["avatarUrl"] != entry.Author.AvatarURL || entry.Author.AvatarURL == "" {
		t.Fatalf("list lost preview author: %#v", listed.Entries[0])
	}
	var detail map[string]any
	if err := json.Unmarshal(request("GET", route, "", "", 200), &detail); err != nil || detail["prompt"] != "所有人可见" || detail["revision"] != float64(1) || detail["status"] != model.InspirationApproved {
		t.Fatalf("detail contract=%#v, error=%v", detail, err)
	}
	for _, key := range []string{"id", "title", "category", "image", "workUrl", "mode", "ownerId", "author"} {
		if _, present := detail[key]; present {
			t.Fatalf("detail unexpectedly repeats %s: %#v", key, detail)
		}
	}
	request("POST", "/api/inspirations", draft, "", 401)
	request("PUT", route, draft, "", 401)
	request("DELETE", route, "", "", 401)
	if err := db.Model(&model.AuthSession{}).Where("id = ?", "profile-other-session").Update("expires_at", time.Now().Add(-time.Hour)).Error; err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		cookie, expectedUser string
		want                 int
	}{
		{"profile-other-session.other-token", "guest", 200},
		{staleCookie, "", 200},
		{"profile-session.wrong-token", "guest", 200},
		{staleCookie, "profile-user", 401},
		{ownerCookie, "another-account", 403},
		{ownerCookie, "guest", 403},
		{ownerCookie, "profile-user", 200},
	} {
		req := httptest.NewRequest("GET", recommended, nil)
		req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: tc.cookie})
		if tc.expectedUser != "" {
			req.Header.Set("X-Canvas-Expected-User", tc.expectedUser)
		}
		response := httptest.NewRecorder()
		router.ServeHTTP(response, req)
		if response.Code != tc.want || response.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("recommended expected user %q: status=%d want %d, body=%s", tc.expectedUser, response.Code, tc.want, response.Body.String())
			continue
		}
		if tc.want == 200 {
			var page struct {
				Data struct {
					Entries []model.UserInspiration `json:"entries"`
				} `json:"data"`
			}
			if err := json.Unmarshal(response.Body.Bytes(), &page); err != nil || len(page.Data.Entries) != 1 || page.Data.Entries[0].ID != entry.ID || page.Data.Entries[0].Status != model.InspirationApproved {
				t.Errorf("unexpected recommended response: %s", response.Body.String())
			}
		}
	}
	request("GET", route, "", staleCookie, 200)
	preview(staleCookie, model.InspirationApproved, entry.Title, 1)
	request("GET", route+"/preview", "", "invalid-session", 200)
	request("POST", "/api/inspirations/query", `{"feed":"recommended"}`, staleCookie, 200)
	request("POST", "/api/inspirations", draft, staleCookie, 401)
	request("PUT", route, draft, staleCookie, 401)
	request("DELETE", route, "", staleCookie, 401)
	request("POST", route+"/canvas/copy", `{"revision":1}`, staleCookie, 401)
	request("POST", "/api/admin/inspirations/"+entry.ID+"/review", `{"revision":1,"approved":true}`, staleCookie, 401)
	for _, cookie := range []string{readerCookie, adminCookie} {
		request("PUT", route, draft, cookie, 403)
		request("DELETE", route, "", cookie, 403)
	}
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
	updatedDraft := `{"revision":1,"title":"HTTP 公开灵感 2","mode":"image","workUrl":"https://example.com/work.png","prompt":"所有人可见"}`
	request("PUT", route, updatedDraft, ownerCookie, 200)
	checkHome("")
	list("")
	list(staleCookie)
	request("GET", route, "", staleCookie, 404)
	request("GET", route+"/preview", "", staleCookie, 404)
	request("GET", route+"/canvas?revision=2", "", staleCookie, 404)
	request("GET", route+"/author-avatar?revision=2&v=preview-avatar", "", staleCookie, 404)
	preview(ownerCookie, model.InspirationPending, "HTTP 公开灵感 2", 2)
	request("GET", route+"/preview", "", "", 404)
	request("POST", "/api/admin/inspirations/"+entry.ID+"/review", `{"revision":1,"approved":true}`, adminCookie, 409)
	request("POST", "/api/admin/inspirations/"+entry.ID+"/review", `{"revision":2,"approved":true}`, adminCookie, 200)
	list("", entry.ID)
	checkHome("HTTP 公开灵感 2")
	preview("", model.InspirationApproved, "HTTP 公开灵感 2", 2)
	var readerEntry model.UserInspiration
	if err := json.Unmarshal(request("GET", route, "", readerCookie, 200), &readerEntry); err != nil || readerEntry.Revision != 2 || readerEntry.Prompt != "所有人可见" {
		t.Fatalf("public detail after update=%#v, error=%v", readerEntry, err)
	}
	if err := db.Model(&model.UserInspiration{}).Where("id = ?", entry.ID).Update("canvas_snapshot", `{"title":"公开快照","nodes":[]}`).Error; err != nil {
		t.Fatal(err)
	}
	var share service.PublicCanvasShare
	if err := json.Unmarshal(request("GET", route+"/canvas?revision=2", "", staleCookie, 200), &share); err != nil || share.Project["title"] != "公开快照" {
		t.Fatalf("guest canvas=%#v, error=%v", share, err)
	}
	request("GET", route+"/canvas?revision=1", "", staleCookie, 404)
	avatar := model.UserAvatar{UserID: entry.OwnerID, Data: []byte("public-avatar")}
	if err := db.Create(&avatar).Error; err != nil {
		t.Fatal(err)
	}
	image := profileRequest(router, "GET", route+"/author-avatar?revision=2&v=preview-avatar", "", staleCookie)
	if image.Code != http.StatusOK || !bytes.Equal(image.Body.Bytes(), avatar.Data) || image.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("guest author avatar: status=%d cache=%q", image.Code, image.Header().Get("Cache-Control"))
	}
	if err := db.Model(&model.User{}).Where("id = ?", "inspiration-user").Update("status", model.UserStatusDisabled).Error; err != nil {
		t.Fatal(err)
	}
	request("GET", recommended, "", readerCookie, 403)
	var deleted struct {
		OK bool `json:"ok"`
	}
	if err := json.Unmarshal(request("DELETE", route, "", ownerCookie, 200), &deleted); err != nil || !deleted.OK {
		t.Fatalf("delete contract=%#v, error=%v", deleted, err)
	}
	list(ownerCookie)
	list("")
	checkHome("")
	request("GET", route, "", ownerCookie, 404)
	request("GET", route, "", "", 404)
	request("GET", route+"/preview", "", ownerCookie, 404)
	request("GET", route+"/preview", "", "", 404)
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
