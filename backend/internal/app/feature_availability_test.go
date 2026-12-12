package app

import (
	"encoding/json"
	"errors"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/protocol"
	"yingce/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func TestFeatureAvailabilityDefaultsToDisableFrontendModels(t *testing.T) {
	svc, _ := newFeatureAvailabilityTestService(t)

	setting, err := svc.FeatureAvailability()
	if err != nil {
		t.Fatal(err)
	}
	if setting.TeamsEnabled || setting.EcommerceEnabled || setting.EcommerceVideoEnabled || setting.AudioWorkbenchEnabled || setting.ModelWorkbenchEnabled {
		t.Fatalf("new features must default to disabled: %#v", setting)
	}
	if setting.Configured || !setting.ShortDramaEnabled || !setting.TaskCenterEnabled || !setting.CreditsEnabled || !setting.CustomChannelsEnabled || setting.FrontendModelsEnabled || !setting.PluginCenterEnabled || !setting.SystemPluginsVisibleToUsers {
		t.Fatalf("FeatureAvailability() = %#v", setting)
	}
	payload, err := json.Marshal(setting)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(payload, &fields); err != nil {
		t.Fatal(err)
	}
	for _, retired := range []string{"homeHallMode", "inspirationSourcesVisible"} {
		if _, exists := fields[retired]; exists {
			t.Fatalf("retired feature flag is still exposed: %s", retired)
		}
	}
}

func TestFeatureAvailabilityLegacySettingKeepsCustomChannelsEnabled(t *testing.T) {
	svc, db := newFeatureAvailabilityTestService(t)
	legacy := &model.SystemSetting{Key: featureAvailabilitySettingKey, ValueJSON: `{"shortDramaEnabled":false,"taskCenterEnabled":true,"creditsEnabled":true}`}
	if err := db.Create(legacy).Error; err != nil {
		t.Fatal(err)
	}

	setting, err := svc.FeatureAvailability()
	if err != nil {
		t.Fatal(err)
	}
	if setting.ShortDramaEnabled || !setting.CustomChannelsEnabled || setting.FrontendModelsEnabled || !setting.PluginCenterEnabled || !setting.SystemPluginsVisibleToUsers {
		t.Fatalf("FeatureAvailability() = %#v", setting)
	}
	if setting.TeamsEnabled || setting.EcommerceEnabled || setting.EcommerceVideoEnabled {
		t.Fatalf("new features must default to disabled: %#v", setting)
	}
}

func TestUpdateFeatureAvailabilityPersistsAndAudits(t *testing.T) {
	svc, db := newFeatureAvailabilityTestService(t)
	actor := &model.User{ID: "admin-1", Role: model.UserRoleAdmin}
	want := FeatureAvailability{ShortDramaEnabled: false, TaskCenterEnabled: true, CreditsEnabled: false, CustomChannelsEnabled: true, PluginCenterEnabled: false, SystemPluginsVisibleToUsers: false}

	setting, err := svc.UpdateFeatureAvailability(actor, want)
	if err != nil {
		t.Fatal(err)
	}
	if !setting.Configured || setting.ShortDramaEnabled || !setting.TaskCenterEnabled || setting.CreditsEnabled || !setting.CustomChannelsEnabled || setting.PluginCenterEnabled || setting.SystemPluginsVisibleToUsers {
		t.Fatalf("UpdateFeatureAvailability() = %#v", setting)
	}
	if enabled, err := svc.FeatureEnabled(FeaturePluginCenter); err != nil || enabled {
		t.Fatalf("FeatureEnabled(pluginCenter) = %v, %v", enabled, err)
	}
	if err := svc.RequireFeature(FeatureShortDrama); err == nil {
		t.Fatal("RequireFeature(shortDrama) error = nil")
	} else {
		var authErr *AuthError
		if !errors.As(err, &authErr) || authErr.Status != 403 {
			t.Fatalf("RequireFeature(shortDrama) error = %#v", err)
		}
	}
	var auditCount int64
	if err := db.Model(&model.AdminAuditEvent{}).Where("action = ?", "feature_availability.update").Count(&auditCount).Error; err != nil {
		t.Fatal(err)
	}
	if auditCount != 1 {
		t.Fatalf("audit count = %d, want 1", auditCount)
	}
}

func TestWorkbenchAudioModelFeaturesDoNotGateOtherGenerationSources(t *testing.T) {
	svc, _ := newFeatureAvailabilityTestService(t)
	for _, kind := range []string{WorkbenchKindAudio, WorkbenchKindModel} {
		t.Run(kind, func(t *testing.T) {
			input := map[string]any{"mode": kind}
			if err := svc.requireTaskGenerationFeatures("user", "", "canvas_"+kind, "", "", input); err != nil {
				t.Fatalf("ordinary generation must not depend on workbench availability: %v", err)
			}
			input["metadata"] = map[string]any{"source": "workbench", "workbenchKind": kind}
			if got := workbenchKindFromTaskInput(input, "canvas_"+kind); got != kind {
				t.Fatalf("workbench kind = %q, want %q", got, kind)
			}
			if err := svc.requireTaskGenerationFeatures("user", "", "canvas_"+kind, "", "", input); err == nil {
				t.Fatal("closed workbench media must reject new tasks")
			}
		})
	}
	admin := &model.User{ID: "admin-1", Role: model.UserRoleAdmin}
	features := defaultFeatureAvailability()
	features.AudioWorkbenchEnabled, features.ModelWorkbenchEnabled = true, true
	if _, err := svc.UpdateFeatureAvailability(admin, features); err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{WorkbenchKindAudio, WorkbenchKindModel} {
		input := map[string]any{"mode": kind, "metadata": map[string]any{"source": "workbench", "workbenchKind": kind}}
		if err := svc.requireTaskGenerationFeatures("user", "", "canvas_"+kind, "", "", input); err != nil {
			t.Fatalf("enabled %s workbench rejected: %v", kind, err)
		}
	}
}

func TestEcommerceScopeRejectsAudioAndModelToolsAndKeepsProductImages(t *testing.T) {
	svc, db := newFeatureAvailabilityTestService(t)
	if err := db.AutoMigrate(&model.EcommerceProject{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.EcommerceProject{ID: "owned-commerce", UserID: "user", Name: "Product", Status: "draft", DraftJSON: "{}", PlanJSON: "{}"}).Error; err != nil {
		t.Fatal(err)
	}
	features := defaultFeatureAvailability()
	features.EcommerceEnabled, features.ImageWorkbenchEnabled, features.EcommerceVideoEnabled = true, true, true
	features.AudioWorkbenchEnabled, features.ModelWorkbenchEnabled = true, true
	if _, err := svc.UpdateFeatureAvailability(&model.User{ID: "admin-1", Role: model.UserRoleAdmin}, features); err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{WorkbenchKindAudio, WorkbenchKindModel} {
		for _, projectID := range []string{"", "owned-commerce"} {
			input := map[string]any{"mode": kind}
			if projectID == "" {
				input["metadata"] = map[string]any{"ecommerceProjectId": "owned-commerce"}
			}
			if err := svc.requireTaskGenerationFeatures("user", projectID, "canvas_"+kind, "", "", input); err == nil {
				t.Fatalf("%s task entered ecommerce scope through %q", kind, projectID)
			}
		}
	}
	for _, kind := range []string{WorkbenchKindImage, WorkbenchKindVideo} {
		input := map[string]any{"mode": kind, "metadata": map[string]any{"ecommerceProjectId": "owned-commerce"}}
		if err := svc.requireTaskGenerationFeatures("user", "", "canvas_"+kind, "", kind, input); err != nil {
			t.Fatalf("existing product %s flow rejected: %v", kind, err)
		}
	}
	for _, input := range []map[string]any{
		{"mode": "video", "metadata": map[string]any{"source": "workbench", "workbenchKind": "video"}},
		{"mode": "video", "metadata": map[string]any{"source": "workbench", "workbenchKind": "video", "ecommerceProjectId": "owned-commerce"}},
	} {
		projectID := "owned-commerce"
		if input["metadata"].(map[string]any)["ecommerceProjectId"] != nil {
			projectID = "different-project"
		}
		if err := svc.requireTaskGenerationFeatures("user", projectID, "canvas_video", "", "", input); err == nil {
			t.Fatalf("inconsistent workbench project scope accepted: %+v, %s", input, projectID)
		}
	}
	if err := svc.requireTaskGenerationFeatures("user", "ordinary-canvas", "canvas_video", "", "", map[string]any{"mode": "video"}); err != nil {
		t.Fatalf("ordinary canvas generation was mistaken for ecommerce: %v", err)
	}
	if err := svc.requireTaskGenerationFeatures("user", "owned-commerce", "canvas_video", "", WorkbenchKindVideo, map[string]any{"mode": "video"}); err != nil {
		t.Fatalf("accepted legacy task without workbench snapshot was blocked: %v", err)
	}
}

func TestPluginsForUserKeepsOfficialApplicationsAndHidesManagedPlugins(t *testing.T) {
	svc, _ := newFeatureAvailabilityTestService(t)
	admin := &model.User{ID: "admin-1", Role: model.UserRoleAdmin}
	if _, err := svc.UpdateFeatureAvailability(admin, FeatureAvailability{
		ShortDramaEnabled: true, TaskCenterEnabled: true, CreditsEnabled: true,
		CustomChannelsEnabled: true, PluginCenterEnabled: true, SystemPluginsVisibleToUsers: false,
	}); err != nil {
		t.Fatal(err)
	}
	svc.pluginRuntime = &pluginRuntime{plugins: map[string]pluginRecord{
		"bundled":  {Source: "bundled", Metadata: protocol.Metadata{ID: "bundled", Name: "系统协议", Version: "1"}},
		"uploaded": {Source: "uploaded", Metadata: protocol.Metadata{ID: "uploaded", Name: "自定义协议", Version: "1"}},
		"app":      {Source: "bundled", Metadata: protocol.Metadata{ID: WorkflowPluginRunningHub, Name: "官方应用", Version: "1"}},
	}}

	visibleToUser, err := svc.PluginsForUser(&model.User{ID: "user-1", Role: model.UserRoleUser})
	if err != nil {
		t.Fatal(err)
	}
	if len(visibleToUser) != 1 || visibleToUser[0].Manifest.ID != WorkflowPluginRunningHub {
		t.Fatalf("PluginsForUser(user) = %#v", visibleToUser)
	}
	visibleToAdmin, err := svc.PluginsForUser(admin)
	if err != nil {
		t.Fatal(err)
	}
	if len(visibleToAdmin) != 3 {
		t.Fatalf("PluginsForUser(admin) = %#v", visibleToAdmin)
	}
}

func TestCustomChannelTaskInputRequiresFeature(t *testing.T) {
	svc, _ := newFeatureAvailabilityTestService(t)
	actor := &model.User{ID: "admin-1", Role: model.UserRoleAdmin}
	if _, err := svc.UpdateFeatureAvailability(actor, FeatureAvailability{ShortDramaEnabled: true, TaskCenterEnabled: true, CreditsEnabled: true, CustomChannelsEnabled: false}); err != nil {
		t.Fatal(err)
	}

	customInput, err := normalizeTaskInput(map[string]any{"config": providerConfig{BaseURL: "https://example.com", APIKey: "private-key", Model: "text-model"}})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.requireCustomChannelsForTaskInput(customInput); err == nil {
		t.Fatal("custom channel task must be rejected when the feature is disabled")
	}
	systemInput, err := normalizeTaskInput(map[string]any{"config": providerConfig{ChannelID: "system-1", BaseURL: "/api/ai/system/system-1", APIKey: "system", Model: "text-model"}})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.requireCustomChannelsForTaskInput(systemInput); err != nil {
		t.Fatalf("system channel task error = %v", err)
	}
	legacySystemInput, err := normalizeTaskInput(map[string]any{"config": providerConfig{BaseURL: "/api/ai/system/system-1", APIKey: "system", Model: "text-model"}})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.requireCustomChannelsForTaskInput(legacySystemInput); err != nil {
		t.Fatalf("legacy system proxy task error = %v", err)
	}
}

func TestCreateTaskDoesNotClassifyCustomChannelAsMissingSystemModel(t *testing.T) {
	svc, _ := newFeatureAvailabilityTestService(t)
	actor := &model.User{ID: "admin-1", Role: model.UserRoleAdmin}
	if _, err := svc.UpdateFeatureAvailability(actor, FeatureAvailability{ShortDramaEnabled: true, TaskCenterEnabled: true, CreditsEnabled: true, CustomChannelsEnabled: false, FrontendModelsEnabled: true}); err != nil {
		t.Fatal(err)
	}

	_, err := svc.CreateTask("user-1", CreateTaskRequest{
		Type:   "canvas_text",
		Prompt: "test custom channel",
		Input: map[string]any{
			"mode":   "text",
			"config": providerConfig{BaseURL: "https://example.com/v1", APIKey: "private-key", Model: "text-model"},
		},
	})
	if err == nil {
		t.Fatal("CreateTask() error = nil")
	}
	var authErr *AuthError
	if !errors.As(err, &authErr) || authErr.Message != "自定义渠道暂未开放" {
		t.Fatalf("CreateTask() error = %#v, want custom channel feature error", err)
	}
}

func TestTaskBillingOrderSkipsPricingWhenCreditsDisabled(t *testing.T) {
	svc, _ := newFeatureAvailabilityTestService(t)
	actor := &model.User{ID: "admin-1", Role: model.UserRoleAdmin}
	if _, err := svc.UpdateFeatureAvailability(actor, FeatureAvailability{ShortDramaEnabled: true, TaskCenterEnabled: true, CreditsEnabled: false, CustomChannelsEnabled: true}); err != nil {
		t.Fatal(err)
	}

	order, err := svc.taskBillingOrder("user-1", &model.Task{ID: "task-1"}, map[string]any{"config": map[string]any{"channelId": "missing", "model": "missing"}})
	if err != nil {
		t.Fatal(err)
	}
	if order != nil {
		t.Fatalf("taskBillingOrder() = %#v, want nil", order)
	}
}

func newFeatureAvailabilityTestService(t *testing.T) (*Service, *gorm.DB) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if sqlDB, err := db.DB(); err == nil {
		sqlDB.SetMaxOpenConns(1)
	}
	if err := db.AutoMigrate(&model.SystemSetting{}, &model.AdminAuditEvent{}); err != nil {
		t.Fatal(err)
	}
	return New(repository.New(db), t.TempDir()), db
}
