package repository

import (
	"errors"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

func TestAgentWorkerClaimRetriesSQLiteSnapshotOnce(t *testing.T) {
	a, b := agentLifecycleRepositories(t, "sqlite")
	if err := a.db.AutoMigrate(&model.RouteAttempt{}, &model.IDSequence{}); err != nil {
		t.Fatal(err)
	}
	queued := model.Task{ID: "claim-wal", UserID: "u", AgentRunID: "run", Operation: "cloud_agent_step", Status: model.TaskStatusQueued}
	if err := a.db.Create(&queued).Error; err != nil {
		t.Fatal(err)
	}
	writes := 0
	if err := a.db.Callback().Update().Before("gorm:update").Register("p2:concurrent-writer", func(tx *gorm.DB) {
		if tx.Statement.Table != "tasks" {
			return
		}
		writes++
		if writes == 1 {
			if err := b.db.Exec("UPDATE tasks SET progress = 1 WHERE id = ?", queued.ID).Error; err != nil {
				tx.AddError(err)
			}
		}
	}); err != nil {
		t.Fatal(err)
	}
	task, err := a.ClaimNextTask("worker", time.Minute)
	if err != nil || task == nil || task.Attempts != 1 || task.LeaseOwner != "worker" || writes != 2 {
		t.Fatalf("writes=%d claim=%v err=%v", writes, task != nil, err)
	}
	if duplicate, err := b.ClaimNextTask("other", time.Minute); err != nil || duplicate != nil {
		t.Fatalf("duplicate=%v err=%v", duplicate != nil, err)
	}
}

func TestAgentWorkerProviderReceiptFencing(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			a, b := agentLifecycleRepositories(t, driver)
			if err := a.db.AutoMigrate(&model.RouteAttempt{}, &model.BillingOrder{}, &model.IDSequence{}, &model.ApiCallLog{}); err != nil {
				t.Fatal(err)
			}
			queued := model.Task{ID: "p2-route", UserID: "u", AgentRunID: "run", Operation: "cloud_agent_step", Status: model.TaskStatusQueued, BillingOrderID: "bill"}
			if err := a.db.Create(&queued).Error; err != nil {
				t.Fatal(err)
			}
			if err := a.db.Create(&model.BillingOrder{ID: "bill", TaskID: queued.ID, UserID: "u", Status: model.BillingStatusReserved}).Error; err != nil {
				t.Fatal(err)
			}
			claim := func(r *Repository, owner string) *model.Task {
				if err := r.db.Model(&queued).Update("lease_expires_at", time.Now().Add(-time.Second)).Error; err != nil {
					t.Fatal(err)
				}
				got, err := r.ClaimNextTask(owner, time.Minute)
				if err != nil || got == nil {
					t.Fatalf("claim %s: %v", owner, err)
				}
				return got
			}
			old := claim(a, "a")
			attempt, err := a.LatestRouteAttempt(old.ID)
			if err != nil {
				t.Fatal(err)
			}
			live := claim(b, "b")
			if err := a.DispatchTaskRoute(old, attempt); !errors.Is(err, ErrTaskLeaseLost) {
				t.Fatalf("stale dispatch: %v", err)
			}
			if err := b.DispatchTaskRoute(live, attempt); err != nil {
				t.Fatal(err)
			}
			if err := b.CheckProviderDispatch(live, attempt.ID); err != nil {
				t.Fatalf("active create blocked: %v", err)
			}
			if err := b.DispatchTaskRoute(live, attempt); !errors.Is(err, ErrCreationConflict) {
				t.Fatalf("second dispatch: %v", err)
			}
			recovery := claim(a, "c")
			if err := b.CheckProviderDispatch(live, attempt.ID); !errors.Is(err, ErrTaskLeaseLost) {
				t.Fatalf("expired owner could create: %v", err)
			}
			if err := b.RecordTaskProviderReceipt(live, attempt.ID, "job1", "accepted", nil); !errors.Is(err, ErrTaskLeaseLost) {
				t.Fatalf("late receipt: %v", err)
			}
			saved, err := a.LatestRouteAttempt(live.ID)
			if err != nil || saved.DispatchState != "accepted" || saved.ProviderRequestID != "job1" {
				t.Fatalf("lost original receipt: %+v %v", saved, err)
			}
			if id, err := a.CurrentTaskProviderReceipt(recovery); err != nil || id != "job1" {
				t.Fatalf("attempt receipt not recoverable: %q %v", id, err)
			}
			if err := b.UpdateClaimedProviderProgress(live, 88); err != nil {
				t.Fatal(err)
			}
			loaded, err := a.Task(live.ID)
			if err != nil || loaded.ProviderRequestID != "" || loaded.LeaseOwner != "c" || loaded.Progress == 88 {
				t.Fatalf("stale task write %v / %v", loaded, err)
			}
			if err := a.RecordTaskProviderReceipt(recovery, attempt.ID, "job1", "accepted", nil); err != nil {
				t.Fatal(err)
			}
			recovery.ProviderRequestID = "job1"
			if err := a.DispatchTaskRoute(recovery, saved); err != nil {
				t.Fatal(err)
			}
			if err := a.RecordTaskProviderReceipt(recovery, attempt.ID, "job1", "poll", nil); err != nil {
				t.Fatal(err)
			}
			if err := b.RecordTaskProviderReceipt(live, attempt.ID, "job2", "accepted", nil); err == nil {
				t.Fatal("conflicting provider ID accepted")
			}
			if err := a.BindTaskCancellationReceipt(recovery); err != nil {
				t.Fatal(err)
			}
			loaded, order, err := a.TaskWithBillingForUser("u", queued.ID)
			if err != nil || loaded.PollStage != "poll" || loaded.ProviderRequestID != "job1" || order == nil || order.ProviderRequestID != "job1" {
				t.Fatalf("poll state lost: %v", err)
			}
			saved.Status = "succeeded"
			if err := a.FinishTaskRoute(recovery, saved); err != nil {
				t.Fatal(err)
			}
			saved.Status, saved.DispatchState = "failed", "submission_unknown"
			if err := b.FinishTaskRoute(live, saved); !errors.Is(err, ErrTaskLeaseLost) {
				t.Fatalf("stale owner finished: %v", err)
			}
			if err := a.SaveRouteAttempt(saved); !errors.Is(err, ErrTaskStateConflict) {
				t.Fatalf("stale status overwrote accepted: %v", err)
			}
			if err := a.db.Model(&queued).Updates(map[string]any{"route_run": 1, "provider_request_id": "", "poll_stage": ""}).Error; err != nil {
				t.Fatal(err)
			}
			if err := a.RecordTaskProviderReceipt(recovery, attempt.ID, "job1", "poll", nil); !errors.Is(err, ErrTaskLeaseLost) {
				t.Fatalf("old generation updated task: %v", err)
			}
			if err := a.BindTaskCancellationReceipt(recovery); !errors.Is(err, ErrTaskStateConflict) {
				t.Fatalf("old cancellation leaked: %v", err)
			}
			loaded, err = a.Task(queued.ID)
			if err != nil || loaded.RouteRun != 1 || loaded.ProviderRequestID != "" || loaded.PollStage != "" {
				t.Fatalf("new route changed: %v", err)
			}
			for _, entry := range []model.ApiCallLog{
				{ID: "first", UserID: "u", TaskID: loaded.ID, BillingOrderID: "old", RequestKind: "create", ProviderRequestID: "old"},
				{ID: "second", UserID: "other", TaskID: loaded.ID, BillingOrderID: "bill", RequestKind: "create", ProviderRequestID: "foreign"},
			} {
				if err := a.db.Create(&entry).Error; err != nil {
					t.Fatal(err)
				}
			}
			if id, err := a.CurrentTaskProviderReceipt(loaded); err != nil || id != "" {
				t.Fatalf("bound the wrong user or previous order: %q %v", id, err)
			}
			if err := a.db.Create(&model.ApiCallLog{ID: "live", UserID: "u", TaskID: loaded.ID, BillingOrderID: "bill", RequestKind: "create", ProviderRequestID: "current"}).Error; err != nil {
				t.Fatal(err)
			}
			if id, err := a.CurrentTaskProviderReceipt(loaded); err != nil || id != "current" {
				t.Fatalf("lost original order log: %q %v", id, err)
			}
		})
	}
}

func TestTaskLeaseFencesExpiredAndReclaimedWriters(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Task{}, &model.TaskResourceReference{}, &model.Result{}, &model.RouteAttempt{}, &model.IDSequence{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Task{ID: "task", UserID: "user", Status: model.TaskStatusQueued}).Error; err != nil {
		t.Fatal(err)
	}
	repo := New(db)
	old, err := repo.ClaimNextTask("worker:attempt-a", time.Minute)
	if err != nil || old == nil {
		t.Fatalf("claim: %v %v", old, err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", old.ID).Update("lease_expires_at", time.Now().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	if err := repo.RenewTaskLease(old.ID, old.LeaseOwner, time.Minute); err == nil {
		t.Fatal("expired owner resurrected")
	}
	if err := repo.DeferRunningTaskForProviderPoll(old.ID, old.LeaseOwner, "poll", time.Minute); !errors.Is(err, ErrTaskStateConflict) {
		t.Fatalf("expired owner deferred task: %v", err)
	}
	current, err := repo.ClaimNextTask("worker:attempt-b", time.Minute)
	if err != nil || current == nil {
		t.Fatalf("reclaim: %v %v", current, err)
	}
	for _, owner := range []string{old.LeaseOwner, ""} {
		if err := repo.UpdateTaskProgressForLease(old.ID, owner, "stale", 90); !errors.Is(err, ErrTaskStateConflict) {
			t.Fatalf("stale progress: %v", err)
		}
		updated, err := repo.UpdateTaskTerminalState(old.ID, owner, model.TaskStatusRunning, model.TaskStatusFailed, "stale", "", time.Now())
		if err != nil || updated {
			t.Fatalf("stale terminal: %v %v", updated, err)
		}
	}
	old.Status = model.TaskStatusSucceeded
	if err := repo.SaveTaskCompletion(old, model.TaskStatusRunning, []model.Result{{ID: "stale"}}); !errors.Is(err, ErrTaskStateConflict) {
		t.Fatalf("stale completion: %v", err)
	}
	var count int64
	for _, table := range []any{&model.Result{}} {
		if err := db.Model(table).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("stale related row persisted: %d %v", count, err)
		}
	}
	if err := repo.RenewTaskLease(current.ID, current.LeaseOwner, time.Minute); err != nil {
		t.Fatal(err)
	}
	if err := repo.UpdateTaskProgressForLease(current.ID, current.LeaseOwner, "current", 60); err != nil {
		t.Fatal(err)
	}
	current.Status = model.TaskStatusSucceeded
	if err := repo.SaveTaskCompletion(current, model.TaskStatusRunning, []model.Result{{ID: "valid", TaskID: current.ID}}); err != nil {
		t.Fatal(err)
	}
	stored, err := repo.Task(current.ID)
	if err != nil || stored.Status != model.TaskStatusSucceeded || stored.LeaseOwner != current.LeaseOwner {
		t.Fatalf("current completion: %v %v", stored, err)
	}
}
