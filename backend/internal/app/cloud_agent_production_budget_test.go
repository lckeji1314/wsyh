package app

import (
	"errors"
	"fmt"
	"testing"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func budgetProductionFixture(t *testing.T, limit int64) (*Service, *gorm.DB, *model.AgentProduction) {
	t.Helper()
	s, db, _, _ := creationTestService(t)
	if err := db.AutoMigrate(&model.AgentProduction{}, &model.AgentProductionBinding{}); err != nil {
		t.Fatal(err)
	}
	head := &model.AgentProduction{ID: "production", UserID: "user", RootRunID: "first", ConversationID: "first", Kind: "test", ScopeDigest: "scope", GoalJSON: "{}", WindowJSON: "{}", BudgetLimitMicrocredits: limit}
	if err := s.repo.CreateAgentProduction(head); err != nil {
		t.Fatal(err)
	}
	return s, db, head
}

func budgetDecision(id string, amount int64) *model.AgentProductionBinding {
	return &model.AgentProductionBinding{ID: id, UserID: "user", ProductionID: "production", RunID: "first", StepID: "step-" + id, OperationKey: "key-" + id, Domain: "ecommerce", Action: "batch", ProjectID: "shop", NativeJobID: "job-" + id, InputDigest: "sku-a-v1", ApprovalID: "approval-" + id, PayloadJSON: "{}", AuthorizedMicrocredits: amount}
}

func budgetOrderPair(id string, amount int64) (*model.Task, *model.BillingOrder) {
	task := &model.Task{ID: id, UserID: "user", Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: "{}", BillingOrderID: "o-" + id, AuthorizedChargeMicrocredits: amount}
	return task, &model.BillingOrder{ID: task.BillingOrderID, TaskID: id, IdempotencyKey: "i-" + id, UserID: "user", Status: model.BillingStatusReserved, Capability: "text", BillingMode: "fixed_request", AmountMicrocredits: amount, ChargeLimitSet: true, ChargeLimitMicrocredits: amount}
}

func TestAgentProductionBudgetNativeOrdersAndRollback(t *testing.T) {
	s, db, head := budgetProductionFixture(t, 100)
	b := budgetDecision("sku", 70)
	approval := b.ApprovalID
	b.ApprovalID = ""
	if err := s.repo.CreateAgentProductionBinding(b); err != nil {
		t.Fatal(err)
	}
	if err := s.checkProductionSpend("user", head.ID, 100); err != nil {
		t.Fatal("quote used money", err)
	}
	if _, err := productionJobApproval(s.repo, "user", b.Domain, b.NativeJobID); err == nil {
		t.Fatal("unapproved quote allowed dispatch")
	}
	b.ApprovalID = approval
	reserve := func(binding *model.AgentProductionBinding) error {
		return s.repo.Transaction(func(tx *repository.Repository) error { return reserveProductionAction(tx, binding) })
	}
	if err := reserve(b); err != nil {
		t.Fatal(err)
	}
	if err := reserve(b); err != nil {
		t.Fatal("repeat approval", err)
	}
	changed := *b
	changed.InputDigest = "sku-b-v1"
	if err := reserve(&changed); err == nil {
		t.Fatal("SKU change inherited an old approval")
	}
	action := productionAction{Mode: "execute", UserID: b.UserID, RunID: b.RunID, ProductionID: b.ProductionID, Domain: b.Domain, Action: b.Action, StepID: b.StepID, ProjectID: b.ProjectID, ApprovalID: b.ApprovalID, OperationKey: b.OperationKey}
	if err := s.linkProductionJob(action, b.NativeJobID); err != nil {
		t.Fatal(err)
	}
	late := budgetDecision("late", 0)
	late.NativeJobID = ""
	if err := reserve(late); err != nil {
		t.Fatal(err)
	}
	lateAction := action
	lateAction.StepID, lateAction.OperationKey, lateAction.ApprovalID = late.StepID, late.OperationKey, late.ApprovalID
	if err := s.linkProductionJob(lateAction, "origin"); err != nil {
		t.Fatal(err)
	}
	if err := s.linkProductionJob(lateAction, "replacement"); err == nil {
		t.Fatal("lost receipt opened another job")
	}
	if err := s.linkProductionJob(action, "other"); err == nil {
		t.Fatal("job substitution")
	}
	if err := s.linkProductionJob(action, b.NativeJobID); err != nil {
		t.Fatal(err)
	}
	abort := errors.New("injected rollback")
	submit := func(id string, n int64, rollback bool) error {
		return s.repo.Transaction(func(tx *repository.Repository) error {
			task, order := budgetOrderPair(id, n)
			if err := s.bindProductionTask(tx, task, order, b.Domain, b.NativeJobID); err != nil {
				return err
			}
			if err := tx.CreateTaskWithCreditReservation(task, order, 10); err != nil {
				return err
			}
			if rollback {
				return abort
			}
			return nil
		})
	}
	if err := submit("a", 40, true); !errors.Is(err, abort) {
		t.Fatal(err)
	}
	if err := submit("a", 40, false); err != nil {
		t.Fatal(err)
	}
	if err := submit("a", 10, false); err == nil {
		t.Fatal("duplicate debit")
	}
	if err := submit("b", 31, false); err == nil {
		t.Fatal("subtasks exceeded native grant")
	}
	if err := s.repo.RefundBillingOrder("o-a", "test"); err != nil {
		t.Fatal(err)
	}
	if err := submit("b", 31, false); err == nil {
		t.Fatal("refund restored approval")
	}
	if err := submit("b", 20, false); err != nil {
		t.Fatal(err)
	}
	if err := s.repo.MarkBillingUncertain("o-b", "awaiting receipt"); err != nil {
		t.Fatal(err)
	}
	raw, err := s.productionBudget("user", head.ID)
	if err != nil {
		t.Fatal(err)
	}
	view := raw
	if view.TaskCount != 2 || view.AuthorizedMicrocredits != 70 || view.RemainingMicrocredits != 30 || view.RefundedMicrocredits != 40 || view.UncertainMicrocredits != 20 || view.UnissuedMicrocredits != 10 || !view.RequiresReview {
		t.Fatalf("wrong exposure %+v", view)
	}
	var acct model.CreditAccount
	if err := db.First(&acct, "user_id = ?", "user").Error; err != nil || acct.AvailableMicrocredits != 9980 || acct.ReservedMicrocredits != 20 {
		t.Fatalf("wallet mismatch, %v %+v", err, acct)
	}
	if _, err := s.productionBudget("other", head.ID); err == nil {
		t.Fatal("cross-user read")
	}
	head.PauseRequested = true
	if err := s.repo.SaveAgentProduction(head, head.ControlRevision); err != nil {
		t.Fatal(err)
	}
	if err := submit("c", 1, false); err == nil {
		t.Fatal("paused work admitted")
	}
	task, order := budgetOrderPair("manual", 20)
	if err := s.bindProductionTask(s.repo, task, order, "ecommerce", "manual"); err != nil {
		t.Fatal(err)
	}
	if err := bindRequiredProductionTask(s.repo, task, order, "ecommerce", "manual"); err == nil {
		t.Fatal("missing required binding")
	}
}

func TestAgentProductionBudgetConcurrentApprovals(t *testing.T) {
	s, _, head := budgetProductionFixture(t, 100*CreditScale)
	gate := make(chan struct{})
	done := make(chan error, 2)
	for _, key := range []string{"first", "second"} {
		go func() {
			<-gate
			done <- s.repo.Transaction(func(tx *repository.Repository) error {
				return reserveProductionAction(tx, budgetDecision(key, 60*CreditScale))
			})
		}()
	}
	close(gate)
	accepted, denied := 0, 0
	for range 2 {
		err := <-done
		var appErr *AppError
		if err == nil {
			accepted++
		} else if errors.As(err, &appErr) && appErr.Status == 400 {
			denied++
		} else {
			t.Fatal(err)
		}
	}
	if accepted != 1 || denied != 1 {
		t.Fatalf("accepted %d denied %d", accepted, denied)
	}
	if err := s.checkProductionSpend("user", head.ID, 40*CreditScale); err != nil {
		t.Fatal(err)
	}
	if err := s.checkProductionSpend("user", head.ID, 40*CreditScale+1); err == nil {
		t.Fatal("overspend")
	}
}

func TestAgentProductionBudgetAcrossTurns(t *testing.T) {
	s, db, head := budgetProductionFixture(t, 100)
	state := cloudAgentRuntime{}
	state.Request.Production = &AgentProductionIntent{ID: head.ID, Revision: 1}
	state.Request.Budget.MaxCredits = 1
	first := &model.CloudAgentExecution{ID: "first", UserID: "user", Status: "running", ConversationID: "first", Revision: 1}
	second := &model.CloudAgentExecution{ID: "second", UserID: "user", Status: "running", ConversationID: "first", Revision: 1}
	if err := db.Create([]*model.CloudAgentExecution{first, second}).Error; err != nil {
		t.Fatal(err)
	}
	send := func(run *model.CloudAgentExecution, id string, amount int64) error {
		task, o := budgetOrderPair(id, amount)
		task.AgentRunID = run.ID
		return s.repo.Transaction(func(tx *repository.Repository) error {
			if err := cloudAgentCheckBudgetAdmission(tx, run, &state, o); err != nil {
				return err
			}
			return tx.CreateTaskWithCreditReservation(task, o, 10)
		})
	}
	if err := send(first, "text", 45); err != nil {
		t.Fatal(err)
	}
	if err := send(second, "check", 56); err == nil {
		t.Fatal("second turn reset cap")
	}
	if err := send(second, "check", 55); err != nil {
		t.Fatal(err)
	}
	if left, err := s.cloudAgentRemainingBudget(second, &state); err != nil || left != 0 {
		t.Fatalf("left %d %v", left, err)
	}
	if left, err := s.cloudAgentDispatchBudget(second, &state, "check"); err != nil || left != 55 {
		t.Fatalf("double-counted dispatch %d %v", left, err)
	}
	if err := s.repo.Transaction(func(tx *repository.Repository) error { return cloudAgentCheckBudgetAdmission(tx, second, &state, nil) }); err == nil {
		t.Fatal("unknown charge treated as free")
	}
	state.Request.BranchID = "another"
	if err := send(second, "wrong-branch", 0); err == nil {
		t.Fatal("branch inherited parent authority")
	}
}

func TestAgentProductionBudgetNativeAndAgentShareOneTurn(t *testing.T) {
	s, db, head := budgetProductionFixture(t, 100*CreditScale)
	run := &model.CloudAgentExecution{ID: head.RootRunID, UserID: head.UserID, Status: "running", ConversationID: head.ConversationID, Revision: 1}
	if err := db.Create(run).Error; err != nil {
		t.Fatal(err)
	}
	state := cloudAgentRuntime{RuntimeRunID: run.ID}
	state.Request.Production = &AgentProductionIntent{ID: head.ID, MaxCredits: 100, Revision: 1}
	state.Request.Budget.MaxCredits = 10
	check := func(amount int64) error {
		return s.checkProductionRunSpend(run.UserID, head.ID, run.ID, &state, amount)
	}
	approve := func(b *model.AgentProductionBinding) error {
		return s.repo.Transaction(func(tx *repository.Repository) error { return reserveProductionAction(tx, b, &state) })
	}
	expensive := budgetDecision("large", 80*CreditScale)
	if check(expensive.AuthorizedMicrocredits) == nil || approve(expensive) == nil {
		t.Fatal("production cap bypassed lower turn budget")
	}
	approved := budgetDecision("part", 6*CreditScale)
	if err := approve(approved); err != nil {
		t.Fatal(err)
	}
	if err := approve(approved); err != nil {
		t.Fatal("grant replay charged twice", err)
	}
	if err := check(4 * CreditScale); err != nil {
		t.Fatal(err)
	}
	if check(4*CreditScale+1) == nil {
		t.Fatal("pending grant ignored")
	}
	if err := db.Model(&model.CreditAccount{}).Where("user_id = ?", run.UserID).UpdateColumn("available_microcredits", 100*CreditScale).Error; err != nil {
		t.Fatal(err)
	}
	a := productionAction{Mode: "execute", UserID: run.UserID, RunID: run.ID, ProductionID: head.ID, Domain: approved.Domain, Action: approved.Action, StepID: approved.StepID, ProjectID: approved.ProjectID, ApprovalID: approved.ApprovalID, OperationKey: approved.OperationKey}
	if err := s.linkProductionJob(a, approved.NativeJobID); err != nil {
		t.Fatal(err)
	}
	if err := s.repo.Transaction(func(tx *repository.Repository) error {
		task, order := budgetOrderPair("native", 2*CreditScale)
		if err := s.bindProductionTask(tx, task, order, approved.Domain, approved.NativeJobID); err != nil {
			return err
		}
		return tx.CreateTaskWithCreditReservation(task, order, 10)
	}); err != nil {
		t.Fatal(err)
	}
	if err := check(4 * CreditScale); err != nil {
		t.Fatal("native order charged twice", err)
	}
	send := func(n int64) error {
		return s.repo.Transaction(func(tx *repository.Repository) error {
			task, o := budgetOrderPair("model", n)
			task.AgentRunID = run.ID
			if err := cloudAgentCheckBudgetAdmission(tx, run, &state, o); err != nil {
				return err
			}
			return tx.CreateTaskWithCreditReservation(task, o, 10)
		})
	}
	if send(4*CreditScale+1) == nil {
		t.Fatal("model bypassed approved native grant")
	}
	if err := send(4 * CreditScale); err != nil {
		t.Fatal(err)
	}
	if check(1) == nil || approve(budgetDecision("after", 1)) == nil {
		t.Fatal("new action ignored model charge")
	}
	if err := s.checkProductionSpend(run.UserID, head.ID, 90*CreditScale); err != nil {
		t.Fatal(err)
	}
}

func TestAgentProductionBudgetPagedUsageAndStaleQuote(t *testing.T) {
	s, db, head := budgetProductionFixture(t, 150)
	quote := budgetDecision("quoted", 10)
	quote.ApprovalID = ""
	quote.PayloadJSON = `{"authorizationRevision":1}`
	if err := s.repo.CreateAgentProductionBinding(quote); err != nil {
		t.Fatal(err)
	}
	head.AuthorizationRevision++
	head.BudgetLimitMicrocredits = 200
	if err := s.repo.SaveAgentProduction(head, head.ControlRevision); err != nil {
		t.Fatal(err)
	}
	quote.ApprovalID = "previous"
	if err := s.repo.Transaction(func(tx *repository.Repository) error {
		return reserveProductionAction(tx, quote)
	}); err == nil {
		t.Fatal("stale quote committed after budget change")
	}

	// Archived tasks retain their original wallet receipts. Crossing a
	// page boundary must not duplicate orders or sum overlapping polls.
	var orders []model.BillingOrder
	var refs []model.AgentProductionBinding
	for i := 0; i < 130; i++ {
		id := fmt.Sprintf("archived-%03d", i)
		_, order := budgetOrderPair(id, 1)
		order.Status, order.ActualAmountMicrocredits = model.BillingStatusSettled, 1
		if i > 0 {
			order.UsageAvailable, order.UsageSource = true, "provider"
			order.InputTokens, order.OutputTokens = 2, 1
		}
		orders = append(orders, *order)
		ref := productionBudgetEntry(quote, "debit", productionBudgetKey("order", id), 1)
		ref.ReceiptRef, ref.TaskID, ref.OrderID = order.ID, id, order.ID
		refs = append(refs, ref)
	}
	if err := db.CreateInBatches(orders, 5).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.CreateInBatches(refs, 20).Error; err != nil {
		t.Fatal(err)
	}
	usage := model.ApiCallLog{ID: "poll", UserID: head.UserID, TaskID: orders[0].TaskID, BillingOrderID: orders[0].ID, RequestKind: "poll", Status: model.ApiCallStatusSucceeded, UsageAvailable: true, InputTokens: 2, OutputTokens: 1}
	if err := db.Create(&usage).Error; err != nil {
		t.Fatal(err)
	}
	raw, err := s.productionBudget(head.UserID, head.ID)
	if err != nil {
		t.Fatal(err)
	}
	summary := raw
	if !summary.CostKnown || !summary.UsageKnown || summary.InputTokens != 260 || summary.OutputTokens != 130 || summary.TaskCount != 130 || summary.RemainingMicrocredits != 70 || summary.SettledMicrocredits != 130 {
		t.Fatalf("incorrect paged totals %+v", summary)
	}
}
