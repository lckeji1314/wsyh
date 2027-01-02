package app

import (
	"context"
	"errors"
	"slices"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/agent/orchestration"
	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Selectors come from a fresh server projection. There is deliberately no
// client-supplied task, order, node, execution mode, model or amount.
type CloudAgentRecoveryRequest struct {
	ExpectedRevision int64  `json:"expectedRevision"`
	StepID           string `json:"stepId,omitempty"`
	CallID           string `json:"callId,omitempty"`
	Action           string `json:"action"`
	IdempotencyKey   string `json:"idempotencyKey"`
}

type CloudAgentRecoveryOption struct {
	StepID string `json:"stepId,omitempty"`
	CallID string `json:"callId,omitempty"`
	TaskID string `json:"taskId,omitempty"`
	Action string `json:"action"`
	Reason string `json:"reason,omitempty"`
}

type CloudAgentRecoveryResult struct {
	CloudAgentRecoveryOption
	RunID    string              `json:"runId"`
	Revision int64               `json:"revision"`
	Status   string              `json:"status"`
	Message  string              `json:"message"`
	Draft    string              `json:"draft,omitempty"`
	Delivery *CloudAgentDelivery `json:"delivery,omitempty"`
	Replayed bool                `json:"replayed,omitempty"`
}

type cloudAgentRecoveryReceipt struct {
	Key         string                   `json:"key"`
	Fingerprint string                   `json:"fingerprint"`
	NodeID      string                   `json:"nodeId,omitempty"`
	Result      CloudAgentRecoveryResult `json:"result"`
}

type agentRecoveryTarget struct {
	CloudAgentRecoveryOption
	reviewTaskID                       string
	originalCallID, nodeID, approvalID string
	delivery, active, batch, rework    bool
}

// A manual persistence retry can finish after the original run stopped.
// Only the last queue receipt for this specific output can authorize the
// second (writeback) half of recovering the same already-produced artifact.
func pendingAgentWriteback(st *cloudAgentRuntime, taskID string) string {
	for i := len(st.RecoveryReceipts) - 1; i >= 0; i-- {
		receipt := st.RecoveryReceipts[i]
		if receipt.Result.Action != "restore_result" || receipt.Result.TaskID != taskID {
			continue
		}
		if receipt.Result.Status == "queued" {
			return receipt.NodeID
		}
		break
	}
	return ""
}

// One tool call can generate many different outputs. Give each original
// task its own stable selector so an action can never pick the first item.
func agentRecoveryTargets(run *model.CloudAgentExecution, st *cloudAgentRuntime) []agentRecoveryTarget {
	var targets []agentRecoveryTarget
	seen := map[string]int{}
	add := func(t agentRecoveryTarget) {
		if t.TaskID != "" {
			if t.TaskID == run.ID || !slices.Contains(st.TaskIDs, t.TaskID) {
				return
			}
			if i, ok := seen[t.TaskID]; ok {
				old := &targets[i]
				old.active = old.active || t.active
				old.batch = old.batch || t.batch
				old.delivery = old.delivery || t.delivery
				old.nodeID = firstNonEmpty(old.nodeID, t.nodeID)
				old.approvalID = firstNonEmpty(old.approvalID, t.approvalID)
				old.StepID = firstNonEmpty(old.StepID, t.StepID)
				old.originalCallID = firstNonEmpty(old.originalCallID, t.originalCallID)
				return
			}
			seen[t.TaskID] = len(targets)
			t.CallID = "original-" + creationHash([]string{run.ID, t.TaskID})[:32]
		} else {
			if t.StepID == "" && t.originalCallID == "" {
				return
			}
			t.CallID = t.originalCallID
		}
		targets = append(targets, t)
	}
	if st.Delivery != nil {
		for _, item := range st.Delivery.Items {
			if item.Reason == "operation_undone" {
				continue
			}
			if item.Tool == agenttool.EcommerceQualityCheck {
				// A review can belong to a different project and may have been
				// submitted outside Agent. Recheck the frozen selection through
				// its original service, never through ordinary task recovery.
				idx := item.SourceIndex
				if idx == nil || *idx < 0 || *idx >= len(st.Request.ProfessionalSources) || st.Request.ProfessionalSources[*idx].Type != "ecommerce" ||
					item.CallID == "" || item.ReviewID == "" || item.TaskID == "" {
					continue
				}
				selector := "review-" + creationHash([]any{run.ID, item.CallID, *idx, item.ReviewID, item.TaskID})[:32]
				targets = append(targets, agentRecoveryTarget{
					CloudAgentRecoveryOption: CloudAgentRecoveryOption{StepID: item.StepID, CallID: selector, Reason: item.Reason},
					originalCallID:           item.CallID, reviewTaskID: item.TaskID, delivery: true,
				})
				continue
			}
			if item.Status == "verified" && !deliveryCanvasWrite(item.Tool) && !deliveryProfessional(item.Tool) && item.TaskID == "" {
				continue
			}
			add(agentRecoveryTarget{CloudAgentRecoveryOption: CloudAgentRecoveryOption{StepID: item.StepID, TaskID: item.TaskID, Reason: item.Reason}, originalCallID: item.CallID, nodeID: item.NodeID, delivery: true, rework: item.Status == "failed" || item.Status == "blocked"})
		}
	}
	for _, taskID := range []string{st.MediaTaskID, st.ActiveTaskID} {
		if taskID != "" {
			add(agentRecoveryTarget{CloudAgentRecoveryOption: CloudAgentRecoveryOption{TaskID: taskID}, active: true})
		}
	}
	if b := st.MediaBatch; b != nil {
		for _, item := range b.Items {
			if item.taskID() == "" || item.Status != cloudAgentMediaBatchItemFailed && item.Status != cloudAgentMediaBatchItemSubmitted {
				continue
			}
			add(agentRecoveryTarget{CloudAgentRecoveryOption: CloudAgentRecoveryOption{TaskID: item.taskID()}, nodeID: item.NodeID, approvalID: b.ID, originalCallID: b.CallID, batch: true, active: b.active() && item.Status == cloudAgentMediaBatchItemSubmitted})
		}
	}
	for _, c := range st.Subagents {
		if c.TaskID != "" && (c.Status == "running" || c.Status == "failed") {
			add(agentRecoveryTarget{CloudAgentRecoveryOption: CloudAgentRecoveryOption{StepID: c.StepID, TaskID: c.TaskID}, approvalID: c.ApprovalID, active: c.Status == "running"})
		}
	}
	for _, r := range st.RecoveryReceipts {
		if r.Result.Status == "queued" && pendingAgentWriteback(st, r.Result.TaskID) != "" {
			add(agentRecoveryTarget{CloudAgentRecoveryOption: CloudAgentRecoveryOption{TaskID: r.Result.TaskID}, nodeID: r.NodeID})
		}
	}
	// Only server-recorded tool failures qualify. Never build a recovery action
	// from user/model text or infer a missing task from another conversation.
	resolved := map[string]bool{}
	for i := len(st.Events) - 1; i >= 0; i-- {
		e := st.Events[i]
		if e.Type != "tool_completed" && e.Type != "tool_failed" && e.Type != "run_failed" {
			continue
		}
		callID := stringField(e.Payload, "callId")
		if callID != "" && resolved[callID] {
			continue
		}
		if callID != "" {
			resolved[callID] = true
		}
		if e.Type == "tool_completed" {
			continue
		}
		policy, _ := e.Payload["recovery"].(map[string]any)
		taskID := firstNonEmpty(stringField(e.Payload, "taskId"), stringField(policy, "taskId"))
		if taskID != "" {
			add(agentRecoveryTarget{CloudAgentRecoveryOption: CloudAgentRecoveryOption{TaskID: taskID}, nodeID: stringField(e.Payload, "nodeId"), originalCallID: callID})
		} else if callID != "" && policy != nil {
			action := stringField(policy, "action")
			if action == "prepare_rework" || action == "request_approval" || action == "query_original" {
				add(agentRecoveryTarget{CloudAgentRecoveryOption: CloudAgentRecoveryOption{Action: action, Reason: stringField(policy, "reason")}, originalCallID: callID})
			}
		}
	}
	if run.Status == "failed" && len(targets) == 0 && len(st.TaskIDs) > 0 {
		add(agentRecoveryTarget{CloudAgentRecoveryOption: CloudAgentRecoveryOption{TaskID: st.TaskIDs[len(st.TaskIDs)-1]}})
	}
	return targets
}

func agentRecoveryOwned(run *model.CloudAgentExecution, st *cloudAgentRuntime, t agentRecoveryTarget, task *model.Task) bool {
	return task != nil && task.ID == t.TaskID && task.UserID == run.UserID && task.AgentRunID == run.ID && task.ProjectID == run.CanvasID &&
		(t.approvalID == "" || t.approvalID == task.ApprovalID) &&
		(task.ID != st.ActiveTaskID || task.Operation == cloudAgentStepOperation)
}

func (s *Service) agentRecoveryChoices(run *model.CloudAgentExecution, st *cloudAgentRuntime) ([]agentRecoveryTarget, error) {
	return agentRecoveryChoicesFrom(run, st, s.repo, s.repo.TasksForUserIDs)
}

func agentRecoveryChoicesFrom(run *model.CloudAgentExecution, st *cloudAgentRuntime, reader agentRecoveryReader, readTasks func(string, []string) (map[string]*model.Task, error)) ([]agentRecoveryTarget, error) {
	if st == nil || run == nil || run.ID == "" || run.UserID == "" || run.CanvasID != st.Request.CanvasID || st.Request.MemoryScope != run.MemoryScope ||
		(st.Request.BranchID != "" && st.Request.BranchID != run.ConversationID) {
		return nil, nil
	}
	targets := agentRecoveryTargets(run, st)
	if len(targets) == 0 {
		return nil, nil
	}
	var ids []string
	for _, t := range targets {
		if t.TaskID != "" {
			ids = append(ids, t.TaskID)
		}
	}
	tasks, err := readTasks(run.UserID, ids)
	if err != nil {
		return nil, err
	}
	readonly := run.CleanupPending || run.HistoryCompacted || run.Status == "cancelled" || run.Status == "rejected"
	legacy := cloudAgentPiCheckPolicy(st) != nil
	var options []agentRecoveryTarget
	seen := map[[3]string]bool{}
	for _, t := range targets {
		offer := func(action string) {
			if action == "" || action == "stop" || readonly && action != "query_original" {
				return
			}
			if legacy && (action == "reattach" || action == "restore_result") {
				return
			}
			k := [3]string{t.StepID, t.CallID, action}
			if seen[k] {
				return
			}
			seen[k] = true
			t.Action = action
			options = append(options, t)
		}
		if t.TaskID == "" {
			if t.delivery {
				offer("recheck")
				if t.rework && t.Reason != recoveryUncertain {
					offer("prepare_rework")
				}
			} else {
				offer(t.Action)
			}
			continue
		}
		task := tasks[t.TaskID]
		if task == nil {
			t.Reason = recoveryUncertain
			offer("query_original")
			continue
		}
		if !agentRecoveryOwned(run, st, t, task) {
			continue
		}
		p, policyErr := agentTaskRecoveryFrom(task, reader)
		if policyErr != nil {
			return nil, policyErr
		}
		t.Reason = firstNonEmpty(p.Reason, t.Reason)
		if nodeID := pendingAgentWriteback(st, t.TaskID); nodeID != "" && task.Status == model.TaskStatusSucceeded {
			t.nodeID, p.Action = nodeID, "restore_result"
		}
		if p.Action == "restore_result" && t.nodeID == "" {
			if d := taskExecutionDiagnostic(task); d != nil {
				t.nodeID = d.WritebackNodeID
			}
			if client := taskClientContext(task.InputJSON); t.nodeID == "" && client != nil {
				t.nodeID = client.NodeID
			}
		}
		offer("query_original")
		if p.Action == "recheck" && t.delivery {
			offer("recheck")
			if t.rework && t.Reason != recoveryUncertain {
				offer("prepare_rework")
			}
		}
		switch p.Action {
		case "reattach":
			if t.active && (run.Status == "queued" || run.Status == "running") && st.Approval == nil && !st.PlanReplanRequired {
				offer("reattach")
			}
		case "restore_result":
			if !t.active && t.nodeID != "" && run.MemoryScope != "" && st.Request.PermissionMode != "read_only" && run.CanvasID != "" && strings.HasPrefix(task.Type, "canvas_") && task.Type != "canvas_text" {
				offer("restore_result")
			}
		case "prepare_rework", "request_approval":
			offer(p.Action)
		}
	}
	return options, nil
}

func (s *Service) cloudAgentRecoveryOptions(run *model.CloudAgentExecution, state *cloudAgentRuntime) []CloudAgentRecoveryOption {
	choices, err := s.agentRecoveryChoices(run, state)
	return projectAgentRecoveryOptions(choices, err)
}

func projectAgentRecoveryOptions(choices []agentRecoveryTarget, err error) []CloudAgentRecoveryOption {
	if err != nil {
		return nil
	}
	result := make([]CloudAgentRecoveryOption, 0, len(choices))
	for _, choice := range choices {
		result = append(result, choice.CloudAgentRecoveryOption)
	}
	return result
}

func validateAgentRecoveryRequest(runID string, req CloudAgentRecoveryRequest) error {
	if req.ExpectedRevision < 1 || (req.CallID == "" && req.StepID == "") {
		return BadAuthRequest("请指定原始调用或步骤及当前修订号")
	}
	if err := validateCloudAgentID(runID, "运行标识", 80); err != nil {
		return err
	}
	if err := validateCloudAgentID(req.IdempotencyKey, "操作标识", 160); err != nil {
		return err
	}
	for _, id := range []string{req.StepID, req.CallID} {
		if id != "" {
			if err := validateCloudAgentID(id, "步骤或调用标识", 240); err != nil {
				return err
			}
		}
	}
	switch req.Action {
	case "query_original", "recheck", "reattach", "restore_result", "prepare_rework", "request_approval":
		return nil
	default:
		return BadAuthRequest("不支持该恢复操作")
	}
}

func recoveryChanged() error {
	return creationConflict("原步骤、任务或授权已变化，请刷新会话后重新核对")
}

func agentRecoveryReplay(st *cloudAgentRuntime, key, hash string) (*CloudAgentRecoveryResult, error) {
	for _, r := range st.RecoveryReceipts {
		if r.Key != key {
			continue
		}
		if r.Fingerprint != hash {
			return nil, recoveryChanged()
		}
		out := r.Result
		out.Replayed = true
		return &out, nil
	}
	return nil, nil
}

// Reading a receipt never polls a generation endpoint or enters a provider
// submission path. Return only user-facing status, never raw response data.
func (s *Service) readAgentRecoveryStatus(run *model.CloudAgentExecution, st *cloudAgentRuntime, target agentRecoveryTarget, out *CloudAgentRecoveryResult) error {
	out.Status, out.Message = "unknown", "没有可核实的原始回执，未创建新任务或订单"
	if target.TaskID == "" {
		if target.originalCallID == "" {
			return nil
		}
		id := agentMemoryHash([]byte(run.UserID + "\x00" + run.ID + "\x00" + target.originalCallID))
		receipt, err := s.repo.MCPExecution(id, run.UserID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		if receipt.RunID != run.ID {
			return recoveryChanged()
		}
		out.Status = string(receipt.Status)
		out.Message = "外部调用的原始回执状态为 " + out.Status + "，未重新调用。外部费用请到服务方核对"
		return nil
	}
	if !slices.Contains(st.TaskIDs, target.TaskID) || target.TaskID == run.ID {
		return recoveryChanged()
	}
	// Task retention can be shorter than accounting retention. Only follow
	// the server's own checkpoint link; a missing task is never a free retry.
	rows, err := s.repo.CloudAgentBudgetRecords(run.UserID, []string{run.ID}, []string{target.TaskID}, false)
	if err != nil {
		return err
	}
	label := "原任务记录已缺失，禁止自动重购"
	task, err := s.repo.TaskForUser(run.UserID, target.TaskID)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	if err == nil {
		if !agentRecoveryOwned(run, st, target, task) {
			return recoveryChanged()
		}
		out.Status = string(task.Status)
		label = map[model.TaskStatus]string{
			model.TaskStatusQueued: "原任务正在排队", model.TaskStatusRunning: "原任务正在执行",
			model.TaskStatusSucceeded: "原任务已返回结果，交付情况以核验记录为准",
			model.TaskStatusFailed:    "原任务未完成", model.TaskStatusCancelled: "原任务已取消",
		}[task.Status]
	}
	var orders []model.BillingOrder
	seen := map[string]bool{}
	for _, order := range rows.Orders {
		if order.TaskID != target.TaskID || order.UserID != run.UserID || order.ID == "" || seen[order.ID] {
			continue
		}
		orders = append(orders, order)
		seen[order.ID] = true
	}
	parts := []string{}
	if len(orders) > 0 {
		totals, review := cloudAgentTaskTotals(model.Task{ID: target.TaskID, UserID: run.UserID}, orders, nil)
		if slices.ContainsFunc(orders, func(o model.BillingOrder) bool { return o.Status == model.BillingStatusSettled }) {
			parts = append(parts, "原订单已结算 "+cloudAgentCreditsLabel(totals.SettledMicrocredits))
		}
		if slices.ContainsFunc(orders, func(o model.BillingOrder) bool { return o.Status == model.BillingStatusRefunded }) {
			parts = append(parts, "原订单已退款")
		}
		if totals.ReservedMicrocredits > 0 {
			parts = append(parts, "原订单已预留，尚未完成结算")
		}
		if review || totals.UncertainMicrocredits > 0 {
			parts = append(parts, "原订单待核对")
		}
	}
	out.Message = firstNonEmpty(label, "原任务状态未知") + "。" + firstNonEmpty(strings.Join(parts, "，"), "费用状态未知") + "。未创建新任务或订单"
	if target.Reason == recoveryUncertain {
		out.Message += "，请先核对上游受理情况"
	}
	return nil
}

// Never change the run's original prompt or submit a paid task from this
// endpoint. The user can edit the scoped draft and send it as a new turn.
func prepareAgentRecoveryDraft(st *cloudAgentRuntime, t agentRecoveryTarget) string {
	label := ""
	for _, step := range st.Plan {
		if t.StepID == step.ID {
			label = truncateRunes(sanitizeCloudAgentChildText(step.Title), 120)
			break
		}
	}
	if label == "" && t.nodeID != "" {
		label = "节点 " + truncateRunes(sanitizeCloudAgentChildText(t.nodeID), 80)
	}
	if label == "" {
		label = "原调用 " + truncateRunes(sanitizeCloudAgentChildText(firstNonEmpty(t.TaskID, t.originalCallID)), 90)
	}
	instruction := "请仅为「" + label + "」准备局部返工方案"
	if t.Action == "request_approval" {
		instruction = "请重新核对「" + label + "」的权限和报价，并提交新的审批请求"
	}
	return instruction + "。保留已成功的步骤，先查原任务和费用。不要重复购买，任何新操作均需先由我确认。"
}

func (s *Service) RecoverCloudAgentRun(ctx context.Context, userID, runID string, req CloudAgentRecoveryRequest) (*CloudAgentRecoveryResult, error) {
	if userID == "" {
		return nil, Unauthorized("请先登录")
	}
	if err := validateAgentRecoveryRequest(runID, req); err != nil {
		return nil, err
	}
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	repo := s.repo.WithContext(ctx)
	run, err := repo.CloudAgent(userID, runID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("助手运行不存在")
	}
	if err != nil {
		return nil, err
	}
	st, err := cloudAgentDecode(run)
	if err != nil || cloudAgentID(userID, st.Request.IdempotencyKey) != runID || run.CanvasID != st.Request.CanvasID || run.MemoryScope != st.Request.MemoryScope {
		return nil, recoveryChanged()
	}
	canvas, err := s.cloudAgentCanvasForRun(userID, st.Request)
	if err != nil {
		return nil, err
	}
	if run.MemoryScope != "" && cloudAgentMemoryScope(st.Request, canvas) != run.MemoryScope {
		return nil, recoveryChanged()
	}
	key, hash := agentMemoryHash([]byte(req.IdempotencyKey)), creationHash(req)
	if old, err := agentRecoveryReplay(&st, key, hash); old != nil || err != nil {
		return old, err
	}
	if req.ExpectedRevision != run.Revision {
		return nil, recoveryChanged()
	}
	choices, err := s.agentRecoveryChoices(run, &st)
	if err != nil {
		return nil, err
	}
	index := slices.IndexFunc(choices, func(t agentRecoveryTarget) bool {
		return t.Action == req.Action && t.StepID == req.StepID && t.CallID == req.CallID
	})
	if index < 0 {
		return nil, recoveryChanged()
	}
	target := choices[index]
	out := CloudAgentRecoveryResult{CloudAgentRecoveryOption: target.CloudAgentRecoveryOption, RunID: run.ID, Revision: run.Revision}
	switch req.Action {
	case "query_original":
		if err := s.readAgentRecoveryStatus(run, &st, target, &out); err != nil {
			return nil, err
		}
		return &out, nil
	case "prepare_rework", "request_approval":
		out.Status, out.Message = "draft", "已准备草稿。请核对后再发送，未执行操作或购买"
		out.Draft = prepareAgentRecoveryDraft(&st, target)
		return &out, nil
	case "recheck":
		out.Delivery, err = s.recheckCloudAgentDelivery(ctx, run, &st, target.StepID, target.originalCallID, firstNonEmpty(target.TaskID, target.reviewTaskID))
		if err != nil {
			return nil, err
		}
		if out.Delivery == nil {
			return nil, recoveryChanged()
		}
		out.Status, out.Message = out.Delivery.Status, out.Delivery.Summary
		if cloudAgentPiCheckPolicy(&st) != nil {
			// A legacy contract can be inspected but cannot release a plan
			// dependency or authorize a write under the current policy.
			return &out, nil
		}
	case "reattach":
		out.Status, out.Message = "monitoring", "已重新接入原任务进度，未创建新任务"
	}
	var runtimePolicy RuntimePolicySetting
	if req.Action == "restore_result" {
		runtimePolicy, err = s.RuntimePolicy()
		if err != nil {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.storageMu.Lock()
	err = repo.MutateCloudAgent(userID, runID, req.ExpectedRevision, func(current *model.CloudAgentExecution, tx *repository.Repository) error {
		if current.CleanupPending || current.HistoryCompacted || current.Status == "cancelled" || current.Status == "rejected" {
			return recoveryChanged()
		}
		state, err := cloudAgentDecode(current)
		if err != nil {
			return err
		}
		if err := cloudAgentPiCheckPolicy(&state); err != nil {
			return err
		}
		out.Revision = current.Revision
		switch req.Action {
		case "recheck":
			state.applyAgentRecheck(runID, out.Delivery)
		case "restore_result":
			if err := s.restoreAgentOriginal(tx, current, &state, target, runtimePolicy, &out); err != nil {
				return err
			}
		case "reattach":
			task, err := tx.TaskForUser(userID, target.TaskID)
			if err != nil || !agentRecoveryOwned(current, &state, target, task) || (task.Status != model.TaskStatusRunning && task.Status != model.TaskStatusQueued) {
				return recoveryChanged()
			}
		}
		// Retain a bounded replay window. Evicted requests still have a stale CAS
		// revision, so a delayed duplicate can never execute the effect again.
		saved := out
		saved.Delivery = nil
		state.RecoveryReceipts = append(state.RecoveryReceipts, cloudAgentRecoveryReceipt{Key: key, Fingerprint: hash, NodeID: target.nodeID, Result: saved})
		if n := len(state.RecoveryReceipts); n > 32 {
			state.RecoveryReceipts = state.RecoveryReceipts[n-32:]
		}
		state.event(runID, "recovery_result", map[string]any{"action": target.Action, "status": out.Status, "stepId": target.StepID, "callId": target.CallID, "taskId": target.TaskID, "text": out.Message})
		if cloudAgentRunTerminal(current.Status) {
			// Failure cleanup may already have cleared the control-plane
			// slots even though the old transcript still references them.
			state.ActiveTaskID, state.MediaTaskID = current.ActiveTaskID, current.MediaTaskID
		}
		return cloudAgentSave(current, &state)
	})
	s.storageMu.Unlock()
	if errors.Is(err, repository.ErrCreationConflict) {
		if latest, readErr := repo.CloudAgent(userID, runID); readErr == nil {
			if state, e := cloudAgentDecode(latest); e == nil {
				if old, e := agentRecoveryReplay(&state, key, hash); old != nil || e != nil {
					return old, e
				}
			}
		}
		return nil, recoveryChanged()
	}
	if err != nil {
		return nil, err
	}
	if req.Action == "reattach" {
		s.attachOriginalAgentWaiter(run, target)
	} else if out.Status == "queued" {
		s.wakeTaskDispatcher()
	}
	return &out, nil
}

func (s *Service) attachOriginalAgentWaiter(run *model.CloudAgentExecution, t agentRecoveryTarget) {
	latest, err := s.repo.CloudAgent(run.UserID, run.ID)
	if err != nil || latest.CleanupPending || (latest.Status != "running" && latest.Status != "queued") {
		return
	}
	st, err := cloudAgentDecode(latest)
	if err != nil || st.Approval != nil || cloudAgentPiCheckPolicy(&st) != nil {
		return
	}
	switch {
	case st.MediaTaskID == t.TaskID:
		s.startApprovedCloudAgentMediaWaiter(run.UserID, run.ID, t.TaskID)
	case t.batch && st.MediaBatch.active() && st.MediaBatch.ID == t.approvalID:
		s.startCloudAgentMediaBatchRunner(run.UserID, run.ID)
	case st.ActiveTaskID == t.TaskID || slices.ContainsFunc(st.Subagents, func(c orchestration.Child) bool { return c.Status == "running" && c.TaskID == t.TaskID }):
		s.startCloudAgentPi(run.UserID, run.ID)
	}
}

// Store only an already produced result. The original task, approval, slot,
// current node and billing record must still agree in the write transaction.
func (s *Service) restoreAgentOriginal(tx *repository.Repository, run *model.CloudAgentExecution, st *cloudAgentRuntime, target agentRecoveryTarget, policy RuntimePolicySetting, out *CloudAgentRecoveryResult) error {
	task, err := tx.TaskForUser(run.UserID, target.TaskID)
	if err != nil || !agentRecoveryOwned(run, st, target, task) || target.nodeID == "" || run.MemoryScope == "" || st.Request.PermissionMode == "read_only" {
		return recoveryChanged()
	}
	if task.BillingOrderID != "" {
		order, err := tx.BillingOrder(task.BillingOrderID)
		if err != nil {
			return projectMemoryLookup(err)
		}
		if order.UserID != run.UserID || order.TaskID != task.ID || order.Status == model.BillingStatusUncertain || order.Status == model.BillingStatusRefunded {
			return recoveryChanged()
		}
	}
	if err := tx.LockCanvasMutation(run.UserID, run.CanvasID); err != nil {
		return err
	}
	active, err := tx.CanvasAgentActivity(run.UserID, run.CanvasID)
	if err != nil {
		return err
	}
	if active != nil && active.RunID != run.ID {
		return recoveryChanged()
	}
	canvas, err := tx.CanvasProjectForUser(run.UserID, run.CanvasID)
	if err != nil {
		return projectMemoryLookup(err)
	}
	if cloudAgentMemoryScope(st.Request, canvas) != run.MemoryScope {
		return recoveryChanged()
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		return err
	}
	node := cloudAgentNodeByID(creationMaps(doc["nodes"]), target.nodeID)
	meta, _ := node["metadata"].(map[string]any)
	if node == nil || agentTargetLocked(node) || stringField(meta, "taskId") != task.ID || task.Type != "canvas_"+stringField(node, "type") {
		return recoveryChanged()
	}
	if current := stringField(meta, "status"); current != "loading" && current != "error" {
		return recoveryChanged()
	}
	if d := taskExecutionDiagnostic(task); d != nil && d.WritebackNodeID != "" && d.WritebackNodeID != target.nodeID {
		return recoveryChanged()
	}
	if client := taskClientContext(task.InputJSON); client != nil && client.NodeID != "" && client.NodeID != target.nodeID {
		return recoveryChanged()
	}
	scoped, err := bindAgentCanvasTarget(tx, run.UserID, st)
	if err != nil {
		return err
	}
	switch {
	case task.Status == model.TaskStatusFailed && task.MediaRecoveryJSON != "":
		if _, err := s.recoverTaskMedia(tx, run.UserID, task.ID); err != nil {
			return err
		}
		out.Status, out.Message = "queued", "已安排保存原任务的已有作品，不会重新生成。保存完成后请重新核验"
	case task.Status == model.TaskStatusSucceeded:
		if agentTaskRecoveryView(task, taskExecutionDiagnostic(task)).Action != "restore_result" && pendingAgentWriteback(st, task.ID) != target.nodeID {
			return recoveryChanged()
		}
		nodeID, err := completeCloudAgentMediaNode(scoped, run.UserID, run.CanvasID, target.nodeID, task, policy)
		if err != nil {
			return err
		}
		if nodeID != target.nodeID {
			return recoveryChanged()
		}
		if err := emitCloudAgentCanvasChange(tx, run.ID, st, cloudAgentMutationInput{UserID: run.UserID, CanvasID: run.CanvasID, BeforeJSON: canvas.PayloadJSON, Operation: "generate_media_complete"}); err != nil {
			return err
		}
		recordTaskWritebackDiagnostic(task, nodeID, "succeeded", "", nil)
		if err := tx.UpdateTaskExecutionDiagnostic(run.UserID, task.ID, task.ExecutionDiagnosticJSON); err != nil {
			return err
		}
		if target.batch && st.MediaBatch != nil {
			for i := range st.MediaBatch.Items {
				item := &st.MediaBatch.Items[i]
				if item.taskID() == task.ID {
					item.setOutcome(task, nil)
					s.emitCloudAgentMediaBatchProgress(run.ID, st, i)
					break
				}
			}
		}
		cloudAgentInvalidateReadCache(st)
		out.Status, out.Message = "restored", "原任务结果已回写，请核验实际交付"
	default:
		return recoveryChanged()
	}
	return nil
}
