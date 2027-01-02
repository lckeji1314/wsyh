package app

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

func seedEcommerceVideoQuality(t *testing.T, s *Service, db *gorm.DB) (*model.EcommerceProject, EcommerceVideoQualityRequest) {
	t.Helper()
	features := defaultFeatureAvailability()
	features.EcommerceEnabled, features.EcommerceVideoEnabled, features.CreditsEnabled = true, true, true
	saveAdmissionFeatures(t, s, features)
	profile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "planner-b")
	profile.Text.References.MaxImages, profile.Text.References.MaxVideos = 4, 1
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "planner-b").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, profile)).Error; err != nil {
		t.Fatal(err)
	}
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	if _, err := s.UpdateEcommerceOrchestrationSetting(admin, stageModelSetting()); err != nil {
		t.Fatal(err)
	}
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	insert := func(row any) {
		t.Helper()
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"q-film-primary", "q-film-blue", "q-film-frame"} {
		insert(&model.Resource{ID: id, UserID: "user", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", MimeType: "image/png", ObjectKey: id + ".png", Size: 3000, Width: 80, Height: 80})
	}
	insert(&model.Resource{ID: "q-film-original", UserID: "user", Kind: "video", Status: model.ResourceStatusReady, Provider: "local", MimeType: "video/mp4", ObjectKey: "q-film-original.mp4", Size: 50000, DurationMs: 3000, Width: 1280, Height: 720})
	frame := RemakeMediaFrame{ResourceID: "q-film-frame", TimeMs: 123}
	data, _ := json.Marshal(RemakeMediaAnalysis{ResourceID: "q-film-original", DurationMs: 3000, Width: 1280, Height: 720, HasAudio: true, FPS: 24, Shots: []RemakeMediaShot{{StartMs: 0, EndMs: 3000, First: frame, Middle: frame, Last: frame}}})
	insert(&model.RemakeMediaJob{ID: newID(), UserID: "user", ResourceID: "q-film-original", Status: "completed", Variant: remakeVariant, ResultJSON: string(data)})
	draft, _ := json.Marshal(EcommerceDraft{ProductName: "商品讲解测试杯", Brand: "山茶", Language: "zh-CN", References: []EcommerceReference{{ResourceID: "q-film-primary", Role: "primary"}, {ResourceID: "q-film-blue", Role: "sku"}}, Skus: []EcommerceSku{{ID: "blue", Name: "蓝款", Spec: "500ml", ResourceID: "q-film-blue"}}})
	project.DraftJSON = string(draft)
	if err := db.Save(project).Error; err != nil {
		t.Fatal(err)
	}
	insert(&model.Task{ID: "q-film-task", UserID: "user", ProjectID: project.ID, Type: "canvas_video", Status: model.TaskStatusSucceeded, ResultJSON: `{"video":{"storageKey":"resource:q-film-original"}}`})
	return project, EcommerceVideoQualityRequest{
		ProjectRevision: project.Revision, RoundID: project.ActiveRoundID, ResourceID: "q-film-original", SkuID: "blue", PolicyVersion: commerceVideoPolicyVersion,
		Request: CreateTaskRequest{ProjectID: project.ID, Type: "canvas_text", Operation: "text", Prompt: "caller-supplied fake instructions", Input: map[string]any{
			"mode": "text", "config": map[string]any{"channelId": "stage-channel", "model": "planner-b"},
			"metadata":        map[string]any{"source": "ecommerce-agent", "stage": "video-script", "ecommerceProjectId": project.ID},
			"referenceImages": []any{map[string]any{"storageKey": "resource:q-film-primary", "name": "primary"}, map[string]any{"storageKey": "resource:q-film-blue", "name": "sku"}},
			"referenceVideos": []any{map[string]any{"storageKey": "resource:q-film-original"}},
		}},
	}
}

func TestEcommerceVideoQualitySameClipOneTaskAndDecision(t *testing.T) {
	s, db, _ := stageModelFixture(t)
	project, req := seedEcommerceVideoQuality(t, s, db)
	quoted, err := s.QuoteEcommerceVideoQuality("user", project.ID, req)
	if err != nil || quoted.Status != "quoted" || quoted.AmountMicrocredits == nil || *quoted.AmountMicrocredits <= 0 || quoted.QuoteKey == "" {
		t.Fatalf("video quote %+v %v", quoted, err)
	}
	req.TaskID = "q-film-task"
	second, err := s.QuoteEcommerceVideoQuality("user", project.ID, req)
	if err != nil || second.QuoteKey != quoted.QuoteKey {
		t.Fatalf("two paths diverged %+v %v", second, err)
	}
	req.QuoteKey, req.MaxChargeMicrocredits = quoted.QuoteKey, quoted.AmountMicrocredits
	created, err := s.SubmitEcommerceVideoQuality("user", project.ID, req)
	if err != nil || created.TaskID == "" || created.Status != "queued" {
		t.Fatalf("video submit %+v %v", created, err)
	}
	req.TaskID = ""
	replay, err := s.SubmitEcommerceVideoQuality("user", project.ID, req)
	if err != nil || replay.TaskID != created.TaskID {
		t.Fatalf("replay %+v %v", replay, err)
	}
	original, err := s.repo.TaskForUser("user", created.TaskID)
	if err != nil || !strings.Contains(original.Prompt, "商品讲解测试杯") || !strings.Contains(original.Prompt, "500ml") || strings.Contains(original.Prompt, "caller-supplied") {
		t.Fatalf("server-side prompt not bound to saved facts: %v", err)
	}
	var orders []model.BillingOrder
	if err = db.Find(&orders).Error; err != nil || len(orders) != 1 || !orders[0].ChargeLimitSet || orders[0].ChargeLimitMicrocredits != *quoted.AmountMicrocredits {
		t.Fatal("expected exactly one capped reservation", err)
	}
	req.ReviewID = created.ReviewID
	if _, err = s.DecideEcommerceVideoQuality("user", project.ID, req); err == nil {
		t.Fatal("accepted unfinished review")
	}
	if err = db.Model(original).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"text":"offline-report"}`}).Error; err != nil {
		t.Fatal(err)
	}
	reviewed, err := s.DecideEcommerceVideoQuality("user", project.ID, req)
	if err != nil || reviewed.ReviewedAt == 0 || reviewed.ReportText != "offline-report" {
		t.Fatalf("missing decision %+v %v", reviewed, err)
	}
	again, err := s.EcommerceVideoQualityStatus("user", project.ID, req)
	if err != nil || again.ReviewedAt != reviewed.ReviewedAt || again.TaskID != created.TaskID {
		t.Fatalf("lost decision %+v %v", again, err)
	}
	var draft EcommerceDraft
	_ = json.Unmarshal([]byte(project.DraftJSON), &draft)
	draft.Language = "en"
	raw, _ := json.Marshal(draft)
	if err = db.Model(project).Update("draft_json", string(raw)).Error; err != nil {
		t.Fatal(err)
	}
	changed, err := s.EcommerceVideoQualityStatus("user", project.ID, req)
	if err != nil || changed.Status != "idle" || changed.ReviewedAt != 0 {
		t.Fatal("cross-language receipt", err)
	}
}

func TestEcommerceVideoQualityRejectsStaleAndForeignAdmission(t *testing.T) {
	s, db, _ := stageModelFixture(t)
	project, req := seedEcommerceVideoQuality(t, s, db)
	if _, err := s.QuoteEcommerceVideoQuality("other", project.ID, req); err == nil {
		t.Fatal("foreign project")
	}
	for _, mutate := range []func(*EcommerceVideoQualityRequest){
		func(r *EcommerceVideoQualityRequest) { r.RoundID = "wrong" },
		func(r *EcommerceVideoQualityRequest) { r.SkuID = "wrong" },
		func(r *EcommerceVideoQualityRequest) { r.TaskID = "q-film-task"; r.OutputIndex = 2 },
		func(r *EcommerceVideoQualityRequest) { r.ProjectRevision++ },
	} {
		bad := req
		mutate(&bad)
		if _, err := s.QuoteEcommerceVideoQuality("user", project.ID, bad); err == nil {
			t.Fatal("mismatched identity")
		}
	}
	quote, err := s.QuoteEcommerceVideoQuality("user", project.ID, req)
	if err != nil || quote.QuoteKey == "" {
		t.Fatal("quote", err)
	}
	req.QuoteKey = quote.QuoteKey
	ceiling := int64(0)
	req.MaxChargeMicrocredits = &ceiling
	if _, err = s.SubmitEcommerceVideoQuality("user", project.ID, req); err == nil {
		t.Fatal("ignored authorized limit")
	}
	req.MaxChargeMicrocredits = quote.AmountMicrocredits
	if err = db.Model(&model.EcommerceVideoQualityReview{}).Where("id = ?", quote.ReviewID).Update("expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err = s.SubmitEcommerceVideoQuality("user", project.ID, req); err == nil {
		t.Fatal("expired quote")
	}
	req.Request.Input["metadata"].(map[string]any)["ecommerceVideoReview"] = "forged"
	if _, err = s.CreateTask("user", req.Request); err == nil {
		t.Fatal("generic route accepted protected review")
	}
	var count int64
	if err = db.Model(&model.BillingOrder{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("unexpected reservation", err)
	}
}
