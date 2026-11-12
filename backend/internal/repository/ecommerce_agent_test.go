package repository

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	_ "modernc.org/sqlite"
	"yingce/backend/internal/model"
)

func ecommerceAgentTestRepository(t *testing.T) *Repository {
	t.Helper()
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + t.Name() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err = db.AutoMigrate(&model.CreditAccount{}, &model.CreditLedgerEntry{}, &model.BillingOrder{}, &model.EcommerceProject{}, &model.EcommerceAgentRun{}, &model.EcommerceAgentPage{}, &model.EcommerceAgentCanvasVersion{}); err != nil {
		t.Fatal(err)
	}
	if err = db.Create(&model.CreditAccount{UserID: "owner", AvailableMicrocredits: 1_000_000}).Error; err != nil {
		t.Fatal(err)
	}
	return New(db)
}

func TestLatestEcommerceAgentRunByProjectIsOwnerScoped(t *testing.T) {
	repo := ecommerceAgentTestRepository(t)
	for _, run := range []model.EcommerceAgentRun{
		{ID: "older", UserID: "owner", ProjectID: "project", IdempotencyKey: "older", Status: "completed", CreatedAt: time.Now().Add(-time.Hour)},
		{ID: "latest", UserID: "owner", ProjectID: "project", IdempotencyKey: "latest", Status: "completed", CreatedAt: time.Now()},
		{ID: "other-project", UserID: "owner", ProjectID: "elsewhere", IdempotencyKey: "elsewhere", Status: "completed", CreatedAt: time.Now().Add(time.Hour)},
	} {
		if err := repo.db.Create(&run).Error; err != nil {
			t.Fatal(err)
		}
	}
	latest, err := repo.LatestEcommerceAgentRunByProject("owner", "project")
	if err != nil || latest.ID != "latest" {
		t.Fatalf("latest=%+v err=%v", latest, err)
	}
	if _, err := repo.LatestEcommerceAgentRunByProject("another-user", "project"); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("cross-account project read: %v", err)
	}
}

func TestEcommerceAgentReservationPartialSettlementAndIdempotency(t *testing.T) {
	repo := ecommerceAgentTestRepository(t)
	run := &model.EcommerceAgentRun{ID: "run-1", UserID: "owner", IdempotencyKey: "same", ProjectID: "project-1", BillingOrderID: "order-1", Status: "running", Mode: "mock", PageCount: 10, UnitMicrocredits: 32_000}
	project := &model.EcommerceProject{ID: "project-1", UserID: "owner", Name: "商品", Status: "draft", DraftJSON: "{}", PlanJSON: "{}", Revision: 1}
	order := &model.BillingOrder{ID: "order-1", UserID: "owner", TaskID: run.ID, IdempotencyKey: "ecommerce:same", Scene: "ecommerce_agent", Model: "mock", Capability: "image", BillingMode: "fixed_request", UnitPriceMicrocredits: 32_000, Quantity: 10, AmountMicrocredits: 320_000, ReservedAmountMicrocredits: 320_000, Status: model.BillingStatusReserved}
	if err := repo.CreateEcommerceAgentRun(run, project, order); err != nil {
		t.Fatal(err)
	}
	account, err := repo.CreditAccount("owner")
	if err != nil {
		t.Fatal(err)
	}
	if account.AvailableMicrocredits != 680_000 || account.ReservedMicrocredits != 320_000 {
		t.Fatalf("reservation=%+v", account)
	}
	for i := 1; i <= 3; i++ {
		if err := repo.SaveEcommerceAgentPage("owner", &model.EcommerceAgentPage{ID: fmt.Sprintf("page-%d", i), RunID: run.ID, Index: i, Status: "completed", URL: "data:image/svg+xml,..."}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := repo.FinishEcommerceAgentRun("owner", run.ID, "completed", ""); err != nil {
		t.Fatal(err)
	}
	account, err = repo.CreditAccount("owner")
	if err != nil {
		t.Fatal(err)
	}
	if account.AvailableMicrocredits != 904_000 || account.ReservedMicrocredits != 0 {
		t.Fatalf("settled account=%+v", account)
	}
	settled, err := repo.BillingOrder(order.ID)
	if err != nil {
		t.Fatal(err)
	}
	if settled.Status != model.BillingStatusSettled || settled.ActualAmountMicrocredits != 96_000 || settled.RefundedAmountMicrocredits != 224_000 {
		t.Fatalf("settled order=%+v", settled)
	}
	if _, err := repo.FinishEcommerceAgentRun("owner", run.ID, "completed", ""); err != nil {
		t.Fatal(err)
	}
	account, _ = repo.CreditAccount("owner")
	if account.AvailableMicrocredits != 904_000 {
		t.Fatal("duplicate settlement changed balance")
	}
	duplicate := *run
	duplicate.ID = "run-2"
	duplicate.BillingOrderID = "order-2"
	if err := repo.CreateEcommerceAgentRun(&duplicate, nil, nil); err == nil {
		t.Fatal("duplicate idempotency key accepted")
	}
	account, _ = repo.CreditAccount("owner")
	if account.AvailableMicrocredits != 904_000 {
		t.Fatal("duplicate request changed balance")
	}
	if _, err := repo.EcommerceAgentRun("other", run.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("other user read run: %v", err)
	}
}

func TestEcommerceAgentZeroSuccessRefundsFullReservation(t *testing.T) {
	repo := ecommerceAgentTestRepository(t)
	run := &model.EcommerceAgentRun{ID: "run-3", UserID: "owner", IdempotencyKey: "zero", ProjectID: "project-3", BillingOrderID: "order-3", Status: "running", PageCount: 5, UnitMicrocredits: 32_000}
	project := &model.EcommerceProject{ID: "project-3", UserID: "owner", Name: "商品", Status: "draft", DraftJSON: "{}", PlanJSON: "{}", Revision: 1}
	order := &model.BillingOrder{ID: "order-3", UserID: "owner", TaskID: run.ID, IdempotencyKey: "ecommerce:zero", Scene: "ecommerce_agent", BillingMode: "fixed_request", AmountMicrocredits: 160_000, ReservedAmountMicrocredits: 160_000, Status: model.BillingStatusReserved}
	if err := repo.CreateEcommerceAgentRun(run, project, order); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.FinishEcommerceAgentRun("owner", run.ID, "cancelled", "CANCELLED"); err != nil {
		t.Fatal(err)
	}
	account, _ := repo.CreditAccount("owner")
	if account.AvailableMicrocredits != 1_000_000 || account.ReservedMicrocredits != 0 {
		t.Fatalf("refund account=%+v", account)
	}
	refunded, _ := repo.BillingOrder(order.ID)
	if refunded.Status != model.BillingStatusRefunded {
		t.Fatalf("order=%+v", refunded)
	}
}

func ecommerceVideoTestRepository(t *testing.T) *Repository {
	t.Helper()
	repo := ecommerceAgentTestRepository(t)
	if err := repo.db.AutoMigrate(&model.EcommerceVideoRun{}, &model.Task{}, &model.TaskTextDelta{}); err != nil {
		t.Fatal(err)
	}
	if err := repo.db.Create(&model.EcommerceProject{ID: "video-project", UserID: "owner", Revision: 1, DraftJSON: "{}", PlanJSON: "{}"}).Error; err != nil {
		t.Fatal(err)
	}
	db, err := repo.db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return repo
}

func TestEcommerceVideoRunIdempotencyAndOwnership(t *testing.T) {
	repo := ecommerceVideoTestRepository(t)
	run := model.EcommerceVideoRun{ID: "video-run", UserID: "owner", ProjectID: "video-project", IdempotencyKey: "video-key", RequestHash: "original", Status: "queued", Stage: "planning", RequestJSON: "{}", PlanJSON: "[]", Version: 1}
	if err := repo.CreateEcommerceVideoRun(&run); err != nil {
		t.Fatal(err)
	}
	duplicate := run
	duplicate.ID, duplicate.RequestHash = "duplicate-run", "replacement"
	if err := repo.CreateEcommerceVideoRun(&duplicate); err != nil {
		t.Fatal(err)
	}
	stored, err := repo.EcommerceVideoRunByKey("owner", "video-key")
	if err != nil || stored.ID != run.ID || stored.RequestHash != "original" {
		t.Fatalf("idempotent receipt changed: %+v, %v", stored, err)
	}
	rows, err := repo.EcommerceVideoRuns("owner", "video-project", "", 100)
	if err != nil || len(rows) != 1 {
		t.Fatalf("duplicate run created: %+v, %v", rows, err)
	}
	if _, err := repo.EcommerceVideoRun("other", run.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("cross-user receipt read: %v", err)
	}
	if _, err := repo.EcommerceVideoRunByKey("other", run.IdempotencyKey); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("cross-user idempotency lookup: %v", err)
	}
	if _, err := repo.EcommerceVideoRuns("other", "video-project", run.ID, 100); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("cross-user cursor accepted: %v", err)
	}
	if _, err := repo.EcommerceVideoRuns("owner", "different-project", run.ID, 100); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("cross-project cursor accepted: %v", err)
	}
	if err := repo.db.Create(&model.EcommerceProject{ID: "other-project", UserID: "other", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	other := run
	other.ID, other.UserID, other.ProjectID = "other-run", "other", "other-project"
	if err := repo.CreateEcommerceVideoRun(&other); err != nil {
		t.Fatalf("idempotency key should be scoped to owner: %v", err)
	}
	other.ID, other.IdempotencyKey, other.ProjectID = "invalid-run", "different-key", run.ProjectID
	if err := repo.CreateEcommerceVideoRun(&other); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("cross-user project accepted: %v", err)
	}
}

func TestEcommerceVideoStopFencesStaleWorkerAndTaskBinding(t *testing.T) {
	repo := ecommerceVideoTestRepository(t)
	run := model.EcommerceVideoRun{ID: "video-run", UserID: "owner", ProjectID: "video-project", IdempotencyKey: "video-key", Status: "queued", Stage: "planning", RequestJSON: "{}", PlanJSON: "[]", Version: 1}
	if err := repo.CreateEcommerceVideoRun(&run); err != nil {
		t.Fatal(err)
	}
	claimed, err := repo.ClaimEcommerceVideoRun(&run, "worker-one")
	if err != nil || !claimed {
		t.Fatalf("claim failed: %v, %v", claimed, err)
	}
	competing := run
	if claimed, err := repo.ClaimEcommerceVideoRun(&competing, "worker-two"); err != nil || claimed {
		t.Fatalf("live lease claimed twice: %v, %v", claimed, err)
	}
	stopped := run
	stopped.Status, stopped.LeaseOwner = "stopped", ""
	if err := repo.SaveEcommerceVideoRun(&stopped); err != nil {
		t.Fatal(err)
	}
	run.Status, run.CurrentTaskID = "running", "late-task"
	err = repo.Transaction(func(tx *Repository) error {
		if err := tx.db.Create(&model.Task{ID: "late-task", UserID: "owner", Status: model.TaskStatusQueued}).Error; err != nil {
			return err
		}
		return tx.SaveEcommerceVideoRun(&run)
	})
	if !errors.Is(err, ErrEcommerceVideoChanged) {
		t.Fatalf("stale task binding accepted: %v", err)
	}
	if _, err := repo.TaskForUser("owner", "late-task"); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("stale child task was not rolled back: %v", err)
	}
	stored, err := repo.EcommerceVideoRun("owner", run.ID)
	if err != nil || stored.Status != "stopped" || stored.Version != stopped.Version || stored.CurrentTaskID != "" {
		t.Fatalf("stopped run overwritten: %+v, %v", stored, err)
	}
}

func TestEcommerceVideoTaskRetryRequiresActiveCurrentRun(t *testing.T) {
	for _, action := range []string{"generation", "media"} {
		for _, state := range []string{"stopped", "wrong-task", "active", "ordinary"} {
			t.Run(action+"/"+state, func(t *testing.T) {
				repo := ecommerceVideoTestRepository(t)
				run := model.EcommerceVideoRun{ID: "video-run", UserID: "owner", ProjectID: "video-project", IdempotencyKey: "video-key", Status: "queued", Stage: "generating", CurrentTaskID: "video-task", RequestJSON: "{}", PlanJSON: "[]", Version: 1}
				if state == "stopped" {
					run.Status = "stopped"
				} else if state == "wrong-task" {
					run.CurrentTaskID = "newer-task"
				}
				if err := repo.CreateEcommerceVideoRun(&run); err != nil {
					t.Fatal(err)
				}
				task := model.Task{ID: "video-task", UserID: "owner", Status: model.TaskStatusFailed, InputJSON: `{"metadata":{"source":"ecommerce-video","ecommerceVideoRunId":"video-run"}}`}
				if state == "ordinary" {
					task.InputJSON = "{}"
				}
				if action == "media" {
					task.MediaRecoveryJSON = "original-checkpoint"
				}
				if err := repo.db.Create(&task).Error; err != nil {
					t.Fatal(err)
				}
				var err error
				if action == "media" {
					err = repo.RequeueTaskMediaRecovery(&task, "retried-checkpoint")
				} else {
					order := model.BillingOrder{ID: "retry-order", UserID: "owner", TaskID: task.ID, IdempotencyKey: "retry-key", Status: model.BillingStatusReserved, BillingMode: "fixed_request", AmountMicrocredits: 100, ReservedAmountMicrocredits: 100, ChargeLimitSet: true, ChargeLimitMicrocredits: 100}
					_, err = repo.RetryTaskWithBilling("owner", &task, &order, 10)
				}
				blocked := state == "stopped" || state == "wrong-task"
				if blocked && !errors.Is(err, ErrEcommerceVideoChanged) || !blocked && err != nil {
					t.Fatalf("retry result: %v (blocked=%v)", err, blocked)
				}
				stored, err := repo.TaskForUser("owner", task.ID)
				if err != nil {
					t.Fatal(err)
				}
				if blocked && stored.Status != model.TaskStatusFailed || !blocked && stored.Status != model.TaskStatusQueued {
					t.Fatalf("unexpected retry status: %s", stored.Status)
				}
				if action == "media" {
					want := "retried-checkpoint"
					if blocked {
						want = "original-checkpoint"
					}
					if stored.MediaRecoveryJSON != want {
						t.Fatalf("checkpoint changed incorrectly: %q", stored.MediaRecoveryJSON)
					}
				}
				account, err := repo.CreditAccount("owner")
				if err != nil {
					t.Fatal(err)
				}
				wantReserved := int64(0)
				if !blocked && action == "generation" {
					wantReserved = 100
				}
				if account.ReservedMicrocredits != wantReserved || account.AvailableMicrocredits != 1_000_000-wantReserved {
					t.Fatalf("unexpected billing mutation: %+v", account)
				}
			})
		}
	}
}

func TestEcommerceVideoResumeRequiresExistingOwnedProject(t *testing.T) {
	repo := ecommerceVideoTestRepository(t)
	run := model.EcommerceVideoRun{ID: "video-run", UserID: "owner", ProjectID: "video-project", IdempotencyKey: "video-key", Status: "stopped", Stage: "planning", RequestJSON: "{}", PlanJSON: "[]", Version: 1}
	if err := repo.CreateEcommerceVideoRun(&run); err != nil {
		t.Fatal(err)
	}
	if err := repo.db.Delete(&model.EcommerceProject{}, "id = ?", run.ProjectID).Error; err != nil {
		t.Fatal(err)
	}
	run.Status = "queued"
	if err := repo.ResumeEcommerceVideoRun(&run); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("deleted project resumed: %v", err)
	}
	stored, err := repo.EcommerceVideoRun("owner", run.ID)
	if err != nil || stored.Status != "stopped" || stored.Version != 1 {
		t.Fatalf("failed resume mutated run: %+v, %v", stored, err)
	}
}
