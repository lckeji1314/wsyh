package app

import (
	"encoding/json"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestCloudAgentProductionQualityEvidenceAndReview(t *testing.T) {
	s, f := newDramaTestService(t)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(f.db.AutoMigrate(&model.AgentProduction{}, &model.AgentProductionBinding{}))
	const user = "usr-drama"
	project := createTestDrama(t, s, DramaReviewAuto).Project.ID
	h := &model.AgentProduction{ID: "pd-quality", UserID: user, RootRunID: "run", ConversationID: "run", Kind: "drama", ScopeDigest: "scope", GoalJSON: "{}", WindowJSON: "{}", BudgetLimitMicrocredits: 100, AuthorizationRevision: 1}
	must(s.repo.CreateAgentProduction(h))
	ep := model.DramaEpisode{ID: "qc-ep", ProjectID: project, Number: 11, Revision: 3}
	must(f.db.Create(&ep).Error)
	resource := f.resource(user, "video", "video/mp4")
	seg := model.DramaSegment{ID: "qc-seg", EpisodeID: ep.ID, ProjectID: project, SegmentIndex: 0, Revision: 2, VideoResourceID: resource, VideoContentDurationMs: 3000, VideoStatus: model.DramaMediaReady}
	must(f.db.Create(&seg).Error)
	state := &cloudAgentRuntime{Request: CloudAgentRequest{Production: &AgentProductionIntent{ID: h.ID, Kind: "drama", ProjectID: project}}}
	a := productionAction{UserID: user, Mode: "read", Domain: "quality", Action: "issues", ObjectID: ep.ID, ProjectID: project, State: state, RunID: "run", ProductionID: h.ID, StepID: "audit"}
	read, err := s.productionQuality(t.Context(), a)
	must(err)
	data := read.Data.(map[string]any)
	targets := data["scanTargets"].([]map[string]any)
	if len(targets) != 1 || targets[0]["segmentId"] != seg.ID || len(data["reports"].([]map[string]any)) != 0 {
		t.Fatalf("missing report shouldn't pass: %+v", data)
	}
	foreign := a
	foreign.UserID = "foreign"
	if _, err = s.productionQuality(t.Context(), foreign); err == nil {
		t.Fatal("other user's episode was visible")
	}
	a.Mode, a.Action, a.Version = "prepare", "scan", targets[0]["version"].(string)
	a.Params = json.RawMessage(`{"segmentId":"qc-seg"}`)
	var pending []func()
	s.dramaBackgroundRunner = func(fn func()) bool { pending = append(pending, fn); return true }
	prepare := func(a *productionAction) {
		t.Helper()
		a.OperationKey = "op-" + a.Action
		preview, err := s.productionQuality(t.Context(), *a)
		must(err)
		if preview.QuoteMicrocredits != 0 || preview.ReceiptRef != "" || preview.Version == "" {
			t.Fatalf("incorrect preview %+v", preview)
		}
		a.Mode = "execute"
		if _, err = s.productionQuality(t.Context(), *a); err == nil {
			t.Fatal("executed without approval")
		}
		a.ApprovalID = "approval-" + a.Action
		p := productionPayload{Action: *a, Prepared: preview, AuthorizationRevision: h.AuthorizationRevision}
		raw, err := json.Marshal(p)
		must(err)
		b := &model.AgentProductionBinding{ID: "binding-" + a.Action, UserID: a.UserID, ProductionID: h.ID, RunID: a.RunID, StepID: a.StepID, OperationKey: a.OperationKey, Domain: a.Domain, Action: a.Action, ProjectID: a.ProjectID, ObjectID: a.ObjectID, ObjectVersion: preview.Version, NativeJobID: preview.NativeJobID, ApprovalID: a.ApprovalID, InputDigest: productionInputDigest(p), PayloadJSON: string(raw)}
		must(s.repo.Transaction(func(tx *repository.Repository) error { return reserveProductionAction(tx, b) }))
		a.Binding = b
	}
	prepare(&a)
	if len(pending) != 0 {
		t.Fatal("work started before approval")
	}
	scan, err := s.productionQuality(t.Context(), a)
	must(err)
	if !scan.Pending || len(pending) != 1 || scan.NativeJobID != "qc-"+seg.ID {
		t.Fatalf("expected original check: %+v", scan)
	}
	_, err = s.productionQuality(t.Context(), a)
	must(err)
	if len(pending) != 1 {
		t.Fatal("second delivery started another check")
	}
	waiting, err := s.pollProductionInspection(t.Context(), a)
	must(err)
	if !waiting.Pending {
		t.Fatal("absent report claimed as a pass")
	}
	// The native worker fails closed on missing media. This is a real report,
	// not a synthetic successful inspection or a model-paid fallback.
	s.dataDir = t.TempDir()
	must(f.db.Model(&model.Resource{}).Where("id = ?", resource).Updates(map[string]any{"provider": "local", "object_key": "missing.mp4"}).Error)
	pending[0]()
	receipt, err := s.pollProductionInspection(t.Context(), a)
	must(err)
	if receipt.Pending || !receipt.Waiting || receipt.ReceiptRef == "" || receipt.Data.(map[string]any)["status"] != "unavailable" {
		t.Fatalf("no evidence: %+v", receipt)
	}
	a.Binding = nil
	a.OperationKey, a.ApprovalID = "", ""
	a.Action, a.Mode, a.ObjectID, a.Version = "review", "prepare", receipt.ReceiptRef, receipt.Data.(map[string]any)["version"].(string)
	a.Params = json.RawMessage(`{"decision":"retake","note":"原片读取失败"}`)
	prepare(&a)
	altered := a
	altered.Params = json.RawMessage(`{"decision":"accept"}`)
	if _, err = s.productionQuality(t.Context(), altered); err == nil {
		t.Fatal("approval accepted altered decision")
	}
	reviewed, err := s.productionQuality(t.Context(), a)
	must(err)
	if reviewed.ReceiptRef != receipt.ReceiptRef || reviewed.Data.(map[string]any)["decision"] != "retake" || len(f.requests) != 0 {
		t.Fatal("review did not record decision or charged for a new clip")
	}
	if _, err = s.productionQuality(t.Context(), a); err == nil {
		t.Fatal("stale report was overwritten")
	}
	must(f.db.Model(&seg).Update("video_content_duration_ms", 2500).Error)
	a.Mode = "prepare"
	a.Version = reviewed.Data.(map[string]any)["version"].(string)
	if _, err = s.productionQuality(t.Context(), a); err == nil {
		t.Fatal("obsolete out-point was reviewed")
	}
}

func TestCloudAgentProductionQualityTimelineBounds(t *testing.T) {
	timeline := renderProject{DurationMs: 2000, Clips: []renderClip{
		{ID: "caption-one", Kind: "subtitle", TrackID: "subtitle", StartMs: 1100, DurationMs: 1000, Text: "一句"},
		{ID: "caption-two", Kind: "subtitle", TrackID: "subtitle", StartMs: 40, DurationMs: 1100, Text: "二句"},
		{ID: "voice", Kind: "audio", DurationMs: 1000, SourceDurationMs: 850},
	}}
	r := productionTechnicalReport{DurationMS: 2000, Status: "verified"}
	if !r.checkTimeline(timeline, "changed") || r.Status != "failed" {
		t.Fatalf("timeline failure not recorded: %+v", r)
	}
	codes := map[string]bool{}
	for _, issue := range r.Findings {
		codes[issue.Code] = true
	}
	for _, expected := range []string{"subtitle_out_of_bounds", "subtitle_overlap", "subtitle_version_mismatch", "audio_source_short"} {
		if !codes[expected] {
			t.Fatalf("missing %s", expected)
		}
	}
	timeline.Clips[0].StartMs, timeline.Clips[0].DurationMs = 1140, 860
	timeline.Clips[2].SourceDurationMs = 1000
	r = productionTechnicalReport{DurationMS: 2000, Status: "verified"}
	if !r.checkTimeline(timeline, buildRenderSubtitleSRT(timeline)) || r.Status != "verified" || r.SubtitleStatus != "timeline_verified" || len(r.Findings) != 0 {
		t.Fatalf("valid timecodes rejected: %+v", r)
	}
}

func TestCloudAgentProductionQualitySelectsExactImage(t *testing.T) {
	s, db, _ := cloudAgentVisionFixture(t)
	run, task := agentDeliveryMediaFixture(t, s, db, "image", `{"images":[{"storageKey":"resource:ref-one"},{"storageKey":"resource:ref-two"}]}`)
	state := &cloudAgentRuntime{Request: CloudAgentRequest{CanvasID: run.CanvasID, Production: &AgentProductionIntent{ID: "work"}}, TaskIDs: []string{task.ID}}
	a := productionAction{Domain: "quality", Action: "technical", ObjectID: "ref-two", UserID: run.UserID, Mode: "read", RunID: run.ID, ProductionID: "work", State: state}
	a.Params = json.RawMessage(`{"taskId":"generated","outputIndex":0}`)
	if _, err := s.productionQuality(t.Context(), a); err == nil {
		t.Fatal("first output stood in for the selected second image")
	}
	a.Params = json.RawMessage(`{"taskId":"generated","outputIndex":1}`)
	report, err := s.productionQuality(t.Context(), a)
	if err != nil || report.Version == "" {
		t.Fatalf("read second image: %v", err)
	}
	item := report.Data.(productionTechnicalReport)
	if item.ResourceID != "ref-two" || item.Status != "verified" || item.AudioStatus != "unchecked" {
		t.Fatalf("unexpected technical evidence: %+v", item)
	}
	a.Version = report.Version
	if err := db.Model(&model.Resource{}).Where("id = ?", a.ObjectID).Update("ETag", "replacement").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.productionQuality(t.Context(), a); err == nil {
		t.Fatal("changed resource reused previous evidence")
	}
}

func TestCloudAgentProductionQualityTechnicalRequiresBinding(t *testing.T) {
	s, _, _, _ := creationTestService(t)
	a := productionAction{Domain: "quality", Action: "technical", ObjectID: "unguarded", UserID: "user", Mode: "read", RunID: "run", ProductionID: "work", State: &cloudAgentRuntime{Request: CloudAgentRequest{Production: &AgentProductionIntent{ID: "work"}}}}
	for _, params := range []string{`{"path":"file"}`, `{"taskId":"other","outputIndex":0}`, `{"resourceId":"other"}`} {
		a.Params = json.RawMessage(params)
		if _, err := s.productionQuality(t.Context(), a); err == nil {
			t.Fatalf("unbound input accepted %s", params)
		}
	}
}
