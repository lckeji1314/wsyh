package app

import (
	"encoding/json"
	"strings"
	"testing"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

// Directions tasks read the saved project draft before the model check in
// every AI_MODE, so the check is only reached with a valid draft.
func saveEcommerceDirectionsDraft(t *testing.T, db *gorm.DB, project *model.EcommerceProject) {
	t.Helper()
	encoded, _ := json.Marshal(EcommerceDraft{ProductName: "蓝色耳机", Platform: "taobao", Language: "zh-CN", Count: 3, ImageType: "main", Ratio: "1:1"})
	if err := db.Model(project).Update("draft_json", string(encoded)).Error; err != nil {
		t.Fatal(err)
	}
}

func TestEcommerceAgentTaskRejectsStalePlanningModel(t *testing.T) {
	t.Setenv("AI_MODE", "disabled")
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	saveEcommerceDirectionsDraft(t, db, project)
	if err := svc.repo.SaveSystemSetting(&model.SystemSetting{Key: ecommerceAgentSettingKey, ValueJSON: `{"logicalModelId":"admin-selected-model"}`}); err != nil {
		t.Fatal(err)
	}
	setting, err := svc.EcommerceAgentSetting()
	if err != nil || setting.LogicalModelID != "admin-selected-model" {
		t.Fatalf("setting = %#v, %v", setting, err)
	}
	for _, stage := range []string{"planning", "product-understanding", "creative-directions"} {
		_, err := svc.CreateTask("user", CreateTaskRequest{Type: "canvas_text", Prompt: "plan", LogicalModelID: "outdated-model", Input: map[string]any{
			"mode": "text", "prompt": "plan", "metadata": map[string]any{"source": "ecommerce-agent", "stage": stage, "ecommerceProjectId": project.ID},
		}})
		if err == nil || !strings.Contains(err.Error(), "管理员更新") {
			t.Fatalf("%s task accepted stale model: %v", stage, err)
		}
	}
}

func TestAdminCatalogKeepsHealthyModelsWhenOneRevisionIsInvalid(t *testing.T) {
	svc, db, _, _ := creationTestService(t)
	good := seedAgentLogicalImageModel(t, svc, db)
	broken := model.LogicalModel{ID: "broken-ecommerce-catalog", Code: "broken-ecommerce-catalog", Name: "待修复模型", Capability: "text", Enabled: true, ActiveRevisionID: "broken-ecommerce-revision", PricePolicy: "channel", BillingMode: "token"}
	if err := db.Create(&broken).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.LogicalModelRevision{ID: broken.ActiveRevisionID, LogicalModelID: broken.ID, Version: 1, CapabilitySpecJSON: "{invalid", DefaultOptionsJSON: "{}"}).Error; err != nil {
		t.Fatal(err)
	}
	items, err := svc.AdminLogicalModels(&model.User{ID: "admin", Role: model.UserRoleAdmin})
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 2 {
		t.Fatalf("catalog lost models: %#v", items)
	}
	for _, item := range items {
		if item.ID == good.ID && !item.Available {
			t.Fatal("healthy model became unavailable")
		}
		if item.ID == broken.ID && (item.Available || item.ConfigurationError == "") {
			t.Fatal("broken model was not diagnosed and disabled")
		}
	}
}

// stageModelFixture seeds an administrator and three image-capable channel
// models that appear in the administrator's catalog.
func stageModelFixture(t *testing.T) (*Service, *gorm.DB, *model.User) {
	t.Helper()
	t.Setenv("AI_MODE", "disabled")
	svc, db, _, _ := creationTestService(t)
	admin := &model.User{ID: "admin", Username: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	if err := db.Create(admin).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.ModelChannel{ID: "stage-channel", Scope: model.ChannelScopeSystem, Enabled: true, Name: "分阶段渠道"}).Error; err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"vision-a", "planner-b", "fallback-f"} {
		profile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), key)
		profile.Text.References.MaxImages = 4
		item := model.ChannelModel{ID: key, ChannelID: "stage-channel", ModelKey: key, DisplayName: key, Capability: "text", Protocol: model.ChannelInterfaceChatCompletion, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, profile), BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true}
		tier := model.ChannelModelPriceTier{ID: key + "-tier", ChannelModelID: key, SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true}
		for _, record := range []any{&item, &tier} {
			if err := db.Create(record).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	return svc, db, admin
}

func stageModelSetting() EcommerceOrchestrationSetting {
	return EcommerceOrchestrationSetting{
		Version:   1,
		Vision:    EcommerceOrchestrationRole{Model: EcommerceOrchestrationModel{ChannelModelID: "vision-a"}, Fallback: EcommerceOrchestrationModel{ChannelModelID: "fallback-f"}},
		Marketing: EcommerceOrchestrationRole{Model: EcommerceOrchestrationModel{ChannelModelID: "planner-b"}},
		Director:  EcommerceOrchestrationRole{Reuse: "marketing"},
	}
}

// The stage configuration drives the models every ecommerce Agent page uses,
// and each analysis stage is bound to its own model.
func TestEcommerceStageSettingDrivesAgentModels(t *testing.T) {
	svc, db, admin := stageModelFixture(t)
	features := defaultFeatureAvailability()
	features.EcommerceEnabled = true
	saveAdmissionFeatures(t, svc, features)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	saveEcommerceDirectionsDraft(t, db, project)
	if _, err := svc.UpdateEcommerceOrchestrationSetting(admin, stageModelSetting()); err != nil {
		t.Fatal(err)
	}
	setting, err := svc.EcommerceAgentSetting()
	if err != nil || setting.planningRef().ChannelModelID != "planner-b" || setting.planningRef().ModelKey != "planner-b" || setting.visionRef().ChannelModelID != "vision-a" || setting.visionRef().ChannelID != "stage-channel" {
		t.Fatalf("resolved stage models = %#v, %v", setting, err)
	}
	task := func(stage, modelKey string) error {
		_, err := svc.CreateTask("user", CreateTaskRequest{Type: "canvas_text", Prompt: "analyze", Input: map[string]any{"mode": "text", "prompt": "analyze", "config": map[string]any{"channelId": "stage-channel", "model": modelKey}, "metadata": map[string]any{"source": "ecommerce-agent", "stage": stage, "ecommerceProjectId": project.ID}}})
		return err
	}
	if err := task("creative-directions", "planner-b"); err == nil || !strings.Contains(err.Error(), "管理员更新") {
		t.Fatalf("creative-directions accepted the planning model: %v", err)
	}
	if err := task("planning", "vision-a"); err == nil || !strings.Contains(err.Error(), "管理员更新") {
		t.Fatalf("planning accepted the vision model: %v", err)
	}
	if err := task("creative-directions", "vision-a"); err != nil && strings.Contains(err.Error(), "管理员更新") {
		t.Fatalf("creative-directions refused the configured vision model: %v", err)
	}
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "vision-a").Update("enabled", false).Error; err != nil {
		t.Fatal(err)
	}
	setting, err = svc.EcommerceAgentSetting()
	if err != nil || setting.visionRef().ChannelModelID != "fallback-f" || setting.planningRef().ChannelModelID != "planner-b" {
		t.Fatalf("disabled vision model did not fall back: %#v, %v", setting, err)
	}
}

func TestEcommerceCandidateSnapshotKeepsOrderAndThinking(t *testing.T) {
	metadata := map[string]any{"ecommerceModelCandidates": []any{
		map[string]any{"ref": map[string]any{"channelModelId": "vision-a", "channelId": "stage-channel", "modelKey": "vision-a"}, "thinkingLevel": "high"},
		map[string]any{"ref": map[string]any{"logicalModelId": "fallback-model"}, "thinkingLevel": "deep"},
	}}
	candidates := ecommerceCandidateSnapshot(metadata)
	if len(candidates) != 2 {
		t.Fatalf("candidates = %#v", candidates)
	}
	if candidates[0].Ref.ChannelModelID != "vision-a" || candidates[0].ThinkingLevel != "high" {
		t.Fatalf("primary candidate = %#v", candidates[0])
	}
	if candidates[1].Ref.LogicalModelID != "fallback-model" || candidates[1].ThinkingLevel != "deep" {
		t.Fatalf("fallback candidate = %#v", candidates[1])
	}
}

func TestEcommerceManagedTextRejectsUnknownStageAndOrdinaryTasks(t *testing.T) {
	candidates := []ecommerceStageCandidate{{Ref: EcommerceAgentModelRef{ChannelModelID: "primary"}}, {Ref: EcommerceAgentModelRef{ChannelModelID: "client-backup"}}}
	for _, test := range []struct {
		name, source, stage, mode string
		agent                     *agentToolRequests
	}{
		{name: "unknown stage", source: "ecommerce-agent", stage: "client-stage", mode: "text"},
		{name: "ordinary canvas", source: "canvas", stage: "planning", mode: "text"},
		{name: "image task", source: "ecommerce-agent", stage: "planning", mode: "image"},
		{name: "other agent", source: "ecommerce-agent", stage: "planning", mode: "text", agent: &agentToolRequests{}},
	} {
		t.Run(test.name, func(t *testing.T) {
			input := canvasGenerationInput{Mode: test.mode, AgentRequests: test.agent, Metadata: map[string]any{"source": test.source, "stage": test.stage, "ecommerceModelCandidates": candidates}}
			if ecommerceManagedTextInput(input) {
				t.Fatal("untrusted or unrelated input enabled ecommerce model fallback")
			}
		})
	}
}

func TestEcommerceTaskCreationReplacesClientCandidateSnapshot(t *testing.T) {
	svc, db, candidates := ecommerceQueueFallbackService(t, "https://models.example.com")
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	saveEcommerceDirectionsDraft(t, db, project)
	role := EcommerceOrchestrationRole{Model: EcommerceOrchestrationModel{ChannelModelID: candidates[0].Ref.ChannelModelID}, Fallback: EcommerceOrchestrationModel{ChannelModelID: candidates[1].Ref.ChannelModelID}, ThinkingLevel: "deep"}
	stages, err := json.Marshal(EcommerceOrchestrationSetting{Version: 1, Vision: role, Director: role})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.SaveSystemSetting(&model.SystemSetting{Key: ecommerceOrchestrationSettingKey, ValueJSON: string(stages)}); err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.SaveSystemSetting(&model.SystemSetting{Key: ecommerceAgentSettingKey, ValueJSON: `{}`}); err != nil {
		t.Fatal(err)
	}
	for _, stage := range []string{"client-stage", "product-understanding"} {
		t.Run(stage, func(t *testing.T) {
			req := CreateTaskRequest{Type: "canvas_text", Prompt: "识别商品", Model: "primary", Input: map[string]any{
				"mode": "text", "prompt": "识别商品", "config": map[string]any{"channelId": "primary-channel", "model": "primary"},
				"metadata": map[string]any{"source": "ecommerce-agent", "stage": stage, "ecommerceProjectId": project.ID, "ecommerceModelCandidates": []ecommerceStageCandidate{{Ref: EcommerceAgentModelRef{LogicalModelID: "client-controlled"}}, {Ref: EcommerceAgentModelRef{LogicalModelID: "expensive"}}}},
			}}
			task, err := svc.CreateTask("user", req)
			if err != nil {
				t.Fatal(err)
			}
			stored, err := svc.repo.TaskForUser("user", task.ID)
			if err != nil {
				t.Fatal(err)
			}
			var input canvasGenerationInput
			if err := json.Unmarshal([]byte(stored.InputJSON), &input); err != nil {
				t.Fatal(err)
			}
			snapshot := ecommerceCandidateSnapshot(input.Metadata)
			if stage == "client-stage" {
				if len(snapshot) != 0 || ecommerceManagedTextInput(input) {
					t.Fatalf("unknown stage retained client candidates: %+v", snapshot)
				}
				return
			}
			if len(snapshot) != 2 || snapshot[0].Ref != candidates[0].Ref || snapshot[1].Ref != candidates[1].Ref || snapshot[1].ThinkingLevel != "deep" {
				t.Fatalf("task did not receive the authoritative snapshot: %+v", snapshot)
			}
		})
	}
}

func TestEcommerceDirectTaskAllowsFirstManualRetry(t *testing.T) {
	svc, db, candidates := ecommerceQueueFallbackService(t, "https://models.example.com")
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	saveEcommerceDirectionsDraft(t, db, project)
	role := EcommerceOrchestrationRole{Model: EcommerceOrchestrationModel{ChannelModelID: candidates[0].Ref.ChannelModelID}, Fallback: EcommerceOrchestrationModel{ChannelModelID: candidates[1].Ref.ChannelModelID}}
	stages, err := json.Marshal(EcommerceOrchestrationSetting{Version: 1, Vision: role, Director: role})
	if err != nil {
		t.Fatal(err)
	}
	for _, setting := range []*model.SystemSetting{{Key: ecommerceOrchestrationSettingKey, ValueJSON: string(stages)}, {Key: ecommerceAgentSettingKey, ValueJSON: `{}`}} {
		if err := svc.repo.SaveSystemSetting(setting); err != nil {
			t.Fatal(err)
		}
	}
	created, err := svc.CreateTask("user", CreateTaskRequest{Type: "canvas_text", Prompt: "识别商品", Model: "primary", Input: map[string]any{
		"mode": "text", "prompt": "识别商品", "config": map[string]any{"channelId": "primary-channel", "model": "primary"},
		"metadata": map[string]any{"source": "ecommerce-agent", "stage": "product-understanding", "ecommerceProjectId": project.ID},
	}})
	if err != nil {
		t.Fatal(err)
	}
	stored, err := svc.repo.TaskForUser("user", created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.LogicalModelID != "" || stored.RouteRun != 1 {
		t.Fatalf("direct managed task must start at run 1: logical=%q run=%d", stored.LogicalModelID, stored.RouteRun)
	}
	if err := svc.repo.RefundBillingOrder(stored.BillingOrderID, "fixture: upstream rejected"); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(stored).Updates(map[string]any{"status": model.TaskStatusFailed, "attempts": 1, "error": "upstream rejected"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.RouteAttempt{ID: newID(), TaskID: stored.ID, RouteRun: 1, AttemptNumber: 1, ChannelModelID: "primary-model", Status: "failed", DispatchState: "rejected_no_job"}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetryTask("user", stored.ID); err != nil {
		t.Fatal(err)
	}
	retried, err := svc.repo.TaskForUser("user", stored.ID)
	if err != nil {
		t.Fatal(err)
	}
	if retried.RouteRun != 2 || retried.BillingOrderID == stored.BillingOrderID {
		t.Fatalf("manual retry did not create a new execution generation: %+v", retried)
	}
	// Claiming increments Attempts without resetting the previous lifetime count.
	retried.Attempts, retried.Status = 2, model.TaskStatusRunning
	if err := db.Model(retried).Updates(map[string]any{"attempts": retried.Attempts, "status": retried.Status}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.beginTaskRouteAttempt(retried); err != nil {
		t.Fatalf("first authorized manual retry was mistaken for a worker replay: %v", err)
	}
}

func TestEcommerceStageSettingRequiresAdminAndVisionModel(t *testing.T) {
	svc, _, admin := stageModelFixture(t)
	ordinary := &model.User{ID: "user", Role: model.UserRoleUser, Status: model.UserStatusActive}
	if _, err := svc.UpdateEcommerceOrchestrationSetting(ordinary, stageModelSetting()); err == nil {
		t.Fatal("ordinary user changed the stage models")
	}
	missingVision := stageModelSetting()
	missingVision.Vision = EcommerceOrchestrationRole{}
	if _, err := svc.UpdateEcommerceOrchestrationSetting(admin, missingVision); err == nil || !strings.Contains(err.Error(), "商品识别与视觉方向主模型") {
		t.Fatalf("stage setting without a vision model saved: %v", err)
	}
	if _, saved, err := svc.storedEcommerceOrchestrationSetting(); err != nil || saved {
		t.Fatalf("rejected update was stored: saved=%v err=%v", saved, err)
	}
}
