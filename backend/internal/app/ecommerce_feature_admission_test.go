package app

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/ecommerceagent"
	"yingce/backend/internal/model"
	"yingce/backend/internal/protocol"

	"gorm.io/gorm"
)

func ecommerceCreationTestService(t *testing.T) (*Service, *gorm.DB, string, CreationGuard) {
	t.Helper()
	s, db, id, guard := creationTestService(t)
	features := defaultFeatureAvailability()
	features.EcommerceEnabled, features.EcommerceVideoEnabled = true, true
	features.ImageWorkbenchEnabled, features.VideoWorkbenchEnabled = true, true
	saveAdmissionFeatures(t, s, features)
	return s, db, id, guard
}

func saveAdmissionFeatures(t *testing.T, s *Service, value FeatureAvailability) {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.repo.SaveSystemSetting(&model.SystemSetting{Key: featureAvailabilitySettingKey, ValueJSON: string(encoded)}); err != nil {
		t.Fatal(err)
	}
}

func TestEcommercePlanningReceiptMustMatchStageAndOwner(t *testing.T) {
	s, db, _, _ := ecommerceCreationTestService(t)
	for _, c := range []struct {
		id, owner, project, source, stage, linked string
		want                                      bool
	}{
		{"valid", "user", "shop", "ecommerce-agent", "planning", "shop", true},
		{"other-owner", "other", "shop", "ecommerce-agent", "planning", "shop", false},
		{"other-project", "user", "other", "ecommerce-agent", "planning", "shop", false},
		{"mislinked", "user", "shop", "ecommerce-agent", "planning", "other", false},
		{"non-commerce", "user", "shop", "workbench", "planning", "shop", false},
		{"quality", "user", "shop", "ecommerce-agent", "consistency-review", "shop", false},
		{"script", "user", "shop", "ecommerce-agent", "video-script", "shop", false},
		{"analysis", "user", "shop", "ecommerce-agent", "creative-directions", "shop", false},
	} {
		t.Run(c.id, func(t *testing.T) {
			input, err := json.Marshal(map[string]any{"metadata": map[string]string{"source": c.source, "stage": c.stage, "ecommerceProjectId": c.linked}})
			if err != nil {
				t.Fatal(err)
			}
			task := model.Task{ID: c.id, Type: ecommercePlanningTaskType, UserID: c.owner, ProjectID: c.project, InputJSON: string(input)}
			if err := db.Create(&task).Error; err != nil {
				t.Fatal(err)
			}
			err = s.validateEcommerceDraftTasks("user", "shop", &EcommerceDraft{PlanningTaskID: c.id})
			if (err == nil) != c.want {
				t.Fatalf("receipt %s: %v", c.id, err)
			}
		})
	}
}

func TestEcommerceSlotLimitBeforeTaskCreation(t *testing.T) {
	input := map[string]any{"metadata": map[string]any{"ecommerceProjectId": "shop"}}
	for _, tc := range []struct {
		project, kind string
		status        int
	}{
		{"shop", WorkbenchKindImage, 429},
		{"shop", WorkbenchKindVideo, 400},
		{"other", WorkbenchKindImage, 400},
		{"", WorkbenchKindImage, 400},
	} {
		err := taskAdmissionLimitError(CreateTaskRequest{ProjectID: tc.project, workbenchKind: tc.kind}, input, 2)
		var limit *AppError
		if !errors.As(err, &limit) || limit.Status != tc.status {
			t.Fatalf("wrong limit for %+v: %#v", tc, err)
		}
		if tc.status == 429 && (limit.Reason != "rate_limited" || limit.Details["scope"] != "active_tasks" || limit.Details["taskCreated"] != false) {
			t.Fatalf("unsafe wait response: %#v", limit)
		}
		if tc.status == 400 && len(limit.Details) != 0 {
			t.Fatalf("non-image workbench requests cannot signal safe resubmission: %#v", limit)
		}
	}
}

func TestEcommerceFeatureAliasesAndJSONSchema(t *testing.T) {
	s, _ := newFeatureAvailabilityTestService(t)
	features := defaultFeatureAvailability()
	features.EcommerceEnabled, features.EcommerceVideoEnabled = true, true
	saveAdmissionFeatures(t, s, features)
	for _, feature := range []string{FeatureEcommerce, FeatureEcommerceVideo} {
		if enabled, err := s.FeatureEnabled(feature); err != nil || !enabled {
			t.Fatalf("feature %q = %v, %v", feature, enabled, err)
		}
	}
	if _, err := s.FeatureEnabled("Ecommerce"); err == nil {
		t.Fatal("feature names must use the canonical case")
	}
	public, err := s.FeatureAvailability()
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(public)
	if err != nil {
		t.Fatal(err)
	}
	var schema map[string]any
	if err := json.Unmarshal(encoded, &schema); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"ecommerceEnabled", "ecommerceVideoEnabled"} {
		if value, ok := schema[field].(bool); !ok || !value {
			t.Fatalf("field %s = %#v", field, schema[field])
		}
	}
}

func TestMCPEcommerceScriptSyncDoesNotCompeteWithDraftSaves(t *testing.T) {
	s, db, _, _ := ecommerceCreationTestService(t)
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	request := EcommerceMCPScriptRequest{Shots: []EcommerceMCPShot{{Description: "展示商品", Seconds: 5, Voiceover: "第一版"}}}
	if _, err = s.UpdateEcommerceMCPScript("other", project.ID, request); err == nil {
		t.Fatal("foreign merchant synced a script")
	}
	shared, err := s.UpdateEcommerceMCPScript("user", project.ID, request)
	if err != nil || shared.SharedAt == "" {
		t.Fatalf("sync: %v", err)
	}
	if retry, err := s.UpdateEcommerceMCPScript("user", project.ID, request); err != nil || retry.SharedAt != shared.SharedAt {
		t.Fatalf("replay did not reuse receipt: %+v %v", retry, err)
	}
	unchanged, err := s.repo.EcommerceProject("user", project.ID)
	if err != nil || unchanged.Revision != project.Revision || !unchanged.UpdatedAt.Equal(project.UpdatedAt) {
		t.Fatalf("sync changed project revision or order: %v", err)
	}
	project.Name = "修改商品名"
	if err = s.repo.SaveEcommerceProject(project, project.Revision); err != nil {
		t.Fatal(err)
	}
	request.ExpectedSharedAt = shared.SharedAt
	request.Shots[0].Voiceover = "第二版"
	updated, err := s.UpdateEcommerceMCPScript("user", project.ID, request)
	if err != nil || updated.SharedAt == shared.SharedAt {
		t.Fatalf("draft save destroyed sync: %v", err)
	}
	clear := EcommerceMCPScriptRequest{ExpectedSharedAt: shared.SharedAt, Shots: []EcommerceMCPShot{}}
	if _, err = s.UpdateEcommerceMCPScript("user", project.ID, clear); err == nil {
		t.Fatal("stale clear removed the new version")
	}
	request.ExpectedSharedAt = updated.SharedAt
	request.Shots[0].Voiceover = "https://example.invalid/private?token=secret"
	if _, err = s.UpdateEcommerceMCPScript("user", project.ID, request); err == nil {
		t.Fatal("synced a signed URL")
	}
	current, err := s.EcommerceMCPScript("user", project.ID)
	if err != nil || len(current.Shots) != 1 || current.Shots[0].Voiceover != "第二版" {
		t.Fatalf("wrong retained copy: %+v %v", current, err)
	}
	clear.ExpectedSharedAt = current.SharedAt
	cleared, err := s.UpdateEcommerceMCPScript("user", project.ID, clear)
	if err != nil || cleared.SharedAt == "" || cleared.SharedAt == current.SharedAt || cleared.Shots == nil || len(cleared.Shots) != 0 {
		t.Fatalf("clear must persist a versioned empty array: %+v %v", cleared, err)
	}
	if retry, err := s.UpdateEcommerceMCPScript("user", project.ID, clear); err != nil || retry.SharedAt != cleared.SharedAt {
		t.Fatalf("clear replay failed: %+v %v", retry, err)
	}
	request.ExpectedSharedAt = ""
	request.Shots[0].Voiceover = "第一版"
	if _, err = s.UpdateEcommerceMCPScript("user", project.ID, request); err == nil {
		t.Fatal("stale browser restored a cleared script")
	}
	var stored model.EcommerceProject
	if err = db.First(&stored, "id = ?", project.ID).Error; err != nil || !strings.Contains(stored.MCPScriptJSON, `"shots":[]`) || stored.Name != project.Name {
		t.Fatalf("clear lost draft or kept synced content: %v", err)
	}
	saveAdmissionFeatures(t, s, defaultFeatureAvailability())
	request.ExpectedSharedAt = cleared.SharedAt
	if _, err = s.UpdateEcommerceMCPScript("user", project.ID, request); err == nil {
		t.Fatal("synced with disabled feature")
	}
}

func TestEcommerceTaskAdmissionUsesOwnedProjectAndMediaKind(t *testing.T) {
	s, db, _, _ := ecommerceCreationTestService(t)
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	foreign := &model.EcommerceProject{ID: "foreign-commerce", UserID: "other", DraftJSON: "{}", PlanJSON: "{}", Revision: 1}
	if err := db.Create(foreign).Error; err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, taskType, mode, projectID, source, metadataProject, kind, want string
		ecommerce, image, video, ecommerceVideo                              bool
	}{
		{name: "project_without_source", taskType: "canvas_text", projectID: project.ID, want: "电商创作"},
		{name: "untrusted_source", taskType: "canvas_text", source: "ecommerce-agent", ecommerce: true, want: "必须关联"},
		{name: "foreign_project", taskType: "canvas_image", metadataProject: foreign.ID, ecommerce: true, image: true, want: "项目不存在"},
		{name: "image_disabled", taskType: "canvas_image", projectID: project.ID, ecommerce: true, want: "生图"},
		{name: "image_enabled", taskType: "canvas_image", projectID: project.ID, ecommerce: true, image: true},
		{name: "video_as_text_type", taskType: "canvas_text", mode: "video", projectID: project.ID, ecommerce: true, video: true, want: "电商视频"},
		{name: "new_video_disabled", taskType: "canvas_video", projectID: project.ID, ecommerce: true, video: true, want: "电商视频"},
		{name: "video_without_film_workbench", taskType: "canvas_video", projectID: project.ID, ecommerce: true, ecommerceVideo: true},
		{name: "video_metadata_without_film_workbench", taskType: "canvas_video", mode: "video", source: "workbench", kind: WorkbenchKindVideo, metadataProject: project.ID, ecommerce: true, ecommerceVideo: true},
		{name: "film_workbench_stays_disabled", taskType: "canvas_video", mode: "video", source: "workbench", kind: WorkbenchKindVideo, ecommerce: true, ecommerceVideo: true, want: "视频暂未开放"},
		{name: "ecommerce_video_missing_project", taskType: "canvas_video", mode: "video", metadataProject: "missing-commerce", ecommerce: true, ecommerceVideo: true, want: "项目不存在"},
		{name: "ecommerce_video_foreign_project", taskType: "canvas_video", mode: "video", metadataProject: foreign.ID, ecommerce: true, ecommerceVideo: true, want: "项目不存在"},
		{name: "ecommerce_video_parent_disabled", taskType: "canvas_video", projectID: project.ID, ecommerceVideo: true, video: true, want: "电商创作"},
		{name: "video_enabled", taskType: "canvas_video", projectID: project.ID, ecommerce: true, video: true, ecommerceVideo: true},
		{name: "planning_without_media", taskType: "canvas_text", projectID: project.ID, ecommerce: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			features := defaultFeatureAvailability()
			features.EcommerceEnabled, features.ImageWorkbenchEnabled = tc.ecommerce, tc.image
			features.VideoWorkbenchEnabled, features.EcommerceVideoEnabled = tc.video, tc.ecommerceVideo
			saveAdmissionFeatures(t, s, features)
			input := map[string]any{"mode": tc.mode, "metadata": map[string]any{"source": tc.source, "ecommerceProjectId": tc.metadataProject}}
			err := s.requireTaskGenerationFeatures("user", tc.projectID, tc.taskType, "", tc.kind, input)
			if tc.want == "" && err != nil || tc.want != "" && (err == nil || !strings.Contains(err.Error(), tc.want)) {
				t.Fatalf("admission = %v, want %q", err, tc.want)
			}
		})
	}
}

func TestEcommerceVoiceTaskAdmission(t *testing.T) {
	testEcommerceAudioAdmission(t, "video-voice", "tts")
}

func TestEcommerceMusicTaskAdmission(t *testing.T) {
	testEcommerceAudioAdmission(t, "video-music", "auto")
}

func testEcommerceAudioAdmission(t *testing.T, stage, mode string) {
	s, _, _, _ := ecommerceCreationTestService(t)
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	input := func() map[string]any {
		return map[string]any{
			"mode": "audio", "config": map[string]any{"audioMode": mode},
			"metadata": map[string]any{"source": "ecommerce-agent", "stage": stage, "ecommerceProjectId": project.ID},
		}
	}
	check := func(projectID, taskType, operation, kind string, value map[string]any, want bool) {
		t.Helper()
		err := s.requireTaskGenerationFeatures("user", projectID, taskType, operation, kind, value)
		if (err == nil) != want {
			t.Fatalf("admission project=%q type=%q operation=%q kind=%q input=%v err=%v, want=%v", projectID, taskType, operation, kind, value, err, want)
		}
	}
	check(project.ID, "canvas_audio", "audio", "", input(), true)
	check(project.ID, "canvas_audio", "", "", input(), false)
	check(project.ID, "canvas_text", "audio", "", input(), false)
	check(project.ID, "canvas_audio", "audio", "audio", input(), false)
	check("", "canvas_audio", "audio", "", input(), false)
	check("other-project", "canvas_audio", "audio", "", input(), false)
	for name, change := range map[string]func(map[string]any){
		"other mode":         func(v map[string]any) { v["mode"] = "video" },
		"unified edit":       func(v map[string]any) { v["config"].(map[string]any)["audioMode"] = "unified_edit" },
		"image":              func(v map[string]any) { v["referenceImages"] = []any{map[string]any{}} },
		"video":              func(v map[string]any) { v["referenceVideos"] = []any{map[string]any{}} },
		"audio":              func(v map[string]any) { v["referenceAudios"] = []any{map[string]any{}} },
		"invalid references": func(v map[string]any) { v["referenceAudios"] = "bad" },
		"mask":               func(v map[string]any) { v["mask"] = map[string]any{} },
		"workbench":          func(v map[string]any) { v["metadata"].(map[string]any)["workbench"] = map[string]any{} },
		"workflow":           func(v map[string]any) { v["config"].(map[string]any)["interfaceType"] = "runninghub-workflow-audio" },
	} {
		t.Run(name, func(t *testing.T) {
			value := input()
			change(value)
			check(project.ID, "canvas_audio", "audio", "", value, false)
		})
	}
	for _, flags := range []struct{ ecommerce, video bool }{{true, false}, {false, true}} {
		features := defaultFeatureAvailability()
		features.EcommerceEnabled, features.EcommerceVideoEnabled = flags.ecommerce, flags.video
		saveAdmissionFeatures(t, s, features)
		check(project.ID, "canvas_audio", "audio", "", input(), false)
	}
}

func TestEcommerceVoiceProtocolRequiresTrustedSpeechModel(t *testing.T) {
	s, db, _, _ := ecommerceCreationTestService(t)
	for _, tc := range []struct {
		protocol model.ChannelInterfaceType
		want     bool
	}{
		{model.ChannelInterfaceOpenAIAudio, true},
		{model.ChannelInterfaceMiniMaxSpeech, true},
		{model.ChannelInterfaceDoubaoStreamingTTS, true},
		{model.ChannelInterfaceEvoLinkQwenAudioTTS, true},
		{model.ChannelInterfaceEvoLinkSeedAudio, false},
		{model.ChannelInterfaceAsyncAudio, false},
	} {
		t.Run(string(tc.protocol), func(t *testing.T) {
			item := model.ChannelModel{ID: "voice-" + string(tc.protocol), ChannelID: "channel", ModelKey: string(tc.protocol), Capability: "audio", Protocol: tc.protocol, Enabled: true}
			if err := db.Create(&item).Error; err != nil {
				t.Fatal(err)
			}
			input := canvasGenerationInput{
				Mode: "audio", Prompt: "商品介绍",
				Config:   providerConfig{ChannelID: "channel", Model: item.ModelKey, AudioMode: "tts", InterfaceType: string(model.ChannelInterfaceOpenAIAudio)},
				Metadata: map[string]any{"source": "ecommerce-agent", "stage": "video-voice"},
			}
			err := s.validateAudioTask(input)
			if (err == nil) != tc.want {
				t.Fatalf("protocol %s error=%v want=%v", tc.protocol, err, tc.want)
			}
		})
	}
	input := canvasGenerationInput{Mode: "audio", Prompt: "商品介绍", Config: providerConfig{InterfaceType: string(model.ChannelInterfaceOpenAIAudio), AudioMode: "tts"}, Metadata: map[string]any{"source": "ecommerce-agent", "stage": "video-voice"}}
	if err := s.validateAudioTask(input); err == nil {
		t.Fatal("custom channel passed as a trusted speech model")
	}
}

func TestEcommerceMusicSubmissionRecovery(t *testing.T) {
	s, db, _, _ := ecommerceCreationTestService(t)
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	manifest := []byte(`{"apiVersion":"yingce.plugin/v2","id":"shop-music","version":"1.0.0","name":"Music","contributes":{"providers":[{
		"id":"shop-music","label":"Music","capabilities":["audio"],"scopes":["canvas"],
		"audio":{"output":"audio","references":{},"parameters":[
			{"name":"task_type","label":"Task","type":"string","values":["text_to_music","sound_effects"],"models":["multi"]},
			{"name":"instrumental","label":"Instrumental","type":"boolean","models":["multi","instrumental"]},
			{"name":"lyrics","label":"Lyrics","type":"string"}
		]},"create":{"method":"POST","path":"/audio"},"response":{"audios":{"$ref":"response.audio"}}
	}]}}`)
	adapters, err := protocol.LoadInstalledProviders(manifest, nil)
	if err != nil {
		t.Fatal(err)
	}
	registry, err := protocol.NewRegistry(adapters...)
	if err != nil {
		t.Fatal(err)
	}
	s.pluginRuntime = &pluginRuntime{registry: registry}
	for _, key := range []string{"multi", "instrumental", "other"} {
		item := model.ChannelModel{ID: "music-" + key, ChannelID: "channel", ModelKey: key, Capability: "audio", Protocol: "shop-music", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true}
		if err := db.Create(&item).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&model.ChannelModelPriceTier{ID: "tier-" + key, ChannelModelID: item.ID, SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true}).Error; err != nil {
			t.Fatal(err)
		}
	}
	key := newID()
	params := map[string]any{"task_type": "text_to_music", "instrumental": true}
	config := map[string]any{"channelId": "channel", "model": "multi", "audioMode": "auto", "audioParameters": params}
	req := CreateTaskRequest{
		ProjectID: project.ID, Type: "canvas_audio", Operation: "audio", Prompt: "轻快的钢琴配乐", Model: "multi", IdempotencyKey: key,
		Input: map[string]any{
			"mode": "audio", "prompt": "轻快的钢琴配乐", "config": config,
			"metadata": map[string]any{"source": "ecommerce-agent", "stage": "video-music", "ecommerceProjectId": project.ID, "clientOperationId": key},
		},
	}
	for _, invalid := range []map[string]any{
		{"task_type": "sound_effects", "instrumental": true},
		{"task_type": "text_to_music", "instrumental": false},
		{"task_type": "text_to_music", "instrumental": true, "lyrics": "演唱"},
		{"instrumental": true},
	} {
		config["audioParameters"] = invalid
		if _, err := s.CreateTask("user", req); err == nil {
			t.Fatalf("accepted invalid music parameters %#v", invalid)
		}
	}
	config["audioParameters"] = params
	task, err := s.CreateTask("user", req)
	if err != nil {
		t.Fatal(err)
	}
	voiceID, err := voiceTaskID("ecommerce-voice", "user", project.ID, key)
	if err != nil || task.ID == voiceID {
		t.Fatalf("music and voice must use independent submissions: %v", err)
	}
	if repeated, err := s.CreateTask("user", req); err != nil || repeated.ID != task.ID {
		t.Fatalf("repeated task=%+v err=%v", repeated, err)
	}
	if _, err := s.CreateTask("other", req); err == nil {
		t.Fatal("foreign user recovered music")
	}
	req.Prompt = "另一段"
	if _, err := s.CreateTask("user", req); err == nil {
		t.Fatal("changed prompt reused the music operation")
	}
	config["model"], config["audioParameters"] = "instrumental", map[string]any{"instrumental": true}
	if err := s.ValidateTaskCapability(req.Input); err != nil {
		t.Fatalf("instrumental-only model: %v", err)
	}
	config["model"], config["audioParameters"] = "other", map[string]any{}
	if err := s.ValidateTaskCapability(req.Input); err == nil {
		t.Fatal("non-music audio model passed admission")
	}
}

func TestEcommerceVoiceSubmissionRecovery(t *testing.T) {
	s, db, _, _ := ecommerceCreationTestService(t)
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	item := model.ChannelModel{ID: "voice-model", ChannelID: "channel", ModelKey: "voice-test", Capability: "audio", Protocol: model.ChannelInterfaceOpenAIAudio, BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true}
	if err := db.Create(&item).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.ChannelModelPriceTier{ID: "voice-tier", ChannelModelID: item.ID, SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true}).Error; err != nil {
		t.Fatal(err)
	}
	key := newID()
	req := CreateTaskRequest{
		ProjectID: project.ID, Type: "canvas_audio", Operation: "audio", Prompt: "商品介绍", Model: item.ModelKey, IdempotencyKey: key,
		Input: map[string]any{
			"mode": "audio", "prompt": "商品介绍",
			"config":   map[string]any{"channelId": "channel", "model": item.ModelKey, "audioMode": "tts"},
			"metadata": map[string]any{"source": "ecommerce-agent", "stage": "video-voice", "ecommerceProjectId": project.ID, "clientOperationId": key},
		},
	}
	task, err := s.CreateTask("user", req)
	if err != nil {
		t.Fatal(err)
	}
	repeated, err := s.CreateTask("user", req)
	if err != nil || repeated.ID != task.ID {
		t.Fatalf("repeat task=%+v err=%v", repeated, err)
	}
	req.Prompt = "另一句"
	if _, err := s.CreateTask("user", req); err == nil {
		t.Fatal("changed request reused an operation ID")
	}
	req.Prompt = "商品介绍"
	if _, err := s.CreateTask("other", req); err == nil {
		t.Fatal("foreign user recovered a task")
	}
	req.IdempotencyKey = "different-key"
	if _, err := s.CreateTask("user", req); err == nil {
		t.Fatal("mismatched operation identifiers accepted")
	}
	req.IdempotencyKey = key
	features := defaultFeatureAvailability()
	features.EcommerceEnabled = true
	saveAdmissionFeatures(t, s, features)
	if recovered, err := s.CreateTask("user", req); err != nil || recovered.ID != task.ID {
		t.Fatalf("disabled feature prevented recovery: task=%+v err=%v", recovered, err)
	}
	req.IdempotencyKey = newID()
	req.Input["metadata"].(map[string]any)["clientOperationId"] = req.IdempotencyKey
	if _, err := s.CreateTask("user", req); err == nil {
		t.Fatal("disabled feature admitted a new voice task")
	}
	var count int64
	if err := db.Model(&model.Task{}).Where("project_id = ? AND type = ?", project.ID, "canvas_audio").Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("task count=%d err=%v", count, err)
	}
}

func TestEcommerceDisabledWritesKeepHistoryAndManualRetryGate(t *testing.T) {
	s, db, _, _ := ecommerceCreationTestService(t)
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	task := &model.Task{ID: newID(), UserID: "user", ProjectID: project.ID, Type: "canvas_text", Status: model.TaskStatusFailed, InputJSON: `{"mode":"text","config":{"channelId":"channel","model":"text-test"}}`}
	if err := db.Create(task).Error; err != nil {
		t.Fatal(err)
	}
	saveAdmissionFeatures(t, s, defaultFeatureAvailability())
	checks := []func() error{
		func() error { _, err := s.CreateEcommerceProject("user"); return err },
		func() error {
			_, err := s.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{})
			return err
		},
		func() error {
			_, err := s.CreateEcommercePlanningTask("user", project.ID, CreateTaskRequest{})
			return err
		},
		func() error {
			_, err := s.RecommendEcommerceCreativeDirections("user", EcommerceCreativeDirectionsRequest{})
			return err
		},
		func() error {
			_, err := s.AnalyzeEcommerceAgent(context.Background(), "user", ecommerceagent.Request{})
			return err
		},
		func() error {
			_, err := s.GenerateEcommerceAgent(context.Background(), "user", ecommerceagent.Request{}, func(ecommerceagent.Event) error { return nil })
			return err
		},
		func() error { _, err := s.RetryTask("user", task.ID); return err },
	}
	for index, check := range checks {
		var denied *AuthError
		if err := check(); !errors.As(err, &denied) || denied.Status != 403 {
			t.Fatalf("write %d = %v", index, err)
		}
	}
	if _, err := s.EcommerceProject("user", project.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.EcommerceProjects("user"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Task("user", task.ID); err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{WorkbenchKindImage, WorkbenchKindVideo} {
		if _, err := s.WorkbenchTasks("user", kind, false, 10); err != nil {
			t.Fatalf("history %s: %v", kind, err)
		}
	}
	if _, err := s.EcommerceManagedSkills(&model.User{ID: "admin", Role: model.UserRoleAdmin}); err != nil {
		t.Fatalf("admin configuration was gated: %v", err)
	}
}

func TestEcommerceAcceptedResultPersistenceAndCancellationStayOpen(t *testing.T) {
	s, db, _, _ := ecommerceCreationTestService(t)
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	task := &model.Task{ID: newID(), UserID: "user", ProjectID: project.ID, Type: "canvas_text", Status: model.TaskStatusQueued, Stage: "等待队列调度", InputJSON: `{}`}
	if err := db.Create(task).Error; err != nil {
		t.Fatal(err)
	}
	saveAdmissionFeatures(t, s, defaultFeatureAvailability())
	platform, _ := ecommerceagent.PlatformFor("淘宝")
	brief := ecommerceagent.Brief{Category: "耳机"}
	analysis := ecommerceagent.Analysis{Brief: brief, Recommendations: ecommerceagent.MockStyleRecommendations(brief, platform, "main", 3, "1:1")}
	if _, err := s.storeEcommerceWorkbenchDirections("user", project.ID, EcommerceDraft{ProductName: "耳机", Category: "数码", Platform: "taobao", ImageType: "main", Count: 3, Ratio: "1:1"}, analysis); err != nil {
		t.Fatalf("accepted result was gated: %v", err)
	}
	if _, err := s.CancelTask(context.Background(), "user", task.ID); err != nil {
		t.Fatalf("queued cancellation was gated: %v", err)
	}
}

type ecommerceQueuedExecutionProbe struct {
	*Service
	calls int
}

func (p *ecommerceQueuedExecutionProbe) processTask(context.Context, model.Task) (map[string]interface{}, []map[string]interface{}, error) {
	p.calls++
	return nil, nil, errors.New("upstream timeout")
}

func TestEcommerceQueuedFeatureCheckPreservesAcceptedWork(t *testing.T) {
	for _, tc := range []struct {
		name, dispatch, requestID string
		uncertain                 bool
		productVideo              bool
		wantCalls                 int
	}{
		{name: "unsent"},
		{name: "uncertain_billing", uncertain: true},
		{name: "accepted", dispatch: "accepted", uncertain: true, wantCalls: 1},
		{name: "unknown", dispatch: "submission_unknown", uncertain: true, wantCalls: 1},
		{name: "provider_id", requestID: "accepted-request", uncertain: true, wantCalls: 1},
		{name: "product_video_without_film_workbench", productVideo: true, uncertain: true, wantCalls: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, db := newMediaRecoveryTestService(t)
			project := &model.EcommerceProject{ID: newID(), UserID: "user", DraftJSON: "{}", PlanJSON: "{}", Revision: 1}
			task := &model.Task{ID: newID(), UserID: "user", ProjectID: project.ID, Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: `{"mode":"text","config":{"channelId":"system","model":"test"}}`, RouteRun: 1, ProviderRequestID: tc.requestID}
			if tc.productVideo {
				features := defaultFeatureAvailability()
				features.EcommerceEnabled, features.EcommerceVideoEnabled = true, true
				saveAdmissionFeatures(t, s, features)
				task.Type, task.WorkbenchKind = "canvas_video", WorkbenchKindVideo
				task.InputJSON = `{"mode":"video","config":{"channelId":"system","model":"test"}}`
			}
			order := &model.BillingOrder{ID: newID(), UserID: "user", TaskID: task.ID, IdempotencyKey: newID(), Status: model.BillingStatusReserved, AmountMicrocredits: 100, ReservedAmountMicrocredits: 100}
			if tc.name == "uncertain_billing" {
				order.Status = model.BillingStatusUncertain
			}
			if tc.wantCalls > 0 && !tc.productVideo {
				order.ProviderRequestID = "accepted-request"
			}
			task.BillingOrderID = order.ID
			for _, value := range []any{project, task, order, &model.CreditAccount{UserID: "user", AvailableMicrocredits: 900, ReservedMicrocredits: 100}} {
				if err := db.Create(value).Error; err != nil {
					t.Fatal(err)
				}
			}
			if tc.dispatch != "" {
				attempt := &model.RouteAttempt{ID: newID(), TaskID: task.ID, RouteRun: 1, DispatchState: tc.dispatch, ProviderRequestID: "accepted-attempt", Status: "selected", AttemptNumber: 1}
				if err := db.Create(attempt).Error; err != nil {
					t.Fatal(err)
				}
			}
			claimed, err := s.repo.ClaimNextTask("worker", time.Minute)
			if err != nil || claimed == nil {
				t.Fatalf("claim = %v, %v", claimed, err)
			}
			probe := &ecommerceQueuedExecutionProbe{Service: s}
			s.taskRouteExecutor = &taskRouteExecutor{port: probe}
			_ = s.taskWorker().processClaimedTask(claimed, nil)
			stored, err := s.repo.Task(task.ID)
			if err != nil {
				t.Fatal(err)
			}
			if probe.calls != tc.wantCalls || tc.wantCalls == 0 && !strings.Contains(stored.Error, "电商创作") {
				t.Fatalf("worker calls=%d error=%q", probe.calls, stored.Error)
			}
			bill, err := s.repo.BillingOrder(order.ID)
			if err != nil {
				t.Fatal(err)
			}
			wantStatus := model.BillingStatusRefunded
			if tc.uncertain {
				wantStatus = model.BillingStatusUncertain
			}
			if bill.Status != wantStatus {
				t.Fatalf("billing = %s, want %s", bill.Status, wantStatus)
			}
		})
	}
}
