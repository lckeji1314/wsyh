package app

import (
	"encoding/json"
	"strings"
	"testing"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/repository"
)

func commerceDirectorFixture(t *testing.T, s *Service, db *gorm.DB, source AgentMemorySource, action string, params any) productionAction {
	t.Helper()
	if s.coordinator == nil {
		s.coordinator = platform.NewCoordinatorWithRedis(nil, t.Name())
		s.platformDomain().Coordinator = s.coordinator
	}
	if e := db.AutoMigrate(&model.AgentProduction{}, &model.AgentProductionBinding{}); e != nil {
		t.Fatal(e)
	}
	p := &model.AgentProduction{ID: "commerce-production", UserID: "user", RootRunID: "first", ConversationID: "first", Kind: "ecommerce", ScopeDigest: "shop", GoalJSON: "{}", WindowJSON: "{}", BudgetLimitMicrocredits: 100000000}
	if e := s.repo.CreateAgentProduction(p); e != nil {
		t.Fatal(e)
	}
	state := &cloudAgentRuntime{}
	state.Request.ProfessionalSources = []AgentMemorySource{source}
	if e := s.validateAgentProfessionalSources("user", &state.Request); e != nil {
		t.Fatal(e)
	}
	raw, e := json.Marshal(params)
	if e != nil {
		t.Fatal(e)
	}
	idx := 0
	return productionAction{Mode: "prepare", Domain: "ecommerce", UserID: "user", ProjectID: source.ID, ProductionID: p.ID, RunID: "first", StepID: "step1", OperationKey: "commerce-op", SourceIndex: &idx, Action: action, Params: raw, State: state}
}
func approveCommerceFixture(t *testing.T, s *Service, a productionAction, prepared productionResult) productionAction {
	t.Helper()
	p := productionPayload{Action: a, Prepared: prepared, AuthorizationRevision: 1}
	payload, e := json.Marshal(p)
	if e != nil {
		t.Fatal(e)
	}
	b := &model.AgentProductionBinding{ID: "commerce-binding", UserID: a.UserID, ProductionID: a.ProductionID, RunID: a.RunID, StepID: a.StepID, OperationKey: a.OperationKey, Domain: a.Domain, Action: a.Action, ProjectID: a.ProjectID, ObjectID: a.ObjectID, ObjectVersion: prepared.Version, NativeJobID: prepared.NativeJobID, InputDigest: productionInputDigest(p), PayloadJSON: string(payload), AuthorizedMicrocredits: prepared.QuoteMicrocredits, ApprovalID: "approval"}
	if e = s.repo.Transaction(func(tx *repository.Repository) error { return reserveProductionAction(tx, b) }); e != nil {
		t.Fatal(e)
	}
	a.Mode, a.Binding, a.ApprovalID = "execute", b, b.ApprovalID
	return a
}
func TestAgentProductionCommerceProductAndAdopt(t *testing.T) {
	s, db, p, source := qualityServiceFixture(t)
	out := 0
	args := commerceAdoptParams{ImageID: source.ImageID, TaskID: source.TaskID, OutputIndex: &out, ResourceID: "finished", Original: true}
	a := commerceDirectorFixture(t, s, db, AgentMemorySource{Type: "ecommerce", ID: p.ID, SubID: "blue"}, "adopt", args)
	read := a
	read.Mode, read.Action, read.Params = "read", "product", nil
	if result, e := s.productionEcommerce(t.Context(), read); e != nil || result.Version == "" {
		t.Fatalf("product: %+v %v", result, e)
	}
	read.UserID = "other"
	if _, e := s.productionEcommerce(t.Context(), read); e == nil {
		t.Fatal("accepted foreign source")
	}
	bad := a
	bad.Params = json.RawMessage(`{"imageId":"slot","taskId":"source-task","original":true,"resourceId":"finished"}`)
	if _, e := s.productionEcommerce(t.Context(), bad); e == nil {
		t.Fatal("missing output index defaulted to first")
	}
	q, e := s.productionEcommerce(t.Context(), a)
	if e != nil || q.Version == "" || q.QuoteMicrocredits != 0 {
		t.Fatal(q, e)
	}
	a = approveCommerceFixture(t, s, a, q)
	bad = a
	bad.ApprovalID = "other"
	if _, e = s.productionEcommerce(t.Context(), bad); e == nil {
		t.Fatal("accepted wrong approval")
	}
	done, e := s.productionEcommerce(t.Context(), a)
	if e != nil || done.ReceiptRef != "finished" {
		t.Fatal(done, e)
	}
	payload, e := decodeProductionPayload(a.Binding)
	if e != nil {
		t.Fatal(e)
	}
	payload.Result = done
	raw, e := json.Marshal(payload)
	if e != nil {
		t.Fatal(e)
	}
	id, e := s.productionCommerceAdopted("user", p.ID, raw)
	if e != nil || id != "finished" {
		t.Fatal(id, e)
	}
	if _, e = s.productionCommerceAdopted("other", p.ID, raw); e == nil {
		t.Fatal("adoption leaked")
	}
	if e = db.Model(&model.EcommerceDeliverySelection{}).Where("user_id=? AND task_id=?", "user", source.TaskID).UpdateColumn("revision", gorm.Expr("revision + 1")).Error; e != nil {
		t.Fatal(e)
	}
	if _, e = s.productionCommerceAdopted("user", p.ID, raw); e == nil {
		t.Fatal("stale selection accepted")
	}
}
func TestAgentProductionCommerceThreeSKUTwoLanguages(t *testing.T) {
	t.Setenv("AI_MODE", "disabled")
	s, db, _, _ := ecommerceCreationTestService(t)
	p, e := s.CreateEcommerceProject("user")
	if e != nil {
		t.Fatal(e)
	}
	profile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test")
	profile.Text.References.MaxImages = 4
	if e = db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, profile)).Error; e != nil {
		t.Fatal(e)
	}
	if e = s.repo.SaveSystemSetting(&model.SystemSetting{Key: ecommerceAgentSettingKey, ValueJSON: `{"channelModelId":"cm","channelId":"channel","modelKey":"text-test"}`}); e != nil {
		t.Fatal(e)
	}
	draft := EcommerceDraft{ProductName: "杯子", Platform: "taobao", ImageType: "sku", Language: "zh-CN", Count: 3}
	var variants []commercePlanVariant
	for _, id := range []string{"primary", "red", "blue", "green"} {
		if e = db.Create(&model.Resource{ID: id, UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png", Size: 1024, Width: 540, Height: 640}).Error; e != nil {
			t.Fatal(e)
		}
		role := "primary"
		if id != "primary" {
			role = "sku"
			draft.Skus = append(draft.Skus, EcommerceSku{ID: id, Name: id, ResourceID: id, Count: 1})
			for _, lang := range []string{"zh-CN", "en"} {
				variants = append(variants, commercePlanVariant{SKU: id, Language: lang, Count: 1})
			}
		}
		draft.References = append(draft.References, EcommerceReference{ResourceID: id, Role: role})
	}
	if e = db.Model(p).Update("draft_json", mustJSON(draft)).Error; e != nil {
		t.Fatal(e)
	}
	a := commerceDirectorFixture(t, s, db, AgentMemorySource{Type: "ecommerce", ID: p.ID}, "planning", map[string]any{"variants": variants})
	const goal = "突出手柄的弧形结构"
	a.State.Request.Production = &AgentProductionIntent{Goal: goal}
	quote, e := s.productionEcommerce(t.Context(), a)
	if e != nil || quote.QuoteMicrocredits != 600 || quote.NativeJobID == "" || quote.ExpiresAtUnix <= 0 {
		t.Fatal(quote, e)
	}
	replay, e := s.productionEcommerce(t.Context(), a)
	if e != nil || replay.NativeJobID != quote.NativeJobID {
		t.Fatal("duplicate planning queue", e)
	}
	q, e := s.EcommerceQueue("user", quote.NativeJobID)
	if e != nil || q.Status != "quoted" || len(q.Items) != 6 {
		t.Fatal(q, e)
	}
	unique := map[string]bool{}
	for _, item := range q.Items {
		project, e := s.repo.EcommerceProject("user", item.ProjectID)
		if e != nil {
			t.Fatal(e)
		}
		var d EcommerceDraft
		if e = json.Unmarshal([]byte(project.DraftJSON), &d); e != nil || len(d.Skus) != 1 || len(d.References) != 2 || d.References[1].ResourceID != d.Skus[0].ResourceID {
			t.Fatal("mixed sku", e)
		}
		snapshot, err := s.queueSnapshot(item)
		if err != nil || snapshot.Planning == nil || !strings.Contains(snapshot.Planning.Request.Prompt, goal) {
			t.Fatalf("agent production goal missing from approved brief: %v", err)
		}
		req := snapshot.Planning.Request
		if _, err := s.prepareEcommerceWorkbenchTask("user", req.Input, req.Prompt); err != nil {
			t.Fatal(err)
		}
		selection, ok := req.Input[ecommerceSelectionField].(*ecommerceSkillSelection)
		if !ok || !strings.Contains(selection.Match.Text, goal) || !strings.Contains(selection.Match.Text, d.Skus[0].Name) {
			t.Fatal("the selector needs the user's production goal and the authorized variant")
		}
		unique[d.Language+"/"+d.Skus[0].ID] = true
	}
	var count int64
	if e = db.Model(&model.BillingOrder{}).Count(&count).Error; e != nil || count != 0 || len(unique) != 6 {
		t.Fatal("quote created orders or lost a language", count, e)
	}
	a = approveCommerceFixture(t, s, a, quote)
	for i := 0; i < 2; i++ {
		active, e := s.productionEcommerce(t.Context(), a)
		if e != nil || !active.Pending || active.NativeJobID != q.ID {
			t.Fatal(active, e)
		}
	}
}
func TestAgentProductionCommerceFilmReconciliation(t *testing.T) {
	s, db, _ := stageModelFixture(t)
	p, req := seedEcommerceVideoQuality(t, s, db)
	idx := 0
	args := commerceVideoParams{TaskID: "q-film-task", ResourceID: req.ResourceID, OutputIndex: &idx, SKU: "blue"}
	a := commerceDirectorFixture(t, s, db, AgentMemorySource{Type: "ecommerce", ID: p.ID, SubID: "blue"}, "video_quality", args)
	q, e := s.productionEcommerce(t.Context(), a)
	if e != nil || q.QuoteMicrocredits <= 0 || q.NativeJobID == "" || q.ExpiresAtUnix <= 0 {
		t.Fatal(q, e)
	}
	a = approveCommerceFixture(t, s, a, q)
	invalid := a
	args.SKU = "other"
	invalid.Params, _ = json.Marshal(args)
	if _, e := s.productionEcommerce(t.Context(), invalid); e == nil {
		t.Fatal("wrong SKU accepted")
	}
	first, e := s.productionEcommerce(t.Context(), a)
	if e != nil || !first.Pending || first.TaskID == "" {
		t.Fatal(first, e)
	}
	replay, e := s.productionEcommerce(t.Context(), a)
	if e != nil || replay.TaskID != first.TaskID {
		t.Fatal("duplicate task", replay, e)
	}
	var n int64
	if e = db.Model(&model.BillingOrder{}).Count(&n).Error; e != nil || n != 1 {
		t.Fatal("wrong order count", n, e)
	}
	if e = db.Model(&model.Task{}).Where("id=?", first.TaskID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"text":"仅核对测试时段"}`}).Error; e != nil {
		t.Fatal(e)
	}
	got, e := s.pollProductionEcommerce(t.Context(), a)
	if e != nil || got.Pending || got.ReceiptRef != q.NativeJobID {
		t.Fatal(got, e)
	}
}

func TestAgentProductionCommerceSampleBudgetAndImages(t *testing.T) {
	t.Setenv("AI_MODE", "disabled")
	s, db, _, _ := ecommerceCreationTestService(t)
	features := defaultFeatureAvailability()
	features.EcommerceEnabled, features.ImageWorkbenchEnabled, features.CreditsEnabled = true, true, true
	saveAdmissionFeatures(t, s, features)
	profile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceOpenAIImage), "gpt-image-2")
	for _, row := range []any{
		&model.ChannelModel{ID: "ad-model", ChannelID: "channel", ModelKey: "gpt-image-2", ProviderModelKey: "gpt-image-2", Capability: "image", Protocol: model.ChannelInterfaceOpenAIImage, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, profile), BillingMode: "fixed_request", UnitPriceMicrocredits: 200, PriceConfigured: true, Enabled: true},
		&model.ChannelModelPriceTier{ID: "ad-tier", ChannelModelID: "ad-model", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 200, PriceConfigured: true, Enabled: true},
		&model.Resource{ID: "product", UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png", Width: 800, Height: 800, Size: 2048},
		&model.EcommerceProject{ID: "shop", UserID: "user", Name: "杯子", Revision: 1, ActiveRoundID: "round",
			DraftJSON: `{"productName":"杯子","imageType":"main","count":2,"references":[{"role":"primary","resourceId":"product"}]}`,
			PlanJSON:  `{"images":[{"id":"front","imageType":"main","prompt":"主图","ratio":"1:1","imageModel":"gpt-image-2"},{"id":"side","imageType":"main","prompt":"侧面","ratio":"1:1","imageModel":"gpt-image-2"}],"confirmedFacts":["杯子"],"uncertainFacts":[],"qualityChecks":[]}`},
	} {
		if e := db.Create(row).Error; e != nil {
			t.Fatal(e)
		}
	}
	a := commerceDirectorFixture(t, s, db, AgentMemorySource{Type: "ecommerce", ID: "shop"}, "images", commerceImagesParams{ChannelID: "channel", Model: "gpt-image-2", SampleFirst: true, Concurrency: 2, ImageIDs: []string{"front", "side"}, Parameters: map[string]any{"size": "1024x1024"}})
	quote, e := s.productionEcommerce(t.Context(), a)
	if e != nil || quote.NativeJobID == "" || quote.QuoteMicrocredits != 400 || quote.ExpiresAtUnix <= 0 {
		t.Fatal(quote, e)
	}
	a = approveCommerceFixture(t, s, a, quote)
	active, e := s.productionEcommerce(t.Context(), a)
	if e != nil || active.NativeJobID != quote.NativeJobID || !active.Pending {
		t.Fatal(active, e)
	}
	row, e := s.EcommerceBatch("user", quote.NativeJobID)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.tickEcommerceBatch(t.Context(), row); e != nil {
		t.Fatal(e)
	}
	row, e = s.EcommerceBatch("user", row.ID)
	if e != nil || len(row.Items) != 2 || !row.Items[0].IsSample || row.Items[0].TaskID == "" || row.Items[1].TaskID != "" {
		t.Fatal("non-sample dispatch before confirmation", row, e)
	}
	var n int64
	if e = db.Model(&model.BillingOrder{}).Count(&n).Error; e != nil || n != 1 {
		t.Fatal("expected a single sample reservation", n, e)
	}
	if amount, e := s.repo.AgentProductionExposure(a.UserID, a.ProductionID, a.Binding.ID, ""); e != nil || amount != 200 {
		t.Fatal("sample budget mismatch", amount, e)
	}
}

func TestAgentProductionCommerceFilmEvidenceReusesOriginal(t *testing.T) {
	s, db, _ := stageModelFixture(t)
	p, req := seedEcommerceVideoQuality(t, s, db)
	manifest, e := s.repo.RemakeMediaSource("user", req.ResourceID, remakeVariant)
	if e != nil || manifest == nil {
		t.Fatal("missing manifest", e)
	}
	var result RemakeMediaAnalysis
	if e = json.Unmarshal([]byte(manifest.ResultJSON), &result); e != nil || len(result.Shots) != 1 {
		t.Fatal("bad fixture", e)
	}
	result.Shots[0].Index = 1
	if e = db.Model(manifest).Update("result_json", mustJSON(result)).Error; e != nil {
		t.Fatal(e)
	}
	idx := 0
	args := commerceVideoParams{TaskID: "q-film-task", ResourceID: req.ResourceID, OutputIndex: &idx, SKU: "blue"}
	a := commerceDirectorFixture(t, s, db, AgentMemorySource{Type: "ecommerce", ID: p.ID, SubID: "blue"}, "video_evidence", args)
	bad := a
	args.ResourceID = "q-film-primary"
	bad.Params, _ = json.Marshal(args)
	if _, e = s.productionEcommerce(t.Context(), bad); e == nil {
		t.Fatal("accepted another resource")
	}
	q, e := s.productionEcommerce(t.Context(), a)
	if e != nil || q.Version == "" || q.QuoteMicrocredits != 0 || q.NativeJobID != "" {
		t.Fatal(q, e)
	}
	a = approveCommerceFixture(t, s, a, q)
	for i := 0; i < 2; i++ {
		evidence, e := s.productionEcommerce(t.Context(), a)
		if e != nil || evidence.NativeJobID != manifest.ID || evidence.ReceiptRef != manifest.ID || evidence.Pending {
			t.Fatal(evidence, e)
		}
	}
	var count int64
	if e = db.Model(&model.BillingOrder{}).Count(&count).Error; e != nil || count != 0 {
		t.Fatal("local extraction unexpectedly charged", count, e)
	}
	if e = db.Model(&model.RemakeMediaJob{}).Count(&count).Error; e != nil || count != 1 {
		t.Fatal("manifest not reused", count, e)
	}
	if e = db.Model(&model.Resource{}).Where("id=?", req.ResourceID).Update("size", 52787).Error; e != nil {
		t.Fatal(e)
	}
	if _, e = s.pollProductionEcommerce(t.Context(), a); e == nil {
		t.Fatal("accepted changed evidence")
	}
}
