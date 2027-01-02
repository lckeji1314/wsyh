package app

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/agent/planning"
	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// A completed conversation is independent of the state of its deliverables.
// Receipts contain only server-resolved identifiers and bounded descriptions.
type CloudAgentDelivery struct {
	Status            string                   `json:"status"`
	Summary           string                   `json:"summary"`
	Items             []CloudAgentDeliveryItem `json:"items"`
	EarlierUnverified bool                     `json:"earlierUnverified,omitempty"`
}

type CloudAgentDeliveryItem struct {
	CallID         string   `json:"callId"`
	StepID         string   `json:"stepId,omitempty"`
	Tool           string   `json:"tool"`
	TaskID         string   `json:"taskId,omitempty"`
	BatchID        string   `json:"batchId,omitempty"`
	NodeID         string   `json:"nodeId,omitempty"`
	Status         string   `json:"status"`
	Reason         string   `json:"reason,omitempty"`
	Detail         string   `json:"detail,omitempty"`
	ResourceID     string   `json:"resourceId,omitempty"`
	OutputIndex    *int     `json:"outputIndex,omitempty"`
	OutputCount    int      `json:"outputCount,omitempty"`
	DurationMS     int64    `json:"durationMs,omitempty"`
	ProjectID      string   `json:"projectId,omitempty"`
	EpisodeID      string   `json:"episodeId,omitempty"`
	ShotID         string   `json:"shotId,omitempty"`
	SourceID       string   `json:"sourceId,omitempty"`
	SourceVersion  string   `json:"sourceVersion,omitempty"`
	SourceIndex    *int     `json:"sourceIndex,omitempty"`
	SegmentIndex   *int     `json:"segmentIndex,omitempty"`
	ReviewID       string   `json:"reviewId,omitempty"`
	Mode           string   `json:"mode,omitempty"`
	Adopted        bool     `json:"adopted,omitempty"`
	StructureValid *bool    `json:"structureValid,omitempty"`
	ModelTaskID    string   `json:"modelTaskId,omitempty"`
	TargetIDs      []string `json:"targetIds,omitempty"`
	TargetStamp    string   `json:"targetStamp,omitempty"`
}

const (
	agentDeliveryMaxItems = cloudAgentMediaBatchMaxItems + 8
	agentDeliveryMaxBytes = 48 << 10
)

func agentDeliveryCompletionText(state *cloudAgentRuntime) string {
	if state != nil && state.Delivery != nil && state.Delivery.Summary != "" {
		return state.Delivery.Summary
	}
	if state != nil && len(state.Subagents) != 0 {
		return "本轮分析已结束，子助手的文字不能证明作品已交付"
	}
	return "本轮对话已结束"
}

// Conversation settlement is not proof of delivery. A pending question,
// an exhausted step budget or an old checkpoint must not imply completion.
func agentDeliveryCompletionPayload(state *cloudAgentRuntime) map[string]any {
	text := agentDeliveryCompletionText(state)
	payload := map[string]any{"timestamp": time.Now().Unix()}
	if state != nil {
		if len(cloudAgentPendingPlanItems(state.Plan)) > 0 || state.PlanReplanRequired {
			text = "本轮对话已结束，计划仍有待处理或待核验的步骤"
			if state.Delivery != nil && state.Delivery.Status == "verified" {
				summary := *state.Delivery
				summary.Status, summary.Summary = "partial", text
				state.Delivery = &summary
			}
		}
		if state.Delivery != nil {
			payload["delivery"] = state.Delivery
		}
	}
	payload["text"] = text
	return payload
}

func (view *CloudAgentDelivery) summarize() {
	status := "verified"
	if view.EarlierUnverified {
		status = "unknown"
	}
	passed := false
	for _, item := range view.Items {
		if item.Status == "verified" {
			passed = true
			continue
		}
		switch {
		case item.Status == "partial", status == "partial":
			status = "partial"
		case item.Status == "failed", status == "failed":
			status = "failed"
		case item.Status == "blocked", status == "blocked":
			status = "blocked"
		case item.Status == "unknown", status == "unknown":
			status = "unknown"
		case item.Status == "pending" || item.Status == "verifying":
			status = item.Status
		default:
			status = "unknown"
		}
	}
	if status != "verified" && passed {
		status = "partial"
	}
	if len(view.Items) == 0 {
		status = "unknown"
	}
	view.Status = status
	switch status {
	case "verified":
		view.Summary = "已核对记录中的操作结果"
	case "partial":
		view.Summary = "部分结果尚未通过核验，已保留其他成果"
	case "failed":
		view.Summary = "结果核验失败，请核对原任务"
	case "blocked":
		view.Summary = "结果核验受阻，相关步骤已暂停"
	case "pending", "verifying":
		view.Summary = "正在等待实际结果，请核对原任务"
	default:
		view.Summary = "尚无充分依据确认交付，请核对原记录"
	}
}

// Never merge calls across model steps. A resumed media batch changes call ID
// during trial review, so its saved batch ID and target identify each item.
func sameAgentDelivery(a, b CloudAgentDeliveryItem) bool {
	if a.BatchID != "" || b.BatchID != "" {
		return a.BatchID != "" && a.BatchID == b.BatchID && a.NodeID != "" && a.NodeID == b.NodeID
	}
	return a.Tool == b.Tool && a.CallID == b.CallID && a.ModelTaskID == b.ModelTaskID && a.TaskID == b.TaskID
}

func (state *cloudAgentRuntime) storeDelivery(runID string, item CloudAgentDeliveryItem) {
	if item.CallID == "" || runID == "" || item.Tool == "" {
		return
	}
	view := CloudAgentDelivery{}
	if state.Delivery != nil {
		view.EarlierUnverified = state.Delivery.EarlierUnverified
		for _, prev := range state.Delivery.Items {
			if !sameAgentDelivery(prev, item) {
				view.Items = append(view.Items, prev)
			}
		}
	}
	item.Detail = truncateRunes(item.Detail, 160)
	view.Items = append(view.Items, item)
	for len(view.Items) > 1 {
		if len(view.Items) <= agentDeliveryMaxItems {
			raw, _ := json.Marshal(view.Items)
			if len(raw) <= agentDeliveryMaxBytes {
				break
			}
		}
		view.EarlierUnverified = view.EarlierUnverified || view.Items[0].Status != "verified"
		view.Items = view.Items[1:]
	}
	view.summarize()
	if batch := state.MediaBatch; batch != nil && item.BatchID != "" && item.BatchID == batch.ID && view.Status == "verified" {
		for _, target := range batch.Items {
			if target.Status != cloudAgentMediaBatchItemSucceeded {
				view.Status, view.Summary = "partial", "仅部分条目已核验，其他条目尚未交付"
				break
			}
		}
	}
	state.Delivery = &view
	state.event(runID, "delivery_updated", map[string]any{"delivery": view, "item": item})
}

func (state *cloudAgentRuntime) bindAgentDelivery(item *CloudAgentDeliveryItem, tool, callID string) {
	item.Tool, item.CallID, item.ModelTaskID = tool, callID, state.PiModelTaskID
	for _, step := range state.Plan {
		if step.Status == "doing" && step.ToolName == tool {
			item.StepID = step.ID
			break
		}
	}
}

func deliveryCanvasWrite(tool string) bool {
	switch tool {
	case agenttool.CanvasApplyOps, agenttool.CanvasArrangeNodes, agenttool.CanvasCreateStoryboard,
		agenttool.CanvasEditStoryboard, agenttool.CanvasEditBatchTable, agenttool.CanvasCreateCharacter,
		agenttool.CanvasBuildBoard, agenttool.PrevisSceneCreate, agenttool.PrevisApplyPatch:
		return true
	}
	return false
}

func deliveryProfessional(tool string) bool {
	switch tool {
	case agenttool.DramaProjectCreate, agenttool.DramaEpisodeCreate, agenttool.DramaShotUpdate, agenttool.DramaAdoptCanvasMedia,
		agenttool.DramaChapterUpdate, agenttool.DramaSettingsUpdate,
		agenttool.PersonaGetProfile, agenttool.EcommerceGetProduct, agenttool.EcommerceGetDelivery, agenttool.EcommerceQualityCheck, agenttool.RemakeGetAnalysis:
		return true
	}
	return false
}

// Keep SourceVersion as the full, original hash for undo. Rechecking a scoped
// operation compares the affected nodes, their incident edges in reference
// order and the region membership. Deleted IDs stay in the projection so a
// re-created node cannot silently satisfy an old delete.
func agentCanvasDelivery(repo *repository.Repository, userID, canvasID string, item CloudAgentDeliveryItem, scope *CloudAgentTargetScope, initial bool) CloudAgentDeliveryItem {
	item.Status, item.Reason, item.Detail = "unknown", "snapshot_missing", "缺少可核对的画布快照"
	if canvasID == "" || item.SourceVersion == "" {
		return item
	}
	canvas, err := repo.CanvasProjectForUser(userID, canvasID)
	if err != nil {
		return item
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		return item
	}
	matches := false
	if scope != nil && len(item.TargetIDs) > 0 && (initial || item.TargetStamp != "") {
		if len(item.TargetIDs) > agentTargetNodeLimit || agentTargetBinding(canvas) != scope.Binding {
			item.Status, item.Reason, item.Detail = "blocked", "version_conflict", "原操作范围的项目归属已变化"
			return item
		}
		projection, _ := agentUndoProjection(doc, item.TargetIDs)
		var region []string
		if scope.Rect != nil {
			region = agentRegionHits(doc, scope.Rect)
		}
		stamp := creationHash([]any{scope.Binding, item.TargetIDs, projection, scope.Rect, region})
		if initial && item.SourceVersion == cloudAgentCanvasHash(doc) {
			item.TargetStamp = stamp
		}
		matches = stamp == item.TargetStamp
	} else {
		matches = item.TargetStamp == "" && cloudAgentCanvasHash(doc) == item.SourceVersion
	}
	if !matches {
		item.Status, item.Reason, item.Detail = "blocked", "version_conflict", "画布内容已变化，请核对当前版本"
		return item
	}
	if item.TargetStamp == "" && item.NodeID != "" && cloudAgentNodeHash(doc, item.NodeID) == "" {
		item.Status, item.Reason, item.Detail = "failed", "target_missing", "未找到本次写入的节点"
		return item
	}
	item.Status, item.Reason, item.Detail = "verified", "", "已回读画布并核对操作目标与实际变更"
	return item
}

func (s *Service) observeAgentDelivery(repo *repository.Repository, run *model.CloudAgentExecution, state *cloudAgentRuntime, call cloudAgentCall, result any, toolErr error) {
	name := call.Function.Name
	if name == agenttool.DeliveryVerify {
		if view, ok := result.(*CloudAgentDelivery); ok && toolErr == nil {
			state.applyAgentRecheck(run.ID, view)
		}
		return
	}
	if !deliveryCanvasWrite(name) && !deliveryProfessional(name) {
		return
	}
	fields, _ := result.(map[string]any)
	if fields["skipped"] == true || fields["readLoopGuard"] == true || fields["cacheReplay"] == true {
		return
	}
	item := CloudAgentDeliveryItem{Status: "unknown", Reason: "receipt_missing", Detail: "缺少可核对的写入记录"}
	switch {
	case toolErr != nil:
		// Preflight and argument failures have no business result to verify.
		// Preserve the original tool error and allow its bounded repair path.
		return
	case deliveryCanvasWrite(name):
		// The transactional recorder has already compared the approved patch
		// with the saved nodes and edges. A tool-supplied success flag or model
		// assertion alone is never sufficient, including for a no-op.
		for i := len(state.Events) - 1; i >= 0; i-- {
			ev := state.Events[i]
			if ev.Type == "tool_started" || ev.Type == "tool_completed" || ev.Type == "tool_failed" {
				break
			}
			if ev.Type != "canvas_updated" || ev.RunID != run.ID || ev.Payload["callId"] != call.ID || ev.Payload["canvasId"] != state.Request.CanvasID {
				continue
			}
			if ev.Payload["deliveryVerified"] == true {
				item.SourceVersion = stringField(ev.Payload, "snapshotHash")
				item.NodeID = stringField(fields, "nodeId")
				if scope := state.Request.TargetScope; scope != nil {
					if undo := state.TargetUndo; undo != nil && undo.StepID == call.ID && undo.AfterHash == item.SourceVersion && undo.Binding == scope.Binding {
						item.TargetIDs = slices.Clone(undo.NodeIDs)
					} else {
						// A large patch may not have an inverse. The server-frozen
						// selection still supplies a safe, conservative boundary.
						item.TargetIDs = slices.Clone(scope.NodeIDs)
						var args agentCanvasArgs
						if name == agenttool.CanvasApplyOps && json.Unmarshal([]byte(call.Function.Arguments), &args) == nil {
							for _, op := range args.Ops {
								if op.Type == "remove_node" && op.ID != "" && !slices.Contains(item.TargetIDs, op.ID) {
									item.TargetIDs = append(item.TargetIDs, op.ID)
								}
							}
						}
					}
				}
				item = agentCanvasDelivery(repo, run.UserID, state.Request.CanvasID, item, state.Request.TargetScope, true)
			}
			break
		}
	default:
		if checked, ok := s.checkProfessionalDelivery(repo, run.UserID, state.Request, call, fields); ok {
			item = checked
		}
	}
	state.bindAgentDelivery(&item, name, call.ID)
	state.storeDelivery(run.ID, item)
	if fields != nil {
		fields["deliveryStatus"] = item.Status
		fields["deliveryDetail"] = item.Detail
	}
}

func (s *Service) recordAgentMediaDelivery(repo *repository.Repository, run *model.CloudAgentExecution, state *cloudAgentRuntime, call cloudAgentCall, task *model.Task, nodeID string, probe agentMediaDeliveryProbe, toolErr error, result map[string]any) {
	item := verifyAgentMediaDelivery(repo, run, task, nodeID, probe)
	item.TaskID, item.NodeID = task.ID, nodeID
	if toolErr != nil && item.Status == "verified" {
		item.Status, item.Reason, item.Detail = "blocked", "writeback_failed", "原任务仍保留，画布写回尚未核实"
	}
	state.bindAgentDelivery(&item, call.Function.Name, call.ID)
	state.storeDelivery(run.ID, item)
	if result != nil {
		result["deliveryStatus"], result["deliveryDetail"] = item.Status, item.Detail
		if item.Status != "verified" && toolErr == nil {
			result["summary"] = item.Detail
		}
	}
}

func (s *Service) recordAgentBatchDelivery(repo *repository.Repository, run *model.CloudAgentExecution, state *cloudAgentRuntime, task *model.Task, nodeID string, probe agentMediaDeliveryProbe, writeErr error) {
	batch := state.MediaBatch
	if batch == nil || task == nil {
		return
	}
	item := verifyAgentMediaDelivery(repo, run, task, nodeID, probe)
	item.TaskID, item.NodeID, item.BatchID = task.ID, nodeID, batch.ID
	if writeErr != nil && item.Status == "verified" {
		item.Status, item.Reason, item.Detail = "blocked", "writeback_failed", "原任务仍保留，画布写回尚未核实"
	}
	state.bindAgentDelivery(&item, agenttool.GenerateMediaBatch, batch.CallID)
	state.storeDelivery(run.ID, item)
}

func (state *cloudAgentRuntime) verifiedBatchItems(batch *cloudAgentMediaBatch) bool {
	if batch == nil || len(batch.Items) == 0 || state.Delivery == nil {
		return false
	}
	for _, target := range batch.Items {
		if target.Status != cloudAgentMediaBatchItemSucceeded || target.taskID() == "" || !slices.ContainsFunc(state.Delivery.Items, func(it CloudAgentDeliveryItem) bool {
			return it.BatchID == batch.ID && it.TaskID == target.taskID() && it.NodeID == target.NodeID && it.Status == "verified"
		}) {
			return false
		}
	}
	return true
}

func (state *cloudAgentRuntime) agentBatchCanaryVerified(batch *cloudAgentMediaBatch) bool {
	if batch == nil || len(batch.Items) == 0 {
		return false
	}
	first := *batch
	first.Items = first.Items[:1]
	return state.verifiedBatchItems(&first)
}

func (state *cloudAgentRuntime) canReleaseAgentTrial(batch *cloudAgentMediaBatch, checked CloudAgentDeliveryItem) bool {
	return checked.Status == "verified" && checked.SourceVersion != "" && state.agentBatchCanaryVerified(batch) &&
		slices.ContainsFunc(state.Delivery.Items, func(item CloudAgentDeliveryItem) bool {
			return item.BatchID == batch.ID && item.NodeID == checked.NodeID && item.TaskID == checked.TaskID &&
				item.SourceVersion == checked.SourceVersion
		})
}

func (state *cloudAgentRuntime) recordStaleAgentTrial(runID string, batch *cloudAgentMediaBatch, checked CloudAgentDeliveryItem) {
	for _, prior := range state.Delivery.Items {
		if prior.BatchID == batch.ID && prior.NodeID == batch.Items[0].NodeID && prior.TaskID == batch.Items[0].taskID() {
			prior.Status, prior.Reason, prior.Detail = checked.Status, checked.Reason, checked.Detail
			if checked.Status == "verified" {
				prior.Status, prior.Reason, prior.Detail = "blocked", "resource_changed", "试跑作品版本已变化"
			}
			state.storeDelivery(runID, prior)
			return
		}
	}
}

// A later control call can finish steps admitted by the original approval.
// Count actual targets here, including a cancelled or never submitted item.
func (state *cloudAgentRuntime) observeDeliveryBatchResult(runID string, call cloudAgentCall, fields map[string]any) {
	batch := state.MediaBatch
	if batch == nil || batch.ID == "" || call.ID != batch.CallID || fields["batchId"] != batch.ID ||
		(batch.Phase != cloudAgentMediaBatchPhaseCanaryDone && batch.Phase != cloudAgentMediaBatchPhaseDone) {
		return
	}
	verified := state.verifiedBatchItems(batch)
	if batch.Phase == cloudAgentMediaBatchPhaseCanaryDone {
		if state.agentBatchCanaryVerified(batch) {
			fields["deliveryStatus"] = "partial"
			fields["trialVerified"] = true
			return
		}
		verified = false
	}
	if verified {
		fields["deliveryStatus"] = "verified"
		return
	}
	fields["deliveryStatus"] = "blocked"
	if batch.counts()[cloudAgentMediaBatchItemSucceeded] == len(batch.Items) {
		fields["summary"] = "批次完成，但仍有条目未通过交付核验"
	}
	fields["next"] = "未核验的条目不得放行。请核对原任务及对应画布，不能重复提交收费任务。"
	for i, target := range batch.Items {
		if i != 0 && batch.Phase == cloudAgentMediaBatchPhaseCanaryDone {
			break
		}
		if state.Delivery != nil && slices.ContainsFunc(state.Delivery.Items, func(it CloudAgentDeliveryItem) bool {
			return it.BatchID == batch.ID && it.TaskID == target.taskID() && it.NodeID == target.NodeID
		}) {
			continue
		}
		item := CloudAgentDeliveryItem{BatchID: batch.ID, TaskID: target.taskID(), NodeID: target.NodeID, Status: "blocked", Reason: "batch_item_unverified", Detail: "批次条目未获得完整交付凭据"}
		if target.FailureStage == "unknown" {
			item.Status, item.Reason, item.Detail = "unknown", "task_unavailable", "原任务不可用，尚未核实交付"
		}
		state.bindAgentDelivery(&item, agenttool.GenerateMediaBatch, call.ID)
		state.storeDelivery(runID, item)
	}
}

func (state *cloudAgentRuntime) deliveryForCall(call cloudAgentCall) *CloudAgentDeliveryItem {
	if state.Delivery == nil {
		return nil
	}
	for i := len(state.Delivery.Items) - 1; i >= 0; i-- {
		it := &state.Delivery.Items[i]
		if it.CallID == call.ID && it.Tool == call.Function.Name && it.ModelTaskID == state.PiModelTaskID {
			return it
		}
	}
	return nil
}

func cloudAgentDeliveryVerifySchema() map[string]any {
	return map[string]any{"type": "object", "properties": map[string]any{
		"callId": map[string]any{"type": "string"}, "taskId": map[string]any{"type": "string"},
	}, "required": []string{}, "additionalProperties": false}
}

func cloudAgentHandleDeliveryVerify(repo *repository.Repository, userID string, state *cloudAgentRuntime, call cloudAgentCall, services ...*Service) (any, error) {
	var args struct {
		CallID string `json:"callId"`
		TaskID string `json:"taskId"`
	}
	if err := decodeCloudAgentJSONObject(call.Function.Arguments, &args); err != nil {
		return nil, cloudAgentJSONArgumentError(err)
	}
	s := cloudAgentToolService(services)
	if s == nil || state == nil || state.RuntimeRunID == "" || state.RuntimeRunID != cloudAgentID(userID, state.Request.IdempotencyKey) {
		return nil, BadAuthRequest("缺少本轮交付记录")
	}
	run, err := repo.CloudAgent(userID, state.RuntimeRunID)
	if err != nil {
		return nil, err
	}
	return s.recheckCloudAgentDelivery(context.Background(), run, state, "", args.CallID, args.TaskID)
}

func chooseAgentDelivery(d *CloudAgentDelivery, stepID, callID, taskID string) (CloudAgentDeliveryItem, error) {
	if d == nil {
		return CloudAgentDeliveryItem{}, BadAuthRequest("本轮没有可复核的交付记录")
	}
	var match *CloudAgentDeliveryItem
	selected := stepID != "" || callID != "" || taskID != ""
	for i := len(d.Items) - 1; i >= 0; i-- {
		it := &d.Items[i]
		if stepID != "" && it.StepID != stepID || callID != "" && it.CallID != callID || taskID != "" && it.TaskID != taskID {
			continue
		}
		if !selected {
			if it.Status != "verified" {
				return *it, nil
			}
			if match == nil {
				match = it
			}
			continue
		}
		if match != nil {
			return CloudAgentDeliveryItem{}, BadAuthRequest("有多条匹配的交付记录，请指定原任务 ID")
		}
		match = it
	}
	if match == nil {
		return CloudAgentDeliveryItem{}, BadAuthRequest("目标不属于本轮可核对的交付记录")
	}
	return *match, nil
}

// Called outside a write transaction. No mutation, model call, resubmission,
// visual inspection or billing action is permitted here.
func (s *Service) recheckCloudAgentDelivery(ctx context.Context, run *model.CloudAgentExecution, state *cloudAgentRuntime, stepID, callID string, taskID ...string) (*CloudAgentDelivery, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if run == nil || state == nil || run.UserID == "" || run.ID == "" || run.CanvasID != state.Request.CanvasID ||
		run.ID != cloudAgentID(run.UserID, state.Request.IdempotencyKey) || run.MemoryScope != state.Request.MemoryScope {
		return nil, BadAuthRequest("交付记录与会话不匹配")
	}
	target := ""
	if len(taskID) > 0 {
		target = taskID[0]
	}
	prior, err := chooseAgentDelivery(state.Delivery, stepID, callID, target)
	if err != nil {
		return nil, err
	}
	if prior.Reason == "operation_undone" {
		return nil, BadAuthRequest("原操作已撤销，请重新选择目标并提交新的操作")
	}
	repo := s.repo.WithContext(ctx)
	if state.Request.MemoryScope != "" {
		var canvas *model.CanvasProject
		if run.CanvasID != "" {
			canvas, err = repo.CanvasProjectMetadataForUser(run.UserID, run.CanvasID)
			if err != nil {
				return nil, projectMemoryLookup(err)
			}
		}
		if cloudAgentMemoryScope(state.Request, canvas) != run.MemoryScope {
			return nil, creationConflict("原画布的归属已变化")
		}
	}
	item := prior
	switch {
	case deliveryCanvasWrite(prior.Tool):
		item = agentCanvasDelivery(repo, run.UserID, run.CanvasID, prior, state.Request.TargetScope, false)
	case deliveryProfessional(prior.Tool):
		next, ok := s.recheckProfessionalDelivery(run.UserID, state.Request, prior)
		if !ok {
			return nil, BadAuthRequest("原业务记录当前无法核对")
		}
		item = next
	case prior.Tool == agenttool.GenerateMedia || prior.Tool == agenttool.GenerateMediaBatch || prior.Tool == agenttool.ImageLayerSplit:
		if prior.TaskID == "" || !slices.Contains(state.TaskIDs, prior.TaskID) {
			return nil, BadAuthRequest("原任务与本轮交付不匹配")
		}
		task, err := repo.TaskForUser(run.UserID, prior.TaskID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, BadAuthRequest("原任务不可用，请核对任务中心")
		}
		if err != nil {
			return nil, err
		}
		if task.AgentRunID != run.ID || task.ProjectID != run.CanvasID {
			return nil, BadAuthRequest("任务不属于当前会话和画布")
		}
		item = verifyAgentMediaDelivery(repo, run, task, prior.NodeID, s.probeAgentDeliveryContext(ctx, task))
		item.NodeID = prior.NodeID
		if prior.SourceVersion != "" && item.SourceVersion != prior.SourceVersion {
			if item.Status == "verified" {
				item.Status, item.Reason, item.Detail = "failed", "resource_changed", "任务代次或素材版本已变化，请核对原成果"
			}
			item.SourceVersion = prior.SourceVersion
			item.ResourceID = prior.ResourceID
		}
	default:
		return nil, BadAuthRequest("此类记录不支持复核")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	item.Tool, item.CallID, item.ModelTaskID, item.StepID, item.BatchID, item.TaskID = prior.Tool, prior.CallID, prior.ModelTaskID, prior.StepID, prior.BatchID, prior.TaskID
	view := &CloudAgentDelivery{Items: []CloudAgentDeliveryItem{item}}
	view.summarize()
	return view, nil
}

func (state *cloudAgentRuntime) applyAgentRecheck(runID string, view *CloudAgentDelivery) {
	if view == nil || len(view.Items) != 1 || state.Delivery == nil {
		return
	}
	item := view.Items[0]
	prev := slices.IndexFunc(state.Delivery.Items, func(v CloudAgentDeliveryItem) bool {
		return sameAgentDelivery(v, item) && v.StepID == item.StepID && v.TaskID == item.TaskID && v.CallID == item.CallID
	})
	if prev < 0 {
		return
	}
	state.storeDelivery(runID, item)
	if item.StepID == "" || state.PlanReplanRequired || state.hasRunningSubagents() {
		return
	}
	idx := slices.IndexFunc(state.Plan, func(p cloudAgentPlanItem) bool { return p.ID == item.StepID && p.ToolName == item.Tool })
	if idx < 0 {
		return
	}
	step := state.Plan[idx]
	// Only the exact receipt that originally blocked this definition can
	// release the step. A new plan or another target never inherits this grant.
	if len(step.ResultRefs) == 0 {
		return
	}
	if item.BatchID != "" {
		if step.ApprovalID != item.BatchID || state.MediaBatch == nil || state.MediaBatch.ID != item.BatchID || state.MediaBatch.Phase != cloudAgentMediaBatchPhaseDone {
			return
		}
		if item.Status == "verified" && !state.verifiedBatchItems(state.MediaBatch) {
			return
		}
	} else {
		if !strings.HasPrefix(step.ResultRefs[0], runID+"/") || !strings.HasSuffix(step.ResultRefs[0], "/"+item.CallID) ||
			item.ModelTaskID != "" && step.ResultRefs[0] != runID+"/"+item.ModelTaskID+"/"+item.CallID ||
			item.TaskID != "" && !slices.Contains(step.ResultRefs, item.TaskID) {
			return
		}
	}
	plan := slices.Clone(state.Plan)
	if item.Status == "verified" {
		if (step.Status != "doing" && step.Status != "pending") || step.BlockedReason == "" {
			return
		}
		plan[idx].Status, plan[idx].Verification, plan[idx].BlockedReason = "done", "verified", ""
	} else {
		affected := planning.Affected(planSteps(plan), []string{item.StepID})
		for i := range plan {
			p := &plan[i]
			if !affected[p.ID] {
				continue
			}
			if i == idx {
				p.Status, p.BlockedReason = "pending", "原交付尚未通过核验，请核对原记录"
			} else if p.Status == "pending" && len(p.ResultRefs) == 0 {
				// Unstarted children are already held by the dependency graph and
				// can become ready automatically once the same proof is restored.
				continue
			} else {
				p.Status, p.BlockedReason = "pending", "等待上游交付复核后重新确认"
				p.ApprovalID = ""
			}
			p.Verification = "unverified"
		}
	}
	if validateAgentPlan(plan) != nil {
		return
	}
	state.Plan = plan
	state.planChanged(runID)
}

func (state *cloudAgentRuntime) invalidateUndoneDelivery(runID, callID, appliedHash string) {
	if state.Delivery == nil || callID == "" || appliedHash == "" {
		return
	}
	for i := len(state.Delivery.Items) - 1; i >= 0; i-- {
		item := state.Delivery.Items[i]
		if !deliveryCanvasWrite(item.Tool) || item.CallID != callID || item.SourceVersion != appliedHash {
			continue
		}
		item.Status, item.Reason, item.Detail = "blocked", "operation_undone", "本次画布操作已撤销，不能继续作为交付依据"
		state.applyAgentRecheck(runID, &CloudAgentDelivery{Items: []CloudAgentDeliveryItem{item}})
		return
	}
}
