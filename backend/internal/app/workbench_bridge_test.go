package app

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/workbench"
)

func TestWorkbenchEcommerceSampleChecksBeforeCharging(t *testing.T) {
	s, db, _, _ := ecommerceCreationTestService(t)
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	plan := model.EcommercePlan{Sample: &model.EcommerceSample{TaskID: "sample", ImageID: "slot", ResourceID: "original"}, Images: []model.EcommercePlanTask{{ID: "slot", TaskID: "sample", Language: "zh-CN"}, {ID: "target", Language: "zh-CN"}}}
	raw, err := json.Marshal(plan)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.EcommerceProject{}).Where("id = ?", project.ID).Update("plan_json", string(raw)).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Task{ID: "sample", ProjectID: project.ID, UserID: "user", Type: "canvas_image", Status: model.TaskStatusSucceeded, ResultJSON: `{"images":[{"resourceId":"original"}]}`}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Resource{ID: "original", UserID: "user", Kind: "image", Status: model.ResourceStatusReady}).Error; err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ round, task, issue string }{
		{"", "sample", "商品轮次已变化"},
		{"stale-round", "sample", "商品轮次已变化"},
		{project.ActiveRoundID, "outdated", "样稿已更换"},
		{project.ActiveRoundID, "sample", "未引用"},
	} {
		req := WorkbenchTaskInput{Kind: WorkbenchKindImage, EcommerceProjectID: project.ID, EcommerceRoundID: tc.round, EcommerceImageID: "target", EcommerceSampleTaskID: tc.task, References: []workbench.TaskReference{{Kind: "image", ResourceID: "different"}}}
		if _, err := s.CreateWorkbenchTask("user", req, "", ""); err == nil || !strings.Contains(err.Error(), tc.issue) {
			t.Fatalf("missing sample validation: %v", err)
		}
	}
	var count int64
	if err := db.Model(&model.BillingOrder{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("invalid sample created a billing order: %d %v", count, err)
	}
}

func TestWorkbenchTemplateGenericAdmissionUsesStoredSchema(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	if err := db.AutoMigrate(&model.WorkbenchTool{}, &model.WorkbenchPreset{}); err != nil {
		t.Fatal(err)
	}
	tool := model.WorkbenchTool{ID: "template-tool", Kind: "video", Name: "模板工具", Version: 2, Enabled: true, CapabilityJSON: `{"inputContract":{"slots":[{"key":"person","name":"人物","mediaTypes":["image"],"maxCount":1,"required":true,"minCount":1}]}}`}
	preset := model.WorkbenchPreset{ID: "template-preset", ToolID: tool.ID, Name: "模板", Version: 3, Enabled: true, PromptTemplate: "{{人物}}说{{台词}}", FieldsJSON: `[{"key":"人物","label":"人物","type":"media","slotKey":"person","required":true},{"key":"台词","label":"台词","type":"textarea","required":true}]`}
	for _, record := range []any{&tool, &preset, &model.Resource{ID: "template-person", UserID: "user", Kind: "image", Status: model.ResourceStatusReady}, &model.Resource{ID: "template-foreign", UserID: "other", Kind: "image", Status: model.ResourceStatusReady}} {
		if err := db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	newInput := func() map[string]any {
		return map[string]any{"mode": "video", "prompt": "client override", "config": map[string]any{"channelId": "custom-channel"}, "referenceImages": []any{map[string]any{"storageKey": "resource:template-person", "slotKey": "person"}}, "metadata": map[string]any{"source": "workbench", "workbenchKind": "video", "workbench": map[string]any{"kind": "video", "toolId": tool.ID, "presetId": preset.ID, "toolVersion": 2, "presetVersion": 3, "templateMode": "template", "templateValues": map[string]any{"台词": "你好{{人物}}"}, "templateFields": []any{}, "templatePrompt": "forged schema", "renderedPrompt": "forged output"}}}
	}
	input := newInput()
	prompt, err := s.prepareWorkbenchTemplateTask("user", "canvas_video", input, "client override")
	if err != nil || prompt != "@图片1说你好{{人物}}" || input["prompt"] != prompt {
		t.Fatalf("prompt=%q input=%+v error=%v", prompt, input, err)
	}
	snapshot := input["metadata"].(map[string]any)["workbench"].(map[string]any)
	if snapshot["templatePrompt"] != preset.PromptTemplate || len(snapshot["templateFields"].([]workbench.TemplateField)) != 2 {
		t.Fatalf("untrusted snapshot survived: %+v", snapshot)
	}
	for _, tc := range []struct {
		name   string
		mutate func(map[string]any)
	}{
		{"values must be object", func(input map[string]any) {
			input["metadata"].(map[string]any)["workbench"].(map[string]any)["templateValues"] = []any{"forged"}
		}},
		{"old version", func(input map[string]any) {
			input["metadata"].(map[string]any)["workbench"].(map[string]any)["presetVersion"] = 1
		}},
		{"unknown mode", func(input map[string]any) {
			input["metadata"].(map[string]any)["workbench"].(map[string]any)["templateMode"] = "run"
		}},
		{"foreign real media", func(input map[string]any) {
			input["referenceImages"].([]any)[0].(map[string]any)["storageKey"] = "resource:template-foreign"
		}},
		{"forged snapshot media", func(input map[string]any) {
			delete(input, "referenceImages")
			input["metadata"].(map[string]any)["workbench"].(map[string]any)["references"] = []any{map[string]any{"resourceId": "template-person", "kind": "image", "slotKey": "person"}}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input := newInput()
			tc.mutate(input)
			if _, err := s.prepareWorkbenchTemplateTask("user", "canvas_video", input, "client override"); err == nil {
				t.Fatal("invalid workbench submission accepted")
			}
		})
	}
	// Both system and user-channel task submissions cross this admission check before billing.
	features := defaultFeatureAvailability()
	features.VideoWorkbenchEnabled = true
	saveAdmissionFeatures(t, s, features)
	for _, channelID := range []string{"system-channel", "custom-channel"} {
		input := newInput()
		input["config"].(map[string]any)["channelId"] = channelID
		input["metadata"].(map[string]any)["workbench"].(map[string]any)["presetVersion"] = 1
		_, err := s.CreateTask("user", CreateTaskRequest{Type: "canvas_video", Prompt: "client override", Input: input})
		if err == nil || !strings.Contains(err.Error(), "模板已更新") {
			t.Fatalf("channel %s should reject stale template before model admission, got %v", channelID, err)
		}
	}
	features.VideoWorkbenchEnabled = false
	saveAdmissionFeatures(t, s, features)
	input = newInput()
	if _, err := s.CreateTask("user", CreateTaskRequest{Type: "canvas_video", Prompt: "client override", Input: input}); err == nil || !strings.Contains(err.Error(), "暂未开放") {
		t.Fatalf("disabled workbench was not rejected: %v", err)
	}
	features.VideoWorkbenchEnabled = true
	saveAdmissionFeatures(t, s, features)
	for _, key := range []string{"source", "workbenchKind"} {
		input := newInput()
		delete(input["metadata"].(map[string]any), key)
		if _, err := s.CreateTask("user", CreateTaskRequest{Type: "canvas_video", Prompt: "client override", Input: input}); err == nil || !strings.Contains(err.Error(), "来源和功能范围") {
			t.Fatalf("missing %s bypassed workbench admission: %v", key, err)
		}
	}
}

func TestCreateWorkbenchVideoTaskUsesReferenceModeAndPrice(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	profile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceMiniMaxVideo), "MiniMax-H3")
	profile.Video.Operations = []string{"text_to_video", "image_to_video", "reference_to_video", "audio_to_video"}
	profile.Video.References.MaxImages = 2
	totalVideoLimit := 15
	profile.Video.References.MaxTotalVideoDuration = &totalVideoLimit
	profile.Video.References.MaxTotalAudioDuration = ptr(15)
	profile.Video.Resolutions = []string{"480P"}
	profile.Video.DefaultResolution = "480P"
	capabilityJSON, err := json.Marshal(profile)
	if err != nil {
		t.Fatal(err)
	}
	for _, record := range []any{
		&model.SystemSetting{Key: featureAvailabilitySettingKey, ValueJSON: `{"videoWorkbenchEnabled":true}`},
		&model.ChannelModel{ID: "video-model", ChannelID: "channel", ModelKey: "MiniMax-H3", Capability: "video", Protocol: model.ChannelInterfaceMiniMaxVideo, Enabled: true, CapabilityConfigJSON: string(capabilityJSON)},
		&model.ChannelModelPriceTier{ID: "video-text-price", ChannelModelID: "video-model", SelectorKey: `{"operation":"text_to_video"}`, SelectorJSON: `{"operation":"text_to_video"}`, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, PriceConfigured: true, Enabled: true},
		&model.ChannelModelPriceTier{ID: "video-image-price", ChannelModelID: "video-model", SelectorKey: `{"operation":"image_to_video"}`, SelectorJSON: `{"operation":"image_to_video"}`, BillingMode: "fixed_request", UnitPriceMicrocredits: 20, PriceConfigured: true, Enabled: true},
		&model.Resource{ID: "video-image", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		&model.Resource{ID: "video-ref-1", UserID: "user", Kind: "video", Status: model.ResourceStatusReady, DurationMs: 8064},
		&model.Resource{ID: "video-ref-2", UserID: "user", Kind: "video", Status: model.ResourceStatusReady, DurationMs: 8064},
		&model.Resource{ID: "audio-ref-1", UserID: "user", Kind: "audio", Status: model.ResourceStatusReady, DurationMs: 8064},
		&model.Resource{ID: "audio-ref-2", UserID: "user", Kind: "audio", Status: model.ResourceStatusReady, DurationMs: 8064},
	} {
		if err := db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name, role, operation, price string
	}{
		{name: "text", operation: "text_to_video", price: "video-text-price"},
		{name: "first frame", role: "first_frame", operation: "image_to_video", price: "video-image-price"},
		{name: "reference image", role: "reference", operation: "reference_to_video", price: "video-image-price"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := WorkbenchTaskInput{Kind: WorkbenchKindVideo, Prompt: "Animate the subject", Model: "MiniMax-H3", ChannelID: "channel", Parameters: map[string]any{"resolution": "480P", "ratio": "16:9", "seconds": 15}}
			if tc.role != "" {
				req.References = []workbench.TaskReference{{ResourceID: "video-image", Kind: "image", Role: tc.role}}
			}
			resolved, err := s.workbenchDomain().ResolveTask("user", req)
			if err != nil {
				t.Fatal(err)
			}
			config, err := s.resolveWorkbenchProviderConfig(testGroupUserID(s), req.Kind, resolved.Operation, resolved.Model, resolved.LogicalModelID, resolved.ChannelID, resolved.Parameters, resolved.Input)
			if err != nil || config["priceTierId"] != tc.price {
				t.Fatalf("pre-admission config = %v, error = %v, want price %q", config, err, tc.price)
			}
			task, err := s.CreateWorkbenchTask("user", req, "", "")
			if err != nil {
				t.Fatal(err)
			}
			var input struct {
				Metadata struct {
					Operation string `json:"videoEditOperation"`
				} `json:"metadata"`
			}
			if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
				t.Fatal(err)
			}
			if task.Operation != tc.operation || input.Metadata.Operation != tc.operation {
				t.Fatalf("task operation = %q, input = %+v", task.Operation, input)
			}
			var execution canvasGenerationInput
			var stored model.Task
			if err := db.First(&stored, "id = ?", task.ID).Error; err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(stored.InputJSON), &execution); err != nil {
				t.Fatal(err)
			}
			for index := range execution.ReferenceImages {
				execution.ReferenceImages[index].URL = "https://media.example/frame.png"
			}
			providerRequest := protocolRequestFromInput(execution)
			if providerRequest.Operation != tc.operation {
				t.Fatalf("provider operation = %q, want %q", providerRequest.Operation, tc.operation)
			}
			if tc.role != "" {
				wantRole := tc.role
				if tc.role == "reference" {
					wantRole = "reference_image"
				}
				if len(providerRequest.Images) != 1 || providerRequest.Images[0].Role != wantRole {
					t.Fatalf("provider images = %+v, want role %q", providerRequest.Images, wantRole)
				}
			}
			var order model.BillingOrder
			if err := db.First(&order, "id = ?", task.BillingOrderID).Error; err != nil || order.PriceTierID != tc.price {
				t.Fatalf("billing price = %q, error = %v, want %q", order.PriceTierID, err, tc.price)
			}
		})
	}
	referencePrice := &model.ChannelModelPriceTier{
		ID: "video-reference-price", ChannelModelID: "video-model",
		SelectorKey: `{"operation":"video_to_video"}`, SelectorJSON: `{"operation":"video_to_video"}`,
		BillingMode: "fixed_request", UnitPriceMicrocredits: 20, PriceConfigured: true, Enabled: true,
	}
	if err := db.Create(referencePrice).Error; err != nil {
		t.Fatal(err)
	}
	overLimit := WorkbenchTaskInput{
		Kind: WorkbenchKindVideo, Prompt: "Animate the subject", Model: "MiniMax-H3", ChannelID: "channel",
		Parameters: map[string]any{"resolution": "480P", "ratio": "16:9", "seconds": 15},
		References: []workbench.TaskReference{{ResourceID: "video-ref-1", Kind: "video"}, {ResourceID: "video-ref-2", Kind: "video"}},
	}
	if _, err := s.CreateWorkbenchTask("user", overLimit, "", ""); err == nil || err.Error() != "参考视频总时长不能超过 15 秒" {
		t.Fatalf("CreateWorkbenchTask() error = %v, want total reference duration rejection", err)
	}
	overLimit.References = []workbench.TaskReference{{ResourceID: "video-image", Kind: "image"}, {ResourceID: "audio-ref-1", Kind: "audio"}, {ResourceID: "audio-ref-2", Kind: "audio"}}
	if _, err := s.CreateWorkbenchTask("user", overLimit, "", ""); err == nil || err.Error() != "参考音频总时长不能超过 15 秒" {
		t.Fatalf("CreateWorkbenchTask() error = %v, want total audio duration rejection", err)
	}
	// An image-to-video-only model must still reject an ordinary reference image.
	profile.Video.Operations = []string{"image_to_video"}
	profile.Video.DefaultOperation = "image_to_video"
	capabilityJSON, _ = json.Marshal(profile)
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-model").Update("capability_config_json", string(capabilityJSON)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateWorkbenchTask("user", WorkbenchTaskInput{Kind: WorkbenchKindVideo, Prompt: "Animate", Model: "MiniMax-H3", ChannelID: "channel", References: []workbench.TaskReference{{ResourceID: "video-image", Kind: "image", Role: "reference"}}}, "", ""); err == nil {
		t.Fatal("unsupported reference mode must fail admission")
	}
	var count int64
	if err := db.Model(&model.Task{}).Count(&count).Error; err != nil || count != 3 {
		t.Fatalf("task count = %d, error = %v; rejected input must not create a task", count, err)
	}
	if err := db.Model(&model.BillingOrder{}).Count(&count).Error; err != nil || count != 3 {
		t.Fatalf("order count = %d, error = %v; rejected input must not create a billing order", count, err)
	}

	features := defaultFeatureAvailability()
	features.EcommerceEnabled, features.EcommerceVideoEnabled = true, true
	saveAdmissionFeatures(t, s, features)
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	productVideo := WorkbenchTaskInput{
		Kind: WorkbenchKindVideo, Prompt: "Animate the product", Model: "MiniMax-H3", ChannelID: "channel",
		Parameters: map[string]any{"resolution": "480P", "ratio": "16:9", "seconds": 15},
		References: []workbench.TaskReference{{ResourceID: "video-image", Kind: "image", Role: "first_frame"}},
	}
	if _, err := s.CreateWorkbenchTask("user", productVideo, "", ""); err == nil || !strings.Contains(err.Error(), "视频暂未开放") {
		t.Fatalf("ordinary video must remain closed: %v", err)
	}
	productVideo.EcommerceProjectID = project.ID
	task, err := s.CreateWorkbenchTask("user", productVideo, "", "")
	if err != nil {
		t.Fatalf("product video with film workbench disabled: %v", err)
	}
	var stored model.Task
	if err := db.First(&stored, "id = ?", task.ID).Error; err != nil {
		t.Fatal(err)
	}
	var input struct {
		Metadata struct {
			Source             string `json:"source"`
			EcommerceProjectID string `json:"ecommerceProjectId"`
		} `json:"metadata"`
	}
	if err := json.Unmarshal([]byte(stored.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	if stored.ProjectID != project.ID || stored.WorkbenchKind != WorkbenchKindVideo || input.Metadata.EcommerceProjectID != project.ID || input.Metadata.Source != "workbench" {
		t.Fatalf("product video lost its owned scope: task=%+v metadata=%+v", stored, input.Metadata)
	}
	if _, err := s.CancelTask(context.Background(), "user", task.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RetryTask("user", task.ID); err != nil {
		t.Fatalf("product video retry must use ecommerce feature scope: %v", err)
	}
}

func TestWorkbenchCatalogUsesOwnedEcommerceScope(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	for _, record := range []any{
		&model.EcommerceProject{ID: "owned-commerce", UserID: "user", DraftJSON: "{}", PlanJSON: "{}", Revision: 1},
		&model.EcommerceProject{ID: "foreign-commerce", UserID: "other", DraftJSON: "{}", PlanJSON: "{}", Revision: 1},
		&model.WorkbenchTool{ID: "image-tool", Kind: WorkbenchKindImage, Name: "Product photo", Enabled: true, Version: 1},
		&model.WorkbenchTool{ID: "video-tool", Kind: WorkbenchKindVideo, Name: "Product motion", Enabled: true, Version: 1},
	} {
		if err := db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name, kind, projectID, want               string
		ecommerce, image, productVideo, filmVideo bool
	}{
		{name: "product_video_independent", kind: WorkbenchKindVideo, projectID: "owned-commerce", ecommerce: true, productVideo: true},
		{name: "ordinary_video_stays_closed", kind: WorkbenchKindVideo, ecommerce: true, productVideo: true, want: "视频暂未开放"},
		{name: "ordinary_video_enabled", kind: WorkbenchKindVideo, filmVideo: true},
		{name: "parent_disabled", kind: WorkbenchKindVideo, projectID: "owned-commerce", productVideo: true, filmVideo: true, want: "电商创作"},
		{name: "product_video_disabled", kind: WorkbenchKindVideo, projectID: "owned-commerce", ecommerce: true, filmVideo: true, want: "电商视频"},
		{name: "foreign_project", kind: WorkbenchKindVideo, projectID: "foreign-commerce", ecommerce: true, productVideo: true, want: "项目不存在"},
		{name: "missing_project", kind: WorkbenchKindVideo, projectID: "missing-commerce", ecommerce: true, productVideo: true, want: "项目不存在"},
		{name: "product_image_independent", kind: WorkbenchKindImage, projectID: "owned-commerce", ecommerce: true, image: true},
		{name: "ordinary_image_enabled", kind: WorkbenchKindImage, image: true},
		{name: "image_parent_disabled", kind: WorkbenchKindImage, projectID: "owned-commerce", image: true, want: "电商创作"},
		{name: "image_cannot_reuse_video_scope", kind: WorkbenchKindImage, projectID: "owned-commerce", ecommerce: true, productVideo: true, want: "生图暂未开放"},
		{name: "image_foreign_project", kind: WorkbenchKindImage, projectID: "foreign-commerce", ecommerce: true, image: true, want: "项目不存在"},
		{name: "invalid_kind", kind: "audio", projectID: "owned-commerce", ecommerce: true, image: true, productVideo: true, want: "工作台类型无效"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			features := defaultFeatureAvailability()
			features.EcommerceEnabled, features.ImageWorkbenchEnabled = tc.ecommerce, tc.image
			features.EcommerceVideoEnabled, features.VideoWorkbenchEnabled = tc.productVideo, tc.filmVideo
			saveAdmissionFeatures(t, s, features)
			tools, err := s.PublicWorkbenchTools("user", tc.kind, tc.projectID)
			if tc.want != "" {
				if err == nil || !strings.Contains(err.Error(), tc.want) {
					t.Fatalf("directory error=%v, want %q", err, tc.want)
				}
				return
			}
			if err != nil || len(tools) != 1 || tools[0].ID != tc.kind+"-tool" {
				t.Fatalf("shared directory=%+v, error=%v", tools, err)
			}
		})
	}
}

func TestResolveWorkbenchProviderConfigMapsWorkbenchParameters(t *testing.T) {
	service := &Service{}

	image, err := service.resolveWorkbenchProviderConfig(testGroupUserID(service), WorkbenchKindImage, "image", "image-model", "logical-image", "", map[string]any{
		"size": "1024x1024", "quality": "high", "imageResolution": "2k", "count": 2,
	}, map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]any{"model": "image-model", "size": "1024x1024", "quality": "high", "imageResolution": "2k", "count": "2"} {
		if image[key] != want {
			t.Errorf("image config[%q] = %#v, want %#v", key, image[key], want)
		}
	}

	video, err := service.resolveWorkbenchProviderConfig(testGroupUserID(service), WorkbenchKindVideo, "text_to_video", "video-model", "logical-video", "", map[string]any{
		"seconds": 8, "ratio": "9:16", "resolution": "1080P", "generateAudio": true, "watermark": false, "promptOptimization": false,
	}, map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]any{
		"model": "video-model", "videoSeconds": "8", "size": "9:16", "vquality": "1080P",
		"videoGenerateAudio": "true", "videoWatermark": "false", "videoPromptOptimization": "false",
	} {
		if video[key] != want {
			t.Errorf("video config[%q] = %#v, want %#v", key, video[key], want)
		}
	}
}
