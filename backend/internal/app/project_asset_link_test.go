package app

import (
	"encoding/json"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func newProjectAssetLinkTestService(t *testing.T) (*Service, *gorm.DB) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+newID()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(
		&model.Project{},
		&model.ProjectAssetLink{},
		&model.ProjectAssetFolder{},
		&model.Asset{},
		&model.AssetVersion{},
		&model.AssetRepresentation{},
		&model.Resource{},
		&model.Shot{},
		&model.ShotAssetReference{},
	); err != nil {
		t.Fatal(err)
	}
	return &Service{repo: repository.New(db)}, db
}

// TestLinkProjectAssetCreatesAssetFromUploadedResource 覆盖媒体导入场景：
// 上传只落 resources 表，首次链接时服务端应按资源元数据合成资产记录，
// 否则“资源存在但无资产记录”会让导入永远失败。
func TestLinkProjectAssetCreatesAssetFromUploadedResource(t *testing.T) {
	service, db := newProjectAssetLinkTestService(t)
	project := model.Project{ID: "project-1", UserID: "user-1", Name: "短剧", Status: model.ProjectStatusActive}
	resource := model.Resource{
		ID:       "resource-1",
		UserID:   "user-1",
		Kind:     "video",
		Status:   model.ResourceStatusReady,
		MimeType: "video/mp4",
		Size:     1024,
		Width:    1920,
		Height:   1080,
	}
	for _, item := range []any{&project, &resource} {
		if err := db.Create(item).Error; err != nil {
			t.Fatalf("seed %T: %v", item, err)
		}
	}

	summary, err := service.LinkProjectAsset("user-1", "project-1", LinkProjectAssetRequest{
		AssetID:  "resource-1",
		Category: "",
		Title:    "开场.mp4",
		Source:   AssetSourceCanvas,
	})
	if err != nil {
		t.Fatalf("LinkProjectAsset: %v", err)
	}
	if summary.ID != "resource-1" {
		t.Fatalf("summary.ID = %q, want resource-1", summary.ID)
	}

	var asset model.Asset
	if err := db.First(&asset, "id = ?", "resource-1").Error; err != nil {
		t.Fatalf("asset not created: %v", err)
	}
	if asset.Title != "开场.mp4" {
		t.Errorf("asset.Title = %q, want 开场.mp4", asset.Title)
	}
	if asset.Category != model.AssetCategoryMaterial {
		t.Errorf("asset.Category = %q, want material", asset.Category)
	}
	if summary.Source != AssetSourceCanvas {
		t.Errorf("summary.Source = %q, want canvas", summary.Source)
	}
	var payload struct {
		Data struct {
			Source string `json:"source"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(asset.PayloadJSON), &payload); err != nil {
		t.Fatalf("payload unmarshal: %v", err)
	}
	if payload.Data.Source != AssetSourceCanvas {
		t.Errorf("payload.source = %q, want canvas", payload.Data.Source)
	}
	if _, err := assetFromJSON("user-1", json.RawMessage(asset.PayloadJSON)); err != nil {
		t.Fatalf("uploaded asset must persist a complete library document: %v; %s", err, asset.PayloadJSON)
	}
}

// TestLinkProjectAssetMissingResourceKeepsFailingClosed 资源与资产都不存在时仍应报错，
// 不允许凭空链接。
func TestLinkProjectAssetMissingResourceKeepsFailingClosed(t *testing.T) {
	service, db := newProjectAssetLinkTestService(t)
	project := model.Project{ID: "project-2", UserID: "user-2", Name: "短剧", Status: model.ProjectStatusActive}
	if err := db.Create(&project).Error; err != nil {
		t.Fatal(err)
	}

	if _, err := service.LinkProjectAsset("user-2", "project-2", LinkProjectAssetRequest{
		AssetID: "no-such-resource",
	}); err == nil {
		t.Fatal("LinkProjectAsset succeeded for missing resource, want error")
	}
}

func TestCloudAgentProjectAssetSource(t *testing.T) {
	s, db := newProjectAssetLinkTestService(t)
	if err := db.AutoMigrate(&model.VoiceProfile{}, &model.CharacterVoiceBinding{}); err != nil {
		t.Fatal(err)
	}
	primary := model.Asset{ID: "person", UserID: "u", Category: model.AssetCategoryCharacter, PrimaryVersionID: "v1", Status: model.AssetVersionStatusConfirmed}
	for _, row := range []any{
		&model.Project{ID: "p", UserID: "u", Name: "短剧", Status: model.ProjectStatusActive},
		&model.Project{ID: "p2", UserID: "u", Name: "另一部", Status: model.ProjectStatusActive},
		&primary,
		&model.ProjectAssetLink{ID: "link", ProjectID: "p", AssetID: primary.ID},
		&model.AssetVersion{ID: "v1", AssetID: primary.ID, Status: model.AssetVersionStatusConfirmed, Version: 1, DefinitionJSON: `{"appearance":"黑发","activeOutfitId":"造型一","outfits":[{"id":"造型一","clothing":"青衣","resourceId":"image"}]}`},
		&model.AssetRepresentation{ID: "portrait", AssetVersionID: "v1", Role: "primary", ResourceID: "image", MediaType: "image"},
		&model.AssetRepresentation{ID: "outfit", AssetVersionID: "v1", Role: "outfit:1", ResourceID: "image", MediaType: "image", MetadataJSON: `{"outfitId":"造型一"}`},
		&model.Resource{ID: "image", UserID: "u", Kind: "image", Status: model.ResourceStatusReady},
		&model.CharacterVoiceBinding{ID: "binding", AssetVersionID: "v1", VoiceProfileID: "voice"},
		&model.VoiceProfile{ID: "voice", UserID: "u", Status: "active", VoiceKey: "private", Language: "普通话", Timbre: "清朗"},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	m := &model.AgentProjectMemory{
		AgentProjectMemoryScope: model.AgentProjectMemoryScope{UserID: "u", OwnerKey: "u", ProjectKind: "project", ProjectID: "p"},
		SubjectKind:             "character", SubjectID: "person", Facet: "appearance",
	}
	src := AgentMemorySource{Type: "asset", ID: primary.ID}
	original, value, err := s.resolveProjectMemory(m, src)
	if err != nil || value != "黑发" || original.Source.ResourceID != "image" || !original.Adopted || original.Signature == "" {
		t.Fatalf("invalid character metadata: %+v %q %v", original, value, err)
	}
	m.Facet = "clothing"
	if _, text, err := s.resolveProjectMemory(m, src); err != nil || text != "青衣" {
		t.Fatalf("active outfit missing: %q %v", text, err)
	}
	m.ProjectID = "p2"
	if _, _, err := s.resolveProjectMemory(m, src); err == nil {
		t.Fatal("asset leaked into an unlinked project")
	}
	m.ProjectID, m.Facet = "p", "voice"
	if voice, text, err := s.resolveProjectMemory(m, src); err != nil || text != "普通话 清朗" || voice.Source.ResourceID != "" {
		t.Fatalf("invalid voice metadata: %+v %q %v", voice, text, err)
	}
	if err := db.Model(&model.VoiceProfile{}).Where("id = ?", "voice").Update("status", "disabled").Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.resolveProjectMemory(m, src); err == nil {
		t.Fatal("disabled voice remained valid")
	}
	m.Facet = "appearance"
	if err := db.Create(&model.AssetVersion{ID: "v2", AssetID: primary.ID, Status: model.AssetVersionStatusDraft, Version: 2, DefinitionJSON: `{"appearance":"红发"}`}).Error; err != nil {
		t.Fatal(err)
	}
	primary.PrimaryVersionID, primary.Status = "v2", model.AssetVersionStatusDraft
	if err := db.Save(&primary).Error; err != nil {
		t.Fatal(err)
	}
	if current, text, err := s.resolveProjectMemory(m, original.Source); err != nil || text != value || current.Source.Version != original.Source.Version {
		t.Fatalf("draft replaced adopted version: %q %v", text, err)
	}
	if err := db.Model(&model.AssetVersion{}).Where("id = ?", "v2").Update("status", model.AssetVersionStatusConfirmed).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.resolveProjectMemory(m, original.Source); err == nil {
		t.Fatal("superseded version remained valid")
	}
}

func TestCloudAgentProjectShotSource(t *testing.T) {
	s, db := newProjectAssetLinkTestService(t)
	if err := db.AutoMigrate(&model.ShotRevision{}, &model.ShotArtifact{}); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.Project{ID: "p", UserID: "u", Name: "短剧", Status: model.ProjectStatusActive},
		&model.Shot{ID: "shot", UnitID: "unit", ProjectID: "p", CurrentRevisionID: "rev"},
		&model.ShotRevision{ID: "rev", ShotID: "shot", ContinuityNotes: "左手持伞", CameraAngle: "平视"},
		&model.ShotArtifact{ID: "selected", ProjectID: "p", UnitID: "unit", ShotID: "shot", RevisionID: "rev", Selected: true, Status: "ready", Type: "image", ResourceID: "still"},
		&model.Resource{ID: "still", UserID: "u", Kind: "image", Status: model.ResourceStatusReady},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	m := &model.AgentProjectMemory{
		AgentProjectMemoryScope: model.AgentProjectMemoryScope{UserID: "u", OwnerKey: "u", ProjectKind: "project", ProjectID: "p"},
		SubjectKind:             "shot", SubjectID: "shot", Facet: "continuity",
	}
	src := AgentMemorySource{Type: "shot", ID: "shot", VariantID: "selected"}
	evidence, text, err := s.resolveProjectMemory(m, src)
	if err != nil || text != "左手持伞 平视" || evidence.Adopted || evidence.Source.ResourceID != "still" {
		t.Fatalf("invalid shot metadata: %+v %q %v", evidence, text, err)
	}
	if err := db.Model(&model.ShotArtifact{}).Where("id = ?", "selected").Update("status", "stale").Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.resolveProjectMemory(m, evidence.Source); err == nil {
		t.Fatal("stale shot artifact remained valid")
	}
}
