package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func timelineDispatchRun(t *testing.T, f *timelineEditFixture) *dramaRun {
	t.Helper()
	project, row, err := f.service.dramaForUser("usr-drama", f.ep.ProjectID)
	if err != nil {
		t.Fatal(err)
	}
	return &dramaRun{s: f.service, project: project, production: row, settings: parseDramaSettings(row.SettingsJSON)}
}

func timelineDispatchEpisode(t *testing.T, f *timelineEditFixture, number, count int, stage string) *timelineEditFixture {
	t.Helper()
	ep := model.DramaEpisode{ID: fmt.Sprintf("clock-%02d", number), ProjectID: f.ep.ProjectID, Number: number, Stage: stage, Revision: 1, ShotCount: count}
	if err := f.fake.db.Create(&ep).Error; err != nil {
		t.Fatal(err)
	}
	shots := make([]model.DramaShot, count)
	segments := make([]model.DramaSegment, count)
	for i := range shots {
		shots[i] = model.DramaShot{ID: newID(), ProjectID: ep.ProjectID, EpisodeID: ep.ID, Position: i, SegmentIndex: i, Scene: "车站", Action: "候车", DurationMs: 5000}
		segments[i] = model.DramaSegment{ID: newID(), ProjectID: ep.ProjectID, EpisodeID: ep.ID, SegmentIndex: i, Revision: 1}
	}
	if count > 0 {
		for _, rows := range []any{&shots, &segments} {
			if err := f.fake.db.CreateInBatches(rows, 16).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	return &timelineEditFixture{service: f.service, fake: f.fake, ep: ep, shots: shots}
}

func TestDramaTimelineBlockedPageAllowsIndependentPrompts(t *testing.T) {
	f := newTimelineEditFixture(t, DramaContinuityParallel)
	r := timelineDispatchRun(t, f)
	var episodes []model.DramaEpisode
	for number := 2; number <= 4; number++ {
		current := timelineDispatchEpisode(t, f, number, 170, model.DramaEpisodePrompts)
		current.seed(t, 1, 1, "回忆")
		current.seed(t, 1, 3, "现实")
		episodes = append(episodes, current.ep)
	}
	last := timelineDispatchEpisode(t, f, 5, 1, model.DramaEpisodePrompts)
	episodes = append(episodes, last.ep)
	reads := map[string]int{}
	if err := f.fake.db.Callback().Query().After("gorm:query").Register("test:timeline-pages", func(db *gorm.DB) {
		reads[db.Statement.Table]++
	}); err != nil {
		t.Fatal(err)
	}
	pending, err := r.planSegmentPrompts(episodes)
	if err != nil || !pending || len(r.newJobs) != 1 || r.newJobs[0].EpisodeID != last.ep.ID || r.newJobs[0].Kind != model.DramaJobSegmentPrompt {
		t.Fatalf("pending=%v jobs=%d err=%v", pending, len(r.newJobs), err)
	}
	if reads["drama_segments"] != 2 || reads["drama_story_facts"] > 4 || len(f.fake.requests) != 0 {
		t.Fatalf("expected two pages, one candidate lookup and at most one marker read per affected episode: %v, requests=%d", reads, len(f.fake.requests))
	}
}

func TestDramaTimelineBlockedWindowOnlyReleasesFullyConflictedEpisodes(t *testing.T) {
	for _, scenario := range []string{"full", "partial", "ordinary"} {
		t.Run(scenario, func(t *testing.T) {
			f := newTimelineEditFixture(t, DramaContinuityParallel)
			r := timelineDispatchRun(t, f)
			var episodes []model.DramaEpisode
			for i := range dramaEpisodeWindow {
				stage := model.DramaEpisodePrompts
				if i%2 == 1 {
					stage = model.DramaEpisodeVideo
				}
				current := timelineDispatchEpisode(t, f, i+2, 2, stage)
				if scenario != "ordinary" {
					current.seed(t, 0, 1, "回忆")
					current.seed(t, 0, 3, "现实")
					if scenario == "partial" {
						current.seed(t, 2, 3, "回到现实")
					}
				}
				episodes = append(episodes, current.ep)
			}
			last := timelineDispatchEpisode(t, f, dramaEpisodeWindow+2, 0, model.DramaEpisodeQueued)
			episodes = append(episodes, last.ep)
			if done, err := r.advancePlanEpisodes(episodes); done || err != nil {
				t.Fatalf("done=%v err=%v", done, err)
			}
			wantStage, wantCount := model.DramaEpisodeQueued, 0
			if scenario == "full" {
				wantStage, wantCount = model.DramaEpisodeScript, 1
			}
			if got := episodes[len(episodes)-1].Stage; got != wantStage || len(r.newJobs) != wantCount || len(f.fake.requests) != 0 {
				t.Fatalf("next stage=%s want=%s jobs=%d requests=%d", got, wantStage, len(r.newJobs), len(f.fake.requests))
			}
		})
	}
}

func timelinePromptOrder(t *testing.T, f *timelineEditFixture, seg model.DramaSegment) (*model.DramaJob, *model.Task, *model.BillingOrder) {
	t.Helper()
	run := timelineDispatchRun(t, f)
	job := &model.DramaJob{ID: newID(), ProjectID: f.ep.ProjectID, EpisodeID: f.ep.ID, ShotID: seg.ID,
		Kind: model.DramaJobSegmentPrompt, Status: model.DramaJobQueued, PayloadJSON: encodeDramaRevision(seg.Revision)}
	if err := f.service.repo.CreateDramaJobs([]model.DramaJob{*job}); err != nil {
		t.Fatal(err)
	}
	task, order := dramaGuardOrder(job.ProjectID, 10)
	if err := f.fake.db.Create(&model.CreditAccount{UserID: task.UserID, AvailableMicrocredits: 100}).Error; err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(map[string]any{"metadata": run.metadata(job)})
	if err != nil {
		t.Fatal(err)
	}
	task.InputJSON = string(raw)
	return job, task, order
}

func TestDramaTimelineGatesInheritedShotsBeforeCharging(t *testing.T) {
	f := newTimelineEditFixture(t, DramaContinuityParallel)
	f.seed(t, 2, 1, "回忆")
	f.seed(t, 2, 3, "现实")
	f.seed(t, 4, 3, "返回现实")
	segments := f.addMedia(t)
	r := timelineDispatchRun(t, f)
	r.settings.KeyframeFirst = true
	if err := f.fake.db.Model(&f.ep).Update("stage", model.DramaEpisodeVideo).Error; err != nil {
		t.Fatal(err)
	}
	for i, seg := range segments {
		want := i == 1 || i == 2
		if blocked, err := r.timelineSegmentBlocked(seg); err != nil || blocked != want {
			t.Fatalf("segment %d blocked=%v want=%v err=%v", i, blocked, want, err)
		}
	}
	seg := segments[2]
	job := model.DramaJob{ID: newID(), ProjectID: seg.ProjectID, EpisodeID: seg.EpisodeID, ShotID: seg.ID, Status: model.DramaJobQueued, RunWhilePaused: true, PayloadJSON: encodeDramaRevision(seg.Revision)}
	if err := f.service.repo.UpdateDramaSegmentFields(seg.ID, map[string]any{"video_status": model.DramaMediaQueued}); err != nil {
		t.Fatal(err)
	}
	job.Kind = model.DramaJobSegmentVideo
	if _, _, err := r.submit(&job); !errors.Is(err, errDramaVideoWaiting) {
		t.Fatalf("keyframe/video did not wait for conflict: %v", err)
	}
	job.Kind = model.DramaJobSegmentPrompt
	if err := f.service.repo.UpdateDramaSegmentFields(seg.ID, map[string]any{"prompt_status": ""}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := r.submit(&job); !errors.Is(err, errDramaVideoWaiting) {
		t.Fatalf("prompt did not wait for conflict: %v", err)
	}
	if len(f.fake.requests) != 0 {
		t.Fatalf("ambiguous segment sent %d requests", len(f.fake.requests))
	}
}

func TestDramaTimelineRechecksOrderAndCondensation(t *testing.T) {
	f := newTimelineEditFixture(t, DramaContinuityParallel)
	seg := f.addMedia(t)[2]
	job, task, order := timelinePromptOrder(t, f, seg)
	// 在请求准备之后、数据库事务之前出现的新时序，即使未递增段版本也应拒绝。
	f.seed(t, 2, 1, "回忆")
	if _, err := f.service.persistDramaTask(job, task, order); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("stale dispatch was not rejected: %v", err)
	}
	assertDramaGuardRejected(t, f.service, task, order)
	r := timelineDispatchRun(t, f)
	snapshot, err := f.service.loadDramaStorySnapshot(seg.ProjectID, seg.EpisodeID)
	if err != nil {
		t.Fatal(err)
	}
	payload := dramaRevisionPayload{Revision: seg.Revision, MaxChars: 55, Seconds: 5}
	if err = r.prepareDramaTimeline(job, &payload, snapshot, f.shots[2:3]); err != nil || payload.TimelineDigest == "" {
		t.Fatalf("missing inherited timeline: %v", err)
	}
	raw, _ := json.Marshal(payload)
	job.PayloadJSON = string(raw)
	if err := verifyDramaJobTimeline(f.service.repo, job); err != nil {
		t.Fatalf("valid proof rejected: %v", err)
	}
	f.seed(t, 2, 3, "现实")
	for _, n := range []int{1, 80} {
		raw, _ := json.Marshal(map[string]string{"text": strings.Repeat("仍在现实", n)})
		var issue *dramaResultIssue
		if err := r.applySegmentPrompt(job, &model.Task{ResultJSON: string(raw)}); !errors.As(err, &issue) {
			t.Fatalf("late text or follow-up was not stopped: %v", err)
		}
	}
	current, err := f.service.repo.DramaSegment(job.ProjectID, seg.ID)
	if err != nil || current.VideoPrompt != seg.VideoPrompt || len(f.fake.requests) != 0 {
		t.Fatalf("stale result changed prompt or purchased condensation: %+v %v", current, err)
	}
}

func TestDramaTimelineCancelsOnlyUnsentOrder(t *testing.T) {
	for _, phase := range []string{"queued", "claimed", "unknown", "accepted", "poll", "recover"} {
		t.Run(phase, func(t *testing.T) {
			f := newTimelineEditFixture(t, DramaContinuityParallel)
			seg := f.addMedia(t)[2]
			job, task, order := timelinePromptOrder(t, f, seg)
			if _, err := f.service.persistDramaTask(job, task, order); err != nil {
				t.Fatal(err)
			}
			var err error
			switch phase {
			case "claimed":
				_, err = f.service.repo.ClaimNextTask("worker", time.Minute)
			case "unknown":
				err = f.fake.db.Create(&[]model.RouteAttempt{
					{ID: newID(), TaskID: task.ID, RouteRun: 1, AttemptNumber: 1, DispatchState: "submission_unknown"},
					{ID: newID(), TaskID: task.ID, RouteRun: 2, AttemptNumber: 1, DispatchState: "not_sent"},
				}).Error
			case "accepted":
				err = f.fake.db.Model(task).Update("provider_request_id", "accepted").Error
			case "poll":
				err = f.fake.db.Create(&model.ApiCallLog{ID: newID(), UserID: task.UserID, TaskID: task.ID, RequestKind: "poll"}).Error
			case "recover":
				err = f.fake.db.Model(task).Update("media_recovery_json", "recover").Error
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.service.WriteDramaStoryFact(task.UserID, job.ProjectID, "", f.req(2, 3, "次日")); err != nil {
				t.Fatal(err)
			}
			stored, err := f.service.repo.Task(task.ID)
			if err != nil {
				t.Fatal(err)
			}
			bill, err := f.service.repo.BillingOrder(order.ID)
			if err != nil {
				t.Fatal(err)
			}
			updated, err := f.service.repo.DramaJob(job.ProjectID, job.ID)
			if err != nil {
				t.Fatal(err)
			}
			if phase == "queued" {
				if stored.Status != model.TaskStatusCancelled || updated.Status != model.DramaJobCanceled || bill.Status != model.BillingStatusRefunded || bill.RefundedAmountMicrocredits != 10 {
					t.Fatalf("unsent claim not released: task=%s job=%s bill=%s refund=%d", stored.Status, updated.Status, bill.Status, bill.RefundedAmountMicrocredits)
				}
			} else if stored.Status == model.TaskStatusCancelled || updated.Status != model.DramaJobRunning || bill.Status != model.BillingStatusReserved {
				t.Fatalf("occupied claim was cancelled: task=%s job=%s bill=%s", stored.Status, updated.Status, bill.Status)
			}
			if len(f.fake.requests) != 0 {
				t.Fatal("timeline edit issued a new model request")
			}
		})
	}
}
