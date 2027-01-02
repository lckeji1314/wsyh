package handler

import (
	"encoding/json"
	"net/http"
	"testing"

	"yingce/backend/internal/ecommerceskills"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/service"
)

func TestEcommerceManagedSkillsHTTPRequiresAdministratorAndPersistsSwitch(t *testing.T) {
	router, db, dir := newGitHubSkillHTTPTest(t)
	if err := db.AutoMigrate(&model.SystemSetting{}, &model.AdminAuditEvent{}); err != nil {
		t.Fatal(err)
	}
	svc := service.New(repository.New(db), dir)
	t.Cleanup(func() { _ = svc.Close() })
	RegisterEcommerceRoutes(router.Group("/api"), svc)
	const endpoint = "/api/admin/ecommerce/skills"
	githubSkillHTTPRequest(t, router, http.MethodGet, endpoint, "", false, http.StatusUnauthorized)
	githubSkillHTTPRequest(t, router, http.MethodGet, endpoint, "", true, http.StatusForbidden)
	githubSkillHTTPRequest(t, router, http.MethodPost, endpoint+"/install", "", false, http.StatusUnauthorized)
	githubSkillHTTPRequest(t, router, http.MethodPost, endpoint+"/install", "", true, http.StatusForbidden)
	githubSkillHTTPRequest(t, router, http.MethodPost, endpoint+"/install/github", `{"url":"https://github.com/example/repo"}`, true, http.StatusForbidden)
	githubSkillHTTPRequest(t, router, http.MethodPatch, endpoint+"/unknown/name", `{"name":"test"}`, true, http.StatusForbidden)
	const saleImage = "/ecom-selling-point-infographic"
	githubSkillHTTPRequest(t, router, http.MethodPatch, endpoint+saleImage, `{"enabled":false}`, true, http.StatusForbidden)
	for _, route := range []struct{ method, suffix string }{
		{http.MethodGet, "/versions"},
		{http.MethodPost, "/rollback"},
	} {
		githubSkillHTTPRequest(t, router, route.method, endpoint+saleImage+route.suffix, "", false, http.StatusUnauthorized)
		githubSkillHTTPRequest(t, router, route.method, endpoint+saleImage+route.suffix, "", true, http.StatusForbidden)
	}
	if err := db.Model(&model.User{}).Where("id = ?", "github-owner").Update("role", model.UserRoleAdmin).Error; err != nil {
		t.Fatal(err)
	}
	var page struct {
		Data struct {
			Skills []struct {
				ID               string `json:"id"`
				Enabled          bool   `json:"enabled"`
				CurrentVersionID string `json:"currentVersionId"`
			} `json:"skills"`
		} `json:"data"`
	}
	if err := json.Unmarshal(githubSkillHTTPRequest(t, router, http.MethodGet, endpoint, "", true, http.StatusOK), &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Data.Skills) != len(ecommerceskills.ManagedCatalog()) {
		t.Fatal("installed skill catalog missing")
	}
	var history struct {
		Data struct {
			SkillID          string `json:"skillId"`
			CurrentVersionID string `json:"currentVersionId"`
			Items            []struct {
				ID string `json:"id"`
			} `json:"items"`
		} `json:"data"`
	}
	if err := json.Unmarshal(githubSkillHTTPRequest(t, router, http.MethodGet, endpoint+saleImage+"/versions?page=1&pageSize=20", "", true, http.StatusOK), &history); err != nil {
		t.Fatal(err)
	}
	if "/"+history.Data.SkillID != saleImage || history.Data.CurrentVersionID == "" || len(history.Data.Items) != 1 || history.Data.Items[0].ID != history.Data.CurrentVersionID {
		t.Fatal("fresh installation should have its current version in history")
	}
	githubSkillHTTPRequest(t, router, http.MethodPost, endpoint+saleImage+"/rollback", `{"versionId":"foo","currentVersionId":"bar","source":"untrusted"}`, true, http.StatusBadRequest)
	githubSkillHTTPRequest(t, router, http.MethodPatch, endpoint+saleImage, `{}`, true, http.StatusBadRequest)
	githubSkillHTTPRequest(t, router, http.MethodPatch, endpoint+"/unknown", `{"enabled":true}`, true, http.StatusBadRequest)
	githubSkillHTTPRequest(t, router, http.MethodPatch, endpoint+saleImage, `{"enabled":false}`, true, http.StatusOK)
	if err := json.Unmarshal(githubSkillHTTPRequest(t, router, http.MethodGet, endpoint, "", true, http.StatusOK), &page); err != nil {
		t.Fatal(err)
	}
	for _, skill := range page.Data.Skills {
		if "/"+skill.ID == saleImage && (skill.Enabled || skill.CurrentVersionID != history.Data.CurrentVersionID) {
			t.Fatal("disabling should keep the current version and stay disabled after reload")
		}
	}
	var audit int64
	db.Model(&model.AdminAuditEvent{}).Where("action = ?", "ecommerce_skill.enabled").Count(&audit)
	if audit != 1 {
		t.Fatalf("audit records=%d", audit)
	}
}
