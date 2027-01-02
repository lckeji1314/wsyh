package handler

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"yingce/backend/internal/app"
	"yingce/backend/internal/auth"
	"yingce/backend/internal/database"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func TestAppearanceRoutesAreRegistered(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	RegisterAppearanceRoutes(router.Group("/api"), &service.Service{})
	wanted := map[string]bool{
		"GET /api/public/appearance/updates/:id":              false,
		"GET /api/admin/settings/appearance/updates/:id":      false,
		"POST /api/admin/settings/appearance/live2d":          false,
		"GET /api/admin/settings/appearance/live2d/:id/*file": false,
		"GET /api/public/appearance/live2d/:id/*file":         false,
		"POST /api/admin/settings/appearance/avatar-bundles":  false,
		"GET /api/admin/settings/appearance/avatar/:id/*file": false,
		"GET /api/public/appearance/avatar/:id/*file":         false,
		"GET /api/public/appearance":                          false,
		"GET /api/public/appearance/assets/:slot":             false,
		"GET /api/admin/settings/appearance":                  false,
		"PATCH /api/admin/settings/appearance":                false,
		"DELETE /api/admin/settings/appearance":               false,
		"POST /api/admin/settings/appearance/assets/:slot":    false,
	}
	for _, route := range router.Routes() {
		key := route.Method + " " + route.Path
		if _, exists := wanted[key]; exists {
			wanted[key] = true
		}
	}
	for route, found := range wanted {
		if !found {
			t.Errorf("route %s is not registered", route)
		}
	}
}

func TestAppearanceRejectsRetiredSkinSettings(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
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
	for _, role := range []model.UserRole{model.UserRoleAdmin, model.UserRoleUser} {
		if err := db.Create(&model.User{ID: string(role), Username: string(role), Role: role, Status: model.UserStatusActive}).Error; err != nil {
			t.Fatal(err)
		}
		session := model.AuthSession{ID: string(role), UserID: string(role), TokenHash: auth.HashToken("appearance-test"), ExpiresAt: time.Now().Add(time.Hour)}
		if err := db.Create(&session).Error; err != nil {
			t.Fatal(err)
		}
	}
	svc := service.New(repository.New(db), t.TempDir())
	t.Cleanup(func() { _ = svc.Close() })
	router := gin.New()
	RegisterAppearanceRoutes(router.Group("/api"), svc)
	patch := func(role model.UserRole, body string, want int) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPatch, "/api/admin/settings/appearance", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if role != "" {
			req.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: string(role) + ".appearance-test"})
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Fatalf("appearance update: got %d, want %d: %s", rec.Code, want, rec.Body.String())
		}
	}
	patch("", `{}`, http.StatusUnauthorized)
	patch(model.UserRoleUser, `{}`, http.StatusForbidden)
	patch(model.UserRoleAdmin, `{"brandName":"原品牌"}`, http.StatusOK)
	patch(model.UserRoleAdmin, `{"brandName":"不能写入","skinId":"custom"}`, http.StatusBadRequest)
	patch(model.UserRoleAdmin, `{"skinThemes":[]}`, http.StatusBadRequest)
	patch(model.UserRoleAdmin, `{"activeSkin":{}}`, http.StatusBadRequest)
	public, err := svc.Appearance()
	if err != nil || public.BrandName != "原品牌" {
		t.Fatalf("failed update changed appearance: %+v, %v", public, err)
	}
}

func TestAppearanceUpdateAnnouncementMediaRangeAndDisabledAccess(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := gorm.Open(sqlite.Open("file:appearance-handler-range?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "resources"), 0750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "resources", "fixture.mp4"), []byte("video-data"), 0640); err != nil {
		t.Fatal(err)
	}
	resource := model.Resource{ID: "fixture-video", UserID: "admin", Kind: "video", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "fixture.mp4", MimeType: "video/mp4", Size: 10}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	svc := service.New(repository.New(db), dir)
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	setting, err := svc.AdminAppearance(admin)
	if err != nil {
		t.Fatal(err)
	}
	setting.Updates = app.UpdateAnnouncement{Enabled: true, CurrentVersion: "v2", Releases: []app.UpdateRelease{{ID: "r1", Version: "v2", Blocks: []app.UpdateBlock{{ID: "b1", Type: "video", ResourceID: resource.ID, Layout: "full"}}}}}
	if _, err := svc.UpdateAppearance(admin, setting.AppearanceSetting); err != nil {
		t.Fatal(err)
	}
	router := gin.New()
	RegisterAppearanceRoutes(router.Group("/api"), svc)
	req := httptest.NewRequest(http.MethodGet, "/api/public/appearance/updates/fixture-video", nil)
	req.Header.Set("Range", "bytes=0-3")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != 206 || rec.Body.String() != "vide" || rec.Header().Get("Content-Range") != "bytes 0-3/10" {
		t.Fatalf("Range HTTP response: %d %q %v", rec.Code, rec.Body.String(), rec.Header())
	}
	preview := httptest.NewRecorder()
	router.ServeHTTP(preview, httptest.NewRequest(http.MethodGet, "/api/admin/settings/appearance/updates/fixture-video", nil))
	if preview.Code != 401 {
		t.Fatalf("anonymous admin preview: %d", preview.Code)
	}
	setting.Updates.Enabled = false
	if _, err := svc.UpdateAppearance(admin, setting.AppearanceSetting); err != nil {
		t.Fatal(err)
	}
	disabled := httptest.NewRecorder()
	router.ServeHTTP(disabled, req)
	if disabled.Code != 404 {
		t.Fatalf("disabled public media: %d", disabled.Code)
	}
}

func TestAppearanceLogoContentVersionCachingAndReplacement(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := gorm.Open(sqlite.Open("file:appearance-logo-handler?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "resources"), 0o750); err != nil {
		t.Fatal(err)
	}
	for i, id := range []string{"first-logo", "second-logo"} {
		picture := image.NewNRGBA(image.Rect(0, 0, 1024, 512))
		for y := 0; y < 512; y++ {
			for x := 256; x < 1024; x++ {
				picture.SetNRGBA(x, y, color.NRGBA{R: uint8(40 + i*100), G: 180, B: 90, A: 128})
			}
		}
		var encoded bytes.Buffer
		if err := png.Encode(&encoded, picture); err != nil {
			t.Fatal(err)
		}
		resource := model.Resource{ID: id, UserID: "admin", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: id + ".png", MimeType: "image/png", Size: int64(encoded.Len())}
		if err := db.Create(&resource).Error; err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "resources", resource.ObjectKey), encoded.Bytes(), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	svc := service.New(repository.New(db), dir)
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	setting, err := svc.AdminAppearance(admin)
	if err != nil {
		t.Fatal(err)
	}
	setting.LogoResourceID = "first-logo"
	updated, err := svc.UpdateAppearance(admin, setting.AppearanceSetting)
	if err != nil {
		t.Fatal(err)
	}
	router := gin.New()
	RegisterAppearanceRoutes(router.Group("/api"), svc)
	request := func(method, url, etag string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, url, nil)
		if etag != "" {
			req.Header.Set("If-None-Match", etag)
		}
		out := httptest.NewRecorder()
		router.ServeHTTP(out, req)
		return out
	}
	url := updated.Public.LogoURL
	first := request(http.MethodGet, url, "")
	if first.Code != 200 || first.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" || first.Header().Get("ETag") == "" {
		t.Fatalf("versioned logo: %d %v", first.Code, first.Header())
	}
	config, _, err := image.DecodeConfig(bytes.NewReader(first.Body.Bytes()))
	if err != nil || config.Width != 512 || config.Height != 256 {
		t.Fatalf("logo representation: %v %v", config, err)
	}
	cached := request(http.MethodGet, url, first.Header().Get("ETag"))
	if cached.Code != http.StatusNotModified || cached.Body.Len() != 0 || cached.Header().Get("Cache-Control") != first.Header().Get("Cache-Control") {
		t.Fatalf("conditional logo: %d %v", cached.Code, cached.Header())
	}
	head := request(http.MethodHead, url, "")
	if head.Code != http.StatusOK || head.Body.Len() != 0 || head.Header().Get("Content-Length") != first.Header().Get("Content-Length") {
		t.Fatalf("HEAD logo: %d %v", head.Code, head.Header())
	}
	unversioned := request(http.MethodGet, "/api/public/appearance/assets/logo", "")
	if unversioned.Code != 200 || strings.Contains(unversioned.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("unversioned logo: %d %v", unversioned.Code, unversioned.Header())
	}
	setting.LogoResourceID = "second-logo"
	replaced, err := svc.UpdateAppearance(admin, setting.AppearanceSetting)
	if err != nil || replaced.Public.LogoURL == url {
		t.Fatalf("replacement did not change URL: %v", err)
	}
	stale := request(http.MethodGet, url, first.Header().Get("ETag"))
	if stale.Code != http.StatusTemporaryRedirect || stale.Header().Get("Location") != replaced.Public.LogoURL || stale.Header().Get("Cache-Control") != "no-store" || stale.Body.Len() != 0 {
		t.Fatalf("stale logo URL: %d %v", stale.Code, stale.Header())
	}
	if _, err := svc.ResetAppearance(admin); err != nil {
		t.Fatal(err)
	}
	removed := request(http.MethodGet, replaced.Public.LogoURL, "")
	if removed.Code != http.StatusNotFound || removed.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("removed logo: %d %v", removed.Code, removed.Header())
	}
}
