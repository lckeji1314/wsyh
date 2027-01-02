package app

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"yingce/backend/internal/agent/planning"
	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// The same control tool can dispatch many unrelated operations. A plan binds
// its intent, and a prepared action adds a frozen subject and input digest.
func validateProductionPlanItem(item cloudAgentPlanItem) error {
	if item.ToolName != agenttool.ProductionControl {
		if item.Domain != "" || item.Action != "" {
			return fmt.Errorf("只有专业制作执行项允许绑定模块及动作")
		}
		return nil
	}
	// Historical checkpoints remain readable after a domain removes an
	// action. New declarations and executions use the live allow-list.
	if validateCloudAgentID(item.Domain, "专业模块", 32) != nil || validateCloudAgentID(item.Action, "专业动作", 64) != nil {
		return fmt.Errorf("专业制作步骤 %q 缺少有效的模块和动作", item.ID)
	}
	if item.Status == "done" && (item.ApprovalID == "" || len(item.ResultRefs) < 2 || strings.TrimSpace(item.ResultRefs[1]) == "") {
		return fmt.Errorf("专业制作步骤 %q 缺少审批或原始回执", item.ID)
	}
	return nil
}

// Dropping an optional leaf is safe only before it has been submitted. A
// finished window may be archived by replacing it with the next window.
// Native records always survive a replan, including a user-requested rework.
func validateProductionWindowChange(state *cloudAgentRuntime, next []cloudAgentPlanItem) error {
	if state.Request.Production == nil || len(cloudAgentPendingPlanItems(state.Plan)) == 0 {
		return nil
	}
	used := make(map[string]bool)
	for _, item := range state.Plan {
		for _, id := range item.DependsOn {
			used[id] = true
		}
	}
	after := planStepIndex(next)
	for _, old := range state.Plan {
		item, kept := after[old.ID]
		if !kept && old.Optional && old.Status == "pending" && !used[old.ID] && old.ApprovalID == "" {
			continue
		}
		if old.ToolName != agenttool.ProductionControl && !old.Optional {
			continue
		}
		// Following a user interjection only the remaining work may be
		// replaced. An unfinished payment never becomes reusable authority.
		if !kept {
			if state.PlanReplanRequired && old.Status != "done" && old.ApprovalID == "" {
				continue
			}
			return BadAuthRequest("只能跳过尚未执行且无后续依赖的可选步骤，请保留当前窗口的原步骤")
		}
		if old.ToolName == agenttool.ProductionControl && old.Status == "pending" && old.ApprovalID != "" &&
			old.Domain == item.Domain && old.Action == item.Action && !state.PlanReplanRequired &&
			(!samePlanStep(old, item) || item.Status != old.Status) {
			return BadAuthRequest("原操作仍需确认，请先核对回执并使用对应的恢复操作")
		}
		if old.ToolName == agenttool.ProductionControl && (item.ToolName != old.ToolName || !old.Optional && item.Optional) {
			return BadAuthRequest("不能移除专业步骤的回执要求或将必要步骤改为可跳过")
		}
	}
	return nil
}

// Reported checklist progress is useful to the user, but it cannot replace
// any original input on a path leading to a professional write or purchase.
func verifiedProductionDependencies(items []cloudAgentPlanItem, step cloudAgentPlanItem) bool {
	index := planStepIndex(items)
	seen := make(map[string]bool, len(items))
	queue := slices.Clone(step.DependsOn)
	for i := 0; i < len(queue); i++ {
		id := queue[i]
		if seen[id] {
			continue
		}
		seen[id] = true
		item, ok := index[id]
		if slices.Contains(step.DependsOn, id) && productionHandoffEdge(item, step) {
			continue
		}
		if !ok || item.Status != "done" || item.Verification != "verified" || len(item.ResultRefs) == 0 || item.ResultRefs[0] == "" {
			return false
		}
		queue = append(queue, item.DependsOn...)
	}
	return true
}

func productionStepBinding(state *cloudAgentRuntime, a productionAction) bool {
	b := a.Binding
	if b == nil || b.ID == "" || b.InputDigest == "" || b.OperationKey == "" || b.OperationKey != a.OperationKey ||
		b.StepID != a.StepID || b.Domain != a.Domain || b.Action != a.Action || b.PlanRevision != state.PlanRevision ||
		b.RunID != a.RunID || b.UserID != a.UserID || b.ProductionID != a.ProductionID ||
		state.Request.Production == nil || state.Request.Production.ID != b.ProductionID {
		return false
	}
	// Reconstruct the server digest from the actual action as well as the
	// stored payload. This also checks the quote, target and sourceIndex.
	stored, err := decodeProductionPayload(b)
	if err != nil {
		return false
	}
	stored.Action = a
	return productionInputDigest(stored) == b.InputDigest
}

func validateProductionStep(state *cloudAgentRuntime, a productionAction) error {
	if state == nil || state.Request.Production == nil || state.Request.Production.ID == "" || state.Request.Production.ID != a.ProductionID {
		return Forbidden("请先绑定当前制作作品")
	}
	item, exists := planStepIndex(state.Plan)[a.StepID]
	if a.Mode == "read" {
		if a.StepID == "" || exists {
			return nil
		}
		return BadAuthRequest("未找到当前窗口中的制作步骤")
	}
	if a.Mode != "prepare" && a.Mode != "execute" {
		return BadAuthRequest("不支持该制作操作")
	}
	if state.ProductionPending != "" || state.PlanHoldUntilStep > state.Step || state.PlanReplanRequired || len(state.PendingInterjections) > 0 {
		return creationConflict("已有在途作业或用户调整，请先核对原任务并更新计划")
	}
	if state.PlanRevision <= 0 || !exists || item.Status != "doing" || item.ToolName != agenttool.ProductionControl ||
		item.Domain != a.Domain || item.Action != a.Action || item.BlockedReason != "" || item.Delegate {
		return BadAuthRequest("请先将专业模块和动作绑定至当前进行中的制作步骤")
	}
	if err := validateAgentPlan(state.Plan); err != nil {
		return err
	}
	if !verifiedProductionDependencies(state.Plan, item) {
		return BadAuthRequest("前置制作依据尚未核验，不能使用文字进度替代原始回执")
	}
	for _, pre := range state.Plan {
		if slices.Contains(item.DependsOn, pre.ID) && productionHandoffEdge(pre, item) && a.Domain != "drama" &&
			(len(pre.ResultRefs) < 2 || a.ObjectID != pre.ResultRefs[1]) {
			return creationConflict("当前确认动作未指向原作业，请先读取待确认记录")
		}
	}
	if (a.Mode == "execute" || a.Binding != nil) && !productionStepBinding(state, a) {
		return creationConflict("制作步骤、输入或报价版本已变化，请按当前计划重新准备")
	}
	return nil
}

// Called from both the synchronous receipt transaction and the async waiter.
// While a native job runs, its binding still references the original plan
// revision. Only a final outcome changes that revision and releases dependents.
func (state *cloudAgentRuntime) observeProductionStep(runID string, a productionAction, result productionResult, err error) {
	if state == nil || runID == "" || a.RunID != runID || a.UserID == "" || state.PlanReplanRequired ||
		!productionStepBinding(state, a) || a.Binding.ApprovalID == "" || state.Decisions[a.Binding.ApprovalID] != "approve" ||
		(a.ApprovalID != "" && a.Binding.ApprovalID != a.ApprovalID) ||
		(state.ProductionPending != "" && state.ProductionPending != a.OperationKey) {
		return
	}
	for i, item := range state.Plan {
		if item.ID != a.StepID || item.Status != "doing" || item.ToolName != agenttool.ProductionControl ||
			item.Domain != a.Domain || item.Action != a.Action || !verifiedProductionDependencies(state.Plan, item) {
			continue
		}
		if item.ApprovalID != "" && item.ApprovalID != a.Binding.ApprovalID {
			return
		}
		item.ApprovalID = a.Binding.ApprovalID
		item.ResultRefs = []string{a.Binding.ID}
		switch {
		case err != nil:
			item.BlockedReason = "制作未完成，请核对原作业及费用"
		case result.Pending:
			item.BlockedReason = "等待原制作任务回执"
		case result.Waiting:
			item.BlockedReason = productionWaitingReason
			target := a.Binding.NativeJobID
			if a.Domain == "quality" {
				target = result.ReceiptRef
			}
			if target != "" {
				item.ResultRefs = append(item.ResultRefs, target)
			}
		case strings.TrimSpace(result.ReceiptRef) == "" || result.ReceiptRef != a.Binding.ReceiptRef:
			item.BlockedReason = "制作成果尚未核验，请核对原作业"
		default:
			item.ResultRefs = append(item.ResultRefs, result.ReceiptRef)
			item.Status, item.Verification, item.BlockedReason = "done", "verified", ""
		}
		// Pauses and failures free the active control position for a separate
		// review or recovery action. Keep the original finish unverified.
		if item.BlockedReason != "" && (err != nil || !result.Pending) {
			item.Status = "pending"
		}
		state.Plan = slices.Clone(state.Plan)
		state.Plan[i] = item
		if err == nil && result.Pending {
			state.event(runID, "plan_updated", cloudAgentPlanPayload(state))
		} else {
			state.planChanged(runID)
		}
		return
	}
}

// Store only the active window and stable references. Detailed inputs,
// approvals and history are in the native records and action bindings.
func saveProductionWindow(repo *repository.Repository, run *model.CloudAgentExecution, state *cloudAgentRuntime) error {
	intent := state.Request.Production
	if intent == nil {
		return nil
	}
	if err := validateAgentPlan(state.Plan); err != nil {
		return err
	}
	summary := struct {
		RunID    string               `json:"runId"`
		Revision int                  `json:"revision"`
		Items    []cloudAgentPlanItem `json:"items"`
	}{run.ID, state.PlanRevision, slices.Clone(state.Plan)}
	for i := range summary.Items {
		item := &summary.Items[i]
		item.Title = truncateRunes(item.Title, 96)
		item.ApprovalID, item.DependsOn = "", nil
		if item.ToolName != agenttool.ProductionControl {
			item.ResultRefs = nil
		} else if len(item.ResultRefs) > 0 {
			item.ResultRefs = item.ResultRefs[:1]
		}
	}
	raw, err := json.Marshal(summary)
	if err != nil {
		return err
	}
	return repo.SaveAgentProductionWindow(run.UserID, intent.ID, firstNonEmpty(run.ConversationID, run.ID), state.Request.BranchID, string(raw))
}

// A review gate is not a completed output. Only its corresponding native
// confirmation may run ahead of it. The complete graph is still checked for
// cycles before filtering these direct edges for scheduling.
const productionWaitingReason = "等待专业工作台确认"

func productionHandoffEdge(before, after cloudAgentPlanItem) bool {
	if before.Status != "pending" || before.BlockedReason != productionWaitingReason || before.ApprovalID == "" || len(before.ResultRefs) == 0 ||
		before.ToolName != agenttool.ProductionControl || after.ToolName != agenttool.ProductionControl || before.Domain != after.Domain {
		return false
	}
	switch before.Domain {
	case "ecommerce":
		return (before.Action == "planning" || before.Action == "queue_control") && after.Action == "queue_control" ||
			(before.Action == "images" || before.Action == "batch_control") && after.Action == "batch_control"
	case "quality":
		return before.Action == "scan" && after.Action == "review"
	case "drama":
		switch before.Action {
		case "start", "approve_episode", "approve_sample", "release_media":
			switch after.Action {
			case "release_media", "approve_episode", "approve_sample", "render_start", "render_adopt", "voice_batch", "voice_adopt":
				return true
			}
		}
	}
	return false
}

func productionPlanSchedule(items []cloudAgentPlanItem) (planning.Schedule, error) {
	schedule, err := planning.Analyze(planSteps(items))
	if err != nil || len(schedule.Waiting) == 0 {
		return schedule, err
	}
	index := planStepIndex(items)
	for _, item := range items {
		if item.ToolName != agenttool.ProductionControl || len(schedule.Waiting[item.ID]) == 0 {
			continue
		}
		blocked := slices.DeleteFunc(schedule.Waiting[item.ID], func(id string) bool { return productionHandoffEdge(index[id], item) })
		schedule.Waiting[item.ID] = blocked
		if len(blocked) == 0 && item.Status != "done" {
			schedule.Ready = append(schedule.Ready, item.ID)
		}
	}
	return schedule, nil
}

// A newly approved confirmation can close an earlier wait only for the
// exact same native job. The old paid operation is never sent again. Update
// its bindings and the checkpoint together inside the caller's transaction.
func reconcileProductionHandoff(repo *repository.Repository, run *model.CloudAgentExecution, state *cloudAgentRuntime, a productionAction, r productionResult) error {
	b := a.Binding
	if b == nil || r.Pending || r.Waiting || r.ReceiptRef == "" || b.ReceiptRef != r.ReceiptRef || b.PlanRevision+1 != state.PlanRevision ||
		state.Request.Production == nil || b.ProductionID != state.Request.Production.ID || b.UserID != run.UserID || b.RunID != run.ID ||
		b.ApprovalID == "" || state.Decisions[b.ApprovalID] != "approve" {
		return nil
	}
	now := planStepIndex(state.Plan)[a.StepID]
	if now.Status != "done" || now.Verification != "verified" || now.ApprovalID != b.ApprovalID ||
		now.Domain != a.Domain || now.Action != a.Action || len(now.ResultRefs) < 2 || now.ResultRefs[0] != b.ID || now.ResultRefs[1] != r.ReceiptRef {
		return nil
	}
	changed := false
	for i, prior := range state.Plan {
		if !productionHandoffEdge(prior, now) {
			continue
		}
		old, err := repo.AgentProductionBindingByID(run.UserID, b.ProductionID, prior.ResultRefs[0])
		if err != nil {
			return err
		}
		if old.StepID != prior.ID || old.ApprovalID != prior.ApprovalID || old.ProjectID != b.ProjectID ||
			old.Domain != prior.Domain || old.Action != prior.Action || old.ID == b.ID {
			continue
		}
		payload, err := decodeProductionPayload(old)
		if err != nil {
			return err
		}
		if !payload.Result.Waiting || payload.Result.Pending || payload.Failure != "" {
			continue
		}
		ref, err := verifiedHandoffReceipt(repo, old, a, r)
		if err != nil {
			return err
		}
		if ref == "" || old.ReceiptRef != "" && old.ReceiptRef != ref {
			continue
		}
		old.ReceiptRef = ref
		payload.Result = productionResult{NativeJobID: old.NativeJobID, ReceiptRef: ref, Version: r.Version, Data: map[string]any{"resolvedBy": b.ID, "receiptRef": ref}}
		raw, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		old.PayloadJSON = string(raw)
		if err = repo.SaveAgentProductionBinding(old, old.Revision); err != nil {
			return err
		}
		if !changed {
			state.Plan = slices.Clone(state.Plan)
			changed = true
		}
		prior.Status, prior.Verification, prior.BlockedReason = "done", "verified", ""
		prior.ResultRefs = []string{old.ID, ref, b.ID}
		state.Plan[i] = prior
	}
	if changed {
		state.planChanged(run.ID)
	}
	return nil
}

func verifiedHandoffReceipt(repo *repository.Repository, old *model.AgentProductionBinding, a productionAction, r productionResult) (string, error) {
	if old.ProjectID == "" || old.ProjectID != a.ProjectID || a.ObjectID == "" || a.UserID != old.UserID || a.ProductionID != old.ProductionID {
		return "", nil
	}
	switch old.Domain {
	case "ecommerce":
		var op struct {
			Control string `json:"control"`
		}
		if json.Unmarshal(a.Params, &op) != nil || (op.Control != "resume" && op.Control != "approve" && op.Control != "retry_failed") ||
			old.NativeJobID != a.ObjectID || r.NativeJobID != old.NativeJobID || r.ReceiptRef != old.NativeJobID {
			return "", nil
		}
		// The adapter has already checked every saved item, task and resource.
		// Do not accept a pause/cancel acknowledgement or a newer draft.
		if a.Action == "batch_control" {
			row, err := repo.EcommerceBatch(old.UserID, old.NativeJobID)
			if err != nil {
				return "", err
			}
			if row.Status == "completed" && r.Version == fmt.Sprint(row.Version) {
				return row.ID, nil
			}
		} else {
			row, err := repo.EcommerceQueue(old.UserID, old.NativeJobID)
			if err != nil {
				return "", err
			}
			if row.Status == "completed" && r.Version == fmt.Sprint(row.Version) {
				return row.ID, nil
			}
		}
	case "quality":
		if old.ReceiptRef != a.ObjectID || r.ReceiptRef != old.ReceiptRef {
			return "", nil
		}
		q, err := repo.DramaQualityByID(old.UserID, old.ProjectID, old.ReceiptRef)
		if err != nil {
			return "", err
		}
		if q.Decision == "accept" && q.EpisodeID == old.ObjectID && old.NativeJobID == "qc-"+q.SegmentID {
			return q.ID, nil
		}
	case "drama":
		return verifiedDramaHandoff(repo, old, a, r)
	}
	return "", nil
}

func verifiedDramaHandoff(repo *repository.Repository, old *model.AgentProductionBinding, a productionAction, r productionResult) (string, error) {
	if a.Action != "render_adopt" && (a.Action != "approve_episode" && a.Action != "approve_sample" && a.Action != "release_media" || r.NativeJobID != old.NativeJobID) {
		return "", nil
	}
	row, err := repo.DramaProduction(old.ProjectID)
	if err != nil {
		return "", err
	}
	if row.UserID != old.UserID {
		return "", nil
	}
	stored, err := readStoredDramaSettings(row.SettingsJSON)
	if err != nil {
		return "", err
	}
	grant := stored.Approval
	if !grant.directed() || grant.ID != old.NativeJobID || grant.Director.ProductionID != old.ProductionID {
		return "", nil
	}
	episodes, err := repo.DramaEpisodes(old.ProjectID)
	if err != nil {
		return "", err
	}
	seen := false
	var ids []string
	for _, ep := range episodes {
		if !grant.Director.includes(ep.Number, ep.ID) {
			continue
		}
		if ep.Stage != model.DramaEpisodeDone || ep.FinalStale || ep.FinalResourceID == "" {
			return "", nil
		}
		if ep.ID == a.ObjectID {
			if a.Action == "render_adopt" && r.ReceiptRef != ep.FinalResourceID {
				return "", nil
			}
			seen = true
		}
		ids = append(ids, ep.FinalResourceID)
	}
	if !seen || len(ids) != max(grant.Director.EpisodeLimit, len(grant.Director.Episodes)) {
		return "", nil
	}
	resources, err := repo.ResourcesForUserIDs(old.UserID, ids)
	if err != nil {
		return "", err
	}
	valid := map[string]bool{}
	for _, v := range resources {
		valid[v.ID] = v.Kind == "video" && v.Status == model.ResourceStatusReady && v.Size > 0 && v.DurationMs > 0
	}
	for _, id := range ids {
		if !valid[id] {
			return "", nil
		}
	}
	return creationHash(ids), nil
}
