package app

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/protocol"
)

func TestDramaSubmissionGuardPrioritizesReceiptsAndBilling(t *testing.T) {
	svc, upstream := newDramaTestService(t)
	task := model.Task{ID: newID(), UserID: "usr-drama", Status: model.TaskStatusFailed, Error: "HTTP 503 timeout"}
	check := func(want bool) {
		t.Helper()
		if held, err := dramaSubmissionHeld(svc.repo, &task); err != nil || held != want {
			t.Fatalf("submission held=%v want %v err=%v", held, want, err)
		}
	}
	check(true) // 仅展示错误，没有提交回执。
	attempt := model.RouteAttempt{ID: newID(), TaskID: task.ID, RouteRun: 1, AttemptNumber: 1, DispatchState: "submission_unknown"}
	if err := upstream.db.Create(&attempt).Error; err != nil {
		t.Fatal(err)
	}
	recordTaskDiagnostic(&task, "execution", "preparation_failed", "not_submitted", "correct_input", nil)
	check(true)
	if err := upstream.db.Model(&attempt).Update("dispatch_state", "rejected_no_job").Error; err != nil {
		t.Fatal(err)
	}
	check(false)
	task.BillingOrderID = newID()
	bill := model.BillingOrder{ID: task.BillingOrderID, TaskID: task.ID, UserID: task.UserID, IdempotencyKey: task.ID, Status: model.BillingStatusUncertain}
	if err := upstream.db.Create(&bill).Error; err != nil {
		t.Fatal(err)
	}
	check(true)
}

func TestDramaDeletedSegmentArchivesBoundVideoOnlyOnceWithoutDuration(t *testing.T) {
	svc, upstream := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project
	run := dramaRun{s: svc, project: &project}
	job := model.DramaJob{ID: newID(), ProjectID: project.ID, EpisodeID: newID(), ShotID: newID(), TaskID: newID(), Kind: model.DramaJobSegmentVideo, PayloadJSON: encodeDramaRevision(1)}
	resourceID := upstream.resource(project.UserID, "video", "video/mp4")
	task := model.Task{ID: job.TaskID, UserID: project.UserID, ProjectID: project.ID, Type: "canvas_video", Status: model.TaskStatusSucceeded, ResultJSON: `{"resourceId":"` + resourceID + `"}`}
	for _, mismatch := range []string{"task", "project", "user"} {
		other := task
		switch mismatch {
		case "task":
			other.ID = newID()
		case "project":
			other.ProjectID = newID()
		case "user":
			other.UserID = newID()
		}
		var issue *dramaResultIssue
		if err := run.applySegmentVideo(&job, &other); !errors.As(err, &issue) {
			t.Fatalf("%s mismatch was not rejected: %v", mismatch, err)
		}
	}
	for range 2 {
		if err := run.applySegmentVideo(&job, &task); err != nil {
			t.Fatal(err)
		}
	}
	takes, err := svc.repo.DramaTakes(project.ID, job.ShotID, "video", 10)
	if err != nil || len(takes) != 1 || takes[0].TaskID != task.ID || takes[0].ResourceID != resourceID {
		t.Fatalf("bound video must survive exactly once: %+v %v", takes, err)
	}
}

func TestDramaManualRetryKeepsUncertainTextAndRejectsMissingTask(t *testing.T) {
	svc, upstream := newDramaTestService(t)
	summary := createBatchStoryboard(t, svc, "镜号,时长,动作\n01,4,候雨", DramaMediaManual)
	projectID, episodeID := summary.Project.ID, summary.Episodes[0].ID
	runDramaTicks(t, svc, projectID, 5)
	rows, err := svc.repo.DramaSegments(episodeID)
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected one segment: %+v %v", rows, err)
	}
	seg := rows[0]
	job := model.DramaJob{ID: newID(), ProjectID: projectID, EpisodeID: episodeID, ShotID: seg.ID, Kind: model.DramaJobSegmentPrompt, Status: model.DramaJobFailed, TaskID: newID(), PayloadJSON: encodeDramaRevision(seg.Revision)}
	if err := upstream.db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.UpdateDramaSegmentFields(seg.ID, map[string]any{"prompt_status": model.DramaMediaFailed, "prompt_error": "待核对"}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetryFailedDrama("usr-drama", projectID, "all"); err == nil {
		t.Fatal("missing original text task must not result in a new submission")
	}
	task := model.Task{ID: job.TaskID, UserID: "usr-drama", ProjectID: projectID, Type: "canvas_text", Status: model.TaskStatusFailed}
	recordTaskDiagnostic(&task, "execution", "provider_execution_failed", "unknown", "reconcile_submission", nil)
	if err := upstream.db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	result, err := svc.RetryFailedDrama("usr-drama", projectID, "all")
	if err != nil || result["held"] != 1 {
		t.Fatalf("held=%v err=%v", result, err)
	}
	current, err := svc.repo.DramaSegment(projectID, seg.ID)
	if err != nil || current.PromptStatus != model.DramaMediaFailed || current.PromptError != "待核对" {
		t.Fatalf("uncertain prompt was reset: %+v %v", current, err)
	}
}

func TestDramaOpeningKeyframeResumesWithoutAnotherImage(t *testing.T) {
	for _, test := range []struct {
		outcome string
		videos  int
	}{
		{"failed", 1}, {"empty", 1}, {"ready", 1}, {"retry-video", 2}, {"cancelled", 0}, {"unknown", 0},
	} {
		t.Run(test.outcome, func(t *testing.T) {
			svc, upstream := newDramaTestService(t)
			summary, err := svc.CreateDrama("usr-drama", CreateDramaRequest{
				Name: "起幅测试", SourceFormat: model.DramaSourceStoryboard, Start: true,
				Settings: DramaSettings{Models: fakeDramaModels, MediaMode: DramaMediaAuto, ReviewMode: DramaReviewAuto, VideoContinuity: DramaContinuityParallel, Passthrough: true, KeyframeFirst: true},
				Chapters: []DramaChapterInput{{Title: "第1集", Text: "镜号,时长,动作\n01,4,街道亮灯"}},
			})
			if err != nil {
				t.Fatal(err)
			}
			projectID := summary.Project.ID
			frames := 0
			svc.dramaTaskHook = func(user string, req CreateTaskRequest, timeline *renderProject) (*model.Task, error) {
				task, err := upstream.submit(user, req, timeline)
				if err == nil && test.outcome == "retry-video" && req.Type == "canvas_video" && upstream.byKind["video"] == 1 {
					task.Status, task.ResultJSON = model.TaskStatusFailed, ""
					recordTaskDiagnostic(task, "preparation", "preparation_failed", "not_submitted", "correct_input", nil)
					return task, upstream.db.Save(task).Error
				}
				metadata, _ := req.Input["metadata"].(map[string]any)
				if err != nil || metadata["dramaKeyframe"] != true {
					return task, err
				}
				frames++
				switch test.outcome {
				case "ready", "retry-video":
					return task, nil
				case "failed":
					task.Status = model.TaskStatusFailed
					recordTaskDiagnostic(task, "execution", "preparation_failed", "not_submitted", "correct_input", nil)
				case "cancelled":
					task.Status = model.TaskStatusCancelled
				case "unknown":
					task.Status = model.TaskStatusFailed
					recordTaskDiagnostic(task, "execution", "provider_execution_failed", "unknown", "reconcile_submission", nil)
				}
				task.ResultJSON = ""
				return task, upstream.db.Save(task).Error
			}
			// 每轮从库里重新读取作业和制作状态，不能依赖上一次 tick 的内存标记。
			runDramaTicks(t, svc, projectID, 12)
			if test.videos == 0 || test.outcome == "retry-video" {
				if _, err := svc.RetryFailedDrama("usr-drama", projectID, "videos"); err != nil {
					t.Fatal(err)
				}
				runDramaTicks(t, svc, projectID, 3)
			}
			if frames != 1 || upstream.byKind["video"] != test.videos {
				t.Fatalf("opening images=%d videos=%d, want 1 and %d", frames, upstream.byKind["video"], test.videos)
			}
			job, err := svc.repo.LatestDramaJob(projectID, model.DramaJobSegmentVideo, summary.Episodes[0].ID)
			if err != nil {
				t.Fatal(err)
			}
			var payload dramaRevisionPayload
			if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
				t.Fatal(err)
			}
			if test.videos == 0 && job.Status != model.DramaJobFailed {
				t.Fatalf("expected the original task to be held, got %+v", job)
			}
			skipped := test.outcome == "failed" || test.outcome == "empty"
			if test.videos > 0 && (job.Status != model.DramaJobSucceeded || payload.KeyframePending || payload.KeyframeSkipped != skipped || (payload.KeyframeResourceID == "") != skipped) {
				t.Fatalf("opening decision lost: job=%+v payload=%+v", job, payload)
			}
		})
	}
}

func TestDramaOpeningKeyframeReservesFirstSlotOnlyAtSceneStart(t *testing.T) {
	svc, fake := newDramaTestService(t)
	video := dramaVideoFixture()
	video.References.MaxImages = 1
	setDramaVideoCapability(t, svc, fake, video)
	settings := DramaSettings{Models: fakeDramaModels, VideoContinuity: DramaContinuityParallel, KeyframeFirst: true}
	settings.AspectRatio = "9:16"
	frame := fake.resource("usr-drama", "image", "image/png")
	cast := model.DramaCast{ID: "actor", Name: "主角", Kind: "character", ImageStatus: model.DramaMediaReady, ImageResourceID: fake.resource("usr-drama", "image", "image/png")}
	casts := map[string]model.DramaCast{cast.ID: cast}
	prep := dramaSegmentPreparation{videoProfile: svc.dramaVideoProfile, resource: svc.repo.Resource, speakerIndex: dramaSpeakerIndex(casts), keyframeResourceID: frame}
	draft := dramaSegmentDraft{view: DramaSegmentView{DurationMs: 5000}}
	draft.view.Request.References = []DramaSegmentReference{{CastID: cast.ID, Label: "参考图1", Name: cast.Name}}
	segment := model.DramaSegment{VideoPrompt: "街道亮灯"}
	request, refs, _, err := prep.prepare(settings, draft, segment, nil, casts)
	if err != nil || len(refs) != 1 || request.ReferenceCapacity != 0 || request.FirstFrameResourceID != frame || request.References[0].Sent {
		t.Fatalf("first frame must occupy the only slot: request=%+v refs=%v err=%v", request, refs, err)
	}
	segment.VideoPrompt = "参考图1中的人物走出房间"
	if _, _, _, err := prep.prepare(settings, draft, segment, nil, casts); err == nil {
		t.Fatal("accepted a prompt naming an image that cannot be sent")
	}
	draft.input.Index = 1
	request, refs, _, err = prep.prepare(settings, draft, segment, nil, casts)
	if err != nil || request.FirstFrameResourceID != "" || len(refs) != 1 || !request.References[0].Sent {
		t.Fatalf("parallel same-scene segment should use the actor image: %+v %v", request, err)
	}
}

func TestDramaReprocessCannotBuyVideoOnFirstQCFailure(t *testing.T) {
	for _, mode := range []string{"reprocess", "bulk"} {
		t.Run(mode, func(t *testing.T) {
			svc, upstream := newDramaTestService(t)
			svc.dramaTailFrameHook = func(string, string, int64) (string, error) { return "", errors.New("视频读取失败") }
			summary := createBatchStoryboard(t, svc, "镜号,时长,动作\n01,4,街道亮灯", DramaMediaAuto)
			projectID, episodeID := summary.Project.ID, summary.Episodes[0].ID
			runDramaTicks(t, svc, projectID, 8)
			checks := 0
			svc.dramaTailFrameHook = func(string, string, int64) (string, error) {
				checks++
				return "", &dramaVideoQCIssue{message: "画面全黑"}
			}
			var err error
			if mode == "bulk" {
				_, err = svc.RetryFailedDrama("usr-drama", projectID, "videos")
			} else {
				_, err = svc.ReprocessDramaSegmentVideo("usr-drama", projectID, episodeID, 0)
			}
			if err != nil {
				t.Fatal(err)
			}
			runDramaTicks(t, svc, projectID, 8)
			job, err := svc.repo.LatestDramaJob(projectID, model.DramaJobSegmentVideo, episodeID)
			if err != nil || checks != 1 || upstream.byKind["video"] != 1 || job.Status != model.DramaJobFailed {
				t.Fatalf("phase=%s job=%+v checks=%d calls=%v err=%v", mode, job, checks, upstream.byKind, err)
			}
			var payload dramaRevisionPayload
			if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil || !payload.ReplayOnly || payload.QCRetries != 0 {
				t.Fatalf("recovery scope lost: %+v %v", payload, err)
			}
		})
	}
}

func TestDramaRetryOldVideoKeepsOldTakeWithoutPhantomRunningJob(t *testing.T) {
	svc, upstream := newDramaTestService(t)
	summary := createBatchStoryboard(t, svc, "镜号,时长,动作\n01,4,候雨\n02,4,等船\n03,4,登船", DramaMediaAuto)
	projectID, episodeID := summary.Project.ID, summary.Episodes[0].ID
	runDramaTicks(t, svc, projectID, 10)
	before, err := svc.repo.DramaSegments(episodeID)
	if err != nil || len(before) != 3 {
		t.Fatalf("initial segments: %+v %v", before, err)
	}
	for _, seg := range before {
		if seg.VideoStatus != model.DramaMediaReady || seg.VideoResourceID == "" {
			t.Fatalf("expected an old paid video: %+v", seg)
		}
	}
	if _, err := svc.repo.RequestDramaSegmentWork(projectID, episodeID, []int{0, 1, 2}, model.DramaJobSegmentVideo, nil); err != nil {
		t.Fatal(err)
	}
	svc.dramaTaskHook = func(user string, req CreateTaskRequest, timeline *renderProject) (*model.Task, error) {
		task, err := upstream.submit(user, req, timeline)
		if err != nil || req.Type != "canvas_video" {
			return task, err
		}
		task.Status, task.ResultJSON, task.Error = model.TaskStatusFailed, "", "生成失败"
		switch req.Input["metadata"].(map[string]any)["shotId"] {
		case before[1].ID:
			recordTaskDiagnostic(task, "execution", "provider_execution_failed", "unknown", "reconcile_submission", nil)
		case before[2].ID:
			task.Status = model.TaskStatusCancelled
		default:
			recordTaskDiagnostic(task, "execution", "preparation_failed", "not_submitted", "correct_input", nil)
		}
		return task, upstream.db.Save(task).Error
	}
	runDramaTicks(t, svc, projectID, 8)
	svc.dramaTaskHook = upstream.submit
	retry, err := svc.RetryFailedDrama("usr-drama", projectID, "videos")
	if err != nil || retry["segments"] != 1 {
		t.Fatalf("unexpected retry count: %+v %v", retry, err)
	}
	after, err := svc.repo.DramaSegments(episodeID)
	if err != nil || len(after) != 3 {
		t.Fatalf("retried segments: %+v %v", after, err)
	}
	for i, seg := range after {
		want := model.DramaMediaFailed
		if i == 0 {
			want = model.DramaMediaQueued
		}
		if seg.VideoStatus != want || seg.VideoResourceID != before[i].VideoResourceID {
			t.Fatalf("wrong slot after retry: %+v want status=%s old=%s", seg, want, before[i].VideoResourceID)
		}
	}
	runDramaTicks(t, svc, projectID, 8)
	current, err := svc.repo.DramaSegment(projectID, before[0].ID)
	if err != nil || current.VideoStatus != model.DramaMediaReady || current.VideoResourceID == before[0].VideoResourceID || upstream.byKind["video"] != 7 {
		t.Fatalf("only the retryable slot should buy another take: %+v calls=%v err=%v", current, upstream.byKind, err)
	}
}

func TestDramaSelectedRetryRestoresOriginalDownloadAndHoldsUnknown(t *testing.T) {
	svc, upstream := newDramaTestService(t)
	svc.dataDir = t.TempDir()
	summary := createBatchStoryboard(t, svc, "镜号,时长,动作\n01,4,候雨\n02,4,等船\n03,4,登船", DramaMediaManual)
	projectID, episodeID := summary.Project.ID, summary.Episodes[0].ID
	runDramaTicks(t, svc, projectID, 5)
	segments, err := svc.repo.DramaSegments(episodeID)
	if err != nil || len(segments) != 3 {
		t.Fatalf("expected three ready prompts: %+v %v", segments, err)
	}
	checkpoint, err := json.Marshal(mediaCheckpoint{Mode: "video", StartedAt: time.Now(), Items: []mediaCheckpointItem{{Reference: protocol.MediaReference{URL: "https://example.invalid/video"}}}})
	if err != nil {
		t.Fatal(err)
	}
	secret, err := svc.encryptSettingSecret(string(checkpoint))
	if err != nil {
		t.Fatal(err)
	}
	run := dramaRun{project: &model.Project{ID: projectID}}
	var downloadID string
	for i, segment := range segments[:2] {
		job := model.DramaJob{ID: newID(), ProjectID: projectID, EpisodeID: episodeID, ShotID: segment.ID, Kind: model.DramaJobSegmentVideo, Status: model.DramaJobFailed, TaskID: newID(), PayloadJSON: encodeDramaRevision(segment.Revision)}
		input, err := json.Marshal(map[string]any{"metadata": run.metadata(&job)})
		if err != nil {
			t.Fatal(err)
		}
		task := model.Task{ID: job.TaskID, UserID: "usr-drama", ProjectID: projectID, Type: "canvas_video", Status: model.TaskStatusFailed, InputJSON: string(input)}
		if i == 0 {
			downloadID = task.ID
			task.MediaRecoveryJSON = secret
			recordTaskDiagnostic(&task, "result_persistence", "result_persistence_failed", "accepted", "recover_result", nil)
		} else {
			recordTaskDiagnostic(&task, "execution", "provider_execution_failed", "unknown", "reconcile_submission", nil)
		}
		if err := upstream.db.Create(&job).Error; err != nil {
			t.Fatal(err)
		}
		if err := upstream.db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
		if err := svc.repo.UpdateDramaSegmentFields(segment.ID, map[string]any{"video_status": model.DramaMediaFailed}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := svc.GenerateDramaSegments("usr-drama", projectID, episodeID, GenerateDramaSegmentsRequest{Segments: []int{1}, OnlySelected: true}); err == nil {
		t.Fatal("an uncertain submission must not be silently replaced")
	}
	result, err := svc.GenerateDramaSegments("usr-drama", projectID, episodeID, GenerateDramaSegmentsRequest{Segments: []int{0, 1, 2}, OnlySelected: true})
	if err != nil || result["queued"] != 1 || result["recovered"] != 1 || result["held"] != 1 {
		t.Fatalf("unexpected retry split: %+v %v", result, err)
	}
	restored, err := svc.repo.Task(downloadID)
	if err != nil || restored.Status != model.TaskStatusQueued {
		t.Fatalf("original download was not restored: %+v %v", restored, err)
	}
	saved, err := svc.repo.DramaSegments(episodeID)
	if err != nil || len(saved) != 3 || saved[0].Revision != segments[0].Revision || saved[0].VideoStatus != model.DramaMediaRunning || saved[1].VideoStatus != model.DramaMediaFailed || saved[2].VideoStatus != model.DramaMediaQueued {
		t.Fatalf("wrong retry targets: %+v %v", saved, err)
	}
	runDramaTicks(t, svc, projectID, 6)
	if upstream.byKind["video"] != 1 {
		t.Fatalf("expected only the independent third segment to buy a video: %+v", upstream.byKind)
	}
}
