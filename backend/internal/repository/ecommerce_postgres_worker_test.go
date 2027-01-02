package repository

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

// The two workers have dedicated PostgreSQL sessions. A goroutine pair sharing
// a single connection would serialize everything before the lease CAS.
func TestEcommercePostgresWorkerLeaseAndRecovery(t *testing.T) {
	db := ecommerceBatchTestPostgres(t)
	if err := db.AutoMigrate(
		&model.EcommerceProject{}, &model.EcommerceBatch{}, &model.EcommerceBatchItem{}, &model.EcommerceBatchResource{},
		&model.Task{}, &model.TaskResourceReference{}, &model.Resource{},
		&model.CreditAccount{}, &model.BillingOrder{}, &model.CreditLedgerEntry{},
	); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	db = db.WithContext(ctx)
	err := db.Connection(func(first *gorm.DB) error {
		return db.Connection(func(second *gorm.DB) error {
			workers := [2]*Repository{New(first.Session(&gorm.Session{NewDB: true})), New(second.Session(&gorm.Session{NewDB: true}))}
			var pids [2]int
			for i, worker := range workers {
				if err := worker.db.Raw("SELECT pg_backend_pid()").Scan(&pids[i]).Error; err != nil {
					return err
				}
			}
			if pids[0] == pids[1] {
				t.Fatal("batch race requires independent PostgreSQL sessions")
			}
			checkPostgresEcommerceWorkers(t, workers)
			return nil
		})
	})
	if err != nil {
		t.Fatal(err)
	}
}

func checkPostgresEcommerceWorkers(t *testing.T, workers [2]*Repository) {
	t.Helper()
	const owner = "buyer"
	const cost = 100
	db := workers[0].db
	project := &model.EcommerceProject{ID: "product", UserID: owner, ActiveRoundID: "round", Revision: 1,
		DraftJSON: "{}", PlanJSON: `{"images":[{"id":"front","skuId":"blue","language":"en"}]}`}
	for _, record := range []any{project,
		&model.CreditAccount{UserID: owner, AvailableMicrocredits: 2 * cost},
		&model.Resource{ID: "primary", UserID: owner, Kind: "image", Status: model.ResourceStatusReady},
	} {
		if err := db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	item := model.EcommerceBatchItem{ID: "item", BatchID: "batch", UserID: owner, ProjectID: project.ID, Revision: project.Revision,
		RoundID: project.ActiveRoundID, ImageID: "front", SkuID: "blue", Language: "en", Status: "pending", AmountMicrocredits: cost,
		RequestJSON: `{"references":[{"resourceId":"primary"}]}`, HistoryJSON: "[]"}
	batch := model.EcommerceBatch{ID: item.BatchID, UserID: owner, IdempotencyKey: "production", InputHash: "snapshot", Version: 1,
		Status: "running", Concurrency: 2, AmountMicrocredits: cost, Items: []model.EcommerceBatchItem{item}}
	if err := workers[0].CreateEcommerceBatch(&batch); err != nil {
		t.Fatal(err)
	}
	count := func(table any, want int64) {
		t.Helper()
		var n int64
		if err := db.Model(table).Count(&n).Error; err != nil || n != want {
			t.Fatalf("%T rows=%d want=%d err=%v", table, n, want, err)
		}
	}
	count(&model.EcommerceBatchResource{}, 1)
	load := func(r *Repository) *model.EcommerceBatch {
		t.Helper()
		row, err := r.EcommerceBatchByKey(owner, batch.IdempotencyKey)
		if err != nil || row.ID != batch.ID || len(row.Items) != 1 {
			t.Fatalf("cannot recover batch receipt: %v", err)
		}
		return row
	}
	now := time.Now().UTC().Truncate(time.Microsecond)
	// Get both candidates before racing, so both observe the same version.
	var candidates [2]model.EcommerceBatch
	for i, r := range workers {
		due, err := r.DueEcommerceBatches(now, 2)
		if err != nil || len(due) != 1 || due[0].ID != batch.ID {
			t.Fatalf("due on session %d: rows=%d err=%v", i, len(due), err)
		}
		candidates[i] = due[0]
	}
	start := make(chan struct{})
	type lease struct {
		index int
		ok    bool
		err   error
	}
	done := make(chan lease, 2)
	for i, r := range workers {
		go func() {
			<-start
			ok, err := r.ClaimEcommerceBatch(&candidates[i], []string{"first", "second"}[i], now, now.Add(time.Minute))
			done <- lease{i, ok, err}
		}()
	}
	close(start)
	a, b := <-done, <-done
	if a.err != nil || b.err != nil || a.ok == b.ok {
		t.Fatalf("expected exactly one lease: %+v %+v", a, b)
	}
	if !a.ok {
		a, b = b, a
	}
	old, current := workers[a.index], workers[b.index]
	stale := load(old)
	if stale.LeaseID != candidates[a.index].LeaseID {
		t.Fatal("lease winner mismatch")
	}
	if ok, err := current.ClaimEcommerceBatch(&candidates[b.index], "premature", now, now.Add(time.Hour)); err != nil || ok {
		t.Fatalf("live lease stolen: %v", err)
	}
	// Advance the claim clock rather than sleeping. The original worker still
	// holds its old lease token and the exact same business revision.
	if ok, err := current.ClaimEcommerceBatch(&candidates[b.index], "successor", now.Add(2*time.Minute), now.Add(time.Hour)); err != nil || !ok {
		t.Fatalf("expired lease not reclaimed: %v", err)
	}
	if err := old.ReleaseEcommerceBatch(stale, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	active := load(current)
	if active.LeaseID != "successor" || active.Version != stale.Version {
		t.Fatal("stale release cleared the successor lease")
	}

	// Match enqueueEcommerceBatchImage's transaction order. Failed receipt CAS
	// must unwind even an already-bound project slot and a successful reserve.
	enqueue := func(r *Repository, row *model.EcommerceBatch, id string) error {
		task := model.Task{ID: id, UserID: owner, ProjectID: project.ID, Type: "canvas_image", Status: model.TaskStatusQueued,
			InputJSON: `{"referenceImages":[{"storageKey":"resource:primary"}]}`, BillingOrderID: "order-" + id}
		order := model.BillingOrder{ID: task.BillingOrderID, TaskID: id, UserID: owner, IdempotencyKey: id,
			Capability: "image", Status: model.BillingStatusReserved, BillingMode: "fixed_request", AmountMicrocredits: cost, ChargeLimitSet: true, ChargeLimitMicrocredits: cost}
		return r.Transaction(func(tx *Repository) error {
			if err := tx.BindEcommerceBatchImage(owner, item.ProjectID, item.RoundID, item.ImageID, "", id, item.Revision); err != nil {
				return err
			}
			if err := tx.CreateTaskWithCreditReservation(&task, &order, batch.Concurrency); err != nil {
				return err
			}
			next := item
			next.TaskID, next.Status, next.Revision = id, "queued", item.Revision+1
			row.UsedMicrocredits = cost
			return tx.SaveEcommerceBatch(row, []model.EcommerceBatchItem{next})
		})
	}
	checkAccount := func(available, reserved int64) {
		t.Helper()
		balance, err := current.CreditAccount(owner)
		if err != nil || balance.AvailableMicrocredits != available || balance.ReservedMicrocredits != reserved {
			t.Fatalf("wrong credit balance: %+v err=%v", balance, err)
		}
	}
	if err := enqueue(old, stale, "stale"); !errors.Is(err, ErrEcommerceBatchConflict) {
		t.Fatalf("stale worker should lose batch CAS: %v", err)
	}
	count(&model.BillingOrder{}, 0)
	count(&model.Task{}, 0)
	count(&model.TaskResourceReference{}, 0)
	count(&model.CreditLedgerEntry{}, 0)
	checkAccount(2*cost, 0)
	if saved, err := current.EcommerceProject(owner, project.ID); err != nil || saved.Revision != 1 || saved.PlanJSON != project.PlanJSON {
		t.Fatalf("slot survived failed commit: %v", err)
	}
	if err := enqueue(current, active, "accepted"); err != nil {
		t.Fatal(err)
	}
	recovered := load(old)
	receipt := recovered.Items[0]
	if receipt.TaskID != "accepted" || receipt.Status != "queued" || recovered.UsedMicrocredits != cost || recovered.Version != batch.Version+1 {
		t.Fatalf("wrong recovered batch: %+v", recovered)
	}
	var plan model.EcommercePlan
	saved, err := old.EcommerceProject(owner, project.ID)
	if err != nil || saved.Revision != 2 || json.Unmarshal([]byte(saved.PlanJSON), &plan) != nil || len(plan.Images) != 1 ||
		plan.Images[0].TaskID != receipt.TaskID || plan.Images[0].SkuID != item.SkuID || plan.Images[0].Language != item.Language {
		t.Fatalf("restored project did not match receipt: %v", err)
	}
	count(&model.Task{}, 1)
	count(&model.BillingOrder{}, 1)
	count(&model.CreditLedgerEntry{}, 1)
	checkAccount(cost, cost)

	// Simulate a crash after the upstream accepted the job. The next process
	// must continue the same provider request, then settle this one order once.
	if err := current.UpdateTaskProviderState(receipt.TaskID, "upstream-receipt", "accepted", nil); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", receipt.TaskID).Updates(map[string]any{
		"status": model.TaskStatusRunning, "attempts": 1, "lease_owner": "gone", "lease_expires_at": now.Add(-time.Minute),
	}).Error; err != nil {
		t.Fatal(err)
	}
	task, err := old.ClaimNextTask("recover", time.Hour)
	if err != nil || task == nil || task.ID != receipt.TaskID || task.ProviderRequestID != "upstream-receipt" || task.Attempts != 2 {
		t.Fatalf("upstream receipt lost: %+v err=%v", task, err)
	}
	if second, err := current.ClaimNextTask("duplicate", time.Hour); err != nil || second != nil {
		t.Fatalf("task admitted twice: %v", err)
	}
	if ok, err := current.UpdateTaskTerminalState(task.ID, "gone", model.TaskStatusRunning, model.TaskStatusFailed, "", "", time.Now()); err != nil || ok {
		t.Fatalf("late stale task receipt accepted: %v", err)
	}
	if ok, err := old.UpdateTaskTerminalState(task.ID, "recover", model.TaskStatusRunning, model.TaskStatusSucceeded, "done", "", time.Now()); err != nil || !ok {
		t.Fatalf("cannot complete reclaimed task: %v", err)
	}
	for _, r := range workers {
		if err := r.SettleBillingOrder(task.BillingOrderID, task.ProviderRequestID); err != nil {
			t.Fatal(err)
		}
	}
	receipt.Status, receipt.ResourceID = "succeeded", "output"
	recovered.Status = "completed"
	if err := current.SaveEcommerceBatch(recovered, []model.EcommerceBatchItem{receipt}); err != nil {
		t.Fatal(err)
	}
	if result := load(old); result.Status != "completed" || result.Items[0].TaskID != task.ID || result.Items[0].ResourceID != "output" {
		t.Fatal("delivery changed after reconnect")
	}
	if err := old.SaveEcommerceBatch(active, []model.EcommerceBatchItem{item}); !errors.Is(err, ErrEcommerceBatchConflict) {
		t.Fatalf("obsolete revision overwrote completion: %v", err)
	}
	count(&model.EcommerceBatchResource{}, 0)
	count(&model.Task{}, 1)
	count(&model.BillingOrder{}, 1)
	count(&model.CreditLedgerEntry{}, 2)
	checkAccount(cost, 0)
}
