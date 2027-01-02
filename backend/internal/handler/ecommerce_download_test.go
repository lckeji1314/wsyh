package handler

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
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

func TestEcommerceDownloadBatchRechecksSelectionAndStreamsOneCopy(t *testing.T) {
	router, db, dir := newGitHubSkillHTTPTest(t)
	if err := db.AutoMigrate(&model.SystemSetting{}, &model.EcommerceProject{}, &model.EcommerceRound{}, &model.EcommerceDeliverySelection{}, &model.EcommerceBatch{}, &model.EcommerceBatchItem{}, &model.Task{}, &model.TaskResourceReference{}, &model.Resource{}, &model.EcommerceDeliverable{}, &model.EcommerceQualityReview{}); err != nil {
		t.Fatal(err)
	}
	const owner = "github-owner"
	const base = "/api/ecommerce/batches/published/delivery/"
	insert := func(row any) {
		t.Helper()
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	insert(&model.SystemSetting{Key: "feature_availability", ValueJSON: `{"ecommerceEnabled":true,"imageWorkbenchEnabled":true}`})
	insert(&model.EcommerceProject{ID: "shop", UserID: owner, ActiveRoundID: "round", DraftJSON: `{"language":"中文"}`, PlanJSON: `{"images":[{"id":"first","taskId":"first","language":"中文","layoutMode":"precise"},{"id":"alias","taskId":"alias","language":"中文","layoutMode":"precise"},{"id":"layout","taskId":"layout","language":"中文","layoutMode":"precise"},{"id":"large","taskId":"large","language":"中文"}]}`})
	insert(&model.EcommerceBatch{ID: "published", UserID: owner, IdempotencyKey: "test", Status: "completed"})
	insert(&model.EcommerceBatch{ID: "other", UserID: "foreign", IdempotencyKey: "test", Status: "completed"})
	for _, id := range []string{"original", "adopted", "oversized"} {
		size := int64(7)
		if id == "oversized" {
			size = 2 << 30
		}
		insert(&model.Resource{ID: id, UserID: owner, Provider: "local", Status: model.ResourceStatusReady, Kind: "image", MimeType: "image/png", Size: size, ObjectKey: id + ".png"})
	}
	if err := os.MkdirAll(filepath.Join(dir, "resources"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "resources", "adopted.png"), []byte("adopted"), 0o600); err != nil {
		t.Fatal(err)
	}
	selectionKey := func(round, imageID, taskID string) string {
		t.Helper()
		key, err := json.Marshal([]any{"ecommerce-delivery-v1", owner, "shop", round, imageID, taskID, 0, "original", 0})
		if err != nil {
			t.Fatal(err)
		}
		digest := sha256.Sum256(key)
		return hex.EncodeToString(digest[:])
	}
	for index, id := range []string{"first", "alias", "layout", "large"} {
		source, mode := "original", "precise"
		if id == "large" {
			source, mode = "oversized", ""
		}
		insert(&model.Task{ID: id, UserID: owner, ProjectID: "shop", Type: "canvas_image", Status: model.TaskStatusSucceeded, ResultJSON: `{"images":[{"resourceId":"` + source + `"}]}`})
		insert(&model.TaskResourceReference{TaskID: id, Role: model.TaskResourceResult, ResourceID: source})
		insert(&model.EcommerceBatchItem{ID: id, BatchID: "published", UserID: owner, Ordinal: index, ProjectID: "shop", RoundID: "round", ProjectName: "=危险/../商品", GroupID: "main", SkuName: "蓝色", Language: "中文", ImageID: id, ImageName: "图", TaskID: id, ResourceID: source, Status: "succeeded", LayoutMode: mode})
		// "first" retains a version-eight selection. "alias" uses the current
		// selection model. Only another round has a composition for "layout".
		if index < 3 {
			var selectionID string
			if id != "first" {
				round := "round"
				if id == "layout" {
					round = "other-round"
				}
				selectionID = selectionKey(round, id, id)
				insert(&model.EcommerceDeliverySelection{ID: selectionID, UserID: owner, ProjectID: "shop", RoundID: round, ImageID: id, TaskID: id, SourceResourceID: source, Revision: 3, SelectedID: id})
			}
			insert(&model.EcommerceDeliverable{ID: id, TaskID: id, SelectionID: selectionID, ProjectID: "shop", UserID: owner, SourceResourceID: source, ResourceID: "adopted", AssetID: "saved-" + id, LayoutJSON: `{"copy":"蓝色","position":"top","font":"sans","size":32}`, Version: 3, Adopted: true})
		}
	}
	svc := service.New(repository.New(db), dir)
	t.Cleanup(func() { _ = svc.Close() })
	RegisterEcommerceRoutes(router.Group("/api"), svc)
	githubSkillHTTPRequest(t, router, http.MethodPost, base+"preview", "{}", false, 401)
	githubSkillHTTPRequest(t, router, http.MethodPost, "/api/ecommerce/batches/other/delivery/preview", "{}", true, 404)
	githubSkillHTTPRequest(t, router, http.MethodPost, base+"preview", `{"itemIds":[]}`, true, 400)
	githubSkillHTTPRequest(t, router, http.MethodPost, base+"preview", `{"itemIds":["first","first"]}`, true, 400)
	githubSkillHTTPRequest(t, router, http.MethodPost, base+"preview", `{"itemIds":["foreign"]}`, true, 404)
	result := githubSkillHTTPRequest(t, router, http.MethodPost, base+"preview", "{}", true, 200)
	var preview struct {
		Data struct {
			Parts []struct {
				ItemIDs []string
				Files   int
				Version string
			}
			Skipped []struct{ ItemID string }
		}
	}
	if err := json.Unmarshal(result, &preview); err != nil {
		t.Fatal(err)
	}
	plan := preview.Data
	if len(plan.Parts) != 2 || plan.Parts[0].Files != 1 || len(plan.Parts[0].ItemIDs) != 2 || len(plan.Skipped) != 1 || plan.Skipped[0].ItemID != "layout" {
		t.Fatalf("wrong volume boundaries, duplicate or bare background: %s", result)
	}
	confirmed := githubSkillHTTPRequest(t, router, http.MethodPost, base+"preview", `{"approvedOnly":true}`, true, 200)
	if !bytes.Contains(confirmed, []byte(`"parts":[]`)) {
		t.Fatalf("unreviewed items exported: %s", confirmed)
	}
	fields := url.Values{"part": {"1"}, "approvedOnly": {"false"}, "itemId": plan.Parts[0].ItemIDs, "version": {plan.Parts[0].Version}}
	download := func() *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodPost, base+"download", strings.NewReader(fields.Encode()))
		request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		request.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: "github-session.github-test-token"})
		out := httptest.NewRecorder()
		router.ServeHTTP(out, request)
		return out
	}
	out := download()
	archive, err := zip.NewReader(bytes.NewReader(out.Body.Bytes()), int64(out.Body.Len()))
	if err != nil || len(archive.File) != 3 {
		t.Fatalf("status=%d archive=%v", out.Code, err)
	}
	for i, entry := range archive.File {
		if !filepath.IsLocal(entry.Name) || strings.Contains(entry.Name, "/../") {
			t.Fatalf("unsafe path %q", entry.Name)
		}
		f, err := entry.Open()
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(f)
		_ = f.Close()
		if err != nil {
			t.Fatal(err)
		}
		switch i {
		case 0:
			if string(data) != "adopted" || !strings.Contains(entry.Name, "SKU_蓝色/语言_中文/01_商品主图/") || !strings.Contains(entry.Name, "成品_v03") {
				t.Fatalf("missing adopted file %s: %q", entry.Name, data)
			}
		case 1:
			if !bytes.Contains(data, []byte("'=危险")) || bytes.Count(data, []byte(archive.File[0].Name)) != 2 {
				t.Fatalf("incorrect manifest: %s", data)
			}
		case 2:
			if !json.Valid(data) || !bytes.Contains(data, []byte(`"status":"idle"`)) || !bytes.Contains(data, []byte(`"roundId":"round"`)) || !bytes.Contains(data, []byte(`"imageId":"first"`)) {
				t.Fatalf("incorrect quality report: %s", data)
			}
		}
	}
	// A second device selected the original and then reverted to the same
	// deliverable. Even an identical final resource must require a new preview.
	if err := db.Model(&model.EcommerceDeliverySelection{}).Where("id = ?", selectionKey("round", "alias", "alias")).Update("revision", 5).Error; err != nil {
		t.Fatal(err)
	}
	if changed := download(); changed.Code != http.StatusConflict || changed.Header().Get("Content-Disposition") != "" {
		t.Fatalf("obsolete selection revision reached ZIP stream: %d", changed.Code)
	}
	if err := json.Unmarshal(githubSkillHTTPRequest(t, router, http.MethodPost, base+"preview", "{}", true, 200), &preview); err != nil {
		t.Fatal(err)
	}
	if len(preview.Data.Parts) != 2 || preview.Data.Parts[0].Version == fields.Get("version") {
		t.Fatal("new version was not included in the refreshed preview")
	}
	fields.Set("version", preview.Data.Parts[0].Version)
	if fresh := download(); fresh.Code != http.StatusOK {
		t.Fatalf("refreshed selection rejected: %d", fresh.Code)
	}
	if err := db.Model(&model.EcommerceDeliverable{}).Where("id = ?", "first").Update("adopted", false).Error; err != nil {
		t.Fatal(err)
	}
	stale := download()
	if stale.Code != 409 || stale.Header().Get("Content-Disposition") != "" {
		t.Fatalf("stale confirmation reached ZIP stream: %d", stale.Code)
	}
}
