package app

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

func TestDramaRenderOutputUsesScopedKey(t *testing.T) {
	task := model.Task{ID: "render", UserID: "u", ProjectID: "p", RequestID: "e", InputJSON: "input", SubmissionHash: "digest", Operation: dramaRenderOperation}
	key := dramaRenderOutputKey(&task)
	if key == nil || !strings.HasPrefix(*key, "dr:") || len(*key) > 64 {
		t.Fatal("missing private render identity")
	}
	for _, change := range []func(*model.Task){
		func(r *model.Task) { r.ID = "another" },
		func(r *model.Task) { r.ProjectID = "other" },
		func(r *model.Task) { r.UserID = "other" },
		func(r *model.Task) { r.RequestID = "other" },
		func(r *model.Task) { r.InputJSON = "new timeline" },
		func(r *model.Task) { r.SubmissionHash = "new digest" },
		func(r *model.Task) { r.Operation = dramaRetakeRenderOperation },
	} {
		changed := task
		change(&changed)
		if other := dramaRenderOutputKey(&changed); other == nil || *other == *key {
			t.Fatal("a different render reused the previous identity")
		}
	}
	task.LeaseOwner = "successor"
	task.Attempts++
	if *dramaRenderOutputKey(&task) != *key {
		t.Fatal("reclaim changed the render identity")
	}
	task.Operation = ""
	if dramaRenderOutputKey(&task) != nil {
		t.Fatal("ordinary timeline received short drama checkpoint")
	}
}

func TestDramaRenderRefusesIncompleteOrForeignOutput(t *testing.T) {
	s, fake := newDramaTestService(t)
	s.dataDir = t.TempDir()
	task := model.Task{ID: "id", UserID: "usr-drama", ProjectID: "p", Operation: dramaRetakeRenderOperation, InputJSON: "snapshot"}
	key := dramaRenderOutputKey(&task)
	plan := renderPlan{Width: 320, Height: 180, PropagateID: task.ID, Segments: []renderSegment{{DurationMs: 1000}}}
	r := model.Resource{ID: newID(), UserID: "other", Kind: "video", MimeType: "video/mp4", Size: 1000, DurationMs: 1000, Width: 320, Height: 180, UploadKey: key, Provider: "local", ObjectKey: "missing.mp4", Status: model.ResourceStatusReady}
	if err := fake.db.Create(&r).Error; err != nil {
		t.Fatal(err)
	}
	if got, err := s.storedDramaRender(t.Context(), &task, plan, key); err != nil || got != nil {
		t.Fatalf("foreign result visible: %v %v", got, err)
	}
	r.ID, r.UserID = newID(), task.UserID
	if err := fake.db.Create(&r).Error; err != nil {
		t.Fatal(err)
	}
	for _, status := range []string{"pending", "failed", "deleted", "ready"} {
		if err := fake.db.Model(&r).Update("status", status).Error; err != nil {
			t.Fatal(err)
		}
		if got, err := s.storedDramaRender(t.Context(), &task, plan, key); err == nil || got != nil {
			t.Fatalf("unavailable result accepted: %s %v %v", status, got, err)
		}
	}
}

func TestDramaRenderRecoversStoredVideoBeforeRegistration(t *testing.T) {
	requireFFmpegTools(t)
	for _, operation := range []string{dramaRenderOperation, dramaRetakeRenderOperation} {
		t.Run(operation, func(t *testing.T) {
			s, fake := newDramaTestService(t)
			s.dataDir = t.TempDir()
			const user = "usr-drama"
			clip := seedLocalVideoResource(t, s, user, 320, 180, nil)
			timeline := renderProject{
				Version: 2, Width: 320, Height: 180, DurationMs: 1000,
				Tracks: []renderTrack{{ID: "video", Kind: "video"}, {ID: "subtitle", Kind: "subtitle"}},
				Clips: []renderClip{
					dramaMediaClip("cut", "video", clip.ID, 0, 1000),
					{ID: "subtitle", TrackID: "subtitle", Kind: "subtitle", DurationMs: 1000, Text: "到站了。"},
				},
			}
			task, err := s.CreateTimelineRenderTask(user, TimelineRenderCreateRequest{ProjectID: newID(), Timeline: timeline, prepareOnly: true})
			if err != nil {
				t.Fatal(err)
			}
			task.Operation, task.Status = operation, model.TaskStatusRunning
			var expectedTakes int64
			if operation == dramaRenderOperation {
				expectedTakes = 1
				task.RequestID, task.SubmissionHash = newID(), creationHash(timeline)
				state := &model.DramaRenderState{UserID: user, ProjectID: task.ProjectID, EpisodeID: task.RequestID, TaskID: task.ID, InputDigest: task.SubmissionHash}
				if err := s.repo.SaveDramaRenderState(state); err != nil {
					t.Fatal(err)
				}
			}
			if err := fake.db.Create(task).Error; err != nil {
				t.Fatal(err)
			}
			// 先让真实 FFmpeg 输出并落盘，只拦截紧随其后的任务完成事务。
			if err := fake.db.Exec(`CREATE TRIGGER interrupt_render BEFORE UPDATE OF status ON tasks
				WHEN NEW.type='timeline_render' AND NEW.status='succeeded'
				BEGIN SELECT RAISE(ABORT, 'interrupted registration'); END`).Error; err != nil {
				t.Fatal(err)
			}
			w := newTaskWorkerCoordinator(s)
			if err := w.processTimelineRender(task, t.Context()); err == nil || !strings.Contains(err.Error(), "interrupted registration") {
				t.Fatalf("registration fault was not reached: %v", err)
			}
			reload := func() *model.Task {
				t.Helper()
				tk, err := s.repo.TaskForUser(user, task.ID)
				if err != nil {
					t.Fatal(err)
				}
				return tk
			}
			stored, err := s.resourceForUploadKey(user, dramaRenderOutputKey(task))
			if err != nil || stored == nil || stored.Status != model.ResourceStatusReady || reload().Status != model.TaskStatusRunning {
				t.Fatalf("missing checkpoint: %+v %v", stored, err)
			}
			// 复现另一执行者已经完成存储的竞争分支，重复预留应释放。
			dir := t.TempDir()
			if err := os.Link(s.resourceObjectPath(stored.ObjectKey), filepath.Join(dir, "render-output.mp4")); err != nil {
				t.Fatal(err)
			}
			plan := buildRenderPlan(timeline)
			plan.PropagateID = task.ID
			if err := w.saveTimelineRender(reload(), plan, dir, 1000); err == nil || !strings.Contains(err.Error(), "interrupted registration") {
				t.Fatalf("competing writer did not recover existing resource: %v", err)
			}
			if err := fake.db.Exec("DROP TRIGGER interrupt_render").Error; err != nil {
				t.Fatal(err)
			}
			t.Setenv(renderFfmpegEnv, filepath.Join(dir, "absent-encoder"))
			if err := w.processTimelineRender(reload(), t.Context()); err != nil {
				t.Fatal(err)
			}
			done := reload()
			var result timelineRenderOutput
			if done.Status != model.TaskStatusSucceeded || json.Unmarshal([]byte(done.ResultJSON), &result) != nil ||
				result.ResourceID != stored.ID || result.Size != stored.Size || !strings.Contains(result.AIGC, task.ID) ||
				!strings.Contains(result.SubtitleSRT, "到站了。") || len(result.Sources) != 1 || result.Sources[0].ResourceID != clip.ID {
				t.Fatalf("invalid restored result: %+v %s", result, done.Error)
			}
			var count int64
			if err := fake.db.Model(&model.DramaTake{}).Where("task_id = ?", task.ID).Count(&count).Error; err != nil || count != expectedTakes {
				t.Fatalf("unexpected takes: %d %v", count, err)
			}
			if err := fake.db.Model(&model.Resource{}).Where("user_id = ? AND kind = ?", user, "video").Count(&count).Error; err != nil || count != 2 {
				t.Fatalf("duplicate output: %d %v", count, err)
			}
			if err := fake.db.Model(&model.UploadReservation{}).Where("user_id = ?", user).Count(&count).Error; err != nil || count != 0 {
				t.Fatalf("reservation not released: %d %v", count, err)
			}
		})
	}
}

func TestDramaRenderPlanBindsMediaVoiceAndCaptions(t *testing.T) {
	settings := DramaSettings{}
	settings.AspectRatio = "16:9"
	shots := []model.DramaShot{
		{ID: "a", SegmentIndex: 0, Dialogue: "这是谁的？", DurationMs: 1000},
		{ID: "b", SegmentIndex: 0, Dialogue: "你的。", DurationMs: 1000},
		{ID: "c", SegmentIndex: 1, Transition: "fadewhite", Dialogue: "我想起来了。", DurationMs: 2000},
	}
	segments := []model.DramaSegment{
		{ID: "one", VideoStatus: model.DramaMediaReady, VideoResourceID: "v1", TailFrameResourceID: "t1", VideoContentDurationMs: 1800},
		{ID: "two", SegmentIndex: 1, VideoStatus: model.DramaMediaReady, VideoResourceID: "v2", TailFrameResourceID: "t2"},
	}
	media := map[string]model.Resource{
		"v1":    {ID: "v1", Status: model.ResourceStatusReady, Kind: "video", MimeType: "video/mp4", DurationMs: 2000, Size: 100},
		"v2":    {ID: "v2", Status: model.ResourceStatusReady, Kind: "video", MimeType: "video/mp4", DurationMs: 2100, Size: 125},
		"voice": {ID: "voice", Status: model.ResourceStatusReady, Kind: "audio", MimeType: "audio/mpeg", DurationMs: 780, Size: 42},
	}
	voices := []dramaRenderVoice{{LineID: "b:0", ShotID: "b", ResourceID: "voice", Text: "你的。", StartMs: 900, DurationMs: 780, Signature: "first"}}
	plan := buildDramaRenderPlan(settings, segments, shots, voices, media)
	if plan.reason != "" || plan.digest == "" || plan.timeline.DurationMs != 3900 {
		t.Fatalf("plan=%+v", plan)
	}
	view := buildRenderPlan(plan.timeline)
	if len(view.Segments) != 2 || view.Segments[0].Clip.Volume >= 0 || view.Segments[1].Clip.Volume != 1 || len(view.AudioOverlays) != 1 || view.AudioOverlays[0].Clip.StartMs != 900 {
		t.Fatalf("wrong mix: %+v", view)
	}
	if view.Segments[1].Clip.FadeInColor != "white" || !strings.Contains(view.SubtitleSRT, "00:00:01,800 --> 00:00:03,900") || !strings.Contains(view.SubtitleSRT, "00:00:00,900 --> 00:00:01,680") {
		t.Fatalf("transition/captions: %+v", view)
	}
	voices[0].Signature = "replacement"
	if buildDramaRenderPlan(settings, segments, shots, voices, media).digest == plan.digest {
		t.Fatal("a different audio take must invalidate the snapshot")
	}
	voices[0].Stale = true
	if buildDramaRenderPlan(settings, segments, shots, voices, media).reason == "" {
		t.Fatal("stale dub was accepted")
	}
	segments[0].VideoStatus = model.DramaMediaStale
	if buildDramaRenderPlan(settings, segments, shots, nil, media).reason == "" {
		t.Fatal("stale video was accepted")
	}
}

func TestDramaRenderAutomaticCandidateAndReview(t *testing.T) {
	requireFFmpegTools(t)
	svc, fake := newDramaTestService(t)
	svc.dataDir = t.TempDir()
	const user = "usr-drama"
	project := model.Project{ID: newID(), UserID: user, Name: "首集样片", Type: "short-drama", Status: model.ProjectStatusActive, AspectRatio: "9:16"}
	row := model.DramaProduction{ProjectID: project.ID, UserID: user, Status: model.DramaStatusRunning, Stage: model.DramaStageProduce, PlanDone: true, SettingsJSON: encodeDramaSettings(DramaSettings{ReviewMode: DramaReviewSample, MediaMode: DramaMediaAuto, Models: fakeDramaModels})}
	ep := model.DramaEpisode{ID: newID(), ProjectID: project.ID, Number: 1, Stage: model.DramaEpisodeRender, Revision: 2}
	clip := seedLocalVideoResource(t, svc, user, 144, 256, nil)
	shot := model.DramaShot{ID: newID(), ProjectID: project.ID, EpisodeID: ep.ID, Dialogue: "原来如此。", DurationMs: 1000}
	seg := model.DramaSegment{ID: newID(), ProjectID: project.ID, EpisodeID: ep.ID, VideoResourceID: clip.ID, VideoSeconds: 1, VideoStatus: model.DramaMediaReady, TailFrameResourceID: "tail"}
	for _, item := range []any{&project, &row, &ep, &shot, &seg} {
		if err := fake.db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	if _, err := svc.DramaRender("foreign", project.ID, ep.ID); err == nil {
		t.Fatal("another user saw the render")
	}
	query := func() DramaRenderView {
		t.Helper()
		v, err := svc.DramaRender(user, project.ID, ep.ID)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	command := func(v DramaRenderView, action string) DramaRenderRequest {
		return DramaRenderRequest{Action: action, ExpectedRevision: &v.Revision, Snapshot: v.Snapshot, OperationID: newID()}
	}
	apply := func(req DramaRenderRequest) DramaRenderView {
		t.Helper()
		v, err := svc.ChangeDramaRender(user, project.ID, ep.ID, req)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	row.ScheduleToken = newID()
	if ok, err := svc.repo.ClaimDramaSchedule(project.ID, row.ScheduleToken, time.Now().Add(time.Minute)); err != nil || !ok {
		t.Fatalf("schedule: %v %v", ok, err)
	}
	run := &dramaRun{s: svc, project: &project, production: &row, scheduleCtx: context.Background()}
	run.scheduleStandardRender()
	initial := query()
	if initial.Status != "idle" || !initial.Ready {
		t.Fatalf("unauthorized render: %+v", initial)
	}
	apply(command(initial, "enable"))
	run.scheduleStandardRender()
	first := query()
	if first.Status != "queued" || first.TaskID == "" {
		t.Fatalf("no candidate job: %+v", first)
	}
	run.scheduleStandardRender()
	if query().TaskID != first.TaskID {
		t.Fatal("duplicate local render")
	}
	if _, err := svc.ChangeDramaRender(user, project.ID, ep.ID, command(initial, "start")); err == nil {
		t.Fatal("accepted a stale snapshot")
	}
	cancelled := apply(command(first, "cancel"))
	if cancelled.Status != "cancelled" || cancelled.Auto {
		t.Fatalf("cancel: %+v", cancelled)
	}
	req := command(cancelled, "start")
	retry := apply(req)
	if retry.TaskID == first.TaskID || apply(req).TaskID != retry.TaskID {
		t.Fatal("retry idempotency")
	}
	task, err := svc.repo.TaskForUser(user, retry.TaskID)
	if err != nil || task.BillingOrderID != "" || task.Type != model.TaskTypeTimelineRender || len(fake.requests) > 0 {
		t.Fatalf("not a local task: %+v, %v", task, err)
	}
	task.Status = model.TaskStatusRunning
	if err := fake.db.Model(&model.Task{}).Where("id = ?", task.ID).Update("status", task.Status).Error; err != nil {
		t.Fatal(err)
	}
	if err := newTaskWorkerCoordinator(svc).processTimelineRender(task, context.Background()); err != nil {
		t.Fatal(err)
	}
	done := query()
	if _, err := svc.ChangeDramaRender(user, project.ID, ep.ID, command(retry, "adopt")); err == nil {
		t.Fatal("a queued snapshot cannot approve a completed candidate")
	}
	if done.Status != "succeeded" || done.ResourceID == "" || !strings.Contains(done.SubtitleSRT, shot.Dialogue) {
		t.Fatalf("worker: %+v", done)
	}
	current, err := svc.repo.DramaEpisode(project.ID, ep.ID)
	if err != nil || current.FinalResourceID != "" {
		t.Fatalf("auto adoption: %+v %v", current, err)
	}
	approve := command(done, "adopt")
	if v := apply(approve); v.Status != "succeeded" || v.Revision != ep.Revision+1 {
		t.Fatalf("adopt: %+v", v)
	}
	apply(approve)
	current, err = svc.repo.DramaEpisode(project.ID, ep.ID)
	if err != nil || current.FinalResourceID != done.ResourceID || current.SubtitleSRT != done.SubtitleSRT || current.Stage != model.DramaEpisodeDone {
		t.Fatalf("final: %+v %v", current, err)
	}
	var count int64
	if err := fake.db.Model(&model.DramaTake{}).Where("owner_id = ? AND kind = ?", ep.ID, "final").Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("duplicate/missing version: %d, %v", count, err)
	}
	if err := fake.db.Model(&model.DramaSegment{}).Where("id = ?", seg.ID).Update("revision", 5).Error; err != nil {
		t.Fatal(err)
	}
	if query().Status != "stale" {
		t.Fatal("input change did not invalidate adopted candidate")
	}
}

func TestCloudAgentProductionDramaRender(t *testing.T) {
	requireFFmpegTools(t)
	s, fake := newDramaTestService(t)
	s.dataDir = t.TempDir()
	const user = "usr-drama"
	project := model.Project{ID: newID(), UserID: user, Name: "导演合成", Type: "short-drama", Status: model.ProjectStatusActive, AspectRatio: "9:16"}
	row := model.DramaProduction{ProjectID: project.ID, UserID: user, Status: model.DramaStatusRunning, Stage: model.DramaStageProduce, PlanDone: true,
		SettingsJSON: encodeDramaSettings(DramaSettings{ReviewMode: DramaReviewSample, MediaMode: DramaMediaAuto, Models: fakeDramaModels})}
	ep := model.DramaEpisode{ID: newID(), ProjectID: project.ID, Number: 1, Stage: model.DramaEpisodeRender, Revision: 2}
	clip := seedLocalVideoResource(t, s, user, 144, 256, nil)
	shot := model.DramaShot{ID: newID(), ProjectID: project.ID, EpisodeID: ep.ID, Dialogue: "开拍。", DurationMs: 1000}
	segment := model.DramaSegment{ID: newID(), ProjectID: project.ID, EpisodeID: ep.ID, VideoResourceID: clip.ID, VideoSeconds: 1, VideoStatus: model.DramaMediaReady, TailFrameResourceID: "tail"}
	for _, entry := range []any{&project, &row, &ep, &shot, &segment} {
		if err := fake.db.Create(entry).Error; err != nil {
			t.Fatal(err)
		}
	}
	a := dramaDirectorTestAction(t, s, fake.db, user, project.ID, ep.ID)
	a.Action, a.Mode = "render_read", "read"
	read, err := s.productionDramaRender(t.Context(), a)
	if err != nil || read.Version == "" || read.TaskID != "" {
		t.Fatalf("read: %+v %v", read, err)
	}
	a.Mode, a.Action, a.Version = "prepare", "render_start", read.Version
	preview, err := s.productionDramaRender(t.Context(), a)
	if err != nil || preview.TaskID != "" || preview.Version != read.Version {
		t.Fatalf("preview: %v %+v", err, preview)
	}
	exec := approveDramaDirectorTestAction(t, s, a, preview)
	stale := exec
	stale.Version = "changed"
	if _, err := s.productionDramaRender(t.Context(), stale); err == nil {
		t.Fatal("started with changed source")
	}
	started, err := s.productionDramaRender(t.Context(), exec)
	if err != nil || started.TaskID == "" || !started.Pending {
		t.Fatalf("start: %+v %v", started, err)
	}
	replay, err := s.productionDramaRender(t.Context(), exec)
	if err != nil || replay.TaskID != started.TaskID {
		t.Fatalf("lost task: %+v %v", replay, err)
	}
	exec.Binding.TaskID = started.TaskID
	task, err := s.repo.TaskForUser(user, started.TaskID)
	if err != nil || task.BillingOrderID != "" || len(fake.requests) != 0 {
		t.Fatalf("unexpected charged task: %v", err)
	}
	task.Status = model.TaskStatusRunning
	if err := fake.db.Model(&model.Task{}).Where("id = ?", task.ID).Update("status", task.Status).Error; err != nil {
		t.Fatal(err)
	}
	if err := newTaskWorkerCoordinator(s).processTimelineRender(task, t.Context()); err != nil {
		t.Fatal(err)
	}
	candidate, err := s.pollProductionDramaRender(t.Context(), exec)
	if err != nil || candidate.Pending || candidate.ReceiptRef == "" || candidate.Data.(map[string]any)["adopted"] != false {
		t.Fatalf("candidate: %+v %v", candidate, err)
	}
	a.Action, a.OperationKey, a.Version = "render_adopt", newID(), started.Version
	if _, err := s.productionDramaRender(t.Context(), a); err == nil {
		t.Fatal("unseen result accepted")
	}
	a.Version = candidate.Version
	adopt, err := s.productionDramaRender(t.Context(), a)
	if err != nil {
		t.Fatal(err)
	}
	selection := approveDramaDirectorTestAction(t, s, a, adopt)
	final, err := s.productionDramaRender(t.Context(), selection)
	if err != nil || final.ReceiptRef != candidate.ReceiptRef || final.Data.(map[string]any)["adopted"] != true {
		t.Fatalf("final: %+v %v", final, err)
	}
	if observed, err := s.pollProductionDramaRender(t.Context(), selection); err != nil || observed.ReceiptRef != candidate.ReceiptRef {
		t.Fatalf("lost adoption receipt: %+v %v", observed, err)
	}
	current, err := s.repo.DramaEpisode(project.ID, ep.ID)
	if err != nil || current.FinalResourceID != candidate.ReceiptRef || !strings.Contains(current.SubtitleSRT, shot.Dialogue) {
		t.Fatalf("missing video or captions: %v", err)
	}
}
