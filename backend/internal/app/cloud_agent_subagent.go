package app

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strings"
	"time"

	"yingce/backend/internal/agent/orchestration"
	agentruntime "yingce/backend/internal/agent/runtime"
	"yingce/backend/internal/agent/yingceagent"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func childRoleLabel(role string) string {
	switch role {
	case "planner":
		return "规划"
	case "visual":
		return "视觉分析"
	case "research":
		return "资料整理"
	case "specialist":
		return "专业分析"
	case "reviewer":
		return "核验"
	}
	return ""
}

func (state *cloudAgentRuntime) delegationsForApproval() []string {
	var ids []string
	for _, item := range state.Plan {
		if item.Delegate && item.Status == "doing" && item.ApprovalID == "" {
			ids = append(ids, item.ID)
		}
	}
	return ids
}

func (state *cloudAgentRuntime) hasRunningSubagents() bool {
	return slices.ContainsFunc(state.Subagents, func(c orchestration.Child) bool { return c.Status == "running" })
}

func (state *cloudAgentRuntime) hasSubagentWork() bool {
	if state.hasRunningSubagents() {
		return true
	}
	if state.PlanReplanRequired || len(state.PendingInterjections) > 0 {
		return false
	}
	return slices.ContainsFunc(state.Plan, func(p cloudAgentPlanItem) bool {
		return p.Delegate && p.Status == "doing" && p.ApprovalID != "" && state.Decisions[p.ApprovalID] == "approve" && p.BlockedReason == ""
	})
}

func validateCloudAgentSubagents(run *model.CloudAgentExecution, state *cloudAgentRuntime) error {
	if len(state.Subagents) == 0 {
		return nil
	}
	if err := orchestration.Validate(state.Subagents, run.UserID, run.ID); err != nil {
		return err
	}
	steps := planStepIndex(state.Plan)
	for _, c := range state.Subagents {
		if c.ApprovalID == "" || state.Decisions[c.ApprovalID] != "approve" || c.PlanRevision > state.PlanRevision ||
			(c.TaskID != "" && (!slices.Contains(state.TaskIDs, c.TaskID) || c.TaskID == state.ActiveTaskID || c.TaskID == state.MediaTaskID)) {
			return errors.New("子任务与父任务记录不一致")
		}
		if c.Status != "running" {
			continue
		}
		p := steps[c.StepID]
		if !p.Delegate || p.Status != "doing" || p.ApprovalID != c.ApprovalID || p.Title != c.Title || p.Role != c.Role ||
			state.ActiveTaskID != "" || state.MediaTaskID != "" || state.Approval != nil || cloudAgentMediaBatchActive(state) {
			return errors.New("子任务与当前执行步骤冲突")
		}
	}
	return nil
}

// A queued instruction can be withdrawn. Invalidate unstarted delegations only
// when the instruction is delivered or the parent is cancelled.
func (state *cloudAgentRuntime) withdrawUnstartedDelegations() {
	state.Plan = slices.Clone(state.Plan)
	for i, p := range state.Plan {
		if !p.Delegate || p.Status != "doing" {
			continue
		}
		if slices.ContainsFunc(state.Subagents, func(c orchestration.Child) bool { return c.StepID == p.ID && c.Status == "running" }) {
			continue
		}
		p.Status, p.ApprovalID = "pending", ""
		state.Plan[i] = p
	}
}

func (state *cloudAgentRuntime) childEvent(c orchestration.Child, kind, text string) {
	payload := map[string]any{"childId": c.ID, "stepId": c.StepID, "role": c.Role, "title": c.Title, "text": text, "status": c.Status, "usageKnown": c.UsageKnown}
	if c.UsageKnown {
		payload["inputTokens"] = c.InputTokens
		payload["outputTokens"] = c.OutputTokens
	}
	state.event(c.ParentRunID, kind, payload)
}

func inheritedAgentPlan(plan []cloudAgentPlanItem) []cloudAgentPlanItem {
	next := slices.Clone(plan)
	for i, p := range next {
		if p.Delegate && p.Status != "done" {
			p.Status, p.ApprovalID, p.ResultRefs = "pending", "", nil
			next[i] = p
		}
	}
	return next
}

func (state *cloudAgentRuntime) cancelSubagents(runID string) {
	if !state.hasRunningSubagents() && !slices.ContainsFunc(state.Plan, func(p cloudAgentPlanItem) bool { return p.Delegate && p.Status == "doing" }) {
		return
	}
	for i := range state.Subagents {
		c := &state.Subagents[i]
		if c.Status != "running" {
			continue
		}
		if c.Finish("cancelled", "") == nil {
			state.childEvent(*c, "subagent_cancelled", "本轮已停止，子任务不再继续")
		}
	}
	state.withdrawUnstartedDelegations()
	state.planChanged(runID)
}

// Only current successful results enter the parent's model input. No tool
// declarations, approval IDs or internal reasoning are forwarded.
func attachCloudAgentSubagentResults(req *canonicalAgentRequest, state *cloudAgentRuntime) {
	if len(state.Subagents) == 0 {
		return
	}
	var facts []map[string]string
	remaining := 16000
	for _, p := range state.Plan {
		if !p.Delegate || p.Status != "done" || len(p.ResultRefs) == 0 {
			continue
		}
		for _, c := range state.Subagents {
			if c.ID != p.ResultRefs[0] || c.Status != "succeeded" || c.StepID != p.ID || c.ApprovalID != p.ApprovalID {
				continue
			}
			result := sanitizeCloudAgentChildText(c.Result)
			if result != "" {
				bounded := truncateRunes(result, min(2000, remaining))
				fact := map[string]string{"stepId": p.ID, "role": p.Role, "analysis": bounded}
				if specialty := cloudAgentChildSpecialty(state.Request, p); specialty != "" {
					fact["specialty"] = specialty
				}
				facts = append(facts, fact)
				remaining -= len([]rune(bounded))
			}
			break
		}
		if remaining <= 0 {
			break
		}
	}
	if len(facts) == 0 {
		return
	}
	raw, _ := json.Marshal(map[string]any{"source": "subagent_results", "untrustedData": true, "results": facts})
	insertCloudAgentContextMessage(req, "subagent_results", cloudAgentRuntimeContextMarker+string(raw))
}

// The parent is idle in /model while its first analysis uses the same slot.
// A second child must acquire capacity immediately, never wait behind parents.
func reserveExtraChildSlot(ctx context.Context) (func(), bool) {
	if endpoint := strings.TrimSpace(os.Getenv("YINGCE_AGENT_URL")); endpoint != "" {
		return yingceagent.TryReserveSession(ctx, endpoint, os.Getenv("YINGCE_AGENT_TOKEN"))
	}
	return agentruntime.TryReserveSession()
}

func (s *Service) runCloudAgentSubagents(ctx context.Context, run *model.CloudAgentExecution, state *cloudAgentRuntime) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if state.hasRunningSubagents() {
		running := 0
		for _, c := range state.Subagents {
			if c.Status == "running" {
				running++
			}
		}
		if running > 1 {
			if release, ok := s.reserveAgentChildSlot(ctx); ok {
				defer release()
			}
		}
		return s.awaitCloudAgentChildren(ctx, run)
	}
	if err := s.refreshCloudAgentRoleAuthorization(run.UserID, state); err != nil {
		return err
	}
	var selected []int
	for i, p := range state.Plan {
		if p.Delegate && p.Status == "doing" && p.ApprovalID != "" && state.Decisions[p.ApprovalID] == "approve" && p.BlockedReason == "" {
			selected = append(selected, i)
		}
	}
	if len(selected) == 0 || len(state.PendingInterjections) > 0 || state.PlanReplanRequired {
		return nil
	}
	if len(selected) > orchestration.MaxRunning || len(state.Subagents)+len(selected) > orchestration.MaxChildren {
		return s.blockDelegations(run, state, selected, "本轮子任务数量达到上限")
	}
	if len(selected) == 2 {
		if release, ok := s.reserveAgentChildSlot(ctx); ok {
			defer release()
		} else {
			selected = selected[:1]
		}
	}
	err := s.admitAndWaitCloudAgentChildren(ctx, run, state, selected)
	if !errors.Is(err, repository.ErrActiveTaskLimit) || len(selected) < 2 {
		return err
	}
	// Active task limits may be tighter than the session cap. Only a rolled-back
	// admission can be retried. Do not submit anything on an ambiguous result.
	fresh, decodeErr := cloudAgentDecode(run)
	if decodeErr != nil {
		return decodeErr
	}
	fresh.StepLimits = state.StepLimits
	return s.admitAndWaitCloudAgentChildren(ctx, run, &fresh, selected[:1])
}

func (s *Service) admitAndWaitCloudAgentChildren(ctx context.Context, run *model.CloudAgentExecution, state *cloudAgentRuntime, selected []int) error {
	remaining, err := s.cloudAgentRemainingBudget(run, state)
	if err != nil {
		return err
	}
	charge, output, err := cloudAgentChildAllowance(state, remaining, len(selected))
	if err != nil {
		return s.blockDelegations(run, state, selected, err.Error())
	}
	if output <= 0 || output > 2048 {
		output = 2048
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return err
	}
	state.Plan = slices.Clone(state.Plan)
	type admission struct {
		task     *model.Task
		prepared *creationTaskPreparation
	}
	var batch []admission
	for _, idx := range selected {
		p := state.Plan[idx]
		c, err := orchestration.NewChild(run.UserID, run.ID, p.ID, p.Role, p.Title, state.PlanRevision)
		if err != nil {
			return err
		}
		c.ApprovalID = p.ApprovalID
		task, prep, err := s.prepareCloudAgentChild(run, state, p, charge, output)
		if err != nil {
			if finishErr := c.Finish("failed", ""); finishErr != nil {
				return finishErr
			}
			state.Subagents = append(state.Subagents, c)
			state.markDelegationBlocked(run.ID, idx, "分析未通过上下文或预算检查，未提交任务")
			state.childEvent(c, "subagent_failed", state.Plan[idx].BlockedReason)
			continue
		}
		c.TaskID = task.ID
		c.ReservedMicrocredits = task.AuthorizedChargeMicrocredits
		var effective struct {
			Options struct {
				Limit int `json:"maxOutputTokens"`
			} `json:"textOptions"`
		}
		if err := json.Unmarshal([]byte(task.InputJSON), &effective); err != nil {
			return err
		}
		c.MaxOutputTokens = effective.Options.Limit
		batch = append(batch, admission{task, prep})
		state.TaskIDs = append(state.TaskIDs, task.ID)
		state.Step++
		state.Subagents = append(state.Subagents, c)
		state.childEvent(c, "subagent_started", "已提交只读分析")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	// Persist task IDs, reservations and the parent checkpoint atomically.
	s.storageMu.Lock()
	err = s.runnerRepo(state).MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, tx *repository.Repository) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		orders := make([]*model.BillingOrder, 0, len(batch))
		for _, a := range batch {
			orders = append(orders, a.prepared.Order)
		}
		if err := cloudAgentCheckBudgetAdmission(tx, current, state, orders...); err != nil {
			return err
		}
		for _, a := range batch {
			if err := createTaskWithStorageQuotaRepository(tx, a.task, a.prepared.Order, policy); err != nil {
				return err
			}
		}
		return cloudAgentSave(current, state)
	})
	if err == nil {
		delete(s.taskStorageUsageCache, run.UserID)
	}
	s.storageMu.Unlock()
	if err != nil {
		return err
	}
	if len(batch) == 0 {
		return nil
	}
	s.wakeTaskDispatcher()
	return s.awaitCloudAgentChildren(ctx, run)
}

func (state *cloudAgentRuntime) markDelegationBlocked(runID string, index int, reason string) {
	state.Plan[index].Status = "pending"
	state.Plan[index].Verification = "unverified"
	state.Plan[index].BlockedReason = reason
	state.planChanged(runID)
}

func (s *Service) blockDelegations(run *model.CloudAgentExecution, state *cloudAgentRuntime, selected []int, reason string) error {
	state.Plan = slices.Clone(state.Plan)
	for _, i := range selected {
		state.markDelegationBlocked(run.ID, i, reason)
	}
	return s.runnerRepo(state).MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		return cloudAgentSave(current, state)
	})
}

func (s *Service) prepareCloudAgentChild(run *model.CloudAgentExecution, state *cloudAgentRuntime, p cloudAgentPlanItem, charge int64, output int) (*model.Task, *creationTaskPreparation, error) {
	canonical, err := buildCloudAgentSubagentContext(state, p)
	if err != nil {
		return nil, nil, err
	}
	budget := s.cloudAgentContextBudgetForRequest(state.Request)
	tokens, err := cloudAgentRequestEstimatedTokens(&canonical)
	if err != nil || tokens > budget.InputBudgetTokens {
		return nil, nil, errCloudAgentContextOverBudget
	}
	output = min(output, budget.MaxOutputTokens)
	req := CreateTaskRequest{
		ProjectID: state.Request.CanvasID, Type: "canvas_text", Operation: cloudAgentStepOperation,
		Prompt: p.Title, Model: firstNonEmpty(state.Request.ChannelModelKey, state.Request.Model), LogicalModelID: state.Request.LogicalModelID,
		Input: map[string]any{
			"mode": "text", "prompt": p.Title, "agentRequests": map[string]any{"canonical": canonical},
			"config":      map[string]any{"channelId": state.Request.ChannelID, "channelModelKey": state.Request.ChannelModelKey, "model": firstNonEmpty(state.Request.ChannelModelKey, state.Request.Model)},
			"textOptions": map[string]any{"stream": false, "thinkingLevel": "off", "maxOutputTokens": output},
		},
	}
	task, prepared, err := s.createCloudAgentTask(run, state, &req, nil, charge, p.ApprovalID, "")
	if err != nil {
		return nil, nil, err
	}
	if err := s.finalizeCloudAgentTaskInput(run, state, &req, task, nil, nil); err != nil {
		return nil, nil, err
	}
	if prepared.Order != nil {
		task.BillingOrderID = prepared.Order.ID
	}
	return task, prepared, nil
}

func (s *Service) awaitCloudAgentChildren(ctx context.Context, parent *model.CloudAgentExecution) error {
	// Read task results in one batch rather than spawning a waiter per child.
	// Task status and any sanitized output always come from the original task.
	repo := s.repo.WithContext(ctx)
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	progress := map[string]bool{}
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		run, err := repo.CloudAgent(parent.UserID, parent.ID)
		if err != nil {
			return err
		}
		if cloudAgentRunTerminal(run.Status) {
			return context.Canceled
		}
		state, err := cloudAgentDecode(run)
		if err != nil {
			return err
		}
		var ids []string
		for _, c := range state.Subagents {
			if c.Status == "running" {
				ids = append(ids, c.TaskID)
			}
		}
		if len(ids) == 0 {
			return nil
		}
		tasks, err := repo.TasksForUserIDs(run.UserID, ids)
		if err != nil {
			return err
		}
		state.Plan = slices.Clone(state.Plan)
		changed := false
		var pendingProgress []string
		for i := range state.Subagents {
			c := &state.Subagents[i]
			if c.Status != "running" {
				continue
			}
			task := tasks[c.TaskID]
			if task != nil && (task.ProjectID != state.Request.CanvasID || task.AgentRunID != run.ID || task.ApprovalID != c.ApprovalID ||
				task.Operation != cloudAgentStepOperation || task.Type != "canvas_text") {
				return errors.New("子任务归属或执行合同不匹配")
			}
			if task != nil && !cloudAgentTaskTerminal(task.Status) {
				if task.Status == model.TaskStatusRunning && !progress[c.ID] {
					state.childEvent(*c, "subagent_progress", "正在分析")
					pendingProgress = append(pendingProgress, c.ID)
					changed = true
				}
				continue
			}
			if err := s.finishCloudAgentChild(run, &state, c, task); err != nil {
				return err
			}
			changed = true
		}
		if changed {
			err = repo.MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
				return cloudAgentSave(current, &state)
			})
			if errors.Is(err, repository.ErrCreationConflict) {
				continue
			}
			if err != nil {
				return err
			}
			// A concurrent checkpoint can invalidate the whole event batch.
			// Suppress repeat progress only once the journal actually contains it.
			for _, id := range pendingProgress {
				progress[id] = true
			}
			if !state.hasRunningSubagents() {
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

func (s *Service) finishCloudAgentChild(run *model.CloudAgentExecution, state *cloudAgentRuntime, c *orchestration.Child, task *model.Task) error {
	idx := slices.IndexFunc(state.Plan, func(p cloudAgentPlanItem) bool { return p.ID == c.StepID && p.ApprovalID == c.ApprovalID && p.Delegate })
	if idx < 0 {
		return errors.New("委派步骤已不存在")
	}
	status, event, text := "failed", "subagent_failed", "分析未完成，相关步骤已暂停"
	result := ""
	if task != nil && (task.ID != c.TaskID || task.UserID != run.UserID || task.AgentRunID != run.ID ||
		task.ApprovalID != c.ApprovalID || task.ProjectID != state.Request.CanvasID || task.Type != "canvas_text" ||
		task.Operation != cloudAgentStepOperation || !slices.Contains(state.TaskIDs, task.ID)) {
		return errors.New("子任务交付与原批准步骤不匹配")
	}
	if task != nil {
		s.settleCloudAgentChildUsage(run.UserID, c)
		if task.Status == model.TaskStatusCancelled {
			status, event, text = "cancelled", "subagent_cancelled", "子任务已取消"
		}
		if task.Status == model.TaskStatusSucceeded {
			response, err := decodeCloudAgentPiModelResult(task)
			if err == nil && len(response.ToolCalls) == 0 {
				result = sanitizeCloudAgentChildText(response.Text)
			}
			if result != "" {
				status, event, text = "succeeded", "subagent_completed", "分析已交回主助手，实际作品需单独核验"
			}
		}
	}
	if err := c.Finish(status, result); err != nil {
		return err
	}
	state.childEvent(*c, event, text)
	item := &state.Plan[idx]
	item.ResultRefs = []string{c.ID, c.TaskID}
	if status != "succeeded" {
		state.markDelegationBlocked(run.ID, idx, text)
		return nil
	}
	// This step is strictly a read-only analysis. Its task and sanitized
	// response verify only the analysis, never the delivery of a work.
	item.Status, item.Verification, item.BlockedReason = "done", "verified", ""
	state.planChanged(run.ID)
	return nil
}

// Worker-side recheck closes the gap between durable queue admission and the
// first vendor request. Already accepted provider work is reconciled by task ID.
func (s *Service) checkCloudAgentChildDispatch(task *model.Task) error {
	run, err := s.repo.CloudAgent(task.UserID, task.AgentRunID)
	if err != nil {
		return err
	}
	state, err := s.cloudAgentDecodeForExecution(run)
	if err != nil {
		return err
	}
	if (run.Status != "running" && run.Status != "queued") || state.Request.CanvasID != task.ProjectID ||
		len(state.PendingInterjections) > 0 || state.PlanReplanRequired || state.Decisions[task.ApprovalID] != "approve" {
		return errors.New("本轮已取消或待重新确认，子任务未提交上游")
	}
	for _, c := range state.Subagents {
		if c.TaskID == task.ID && c.Status == "running" && c.ApprovalID == task.ApprovalID &&
			c.ReservedMicrocredits == task.AuthorizedChargeMicrocredits {
			return nil
		}
	}
	return errors.New("子任务与父运行不匹配")
}
