package app

import (
	"errors"
	"slices"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Only existing task, wallet and provider receipts can contribute actual cost
// or token usage. A missing receipt must never turn into a free model call.
type CloudAgentBudgetTotals struct {
	AuthorizedMicrocredits int64 `json:"authorizedMicrocredits"`
	SettledMicrocredits    int64 `json:"settledMicrocredits"`
	ReservedMicrocredits   int64 `json:"reservedMicrocredits"`
	RefundedMicrocredits   int64 `json:"refundedMicrocredits"`
	UncertainMicrocredits  int64 `json:"uncertainMicrocredits"`
	InputTokens            int64 `json:"inputTokens"`
	OutputTokens           int64 `json:"outputTokens"`
	CachedTokens           int64 `json:"cachedTokens"`
	CacheWriteTokens       int64 `json:"cacheWriteTokens"`
	KnownUsageTasks        int   `json:"knownUsageTasks"`
	UnknownUsageTasks      int   `json:"unknownUsageTasks"`
	UnknownCostTasks       int   `json:"unknownCostTasks"`
	TaskCount              int   `json:"taskCount"`
	UsageKnown             bool  `json:"usageKnown"`
	CostKnown              bool  `json:"costKnown"`
}

type cloudAgentBudgetItem struct {
	Kind string `json:"kind"`
	CloudAgentBudgetTotals
}

type CloudAgentBudgetSummary struct {
	CloudAgentBudgetTotals
	LimitMicrocredits     int64                  `json:"limitMicrocredits"`
	RemainingMicrocredits int64                  `json:"remainingMicrocredits"`
	EstimatedMicrocredits int64                  `json:"estimatedMicrocredits"`
	EstimateKnown         bool                   `json:"estimateKnown"`
	RequiresReview        bool                   `json:"requiresReview"`
	VisualCalls           int                    `json:"visualCalls"`
	MediaTasks            int                    `json:"mediaTasks"`
	ExternalCalls         int                    `json:"externalCalls"`
	PendingInterjections  int                    `json:"pendingInterjections"`
	Items                 []cloudAgentBudgetItem `json:"items"`
}

func (t *CloudAgentBudgetTotals) add(x CloudAgentBudgetTotals) {
	t.TaskCount += x.TaskCount
	t.AuthorizedMicrocredits += x.AuthorizedMicrocredits
	t.SettledMicrocredits += x.SettledMicrocredits
	t.ReservedMicrocredits += x.ReservedMicrocredits
	t.RefundedMicrocredits += x.RefundedMicrocredits
	t.UncertainMicrocredits += x.UncertainMicrocredits
	t.KnownUsageTasks += x.KnownUsageTasks
	t.UnknownUsageTasks += x.UnknownUsageTasks
	t.UnknownCostTasks += x.UnknownCostTasks
	t.InputTokens += x.InputTokens
	t.OutputTokens += x.OutputTokens
	t.CachedTokens += x.CachedTokens
	t.CacheWriteTokens += x.CacheWriteTokens
	t.UsageKnown = t.KnownUsageTasks > 0 && t.UnknownUsageTasks == 0
	t.CostKnown = t.UnknownCostTasks == 0 && t.ReservedMicrocredits == 0 && t.UncertainMicrocredits == 0
}

func (t *CloudAgentBudgetTotals) addUsage(input, output, cached, write int64) bool {
	if input < 0 || output < 0 || cached < 0 || write < 0 || cached > input || write > input-cached || input == 0 && output == 0 {
		return false
	}
	// Cache hits and writes are included in the input total.
	t.InputTokens += input
	t.OutputTokens += output
	t.CachedTokens += cached
	t.CacheWriteTokens += write
	return true
}

func cloudAgentBudgetCategory(t model.Task) string {
	switch {
	case t.Operation == projectVisionOperation:
		return "vision"
	case t.Type == "canvas_text" && t.Operation == cloudAgentStepOperation && t.ApprovalID != "":
		return "subagent"
	case t.Type == "canvas_text" && t.Operation == "text" && t.AgentRunID != "" && t.ApprovalID != "":
		return "ecommerce"
	}
	switch strings.TrimPrefix(t.Type, "canvas_") {
	case "image":
		return "image"
	case "video":
		return "video"
	case "audio":
		return "audio"
	case "text":
		return "text"
	}
	return "other"
}

// Use the latest successful usage for each order. Video providers may return
// the final numbers on a non-billable poll. Summing polls would inflate usage.
// A formula or manual settlement proves money only, not provider token counts.
func cloudAgentTaskTotals(task model.Task, orders []model.BillingOrder, logs map[string]model.ApiCallLog) (CloudAgentBudgetTotals, bool) {
	t := CloudAgentBudgetTotals{TaskCount: 1}
	review, unknownCost, unknownUsage := false, false, false
	activeOrderSeen := task.BillingOrderID == ""
	hasUsage := false
	// Model text usage must contain a real input count. A video provider may
	// report only generated tokens, so don't impose the text rule on media.
	validInput := func(n int64) bool { return task.Type != "canvas_text" || n > 0 }
	for _, o := range orders {
		if o.ID == task.BillingOrderID {
			activeOrderSeen = true
		}
		authorized := cloudAgentTaskAuthorizedAmount(task, o)
		t.AuthorizedMicrocredits += authorized
		switch o.Status {
		case model.BillingStatusSettled:
			t.SettledMicrocredits += o.ActualAmountMicrocredits
			t.RefundedMicrocredits += o.RefundedAmountMicrocredits
		case model.BillingStatusRefunded:
			t.RefundedMicrocredits += o.RefundedAmountMicrocredits
		case model.BillingStatusReserved, model.BillingStatusRunning:
			reserved := o.ReservedAmountMicrocredits
			if reserved <= 0 {
				reserved = o.AmountMicrocredits
			}
			t.ReservedMicrocredits += reserved
		default:
			t.UncertainMicrocredits += authorized
			review, unknownCost = true, true
		}
		if o.UsageAvailable && o.UsageSource == "provider" && validInput(o.InputTokens) && t.addUsage(o.InputTokens, o.OutputTokens, o.CachedTokens, o.CacheWriteTokens) {
			hasUsage = true
			continue
		}
		usage, ok := logs[o.ID]
		if !ok && len(orders) == 1 {
			usage, ok = logs[""]
		}
		if ok && validInput(usage.InputTokens) && t.addUsage(usage.InputTokens, usage.OutputTokens, usage.CachedTokens, usage.CacheWriteTokens) {
			hasUsage = true
			continue
		}
		if o.Status != model.BillingStatusRefunded {
			unknownUsage = true
		}
	}
	if len(orders) == 0 || !activeOrderSeen {
		unknownCost = true
		if !activeOrderSeen || task.AuthorizedChargeMicrocredits > 0 {
			t.AuthorizedMicrocredits += task.AuthorizedChargeMicrocredits
			t.UncertainMicrocredits += task.AuthorizedChargeMicrocredits
			review = true
		}
		if usage, ok := logs[""]; len(orders) == 0 && ok && validInput(usage.InputTokens) && t.addUsage(usage.InputTokens, usage.OutputTokens, usage.CachedTokens, usage.CacheWriteTokens) {
			hasUsage = true
		} else {
			unknownUsage = true
		}
	}
	if unknownCost {
		t.UnknownCostTasks++
	}
	if unknownUsage || !hasUsage {
		t.UnknownUsageTasks++
	} else {
		t.KnownUsageTasks++
	}
	return t, review
}

func (s *CloudAgentBudgetSummary) addItem(kind string, t CloudAgentBudgetTotals, review bool) {
	s.add(t)
	s.RequiresReview = s.RequiresReview || review
	switch kind {
	case "image", "video", "audio":
		s.MediaTasks++
	case "mcp":
		s.ExternalCalls++
	}
	for i := range s.Items {
		if s.Items[i].Kind == kind {
			s.Items[i].add(t)
			return
		}
	}
	item := cloudAgentBudgetItem{Kind: kind}
	item.add(t)
	s.Items = append(s.Items, item)
}

// Shared projection for a single execution and the bounded skill-usage page.
// A legacy task without a relation can be attributed only by its own persisted
// checkpoint, never by an equal project, model, prompt or timestamp.
func cloudAgentProjectBudgets(rows repository.CloudAgentBudgetRecords, runs []string, legacy bool) map[string]*CloudAgentBudgetSummary {
	summaries := make(map[string]*CloudAgentBudgetSummary, len(runs))
	for _, id := range runs {
		summaries[id] = &CloudAgentBudgetSummary{Items: []cloudAgentBudgetItem{}}
	}
	orders := map[string][]model.BillingOrder{}
	seen := map[string]bool{}
	for _, o := range rows.Orders {
		if o.ID != "" && !seen[o.ID] {
			orders[o.TaskID] = append(orders[o.TaskID], o)
			seen[o.ID] = true
		}
	}
	usage := map[string]map[string]model.ApiCallLog{}
	for _, log := range rows.Usage {
		if !log.UsageAvailable {
			continue
		}
		if usage[log.TaskID] == nil {
			usage[log.TaskID] = map[string]model.ApiCallLog{}
		}
		if _, ok := usage[log.TaskID][log.BillingOrderID]; !ok {
			usage[log.TaskID][log.BillingOrderID] = log
		}
	}
	for _, task := range rows.Tasks {
		id := task.AgentRunID
		if id == "" {
			if _, ok := summaries[task.ID]; ok {
				id = task.ID
			} else if legacy && len(runs) == 1 {
				id = runs[0]
			}
		}
		summary := summaries[id]
		if summary == nil {
			continue
		}
		taskOrders := orders[task.ID]
		delete(orders, task.ID)
		// The control carrier is deliberately non-billable. Pre-Pi roots with
		// actual orders remain included in both the spend and the permission cap.
		if task.ID == id && len(taskOrders) == 0 && task.BillingOrderID == "" {
			continue
		}
		t, review := cloudAgentTaskTotals(task, taskOrders, usage[task.ID])
		kind := cloudAgentBudgetCategory(task)
		// A budget reservation or a cancellation before dispatch does not
		// prove a model call took place. Count confirmed verifications only.
		if (kind == "vision" || kind == "ecommerce") && (task.Status == model.TaskStatusSucceeded || t.KnownUsageTasks > 0 || t.SettledMicrocredits > 0) {
			summary.VisualCalls++
		}
		summary.addItem(kind, t, review)
	}
	if legacy && len(runs) == 1 {
		for taskID, group := range orders {
			t, review := cloudAgentTaskTotals(model.Task{ID: taskID}, group, usage[taskID])
			summaries[runs[0]].addItem("other", t, review)
		}
	}
	for _, call := range rows.External {
		if s := summaries[call.RunID]; s != nil {
			s.addItem("mcp", CloudAgentBudgetTotals{TaskCount: 1, UnknownCostTasks: 1, UnknownUsageTasks: 1}, call.Status != "completed" && call.Status != "running")
		}
	}
	return summaries
}

func (s *Service) cloudAgentBudgetUsage(userID string, runIDs []string) (map[string]CloudAgentBudgetTotals, error) {
	records, err := s.repo.CloudAgentBudgetRecords(userID, runIDs, nil, true)
	if err != nil {
		return nil, err
	}
	out := make(map[string]CloudAgentBudgetTotals, len(runIDs))
	for id, summary := range cloudAgentProjectBudgets(records, runIDs, false) {
		out[id] = summary.CloudAgentBudgetTotals
	}
	return out, nil
}

func (s *Service) cloudAgentBudgetSummary(run *model.CloudAgentExecution, state *cloudAgentRuntime) (*CloudAgentBudgetSummary, error) {
	if state == nil || run == nil || run.UserID == "" || run.ID == "" || s == nil || s.repo == nil {
		return nil, nil
	}
	records, err := cloudAgentBudgetRows(s.repo, run.UserID, run.ID, state, true)
	if err != nil {
		return nil, err
	}
	return summarizeAgentRunBudget(run, state, records), nil
}

// Per-request facts never survive a call or participate in a write decision.
// Always reload here even if a run's revision is unchanged: a settled payment
// or new vision order can arrive after the parent is already terminal.
type cloudAgentPageFacts struct {
	userID      string
	states      map[string]*cloudAgentRuntime
	budgets     map[string]*repository.CloudAgentBudgetRecords
	recovery    *repository.CloudAgentPageRecovery
	productions map[string]*model.AgentProduction
}

func (s *Service) loadCloudAgentPageFacts(userID string, states map[string]*cloudAgentRuntime, failedIDs ...string) (*cloudAgentPageFacts, error) {
	checkpoints := make(map[string][]string, len(states))
	var ids, active []string
	seen := map[string]bool{}
	failed := map[string]bool{}
	for _, id := range failedIDs {
		failed[id] = true
	}
	for id, st := range states {
		if st == nil || id == "" {
			return nil, errors.New("invalid Agent page state")
		}
		checkpoints[id] = append(slices.Clone(st.TaskIDs), projVisionTaskSlots(userID, id)...)
		if st.ActiveTaskID != "" {
			active = append(active, st.ActiveTaskID)
			if !seen[st.ActiveTaskID] {
				ids = append(ids, st.ActiveTaskID)
			}
			seen[st.ActiveTaskID] = true
		}
		run := &model.CloudAgentExecution{ID: id, UserID: userID}
		if failed[id] {
			run.Status = "failed"
		}
		for _, target := range agentRecoveryTargets(run, st) {
			if t := target.TaskID; t != "" && !seen[t] {
				ids = append(ids, t)
				seen[t] = true
			}
		}
	}
	budgets, err := s.repo.CloudAgentPageBudgetRecords(userID, checkpoints)
	if err != nil {
		return nil, err
	}
	recovery, err := s.repo.CloudAgentPageRecovery(userID, ids, active)
	if err != nil {
		return nil, err
	}
	productions, err := s.agentProductionPageHeaders(userID, states)
	if err != nil {
		return nil, err
	}
	return &cloudAgentPageFacts{userID: userID, states: states, budgets: budgets, recovery: recovery, productions: productions}, nil
}
func (f *cloudAgentPageFacts) activeTextDraft(runID, taskID string) string {
	if f == nil || f.recovery == nil || f.states[runID] == nil || f.states[runID].ActiveTaskID != taskID {
		return ""
	}
	task := f.recovery.Tasks[taskID]
	if task == nil || task.UserID != f.userID || task.AgentRunID != "" && task.AgentRunID != runID {
		return ""
	}
	return task.TextDraft
}
func (f *cloudAgentPageFacts) recoveryOptions(run *model.CloudAgentExecution, state *cloudAgentRuntime) []CloudAgentRecoveryOption {
	if f == nil || f.recovery == nil || run == nil || state == nil || f.userID != run.UserID || f.states[run.ID] == nil {
		return nil
	}
	return projectAgentRecoveryOptions(agentRecoveryChoicesFrom(run, state, f.recovery, func(string, []string) (map[string]*model.Task, error) {
		return f.recovery.Tasks, nil
	}))
}
func (f *cloudAgentPageFacts) budgetSummary(run *model.CloudAgentExecution, state *cloudAgentRuntime) *CloudAgentBudgetSummary {
	if f == nil || run == nil || state == nil || run.UserID != f.userID || f.budgets[run.ID] == nil {
		return nil
	}
	return summarizeAgentRunBudget(run, state, *f.budgets[run.ID])
}
func summarizeAgentRunBudget(run *model.CloudAgentExecution, state *cloudAgentRuntime, records repository.CloudAgentBudgetRecords) *CloudAgentBudgetSummary {
	summary := cloudAgentProjectBudgets(records, []string{run.ID}, true)[run.ID]
	summary.LimitMicrocredits = cloudAgentBudgetLimit(state)
	summary.RemainingMicrocredits = max(int64(0), summary.LimitMicrocredits-summary.AuthorizedMicrocredits)
	if summary.LimitMicrocredits < summary.AuthorizedMicrocredits {
		summary.RequiresReview = true
	}
	if _, err := cloudAgentBudgetExposure(records, ""); err != nil {
		summary.RequiresReview = true
		summary.RemainingMicrocredits = 0
	}
	summary.PendingInterjections = len(state.PendingInterjections)
	// Do not continue displaying a superseded quote after a change of plan.
	// Admission always re-quotes the concrete request through taskBillingOrder.
	if summary.PendingInterjections == 0 && !state.PlanReplanRequired && !cloudAgentRunTerminal(run.Status) {
		summary.EstimatedMicrocredits, summary.EstimateKnown = cloudAgentNextQuote(state)
		if summary.EstimateKnown && summary.EstimatedMicrocredits > summary.RemainingMicrocredits {
			summary.RequiresReview = true
		}
	}
	return summary
}

func cloudAgentNextQuote(state *cloudAgentRuntime) (int64, bool) {
	if b := state.MediaBatch; b != nil && b.Phase != cloudAgentMediaBatchPhaseDone {
		total, known := int64(0), false
		for _, i := range b.Items {
			if i.Status == cloudAgentMediaBatchItemPending {
				total += i.Amount
				known = true
			}
		}
		return total, known
	}
	prepared := state.AutoPreparedMedia
	if a := state.Approval; a != nil {
		if a.ProfessionalQuality != nil {
			if a.ProfessionalQuality.ExpiresAtUnix <= time.Now().Unix() {
				return 0, false
			}
			return a.ProfessionalQuality.AmountMicrocredits, true
		}
		if a.Prepared != nil {
			prepared = a.Prepared
		}
	}
	if prepared != nil && prepared.Quote.ExpiresAt.After(time.Now()) {
		return prepared.Quote.AmountMicrocredits, true
	}
	return 0, false
}
