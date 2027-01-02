package app

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"strings"
	"unicode/utf8"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// The inventory is a read-only, reproducible projection of the saved graph.
// Its hash pins a scan across turns, never authorizes a target or a write.
type productionCanvasFilter struct {
	Offset     int    `json:"offset,omitempty"`
	FrameID    string `json:"frameId,omitempty"`
	NodeType   string `json:"nodeType,omitempty"`
	TaskStatus string `json:"taskStatus,omitempty"`
}

type productionFrameArgs struct {
	NodeIDs []string `json:"nodeIds"`
	FrameID string   `json:"frameId,omitempty"`
	Title   string   `json:"title,omitempty"`
}

func (s *Service) productionCanvas(ctx context.Context, a productionAction) (productionResult, error) {
	if err := ctx.Err(); err != nil {
		return productionResult{}, err
	}
	if a.Domain != "canvas" || a.UserID == "" || a.State == nil || a.State.Request.CanvasID == "" ||
		a.State.Request.Production == nil || a.ProductionID == "" || a.ProductionID != a.State.Request.Production.ID ||
		!slices.Contains(a.State.Request.ContextScope, "canvas") || !cloudAgentToolAllowed(a.State.Request, agenttool.CanvasGetState) ||
		a.SourceIndex != nil || a.ObjectID != "" || (a.ProjectID != "" && a.ProjectID != a.State.Request.CanvasID) {
		return productionResult{}, agentTargetOutside()
	}
	repo := s.runnerRepo(a.State).WithContext(ctx)
	switch a.Action {
	case "inventory":
		if a.Mode != "read" {
			return productionResult{}, BadAuthRequest("画布清单仅支持读取")
		}
		return productionCanvasInventory(repo, a)
	case "frame":
		if a.State.Request.TargetScope == nil || a.State.Request.TargetScope.Mode != "edit" ||
			!cloudAgentToolAllowed(a.State.Request, agenttool.CanvasArrangeNodes) || !cloudAgentToolAllowed(a.State.Request, agenttool.CanvasApplyOps) {
			return productionResult{}, agentTargetReadOnly()
		}
		var args productionFrameArgs
		if err := decodeCloudAgentJSONObject(string(a.Params), &args); err != nil {
			return productionResult{}, cloudAgentJSONArgumentError(err)
		}
		switch a.Mode {
		case "prepare":
			plan, err := planProductionFrame(repo, a, args)
			if err != nil {
				return productionResult{}, err
			}
			return productionResult{Version: a.Version, Data: plan.preview}, nil
		case "execute":
			return s.commitProductionFrame(ctx, repo, a, args)
		}
	}
	return productionResult{}, BadAuthRequest("画布创作操作无效")
}

// MCPTaskSummaries already restricts task types, user and real canvas
// ownership in SQL and never fetches raw prompts, credentials or outputs.
// Its result cap is 51. Always pass a nonempty, bounded explicit ID list.
func productionCanvasStatuses(repo *repository.Repository, userID, canvasID string, nodes []map[string]any) (map[string]string, error) {
	ids := make([]string, 0)
	statuses := make(map[string]string)
	for _, node := range nodes {
		id := agentCanvasNodeTaskID(node)
		if id != "" && statuses[id] == "" {
			statuses[id] = "unavailable"
			ids = append(ids, id)
		}
	}
	for chunk := range slices.Chunk(ids, 50) {
		rows, err := repo.MCPTaskSummaries(userID, canvasID, chunk, 1)
		if err != nil {
			return nil, err
		}
		for _, task := range rows {
			if task.ProjectID == canvasID && task.Status != "" {
				statuses[task.ID] = string(task.Status)
			}
		}
	}
	return statuses, nil
}

func productionCanvasInventory(repo *repository.Repository, a productionAction) (productionResult, error) {
	var query productionCanvasFilter
	if len(a.Params) != 0 {
		if err := decodeCloudAgentJSONObject(string(a.Params), &query); err != nil {
			return productionResult{}, cloudAgentJSONArgumentError(err)
		}
	}
	if query.Offset < 0 || query.Offset > 0 && !cloudAgentSHA256(a.Version) ||
		len(query.NodeType) > 80 || len(query.FrameID) > 80 {
		return productionResult{}, BadAuthRequest("画布续页需要原查询、清单版本和有效分页起点")
	}
	switch query.TaskStatus {
	case "", "unavailable", "not_submitted", "failed", "cancelled", "queued", "running", "succeeded":
	default:
		return productionResult{}, BadAuthRequest("任务状态筛选条件无效")
	}
	project, err := repo.CanvasProjectForUser(a.UserID, a.State.Request.CanvasID)
	if err != nil {
		return productionResult{}, err
	}
	doc, err := creationDocument(project.PayloadJSON)
	if err != nil {
		return productionResult{}, err
	}
	scope := a.State.Request.TargetScope
	if err := checkAgentTarget(scope, project, doc); err != nil {
		return productionResult{}, err
	}
	visible := scopedAgentCanvasDocument(a.State, doc)
	all := creationMaps(visible["nodes"])
	index := cloudAgentLayoutNodesByID(visible)
	if len(index) != len(all) || query.FrameID != "" && stringField(index[query.FrameID], "type") != "frame" {
		return productionResult{}, BadAuthRequest("请核对当前范围内的背板和节点编号")
	}
	// For a filtered scan do not fetch the tasks of unrelated nodes.
	candidates := make([]map[string]any, 0, len(all))
	for _, n := range all {
		if query.NodeType != "" && stringField(n, "type") != query.NodeType ||
			query.FrameID != "" && stringField(n, "parentId") != query.FrameID {
			continue
		}
		candidates = append(candidates, n)
	}
	statuses, err := productionCanvasStatuses(repo, a.UserID, project.ID, candidates)
	if err != nil {
		return productionResult{}, err
	}
	incoming, outgoing := make(map[string]int), make(map[string]int)
	for _, edge := range creationMaps(visible["connections"]) {
		from, to := stringField(edge, "fromNodeId"), stringField(edge, "toNodeId")
		if index[from] != nil && index[to] != nil {
			incoming[to]++
			outgoing[from]++
		}
	}
	hash := cloudAgentCanvasHash(doc)
	version := creationHash([]any{agentTargetBinding(project), a.State.Request.BranchID, hash, agentTargetIdentity(scope),
		query.NodeType, query.FrameID, query.TaskStatus, statuses})
	if a.Version != "" && a.Version != version {
		return productionResult{}, creationConflict("清单条件、画布或任务状态已变化，请重新检查范围")
	}
	items := make([]map[string]any, 0, 40)
	byStatus := make(map[string]int)
	byType := make(map[string]int)
	count, locked := 0, 0
	for _, n := range candidates {
		status := "not_submitted"
		if taskID := agentCanvasNodeTaskID(n); taskID != "" {
			status = statuses[taskID]
		}
		if query.TaskStatus != "" && query.TaskStatus != status {
			continue
		}
		id, kind := stringField(n, "id"), stringField(n, "type")
		if len(id) > 80 || len(kind) > 80 {
			return productionResult{}, BadAuthRequest("节点编号或类型不符合可处理范围")
		}
		if _, ok := cloudAgentNodeCapabilityForNode(n); !ok {
			kind = "unsupported"
		}
		byType[kind]++
		byStatus[status]++
		if agentTargetLocked(n) {
			locked++
		}
		count++
		if count <= query.Offset || len(items) == 40 {
			continue
		}
		item := map[string]any{"id": id, "type": kind, "title": truncateRunes(stringField(n, "title"), 64),
			"taskStatus": status, "locked": agentTargetLocked(n), "inputs": incoming[id], "outputs": outgoing[id]}
		if parent := stringField(n, "parentId"); parent != "" {
			item["grouped"] = true
			if index[parent] != nil {
				item["frameId"] = parent
			}
		}
		if taskID := agentCanvasNodeTaskID(n); taskID != "" && status != "unavailable" {
			item["taskId"] = taskID
		}
		if meta, _ := n["metadata"].(map[string]any); meta["dramaRef"] != nil {
			item["adoptionSource"] = "drama_get_context"
		}
		items = append(items, item)
	}
	if query.Offset > 0 && query.Offset >= count {
		return productionResult{}, BadAuthRequest("画布分页已越界")
	}
	latest, err := repo.CanvasProjectMetadataForUser(a.UserID, project.ID)
	if err != nil {
		return productionResult{}, err
	}
	if latest.Revision != project.Revision || agentTargetBinding(latest) != agentTargetBinding(project) {
		return productionResult{}, agentTargetChanged()
	}
	next := 0
	if query.Offset+len(items) < count {
		next = query.Offset + len(items)
	}
	data := map[string]any{"canvasId": project.ID, "canvasRevision": project.Revision, "snapshotHash": hash,
		"totalNodes": len(all), "matched": count, "byType": byType, "byTaskStatus": byStatus,
		"locked": locked, "nodes": items, "nextOffset": next, "hasMore": next > 0,
		"targetLimit": agentTargetNodeLimit, "writeLimit": 20, "readOnly": true}
	if raw, err := json.Marshal(data); err != nil || len(raw) > cloudAgentReadPageBytes {
		return productionResult{}, BadAuthRequest("画布清单超过单页预算，请缩小检查范围")
	}
	return productionResult{Data: data, Version: version}, nil
}

// A frame changes real parent-child relations. Layout bands, by contrast,
// are only a placement option and must never silently reparent a node.
type productionFramePlan struct {
	project *model.CanvasProject
	doc     map[string]any
	frameID string
	preview cloudAgentApprovalPreview
}

func planProductionFrame(repo *repository.Repository, a productionAction, args productionFrameArgs) (*productionFramePlan, error) {
	args.Title = strings.TrimSpace(args.Title)
	scope := a.State.Request.TargetScope
	if scope == nil || scope.Mode != "edit" || !cloudAgentSHA256(a.Version) {
		return nil, agentTargetOutside()
	}
	if len(args.NodeIDs) == 0 || (args.FrameID == "") == (args.Title == "") || utf8.RuneCountInString(args.Title) > 80 {
		return nil, BadAuthRequest("请指定成员节点，以及已有背板编号或新背板名称之一")
	}
	limit := 20
	if args.FrameID == "" {
		limit-- // adding the frame is one write too
		if scope.Rect == nil || scope.Kind != "region" || len(scope.NodeIDs) >= agentTargetNodeLimit {
			return nil, agentTargetOutside()
		}
	}
	if err := dedupeCloudAgentIDs(args.NodeIDs, limit, "成员节点", "每批含创建背板最多 20 项", "成员编号无效或重复"); err != nil {
		return nil, err
	}
	project, err := repo.CanvasProjectForUser(a.UserID, a.State.Request.CanvasID)
	if err != nil {
		return nil, err
	}
	doc, err := creationDocument(project.PayloadJSON)
	if err != nil {
		return nil, err
	}
	if checkAgentTarget(scope, project, doc) != nil || cloudAgentCanvasHash(doc) != a.Version {
		return nil, agentTargetChanged()
	}
	all := creationMaps(doc["nodes"])
	index := cloudAgentLayoutNodesByID(doc)
	allowed := agentTargetSet(scope)
	if len(index) != len(all) {
		return nil, agentTargetChanged()
	}
	plan := &productionFramePlan{project: project, doc: doc, frameID: args.FrameID}
	var frameBounds CloudAgentTargetRect
	var title string
	if args.FrameID != "" {
		frame := index[args.FrameID]
		meta, _ := frame["metadata"].(map[string]any)
		config, _ := meta["frame"].(map[string]any)
		var ok bool
		frameBounds, ok = agentTargetBounds(frame)
		if !allowed[args.FrameID] || !ok || stringField(frame, "type") != "frame" || agentRemovalProtected(frame) ||
			config["collapsed"] == true || stringField(frame, "parentId") != "" {
			return nil, agentTargetOutside()
		}
		title = truncateRunes(stringField(frame, "title"), 80)
	} else {
		title = args.Title
		plan.frameID = cloudAgentID(a.UserID, creationHash([]any{"canvas-frame", project.ID, a.RunID, a.StepID, a.Version, args}))
		if index[plan.frameID] != nil {
			return nil, agentTargetChanged()
		}
	}
	left, top, right, bottom := math.Inf(1), math.Inf(1), math.Inf(-1), math.Inf(-1)
	members := make([]map[string]any, 0, len(args.NodeIDs))
	for _, id := range args.NodeIDs {
		n := index[id]
		bounds, ok := agentTargetBounds(n)
		if !allowed[id] || !ok || agentRemovalProtected(n) || !cloudAgentLayoutMovable(n) {
			return nil, agentTargetOutside()
		}
		if args.FrameID != "" && !frameBounds.contains(bounds) {
			return nil, BadAuthRequest("成员不完全位于背板内，请先整理成员位置")
		}
		meta, _ := n["metadata"].(map[string]any)
		if stringField(meta, "agentDraftRunId") != "" && agentCanvasNodeTaskID(n) == "" {
			return nil, creationConflict("请保留未提交的生成草稿")
		}
		members = append(members, n)
		left, top = math.Min(left, bounds.X), math.Min(top, bounds.Y)
		right, bottom = math.Max(right, bounds.X+bounds.Width), math.Max(bottom, bounds.Y+bounds.Height)
	}
	statuses, err := productionCanvasStatuses(repo, a.UserID, project.ID, members)
	if err != nil {
		return nil, err
	}
	for _, status := range statuses {
		if !cloudAgentTaskTerminal(model.TaskStatus(status)) {
			return nil, creationConflict("成员任务尚未完成或未能核对，请刷新清单")
		}
	}
	plan.preview = cloudAgentApprovalPreview{Kind: "arrange_nodes", Title: "归入画布背板",
		Description: fmt.Sprintf("将 %d 个指定节点归入「%s」，保留原坐标和内容", len(members), title)}
	if args.FrameID == "" {
		pad := cloudAgentBoardFramePad
		r := CloudAgentTargetRect{X: left - pad, Y: top - pad - cloudAgentBoardFrameHeader,
			Width: right - left + 2*pad, Height: bottom - top + 2*pad + cloudAgentBoardFrameHeader}
		if !r.valid() || !scope.Rect.contains(r) {
			return nil, BadAuthRequest("新背板超出锁定区域，请预留边距并重新确认范围")
		}
		frame := (&cloudAgentBoardBuilder{}).frameNode(plan.frameID, title, cloudAgentBoardFrameColors[0], r.X, r.Y, r.Width, r.Height)
		all = append(all, frame)
		doc["nodes"] = all
		plan.preview.Items = append(plan.preview.Items, cloudAgentApprovalPreviewItem{
			Operation: "add_node", NodeID: plan.frameID, NodeType: "frame", ResultTitle: title,
			Summary: fmt.Sprintf("新建背板「%s」，尺寸 %g × %g", title, r.Width, r.Height),
		})
	}
	for _, n := range members {
		n["parentId"] = plan.frameID
		var details []string
		if status := statuses[agentCanvasNodeTaskID(n)]; status != "" {
			// The task can become successful independently of the document.
			// A preview for failed videos must not regroup a corrected shot.
			label := map[string]string{"failed": "失败", "cancelled": "已取消", "succeeded": "成功"}[status]
			details = []string{"原任务状态为" + label}
		}
		plan.preview.Items = append(plan.preview.Items, cloudAgentApprovalPreviewItem{
			Operation: "update_node", NodeID: stringField(n, "id"), NodeTitle: truncateRunes(stringField(n, "title"), 80),
			NodeType: stringField(n, "type"), TargetNodeID: plan.frameID, TargetNodeTitle: title,
			Fields: []string{"parentId"}, Summary: "归入背板「" + title + "」", Details: details,
		})
	}
	return plan, nil
}

// The mutation, inverse, event and production receipt commit or roll back
// together. The coordinator consumes the receipt on its next revision.
func (s *Service) commitProductionFrame(ctx context.Context, repo *repository.Repository, a productionAction, args productionFrameArgs) (productionResult, error) {
	if a.Binding == nil || a.OperationKey == "" || a.ApprovalID == "" || a.RunID == "" || a.ProductionID == "" ||
		a.Binding.OperationKey != a.OperationKey || a.Binding.RunID != a.RunID || a.Binding.UserID != a.UserID {
		return productionResult{}, BadAuthRequest("缺少已批准的背板操作")
	}
	run, err := repo.CloudAgent(a.UserID, a.RunID)
	if err != nil {
		return productionResult{}, err
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return productionResult{}, err
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	var result productionResult
	var updated model.AgentProductionBinding
	err = repo.MutateCloudAgent(a.UserID, a.RunID, run.Revision, func(current *model.CloudAgentExecution, tx *repository.Repository) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		state, err := cloudAgentDecode(current)
		if err != nil {
			return err
		}
		if current.Status != "running" && current.Status != "queued" || current.CleanupPending ||
			state.Approval == nil || state.Approval.ID != a.ApprovalID || state.Approval.Decision != "approve" ||
			state.Decisions[a.ApprovalID] != "approve" || state.Approval.Call.Function.Name != agenttool.ProductionControl || state.Request.TargetScope == nil ||
			state.Request.Production == nil || state.Request.Production.ID != a.ProductionID ||
			state.Request.CanvasID != a.State.Request.CanvasID || state.Request.BranchID != a.State.Request.BranchID ||
			state.Request.TargetScope.Digest != a.State.Request.TargetScope.Digest ||
			!cloudAgentToolAllowed(state.Request, agenttool.CanvasArrangeNodes) ||
			!cloudAgentToolAllowed(state.Request, agenttool.CanvasApplyOps) {
			return agentTargetChanged()
		}
		header, err := tx.AgentProduction(a.UserID, a.ProductionID, true)
		if err != nil {
			return err
		}
		if header.PauseRequested || header.StopRequested || header.BranchID != state.Request.BranchID ||
			header.ScopeDigest != productionScope(state.Request) ||
			header.ConversationID != firstNonEmpty(current.ConversationID, current.ID) {
			return creationConflict("制作计划已变化，请重新确认")
		}
		binding, err := tx.AgentProductionBinding(a.UserID, a.OperationKey)
		if err != nil {
			return err
		}
		if binding.PlanRevision != state.PlanRevision || state.PlanReplanRequired || len(state.PendingInterjections) > 0 ||
			state.ProductionPending != "" || state.PlanHoldUntilStep > state.Step {
			return creationConflict("制作步骤或要求已变化，请先更新分组计划")
		}
		if binding.ID != a.Binding.ID || binding.Revision != a.Binding.Revision || binding.RunID != a.RunID ||
			binding.ProductionID != a.ProductionID || binding.Domain != a.Domain || binding.Action != a.Action ||
			binding.StepID != a.StepID || binding.InputDigest != a.Binding.InputDigest || binding.ReceiptRef != "" ||
			binding.ObjectVersion != a.Version || binding.ApprovalID != a.ApprovalID {
			return repository.ErrCreationConflict
		}
		payload, err := decodeProductionPayload(binding)
		if err != nil || !jsonValuesEqual(payload.Action, a) ||
			payload.AuthorizationRevision != header.AuthorizationRevision ||
			!jsonValuesEqual(payload.Result, productionResult{}) {
			return creationConflict("制作回执已变化，请先核对原结果")
		}
		scoped, err := bindAgentCanvasTarget(tx, a.UserID, &state)
		if err != nil {
			return err
		}
		a.State = &state
		plan, err := planProductionFrame(scoped, a, args)
		if err != nil {
			return err
		}
		var approved cloudAgentApprovalPreview
		rawPreview, err := json.Marshal(payload.Prepared.Data)
		if err != nil || json.Unmarshal(rawPreview, &approved) != nil || !jsonValuesEqual(approved, plan.preview) {
			return creationConflict("分组成员或原任务状态已变化，请重新确认差异")
		}
		before := plan.project.PayloadJSON
		if err := saveCloudAgentDocument(scoped, plan.project, plan.doc, policy); err != nil {
			return err
		}
		afterHash := cloudAgentCanvasHash(plan.doc)
		if afterHash == a.Version {
			return creationConflict("分组未产生可核实的变更")
		}
		if err := cloudAgentCanvasEventRecorder(a.RunID, &state)(scoped, cloudAgentMutationInput{
			UserID: a.UserID, CanvasID: plan.project.ID, StepID: binding.ID, Operation: agenttool.CanvasArrangeNodes,
			BeforeSnapshotHash: a.Version, AfterSnapshotHash: afterHash, BeforeJSON: before, Preview: &plan.preview,
		}); err != nil {
			return err
		}
		record, err := tx.LatestCloudAgentCanvasMutation(a.UserID, a.RunID)
		if err != nil {
			return err
		}
		if record.StepID != binding.ID || record.Status != "applied" || state.TargetUndo == nil || state.TargetUndo.StepID != binding.ID {
			return creationConflict("本批无法完整保留局部撤销，请缩小分组")
		}
		result = productionResult{ReceiptRef: record.ID, Version: afterHash, Data: map[string]any{
			"canvasId": plan.project.ID, "frameId": plan.frameID, "nodeIds": args.NodeIDs,
			"canvasRevision": plan.project.Revision, "snapshotHash": afterHash, "committed": true,
		}}
		payload.Result = result
		body, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		// Keep the approved input identity intact for idempotent recovery.
		// Output frame identity and revision are in payload.Result.
		binding.ReceiptRef = record.ID
		binding.ApprovalID, binding.PayloadJSON = a.ApprovalID, string(body)
		if err := tx.SaveAgentProductionBinding(binding, binding.Revision); err != nil {
			return err
		}
		updated = *binding
		cloudAgentInvalidateReadCache(&state)
		return cloudAgentSave(current, &state)
	})
	if err != nil {
		return productionResult{}, err
	}
	*a.Binding = updated
	return result, nil
}
