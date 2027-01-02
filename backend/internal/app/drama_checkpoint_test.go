package app

import (
	"errors"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestDramaBibleCheckpointSurvivesInterruptedTick(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDramaWithMedia(t, svc, DramaReviewAuto, DramaMediaManual).Project.ID
	runDramaTicks(t, svc, project, 1)
	jobs, err := svc.repo.DramaJobsByStatus(project, model.DramaJobRunning)
	if err != nil || len(jobs) != 1 || jobs[0].Kind != model.DramaJobBible || jobs[0].TaskID == "" {
		t.Fatalf("missing initial bible task: %+v %v", jobs, err)
	}
	job := jobs[0]
	// 拦在状态提交前。设定和阶段必须与作业一并回滚，原订单和任务仍可重放。
	if err := fake.db.Exec(`CREATE TRIGGER stop_bible BEFORE UPDATE OF status ON drama_jobs
		WHEN NEW.kind = 'bible' AND NEW.status = 'succeeded'
		BEGIN SELECT RAISE(ABORT, 'interrupted bible commit'); END`).Error; err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, project, 1)
	p, err := svc.repo.DramaProduction(project)
	if err != nil || p.Stage != model.DramaStageBible || p.ScheduleToken != "" {
		t.Fatalf("saved half a checkpoint: %+v %v", p, err)
	}
	casts, err := svc.repo.DramaCasts(project)
	if err != nil || len(casts) != 0 {
		t.Fatalf("cast inserts escaped the interrupted transaction: %+v %v", casts, err)
	}
	if err := fake.db.Exec("DROP TRIGGER stop_bible").Error; err != nil {
		t.Fatal(err)
	}
	// 第二次中断发生在作业完成之后、整轮进度提交之前。
	if err := fake.db.Exec(`CREATE TRIGGER stop_progress BEFORE UPDATE OF last_tick_at ON drama_productions
		BEGIN SELECT RAISE(ABORT, 'interrupted tick progress'); END`).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.tickDrama(p); err == nil || !strings.Contains(err.Error(), "interrupted tick progress") {
		t.Fatalf("expected interrupted progress commit, got %v", err)
	}
	p, err = svc.repo.DramaProduction(project)
	if err != nil || p.Stage != model.DramaStageProduce || p.BibleJSON == "" || p.ScheduleToken != "" {
		t.Fatalf("lost committed bible or leaked schedule: %+v %v", p, err)
	}
	saved, err := svc.repo.DramaJob(project, job.ID)
	if err != nil || saved.Status != model.DramaJobSucceeded || saved.TaskID != job.TaskID || !dramaAttemptRecorded(saved, job.TaskID) {
		t.Fatalf("lost original task receipt: %+v %v", saved, err)
	}
	if err := fake.db.Exec("DROP TRIGGER stop_progress").Error; err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, project, 1)
	casts, err = svc.repo.DramaCasts(project)
	if err != nil || len(casts) != 4 || fake.byKind["bible"] != 1 {
		t.Fatalf("recovery duplicated or lost generated material: casts=%+v orders=%v err=%v", casts, fake.byKind, err)
	}
}

func TestDramaBibleReconcilesPaidResultWithoutRecreatingCharacters(t *testing.T) {
	for _, missing := range []bool{false, true} {
		svc, fake := newDramaTestService(t)
		project := createTestDramaWithMedia(t, svc, DramaReviewAuto, DramaMediaManual).Project.ID
		runDramaTicks(t, svc, project, 2)
		job, err := svc.repo.LatestDramaJob(project, model.DramaJobBible, "")
		if err != nil || job.Status != model.DramaJobSucceeded {
			t.Fatalf("missing completed setup: %+v %v", job, err)
		}
		if err := fake.db.Model(&model.DramaProduction{}).Where("project_id = ?", project).
			Updates(map[string]any{"stage": model.DramaStageBible, "bible_json": ""}).Error; err != nil {
			t.Fatal(err)
		}
		if err := fake.db.Model(&model.DramaCast{}).Where("project_id = ? AND name = ?", project, "萧炎").Update("name", "手工改名").Error; err != nil {
			t.Fatal(err)
		}
		if missing {
			if err := fake.db.Model(&model.Task{}).Where("id = ?", job.TaskID).Update("input_json", "{}").Error; err != nil {
				t.Fatal(err)
			}
		}
		runDramaTicks(t, svc, project, 1)
		row, err := svc.repo.DramaProduction(project)
		if err != nil || fake.byKind["bible"] != 1 {
			t.Fatalf("paid task was resubmitted: %v %v", fake.byKind, err)
		}
		if missing {
			if row.Status != model.DramaStatusPaused || row.BibleJSON != "" || row.PauseReason == "" {
				t.Fatalf("unverified receipt must block generation: %+v", row)
			}
		} else if row.Stage != model.DramaStageProduce || row.BibleJSON == "" {
			t.Fatalf("missing recovered metadata: %+v", row)
		}
		var original int64
		if err := fake.db.Model(&model.DramaCast{}).Where("project_id = ? AND name = ?", project, "萧炎").Count(&original).Error; err != nil || original != 0 {
			t.Fatalf("recovery recreated manually renamed character: count=%d err=%v", original, err)
		}
	}
}

func TestDramaPlanningFailurePausesBeforeTickProgress(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	rejections := 0
	fake.fail = func(CreateTaskRequest) bool {
		rejections++
		return true
	}
	if err := fake.db.Exec(`CREATE TRIGGER stop_failure_progress BEFORE UPDATE OF last_tick_at ON drama_productions
		BEGIN SELECT RAISE(ABORT, 'interrupted failure progress'); END`).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.tickDrama(&model.DramaProduction{ProjectID: project}); err == nil || !strings.Contains(err.Error(), "interrupted failure progress") {
		t.Fatalf("expected interrupted progress commit, got %v", err)
	}
	if err := fake.db.Exec("DROP TRIGGER stop_failure_progress").Error; err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, project, 1)
	row, err := svc.repo.DramaProduction(project)
	if err != nil || row.Status != model.DramaStatusPaused || row.PauseReason == "" || rejections != 1 {
		t.Fatalf("planning restarted without a retry: row=%+v calls=%d err=%v", row, rejections, err)
	}
}

func TestDramaScheduleRejectsStaleOwnerAndDuplicateAdmission(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	claim := func(token string, want bool) {
		t.Helper()
		ok, err := svc.repo.ClaimDramaSchedule(project, token, time.Now().Add(time.Minute))
		if err != nil || ok != want {
			t.Fatalf("claim %q: acquired=%v want=%v err=%v", token, ok, want, err)
		}
	}
	claim("first", true)
	claim("second", false)
	row, err := svc.repo.DramaProduction(project)
	if err != nil {
		t.Fatal(err)
	}
	job := model.DramaJob{ID: newID(), ProjectID: project, Kind: model.DramaJobBible, Status: model.DramaJobQueued}
	duplicate := job
	duplicate.ID = newID()
	for _, batch := range [][]model.DramaJob{{job, duplicate}, {duplicate}} {
		if err := svc.repo.ScheduleDramaJobs(row, batch); err != nil {
			t.Fatal(err)
		}
	}
	jobs, err := svc.repo.DramaJobsByStatus(project, model.DramaJobQueued)
	if err != nil || len(jobs) != 1 || jobs[0].ID != job.ID {
		t.Fatalf("admitted duplicate jobs: %+v %v", jobs, err)
	}
	if err := fake.db.Model(&model.DramaProduction{}).Where("project_id = ?", project).UpdateColumn("schedule_until", 0).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.RenewDramaSchedule(project, "first", time.Now().Add(time.Minute)); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("renewed expired lease: %v", err)
	}
	claim("second", true)
	if err := svc.repo.ReleaseDramaSchedule(project, "first"); err != nil {
		t.Fatal(err)
	}
	claim("third", false)
	job.Status, job.TaskID, job.ScheduleToken = model.DramaJobRunning, newID(), "first"
	if err := svc.repo.BindDramaJobTask(&job, model.DramaJobQueued, ""); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("expired owner bound a task: %v", err)
	}
	row.Stage = model.DramaStageDone
	if err := svc.repo.SaveDramaProductionProgress(row, row.Status, false); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("expired owner saved progress: %v", err)
	}
	if err := svc.repo.ScheduleDramaJobs(row, []model.DramaJob{duplicate}); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("expired owner admitted work: %v", err)
	}
	job.ScheduleToken = "second"
	if err := svc.repo.BindDramaJobTask(&job, model.DramaJobQueued, ""); err != nil {
		t.Fatalf("current owner cannot bind original job: %v", err)
	}
}

func TestDramaResumeDoesNotRepurchaseUncertainPlanning(t *testing.T) {
	for _, kind := range []string{model.DramaJobBible, model.DramaJobPlan} {
		t.Run(kind, func(t *testing.T) {
			svc, fake := newDramaTestService(t)
			project := createTestDramaWithMedia(t, svc, DramaReviewAuto, DramaMediaManual).Project.ID
			if kind == model.DramaJobPlan {
				if err := svc.repo.UpdateDramaProduction(project, map[string]any{"stage": model.DramaStageProduce}); err != nil {
					t.Fatal(err)
				}
			}
			task := model.Task{ID: newID(), UserID: "usr-drama", ProjectID: project, Type: "canvas_text", Status: model.TaskStatusFailed}
			job := model.DramaJob{ID: newID(), ProjectID: project, Kind: kind, Status: model.DramaJobFailed, TaskID: task.ID, PayloadJSON: `{"start":0,"end":3}`}
			attempt := model.RouteAttempt{ID: newID(), TaskID: task.ID, DispatchState: "submission_unknown"}
			for _, row := range []any{&task, &job, &attempt} {
				if err := fake.db.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			runDramaTicks(t, svc, project, 2)
			after, err := svc.repo.DramaProduction(project)
			if err != nil || after.Status != model.DramaStatusPaused || after.PauseReason == "" || len(fake.requests) != 0 {
				t.Fatalf("resubmitted uncertain planning: project=%+v requests=%d err=%v", after, len(fake.requests), err)
			}
		})
	}
}

func TestDramaEpisodeWindowCountsRunnableScripts(t *testing.T) {
	run := dramaRun{settings: DramaSettings{MediaMode: DramaMediaManual}}
	e := model.DramaEpisode{Stage: model.DramaEpisodeScript}
	if !run.usesEpisodeWindow(&e) {
		t.Fatal("a runnable script must consume a production slot")
	}
	e.Error = "待手动重试"
	if run.usesEpisodeWindow(&e) {
		t.Fatal("terminal script failures must release their production slots")
	}
	e.Error, e.RewriteReviewRequired = "", true
	if run.usesEpisodeWindow(&e) {
		t.Fatal("pending rewrite approval must not occupy a production slot")
	}
}
