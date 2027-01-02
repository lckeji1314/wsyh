package app

import (
	"encoding/json"
	"errors"
	"math"
	"strings"
	"testing"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

func productionViewFixture(t *testing.T) (*Service, *gorm.DB, *model.AgentProduction) {
	t.Helper()
	s, db, _, _ := creationTestService(t)
	s.legacyCloudAgentRootTask = false
	if err := db.AutoMigrate(&model.AgentProduction{}, &model.AgentProductionBinding{}); err != nil {
		t.Fatal(err)
	}
	req := unboundAgentTestRequest("production-view-create")
	req.PermissionMode = "request_approval"
	req.Production = &AgentProductionIntent{Kind: "general", Goal: "先出样片，批准后继续", MaxCredits: 100}
	root, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	_, state := agentInterjectionState(t, s, root.ID)
	if state.Request.Production == nil {
		t.Fatal("no linked production")
	}
	p, err := s.repo.AgentProduction("user", state.Request.Production.ID, false)
	if err != nil || p.RootRunID != root.ID || p.ControlRevision != 1 || p.BudgetLimitMicrocredits != 100*CreditScale {
		t.Fatalf("invalid production: %v", err)
	}
	return s, db, p
}

func requireProductionHTTPError(t *testing.T, err error, status int) {
	t.Helper()
	var e *AppError
	if !errors.As(err, &e) || e.Status != status {
		t.Fatalf("expected HTTP %d, got %v", status, err)
	}
}

func TestCloudAgentProductionViewIsolationAndPage(t *testing.T) {
	s, db, p := productionViewFixture(t)
	if err := db.Create(&model.User{ID: "other", Username: "other", Status: model.UserStatusActive, Role: model.UserRoleUser}).Error; err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"owner-other", "peer-row"} {
		row := *p
		row.ID, row.RootRunID, row.ConversationID = id, id, id
		if id == "peer-row" {
			row.UserID = "other"
		}
		if err := s.repo.CreateAgentProduction(&row); err != nil {
			t.Fatal(err)
		}
	}
	page, err := s.AgentProductions("user", "", 1)
	if err != nil || len(page.Items) != 1 || page.NextCursor != page.Items[0].ID {
		t.Fatalf("first page: %+v %v", page, err)
	}
	end, err := s.AgentProductions("user", page.NextCursor, 1)
	if err != nil || len(end.Items) != 1 || end.NextCursor != "" || end.Items[0].ID == page.Items[0].ID {
		t.Fatalf("last page: %+v %v", end, err)
	}
	if page.Items[0].ID == "peer-row" || end.Items[0].ID == "peer-row" {
		t.Fatal("foreign row visible")
	}
	if _, err = s.AgentProductionDetail("other", p.ID, "", 5); err == nil {
		t.Fatal("cross-account read accepted")
	}
	requireProductionHTTPError(t, err, 404)
	req := AgentProductionControl{Action: "pause", Revision: 1, IdempotencyKey: "pause-test-1"}
	if _, err = s.ControlAgentProduction(t.Context(), "other", p.ID, req); err == nil {
		t.Fatal("cross-account pause accepted")
	}
	requireProductionHTTPError(t, err, 404)
	if _, err = s.AgentProductions("user", "", 201); err == nil {
		t.Fatal("unbounded page")
	}
	for _, item := range []struct{ id, domain, payload string }{
		{"c", "render", `{"prepared":{"data":"private-note"},"result":{"pending":true}}`},
		{"b", "drama", `{"result":{"waiting":true}}`},
		{"a", "remake", `{"failure":"https://example.invalid/private-note"}`},
		{"z", "budget", `{}`},
	} {
		row := model.AgentProductionBinding{ID: item.id, UserID: p.UserID, ProductionID: p.ID, RunID: p.RootRunID, StepID: "step",
			Domain: item.domain, Action: "quote", ApprovalID: "private-approval", OperationKey: "private-operation-" + item.id,
			InputDigest: "private-digest", PayloadJSON: item.payload}
		if err := s.repo.CreateAgentProductionBinding(&row); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = s.ControlAgentProduction(t.Context(), "user", p.ID, req); err != nil {
		t.Fatal(err)
	}
	detail, err := s.AgentProductionDetail("user", p.ID, "", 2)
	if err != nil || len(detail.Items) != 2 || detail.NextCursor != "b" || !detail.Production.Paused || !detail.Items[0].Pending ||
		!detail.Items[1].Waiting || detail.Items[1].Pending {
		t.Fatalf("detail: %+v %v", detail, err)
	}
	last, err := s.AgentProductionDetail("user", p.ID, detail.NextCursor, 2)
	if err != nil || len(last.Items) != 1 || last.Items[0].Failure == "" || last.NextCursor != "" {
		t.Fatalf("detail last page: %+v %v", last, err)
	}
	raw, err := json.Marshal([]*AgentProductionDetail{detail, last})
	if err != nil || strings.Contains(string(raw), "private-") {
		t.Fatalf("private payload leaked or invalid response: %v", err)
	}
}

func TestCloudAgentProductionControlRaceAndBudget(t *testing.T) {
	s, db, p := productionViewFixture(t)
	ctx := t.Context()
	pause := AgentProductionControl{Action: "pause", Revision: 1, IdempotencyKey: "control-pause"}
	type reply struct {
		v   *AgentProductionView
		err error
	}
	gate, results := make(chan struct{}), make(chan reply, 2)
	for range 2 {
		go func() {
			<-gate
			v, err := s.ControlAgentProduction(ctx, "user", p.ID, pause)
			results <- reply{v, err}
		}()
	}
	close(gate)
	for range 2 {
		got := <-results
		if got.err != nil || !got.v.Paused || got.v.Revision != 2 {
			t.Fatalf("pause replay: %+v %v", got.v, got.err)
		}
	}
	var controls int64
	if err := db.Model(&model.AgentProductionBinding{}).Where("production_id=? AND domain=?", p.ID, "control").Count(&controls).Error; err != nil || controls != 1 {
		t.Fatalf("pause receipts: %d %v", controls, err)
	}
	resume := AgentProductionControl{Action: "resume", Revision: 2, IdempotencyKey: pause.IdempotencyKey}
	_, err := s.ControlAgentProduction(ctx, "user", p.ID, resume)
	requireProductionHTTPError(t, err, 409)
	resume.IdempotencyKey = "control-resume"
	view, err := s.ControlAgentProduction(ctx, "user", p.ID, resume)
	if err != nil || view.Paused || view.Revision != 3 {
		t.Fatalf("resume: %+v %v", view, err)
	}
	view, err = s.ControlAgentProduction(ctx, "user", p.ID, pause)
	if err != nil || view.Paused || view.Revision != 3 {
		t.Fatal("old replay changed newer control")
	}
	lock := model.AgentProductionBinding{ID: "grant-x", UserID: "user", ProductionID: p.ID, RunID: p.RootRunID,
		StepID: "shot", Domain: "budget", Action: "grant", OperationKey: "grant-key", InputDigest: "grant",
		AuthorizedMicrocredits: 60 * CreditScale, PayloadJSON: "{}"}
	if err := s.repo.CreateAgentProductionBinding(&lock); err != nil {
		t.Fatal(err)
	}
	amount := 59.999999
	update := AgentProductionControl{Action: "budget", Revision: 3, MaxCredits: &amount, IdempotencyKey: "control-budget"}
	_, err = s.ControlAgentProduction(ctx, "user", p.ID, update)
	requireProductionHTTPError(t, err, 409)
	amount = 62.123456
	view, err = s.ControlAgentProduction(ctx, "user", p.ID, update)
	if err != nil || view.Revision != 4 || view.MaxCredits != amount {
		t.Fatalf("new budget: %+v %v", view, err)
	}
	saved, err := s.repo.AgentProduction("user", p.ID, false)
	if err != nil || saved.BudgetLimitMicrocredits != 62123456 || saved.AuthorizationRevision != 2 {
		t.Fatalf("budget not persisted: %v", err)
	}
	if err = s.checkProductionSpend("user", p.ID, 2123457); err == nil {
		t.Fatal("budget overrun accepted")
	}
	pause.IdempotencyKey = "stale-pause-key"
	_, err = s.ControlAgentProduction(ctx, "user", p.ID, pause)
	requireProductionHTTPError(t, err, 409)
}

func TestCloudAgentProductionStopPendingApprovalAndRollback(t *testing.T) {
	s, db, p := productionViewFixture(t)
	run, state := agentInterjectionState(t, s, p.RootRunID)
	approvalPauseStage(t, s, db, run, &state)
	req := AgentProductionControl{Action: "stop", Revision: 1, IdempotencyKey: "control-stop"}
	if err := db.Exec("CREATE TRIGGER block_production BEFORE UPDATE OF control_revision ON agent_productions WHEN NEW.control_revision > OLD.control_revision BEGIN SELECT RAISE(ABORT,'injected failure'); END").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.ControlAgentProduction(t.Context(), "user", p.ID, req); err == nil {
		t.Fatal("injected rollback did not reach caller")
	}
	var count int64
	if err := db.Model(&model.AgentProductionBinding{}).Where("production_id=? AND domain=?", p.ID, "control").Count(&count).Error; err != nil || count != 0 {
		t.Fatal("rollback left an idempotency receipt")
	}
	if err := db.Exec("DROP TRIGGER block_production").Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		v, err := s.ControlAgentProduction(t.Context(), "user", p.ID, req)
		if err != nil || !v.Stopped || v.Revision != 2 {
			t.Fatalf("stop: %+v %v", v, err)
		}
	}
	current, err := s.repo.CloudAgent("user", p.RootRunID)
	if err != nil || current.Status != "cancelled" {
		t.Fatalf("original wait survived stop: %v", err)
	}
	_, err = s.ControlAgentProduction(t.Context(), "user", p.ID, AgentProductionControl{Action: "resume", Revision: 2, IdempotencyKey: "resume-after-stop"})
	requireProductionHTTPError(t, err, 409)
}

func TestCloudAgentProductionPageBatchScopeAndFreshness(t *testing.T) {
	s, db, p := productionViewFixture(t)
	run, state := agentInterjectionState(t, s, p.RootRunID)
	reads := 0
	if err := db.Callback().Query().After("gorm:query").Register("test:production-page-group", func(tx *gorm.DB) {
		if tx.Statement.Table == "agent_productions" {
			reads++
		}
	}); err != nil {
		t.Fatal(err)
	}
	states := map[string]*cloudAgentRuntime{run.ID: &state, "next": &state}
	headers, err := s.agentProductionPageHeaders("user", states)
	if err != nil || len(headers) != 1 || headers[p.ID] == nil || headers[p.ID].WindowJSON != "" {
		t.Fatalf("history summaries must omit private windows: %v", err)
	}
	facts := &cloudAgentPageFacts{userID: "user", states: states, productions: headers}
	for id := range states {
		turn := *run
		turn.ID, turn.ConversationID = id, p.ConversationID
		view, err := s.productionViewForRun(&turn, &state, facts)
		if err != nil || view.ID != p.ID || view.Paused {
			t.Fatalf("page header: %+v %v", view, err)
		}
	}
	if reads != 1 {
		t.Fatalf("expected one batch read, got %d", reads)
	}
	wrong := *run
	wrong.ConversationID = "another-branch"
	_, err = s.productionViewForRun(&wrong, &state, facts)
	requireProductionHTTPError(t, err, 404)
	wrong = *run
	wrong.UserID = "another-user"
	_, err = s.productionViewForRun(&wrong, &state, facts)
	requireProductionHTTPError(t, err, 404)
	if _, err = s.ControlAgentProduction(t.Context(), "user", p.ID, AgentProductionControl{
		Action: "pause", Revision: 1, IdempotencyKey: "production-refresh",
	}); err != nil {
		t.Fatal(err)
	}
	next, err := s.CloudAgentRun("user", run.ID)
	if err != nil || next.Production == nil || !next.Production.Paused || next.Production.Revision != 2 {
		t.Fatalf("stale production in new request: %v", err)
	}
}

func TestCloudAgentProductionControlValidation(t *testing.T) {
	request := AgentProductionControl{Action: "budget", Revision: 1, IdempotencyKey: "control-budget"}
	if _, err := validateProductionControl(request); err == nil {
		t.Fatal("omitted budget accepted")
	}
	for _, amount := range []float64{0, -1, 0.0000001, 10.1234567, math.NaN(), math.Inf(1), 1_000_001} {
		request.MaxCredits = &amount
		if _, err := validateProductionControl(request); err == nil {
			t.Fatalf("invalid budget %f accepted", amount)
		}
	}
	for _, amount := range []float64{0.000001, 0.3, 62.123456, 1_000_000} {
		request.MaxCredits = &amount
		if _, err := validateProductionControl(request); err != nil {
			t.Fatalf("valid budget %f: %v", amount, err)
		}
	}
	request.Action = "resume"
	if _, err := validateProductionControl(request); err == nil {
		t.Fatal("resume could silently change budget")
	}
	request.MaxCredits = nil
	request.Action = "approve"
	if _, err := validateProductionControl(request); err == nil {
		t.Fatal("approval masqueraded as a control")
	}
}
