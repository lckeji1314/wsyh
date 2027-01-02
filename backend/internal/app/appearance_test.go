package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/database"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func TestAppearanceDefaultsPreserveBuiltInBrand(t *testing.T) {
	svc, _, _, _ := newAppearanceTestService(t)

	appearance, err := svc.Appearance()
	if err != nil {
		t.Fatal(err)
	}
	if appearance.BrandName != "万世映画" || appearance.BrandSlug != "wsyh" || appearance.Canvas.AgentName != "万世映画" || appearance.LogoURL != "/logo.webp" || appearance.DarkLogoURL != "/logo-dark.webp" {
		t.Fatalf("unexpected built-in brand: %q / %q, assistant: %q, logos: %q / %q", appearance.BrandName, appearance.BrandSlug, appearance.Canvas.AgentName, appearance.LogoURL, appearance.DarkLogoURL)
	}
	if appearance.Configured || appearance.SchemaVersion != appearanceSchemaVersion || appearance.AuthHeroTitle != defaultAppearanceHeroTitle || appearance.AuthHeroDescription != "" || !appearance.LogoFrameEnabled || appearance.AuthVideoURL != defaultAppearanceVideoURL || appearance.AuthVideoPosterURL != defaultAppearancePosterURL || !appearance.AuthVideoAutoplay || appearance.SEOTitle != defaultAppearanceBrandName || !strings.Contains(appearance.SEODescription, defaultAppearanceBrandName) || !strings.Contains(appearance.FooterCopyright, defaultAppearanceBrandName) || appearance.ICPFilingEnabled {
		t.Fatalf("Appearance() = %#v", appearance)
	}
	if appearance.LogoConfigured || appearance.DarkLogoConfigured || appearance.AuthVideoConfigured || appearance.AuthVideoPosterConfigured || appearance.Revision != "builtin" {
		t.Fatalf("Appearance() configured state = %#v", appearance)
	}
}

func TestAppearanceDropsRetiredSkinsOnSave(t *testing.T) {
	svc, db, _, admin := newAppearanceTestService(t)
	const legacyJSON = `{"schemaVersion":12,"brandName":"原站点","brandSlug":"old-site","skinId":"custom","skinThemes":[{"id":"custom","tokens":{"light":{"primary":"#abcdef"}}}],"canvas":{"agentName":"助手名称"},"logoFrameEnabled":false,"seoTitle":"自定义标题","footerCopyright":"原版权"}`
	if err := db.Create(&model.SystemSetting{Key: appearanceSettingKey, ValueJSON: legacyJSON}).Error; err != nil {
		t.Fatal(err)
	}
	loaded, err := svc.AdminAppearance(admin)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.SchemaVersion != appearanceSchemaVersion || loaded.Public.SchemaVersion != appearanceSchemaVersion || loaded.Public.BrandName != "原站点" || loaded.Public.BrandSlug != "old-site" || loaded.Public.Canvas.AgentName != "助手名称" || loaded.Public.LogoFrameEnabled || loaded.Public.SEOTitle != "自定义标题" {
		t.Fatalf("legacy appearance lost non-skin fields: %#v", loaded)
	}
	assertNoSkins := func(encoded string) {
		t.Helper()
		for _, field := range []string{`"skinId"`, `"activeSkin"`, `"skinThemes"`} {
			if strings.Contains(encoded, field) {
				t.Errorf("retired appearance field %s was returned or persisted", field)
			}
		}
	}
	encoded, err := json.Marshal(loaded)
	if err != nil {
		t.Fatal(err)
	}
	assertNoSkins(string(encoded))
	current, err := svc.repo.SystemSetting(appearanceSettingKey)
	if err != nil || current.ValueJSON != legacyJSON {
		t.Fatalf("reading the setting must not rewrite it: %v", err)
	}
	loaded.SEOTitle = "新标题"
	// 站点外观编辑器保存时会补上等待页面的动画映射。
	loaded.Canvas.AvatarClipStates["waiting_user"] = "think"
	if _, err := svc.UpdateAppearance(admin, loaded.AppearanceSetting); err != nil {
		t.Fatal(err)
	}
	saved, err := svc.repo.SystemSetting(appearanceSettingKey)
	if err != nil {
		t.Fatal(err)
	}
	assertNoSkins(saved.ValueJSON)
	public, err := svc.Appearance()
	if err != nil {
		t.Fatal(err)
	}
	if public.SEOTitle != "新标题" || public.BrandName != "原站点" || public.Canvas.AgentName != "助手名称" || public.Canvas.AvatarClipStates["waiting_user"] != "think" || public.LogoFrameEnabled || public.FooterCopyright != "原版权" {
		t.Fatalf("unexpected saved appearance: %#v", public)
	}
}

func TestAppearanceBackfillsVersionSevenFieldsForExistingSetting(t *testing.T) {
	svc, db, _, _ := newAppearanceTestService(t)
	legacy := model.SystemSetting{Key: appearanceSettingKey, ValueJSON: `{"schemaVersion":1,"brandName":"旧品牌","skinId":"classic"}`}
	if err := db.Create(&legacy).Error; err != nil {
		t.Fatal(err)
	}

	appearance, err := svc.Appearance()
	if err != nil {
		t.Fatal(err)
	}
	if appearance.SchemaVersion != appearanceSchemaVersion || appearance.BrandName != "旧品牌" || appearance.BrandSlug != defaultAppearanceBrandSlug || appearance.AuthHeroTitle != defaultAppearanceHeroTitle || appearance.AuthHeroDescription != "" || appearance.DarkLogoURL != defaultAppearanceDarkLogoURL || !appearance.LogoFrameEnabled || !appearance.AuthVideoAutoplay || appearance.SEOTitle != "旧品牌" || !strings.Contains(appearance.SEODescription, "旧品牌") || !strings.Contains(appearance.FooterCopyright, "旧品牌") {
		t.Fatalf("legacy appearance = %#v", appearance)
	}
}

func TestUpdateAppearancePersistsAuditsAndUsesVersionedPublicAssets(t *testing.T) {
	svc, db, dataDir, admin := newAppearanceTestService(t)
	if home, err := svc.PublicHome(t.Context()); err != nil || home.Title != defaultAppearanceBrandName {
		t.Fatalf("initial home: %#v, %v", home, err)
	}
	resources := []model.Resource{
		{ID: "brand-logo", UserID: admin.ID, Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "brand/logo.png", MimeType: "image/png"},
		{ID: "brand-logo-dark", UserID: admin.ID, Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "brand/logo-dark.png", MimeType: "image/png"},
		{ID: "brand-video", UserID: admin.ID, Kind: "video", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "brand/video.mp4", MimeType: "video/mp4"},
		{ID: "brand-poster", UserID: admin.ID, Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "brand/poster.jpg", MimeType: "image/jpeg"},
	}
	if err := db.Create(&resources).Error; err != nil {
		t.Fatal(err)
	}
	writeAppearanceResourceFixtures(t, dataDir, resources)
	for index := range resources {
		if resources[index].MimeType != "image/png" {
			continue
		}
		if _, err := svc.prepareAppearanceLogo(context.Background(), &resources[index], nil); err != nil {
			t.Fatalf("prepare logo fixture %s: %v", resources[index].ID, err)
		}
	}

	updated, err := svc.UpdateAppearance(admin, AppearanceSetting{
		BrandName:                 "HIMA Studio",
		BrandSlug:                 "hima-studio",
		AuthHeroTitle:             "把灵感，\n变成可见的故事。",
		AuthHeroDescription:       "从画布开始，持续推进你的创作。",
		LogoResourceID:            "brand-logo",
		DarkLogoResourceID:        "brand-logo-dark",
		LogoFrameEnabled:          false,
		AuthVideoResourceID:       "brand-video",
		AuthVideoPosterResourceID: "brand-poster",
		AuthVideoAutoplay:         false,
		SEOTitle:                  "HIMA Studio - AI 影视工作台",
		SEODescription:            "面向 Agent、图片、视频、画布与短剧生产的一体化 AI 创作工作台。",
		SEOKeywords:               "AI 影视,短剧,画布",
		FooterCopyright:           "© 2026 HIMA Studio. All rights reserved.",
		ICPFilingEnabled:          true,
		ICPFilingNumber:           "蜀ICP备2026000000号-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !updated.Configured || updated.BrandName != "HIMA Studio" || updated.BrandSlug != "hima-studio" || updated.Public.BrandSlug != "hima-studio" || updated.AuthHeroTitle != "把灵感，\n变成可见的故事。" || updated.Public.AuthHeroDescription != "从画布开始，持续推进你的创作。" || !updated.Public.LogoConfigured || !updated.Public.DarkLogoConfigured || updated.Public.LogoFrameEnabled || !updated.Public.AuthVideoConfigured || !updated.Public.AuthVideoPosterConfigured || updated.Public.AuthVideoAutoplay || updated.Public.SEOTitle != "HIMA Studio - AI 影视工作台" || updated.Public.SEOKeywords != "AI 影视,短剧,画布" || !updated.Public.ICPFilingEnabled || updated.Public.ICPFilingNumber != "蜀ICP备2026000000号-1" {
		t.Fatalf("UpdateAppearance() = %#v", updated)
	}
	if home, err := svc.PublicHome(t.Context()); err != nil || home.Title != updated.Public.SEOTitle || home.Description != updated.Public.SEODescription || home.Keywords != updated.Public.SEOKeywords {
		t.Fatalf("updated home: %#v, %v", home, err)
	}
	for _, assetURL := range []string{updated.Public.LogoURL, updated.Public.DarkLogoURL, updated.Public.AuthVideoURL, updated.Public.AuthVideoPosterURL} {
		if !strings.HasPrefix(assetURL, "/api/public/appearance/assets/") || !strings.Contains(assetURL, "?v=") {
			t.Fatalf("versioned asset URL = %q", assetURL)
		}
	}
	encodedPublic, err := json.Marshal(updated.Public)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encodedPublic), "brand-logo") || strings.Contains(string(encodedPublic), "brand-logo-dark") || strings.Contains(string(encodedPublic), "brand-video") || strings.Contains(string(encodedPublic), "brand-poster") {
		t.Fatalf("public appearance leaked resource IDs: %s", encodedPublic)
	}
	if strings.Contains(string(encodedPublic), "skinThemes") {
		t.Fatalf("public appearance leaked the complete skin library: %s", encodedPublic)
	}
	var auditCount int64
	if err := db.Model(&model.AdminAuditEvent{}).Where("action = ?", "appearance.update").Count(&auditCount).Error; err != nil {
		t.Fatal(err)
	}
	if auditCount != 1 {
		t.Fatalf("audit count = %d, want 1", auditCount)
	}
}

func TestAppearanceReusesSingleLogoAcrossThemes(t *testing.T) {
	svc, db, dataDir, admin := newAppearanceTestService(t)
	resources := []model.Resource{
		{ID: "only-light", UserID: admin.ID, Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "brand/light.png", MimeType: "image/png"},
		{ID: "only-dark", UserID: admin.ID, Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "brand/dark.png", MimeType: "image/png"},
	}
	if err := db.Create(&resources).Error; err != nil {
		t.Fatal(err)
	}
	writeAppearanceResourceFixtures(t, dataDir, resources)

	lightOnly, err := svc.UpdateAppearance(admin, AppearanceSetting{BrandName: "HIMA Studio", BrandSlug: "hima-studio", AuthHeroTitle: defaultAppearanceHeroTitle, LogoResourceID: "only-light", LogoFrameEnabled: true})
	if err != nil {
		t.Fatal(err)
	}
	if lightOnly.Public.LogoURL != lightOnly.Public.DarkLogoURL || !lightOnly.Public.LogoConfigured || lightOnly.Public.DarkLogoConfigured {
		t.Fatalf("light-only appearance = %#v", lightOnly.Public)
	}

	darkOnly, err := svc.UpdateAppearance(admin, AppearanceSetting{BrandName: "HIMA Studio", BrandSlug: "hima-studio", AuthHeroTitle: defaultAppearanceHeroTitle, DarkLogoResourceID: "only-dark", LogoFrameEnabled: true})
	if err != nil {
		t.Fatal(err)
	}
	if darkOnly.Public.LogoURL != darkOnly.Public.DarkLogoURL || !darkOnly.Public.LogoConfigured || !darkOnly.Public.DarkLogoConfigured {
		t.Fatalf("dark-only appearance = %#v", darkOnly.Public)
	}
}

func TestResetAppearanceRestoresBuiltInBrandWithoutDeletingResources(t *testing.T) {
	svc, db, _, admin := newAppearanceTestService(t)
	resource := model.Resource{ID: "brand-logo", UserID: admin.ID, Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "brand/logo.png", MimeType: "image/png"}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.UpdateAppearance(admin, AppearanceSetting{
		BrandName:      "HIMA Studio",
		BrandSlug:      "hima-studio",
		AuthHeroTitle:  "把灵感变成故事",
		LogoResourceID: resource.ID,
	}); err != nil {
		t.Fatal(err)
	}

	if home, err := svc.PublicHome(t.Context()); err != nil || home.Brand != "HIMA Studio" {
		t.Fatalf("custom brand: %#v, %v", home, err)
	}
	reset, err := svc.ResetAppearance(admin)
	if err != nil {
		t.Fatal(err)
	}
	if home, err := svc.PublicHome(t.Context()); err != nil || home.Brand != defaultAppearanceBrandName {
		t.Fatalf("reset brand: %#v, %v", home, err)
	}
	if reset.Configured || reset.BrandName != defaultAppearanceBrandName || reset.BrandSlug != defaultAppearanceBrandSlug || reset.AuthHeroTitle != defaultAppearanceHeroTitle || reset.LogoResourceID != "" || reset.DarkLogoResourceID != "" || !reset.LogoFrameEnabled || reset.Public.Revision != "builtin" || reset.Public.LogoConfigured || reset.Public.DarkLogoConfigured {
		t.Fatalf("ResetAppearance() = %#v", reset)
	}
	var resourceCount int64
	if err := db.Model(&model.Resource{}).Where("id = ?", resource.ID).Count(&resourceCount).Error; err != nil {
		t.Fatal(err)
	}
	if resourceCount != 1 {
		t.Fatalf("resource count = %d, want 1", resourceCount)
	}
	var auditCount int64
	if err := db.Model(&model.AdminAuditEvent{}).Where("action = ?", "appearance.reset").Count(&auditCount).Error; err != nil {
		t.Fatal(err)
	}
	if auditCount != 1 {
		t.Fatalf("reset audit count = %d, want 1", auditCount)
	}
}

func TestUpdateAppearanceRejectsAnotherUsersNewResource(t *testing.T) {
	svc, db, _, admin := newAppearanceTestService(t)
	resource := model.Resource{ID: "foreign-logo", UserID: "another-admin", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "brand/logo.png", MimeType: "image/png"}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}

	_, err := svc.UpdateAppearance(admin, AppearanceSetting{BrandName: "HIMA Studio", BrandSlug: "hima-studio", AuthHeroTitle: defaultAppearanceHeroTitle, LogoResourceID: resource.ID})
	if err == nil || !strings.Contains(err.Error(), "当前管理员上传") {
		t.Fatalf("UpdateAppearance() error = %v", err)
	}
}

func TestOpenAppearanceAssetOnlyServesConfiguredSlot(t *testing.T) {
	svc, db, dataDir, admin := newAppearanceTestService(t)
	resource := model.Resource{ID: "brand-logo", UserID: admin.ID, Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "brand/logo.png", MimeType: "image/png"}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	filePath := filepath.Join(dataDir, "resources", filepath.FromSlash(resource.ObjectKey))
	if err := os.MkdirAll(filepath.Dir(filePath), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filePath, []byte("brand-bytes"), 0o640); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.UpdateAppearance(admin, AppearanceSetting{BrandName: "HIMA Studio", BrandSlug: "hima-studio", AuthHeroTitle: defaultAppearanceHeroTitle, LogoResourceID: resource.ID}); err != nil {
		t.Fatal(err)
	}

	stream, err := svc.OpenAppearanceAsset(AppearanceAssetLogo, "")
	if err != nil {
		t.Fatal(err)
	}
	stream.Body.Close()
	if stream.Resource.ID != resource.ID {
		t.Fatalf("served resource = %q", stream.Resource.ID)
	}
	if _, err := svc.OpenAppearanceAsset(AppearanceAssetVideo, ""); err == nil {
		t.Fatal("unconfigured video slot unexpectedly served a resource")
	}
}

func TestAppearanceFallsBackWhenConfiguredLogoResourceIsMissing(t *testing.T) {
	svc, db, _, admin := newAppearanceTestService(t)
	value := defaultAppearanceSetting()
	value.BrandName = "HIMA Studio"
	value.BrandSlug = "hima-studio"
	value.LogoResourceID = "missing-logo"
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.SystemSetting{Key: appearanceSettingKey, ValueJSON: string(encoded)}).Error; err != nil {
		t.Fatal(err)
	}

	appearance, err := svc.Appearance()
	if err != nil {
		t.Fatal(err)
	}
	if appearance.LogoConfigured || appearance.LogoURL != defaultAppearanceLogoURL || appearance.DarkLogoURL != defaultAppearanceDarkLogoURL {
		t.Fatalf("missing logo public appearance = %#v", appearance)
	}
	adminAppearance, err := svc.AdminAppearance(admin)
	if err != nil {
		t.Fatal(err)
	}
	if adminAppearance.LogoResourceID != "" || adminAppearance.Public.LogoConfigured {
		t.Fatalf("missing logo admin appearance = %#v", adminAppearance)
	}
}

func TestAppearanceFallsBackWhenLocalLogoFileIsMissing(t *testing.T) {
	svc, db, _, _ := newAppearanceTestService(t)
	resource := model.Resource{ID: "missing-local-logo", UserID: "appearance-admin", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "brand/missing.png", MimeType: "image/png"}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	value := defaultAppearanceSetting()
	value.LogoResourceID = resource.ID
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.SystemSetting{Key: appearanceSettingKey, ValueJSON: string(encoded)}).Error; err != nil {
		t.Fatal(err)
	}

	appearance, err := svc.Appearance()
	if err != nil {
		t.Fatal(err)
	}
	if appearance.LogoConfigured || appearance.LogoURL != defaultAppearanceLogoURL {
		t.Fatalf("missing local logo public appearance = %#v", appearance)
	}
}

func TestUploadAppearanceLogoAlwaysUsesServerLocalStorage(t *testing.T) {
	svc, db, dataDir, admin := newAppearanceTestService(t)
	requests := make(chan struct{}, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests <- struct{}{}
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()
	seedOSSEnabled(t, db, admin.ID, server.URL)
	pngBytes := appearanceLogoTestPNG(t, 32, 16)

	for _, slot := range []string{AppearanceAssetLogo, AppearanceAssetDarkLogo} {
		resource, err := svc.UploadAppearanceAsset(admin, slot, multipartFileHeader(t, slot+".png", "image/png", pngBytes))
		if err != nil {
			t.Fatalf("UploadAppearanceAsset(%s): %v", slot, err)
		}
		if resource.Provider != "local" || resource.Endpoint != "" || resource.Bucket != "" || resource.StorageSettingID != "" {
			t.Fatalf("UploadAppearanceAsset(%s) storage = %#v", slot, resource)
		}
		if _, err := os.Stat(filepath.Join(dataDir, "resources", filepath.FromSlash(resource.ObjectKey))); err != nil {
			t.Fatalf("UploadAppearanceAsset(%s) local file: %v", slot, err)
		}
	}
	if len(requests) != 0 {
		t.Fatalf("logo upload unexpectedly contacted object storage %d time(s)", len(requests))
	}
}

func TestUpdateAppearanceValidatesLoginCopy(t *testing.T) {
	svc, _, _, admin := newAppearanceTestService(t)

	_, err := svc.UpdateAppearance(admin, AppearanceSetting{BrandName: "HIMA Studio", BrandSlug: "hima-studio", AuthHeroTitle: ""})
	if err == nil || !strings.Contains(err.Error(), "主标题") {
		t.Fatalf("empty title error = %v", err)
	}
	_, err = svc.UpdateAppearance(admin, AppearanceSetting{BrandName: "HIMA Studio", BrandSlug: "hima-studio", AuthHeroTitle: defaultAppearanceHeroTitle, AuthHeroDescription: strings.Repeat("文", 161)})
	if err == nil || !strings.Contains(err.Error(), "160") {
		t.Fatalf("long description error = %v", err)
	}
	_, err = svc.UpdateAppearance(admin, AppearanceSetting{BrandName: "HIMA Studio", BrandSlug: "hima-studio", AuthHeroTitle: "标题\t注入"})
	if err == nil || !strings.Contains(err.Error(), "控制字符") {
		t.Fatalf("control character error = %v", err)
	}
	_, err = svc.UpdateAppearance(admin, AppearanceSetting{BrandName: "HIMA Studio", BrandSlug: "HIMA Studio", AuthHeroTitle: defaultAppearanceHeroTitle})
	if err == nil || !strings.Contains(err.Error(), "英文品牌标识") {
		t.Fatalf("invalid slug error = %v", err)
	}
	_, err = svc.UpdateAppearance(admin, AppearanceSetting{BrandName: "HIMA Studio", BrandSlug: "hima-studio", AuthHeroTitle: defaultAppearanceHeroTitle, ICPFilingEnabled: true})
	if err == nil || !strings.Contains(err.Error(), "备案号") {
		t.Fatalf("missing ICP number error = %v", err)
	}
}

func TestValidateAppearanceUploadSniffsBytesInsteadOfDeclaredMIME(t *testing.T) {
	pngHeader := multipartFileHeader(t, "logo.png", "text/plain", append([]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}, bytes.Repeat([]byte{0}, 32)...))
	if mimeType, err := validateAppearanceUpload(AppearanceAssetLogo, pngHeader); err != nil || mimeType != "image/png" {
		t.Fatalf("validateAppearanceUpload(png) = %q, %v", mimeType, err)
	}
	darkPNGHeader := multipartFileHeader(t, "logo-dark.png", "text/plain", append([]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}, bytes.Repeat([]byte{0}, 32)...))
	if mimeType, err := validateAppearanceUpload(AppearanceAssetDarkLogo, darkPNGHeader); err != nil || mimeType != "image/png" {
		t.Fatalf("validateAppearanceUpload(dark png) = %q, %v", mimeType, err)
	}
	fakeImage := multipartFileHeader(t, "fake.png", "image/png", []byte("not an image"))
	if _, err := validateAppearanceUpload(AppearanceAssetLogo, fakeImage); err == nil {
		t.Fatal("declared image MIME accepted non-image bytes")
	}
	mp4Bytes := append([]byte{0x00, 0x00, 0x00, 0x14}, []byte("ftypisom\x00\x00\x00\x00isom")...)
	mp4Header := multipartFileHeader(t, "hero.mp4", "application/octet-stream", mp4Bytes)
	if mimeType, err := validateAppearanceUpload(AppearanceAssetVideo, mp4Header); err != nil || mimeType != "video/mp4" {
		t.Fatalf("validateAppearanceUpload(mp4) = %q, %v", mimeType, err)
	}
	fakeMP4 := multipartFileHeader(t, "fake.mp4", "video/mp4", append([]byte{0x00, 0x00, 0x10, 0x00}, []byte("ftypisom")...))
	if _, err := validateAppearanceUpload(AppearanceAssetVideo, fakeMP4); err == nil {
		t.Fatal("invalid MP4 box size accepted")
	}
}

func multipartFileHeader(t *testing.T, name string, contentType string, data []byte) *multipart.FileHeader {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	header := make(textproto.MIMEHeader)
	header.Set("Content-Disposition", `form-data; name="file"; filename="`+name+`"`)
	header.Set("Content-Type", contentType)
	part, err := writer.CreatePart(header)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	if err := req.ParseMultipartForm(int64(body.Len()) + 1024); err != nil {
		t.Fatal(err)
	}
	return req.MultipartForm.File["file"][0]
}

func writeAppearanceResourceFixtures(t *testing.T, dataDir string, resources []model.Resource) {
	t.Helper()
	for _, resource := range resources {
		if resource.Provider != "local" {
			continue
		}
		filePath := filepath.Join(dataDir, "resources", filepath.FromSlash(resource.ObjectKey))
		if err := os.MkdirAll(filepath.Dir(filePath), 0o750); err != nil {
			t.Fatal(err)
		}
		data := []byte(resource.ID)
		if resource.MimeType == "image/png" {
			data = appearanceLogoTestPNG(t, 32, 16)
		}
		if err := os.WriteFile(filePath, data, 0o640); err != nil {
			t.Fatal(err)
		}
	}
}

func appearanceLogoTestPNG(t *testing.T, width, height int) []byte {
	t.Helper()
	source := image.NewNRGBA(image.Rect(0, 0, width, height))
	for y := 0; y < height; y++ {
		for x := width / 4; x < width; x++ {
			source.SetNRGBA(x, y, color.NRGBA{R: uint8(x), G: uint8(y), B: uint8(x ^ y), A: 128})
		}
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, source); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
}

func TestAppearanceLogoShrinksExistingResourceWithoutChangingOriginal(t *testing.T) {
	svc, db, dataDir, admin := newAppearanceTestService(t)
	data := appearanceLogoTestPNG(t, 2048, 1024)
	resource := model.Resource{ID: "existing-logo", UserID: admin.ID, Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "existing.png", MimeType: "image/png", Size: int64(len(data))}
	if err := os.MkdirAll(filepath.Join(dataDir, "resources"), 0o750); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dataDir, "resources", resource.ObjectKey)
	if err := os.WriteFile(path, data, 0o640); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	setting := defaultAppearanceSetting()
	setting.LogoResourceID = resource.ID
	svc.appearanceLogos.init()
	svc.appearanceLogos.conversions <- struct{}{}
	svc.appearanceLogos.conversions <- struct{}{}
	held := true
	defer func() {
		if held {
			<-svc.appearanceLogos.conversions
			<-svc.appearanceLogos.conversions
		}
	}()
	blocked, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if _, err := svc.buildAppearanceLogo(blocked, data); err != context.DeadlineExceeded {
		t.Fatalf("saturated conversion gate did not honor cancellation: %v", err)
	}
	started := time.Now()
	updated, err := svc.UpdateAppearance(admin, setting)
	if err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(started); elapsed > 3*time.Second || updated.Public.LogoURL != appearanceAssetURL(AppearanceAssetLogo, "") {
		t.Fatalf("busy logos blocked public configuration: elapsed=%v url=%s", elapsed, updated.Public.LogoURL)
	}
	<-svc.appearanceLogos.conversions
	<-svc.appearanceLogos.conversions
	held = false
	output, mimeType, revision, err := svc.AppearanceLogo(AppearanceAssetLogo)
	if err != nil {
		t.Fatalf("configuration timeout cancelled the following image request: %v", err)
	}
	published, err := svc.Appearance()
	if err != nil {
		t.Fatal(err)
	}
	updated.Public = *published
	decoded, _, err := image.Decode(bytes.NewReader(output))
	if err != nil {
		t.Fatal(err)
	}
	if decoded.Bounds().Dx() != 512 || decoded.Bounds().Dy() != 256 || len(output) >= len(data) {
		t.Fatalf("derived logo dimensions=%v bytes=%d original=%d", decoded.Bounds(), len(output), len(data))
	}
	_, _, _, clearAlpha := decoded.At(0, 0).RGBA()
	_, _, _, semiAlpha := decoded.At(400, 100).RGBA()
	if clearAlpha != 0 || semiAlpha != 128*257 {
		t.Fatalf("alpha changed: clear=%d semi=%d", clearAlpha, semiAlpha)
	}
	digest := sha256.Sum256(output)
	if revision != hex.EncodeToString(digest[:]) || updated.Public.LogoURL != appearanceAssetURL(AppearanceAssetLogo, revision) || updated.Public.DarkLogoURL != updated.Public.LogoURL {
		t.Fatalf("content revision or single-logo fallback mismatch: %s", updated.Public.LogoURL)
	}
	original, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(original, data) {
		t.Fatal("derivation modified the source resource")
	}
	setting.BrandName = "改名不重载 Logo"
	renamed, err := svc.UpdateAppearance(admin, setting)
	if err != nil || renamed.Public.LogoURL != updated.Public.LogoURL {
		t.Fatalf("brand copy invalidated logo URL: %v", err)
	}
	if _, _, _, err := svc.AppearanceLogo("video"); err == nil {
		t.Fatal("non-logo slot accepted")
	}
	t.Logf("logo: %d -> %d bytes, %s, 512x256", len(data), len(output), mimeType)
}

func TestAppearanceLogoPNGWithoutFFmpegAndRejectsInvalidImages(t *testing.T) {
	t.Setenv("PATH", "")
	logo, err := buildAppearanceLogo(context.Background(), appearanceLogoTestPNG(t, 1024, 512))
	if err != nil || logo.mimeType != "image/png" {
		t.Fatalf("PNG fallback: logo=%v err=%v", logo, err)
	}
	for _, data := range [][]byte{[]byte("not an image"), make([]byte, appearanceLogoMaxBytes+1)} {
		if _, err := buildAppearanceLogo(context.Background(), data); err == nil {
			t.Fatal("invalid or oversized logo accepted")
		}
	}
	tooManyPixels := appearanceLogoTestPNG(t, 1, 1)
	binary.BigEndian.PutUint32(tooManyPixels[16:20], 100000)
	binary.BigEndian.PutUint32(tooManyPixels[20:24], 100000)
	binary.BigEndian.PutUint32(tooManyPixels[29:33], crc32.ChecksumIEEE(tooManyPixels[12:29]))
	if _, err := buildAppearanceLogo(context.Background(), tooManyPixels); err == nil || !strings.Contains(err.Error(), "像素") {
		t.Fatalf("oversized dimensions reached image decoding: %v", err)
	}
	svc, db, _, admin := newAppearanceTestService(t)
	malformed := append([]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}, bytes.Repeat([]byte{0}, 32)...)
	if _, err := svc.UploadAppearanceAsset(admin, AppearanceAssetLogo, multipartFileHeader(t, "bad.png", "image/png", malformed)); err == nil {
		t.Fatal("malformed logo upload accepted")
	}
	var count int64
	if err := db.Model(&model.Resource{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("rejected logo left a resource: count=%d err=%v", count, err)
	}
}

func TestAppearanceLogoUsesAvailableWebPEncoder(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("FFmpeg unavailable; PNG fallback is covered separately")
	}
	logo, err := buildAppearanceLogo(context.Background(), appearanceLogoTestPNG(t, 1024, 512))
	if err != nil {
		t.Fatal(err)
	}
	if logo.mimeType != "image/webp" {
		t.Fatalf("FFmpeg did not produce a smaller WebP: %s", logo.mimeType)
	}
}

func newAppearanceTestService(t *testing.T) (*Service, *gorm.DB, string, *model.User) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+newID()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	admin := &model.User{ID: "appearance-admin", Username: "appearance-admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	if err := db.Create(admin).Error; err != nil {
		t.Fatal(err)
	}
	dataDir := t.TempDir()
	return New(repository.New(db), dataDir), db, dataDir, admin
}
