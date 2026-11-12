package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/workbench"
)

func TestEcommerceVideoDurationAndDistinctSegmentPlans(t *testing.T) {
	for _, tc := range []struct {
		seconds        int
		duration       VideoDurationConfig
		generate, keep []int
	}{
		{23, VideoDurationConfig{Selection: "enum", Values: []int{6, 12}}, []int{12, 12}, []int{12, 11}},
		{60, VideoDurationConfig{Selection: "range", Min: 5, Max: 15, Step: 5}, []int{15, 15, 15, 15}, []int{15, 15, 15, 15}},
		{17, VideoDurationConfig{Selection: "range", Min: 4, Max: 12, Step: 4}, []int{12, 8}, []int{12, 5}},
	} {
		segments, err := splitEcommerceVideoDuration(tc.seconds, tc.duration)
		if err != nil || len(segments) != len(tc.generate) {
			t.Fatalf("split %d: %+v %v", tc.seconds, segments, err)
		}
		for i, segment := range segments {
			if segment.GenerateSeconds != tc.generate[i] || segment.KeepSeconds != tc.keep[i] {
				t.Fatalf("segment %d: %+v", i, segment)
			}
		}
	}
	for _, seconds := range []int{0, 61} {
		if _, err := splitEcommerceVideoDuration(seconds, VideoDurationConfig{Selection: "enum", Values: []int{5}}); err == nil {
			t.Fatalf("accepted %d seconds", seconds)
		}
	}
	base := []EcommerceVideoSegment{{Index: 1, GenerateSeconds: 12, KeepSeconds: 12}, {Index: 2, GenerateSeconds: 12, KeepSeconds: 11}}
	for _, tc := range []struct {
		raw string
		max int
		ok  bool
	}{
		{`{"segments":[{"index":1,"intent":"建立主体","prompt":"从整体慢推到商品标志"},{"index":2,"intent":"承接细节","prompt":"从所给首帧继续，靠近材质细节并收束"}]}`, 100, true},
		{`{"segments":[{"index":1,"intent":"建立主体","prompt":"展示商品"},{"index":2,"intent":"承接细节","prompt":"展示 商品"}]}`, 100, false},
		{`{"segments":[{"index":1,"intent":"建立主体","prompt":"完整提示词"}]}`, 100, false},
		{`{"segments":[{"index":1,"intent":"建立主体","prompt":"提示词过长"},{"index":2,"intent":"结尾","prompt":"结束"}]}`, 3, false},
	} {
		if _, err := parseEcommerceVideoPlan(tc.raw, append([]EcommerceVideoSegment(nil), base...), tc.max); (err == nil) != tc.ok {
			t.Fatalf("plan validation: %v", err)
		}
	}
}

func ecommerceVideoTestService(t *testing.T) (*Service, *gorm.DB, EcommerceVideoRequest) {
	t.Helper()
	s, db, _, _ := ecommerceCreationTestService(t)
	textProfile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test")
	textProfile.Text.References.MaxImages = 2
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, textProfile)).Error; err != nil {
		t.Fatal(err)
	}
	videoProfile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	videoProfile.Video.Duration = VideoDurationConfig{Selection: "enum", Values: []int{6, 12}, Default: 6}
	videoProfile.Video.References.MaxImages = 4
	for _, row := range []any{
		&model.ChannelModel{ID: "ecommerce-video-model", ChannelID: "channel", ModelKey: "seedance-test", Capability: "video", Protocol: model.ChannelInterfaceVolcengineArkVideo, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, videoProfile), BillingMode: "per_second", PriceConfigured: true, Enabled: true},
		&model.ChannelModelPriceTier{ID: "ecommerce-video-price", ChannelModelID: "ecommerce-video-model", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "per_second", UnitPriceMicrocredits: 1, PriceConfigured: true, Enabled: true},
		&model.Resource{ID: "ecommerce-product", UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png", Width: 640, Height: 480, Size: 50},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	setting := EcommerceOrchestrationSetting{Version: 1, Video: EcommerceOrchestrationRole{Model: EcommerceOrchestrationModel{ChannelModelID: "cm"}}}
	raw, _ := json.Marshal(setting)
	if err := s.repo.SaveSystemSetting(&model.SystemSetting{Key: ecommerceOrchestrationSettingKey, ValueJSON: string(raw)}); err != nil {
		t.Fatal(err)
	}
	return s, db, EcommerceVideoRequest{Prompt: "展示商品整体，再承接材质细节", ModelSelection: EcommerceVideoModelSelection{ChannelID: "channel", Model: "seedance-test"}, TargetSeconds: 23, Parameters: map[string]any{"ratio": "16:9", "resolution": "720p"}, References: []workbench.TaskReference{{ResourceID: "ecommerce-product", Kind: "image", Role: "first_frame"}}}
}

func TestEcommerceVideoQuoteIdempotencyStopAndSerialContinuation(t *testing.T) {
	s, db, req := ecommerceVideoTestService(t)
	features := defaultFeatureAvailability()
	features.EcommerceEnabled, features.EcommerceVideoEnabled = true, true
	saveAdmissionFeatures(t, s, features)
	quote, err := s.QuoteEcommerceVideo("user", req)
	if err != nil {
		t.Fatal(err)
	}
	if quote.SegmentCount != 2 || quote.TotalMicrocredits != quote.VideoMicrocredits+quote.TextMicrocredits || quote.Segments[1].KeepSeconds != 11 {
		t.Fatalf("quote: %+v", quote)
	}
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	req.ProjectID = project.ID
	create := EcommerceVideoCreateRequest{EcommerceVideoRequest: req, IdempotencyKey: "video-submit-1", QuoteSignature: quote.QuoteSignature}
	view, err := s.CreateEcommerceVideoRun("user", create)
	if err != nil {
		t.Fatal(err)
	}
	create.QuoteSignature = "stale-after-network-retry"
	duplicate, err := s.CreateEcommerceVideoRun("user", create)
	if err != nil || duplicate.ID != view.ID {
		t.Fatalf("idempotency lost: %+v %v", duplicate, err)
	}
	create.Prompt = "different request"
	if _, err := s.CreateEcommerceVideoRun("user", create); err == nil {
		t.Fatal("idempotency key reused for changed input")
	}
	if _, err := s.EcommerceVideoRun("other", view.ID); err == nil {
		t.Fatal("cross-user run read")
	}
	run, err := s.repo.EcommerceVideoRun("user", view.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.advanceEcommerceVideo(run); err != nil {
		t.Fatal(err)
	}
	plannerID := run.PlannerTaskID
	if plannerID == "" {
		t.Fatal("planner task missing")
	}
	plan := `{"segments":[{"index":1,"intent":"整体","prompt":"以稳定慢推展示商品整体"},{"index":2,"intent":"细节","prompt":"从给定首帧继续推近材质细节并结束"}]}`
	result, _ := json.Marshal(map[string]any{"text": plan})
	if err := db.Model(&model.Task{}).Where("id = ?", plannerID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(result)}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.StopEcommerceVideoRun("user", run.ID); err != nil {
		t.Fatal(err)
	}
	saveAdmissionFeatures(t, s, defaultFeatureAvailability())
	if _, err := s.EcommerceVideoRuns("user", project.ID, "", 50); err != nil {
		t.Fatalf("disabled feature hid history: %v", err)
	}
	if _, err := s.StopEcommerceVideoRun("user", run.ID); err != nil {
		t.Fatalf("disabled feature blocked stop: %v", err)
	}
	if _, err := s.RetryEcommerceVideoRun("user", run.ID); err == nil {
		t.Fatal("disabled feature allowed resume")
	}
	saveAdmissionFeatures(t, s, features)
	resumed, err := s.RetryEcommerceVideoRun("user", run.ID)
	if err != nil {
		t.Fatal(err)
	}
	run = &resumed.EcommerceVideoRun
	if run.PlannerTaskID != plannerID {
		t.Fatal("resume discarded successful paid planner")
	}
	if err := s.advanceEcommerceVideo(run); err != nil {
		t.Fatal(err)
	}
	if run.Stage != "generating" || run.CurrentSegment != 1 {
		t.Fatalf("planner did not advance: %+v", run)
	}
	if err := s.advanceEcommerceVideo(run); err != nil {
		t.Fatal(err)
	}
	firstTaskID := run.CurrentTaskID
	var segments []EcommerceVideoSegment
	if err := json.Unmarshal([]byte(run.PlanJSON), &segments); err != nil {
		t.Fatal(err)
	}
	for _, resource := range []model.Resource{
		{ID: "ecommerce-first-video", UserID: "user", Kind: "video", Status: model.ResourceStatusReady, DurationMs: 12000, Width: 640, Height: 480},
		{ID: "ecommerce-tail", UserID: "user", Kind: "image", Status: model.ResourceStatusReady, Width: 640, Height: 480, MimeType: "image/png", Size: 50},
	} {
		if err := db.Create(&resource).Error; err != nil {
			t.Fatal(err)
		}
	}
	segments[0].ResourceID, segments[0].TailFrameResourceID, segments[0].DurationMs = "ecommerce-first-video", "ecommerce-tail", 12000
	run.CurrentSegment, run.CurrentTaskID = 2, ""
	if err := s.saveEcommerceVideoSegments(run, segments); err != nil {
		t.Fatal(err)
	}
	if err := s.advanceEcommerceVideo(run); err != nil {
		t.Fatal(err)
	}
	if run.CurrentTaskID == firstTaskID {
		t.Fatal("second segment reused first task")
	}
	second, err := s.repo.TaskForUser("user", run.CurrentTaskID)
	if err != nil {
		t.Fatal(err)
	}
	var input struct {
		ReferenceImages []struct {
			ResourceID string `json:"resourceId"`
			Role       string `json:"role"`
		} `json:"referenceImages"`
	}
	if err := json.Unmarshal([]byte(second.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	if len(input.ReferenceImages) != 1 || input.ReferenceImages[0].ResourceID != "ecommerce-tail" || input.ReferenceImages[0].Role != "first_frame" || second.Prompt != segments[1].Prompt {
		t.Fatalf("second segment did not use previous tail and own prompt: %+v %s", input, second.Prompt)
	}
	if _, err := s.CancelTask(context.Background(), "user", second.ID); err != nil {
		t.Fatal(err)
	}
	if retried, err := s.RetryTask("user", second.ID); err != nil || retried.Status != model.TaskStatusQueued {
		t.Fatalf("ecommerce segment retry with ordinary video disabled: %+v %v", retried, err)
	}
	var count int64
	if err := db.Model(&model.Task{}).Count(&count).Error; err != nil || count != 3 {
		t.Fatalf("duplicate tasks after resume: %d %v", count, err)
	}
}

func TestEcommerceVideoBindingRollbackAndTimelineDuration(t *testing.T) {
	s, db, req := ecommerceVideoTestService(t)
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	req.ProjectID = project.ID
	snapshot, err := s.prepareEcommerceVideo("user", req)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(snapshot)
	plan, _ := json.Marshal(snapshot.Quote.Segments)
	run := &model.EcommerceVideoRun{ID: "video-binding", UserID: "user", ProjectID: project.ID, IdempotencyKey: "video-binding-1", Status: "running", Stage: "planning", SegmentCount: snapshot.Quote.SegmentCount, TargetSeconds: req.TargetSeconds, RequestJSON: string(raw), PlanJSON: string(plan), Version: 1}
	if err := s.repo.CreateEcommerceVideoRun(run); err != nil {
		t.Fatal(err)
	}
	if err := db.Callback().Create().Before("gorm:create").Register("reject_video_task", func(tx *gorm.DB) {
		if tx.Statement.Schema != nil && tx.Statement.Schema.Name == "Task" {
			tx.AddError(errors.New("task write failed"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.advanceEcommerceVideo(run); err == nil {
		t.Fatal("expected task insert rollback")
	}
	if run.PlannerTaskID != "" || run.CurrentTaskID != "" {
		t.Fatal("rollback left an uncommitted task ID")
	}
	if err := db.Callback().Create().Remove("reject_video_task"); err != nil {
		t.Fatal(err)
	}
	account, err := s.repo.CreditAccount("user")
	if err != nil || account.ReservedMicrocredits != 0 {
		t.Fatalf("rollback left a charge: %+v %v", account, err)
	}
	for _, id := range []string{"video-one", "video-two", "video-final"} {
		if err := db.Create(&model.Resource{ID: id, UserID: "user", Kind: "video", Status: model.ResourceStatusReady, Width: 640, Height: 480}).Error; err != nil {
			t.Fatal(err)
		}
	}
	segments := []EcommerceVideoSegment{{Index: 1, ResourceID: "video-one", DurationMs: 12200}, {Index: 2, ResourceID: "video-two", DurationMs: 12000}}
	timeline, err := s.ecommerceVideoTimeline("user", 23, segments)
	if err != nil || timeline.DurationMs != 23000 || timeline.Clips[0].DurationMs != 12200 || timeline.Clips[1].DurationMs != 10800 || timeline.Clips[1].StartMs != 12200 {
		t.Fatalf("timeline breaks last-frame continuity or final trim: %+v %v", timeline, err)
	}
	segments[1].DurationMs = 10000
	if _, err := s.ecommerceVideoTimeline("user", 23, segments); err == nil {
		t.Fatal("insufficient footage padded into success")
	}
	segments[1].DurationMs = 0
	if _, err := s.ecommerceVideoTimeline("user", 23, segments); err == nil {
		t.Fatal("unknown duration accepted")
	}
	final := &model.Task{ID: "video-rendered", UserID: "user", Type: model.TaskTypeTimelineRender, Status: model.TaskStatusSucceeded, ResultJSON: `{"resourceId":"video-final"}`}
	if err := db.Create(final).Error; err != nil {
		t.Fatal(err)
	}
	run.RenderTaskID = final.ID
	view, err := s.ecommerceVideoRunView(run)
	if err != nil || view.Result == nil || view.Result.PreviewKind != "video" || view.Result.PreviewURL != resourceFileURL("video-final") {
		t.Fatalf("rendered preview missing: %+v %v", view, err)
	}
	stale := *run
	if _, err := s.StopEcommerceVideoRun("user", run.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.repo.SaveEcommerceVideoRun(&stale); !errors.Is(err, repository.ErrEcommerceVideoChanged) {
		t.Fatalf("stale scheduler wrote after stop: %v", err)
	}
}

func TestEcommerceVideoDraftAndHistoryPreserveImageProject(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	imagePlan := `{"images":[{"id":"image-plan-not-submitted"}]}`
	if err := db.Model(project).Update("plan_json", imagePlan).Error; err != nil {
		t.Fatal(err)
	}
	for _, resource := range []model.Resource{
		{ID: "video-draft-owned", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "video-draft-foreign", UserID: "other", Kind: "image", Status: model.ResourceStatusReady},
	} {
		if err := db.Create(&resource).Error; err != nil {
			t.Fatal(err)
		}
	}
	draft := EcommerceDraft{CreationKind: "video", Video: &EcommerceVideoDraft{
		Prompt: "保持商品一致，先展示整体，再展示细节", TargetSeconds: 23, Count: 1,
		Parameters: map[string]any{"ratio": "9:16"}, SkillRefs: []model.SkillSourceRef{},
		References: []workbench.TaskReference{{ResourceID: "video-draft-owned", Kind: "image", Role: "first_frame"}},
	}}
	saved, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft})
	if err != nil {
		t.Fatal(err)
	}
	var restored EcommerceDraft
	if err := json.Unmarshal([]byte(saved.DraftJSON), &restored); err != nil || restored.Video == nil || restored.Video.TargetSeconds != 23 || restored.Video.SkillRefs == nil || saved.PlanJSON != imagePlan {
		t.Fatalf("video draft did not round-trip independently: %+v, %v", saved, err)
	}
	for _, seconds := range []int{0, 61} {
		draft.Video.TargetSeconds = seconds
		if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft}); err == nil {
			t.Fatalf("accepted %d seconds", seconds)
		}
	}
	draft.Video.TargetSeconds = 23
	draft.Video.Parameters["apiKey"] = "invalid-secret-field"
	if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft}); err == nil {
		t.Fatal("accepted secret parameter")
	}
	delete(draft.Video.Parameters, "apiKey")
	draft.Video.References[0].ResourceID = "video-draft-foreign"
	if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft}); err == nil {
		t.Fatal("accepted foreign resource")
	}
	run := model.EcommerceVideoRun{ID: "video-history", UserID: "user", ProjectID: project.ID, IdempotencyKey: "history-1", Status: "running", Stage: "generating", RequestJSON: `{}`, PlanJSON: `{}`}
	if err := db.Create(&run).Error; err != nil {
		t.Fatal(err)
	}
	loaded, err := svc.EcommerceProject("user", project.ID)
	if err != nil || loaded.Status != "running" {
		t.Fatalf("video history status: %+v %v", loaded, err)
	}
	if _, err := svc.DeleteEcommerceProjects("user", DeleteEcommerceProjectsRequest{IDs: []string{project.ID}, ExpectedTotal: ptrInt64(1)}); err == nil {
		t.Fatal("deleted active video project")
	}
	if err := db.Model(&run).Updates(map[string]any{"status": "completed", "render_task_id": "video-final"}).Error; err != nil {
		t.Fatal(err)
	}
	loaded, err = svc.EcommerceProject("user", project.ID)
	if err != nil || loaded.Status != "completed" || len(loaded.CoverTaskIDs) != 1 || loaded.CoverTaskIDs[0] != "video-final" {
		t.Fatalf("video completion/cover: %+v %v", loaded, err)
	}
	if _, err := svc.EcommerceProject("other", project.ID); err == nil {
		t.Fatal("foreign project history accepted")
	}
	for _, row := range []any{
		&model.Task{ID: "video-final", UserID: "user", ProjectID: project.ID, Type: model.TaskTypeTimelineRender, Status: model.TaskStatusSucceeded, InputJSON: `{}`, ResultJSON: `{}`},
		&model.EcommerceVideoRun{ID: "foreign-video-history", UserID: "other", ProjectID: "foreign-video-project", IdempotencyKey: "history-1", Status: "completed", RequestJSON: `{}`, PlanJSON: `[]`},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if deleted, err := svc.DeleteEcommerceProjects("user", DeleteEcommerceProjectsRequest{IDs: []string{project.ID}, ExpectedTotal: ptrInt64(1)}); err != nil || deleted != 1 {
		t.Fatalf("delete completed video project: %d %v", deleted, err)
	}
	if _, err := svc.repo.EcommerceVideoRun("user", run.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("deleted project left a video run: %v", err)
	}
	if _, err := svc.repo.EcommerceVideoRun("other", "foreign-video-history"); err != nil {
		t.Fatalf("deleted another user's video run: %v", err)
	}
	if _, err := svc.repo.TaskForUser("user", "video-final"); err != nil {
		t.Fatalf("project deletion removed a generation task: %v", err)
	}
	if _, err := svc.repo.ResourceForUser("user", "video-draft-owned"); err != nil {
		t.Fatalf("project deletion removed a resource: %v", err)
	}
	references, err := svc.repo.ResourceReferenceSnapshot("user", "", []string{"video-draft-owned"})
	if err != nil {
		t.Fatal(err)
	}
	for _, document := range references.Documents {
		if document.Kind == "商品视频" && document.ID == run.ID {
			t.Fatal("deleted video run left an orphan resource reference")
		}
	}
}

func TestEcommercePrecisionDraftPersistsIndependentlyAndValidatesReferences(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	planJSON := `{"productSummary":"Agent 原方案","images":[{"id":"agent-image"}]}`
	if err := db.Model(project).Update("plan_json", planJSON).Error; err != nil {
		t.Fatal(err)
	}
	for _, resource := range []model.Resource{
		{ID: "draft-owned", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "draft-foreign", UserID: "other", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "draft-pending", UserID: "user", Kind: "image", Status: "pending"},
	} {
		if err := db.Create(&resource).Error; err != nil {
			t.Fatal(err)
		}
	}
	draft := EcommerceDraft{ImageCreation: "precision", Precision: &EcommercePrecisionDraft{
		ToolID: "removed-tool", PresetID: "removed-preset", Count: 2, Prompt: "第一张正面，第二张细节", ModelSelection: "removed-model",
		Parameters: map[string]any{"size": "1:1"}, References: []workbench.TaskReference{{ResourceID: "draft-owned", Kind: "image", SlotKey: "product"}},
		GenerationOptions: EcommercePrecisionGenerationOptions{Size: "1:1", ImageResolution: "1k", ImageParameters: `{}`},
	}}
	saved, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft})
	if err != nil {
		t.Fatal(err)
	}
	if saved.PlanJSON != planJSON {
		t.Fatalf("precision save replaced Agent plan: %s", saved.PlanJSON)
	}
	var restored EcommerceDraft
	if err := json.Unmarshal([]byte(saved.DraftJSON), &restored); err != nil || restored.Precision == nil || restored.Precision.Prompt != draft.Precision.Prompt || restored.Precision.SkillRefs != nil {
		t.Fatalf("precision draft not restored: %+v, %v", restored, err)
	}
	draft.Precision.SkillRefs = []model.SkillSourceRef{}
	saved, err = svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft})
	if err != nil || !strings.Contains(saved.DraftJSON, `"skillRefs":[]`) {
		t.Fatalf("empty skill selection lost: %+v, %v", saved, err)
	}
	for _, resourceID := range []string{"draft-foreign", "draft-pending", "missing"} {
		draft.Precision.References[0].ResourceID = resourceID
		if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft}); err == nil {
			t.Fatalf("invalid reference accepted: %s", resourceID)
		}
	}
	draft.Precision.References[0].ResourceID = "draft-owned"
	draft.Precision.Parameters["apiKey"] = "not-a-real-key"
	if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft}); err == nil {
		t.Fatal("credential parameter accepted")
	}
	delete(draft.Precision.Parameters, "apiKey")
	draft.Precision.GenerationOptions.ImageParameters = `{"headers":{"Authorization":"not-a-real-key"}}`
	if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft}); err == nil {
		t.Fatal("credential image parameters accepted")
	}
	draft.Precision.GenerationOptions.ImageParameters = `{}`
	if _, err := svc.SaveEcommerceProject("other", project.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft}); err == nil {
		t.Fatal("foreign precision save accepted")
	}
	if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft}); err == nil {
		t.Fatal("stale precision save accepted")
	}
}

func TestEcommerceProjectSummariesIncludeWorkbenchWithoutPerProjectQueries(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	projects := make([]*model.EcommerceProject, 3)
	for i := range projects {
		var err error
		projects[i], err = svc.CreateEcommerceProject("user")
		if err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now().UTC()
	for i := 0; i < 6; i++ {
		task := model.Task{ID: fmt.Sprintf("summary-success-%d", i), UserID: "user", ProjectID: projects[0].ID, Type: "canvas_image", WorkbenchKind: "image", Status: model.TaskStatusSucceeded, InputJSON: `{}`, CreatedAt: now.Add(time.Duration(i) * time.Second)}
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, task := range []model.Task{
		{ID: "summary-failed", UserID: "user", ProjectID: projects[0].ID, Type: "canvas_image", WorkbenchKind: "image", Status: model.TaskStatusFailed, InputJSON: `{}`},
		{ID: "summary-running", UserID: "user", ProjectID: projects[1].ID, Type: "canvas_image", WorkbenchKind: "image", Status: model.TaskStatusRunning, InputJSON: `{}`},
		{ID: "summary-foreign", UserID: "other", ProjectID: projects[2].ID, Type: "canvas_image", WorkbenchKind: "image", Status: model.TaskStatusSucceeded, InputJSON: `{}`},
		{ID: "summary-video", UserID: "user", ProjectID: projects[2].ID, Type: "canvas_video", WorkbenchKind: "video", Status: model.TaskStatusSucceeded, InputJSON: `{}`},
	} {
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Model(projects[0]).Updates(map[string]any{
		"draft_json": `{"imageCreation":"precision"}`,
		"plan_json":  `{"images":[{"id":"one","taskId":"summary-success-0"},{"id":"unsubmitted-agent-plan"}]}`,
	}).Error; err != nil {
		t.Fatal(err)
	}
	queryCount := 0
	if err := db.Callback().Query().After("gorm:query").Register("count_ecommerce_summary_queries", func(*gorm.DB) { queryCount++ }); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Callback().Query().Remove("count_ecommerce_summary_queries") })
	items, total, err := svc.EcommerceProjectPage("user", 1, 20)
	if err != nil || total != 3 {
		t.Fatalf("list summaries: %v, %d", err, total)
	}
	if queryCount > 7 {
		t.Fatalf("summary query count grows per project: %d", queryCount)
	}
	byID := map[string]model.EcommerceProject{}
	for _, item := range items {
		byID[item.ID] = item
	}
	first := byID[projects[0].ID]
	if first.Status != "partial_success" || len(first.CoverTaskIDs) != 4 || first.CoverTaskIDs[0] != "summary-success-5" {
		t.Fatalf("wrong workbench summary: %+v", first)
	}
	if byID[projects[1].ID].Status != "running" || byID[projects[2].ID].Status != "draft" || len(byID[projects[2].ID].CoverTaskIDs) != 0 {
		t.Fatalf("wrong scope or status: %+v", byID)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", "summary-failed").Update("status", model.TaskStatusSucceeded).Error; err != nil {
		t.Fatal(err)
	}
	loaded, err := svc.EcommerceProject("user", projects[0].ID)
	if err != nil || loaded.Status != "completed" {
		t.Fatalf("duplicate Agent/workbench task changed completion: %+v, %v", loaded, err)
	}
	if _, err := svc.WorkbenchTasks("other", "image", projects[0].ID, "", false, 50); err == nil {
		t.Fatal("foreign project workbench list accepted")
	}
}

func TestEcommerceSkillPromptUsesInstalledUserSkill(t *testing.T) {
	svc, _, _, _ := ecommerceCreationTestService(t)
	skill, err := svc.CreateSkill("user", SkillMutationRequest{SkillName: "电商构图", Description: "主图方法", Instruction: "# 电商构图\n每张图使用不同视角。", Tag: "others", IsPrivate: true})
	if err != nil {
		t.Fatal(err)
	}
	prompt, err := svc.EcommerceSkillPrompt("user", []string{skill.SkillID})
	if err != nil || !strings.Contains(prompt, "每张图使用不同视角") {
		t.Fatalf("selected skill was not loaded: %q %v", prompt, err)
	}
	if _, err := svc.EcommerceSkillPrompt("other", []string{skill.SkillID}); err == nil {
		t.Fatal("another user read a private skill")
	}
	if _, err := svc.EcommerceSkillPrompt("user", []string{skill.SkillID, skill.SkillID}); err == nil {
		t.Fatal("duplicate skill accepted")
	}
	if prompt, err := svc.EcommerceSkillPrompt("user", nil); err != nil || prompt != "" {
		t.Fatalf("empty selection changed planner: %q %v", prompt, err)
	}
}

func TestEcommerceSkillPromptReadsNewlyInstalledPublicSkill(t *testing.T) {
	svc, _, _, _ := ecommerceCreationTestService(t)
	skill, err := svc.CreateSkill("creator", SkillMutationRequest{
		SkillName: "电商详情图", Description: "商品细节呈现", Instruction: "# 电商详情图\n先展示商品整体，再用特写解释已确认的卖点。", Tag: "others", IsPrivate: false,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.EcommerceSkillPrompt("buyer", []string{skill.SkillID}); err == nil {
		t.Fatal("public skill was usable before installation")
	}
	if _, err := svc.SetSkillAdded("buyer", skill.SkillID, true); err != nil {
		t.Fatal(err)
	}
	prompt, err := svc.EcommerceSkillPrompt("buyer", []string{skill.SkillID})
	if err != nil || !strings.Contains(prompt, "先展示商品整体，再用特写解释已确认的卖点") {
		t.Fatalf("newly installed skill was not read for planning: %q %v", prompt, err)
	}
	if _, err := svc.SetSkillAdded("buyer", skill.SkillID, false); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.EcommerceSkillPrompt("buyer", []string{skill.SkillID}); err == nil {
		t.Fatal("removed skill remained usable for planning")
	}
}

func TestEcommerceProjectsEnforceOwnerRevisionAndResourceOwnership(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = svc.EcommerceProject("other", project.ID); err == nil {
		t.Fatal("other user read the project")
	}
	others, err := svc.EcommerceProjects("other")
	if err != nil || len(others) != 0 {
		t.Fatalf("other user listed projects: %v, %v", others, err)
	}

	draft := EcommerceDraft{ProductName: "测试商品", Platform: "taobao", ImageType: "main", Count: 2, TypeOptions: map[string]string{"background": "简洁棚拍"}, CloneOptions: map[string]string{"copyMode": "none", "ratioMode": "selected"}}
	updated, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft})
	if err != nil || updated.Revision != project.Revision+1 {
		t.Fatalf("save failed: %v, %#v", err, updated)
	}
	var persisted EcommerceDraft
	if err := json.Unmarshal([]byte(updated.DraftJSON), &persisted); err != nil || persisted.TypeOptions["background"] != "简洁棚拍" || persisted.CloneOptions["copyMode"] != "none" {
		t.Fatalf("creation parameters were not persisted: %v, %#v", err, persisted)
	}
	if _, err = svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft}); err == nil {
		t.Fatal("stale revision accepted")
	}
	if _, err = svc.SaveEcommerceProject("other", project.ID, SaveEcommerceProjectRequest{Revision: updated.Revision, Draft: draft}); err == nil {
		t.Fatal("other user updated the project")
	}

	resource := model.Resource{ID: "foreign-image", UserID: "other", Kind: "image", Status: model.ResourceStatusReady}
	if err = db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	draft.References = []EcommerceReference{{ResourceID: resource.ID, Role: "primary"}}
	if _, err = svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: updated.Revision, Draft: draft}); err == nil {
		t.Fatal("foreign image accepted")
	}
}

func TestEcommerceDirectionsReceiptUsesMetadataWithNormalizedProviderConfig(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	draft := EcommerceDraft{ProductName: "耳机", Platform: "taobao", ImageType: "detail", Count: 9}
	raw, _ := json.Marshal(draft)
	if err := db.Model(project).Update("draft_json", string(raw)).Error; err != nil {
		t.Fatal(err)
	}
	// Catalogue resolution persists numeric and boolean values in provider config.
	input, _ := json.Marshal(map[string]any{
		"config":   map[string]any{"count": 1, "videoSeconds": 5, "videoWatermark": false, "videoGenerateAudio": true},
		"metadata": map[string]any{"source": "ecommerce-agent", "stage": "creative-directions", "ecommerceProjectId": project.ID, "ecommerceDraft": draft},
	})
	task := model.Task{ID: "normalized-directions", UserID: "user", Type: "canvas_text", Status: model.TaskStatusSucceeded, InputJSON: string(input)}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	restored, err := svc.EcommerceProject("user", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	var recovered EcommerceDraft
	if err := json.Unmarshal([]byte(restored.DraftJSON), &recovered); err != nil || recovered.DirectionsTaskID != task.ID {
		t.Fatalf("normalized config prevented receipt recovery: %v, %+v", err, recovered)
	}
	draft.DirectionsTaskID = task.ID
	saved, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft})
	if err != nil {
		t.Fatalf("owned directions rejected after provider normalization: %v", err)
	}
	for _, tc := range []struct{ name, owner, taskType, input string }{
		{"foreign owner", "other", "canvas_text", string(input)},
		{"wrong task type", "user", "canvas_image", string(input)},
		{"wrong project", "user", "canvas_text", `{"metadata":{"stage":"creative-directions","ecommerceProjectId":"another-project"}}`},
		{"wrong stage", "user", "canvas_text", `{"metadata":{"stage":"planning","ecommerceProjectId":"` + project.ID + `"}}`},
		{"invalid JSON", "user", "canvas_text", `{`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"user_id": tc.owner, "type": tc.taskType, "input_json": tc.input}).Error; err != nil {
				t.Fatal(err)
			}
			if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft}); err == nil {
				t.Fatal("invalid receipt accepted")
			}
		})
	}
}

func TestEcommerceProjectPageCountsAndScopesProjects(t *testing.T) {
	svc, _, _, _ := ecommerceCreationTestService(t)
	for index := 0; index < 23; index++ {
		if _, err := svc.CreateEcommerceProject("user"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := svc.CreateEcommerceProject("other"); err != nil {
		t.Fatal(err)
	}
	first, total, err := svc.EcommerceProjectPage("user", 1, 20)
	if err != nil || total != 23 || len(first) != 20 {
		t.Fatalf("first page: total=%d items=%d err=%v", total, len(first), err)
	}
	second, total, err := svc.EcommerceProjectPage("user", 2, 20)
	if err != nil || total != 23 || len(second) != 3 {
		t.Fatalf("second page: total=%d items=%d err=%v", total, len(second), err)
	}
	seen := make(map[string]bool)
	for _, project := range append(first, second...) {
		if project.UserID != "user" || seen[project.ID] {
			t.Fatalf("page leaked or repeated project %s", project.ID)
		}
		seen[project.ID] = true
	}
	all, total, err := svc.EcommerceProjectPage("user", 1, 50)
	if err != nil || total != 23 || len(all) != 23 {
		t.Fatalf("50 item page: total=%d items=%d err=%v", total, len(all), err)
	}
}

func TestEcommerceProjectDeletionIsScopedAtomicAndCoversAllPages(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	ids := make([]string, 0, 105)
	for range 105 {
		project, err := svc.CreateEcommerceProject("user")
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, project.ID)
	}
	foreign, err := svc.CreateEcommerceProject("other")
	if err != nil {
		t.Fatal(err)
	}
	resource := model.Resource{ID: "shared-independent-image", UserID: "user", Kind: "image", Status: model.ResourceStatusReady}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	one := int64(1)
	if _, err := svc.DeleteEcommerceProjects("user", DeleteEcommerceProjectsRequest{IDs: []string{foreign.ID}, ExpectedTotal: &one}); err == nil {
		t.Fatal("foreign project deletion succeeded")
	}
	if _, err := svc.DeleteEcommerceProjects("user", DeleteEcommerceProjectsRequest{IDs: []string{ids[0], foreign.ID}, ExpectedTotal: ptrInt64(2)}); err == nil {
		t.Fatal("mixed-owner deletion was not atomic")
	}
	if _, err := svc.EcommerceProject("user", ids[0]); err != nil {
		t.Fatalf("owned project disappeared after failed batch: %v", err)
	}
	if _, err := svc.DeleteEcommerceProjects("user", DeleteEcommerceProjectsRequest{IDs: []string{ids[0], ids[0]}, ExpectedTotal: ptrInt64(2)}); err == nil {
		t.Fatal("duplicate project IDs accepted")
	}
	if deleted, err := svc.DeleteEcommerceProjects("user", DeleteEcommerceProjectsRequest{IDs: ids[:2], ExpectedTotal: ptrInt64(2)}); err != nil || deleted != 2 {
		t.Fatalf("selected deletion: deleted=%d err=%v", deleted, err)
	}
	if _, err := svc.DeleteEcommerceProjects("user", DeleteEcommerceProjectsRequest{All: true, ExpectedTotal: ptrInt64(105)}); err == nil {
		t.Fatal("stale all-project count accepted")
	}
	if _, err := svc.EcommerceProject("user", ids[2]); err != nil {
		t.Fatalf("stale delete removed a project: %v", err)
	}
	if deleted, err := svc.DeleteEcommerceProjects("user", DeleteEcommerceProjectsRequest{All: true, ExpectedTotal: ptrInt64(103)}); err != nil || deleted != 103 {
		t.Fatalf("all-pages deletion: deleted=%d err=%v", deleted, err)
	}
	if _, total, err := svc.EcommerceProjectPage("user", 1, 20); err != nil || total != 0 {
		t.Fatalf("owned projects remain: total=%d err=%v", total, err)
	}
	if _, err := svc.EcommerceProject("other", foreign.ID); err != nil {
		t.Fatalf("foreign project was deleted: %v", err)
	}
	var remaining model.Resource
	if err := db.First(&remaining, "id = ?", resource.ID).Error; err != nil {
		t.Fatalf("independent image was deleted: %v", err)
	}
}

func ptrInt64(value int64) *int64 { return &value }
func TestEcommerceProjectModelReferenceMustBelongToUserAndPrimarySelection(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	for _, resource := range []model.Resource{
		{ID: "owned-model", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "other-model", UserID: "other", Kind: "image", Status: model.ResourceStatusReady},
	} {
		if err := db.Create(&resource).Error; err != nil {
			t.Fatal(err)
		}
	}
	draft := EcommerceDraft{ProductName: "女装", Platform: "taobao", ImageType: "main", Count: 1, ModelEnabled: true, PrimaryModelResourceID: "owned-model", References: []EcommerceReference{{ResourceID: "owned-model", Role: "model", CatalogID: "cn-woman"}}}
	if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft}); err != nil {
		t.Fatalf("valid model reference rejected: %v", err)
	}
	draft.PrimaryModelResourceID = "other-model"
	if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision + 1, Draft: draft}); err == nil {
		t.Fatal("unselected primary model accepted")
	}
	draft.References = []EcommerceReference{{ResourceID: "other-model", Role: "model"}}
	if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision + 1, Draft: draft}); err == nil {
		t.Fatal("foreign model reference accepted")
	}
}

func TestEcommerceProjectReportsPartialGenerationWithoutForgingResults(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	for _, task := range []model.Task{
		{ID: "ecommerce-success", UserID: "user", Type: "canvas_image", Status: model.TaskStatusSucceeded},
		{ID: "ecommerce-failed", UserID: "user", Type: "canvas_image", Status: model.TaskStatusFailed},
	} {
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
	}
	image := func(id, taskID string) model.EcommercePlanTask {
		return model.EcommercePlanTask{ID: id, TaskID: taskID, ImageType: "main", Platform: "taobao", Language: "zh-CN", Goal: "展示商品", Theme: "主图", Composition: "居中", MainVisual: "真实商品", Fidelity: "保真", Prompt: "商品摄影", ImageModel: "image-test", Ratio: "1:1", Resolution: "1k"}
	}
	manual := image("one", "ecommerce-success")
	manual.ManualPrompt = true
	plan := &model.EcommercePlan{InputSignature: "submitted-parameter-snapshot", ProductSummary: "真实商品", VisualStrategy: "统一视觉", Images: []model.EcommercePlanTask{manual, image("two", "ecommerce-failed")}}
	draft := EcommerceDraft{ProductName: "测试商品", Platform: "taobao", ImageType: "main", Count: 2}
	saved, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft, Plan: plan})
	if err != nil {
		t.Fatal(err)
	}
	if saved.Status != "partial_success" {
		t.Fatalf("want partial_success, got %q", saved.Status)
	}
	var persisted model.EcommercePlan
	if err := json.Unmarshal([]byte(saved.PlanJSON), &persisted); err != nil || persisted.InputSignature != plan.InputSignature {
		t.Fatalf("plan lost its parameter binding: %v, %#v", err, persisted)
	}
	if !persisted.Images[0].ManualPrompt {
		t.Fatal("manual prompt priority was lost while saving the project")
	}
	if err := db.Model(&model.Task{}).Where("id = ?", "ecommerce-failed").Update("status", model.TaskStatusSucceeded).Error; err != nil {
		t.Fatal(err)
	}
	loaded, err := svc.EcommerceProject("user", project.ID)
	if err != nil || loaded.Status != "completed" {
		t.Fatalf("want completed after task recovery, got %#v, %v", loaded, err)
	}
}
