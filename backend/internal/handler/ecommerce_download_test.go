package handler

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/service"
)

func TestEcommerceDownloadHTTPRequiresOwnerBeforeSendingBytes(t *testing.T) {
	router, db, dir := newGitHubSkillHTTPTest(t)
	if err := db.AutoMigrate(&model.Resource{}); err != nil {
		t.Fatal(err)
	}
	svc := service.New(repository.New(db), dir)
	t.Cleanup(func() { _ = svc.Close() })
	RegisterEcommerceRoutes(router.Group("/api"), svc)
	githubSkillHTTPRequest(t, router, http.MethodGet, "/api/ecommerce/download?resourceId=foreign", "", false, http.StatusUnauthorized)
	githubSkillHTTPRequest(t, router, http.MethodPost, "/api/ecommerce/download", "", false, http.StatusUnauthorized)
	foreign := model.Resource{ID: "foreign", UserID: "someone-else", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png"}
	if err := db.Create(&foreign).Error; err != nil {
		t.Fatal(err)
	}
	githubSkillHTTPRequest(t, router, http.MethodGet, "/api/ecommerce/download?resourceId=foreign", "", true, http.StatusNotFound)
	githubSkillHTTPRequest(t, router, http.MethodGet, "/api/ecommerce/download", "", true, http.StatusBadRequest)
	for _, body := range []string{"resourceId=foreign&groupId=main&groupId=set", "resourceId=foreign&groupId=../unknown"} {
		req := httptest.NewRequest(http.MethodPost, "/api/ecommerce/download", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: "github-session.github-test-token"})
		out := httptest.NewRecorder()
		router.ServeHTTP(out, req)
		if out.Code != http.StatusBadRequest || out.Header().Get("Content-Disposition") != "" {
			t.Fatalf("malformed groups reached archive writer: %d %s", out.Code, out.Body.String())
		}
	}
}
