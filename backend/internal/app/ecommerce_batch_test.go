package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	_ "modernc.org/sqlite"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// 每个项目模拟同一商品的两种语言、两款 SKU、三种交付用途，仅首图作为样稿。
func ecommerceBatchFixture(products int) *model.EcommerceBatch {
	row := &model.EcommerceBatch{
		ID: "batch", UserID: "owner", InputHash: "snapshot", IdempotencyKey: "submit",
		Version: 1, Status: "running", SampleFirst: true, Concurrency: 4,
	}
	for product := range products {
		for _, lang := range []string{"zh", "en"} {
			project := fmt.Sprintf("product-%d", product)
			for _, sku := range []string{"red", "blue"} {
				for _, group := range []string{"main", "set", "detail"} {
					image := lang + "-" + sku + "-" + group
					row.Items = append(row.Items, model.EcommerceBatchItem{
						ID: project + "-" + image, Ordinal: len(row.Items), BatchID: row.ID, UserID: row.UserID,
						ProjectID: project, Revision: 1, RoundID: "round", ImageID: image, SkuID: sku, GroupID: group,
						Language: lang, IsSample: image == "zh-red-main", Status: "pending", AmountMicrocredits: 100,
						RequestJSON: "{}", HistoryJSON: "[]",
					})
					row.AmountMicrocredits += 100
				}
			}
		}
	}
	return row
}

func ecommerceBatchDatabase(t *testing.T, row *model.EcommerceBatch) (*repository.Repository, *gorm.DB) {
	t.Helper()
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: ":memory:"}, &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	conn, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	conn.SetMaxOpenConns(1)
	t.Cleanup(func() { conn.Close() })
	if err = db.AutoMigrate(&model.EcommerceBatch{}, &model.EcommerceBatchItem{}, &model.EcommerceBatchResource{},
		&model.EcommerceProject{}, &model.Task{}, &model.TaskResourceReference{},
		&model.CreditAccount{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}); err != nil {
		t.Fatal(err)
	}
	if err = db.Create(&model.CreditAccount{UserID: row.UserID, AvailableMicrocredits: row.AmountMicrocredits}).Error; err != nil {
		t.Fatal(err)
	}
	plans := map[string][]model.EcommercePlanTask{}
	for _, item := range row.Items {
		plans[item.ProjectID] = append(plans[item.ProjectID], model.EcommercePlanTask{ID: item.ImageID, SkuID: item.SkuID, Language: item.Language})
	}
	for project, images := range plans {
		raw, err := json.Marshal(model.EcommercePlan{Images: images})
		if err != nil {
			t.Fatal(err)
		}
		if err = db.Create(&model.EcommerceProject{
			ID: project, UserID: row.UserID, Revision: 1, ActiveRoundID: "round", DraftJSON: "{}", PlanJSON: string(raw),
		}).Error; err != nil {
			t.Fatal(err)
		}
	}
	repo := repository.New(db)
	if err = repo.CreateEcommerceBatch(row); err != nil {
		t.Fatal(err)
	}
	return repo, db
}

// 使用真实批次调度、项目图位、任务入队和积分账本，仅用确定性回执替代上游生成。
func TestEcommerceBatchScheduler(t *testing.T) {
	for _, count := range []int{10, 50, 100} {
		t.Run(fmt.Sprintf("%d-products", count), func(t *testing.T) {
			row := ecommerceBatchFixture(count)
			repo, db := ecommerceBatchDatabase(t, row)
			active, peak, submissions, approvals := 0, 0, 0, 0
			interrupted := make(map[string]string)
			ops := ecommerceBatchOps{
				Save: repo.SaveEcommerceBatch,
				Submit: func(batch *model.EcommerceBatch, i int) error {
					item := batch.Items[i]
					if !batch.Approved && !item.IsSample {
						t.Fatalf("submitted %s before sample approval", item.ID)
					}
					id := "task-" + item.ID
					changed, err := bindEcommerceBatchTask(batch, i, id)
					if err != nil {
						return err
					}
					task := &model.Task{ID: id, UserID: batch.UserID, ProjectID: item.ProjectID, Type: "canvas_image",
						Status: model.TaskStatusQueued, InputJSON: "{}", BillingOrderID: "order-" + id}
					order := &model.BillingOrder{ID: task.BillingOrderID, TaskID: id, UserID: task.UserID, IdempotencyKey: id,
						Status: model.BillingStatusReserved, BillingMode: "fixed_request", Capability: "image", AmountMicrocredits: item.AmountMicrocredits,
						ChargeLimitSet: true, ChargeLimitMicrocredits: item.AmountMicrocredits}
					if err = repo.Transaction(func(tx *repository.Repository) error {
						if err := tx.CreateTaskWithCreditReservation(task, order, batch.Concurrency); err != nil {
							return err
						}
						if err := tx.BindEcommerceBatchImage(item.UserID, item.ProjectID, item.RoundID, item.ImageID, item.TaskID, id, item.Revision); err != nil {
							return err
						}
						return tx.SaveEcommerceBatch(batch, changed)
					}); err != nil {
						return err
					}
					submissions++
					active++
					peak = max(peak, active)
					return nil
				},
				Observe: func(item *model.EcommerceBatchItem) error {
					if item.Status == "queued" && item.Ordinal%3 == 0 {
						item.Status = "running"
						return nil
					}
					res := db.Model(&model.Task{}).Where("user_id = ? AND id = ? AND status = ?", item.UserID, item.TaskID, model.TaskStatusQueued).
						Update("status", model.TaskStatusSucceeded)
					if res.Error != nil || res.RowsAffected != 1 {
						t.Fatalf("invalid or repeated receipt %s: %v", item.ID, res.Error)
					}
					if err := repo.SettleBillingOrder("order-"+item.TaskID, item.ID); err != nil {
						return err
					}
					item.Status, item.ResourceID = "succeeded", "resource-"+item.ID
					active--
					return nil
				},
			}
			for tick := 0; row.Status != "completed" && tick < 3*len(row.Items); tick++ {
				if row.Status == "awaiting_approval" {
					if submissions != count || active != 0 || approvals != 0 {
						t.Fatalf("invalid sample gate submissions=%d active=%d approvals=%d", submissions, active, approvals)
					}
					changed, err := applyEcommerceBatchControl(row, EcommerceBatchControlRequest{
						Version: row.Version, Action: "approve", MaxChargeMicrocredits: &row.AmountMicrocredits,
					})
					if err != nil {
						t.Fatal(err)
					}
					if err = repo.SaveEcommerceBatch(row, changed); err != nil {
						t.Fatal(err)
					}
					approvals++
				}
				before, slots := submissions, tick%5
				if err := advanceEcommerceBatch(row, slots, ops); err != nil {
					t.Fatalf("tick %d: %v", tick, err)
				}
				if submissions-before > slots || active > row.Concurrency || row.UsedMicrocredits > row.AmountMicrocredits {
					t.Fatalf("limits violated at tick %d: slots=%d dispatched=%d active=%d used=%d", tick, slots, submissions-before, active, row.UsedMicrocredits)
				}
				// 丢弃调度器内存，从数据库回执接管，包括有任务尚未结束的场景。
				if tick == 1 || tick%83 == 0 || row.Status == "completed" {
					for _, item := range row.Items {
						if item.Status == "queued" || item.Status == "running" {
							interrupted[item.ID] = item.TaskID
						}
					}
					var err error
					row, err = repo.EcommerceBatch(row.UserID, row.ID)
					if err != nil {
						t.Fatal(err)
					}
				}
			}
			if row.Status != "completed" || submissions != count*12 || active != 0 || approvals != 1 || row.UsedMicrocredits != row.AmountMicrocredits {
				t.Fatalf("status=%s submissions=%d active=%d approvals=%d used=%d", row.Status, submissions, active, approvals, row.UsedMicrocredits)
			}
			recovered := 0
			for _, item := range row.Items {
				if item.Status != "succeeded" || item.ResourceID != "resource-"+item.ID || item.TaskID != "task-"+item.ID {
					t.Fatalf("lost or cross-linked receipt: %+v", item)
				}
				if interrupted[item.ID] == item.TaskID {
					recovered++
				}
			}
			account, err := repo.CreditAccount(row.UserID)
			if err != nil || account.AvailableMicrocredits != 0 || account.ReservedMicrocredits != 0 {
				t.Fatalf("account=%+v err=%v", account, err)
			}
			if recovered == 0 || recovered != len(interrupted) {
				t.Fatalf("recovered original task IDs: %d/%d", recovered, len(interrupted))
			}
			t.Logf("products=%d submitted=%d peak=%d settled_microcredits=%d recovered=%d/%d", count, submissions, peak, row.UsedMicrocredits, recovered, len(interrupted))
		})
	}
}

func TestEcommerceBatchControlsAndFailedOnlyRetry(t *testing.T) {
	row := ecommerceBatchFixture(1)
	row.Status, row.SampleFirst = "quoted", false
	save := func(batch *model.EcommerceBatch, _ []model.EcommerceBatchItem) error {
		batch.Version++
		return nil
	}
	control := func(action string) {
		t.Helper()
		changed, err := applyEcommerceBatchControl(row, EcommerceBatchControlRequest{
			Version: row.Version, Action: action, MaxChargeMicrocredits: &row.AmountMicrocredits,
		})
		if err != nil {
			t.Fatalf("%s: %v", action, err)
		}
		if action == "retry_failed" && (len(changed) != 1 || changed[0].ID != row.Items[0].ID) {
			t.Fatalf("retry touched successful items: %+v", changed)
		}
		_ = save(row, changed)
	}
	wrong := row.AmountMicrocredits - 1
	for _, req := range []EcommerceBatchControlRequest{
		{Version: row.Version, Action: "start"},
		{Version: row.Version, Action: "start", MaxChargeMicrocredits: &wrong},
		{Version: row.Version + 1, Action: "start", MaxChargeMicrocredits: &row.AmountMicrocredits},
	} {
		if _, err := applyEcommerceBatchControl(row, req); err == nil || row.Status != "quoted" {
			t.Fatalf("invalid confirmation accepted: %+v", req)
		}
	}
	control("start")
	attempts := make(map[string]int)
	capacityRace := true
	ops := ecommerceBatchOps{
		Save: save,
		Submit: func(batch *model.EcommerceBatch, i int) error {
			if capacityRace {
				capacityRace = false
				return repository.ErrActiveTaskLimit
			}
			id := batch.Items[i].ID
			attempts[id]++
			changed, err := bindEcommerceBatchTask(batch, i, fmt.Sprintf("%s-run%d", id, attempts[id]))
			if err != nil {
				return err
			}
			return save(batch, changed)
		},
		Observe: func(item *model.EcommerceBatchItem) error {
			if item.Ordinal == 0 && attempts[item.ID] == 1 {
				item.Status = "failed"
			} else {
				item.Status, item.ResourceID = "succeeded", "resource-"+item.TaskID
			}
			return nil
		},
	}
	tick := func() {
		t.Helper()
		if err := advanceEcommerceBatch(row, 4, ops); err != nil {
			t.Fatal(err)
		}
	}
	tick()
	if len(attempts) != 0 || row.UsedMicrocredits != 0 || row.Status != "running" {
		t.Fatal("capacity race consumed budget or lost work")
	}
	tick()
	control("pause")
	tick()
	if len(attempts) != 4 || row.Status != "paused" {
		t.Fatal("paused batch dispatched more work")
	}
	control("resume")
	for range 5 {
		tick()
	}
	if row.Status != "partial" || row.UsedMicrocredits != row.AmountMicrocredits-100 {
		t.Fatalf("after failure status=%s used=%d", row.Status, row.UsedMicrocredits)
	}
	first := row.Items[0].TaskID
	control("retry_failed")
	tick()
	tick()
	if row.Status != "completed" || row.UsedMicrocredits != row.AmountMicrocredits {
		t.Fatalf("after recovery status=%s used=%d", row.Status, row.UsedMicrocredits)
	}
	var history []string
	if json.Unmarshal([]byte(row.Items[0].HistoryJSON), &history) != nil || len(history) != 1 || history[0] != first || row.Items[0].TaskID == first {
		t.Fatal("retry did not preserve the prior receipt")
	}
	for i, item := range row.Items {
		if (i == 0 && attempts[item.ID] != 2) || (i != 0 && attempts[item.ID] != 1) {
			t.Fatalf("unexpected attempts for %s: %d", item.ID, attempts[item.ID])
		}
	}
}

func TestEcommerceBatchBudgetAndCancel(t *testing.T) {
	row := ecommerceBatchFixture(1)
	row.SampleFirst = false
	row.AmountMicrocredits = 150
	ops := ecommerceBatchOps{
		Save: func(*model.EcommerceBatch, []model.EcommerceBatchItem) error { return nil },
		Submit: func(batch *model.EcommerceBatch, i int) error {
			if i != 0 {
				t.Fatal("dispatched above the approved budget")
			}
			_, err := bindEcommerceBatchTask(batch, i, "accepted")
			return err
		},
		Observe: func(item *model.EcommerceBatchItem) error {
			item.Status, item.ResourceID = "succeeded", "delivered-before-cancel"
			return nil
		},
	}
	if err := advanceEcommerceBatch(row, 4, ops); err != nil || row.Status != "paused" || row.UsedMicrocredits != 100 {
		t.Fatalf("budget protection: %s %d %v", row.Status, row.UsedMicrocredits, err)
	}
	if _, err := applyEcommerceBatchControl(row, EcommerceBatchControlRequest{Version: row.Version, Action: "cancel"}); err != nil {
		t.Fatal(err)
	}
	if err := advanceEcommerceBatch(row, 4, ops); err != nil || row.Status != "cancelled" || row.Items[0].ResourceID != "delivered-before-cancel" {
		t.Fatalf("cancellation lost the accepted receipt: %s %v", row.Status, err)
	}
	for _, item := range row.Items[1:] {
		if item.Status != "cancelled" || item.TaskID != "" {
			t.Fatalf("unsubmitted task survived cancellation: %+v", item)
		}
	}
}

func TestEcommerceBatchOwnershipLeaseAndRollback(t *testing.T) {
	row := ecommerceBatchFixture(1)
	repo, _ := ecommerceBatchDatabase(t, row)
	if _, err := repo.EcommerceBatch("other", row.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("cross-user batch lookup: %v", err)
	}
	if _, err := repo.EcommerceBatchByKey("other", row.IdempotencyKey); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("cross-user receipt lookup: %v", err)
	}
	duplicate := ecommerceBatchFixture(1)
	duplicate.ID = "duplicate"
	for i := range duplicate.Items {
		duplicate.Items[i].ID += "-duplicate"
		duplicate.Items[i].BatchID = duplicate.ID
	}
	if err := repo.CreateEcommerceBatch(duplicate); err == nil {
		t.Fatal("duplicate idempotency key accepted")
	}
	now := time.Now().UTC()
	stale := *row
	if ok, err := repo.ClaimEcommerceBatch(&stale, "first", now.Add(-2*time.Minute), now.Add(-time.Minute)); err != nil || !ok {
		t.Fatalf("first claim: %v %v", ok, err)
	}
	if ok, err := repo.ClaimEcommerceBatch(row, "second", now, now.Add(time.Minute)); err != nil || !ok {
		t.Fatalf("takeover: %v %v", ok, err)
	}
	if ok, err := repo.ClaimEcommerceBatch(&stale, "third", now, now.Add(time.Minute)); err != nil || ok {
		t.Fatalf("concurrent claim: %v %v", ok, err)
	}
	if err := repo.SaveEcommerceBatch(&stale, nil); !errors.Is(err, repository.ErrEcommerceBatchConflict) {
		t.Fatalf("expired worker wrote a receipt: %v", err)
	}
	item := row.Items[0]
	err := repo.Transaction(func(tx *repository.Repository) error {
		changed, err := bindEcommerceBatchTask(row, 0, "task")
		if err != nil {
			return err
		}
		if err = tx.SaveEcommerceBatch(row, changed); err != nil {
			return err
		}
		return tx.BindEcommerceBatchImage(item.UserID, item.ProjectID, item.RoundID, item.ImageID, "", "task", item.Revision+1)
	})
	if !errors.Is(err, repository.ErrEcommerceBatchConflict) {
		t.Fatalf("stale project revision: %v", err)
	}
	saved, err := repo.EcommerceBatchByKey(row.UserID, row.IdempotencyKey)
	if err != nil || saved.Version != 1 || saved.Items[0].TaskID != "" || saved.UsedMicrocredits != 0 {
		t.Fatalf("partial transaction: %+v %v", saved, err)
	}
}
