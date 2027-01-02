package app

import (
	"errors"
	"testing"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

const dramaGuardUser = "usr-drama"

// 经真实入队事务和钱包预留，不执行外部模型。
func newDramaBudgetGuard(t *testing.T) (*Service, *fakeDramaBackend, string) {
	t.Helper()
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	if err := fake.db.Create(&model.CreditAccount{UserID: dramaGuardUser, AvailableMicrocredits: 1000}).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.UpdateDramaProduction(project, map[string]any{"budget_microcredits": 100, "price_snapshot_json": ""}); err != nil {
		t.Fatal(err)
	}
	return svc, fake, project
}

func dramaGuardJob(t *testing.T, s *Service, project, kind string) *model.DramaJob {
	t.Helper()
	job := model.DramaJob{ID: newID(), ProjectID: project, Kind: kind, Status: model.DramaJobQueued}
	if err := s.repo.CreateDramaJobs([]model.DramaJob{job}); err != nil {
		t.Fatal(err)
	}
	return &job
}

func dramaGuardOrder(project string, price int64) (*model.Task, *model.BillingOrder) {
	task := &model.Task{ID: newID(), ProjectID: project, UserID: dramaGuardUser, Type: "canvas_text",
		Model: "text", Operation: "text", InputJSON: "{}", Status: model.TaskStatusQueued}
	order := &model.BillingOrder{ID: newID(), TaskID: task.ID, UserID: task.UserID, IdempotencyKey: task.ID,
		ChannelID: "ch", Model: task.Model, Capability: "text", BillingMode: "fixed_request", Quantity: 1,
		UnitPriceMicrocredits: price, AmountMicrocredits: price, ReservedAmountMicrocredits: price,
		MultiplierBasisPoints: 10_000, Status: model.BillingStatusReserved}
	return task, order
}

func assertDramaGuardRejected(t *testing.T, s *Service, task *model.Task, order *model.BillingOrder) {
	t.Helper()
	if _, err := s.repo.Task(task.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("denied task escaped admission: %v", err)
	}
	if order != nil {
		if _, err := s.repo.BillingOrder(order.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
			t.Fatalf("denied reservation escaped admission: %v", err)
		}
	}
}

func TestDramaOrdinaryDispatchReservesWithinProjectBudget(t *testing.T) {
	svc, fake, project := newDramaBudgetGuard(t)
	seedDramaBillingOrder(t, fake.db, project, "paid", model.BillingOrder{Status: model.BillingStatusSettled, AmountMicrocredits: 100, ActualAmountMicrocredits: 80})
	seedDramaBillingOrder(t, fake.db, project, "held", model.BillingOrder{Status: model.BillingStatusUncertain, AmountMicrocredits: 15})
	job := dramaGuardJob(t, svc, project, model.DramaJobBible)
	task, order := dramaGuardOrder(project, 10)
	if _, err := svc.persistDramaTask(job, task, order); !errors.Is(err, errDramaApprovalBudget) {
		t.Fatalf("95 + 10 must exceed budget 100: %v", err)
	}
	assertDramaGuardRejected(t, svc, task, order)
	before, err := svc.repo.DramaJob(project, job.ID)
	if err != nil || before.TaskID != "" || before.Status != model.DramaJobQueued {
		t.Fatalf("rejected dispatch mutated job: %+v %v", before, err)
	}
	task, order = dramaGuardOrder(project, 5)
	if _, err := svc.persistDramaTask(job, task, order); err != nil {
		t.Fatal(err)
	}
	stored, err := svc.repo.Task(task.ID)
	if err != nil || stored.DramaBillingProjectID == nil || *stored.DramaBillingProjectID != project ||
		stored.BillingOrderID != order.ID || stored.AuthorizedChargeMicrocredits != 5 {
		t.Fatalf("missing budget owner or bound: %+v %v", stored, err)
	}
	bill, err := svc.repo.BillingOrder(order.ID)
	if err != nil || bill.ReservedAmountMicrocredits != 5 || !bill.ChargeLimitSet || bill.ChargeLimitMicrocredits != 5 {
		t.Fatalf("uncapped bill: %+v %v", bill, err)
	}
	view, err := svc.DramaCosts(dramaGuardUser, project)
	if err != nil || view.HeldMicrocredits != 20 || view.ChargedMicrocredits != 80 || view.CommittedMicrocredits != 100 {
		t.Fatalf("budget view differs from ledger: %+v %v", view, err)
	}
	var wallet model.CreditAccount
	if err := fake.db.Where("user_id = ?", dramaGuardUser).Take(&wallet).Error; err != nil || wallet.ReservedMicrocredits != 5 {
		t.Fatalf("denied order changed wallet: %+v %v", wallet, err)
	}
}

func TestDramaConcurrentDispatchSharesRemainingBudget(t *testing.T) {
	svc, fake, project := newDramaBudgetGuard(t)
	seedDramaBillingOrder(t, fake.db, project, "prior", model.BillingOrder{Status: model.BillingStatusSettled, AmountMicrocredits: 95, ActualAmountMicrocredits: 95})
	db, err := fake.db.DB()
	if err != nil {
		t.Fatal(err)
	}
	// SQLite 使用一条共享写连接，两个调用方同时放行。
	db.SetMaxOpenConns(1)
	ready := make(chan struct{})
	results := make(chan error, 2)
	for _, kind := range []string{model.DramaJobBible, model.DramaJobPlan} {
		job := dramaGuardJob(t, svc, project, kind)
		task, order := dramaGuardOrder(project, 5)
		go func() {
			<-ready
			_, err := svc.persistDramaTask(job, task, order)
			results <- err
		}()
	}
	close(ready)
	a, b := <-results, <-results
	if !((a == nil && errors.Is(b, errDramaApprovalBudget)) || (b == nil && errors.Is(a, errDramaApprovalBudget))) {
		t.Fatalf("wanted one reservation and one budget denial: %v / %v", a, b)
	}
	usage, err := svc.repo.DramaApprovalUsage(dramaGuardUser, project, "", "")
	if err != nil || usage.ProjectMicrocredits != 100 {
		t.Fatalf("concurrent orders exceeded budget: %+v %v", usage, err)
	}
}

func TestDramaOrderlessDispatchCannotUseExternalGrant(t *testing.T) {
	svc, _, project := newDramaBudgetGuard(t)
	// 站点未启用积分时，普通制作可无订单，外部授权仍要求可核验的订单上限。
	free, _ := dramaGuardOrder(project, 0)
	if _, err := svc.persistDramaTask(dramaGuardJob(t, svc, project, model.DramaJobBible), free, nil); err != nil {
		t.Fatal(err)
	}
	view, err := svc.DramaCosts(dramaGuardUser, project)
	if err != nil || view.CommittedMicrocredits != 0 || len(view.Rows) != 0 {
		t.Fatalf("orderless task booked costs: %+v %v", view, err)
	}
	p := mustDramaProduction(t, svc, project)
	stored, err := readStoredDramaSettings(p.SettingsJSON)
	if err != nil {
		t.Fatal(err)
	}
	stored.Approval, err = newDramaApproval("external-budget", 10, 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	settings, err := stored.encode()
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.UpdateDramaProduction(project, map[string]any{"settings_json": settings}); err != nil {
		t.Fatal(err)
	}
	job := dramaGuardJob(t, svc, project, model.DramaJobPlan)
	task, _ := dramaGuardOrder(project, 0)
	task.ApprovalID = stored.Approval.ID
	if _, err := svc.persistDramaTask(job, task, nil); !errors.Is(err, errDramaApprovalPrice) {
		t.Fatalf("orderless external approval: %v", err)
	}
	assertDramaGuardRejected(t, svc, task, nil)
	task, order := dramaGuardOrder(project, 11)
	task.ApprovalID = stored.Approval.ID
	if _, err := svc.persistDramaTask(job, task, order); !errors.Is(err, errDramaApprovalBudget) {
		t.Fatalf("request exceeded external cap: %v", err)
	}
	assertDramaGuardRejected(t, svc, task, order)
}

func TestDramaPriceIncreasePausesWithoutReservationAndRequiresCurrentQuote(t *testing.T) {
	svc, _, project := newDramaBudgetGuard(t)
	original, initial := dramaGuardOrder(project, 10)
	if _, err := svc.persistDramaTask(dramaGuardJob(t, svc, project, model.DramaJobPlan), original, initial); err != nil {
		t.Fatal(err)
	}
	next, increased := dramaGuardOrder(project, 15)
	// 从真实 dispatch 进入预留事务，替身只提供这次选出的固定报价。
	var blocked *model.DramaJob
	svc.dramaTaskHook = func(_ string, _ CreateTaskRequest, _ *renderProject) (*model.Task, error) {
		var err error
		blocked, err = svc.repo.LatestDramaJob(project, model.DramaJobBible, "")
		if err != nil {
			return nil, err
		}
		return svc.persistDramaTask(blocked, next, increased)
	}
	runDramaTicks(t, svc, project, 1)
	p := mustDramaProduction(t, svc, project)
	if blocked == nil || p.Status != model.DramaStatusPaused || p.PauseReason != errDramaPriceChanged.Error() {
		t.Fatalf("price increase did not pause project: %+v", p)
	}
	assertDramaGuardRejected(t, svc, next, increased)
	view, err := svc.DramaCosts(dramaGuardUser, project)
	if err != nil || view.PendingQuote == nil || view.PendingQuote.PreviousMicrocredits != 10 ||
		view.PendingQuote.AmountMicrocredits != 15 || view.PendingQuote.QuoteRevision == "" || view.CommittedMicrocredits != 10 {
		t.Fatalf("wrong pending quote: %+v %v", view, err)
	}
	revision := view.PendingQuote.QuoteRevision
	if _, err := svc.AcceptDramaPrice("other-user", project, revision); err == nil {
		t.Fatal("another user accepted the price")
	}
	if _, err := svc.AcceptDramaPrice(dramaGuardUser, project, revision+"-stale"); err == nil {
		t.Fatal("stale quote was accepted")
	}
	view, err = svc.AcceptDramaPrice(dramaGuardUser, project, revision)
	if err != nil || view.PendingQuote != nil || view.CommittedMicrocredits != 10 || mustDramaProduction(t, svc, project).Status != model.DramaStatusPaused {
		t.Fatalf("acceptance must not restart or purchase work: %+v %v", view, err)
	}
	if _, err := svc.AcceptDramaPrice(dramaGuardUser, project, revision); err == nil {
		t.Fatal("price acceptance was replayed")
	}
	if err := svc.repo.UpdateDramaProduction(project, map[string]any{"status": model.DramaStatusRunning}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.persistDramaTask(blocked, next, increased); err != nil {
		t.Fatalf("accepted quote was not usable: %v", err)
	}
	after, err := svc.DramaCosts(dramaGuardUser, project)
	if err != nil || after.CommittedMicrocredits != 25 || after.PendingQuote != nil {
		t.Fatalf("expected original 10 plus accepted 15: %+v %v", after, err)
	}
}

func TestDramaLinkedCanvasGuardsOrderAmountAndReassignment(t *testing.T) {
	svc, fake, project := newDramaBudgetGuard(t)
	canvas := model.CanvasProject{ID: newID(), UserID: dramaGuardUser, ProjectID: project, Title: "精修", PayloadJSON: "{}"}
	if err := fake.db.Create(&canvas).Error; err != nil {
		t.Fatal(err)
	}
	seedDramaBillingOrder(t, fake.db, project, "prior", model.BillingOrder{Status: model.BillingStatusSettled, AmountMicrocredits: 95, ActualAmountMicrocredits: 95})
	policy, err := svc.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	submit := func(amount int64) (*model.Task, *model.BillingOrder, error) {
		task, order := dramaGuardOrder(canvas.ID, amount)
		task.DramaBillingProjectID = &project
		task.BillingOrderID = order.ID
		return task, order, reserveTaskWithDramaBudget(svc.repo, task, order, policy)
	}
	task, order, err := submit(10)
	var denied *AppError
	if !errors.As(err, &denied) || denied.Reason != ReasonDramaBudget {
		t.Fatalf("linked canvas exceeded budget: %v", err)
	}
	assertDramaGuardRejected(t, svc, task, order)
	task, _, err = submit(5)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.AssignCanvasToProject(dramaGuardUser, canvas.ID, "new-owner"); err != nil {
		t.Fatal(err)
	}
	persisted, err := svc.repo.Task(task.ID)
	if err != nil || persisted.DramaBillingProjectID == nil || *persisted.DramaBillingProjectID != project {
		t.Fatalf("lost original project on reassignment: %+v %v", persisted, err)
	}
	task, order, err = submit(1)
	if !errors.As(err, &denied) || denied.Status != 409 {
		t.Fatalf("admitted a stale canvas association: %v", err)
	}
	assertDramaGuardRejected(t, svc, task, order)
	view, err := svc.DramaCosts(dramaGuardUser, project)
	if err != nil || view.CommittedMicrocredits != 100 || view.HeldMicrocredits != 5 || view.LegacyCanvasCount != 0 {
		t.Fatalf("reassignment changed original usage: %+v %v", view, err)
	}
}
