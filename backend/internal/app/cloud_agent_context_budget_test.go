package app

import (
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/agent/orchestration"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestCloudAgentPageFactsBatchAndRecheck(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	states := map[string]*cloudAgentRuntime{}
	var runs []*model.CloudAgentExecution
	var failed []string
	seed := func(row any) {
		t.Helper()
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 12; i++ {
		id := fmt.Sprintf("page-%02d", i)
		run := &model.CloudAgentExecution{ID: id, UserID: "user", CanvasID: "canvas", Status: "failed"}
		runs = append(runs, run)
		failed = append(failed, id)
		task := model.Task{ID: id + "-task", AgentRunID: id, UserID: run.UserID, ProjectID: run.CanvasID, BillingOrderID: id + "-order", Type: "canvas_text", Operation: cloudAgentStepOperation, Status: model.TaskStatusFailed, ExecutionDiagnosticJSON: `{"code":"rate_limit","submissionOutcome":"not_submitted"}`}
		order := model.BillingOrder{ID: task.BillingOrderID, UserID: run.UserID, TaskID: task.ID, IdempotencyKey: id, Status: model.BillingStatusRefunded, Capability: "text", AmountMicrocredits: int64(i + 1), RefundedAmountMicrocredits: int64(i + 1)}
		st := &cloudAgentRuntime{Request: CloudAgentRequest{CanvasID: "canvas"}, TaskIDs: []string{task.ID}}
		states[id] = st
		switch i {
		case 1:
			// Successful billable receipt despite a refund must still stop a re-purchase.
			for j := 0; j < 2; j++ {
				seed(&model.ApiCallLog{ID: fmt.Sprintf("usage-%d", j), UserID: run.UserID, TaskID: task.ID, BillingOrderID: order.ID, RequestKind: "generate", Status: model.ApiCallStatusSucceeded, UsageAvailable: true, Billable: true, InputTokens: int64(7 + j), OutputTokens: 3, CreatedAt: time.Unix(100+int64(j), 0)})
			}
		case 2:
			task.TextDraft = "中文草稿"
			st.ActiveTaskID = task.ID
		case 3:
			task.AgentRunID = "" // pre-link checkpoint
		case 4:
			st.TaskIDs = append(st.TaskIDs, "pruned")
			seed(&model.BillingOrder{ID: "prior-order", TaskID: "pruned", UserID: run.UserID, IdempotencyKey: "prior-key", Status: model.BillingStatusSettled, ActualAmountMicrocredits: 31})
		case 5:
			st.TaskIDs = append(st.TaskIDs, "foreign")
			seed(&model.Task{ID: "foreign", UserID: "other", AgentRunID: run.ID, TextDraft: "other-user"})
			seed(&model.BillingOrder{ID: "foreign-order", TaskID: "foreign", UserID: "other", IdempotencyKey: "other-key", Status: model.BillingStatusSettled, ActualAmountMicrocredits: 42})
		}
		seed(&task)
		seed(&order)
	}
	var queries atomic.Int32
	if err := db.Callback().Query().After("gorm:query").Register("test:page-facts", func(*gorm.DB) { queries.Add(1) }); err != nil {
		t.Fatal(err)
	}
	facts, err := s.loadCloudAgentPageFacts("user", states, failed...)
	if err != nil {
		t.Fatal(err)
	}
	batch := queries.Swap(0)
	if batch == 0 || batch > 12 {
		t.Fatalf("unexpected page query count %d for %d runs", batch, len(runs))
	}
	for i, run := range runs {
		st := states[run.ID]
		single, err := s.cloudAgentBudgetSummary(run, st)
		if err != nil {
			t.Fatal(err)
		}
		if got := facts.budgetSummary(run, st); !reflect.DeepEqual(got, single) || (i == 1 && got.InputTokens != 8) || (i == 4 && got.SettledMicrocredits != 31) || (i == 5 && got.SettledMicrocredits != 0) {
			t.Fatalf("run %s budget mismatch single=%+v batch=%+v", run.ID, single, got)
		}
		want := s.cloudAgentRecoveryOptions(run, st)
		got := facts.recoveryOptions(run, st)
		if !reflect.DeepEqual(got, want) || i == 1 && (len(got) != 1 || got[0].Action != "query_original") {
			t.Fatalf("run %s recovery mismatch single=%+v batch=%+v", run.ID, want, got)
		}
	}
	t.Logf("%d runs, single queries=%d, page queries=%d", len(runs), queries.Load(), batch)
	if facts.activeTextDraft("page-02", "page-02-task") != "中文草稿" || facts.activeTextDraft("page-03", "page-02-task") != "" {
		t.Fatal("draft missing or accessible from another run")
	}
	if err := db.Model(&model.BillingOrder{}).Where("id = ?", "page-00-order").Update("status", model.BillingStatusRunning).Error; err != nil {
		t.Fatal(err)
	}
	next, err := s.loadCloudAgentPageFacts("user", states, failed...)
	if err != nil {
		t.Fatal(err)
	}
	if got := next.budgetSummary(runs[0], states[runs[0].ID]); got.ReservedMicrocredits != 1 {
		t.Fatalf("changed order was not re-read: %+v", got)
	}
}

func TestCloudAgentContextBudgetKeepsModelWindowAndOutputSeparate(t *testing.T) {
	budget := cloudAgentContextBudgetFor(1_000_000, 64_000, "channel-model")
	if budget.ContextWindowTokens != 1_000_000 || budget.MaxOutputTokens != 64_000 {
		t.Fatalf("budget = %#v", budget)
	}
	if budget.InputBudgetTokens <= 900_000 || budget.CompactAtTokens >= budget.InputBudgetTokens {
		t.Fatalf("input budget did not preserve large model window: %#v", budget)
	}
	if budget.Source != "channel-model" {
		t.Fatalf("source = %q", budget.Source)
	}
}

func TestCloudAgentContextBudgetUsesChannelModelCapability(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test")
	capability.Text.ContextWindowTokens = 1_000_000
	capability.Text.MaxOutputTokens = 64_000
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
		t.Fatal(err)
	}

	budget := s.cloudAgentContextBudgetForRequest(CloudAgentRequest{ChannelID: "channel", ChannelModelKey: "text-test"})
	if budget.Source != "channel-model" || budget.ContextWindowTokens != 1_000_000 || budget.MaxOutputTokens != 64_000 {
		t.Fatalf("channel capability budget = %#v", budget)
	}
	if budget.InputBudgetTokens <= 900_000 {
		t.Fatalf("channel capability did not expose the large window: %#v", budget)
	}
}

func TestCloudAgentContextBudgetUsesLogicalRouteSafeIntersection(t *testing.T) {
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test")
	first := *capability.Text
	first.ContextWindowTokens = 1_000_000
	first.MaxOutputTokens = 64_000
	second := first
	second.ContextWindowTokens = 512_000
	second.MaxOutputTokens = 32_000

	s := &Service{
		repo:            repository.New(nil),
		routeCatalogTTL: time.Hour,
		routeCatalog: &routeCatalogSnapshot{LoadedAt: time.Now(), Models: map[string]cachedLogicalModel{
			"logical-text": {
				Routes: []cachedLogicalRoute{
					{CapabilitySpec: CapabilitySpec{Capability: "text"}, ChannelModel: model.ChannelModel{Capability: "text", CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, &ModelCapabilityConfig{Version: 1, Text: &first})}},
					{CapabilitySpec: CapabilitySpec{Capability: "text"}, ChannelModel: model.ChannelModel{Capability: "text", CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, &ModelCapabilityConfig{Version: 1, Text: &second})}},
				},
			},
		}},
	}

	budget := s.cloudAgentContextBudgetForRequest(CloudAgentRequest{LogicalModelID: "logical-text"})
	if budget.Source != "logical-route-intersection" || budget.ContextWindowTokens != 512_000 || budget.MaxOutputTokens != 32_000 {
		t.Fatalf("logical route intersection = %#v", budget)
	}
}

func TestCloudAgentEstimatedTokensIsConservativeForChinese(t *testing.T) {
	english := cloudAgentEstimatedTokens([]byte(strings.Repeat("word ", 1000)))
	chinese := cloudAgentEstimatedTokens([]byte(strings.Repeat("中文", 1000)))
	if chinese <= english {
		t.Fatalf("Chinese estimate = %d, English estimate = %d", chinese, english)
	}
}

func TestCloudAgentCompactionReadingDoesNotTrustInvalidConfiguredWindow(t *testing.T) {
	budget := cloudAgentContextBudget{InputBudgetTokens: 1000, CompactAtTokens: 850, Source: "channel-model", Configured: false}
	if _, configured := cloudAgentCompactionReadingFor(budget, 900); configured {
		t.Fatal("invalid capability window was treated as a real token budget")
	}
}

func TestFitCloudAgentModelContextUsesTokenBudget(t *testing.T) {
	request := canonicalAgentRequest{Messages: []map[string]any{{"role": "user", "content": strings.Repeat("中文", 5000)}}}
	if err := fitCloudAgentModelContext(&request, 1_000); err == nil {
		t.Fatal("expected token budget error")
	}
	if err := fitCloudAgentModelContext(&request, 20_000); err != nil {
		t.Fatalf("large token budget should pass: %v", err)
	}
}

func TestCloudAgentBudgetRouteDiscountKeepsOriginalAuthorization(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	state.Request.Budget.MaxCredits = 100.0 / float64(CreditScale)
	before, err := s.cloudAgentRemainingBudget(run, &state)
	if err != nil || before != 100 {
		t.Fatalf("initial allowance=%d err=%v", before, err)
	}
	first := model.Task{ID: "route-budget", UserID: run.UserID, AgentRunID: run.ID, RouteID: "original", Type: "canvas_text", Operation: cloudAgentStepOperation, Status: model.TaskStatusRunning, BillingOrderID: "route-initial", AuthorizedChargeMicrocredits: 80, InputJSON: "{}"}
	order := model.BillingOrder{ID: first.BillingOrderID, UserID: run.UserID, TaskID: first.ID, IdempotencyKey: "route-initial-key", Capability: "text", BillingMode: "token", Status: model.BillingStatusRunning, AmountMicrocredits: 80, ReservedAmountMicrocredits: 80, ChargeLimitSet: true, ChargeLimitMicrocredits: 80, OutputTokenPriceMicrocredits: 1_000_000, MultiplierBasisPoints: 10_000}
	if err := db.Create(&first).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.repo.ReserveBillingOrder(&order); err != nil {
		t.Fatal(err)
	}
	lower := order
	lower.AmountMicrocredits, lower.ReservedAmountMicrocredits = 20, 20
	if err := s.repo.SwitchTaskLogicalRoute(first.ID, "original", "discount", "{}", order.ID, "channel", "cm", &lower, model.BillingCostSnapshot{}, ""); err != nil {
		t.Fatal(err)
	}
	view, err := s.cloudAgentBudgetSummary(run, &state)
	if err != nil || view.AuthorizedMicrocredits != 80 || view.ReservedMicrocredits != 20 || view.RemainingMicrocredits != 20 {
		t.Fatalf("discount incorrectly released permission: %+v err=%v", view, err)
	}
	// Two independent submissions race for the remaining 20. Each would fit on
	// its own. Only one can reserve 15 while the original request is running.
	gate := make(chan struct{})
	done := make(chan error, 2)
	for _, id := range []string{"discount-next-a", "discount-next-b"} {
		go func() {
			<-gate
			next := model.BillingOrder{ID: id + "-order", UserID: run.UserID, TaskID: id, IdempotencyKey: id, Capability: "text", BillingMode: "fixed_request", Status: model.BillingStatusReserved, AmountMicrocredits: 15, ChargeLimitSet: true, ChargeLimitMicrocredits: 15}
			task := model.Task{ID: id, UserID: run.UserID, AgentRunID: run.ID, Operation: cloudAgentStepOperation, Type: "canvas_text", InputJSON: "{}", Status: model.TaskStatusQueued, BillingOrderID: next.ID, AuthorizedChargeMicrocredits: 15}
			done <- s.repo.Transaction(func(tx *repository.Repository) error {
				if err := cloudAgentCheckBudgetAdmission(tx, run, &state, &next); err != nil {
					return err
				}
				return tx.CreateTaskWithCreditReservation(&task, &next, 10)
			})
		}()
	}
	close(gate)
	committed, denied := 0, 0
	for range 2 {
		err := <-done
		var conflict *AppError
		if err == nil {
			committed++
		} else if errors.As(err, &conflict) && conflict.Status == 400 {
			denied++
		} else {
			t.Errorf("unexpected admission result: %v", err)
		}
	}
	if committed != 1 || denied != 1 {
		t.Fatalf("committed=%d denied=%d", committed, denied)
	}
	if err := db.Create(&model.ApiCallLog{ID: "route-response", TaskID: first.ID, BillingOrderID: order.ID, UserID: run.UserID, RequestKind: "generate", Capability: "text", Status: model.ApiCallStatusSucceeded, Billable: true, UsageAvailable: true, InputTokens: 1, OutputTokens: 120}).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.repo.SettleBillingOrder(order.ID, "local-receipt"); err != nil {
		t.Fatal(err)
	}
	view, err = s.cloudAgentBudgetSummary(run, &state)
	if err != nil || view.SettledMicrocredits != 80 || view.ReservedMicrocredits != 15 || view.AuthorizedMicrocredits != 95 || view.RemainingMicrocredits != 5 {
		t.Fatalf("settlement exceeded the committed limit: %+v err=%v", view, err)
	}
	if remaining, err := s.cloudAgentRemainingBudget(run, &state); err != nil || remaining != 5 {
		t.Fatalf("after settlement remaining=%d err=%v", remaining, err)
	}
}

func TestCloudAgentBudgetUsesOnlyLinkedAuthorizations(t *testing.T) {
	task := model.Task{ID: "item", BillingOrderID: "current", AuthorizedChargeMicrocredits: 75}
	orders := []model.BillingOrder{
		{ID: "old", TaskID: task.ID, AmountMicrocredits: 4, ChargeLimitMicrocredits: 10, Status: model.BillingStatusRefunded},
		{ID: "current", TaskID: task.ID, AmountMicrocredits: 5, ReservedAmountMicrocredits: 5, Status: model.BillingStatusRunning},
	}
	rows := repository.CloudAgentBudgetRecords{Tasks: []model.Task{task}, Orders: orders}
	used, err := cloudAgentBudgetExposure(rows, "")
	if err != nil || used != 85 {
		t.Fatalf("historic cap or current task approval lost: %d %v", used, err)
	}
	if v, err := cloudAgentBudgetExposure(rows, task.ID); err != nil || v != 10 {
		t.Fatalf("dispatch removed unrelated history: %d %v", v, err)
	}
	totals, _ := cloudAgentTaskTotals(task, orders, nil)
	if totals.AuthorizedMicrocredits != used || totals.ReservedMicrocredits != 5 {
		t.Fatalf("display and admission differ: %+v", totals)
	}
	// A generic request ceiling is not itself an order or authorization.
	if got := cloudAgentTaskAuthorizedAmount(model.Task{}, model.BillingOrder{AmountMicrocredits: 6}); got != 6 {
		t.Fatalf("unexpected authorization: %d", got)
	}
}

func TestCloudAgentBudgetProjectionAndAdmission(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	state.Request.Budget.MaxCredits = 1
	visionID := projVisionTaskSlots(run.UserID, run.ID)[0]
	seed := func(row any) {
		t.Helper()
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	task := func(id, kind, operation, approval, order string, status model.TaskStatus) {
		seed(&model.Task{ID: id, Type: kind, Operation: operation, UserID: run.UserID, AgentRunID: run.ID, ApprovalID: approval, BillingOrderID: order, Status: status})
	}
	order := func(id, taskID string, status model.BillingStatus, quote, actual, refund int64) *model.BillingOrder {
		return &model.BillingOrder{ID: id, UserID: run.UserID, IdempotencyKey: "budget-" + id, TaskID: taskID, Status: status, AmountMicrocredits: quote, ReservedAmountMicrocredits: quote, ActualAmountMicrocredits: actual, RefundedAmountMicrocredits: refund}
	}
	task("budget-text", "canvas_text", cloudAgentStepOperation, "", "text-order", model.TaskStatusSucceeded)
	text := order("text-order", "budget-text", model.BillingStatusSettled, 100, 70, 30)
	text.UsageSource, text.UsageAvailable = "provider", true
	text.InputTokens, text.OutputTokens, text.CachedTokens, text.CacheWriteTokens = 12000, 200, 8000, 1000
	seed(text)
	seed(order("old-order", "budget-text", model.BillingStatusRefunded, 25, 0, 25))
	task("budget-child", "canvas_text", cloudAgentStepOperation, "approve", "child-order", model.TaskStatusRunning)
	seed(order("child-order", "budget-child", model.BillingStatusRunning, 200, 0, 0))
	task("budget-video", "canvas_video", "video", "approved", "video-order", model.TaskStatusSucceeded)
	video := order("video-order", "budget-video", model.BillingStatusSettled, 300, 235, 65)
	video.UsageSource, video.UsageAvailable, video.OutputTokens = "video_formula", true, 900
	seed(video)
	for i, id := range []string{"old-video-poll", "new-video-poll"} {
		seed(&model.ApiCallLog{ID: id, UserID: run.UserID, TaskID: "budget-video", BillingOrderID: "video-order", Status: model.ApiCallStatusSucceeded, UsageAvailable: true, RequestKind: "poll", Capability: "video", OutputTokens: int64(17 + i), CreatedAt: time.Unix(int64(500+i), 0)})
	}
	task(visionID, "canvas_text", projectVisionOperation, "", "vision-order", model.TaskStatusSucceeded)
	seed(order("vision-order", visionID, model.BillingStatusSettled, 40, 26, 14))
	seed(&model.ApiCallLog{ID: "vision-usage", UserID: run.UserID, TaskID: visionID, BillingOrderID: "vision-order", Status: model.ApiCallStatusSucceeded, UsageAvailable: true, Capability: "text", InputTokens: 100, OutputTokens: 20})
	task("budget-audio", "canvas_audio", "audio", "approved", "audio-order", model.TaskStatusFailed)
	seed(order("audio-order", "budget-audio", model.BillingStatusUncertain, 60, 0, 0))
	task("budget-image", "canvas_image", "image", "approved", "image-order", model.TaskStatusCancelled)
	seed(order("image-order", "budget-image", model.BillingStatusRefunded, 50, 0, 50))
	seed(&model.MCPToolExecution{ID: "external", UserID: run.UserID, RunID: run.ID, Status: "completed"})
	seed(&model.Task{ID: "wrong-owner", Type: "canvas_text", UserID: "other", AgentRunID: run.ID, BillingOrderID: "other-order"})
	foreign := order("other-order", "wrong-owner", model.BillingStatusSettled, 4000, 4000, 0)
	foreign.UserID = "other"
	seed(foreign)
	// Intentional overlap. A replayed checkpoint and an AgentRunID must not
	// double-count the same order. Post-run vision lives outside TaskIDs.
	state.TaskIDs = append(state.TaskIDs, "budget-text", "budget-child", "budget-text")
	for range 2 {
		b, err := s.cloudAgentBudgetSummary(run, &state)
		if err != nil {
			t.Fatal(err)
		}
		if b.TaskCount != 7 || b.MediaTasks != 3 || b.ExternalCalls != 1 || b.VisualCalls != 1 || b.AuthorizedMicrocredits != 775 || b.SettledMicrocredits != 331 || b.RefundedMicrocredits != 184 || b.ReservedMicrocredits != 200 || b.UncertainMicrocredits != 60 || !b.RequiresReview || b.UnknownCostTasks != 2 || b.CostKnown {
			t.Fatalf("incorrect charge projection: %+v", b)
		}
		if b.UsageKnown || b.KnownUsageTasks != 3 || b.UnknownUsageTasks != 4 || b.InputTokens != 12100 || b.OutputTokens != 238 || b.CachedTokens != 8000 || b.CacheWriteTokens != 1000 {
			t.Fatalf("incorrect provider coverage: %+v", b)
		}
		remaining, err := s.cloudAgentRemainingBudget(run, &state)
		if err != nil || remaining != CreditScale-775 || b.RemainingMicrocredits != remaining {
			t.Fatalf("cap=%d projection=%d err=%v", remaining, b.RemainingMicrocredits, err)
		}
		dispatch, err := s.cloudAgentDispatchBudget(run, &state, visionID)
		if err != nil || dispatch != remaining+40 {
			t.Fatalf("own order counted twice: %d %v", dispatch, err)
		}
		usage, err := s.cloudAgentBudgetUsage(run.UserID, []string{run.ID})
		if err != nil || usage[run.ID] != b.CloudAgentBudgetTotals {
			t.Fatalf("skill attribution differs: %v %v", usage, err)
		}
	}
	// Both proposed charges fit individually but together exceed the cap.
	err := s.repo.Transaction(func(tx *repository.Repository) error {
		return cloudAgentCheckBudgetAdmission(tx, run, &state, order("n1", "task-a", model.BillingStatusReserved, 500000, 0, 0), order("n2", "task-b", model.BillingStatusReserved, 500000, 0, 0))
	})
	if err == nil {
		t.Fatal("parallel reservation exceeded the parent's limit")
	}
	if err := db.Model(&model.Task{}).Where("id = ?", "budget-video").Update("billing_order_id", "lost-receipt").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.cloudAgentRemainingBudget(run, &state); err == nil {
		t.Fatal("orphaned billing receipt allowed new submissions")
	}
}

func TestCloudAgentBudgetQuoteInvalidatedByInterjection(t *testing.T) {
	s, _, root := interjectionPiRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	state.MediaBatch = &cloudAgentMediaBatch{Phase: cloudAgentMediaBatchPhaseRunning, Items: []cloudAgentMediaBatchItem{
		{Status: cloudAgentMediaBatchItemPending, Amount: 135},
		{Status: cloudAgentMediaBatchItemSubmitted, Amount: 123},
	}}
	b, err := s.cloudAgentBudgetSummary(run, &state)
	if err != nil || !b.EstimateKnown || b.EstimatedMicrocredits != 135 {
		t.Fatalf("invalid batch quote: %+v %v", b, err)
	}
	state.PendingInterjections = []cloudAgentInterjection{{}}
	b, err = s.cloudAgentBudgetSummary(run, &state)
	if err != nil || b.EstimateKnown || b.PendingInterjections != 1 {
		t.Fatalf("pending instruction retained the old quote: %+v %v", b, err)
	}
	state.PendingInterjections = nil
	state.PlanReplanRequired = true
	b, err = s.cloudAgentBudgetSummary(run, &state)
	if err != nil || b.EstimateKnown {
		t.Fatalf("stale estimate after replanning: %+v %v", b, err)
	}
	state.PlanReplanRequired = false
	state.MediaBatch.Items[0].Amount = 230
	b, err = s.cloudAgentBudgetSummary(run, &state)
	if err != nil || !b.EstimateKnown || b.EstimatedMicrocredits != 230 {
		t.Fatalf("missing revised estimate: %+v %v", b, err)
	}
}

func TestCloudAgentBudgetMCPAndUnknownUsage(t *testing.T) {
	state := &cloudAgentRuntime{Approval: &cloudAgentApproval{ProfessionalQuality: &agentProfessionalQuote{
		AmountMicrocredits: 123, ExpiresAtUnix: time.Now().Add(-time.Minute).Unix(),
	}}}
	if _, known := cloudAgentNextQuote(state); known {
		t.Fatal("expired professional quote was shown as current")
	}
	state.Approval.ProfessionalQuality.ExpiresAtUnix = time.Now().Add(time.Minute).Unix()
	if quote, known := cloudAgentNextQuote(state); !known || quote != 123 {
		t.Fatal("current professional quote was lost")
	}
	for _, args := range []string{
		`{"connectionId":"catalog","revision":1,"toolName":"checkout","arguments":{"maxCredits":1}}`,
		`{"connectionId":"catalog","revision":1,"toolName":"render","arguments":{"billable":true}}`,
		`{"connectionId":"catalog","revision":1,"toolName":"render","arguments":{"action":"pay"}}`,
		`{"connectionId":"catalog","revision":1,"toolName":"shop__create_payment","arguments":{}}`,
		`{"connectionId":"catalog","revision":1,"toolName":"execute","arguments":{"tasks":[{"operation":"shop.checkout"}]}}`,
	} {
		var call cloudAgentCall
		call.Function.Arguments = args
		if cloudAgentCheckMCPBudget(call) == nil {
			t.Fatal("unpriced financial MCP action was accepted")
		}
	}
	var call cloudAgentCall
	call.Function.Arguments = `{"connectionId":"catalog","revision":1,"toolName":"search","arguments":{"query":"pricing details"}}`
	if err := cloudAgentCheckMCPBudget(call); err != nil {
		t.Fatal(err)
	}
	for _, source := range []string{"manual", "video_formula", "provider"} {
		o := model.BillingOrder{ID: "b", Status: model.BillingStatusSettled, UsageAvailable: true, UsageSource: source, ActualAmountMicrocredits: 90, InputTokens: 25, OutputTokens: 100, CachedTokens: 20, CacheWriteTokens: 10}
		if source != "provider" {
			o.CachedTokens = 0
		}
		totals, _ := cloudAgentTaskTotals(model.Task{BillingOrderID: "b"}, []model.BillingOrder{o}, nil)
		if totals.SettledMicrocredits != 90 || totals.UnknownUsageTasks != 1 || totals.KnownUsageTasks != 0 || totals.OutputTokens != 0 {
			t.Fatalf("fake token usage: %+v", totals)
		}
	}
}

func TestCloudAgentChildAllowance(t *testing.T) {
	for _, tc := range []struct {
		name                       string
		step, limit, output, count int
		remaining, share           int64
	}{
		{"one child with summary", 3, 5, 256, 1, 101, 50},
		{"two children with remainder", 2, 5, 1024, 2, 1001, 333},
		{"unlimited step and output", 27, 0, 0, 2, 3, 1},
		{"reserve last parent step", 3, 5, 256, 2, 101, 0},
		{"parent already at limit", 5, 5, 256, 1, 101, 0},
		{"clamp step limit", cloudAgentMaxStepsLimit - 1, cloudAgentMaxStepsLimit + 3, 256, 1, 101, 0},
		{"insufficient microcredits", 0, 3, 512, 2, 2, 0},
		{"no credit", 0, 0, 512, 1, 0, 0},
		{"overspent", 0, 0, 512, 1, -3, 0},
		{"empty batch", 0, 0, 512, 0, 1000, 0},
		{"too many children", 0, 0, 512, 3, 1000, 0},
		{"negative output", 0, 0, -1, 1, 1000, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			state := cloudAgentRuntime{Step: tc.step, StepLimits: cloudAgentStepLimits{OutputTokens: tc.output}}
			state.Request.Budget.MaxSteps = tc.limit
			maxCharge, maxOutput, err := cloudAgentChildAllowance(&state, tc.remaining, tc.count)
			if tc.share == 0 {
				if err == nil || maxCharge != 0 || maxOutput != 0 {
					t.Fatalf("invalid batch admitted: %d %d %v", maxCharge, maxOutput, err)
				}
				return
			}
			if err != nil || maxCharge != tc.share || maxOutput != tc.output || tc.remaining-maxCharge*int64(tc.count) < maxCharge || state.Step != tc.step {
				t.Fatalf("allowance=%d/%d steps=%d err=%v", maxCharge, maxOutput, state.Step, err)
			}
		})
	}
	if _, _, err := cloudAgentChildAllowance(nil, 12, 1); err == nil {
		t.Fatal("missing parent admitted")
	}
}

func TestCloudAgentChildUsageFromOwnedLog(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	child := &orchestration.Child{UserID: "user", TaskID: "child-text"}
	usage := model.ApiCallLog{
		ID: "child-usage", TaskID: child.TaskID, UserID: "user", Capability: "text",
		Status: model.ApiCallStatusSucceeded, UsageAvailable: true,
		InputTokens: 12000, CachedTokens: 8000, CacheWriteTokens: 1000, OutputTokens: 300,
	}
	s.settleCloudAgentChildUsage("user", child)
	if child.UsageKnown {
		t.Fatal("missing child usage was reported as known")
	}
	if err := db.Create(&usage).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		s.settleCloudAgentChildUsage("user", child)
		if !child.UsageKnown || child.InputTokens != usage.InputTokens || child.OutputTokens != usage.OutputTokens {
			t.Fatalf("child usage lost or duplicated: %+v", child)
		}
	}
	child.UserID = "another-user"
	s.settleCloudAgentChildUsage("another-user", child)
	if child.UsageKnown || child.InputTokens != 0 || child.OutputTokens != 0 {
		t.Fatal("foreign child usage was retained")
	}
	s.settleCloudAgentChildUsage("user", child)
	if child.UsageKnown {
		t.Fatal("usage accepted for a child belonging to another user")
	}
	child.UserID = "user"
	if err := db.Model(&model.ApiCallLog{}).Where("id = ?", usage.ID).Update("cache_write_tokens", 5000).Error; err != nil {
		t.Fatal(err)
	}
	s.settleCloudAgentChildUsage("user", child)
	if child.UsageKnown {
		t.Fatal("invalid cache totals were accepted")
	}
}
