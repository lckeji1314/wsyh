package app

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/workbench"
)

func workbenchRunFixture(t *testing.T) (*Service, *model.WorkbenchRun) {
	t.Helper()
	s, db, _, _ := creationTestService(t)
	s.dataDir = channelTestDataDir(t)
	features := defaultFeatureAvailability()
	features.VideoWorkbenchEnabled, features.AudioWorkbenchEnabled, features.CustomChannelsEnabled = true, true, true
	saveAdmissionFeatures(t, s, features)
	profile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test")
	profile.Text.References.MaxVideos = 1
	profileJSON, _ := json.Marshal(profile)
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Update("capability_config_json", string(profileJSON)).Error; err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{&model.WorkbenchTool{ID: "remix-tool", Kind: "video", Version: 1, Enabled: true, Name: "改编", CapabilityJSON: `{"executionMode":"pipeline","executionDefinitionId":"reference_remix","surfaces":["workbench"]}`}, &model.Resource{ID: "source-video", UserID: "user", Kind: "video", Status: model.ResourceStatusReady, DurationMs: 5000, Size: 1000, MimeType: "video/mp4"}} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	detail, err := s.CreateWorkbenchRun("user", CreateWorkbenchRunRequest{ClientKey: "run-create", ToolID: "remix-tool", WorkbenchRunInput: WorkbenchRunInput{Prompt: "改成自己的小故事", ReferenceResourceIDs: []string{"source-video"}, ReferenceAspects: []string{"rhythm"}}})
	if err != nil {
		t.Fatal(err)
	}
	count, bytes, usageErr := s.repo.WorkbenchRunStorageUsage("user")
	if usageErr != nil || count != 1 || bytes != int64(len(detail.Run.InputJSON)+len(detail.Run.PlanJSON)) {
		t.Fatalf("UTF-8 run storage count=%d bytes=%d error=%v", count, bytes, usageErr)
	}
	return s, &detail.Run.WorkbenchRun
}

func TestWorkbenchRunApprovalRecoveryAndNoDuplicateBilling(t *testing.T) {
	s, run := workbenchRunFixture(t)
	request := PrepareWorkbenchRunStepsRequest{Revision: run.Revision, ClientKey: "analysis-1", Kind: "analysis", Request: CreateTaskRequest{Model: "text-test", Input: map[string]any{"config": map[string]any{"channelId": "channel", "model": "text-test"}}}}
	detail, err := s.PrepareWorkbenchRunSteps("user", run.ID, request)
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.Steps) != 1 || detail.Steps[0].TaskID != "" {
		t.Fatalf("prepare=%+v", detail)
	}
	stepID := detail.Steps[0].ID
	request.ClientKey, request.Revision = "same-new-click", detail.Run.Revision
	duplicate, err := s.PrepareWorkbenchRunSteps("user", run.ID, request)
	if err != nil || len(duplicate.Steps) != 1 || duplicate.Steps[0].ID != stepID {
		t.Fatalf("repeat created a second quote: %+v %v", duplicate, err)
	}
	stored, err := s.repo.WorkbenchRunStep("user", run.ID, stepID)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(stored.RequestJSON, encryptedSettingPrefix) {
		t.Fatal("prepared request must be fully encrypted")
	}
	detail, err = s.ApproveWorkbenchRunStep("user", run.ID, stepID, WorkbenchRunRevisionRequest{Revision: detail.Run.Revision})
	if err != nil {
		t.Fatal(err)
	}
	taskID := detail.Steps[0].TaskID
	again, err := s.ApproveWorkbenchRunStep("user", run.ID, stepID, WorkbenchRunRevisionRequest{Revision: 1})
	if err != nil || again.Steps[0].TaskID != taskID {
		t.Fatalf("idempotent approval=%+v %v", again, err)
	}
	orders, err := s.repo.BillingOrdersByTaskIDs("user", []string{taskID})
	if err != nil || len(orders) != 1 {
		t.Fatalf("orders=%+v %v", orders, err)
	}
	plan := WorkbenchRunPlan{Title: "改编", Shots: []WorkbenchShot{{ID: "shot-1", Title: "起始", VisualPrompt: "人物向前走", SourceObservation: "原片是剪影", ImageGenerationPrompt: "行人停在街口", VideoMotionPrompt: "向前迈步", Camera: "低机位跟随", DurationSeconds: 5, SourceResourceID: "source-video", SourceStartMs: 0, SourceEndMs: 5000}}}
	planJSON, _ := json.Marshal(plan)
	result, _ := json.Marshal(map[string]any{"text": string(planJSON)})
	task, err := s.repo.Task(taskID)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(task.Prompt, "sourceObservation") || !strings.Contains(task.Prompt, "imageGenerationPrompt") || !strings.Contains(task.Prompt, "source-video") || !strings.Contains(task.Prompt, "5000 毫秒") {
		t.Fatal("analysis must describe the split prompts and the actual source")
	}
	task.ResultJSON = string(result)
	task.Status = model.TaskStatusSucceeded
	if err = s.repo.SaveTaskCompletion(task, model.TaskStatusQueued, nil); err != nil {
		t.Fatal(err)
	}
	stored, err = s.repo.WorkbenchRunStep("user", run.ID, stepID)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.reconcileWorkbenchRunStep(context.Background(), *stored); err != nil {
		t.Fatal(err)
	}
	detail, err = s.GetWorkbenchRun("user", run.ID)
	if err != nil || detail.Run.PlanVersion != 1 || len(detail.Run.Plan.Shots) != 1 {
		t.Fatalf("recovery=%+v %v", detail, err)
	}
	if got := detail.Run.Plan.Shots[0]; got.ImageGenerationPrompt != "行人停在街口" || got.VideoMotionPrompt != "向前迈步" || got.SourceObservation != "原片是剪影" || got.Camera != "低机位跟随" {
		t.Fatalf("analysis lost structured direction: %+v", got)
	}
	if _, err = s.GetWorkbenchRun("other", run.ID); err == nil {
		t.Fatal("foreign run readable")
	}
	if _, err = s.CreateTask("user", CreateTaskRequest{Type: "canvas_text", Prompt: "forged", Input: map[string]any{"mode": "text", "metadata": map[string]any{"source": "workbench-run", "workbenchRunId": run.ID}}}); err == nil {
		t.Fatal("forged workflow source admitted")
	}
}

func TestWorkbenchRunPlanInvalidatesQuotesAndRetainsUnchangedShots(t *testing.T) {
	s, run := workbenchRunFixture(t)
	connection, err := s.repo.BackupSQLDB()
	if err != nil {
		t.Fatal(err)
	}
	connection.SetMaxOpenConns(1)
	s.platform = nil
	plan := WorkbenchRunPlan{Title: "方案", Shots: []WorkbenchShot{{ID: "one", Title: "一", VisualPrompt: "第一镜", DurationSeconds: 3}, {ID: "two", Title: "二", VisualPrompt: "第二镜", DurationSeconds: 3}}}
	detail, err := s.SaveWorkbenchRunPlan("user", run.ID, WorkbenchRunPlanRequest{Revision: run.Revision, Plan: plan})
	if err != nil {
		t.Fatal(err)
	}
	completed := model.WorkbenchRunStep{ID: "done", UserID: "user", RunID: run.ID, ClientKey: "done", Kind: "video", ShotID: "two", ShotHash: plan.shotHash("video", 1), PlanVersion: 1, TaskID: "done-task", Status: "succeeded", ResultJSON: `{}`}
	prepared := model.WorkbenchRunStep{ID: "quote", UserID: "user", RunID: run.ID, ClientKey: "quote", Kind: "video", ShotID: "one", PlanVersion: 1, Status: "prepared"}
	for _, step := range []*model.WorkbenchRunStep{&completed, &prepared} {
		if err = s.repo.SaveWorkbenchRunStep(step); err != nil {
			t.Fatal(err)
		}
	}
	plan.Shots[0].VisualPrompt = "只修改第一镜"
	plan.Shots[1].Narration = "旁白改变不应丢失画面"
	detail, err = s.SaveWorkbenchRunPlan("user", run.ID, WorkbenchRunPlanRequest{Revision: detail.Run.Revision, Plan: plan})
	if err != nil {
		t.Fatal(err)
	}
	for _, step := range detail.Steps {
		if step.ID == "done" && !step.Reusable {
			t.Fatal("unchanged shot should remain reusable")
		}
		if step.ID == "quote" && step.Status != "stale" {
			t.Fatal("old quote should expire")
		}
	}
	plan.Shots[0].SourceResourceID = "source-video"
	plan.Shots[0].SourceEndMs = 6000
	if _, err = s.SaveWorkbenchRunPlan("user", run.ID, WorkbenchRunPlanRequest{Revision: detail.Run.Revision, Plan: plan}); err == nil {
		t.Fatal("fabricated source interval accepted")
	}
}

func TestWorkbenchRunManualShotImagesAndSourceScope(t *testing.T) {
	s, run := workbenchRunFixture(t)
	for _, res := range []model.Resource{
		{ID: "extra", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "other", UserID: "other", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "waiting", UserID: "user", Kind: "image", Status: "pending"},
		{ID: "other-video", UserID: "user", Kind: "video", Status: model.ResourceStatusReady, DurationMs: 5000},
	} {
		if err := s.repo.CreateResource(&res); err != nil {
			t.Fatal(err)
		}
	}
	shot := WorkbenchShot{ID: "one", VisualPrompt: "雨后的街道", Narration: "清晨", DurationSeconds: 3, SourceResourceID: "source-video", SourceEndMs: 5000, ReferenceResourceIDs: []string{"extra"}}
	save := func(item WorkbenchShot) (*WorkbenchRunDetail, error) {
		return s.SaveWorkbenchRunPlan("user", run.ID, WorkbenchRunPlanRequest{Revision: run.Revision, Plan: WorkbenchRunPlan{Shots: []WorkbenchShot{item}}})
	}
	for _, refs := range [][]string{{""}, {"extra", "extra"}, {"other"}, {"waiting"}, {"source-video"}, {"unknown"}, {"1", "2", "3", "4", "5", "6", "7", "8", "9"}} {
		invalid := shot
		invalid.ReferenceResourceIDs = refs
		if _, err := save(invalid); err == nil {
			t.Fatalf("invalid references accepted: %v", refs)
		}
	}
	invalid := shot
	invalid.SourceResourceID = "other-video"
	if _, err := save(invalid); err == nil {
		t.Fatal("source must be one of the original videos")
	}
	invalid = shot
	invalid.SourceEndMs++
	if _, err := save(invalid); err == nil {
		t.Fatal("clip may not exceed the source")
	}
	if err := validateWorkbenchRunPlan(s.repo, "user", run, WorkbenchRunPlan{Shots: []WorkbenchShot{shot}}, true); err == nil {
		t.Fatal("model analysis may not introduce a new image")
	}
	detail, err := save(shot)
	if err != nil || len(detail.Run.Input.ReferenceResourceIDs) != 1 || detail.Run.Input.ReferenceResourceIDs[0] != "source-video" || detail.Run.Plan.Shots[0].ReferenceResourceIDs[0] != "extra" {
		t.Fatalf("manual edit must not change analysis inputs: %v", err)
	}
	if _, err = s.ApproveWorkbenchRunPlan("user", run.ID, WorkbenchRunRevisionRequest{Revision: detail.Run.Revision}); err != nil {
		t.Fatal(err)
	}
	changed := shot
	changed.ReferenceResourceIDs = nil
	comparison := WorkbenchRunPlan{Shots: []WorkbenchShot{shot, changed}}
	if comparison.shotHash("video", 0) == comparison.shotHash("video", 1) || comparison.shotHash("audio", 0) != comparison.shotHash("audio", 1) {
		t.Fatal("a reference edit must only invalidate the visual output")
	}
}

func TestWorkbenchRunShotDirectionAndReuse(t *testing.T) {
	s, run := workbenchRunFixture(t)
	opening := WorkbenchShot{ID: "start", VisualPrompt: "旅人走向门口", DurationSeconds: 3, ContinuityOut: "右手停在门把上"}
	shot := WorkbenchShot{ID: "end", VisualPrompt: "旅人穿过门廊", DurationSeconds: 4, Narration: "出发吧。", SourceResourceID: "source-video", SourceEndMs: 4500, SourceObservation: "原片是清晨的车站", ImageGenerationPrompt: "门框内侧的背影", VideoMotionPrompt: "推门走入庭院", Motion: "树影晃动", Camera: "缓慢跟拍", ShotSize: "中景", LightingAndAtmosphere: "暖色侧光", PerformanceBlocking: "由左至右", TimeBeats: "末秒停顿", ContinuityOut: "门半开", ContinuityFromShotID: opening.ID, NegativePrompt: "额外路人"}
	plan := WorkbenchRunPlan{Shots: []WorkbenchShot{opening, shot}}
	if err := validateWorkbenchRunPlan(s.repo, "user", run, plan, true); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(plan)
	run.PlanVersion, run.ApprovedPlanVersion, run.PlanJSON = 1, 1, string(raw)
	prompt := func(kind string) string {
		t.Helper()
		req, err := s.workbenchStepRequest("user", run, kind, shot.ID, CreateTaskRequest{LogicalModelID: "fixture", Prompt: "不能覆盖镜头"})
		if err != nil {
			t.Fatal(err)
		}
		if req.Prompt != req.Input["prompt"] || strings.Contains(req.Prompt, shot.SourceObservation) || strings.Contains(req.Prompt, "不能覆盖镜头") {
			t.Fatalf("%s received incorrect context: %s", kind, req.Prompt)
		}
		return req.Prompt
	}
	image, video, audio := prompt("image"), prompt("video"), prompt("audio")
	if !strings.Contains(image, shot.ImageGenerationPrompt) || strings.Contains(video, shot.ImageGenerationPrompt) || audio != shot.Narration || strings.Contains(image+video, shot.Narration) {
		t.Fatal("mixed stage prompts", image, video, audio)
	}
	for _, v := range []string{shot.ShotSize, shot.LightingAndAtmosphere, shot.NegativePrompt} {
		if !strings.Contains(image, v) || !strings.Contains(video, v) {
			t.Fatal("missing shared visual direction", v)
		}
	}
	for _, v := range []string{shot.VisualPrompt, shot.VideoMotionPrompt, shot.Camera, shot.Motion, shot.TimeBeats, shot.PerformanceBlocking, shot.ContinuityOut, opening.ContinuityOut} {
		if strings.Contains(image, v) || !strings.Contains(video, v) {
			t.Fatal("misrouted motion", v)
		}
	}
	for _, tc := range []struct {
		edit    func([]WorkbenchShot)
		changed string
	}{
		{func(s []WorkbenchShot) { s[1].SourceObservation = "改动观察" }, ""},
		{func(s []WorkbenchShot) { s[1].ImageGenerationPrompt = "背影近景" }, "image"},
		{func(s []WorkbenchShot) { s[1].Camera = "固定" }, "video"},
		{func(s []WorkbenchShot) { s[1].Narration = "新的旁白" }, "audio"},
		{func(s []WorkbenchShot) { s[0].ContinuityOut = "手已松开" }, "video"},
		{func(s []WorkbenchShot) { s[0].Camera = "固定" }, ""},
		{func(s []WorkbenchShot) { s[1].ContinuityFromShotID = "" }, "video"},
	} {
		changed := WorkbenchRunPlan{Shots: []WorkbenchShot{opening, shot}}
		tc.edit(changed.Shots)
		for _, kind := range []string{"image", "video", "audio"} {
			if (changed.shotHash(kind, 1) != plan.shotHash(kind, 1)) != (tc.changed == kind) {
				t.Fatalf("unexpected invalidation: stage %s, expected change %q", kind, tc.changed)
			}
		}
	}
	for i, edit := range []func([]WorkbenchShot){
		func(s []WorkbenchShot) { s[0].ContinuityFromShotID = "end" },
		func(s []WorkbenchShot) { s[1].ContinuityFromShotID = "elsewhere" },
		func(s []WorkbenchShot) { s[1].Camera = strings.Repeat("长", 2001) },
		func(s []WorkbenchShot) { s[1].VideoMotionPrompt = "@图片1 动起来" },
		func(s []WorkbenchShot) { s[1].ImageGenerationPrompt = "@视频1 作为主体" },
		func(s []WorkbenchShot) {
			s[1].Camera = strings.Repeat("字", 2000)
			s[1].VideoMotionPrompt = strings.Repeat("动", 8000)
			s[1].VisualPrompt = strings.Repeat("字", 8000)
		},
		func(s []WorkbenchShot) { s[1].SourceResourceID = ""; s[1].SourceEndMs = 0 },
	} {
		bad := WorkbenchRunPlan{Shots: []WorkbenchShot{opening, shot}}
		edit(bad.Shots)
		if err := validateWorkbenchRunPlan(s.repo, "user", run, bad, false); err == nil || !strings.Contains(err.Error(), "镜") {
			t.Fatalf("missing shot-specific validation for case %d: %v", i, err)
		}
	}
	withRefs := WorkbenchRunPlan{Shots: []WorkbenchShot{opening, shot}}
	withRefs.Shots[0].ReferenceResourceIDs = []string{"photo"}
	withRefs.Shots[0].VisualPrompt = "@图片1 的旅人走向门口"
	if issue := withRefs.shotDirectionIssue(0); issue != "" {
		t.Fatal(issue)
	}
	withRefs.Shots[0].ContinuityOut = ""
	if issue := withRefs.shotDirectionIssue(1); !strings.Contains(issue, "跨镜头") {
		t.Fatalf("missing cross-shot slot check: %s", issue)
	}
	if err := validateWorkbenchRunPlan(s.repo, "user", run, WorkbenchRunPlan{Shots: []WorkbenchShot{opening}}, true); err == nil {
		t.Fatal("analysis without any video provenance accepted")
	}
}

func TestWorkbenchRunVideoFramesAndQuote(t *testing.T) {
	s, run := workbenchRunFixture(t)
	for _, id := range []string{"start", "end", "extra"} {
		if err := s.repo.CreateResource(&model.Resource{ID: id, UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png"}); err != nil {
			t.Fatal(err)
		}
	}
	shot := WorkbenchShot{ID: "one", VisualPrompt: "缓缓推近", Narration: "清晨", DurationSeconds: 6, VideoReferenceMode: "frames", ReferenceResourceIDs: []string{"start", "end"}}
	plan := WorkbenchRunPlan{Shots: []WorkbenchShot{shot}}
	for _, tc := range []struct {
		mode string
		ids  []string
	}{{"frames", nil}, {"frames", []string{"start", "end", "extra"}}, {"frames", []string{"start", "start"}}, {"other", []string{"start"}}} {
		invalid := shot
		invalid.VideoReferenceMode, invalid.ReferenceResourceIDs = tc.mode, tc.ids
		if err := validateWorkbenchRunPlan(s.repo, "user", run, WorkbenchRunPlan{Shots: []WorkbenchShot{invalid}}, false); err == nil {
			t.Errorf("accepted invalid video mode %q with images %v", tc.mode, tc.ids)
		}
	}
	ordinary := WorkbenchRunPlan{Shots: []WorkbenchShot{shot}}
	ordinary.Shots[0].VideoReferenceMode = ""
	for _, kind := range []string{"image", "audio", "video"} {
		if (plan.shotHash(kind, 0) != ordinary.shotHash(kind, 0)) != (kind == "video") {
			t.Errorf("changing frame mode affected the wrong output: %s", kind)
		}
	}
	for _, tc := range []struct{ mode, operation, start string }{{"", "reference_to_video", ""}, {"frames", "image_to_video", "start"}} {
		one := shot
		one.VideoReferenceMode, one.ReferenceResourceIDs = tc.mode, []string{"start"}
		copyRun := *run
		copyRun.PlanVersion, copyRun.ApprovedPlanVersion = 1, 1
		encoded, _ := json.Marshal(WorkbenchRunPlan{Shots: []WorkbenchShot{one}})
		copyRun.PlanJSON = string(encoded)
		request, err := s.workbenchStepRequest("user", &copyRun, "video", shot.ID, CreateTaskRequest{LogicalModelID: "fixture"})
		if err != nil {
			t.Fatal(err)
		}
		meta := request.Input["metadata"].(map[string]any)
		if request.Operation != tc.operation || meta["videoEditOperation"] != tc.operation || stringValue(meta["videoStartFrameNodeId"]) != tc.start || meta["videoEndFrameNodeId"] != nil {
			t.Fatalf("wrong single-image operation or frame: %v", meta)
		}
	}
	profile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceMiniMaxVideo), "MiniMax-H3")
	profile.Video.Operations, profile.Video.DefaultOperation = []string{"image_to_video"}, "image_to_video"
	selected := model.ChannelModel{ID: "frame-model", ChannelID: "channel", ModelKey: "MiniMax-H3", Capability: "video", Protocol: model.ChannelInterfaceMiniMaxVideo, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, profile), Enabled: true, PriceConfigured: true, BillingMode: "fixed_request"}
	const selector = `{"operation":"image_to_video"}`
	tier := model.ChannelModelPriceTier{ID: "frame-price", SelectorKey: selector, SelectorJSON: selector, BillingMode: "fixed_request", UnitPriceMicrocredits: 20, PriceConfigured: true, Enabled: true}
	if err := s.repo.SaveChannelModelWithPriceTiers(&selected, []model.ChannelModelPriceTier{tier}); err != nil {
		t.Fatal(err)
	}
	detail, err := s.SaveWorkbenchRunPlan("user", run.ID, WorkbenchRunPlanRequest{Revision: run.Revision, Plan: plan})
	if err != nil {
		t.Fatal(err)
	}
	detail, err = s.ApproveWorkbenchRunPlan("user", run.ID, WorkbenchRunRevisionRequest{Revision: detail.Run.Revision})
	if err != nil {
		t.Fatal(err)
	}
	// A generous channel image limit cannot make a first-frame-only adapter send the last frame.
	single := model.ChannelModel{ID: "single-model", ChannelID: "channel", ModelKey: "veo-test", Capability: "video", Protocol: model.ChannelInterfaceGeminiVeo, Enabled: true, PriceConfigured: true, BillingMode: "fixed_request"}
	singleProfile := DefaultModelCapabilityConfigForModel(string(single.Protocol), single.ModelKey)
	singleProfile.Video.References.MaxImages = 2
	single.CapabilityConfigJSON = mustEncodeModelCapabilityConfig(t, singleProfile)
	singleTier := tier
	singleTier.ID = "single-price"
	if err := s.repo.SaveChannelModelWithPriceTiers(&single, []model.ChannelModelPriceTier{singleTier}); err != nil {
		t.Fatal(err)
	}
	unsupported := CreateTaskRequest{Model: single.ModelKey, Input: map[string]any{"config": map[string]any{"channelId": "channel", "model": single.ModelKey, "size": "16:9", "vquality": "720p"}}}
	if _, err := s.PrepareWorkbenchRunSteps("user", run.ID, PrepareWorkbenchRunStepsRequest{Revision: detail.Run.Revision, ClientKey: "unsupported-frames", Kind: "video", ShotIDs: []string{shot.ID}, Request: unsupported}); err == nil || !strings.Contains(err.Error(), "尾帧") {
		t.Fatalf("single-frame protocol must reject the pair before quoting: %v", err)
	}
	selection := CreateTaskRequest{Model: selected.ModelKey, Operation: "text_to_video", Input: map[string]any{
		"config":   map[string]any{"channelId": "channel", "model": selected.ModelKey, "size": "16:9", "vquality": "768P"},
		"metadata": map[string]any{"videoStartFrameNodeId": "extra"},
	}}
	detail, err = s.PrepareWorkbenchRunSteps("user", run.ID, PrepareWorkbenchRunStepsRequest{Revision: detail.Run.Revision, ClientKey: "quote-frames", Kind: "video", ShotIDs: []string{shot.ID}, Request: selection})
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.Steps) != 1 || detail.Steps[0].TaskID != "" || detail.Steps[0].Quote.AmountMicrocredits != 20 {
		t.Fatalf("expected an unsubmitted image-to-video quote: %+v", detail.Steps)
	}
	detail, err = s.ApproveWorkbenchRunStep("user", run.ID, detail.Steps[0].ID, WorkbenchRunRevisionRequest{Revision: detail.Run.Revision})
	if err != nil {
		t.Fatal(err)
	}
	task, err := s.repo.TaskForUser("user", detail.Steps[0].TaskID)
	if err != nil {
		t.Fatal(err)
	}
	var input canvasGenerationInput
	if err = json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	for i := range input.ReferenceImages {
		input.ReferenceImages[i].URL = "https://media.example/" + input.ReferenceImages[i].ID + ".png"
	}
	wire := protocolRequestFromInput(input)
	if task.Operation != "image_to_video" || wire.Operation != task.Operation || len(wire.Images) != 2 || wire.Images[0].Role != "first_frame" || wire.Images[1].Role != "last_frame" || !strings.HasSuffix(wire.Images[0].URL, "/start.png") || !strings.HasSuffix(wire.Images[1].URL, "/end.png") {
		t.Fatalf("submitted frames differ from approved plan: %s %+v", wire.Operation, wire.Images)
	}
}

func TestWorkbenchRunImageQuoteAndCandidateRecovery(t *testing.T) {
	s, run := workbenchRunFixture(t)
	features := defaultFeatureAvailability()
	features.VideoWorkbenchEnabled, features.ImageWorkbenchEnabled = true, true
	saveAdmissionFeatures(t, s, features)
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceOpenAIImage), "image-test")
	capability.Image.Size = ImageSizeConfig{Parameter: "size", Values: []string{"1024x1024"}, Default: "1024x1024"}
	capability.Image.Parameters = nil
	selected := model.ChannelModel{ID: "image-test", ChannelID: "channel", ModelKey: "image-test", Capability: "image", Protocol: model.ChannelInterfaceOpenAIImage, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, capability), Enabled: true, PriceConfigured: true, BillingMode: "fixed_request"}
	tier := model.ChannelModelPriceTier{ID: "shot-price", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true}
	if err := s.repo.SaveChannelModelWithPriceTiers(&selected, []model.ChannelModelPriceTier{tier}); err != nil {
		t.Fatal(err)
	}
	shot := WorkbenchShot{ID: "one", VisualPrompt: "湖畔的一棵树", DurationSeconds: 3}
	detail, err := s.SaveWorkbenchRunPlan("user", run.ID, WorkbenchRunPlanRequest{Revision: run.Revision, Plan: WorkbenchRunPlan{Shots: []WorkbenchShot{shot}}})
	if err != nil {
		t.Fatal(err)
	}
	req := PrepareWorkbenchRunStepsRequest{Kind: "image", ShotIDs: []string{"one"}, ClientKey: "image-1", Revision: detail.Run.Revision, Request: CreateTaskRequest{Model: "image-test", Input: map[string]any{"config": map[string]any{"channelId": "channel", "model": "image-test", "size": "1024x1024", "count": "5"}, "referenceImages": []any{"ignored"}}}}
	if _, err = s.PrepareWorkbenchRunSteps("user", run.ID, req); err == nil {
		t.Fatal("image quotation requires an approved plan")
	}
	detail, err = s.ApproveWorkbenchRunPlan("user", run.ID, WorkbenchRunRevisionRequest{Revision: detail.Run.Revision})
	if err != nil {
		t.Fatal(err)
	}
	req.Revision = detail.Run.Revision
	detail, err = s.PrepareWorkbenchRunSteps("user", run.ID, req)
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.Steps) != 1 || detail.Steps[0].TaskID != "" || detail.Steps[0].Quote.AmountMicrocredits != 100 {
		t.Fatalf("image must be quoted before submission: %+v", detail.Steps)
	}
	id := detail.Steps[0].ID
	detail, err = s.ApproveWorkbenchRunStep("user", run.ID, id, WorkbenchRunRevisionRequest{Revision: detail.Run.Revision})
	if err != nil {
		t.Fatal(err)
	}
	task, err := s.repo.TaskForUser("user", detail.Steps[0].TaskID)
	if err != nil {
		t.Fatal(err)
	}
	var input map[string]any
	if err = json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	if task.Type != "canvas_image" || task.WorkbenchKind != "image" || !strings.Contains(task.Prompt, shot.VisualPrompt) || len(creationMaps(input["referenceImages"])) != 0 || stringValue(input["config"].(map[string]any)["count"]) != "1" {
		t.Fatal("candidate request must come from the saved shot and request exactly one image")
	}
	if err = s.repo.CreateResource(&model.Resource{ID: "candidate", UserID: "user", Kind: "image", Status: model.ResourceStatusReady}); err != nil {
		t.Fatal(err)
	}
	task.Status, task.ResultJSON = model.TaskStatusSucceeded, `{"images":[{"storageKey":"resource:candidate"}]}`
	if err = s.repo.SaveTaskCompletion(task, model.TaskStatusQueued, nil); err != nil {
		t.Fatal(err)
	}
	if err = s.reconcileWorkbenchRunStep(context.Background(), detail.Steps[0].WorkbenchRunStep); err != nil {
		t.Fatal(err)
	}
	detail, err = s.GetWorkbenchRun("user", run.ID)
	if err != nil {
		t.Fatal(err)
	}
	step := detail.Steps[0]
	if step.Status != "succeeded" || step.Result["resourceId"] != "candidate" || step.Reusable || step.Adopted || len(detail.Run.Plan.Shots[0].ReferenceResourceIDs) != 0 || detail.Run.PlanVersion != 1 {
		t.Fatalf("candidate must not silently replace a reference: %+v", step)
	}
	if _, err = s.AdoptWorkbenchRunStep("user", run.ID, id, WorkbenchRunRevisionRequest{Revision: detail.Run.Revision}); err == nil {
		t.Fatal("image is not a final video or audio version")
	}
	detail.Run.Plan.Shots[0].ReferenceResourceIDs = []string{"candidate"}
	detail, err = s.SaveWorkbenchRunPlan("user", run.ID, WorkbenchRunPlanRequest{Revision: detail.Run.Revision, Plan: detail.Run.Plan})
	if err != nil || detail.Run.ApprovedPlanVersion != 0 || detail.Run.PlanVersion != 2 {
		t.Fatalf("explicit image selection must require confirmation again: %v", err)
	}
	detail, err = s.ApproveWorkbenchRunPlan("user", run.ID, WorkbenchRunRevisionRequest{Revision: detail.Run.Revision})
	if err != nil {
		t.Fatal(err)
	}
	req.Request.Input["config"].(map[string]any)["imageParameters"] = `{"count":4,"quality":"high"}`
	req.Request.Input["capabilityOptions"] = map[string]any{"count": 3}
	request, err := s.workbenchStepRequest("user", &detail.Run.WorkbenchRun, "image", shot.ID, req.Request)
	if err != nil {
		t.Fatal(err)
	}
	refs := creationMaps(request.Input["referenceImages"])
	params := request.Input["config"].(map[string]any)["imageParameters"].(map[string]any)
	if len(refs) != 1 || refs[0]["resourceId"] != "candidate" || params["count"] != 1 || params["quality"] != "high" || request.Input["capabilityOptions"].(map[string]any)["count"] != 1 {
		t.Fatal("image quote lost the saved reference or allowed a multi-output override")
	}
}

func TestWorkbenchRunSelectionAndSaveRecovery(t *testing.T) {
	s, run := workbenchRunFixture(t)
	shot := WorkbenchShot{ID: "one", VisualPrompt: "山谷", DurationSeconds: 3, Narration: "清晨"}
	plan := WorkbenchRunPlan{Title: "山谷", Shots: []WorkbenchShot{shot}}
	detail, err := s.SaveWorkbenchRunPlan("user", run.ID, WorkbenchRunPlanRequest{Revision: run.Revision, Plan: plan})
	if err != nil {
		t.Fatal(err)
	}
	detail, err = s.ApproveWorkbenchRunPlan("user", run.ID, WorkbenchRunRevisionRequest{Revision: detail.Run.Revision})
	if err != nil {
		t.Fatal(err)
	}
	for i, id := range []string{"a", "b"} {
		resource := model.Resource{ID: id, UserID: "user", Status: model.ResourceStatusReady, Kind: "video", DurationMs: 3000, MimeType: "video/mp4"}
		if err = s.repo.CreateResource(&resource); err != nil {
			t.Fatal(err)
		}
		input, _ := json.Marshal(map[string]any{"metadata": map[string]any{"source": "workbench-run", "workbenchRunId": run.ID}})
		task := model.Task{ID: id, UserID: "user", Type: "canvas_video", InputJSON: string(input), Status: model.TaskStatusSucceeded, ResultJSON: `{"video":{"storageKey":"resource:` + id + `"}}`}
		if i == 1 {
			task.Status, task.MediaRecoveryJSON = model.TaskStatusFailed, "checkpoint"
		}
		if err = s.repo.CreateTaskWithActiveLimit(&task, 10); err != nil {
			t.Fatal(err)
		}
		step := model.WorkbenchRunStep{ID: id, RunID: run.ID, TaskID: id, UserID: "user", ClientKey: id, Kind: "video", ShotID: shot.ID, ShotHash: plan.shotHash("video", 0), PlanVersion: 1, Status: "submitted", CreatedAt: time.Now().Add(time.Duration(i) * time.Second)}
		if err = s.repo.SaveWorkbenchRunStep(&step); err != nil {
			t.Fatal(err)
		}
		if err = s.reconcileWorkbenchRunStep(context.Background(), step); err != nil {
			t.Fatal(err)
		}
		if i == 1 {
			failed, e := s.GetWorkbenchRun("user", run.ID)
			if e != nil || !failed.Steps[0].Adopted || failed.Steps[1].Status != "save_failed" {
				t.Fatalf("save failure: %+v %v", failed, e)
			}
			if _, e := s.PrepareWorkbenchRunSteps("user", run.ID, PrepareWorkbenchRunStepsRequest{Revision: failed.Run.Revision, ClientKey: "regenerate", Kind: "video", ShotIDs: []string{shot.ID}, Request: CreateTaskRequest{Input: map[string]any{"config": map[string]any{"model": "test"}}}}); e == nil || !strings.Contains(e.Error(), "恢复作品保存") {
				t.Fatalf("save recovery must precede another quote: %v", e)
			}
			if err = s.repo.RequeueTaskMediaRecovery(&task, "retry"); err != nil {
				t.Fatal(err)
			}
			retry, e := s.repo.TaskForUser("user", id)
			if e != nil || retry.Status != model.TaskStatusQueued {
				t.Fatalf("retry: %+v %v", retry, e)
			}
			retry.Status, retry.MediaRecoveryJSON = model.TaskStatusSucceeded, ""
			if err = s.repo.SaveTaskCompletion(retry, model.TaskStatusQueued, nil); err != nil {
				t.Fatal(err)
			}
			if err = s.recoverWorkbenchRunSteps(context.Background()); err != nil {
				t.Fatal(err)
			}
		}
	}
	detail, err = s.GetWorkbenchRun("user", run.ID)
	if err != nil || len(detail.Steps) != 2 || !detail.Steps[1].Adopted {
		t.Fatalf("recovered result: %+v %v", detail, err)
	}
	if _, err = s.AdoptWorkbenchRunStep("other", run.ID, "a", WorkbenchRunRevisionRequest{Revision: detail.Run.Revision}); err == nil {
		t.Fatal("foreign selection")
	}
	detail, err = s.AdoptWorkbenchRunStep("user", run.ID, "a", WorkbenchRunRevisionRequest{Revision: detail.Run.Revision})
	if err != nil || !detail.Steps[0].Adopted || detail.Steps[1].Adopted {
		t.Fatalf("selection: %+v %v", detail, err)
	}
	invalid := model.Task{ID: "invalid-media", UserID: "user", Type: "canvas_video", Status: model.TaskStatusSucceeded, ResultJSON: `{"text":"not a video"}`}
	if err = s.repo.CreateTaskWithActiveLimit(&invalid, 10); err != nil {
		t.Fatal(err)
	}
	malformed := model.WorkbenchRunStep{ID: invalid.ID, RunID: run.ID, TaskID: invalid.ID, UserID: "user", ClientKey: invalid.ID, Kind: "video", ShotID: shot.ID, PlanVersion: 1, Status: "submitted", CreatedAt: time.Now().Add(2 * time.Second)}
	if err = s.repo.SaveWorkbenchRunStep(&malformed); err != nil {
		t.Fatal(err)
	}
	if err = s.reconcileWorkbenchRunStep(context.Background(), malformed); err != nil {
		t.Fatal(err)
	}
	detail, err = s.GetWorkbenchRun("user", run.ID)
	if err != nil || detail.Steps[2].Status != "failed" || detail.Steps[2].Reusable || !detail.Steps[0].Adopted {
		t.Fatalf("non-media receipt replaced video: %+v %v", detail, err)
	}
	plan.Shots[0].VisualPrompt = "湖泊"
	detail, err = s.SaveWorkbenchRunPlan("user", run.ID, WorkbenchRunPlanRequest{Revision: detail.Run.Revision, Plan: plan})
	if err != nil || detail.Steps[0].Reusable {
		t.Fatalf("changed image input: %+v %v", detail, err)
	}
	if creationHash(shot.Narration) != plan.shotHash("audio", 0) {
		t.Fatal("visual edits changed audio")
	}
}

func TestWorkbenchRunProgressIgnoresCompletionOrder(t *testing.T) {
	run := WorkbenchRunView{WorkbenchRun: model.WorkbenchRun{PlanVersion: 1, ApprovedPlanVersion: 1}, Plan: WorkbenchRunPlan{Shots: []WorkbenchShot{{ID: "one"}, {ID: "two"}}}}
	steps := []model.WorkbenchRunStep{{ID: "a", ShotID: "one", Kind: "video", PlanVersion: 1, Status: "failed"}, {ID: "b", ShotID: "two", Kind: "video", TaskID: "b", PlanVersion: 1, Status: "succeeded"}, {ID: "c", Kind: "render", PlanVersion: 1, ShotHash: "obsolete", Status: "succeeded"}}
	workbenchProgressFor(run, steps).updateStatus(&run.WorkbenchRun)
	if run.Status != "needs_attention" {
		t.Fatalf("failed shot hidden: %s", run.Status)
	}
}

func TestWorkbenchRunStageFeaturesUseOwnedCommerceScopeAndNarrationContract(t *testing.T) {
	s, run := workbenchRunFixture(t)
	features := defaultFeatureAvailability()
	features.VideoWorkbenchEnabled = false
	features.EcommerceEnabled, features.EcommerceVideoEnabled = true, true
	features.AudioWorkbenchEnabled, features.ImageWorkbenchEnabled = false, false
	saveAdmissionFeatures(t, s, features)
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	if err = s.repo.MutateWorkbenchRun("user", run.ID, run.Revision, func(row *model.WorkbenchRun, _ *repository.Repository) error {
		row.EcommerceProjectID = project.ID
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	input := map[string]any{"mode": "video", "metadata": map[string]any{"source": "workbench-run", "workbenchRunId": run.ID}}
	if err = s.requireTaskGenerationFeatures("user", "", "canvas_video", "", "video", input); err != nil {
		t.Fatalf("commerce video inherited unrelated film gate: %v", err)
	}
	input["mode"] = "audio"
	if err = s.requireTaskGenerationFeatures("user", "", "canvas_audio", "", "audio", input); err == nil {
		t.Fatal("audio stage bypassed its own feature")
	}
	input["mode"] = "image"
	if err = s.requireTaskGenerationFeatures("user", "", "canvas_image", "image", "image", input); err == nil {
		t.Fatal("image stage bypassed its own feature")
	}
	if err = s.requireTaskGenerationFeatures("other", "", "canvas_video", "", "video", input); err == nil {
		t.Fatal("foreign workflow stage admitted")
	}
	for _, test := range []struct {
		protocol, mode string
		allowed        bool
	}{{"openai-audio", "tts", true}, {"openai-audio", "unified_edit", false}, {"evolink-seed-audio", "tts", false}} {
		raw, _ := json.Marshal(map[string]any{"mode": "audio", "config": map[string]any{"interfaceType": test.protocol, "audioMode": test.mode}})
		err := s.validateWorkbenchNarrationTask(&model.Task{InputJSON: string(raw)})
		if (err == nil) != test.allowed {
			t.Fatalf("narration %s/%s allowed=%v err=%v", test.protocol, test.mode, test.allowed, err)
		}
	}
}

func TestWorkbenchAudioModelGenericSettingsAndViews(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	if err := db.AutoMigrate(&model.WorkbenchTool{}, &model.WorkbenchPreset{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Resource{ID: "model-front", UserID: "user", Kind: "image", Status: model.ResourceStatusReady}).Error; err != nil {
		t.Fatal(err)
	}
	input := map[string]any{"mode": "model", "operation": "image_to_model", "config": map[string]any{"modelOperation": "text_to_model"}, "referenceImages": []any{map[string]any{"storageKey": "resource:model-front", "role": "front"}}, "metadata": map[string]any{"source": "workbench", "workbenchKind": "model", "workbench": map[string]any{"kind": "model", "parameters": map[string]any{"modelOperation": "image_to_model", "modelParameters": map[string]any{"texture": true}}}}}
	if _, err := s.prepareWorkbenchTemplateTask("user", "canvas_model", input, ""); err != nil {
		t.Fatal(err)
	}
	if input["config"].(map[string]any)["modelOperation"] != "image_to_model" {
		t.Fatal("config diverged from validated template")
	}
	encoded, _ := json.Marshal(input)
	var normalized map[string]any
	_ = json.Unmarshal(encoded, &normalized)
	view := publicWorkbenchInput(normalized)
	if view["kind"] != "model" || view["references"].([]map[string]any)[0]["role"] != "front" {
		t.Fatalf("model history=%+v", view)
	}
	audio := map[string]any{"mode": "audio", "config": map[string]any{"audioMode": "tts"}, "metadata": map[string]any{"source": "workbench", "workbenchKind": "audio", "workbench": map[string]any{"kind": "audio", "parameters": map[string]any{"audioMode": "tts", "audioParameters": map[string]any{"voice_id": "v1"}, "audioEmotionHappy": "0.5"}}}}
	if _, err := s.prepareWorkbenchTemplateTask("user", "canvas_audio", audio, "hello"); err != nil {
		t.Fatal(err)
	}
	config := audio["config"].(map[string]any)
	if config["audioEmotionHappy"] != "0.5" || config["audioParameters"].(map[string]any)["voice_id"] != "v1" {
		t.Fatalf("audio config=%+v", config)
	}
}

func TestWorkbenchModelRequirementsRejectUnsupportedProtocolAndSurface(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	if err := db.AutoMigrate(&model.WorkbenchTool{}, &model.WorkbenchPreset{}); err != nil {
		t.Fatal(err)
	}
	tool := model.WorkbenchTool{ID: "speech-tool", Kind: "audio", Enabled: true, Version: 1, CapabilityJSON: `{"surfaces":["workbench"],"capabilityRequirements":{"operation":"tts","output":"audio","protocolIds":["openai-audio"]}}`}
	if err := db.Create(&tool).Error; err != nil {
		t.Fatal(err)
	}
	input := map[string]any{"mode": "audio", "config": map[string]any{"interfaceType": "openai-audio", "audioMode": "tts"}, "metadata": map[string]any{"source": "workbench", "workbenchKind": "audio", "workbenchToolId": tool.ID}}
	if err := s.validateWorkbenchTaskModel(input); err != nil {
		t.Fatal(err)
	}
	input["config"].(map[string]any)["interfaceType"] = "evolink-seed-audio"
	if err := s.validateWorkbenchTaskModel(input); err == nil {
		t.Fatal("unsupported protocol admitted")
	}
	input["metadata"].(map[string]any)["ecommerceProjectId"] = "owned"
	if err := s.validateWorkbenchTaskModel(input); err == nil {
		t.Fatal("unsupported surface admitted")
	}
	if _, err := s.prepareWorkbenchTemplateTask("user", "canvas_audio", input, "hello"); err == nil {
		t.Fatal("missing tool snapshot admitted")
	}
}

func TestCreateWorkbenchAudioAndModelTasksUseExistingBillingAndHistory(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	features := defaultFeatureAvailability()
	features.AudioWorkbenchEnabled, features.ModelWorkbenchEnabled = true, true
	saveAdmissionFeatures(t, s, features)
	s.dataDir = channelTestDataDir(t)
	var err error
	s.pluginRuntime, err = newPluginRuntime(s.dataDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		kind, protocol, operation string
		parameters                map[string]any
	}{
		{"audio", "openai-audio", "audio", map[string]any{"audioMode": "tts", "audioVoice": "alloy", "audioFormat": "mp3", "audioSpeed": "1"}},
		{"model", "tripo-official", "text_to_model", map[string]any{"modelOperation": "text_to_model", "modelParameters": map[string]any{"texture": true}}},
	} {
		t.Run(test.kind, func(t *testing.T) {
			selected := model.ChannelModel{ID: "wb-" + test.kind, ChannelID: "channel", ModelKey: "wb-" + test.kind, Capability: test.kind, Protocol: model.ChannelInterfaceType(test.protocol), Enabled: true, PriceConfigured: true, BillingMode: "fixed_request"}
			release, err := selectModelRelease(s.protocolRegistry(), test.protocol, "")
			if err != nil {
				t.Fatal(err)
			}
			selected.ProtocolRelease = release.SHA256
			if err := db.Create(&selected).Error; err != nil {
				t.Fatal(err)
			}
			tier := newSelectionPriceTier("wb-price-"+test.kind, `{}`, "provider-"+test.kind, "fixed_request")
			tier.ChannelModelID = selected.ID
			if err := db.Create(&tier).Error; err != nil {
				t.Fatal(err)
			}
			task, err := s.CreateWorkbenchTask("user", WorkbenchTaskInput{Kind: test.kind, Prompt: "hello", ChannelID: "channel", Model: selected.ModelKey, Parameters: test.parameters}, "", "")
			if err != nil {
				t.Fatal(err)
			}
			stored, err := s.repo.Task(task.ID)
			if err != nil {
				t.Fatal(err)
			}
			if stored.WorkbenchKind != test.kind || stored.Type != "canvas_"+test.kind || stored.Operation != test.operation || stored.BillingOrderID == "" {
				t.Fatalf("task=%+v", stored)
			}
			var payload map[string]any
			_ = json.Unmarshal([]byte(stored.InputJSON), &payload)
			if publicWorkbenchInput(payload) == nil {
				t.Fatal("missing history snapshot")
			}
			list, err := s.WorkbenchTasks("user", test.kind, false, 20)
			if err != nil || len(list) != 1 || list[0].ID != task.ID {
				t.Fatalf("history=%+v err=%v", list, err)
			}
		})
	}
}

func TestWorkbenchAudioExampleAndSlotResourcesPreventDeletion(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	tool := model.WorkbenchTool{ID: "audio-samples", Kind: "audio", Name: "配音工具", Enabled: true, Version: 1, CapabilityJSON: `{"inputContract":{"slots":[{"key":"voice","name":"参考音频","mediaTypes":["audio"],"sampleResourceId":"audio-input"}]}}`, GuideJSON: `{"resultExample":{"audioResourceId":"audio-output"}}`}
	if err := db.Create(&tool).Error; err != nil {
		t.Fatal(err)
	}
	references, err := s.repo.ResourceReferenceSnapshot("user", "", []string{"audio-input", "audio-output"})
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, reference := range references.Direct {
		if reference.ID == tool.ID {
			seen[reference.ResourceID] = true
		}
	}
	if !seen["audio-input"] || !seen["audio-output"] {
		t.Fatalf("missing tool media protection: %+v", references.Direct)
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

func TestWorkbenchVideoCatalogUsesOwnedEcommerceScope(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	for _, record := range []any{
		&model.EcommerceProject{ID: "owned-commerce", UserID: "user", DraftJSON: "{}", PlanJSON: "{}", Revision: 1},
		&model.EcommerceProject{ID: "foreign-commerce", UserID: "other", DraftJSON: "{}", PlanJSON: "{}", Revision: 1},
		&model.WorkbenchTool{ID: "video-tool", Kind: WorkbenchKindVideo, Name: "Product motion", Enabled: true, Version: 1, CapabilityJSON: `{"surfaces":["workbench","ecommerce_video"]}`},
	} {
		if err := db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name, kind, projectID, want        string
		ecommerce, productVideo, filmVideo bool
	}{
		{name: "product_video_independent", kind: WorkbenchKindVideo, projectID: "owned-commerce", ecommerce: true, productVideo: true},
		{name: "ordinary_video_stays_closed", kind: WorkbenchKindVideo, ecommerce: true, productVideo: true, want: "视频暂未开放"},
		{name: "ordinary_video_enabled", kind: WorkbenchKindVideo, filmVideo: true},
		{name: "parent_disabled", kind: WorkbenchKindVideo, projectID: "owned-commerce", productVideo: true, filmVideo: true, want: "电商创作"},
		{name: "product_video_disabled", kind: WorkbenchKindVideo, projectID: "owned-commerce", ecommerce: true, filmVideo: true, want: "电商视频"},
		{name: "foreign_project", kind: WorkbenchKindVideo, projectID: "foreign-commerce", ecommerce: true, productVideo: true, want: "项目不存在"},
		{name: "missing_project", kind: WorkbenchKindVideo, projectID: "missing-commerce", ecommerce: true, productVideo: true, want: "项目不存在"},
		{name: "image_cannot_reuse_video_scope", kind: WorkbenchKindImage, projectID: "owned-commerce", ecommerce: true, productVideo: true, want: "仅用于商品视频"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			features := defaultFeatureAvailability()
			features.EcommerceEnabled, features.EcommerceVideoEnabled, features.VideoWorkbenchEnabled = tc.ecommerce, tc.productVideo, tc.filmVideo
			saveAdmissionFeatures(t, s, features)
			tools, err := s.PublicWorkbenchTools("user", tc.kind, tc.projectID)
			if tc.want != "" {
				if err == nil || !strings.Contains(err.Error(), tc.want) {
					t.Fatalf("directory error=%v, want %q", err, tc.want)
				}
				return
			}
			if err != nil || len(tools) != 1 || tools[0].ID != "video-tool" {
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
