package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/agent/planning"
	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
)

type cloudAgentPlanItem struct {
	ID        string   `json:"id"`
	Title     string   `json:"title"`
	Status    string   `json:"status"`
	DependsOn []string `json:"dependsOn,omitempty"`
	Role      string   `json:"role,omitempty"`
	ToolName  string   `json:"toolName,omitempty"`
	Delegate  bool     `json:"delegate,omitempty"`
	Domain    string   `json:"domain,omitempty"`
	Action    string   `json:"action,omitempty"`
	Optional  bool     `json:"optional,omitempty"`

	// Only the server writes evidence. It is never execution authority.
	Verification  string   `json:"verification,omitempty"`
	ResultRefs    []string `json:"resultRefs,omitempty"`
	ApprovalID    string   `json:"approvalId,omitempty"`
	BlockedReason string   `json:"blockedReason,omitempty"`
}

// Keep derived fields out of the model's writable schema and strict decoder.
type cloudAgentPlanUpdate struct {
	BaseRevision *int `json:"baseRevision,omitempty"`
	Items        []struct {
		ID        string   `json:"id"`
		Title     string   `json:"title"`
		Status    string   `json:"status"`
		DependsOn []string `json:"dependsOn,omitempty"`
		Role      string   `json:"role,omitempty"`
		ToolName  string   `json:"toolName,omitempty"`
		Delegate  bool     `json:"delegate,omitempty"`
		Domain    string   `json:"domain,omitempty"`
		Action    string   `json:"action,omitempty"`
		Optional  bool     `json:"optional,omitempty"`
	} `json:"items"`
}

func planSteps(items []cloudAgentPlanItem) []planning.Step {
	steps := make([]planning.Step, len(items))
	for i, item := range items {
		steps[i] = planning.Step{ID: item.ID, DependsOn: item.DependsOn, Done: item.Status == "done"}
	}
	return steps
}

func cloudAgentPlanView(state *cloudAgentRuntime) cloudAgentRuntimeContext {
	view := cloudAgentRuntimeContext{
		Kind: cloudAgentContextPlan, Items: slices.Clone(state.Plan), PlanRevision: state.PlanRevision, ReplanRequired: state.PlanReplanRequired,
	}
	schedule, err := productionPlanSchedule(state.Plan)
	for i := range view.Items {
		item := &view.Items[i]
		if item.Status == "done" {
			continue
		}
		switch {
		case err != nil:
			item.BlockedReason = "计划依赖无效，等待调整"
		case state.PlanReplanRequired:
			item.BlockedReason = "等待按最新要求调整计划"
		case len(schedule.Waiting[item.ID]) > 0:
			item.BlockedReason = "等待前置步骤 " + strings.Join(schedule.Waiting[item.ID], "、")
		case item.ToolName == agenttool.ProductionControl && !verifiedProductionDependencies(state.Plan, *item):
			item.BlockedReason = "前置步骤缺少已核实的原始回执"
		}
		if item.BlockedReason != "" {
			view.BlockedIDs = append(view.BlockedIDs, item.ID)
		}
	}
	if err == nil && !state.PlanReplanRequired {
		for _, id := range schedule.Ready {
			if !slices.Contains(view.BlockedIDs, id) {
				view.ReadyIDs = append(view.ReadyIDs, id)
			}
		}
	}
	return view
}

func cloudAgentPlanPayload(state *cloudAgentRuntime) map[string]any {
	view := cloudAgentPlanView(state)
	if view.Items == nil {
		view.Items = []cloudAgentPlanItem{}
	}
	return map[string]any{"items": view.Items, "planRevision": view.PlanRevision, "replanRequired": view.ReplanRequired,
		"readyIds": view.ReadyIDs, "blockedIds": view.BlockedIDs, "pendingTitles": cloudAgentPendingPlanItems(state.Plan)}
}

func (state *cloudAgentRuntime) planChanged(runID string) {
	state.PlanRevision++
	state.ActionNudged = false
	state.event(runID, "plan_updated", cloudAgentPlanPayload(state))
}

func (state *cloudAgentRuntime) reviewPlanAfterInterjection(runID string) {
	if len(cloudAgentPendingPlanItems(state.Plan)) == 0 {
		return
	}
	state.withdrawUnstartedDelegations()
	state.PlanReplanRequired = true
	state.planChanged(runID)
}

// A reminder may suggest work but never issue a tool call. Already started work
// takes precedence over independent pending steps in the same plan.
func cloudAgentNextPlanTitle(state *cloudAgentRuntime) string {
	view := cloudAgentPlanView(state)
	if view.ReplanRequired {
		return "根据最新要求复核未完成计划"
	}
	var next string
	for _, item := range view.Items {
		if !slices.Contains(view.ReadyIDs, item.ID) {
			continue
		}
		if item.Status == "doing" {
			return item.Title
		}
		if next == "" {
			next = item.Title
		}
	}
	return next
}

func cloudAgentPendingPlanItems(plan []cloudAgentPlanItem) []string {
	pending := make([]string, 0, len(plan))
	for _, item := range plan {
		if item.Status != "done" {
			pending = append(pending, item.Title)
		}
	}
	return pending
}

const cloudAgentPlanBlockMarker = "\n\n## 本轮待办清单\n\n"

func stripCloudAgentPlanBlock(system string) string {
	if i := strings.Index(system, cloudAgentPlanBlockMarker); i >= 0 {
		return system[:i]
	}
	return system
}

func isCloudAgentRuntimeContextMessage(message map[string]any) bool {
	if stringField(message, "role") != "user" {
		return false
	}
	return stringField(message, cloudAgentContextSourceKey) == "runtime"
}

func stripCloudAgentRuntimeContext(messages []map[string]any) []map[string]any {
	if len(messages) == 0 || !isCloudAgentRuntimeContextMessage(messages[len(messages)-1]) {
		return messages
	}
	var context cloudAgentRuntimeContext
	content := strings.TrimPrefix(stringField(messages[len(messages)-1], "content"), cloudAgentRuntimeContextMarker)
	if json.Unmarshal([]byte(content), &context) != nil || context.Kind != cloudAgentContextPlan {
		return messages
	}
	return messages[:len(messages)-1]
}

func attachCloudAgentPlan(canonical *canonicalAgentRequest, plan []cloudAgentPlanItem) {
	attachCloudAgentPlanView(canonical, &cloudAgentRuntime{Plan: plan})
}

func attachCloudAgentPlanView(canonical *canonicalAgentRequest, state *cloudAgentRuntime) {
	if canonical == nil {
		return
	}
	canonical.SystemPrompt = stripCloudAgentPlanBlock(canonical.SystemPrompt)
	canonical.Messages = stripCloudAgentRuntimeContext(canonical.Messages)
	if len(state.Plan) == 0 && state.PlanRevision == 0 {
		return
	}
	canonical.Messages = append(slices.Clone(canonical.Messages), cloudAgentRuntimeMessage(cloudAgentPlanView(state)))
}

func samePlanStep(a, b cloudAgentPlanItem) bool {
	return a.ID == b.ID && a.Title == b.Title && a.ToolName == b.ToolName && a.Delegate == b.Delegate && a.Role == b.Role &&
		a.Domain == b.Domain && a.Action == b.Action && a.Optional == b.Optional && slices.Equal(a.DependsOn, b.DependsOn)
}

func planStepIndex(items []cloudAgentPlanItem) map[string]cloudAgentPlanItem {
	index := make(map[string]cloudAgentPlanItem, len(items))
	for _, item := range items {
		index[item.ID] = item
	}
	return index
}

func cloudAgentPlanRequiresFirstApproval(state *cloudAgentRuntime, call cloudAgentCall) bool {
	if state == nil || state.Approval != nil {
		return false
	}
	// Do not ask users to approve stale or impossible plans. Validation errors
	// return through the regular tool-result path, including the current revision.
	proposed := *state
	if _, err := applyPlanRevision(&proposed, call, true); err != nil {
		return false
	}
	if len(proposed.delegationsForApproval()) > 0 {
		return true
	}
	if state.Request.PermissionMode != "request_approval" || len(proposed.Plan) < 2 {
		return false
	}
	if len(state.Plan) == 0 {
		return true
	}
	// Existing unversioned checklists already passed their original review.
	if state.PlanRevision == 0 || legacyPlanSchema(state.Canonical.Tools) {
		return false
	}
	before := planStepIndex(state.Plan)
	for _, item := range proposed.Plan {
		if !samePlanStep(before[item.ID], item) {
			return true
		}
	}
	return false
}

func cloudAgentPlanNudgeMessage(state *cloudAgentRuntime, pendingTitle string) map[string]any {
	return cloudAgentRuntimeMessage(cloudAgentRuntimeContext{
		Kind: cloudAgentContextPendingPlan, PendingTitle: pendingTitle,
		LatestUserMessage: cloudAgentLatestUserInstruction(state.Canonical.Messages),
	})
}

// cloudAgentPiPlanNudgePrompt 是 Pi 完成闸的待办催办续跑提示词。Pi 会话投影不保留
// 消息来源标记，优先取已恢复来源的最新插话；无插话时使用运行请求。
func cloudAgentPiPlanNudgePrompt(state *cloudAgentRuntime, pendingTitle string) string {
	latest := state.Request.Prompt
	for i := len(state.Canonical.Messages) - 1; i >= 0; i-- {
		if msg := state.Canonical.Messages[i]; msg[cloudAgentContextSourceKey] == "user_interjection" {
			latest = runtimeContentText(msg["content"])
			break
		}
	}
	return stringField(cloudAgentRuntimeMessage(cloudAgentRuntimeContext{
		Kind: cloudAgentContextPendingPlan, PendingTitle: pendingTitle,
		LatestUserMessage: latest, PlanRevision: state.PlanRevision, ReplanRequired: state.PlanReplanRequired,
	}), "content")
}

// cloudAgentPiResumePromptNudgesPlan 判断恢复提示词是否为完成闸写下的待办催办。
func cloudAgentPiResumePromptNudgesPlan(state *cloudAgentRuntime) bool {
	if state == nil || !state.ActionNudged || !strings.HasPrefix(state.PiResumePrompt, cloudAgentRuntimeContextMarker) {
		return false
	}
	var context cloudAgentRuntimeContext
	if json.Unmarshal([]byte(strings.TrimPrefix(state.PiResumePrompt, cloudAgentRuntimeContextMarker)), &context) != nil {
		return false
	}
	return context.Kind == cloudAgentContextPendingPlan
}

func cloudAgentPlanApprovalPreview(call cloudAgentCall) (cloudAgentApprovalPreview, bool) {
	var args cloudAgentPlanUpdate
	if err := decodeCloudAgentJSONObject(call.Function.Arguments, &args); err != nil {
		return cloudAgentApprovalPreview{}, false
	}
	delegates := 0
	items := make([]cloudAgentApprovalPreviewItem, 0, len(args.Items))
	for _, entry := range args.Items {
		title := strings.TrimSpace(entry.Title)
		if title == "" {
			continue
		}
		title = entry.ID + " · " + title
		if entry.Delegate && entry.Status == "doing" {
			delegates++
			title = "子任务 · " + childRoleLabel(entry.Role) + " · " + title
		} else if entry.Role != "" {
			title += " · " + entry.Role
		}
		if len(entry.DependsOn) > 0 {
			title += "（依赖 " + strings.Join(entry.DependsOn, "、") + "）"
		}
		if entry.ToolName != "" {
			title += " · " + entry.ToolName
		}
		if entry.Domain != "" {
			title += " · " + entry.Domain + "/" + entry.Action
		}
		if entry.Optional {
			title += " · 可选"
		}
		items = append(items, cloudAgentApprovalPreviewItem{Operation: "plan_step", Summary: truncateRunes(title, 240)})
	}
	if delegates > 0 {
		return cloudAgentApprovalPreview{Kind: "plan", Title: "确认委派分析", Description: fmt.Sprintf("将由 %d 个只读子智能体分别调用一次当前文本模型，计入本轮步数和积分预算。不会写入、生成媒体或执行外部工具。拒绝将结束本轮。", delegates), Items: items}, true
	}
	if len(items) < 2 {
		return cloudAgentApprovalPreview{}, false
	}
	return cloudAgentApprovalPreview{
		Kind:        "plan",
		Title:       "确认执行计划",
		Description: fmt.Sprintf("共 %d 步。拒绝会结束本轮。确认计划后，写入和生成仍按各自规则审批。", len(items)),
		Items:       items,
	}, true
}

// A running session created with v17 has no baseRevision in its frozen tool
// schema. Keep that exact legacy contract usable without relaxing new plans.
func legacyPlanSchema(tools []map[string]any) bool {
	for _, tool := range tools {
		fn, _ := tool["function"].(map[string]any)
		if fn["name"] != agenttool.PlanUpdate {
			continue
		}
		params, _ := fn["parameters"].(map[string]any)
		props, _ := params["properties"].(map[string]any)
		return props["items"] != nil && props["baseRevision"] == nil
	}
	return false
}

func cloudAgentApplyPlanUpdate(state *cloudAgentRuntime, call cloudAgentCall) (any, error) {
	result, err := applyPlanRevision(state, call, false)
	if err != nil {
		// Return the current authoritative version even on a rejected proposal.
		return cloudAgentPlanPayload(state), cloudAgentFieldError("items", "invalid_value", err.Error())
	}
	return result, nil
}

func applyPlanRevision(state *cloudAgentRuntime, call cloudAgentCall, preview bool) (any, error) {
	if state.ProductionPending != "" {
		return nil, BadAuthRequest("原制作阶段正在执行，请先核对原作业")
	}
	if state.hasRunningSubagents() {
		return nil, BadAuthRequest("子任务正在执行，请等待原任务结算")
	}
	var args cloudAgentPlanUpdate
	if err := decodeCloudAgentJSONObject(call.Function.Arguments, &args); err != nil || args.Items == nil {
		return nil, BadAuthRequest("计划必须包含 items 数组，只接受计划定义字段，取消全部请传 []")
	}
	if len(args.Items) > 20 {
		return nil, BadAuthRequest("待办清单最多 20 项")
	}
	if (args.BaseRevision != nil && *args.BaseRevision != state.PlanRevision) ||
		(args.BaseRevision == nil && state.PlanRevision > 0 && !legacyPlanSchema(state.Canonical.Tools)) {
		return nil, fmt.Errorf("计划版本已变化，请使用最新 baseRevision=%d", state.PlanRevision)
	}
	before := planStepIndex(state.Plan)
	items := make([]cloudAgentPlanItem, len(args.Items))
	var changed []string
	for i, in := range args.Items {
		item := cloudAgentPlanItem{ID: strings.TrimSpace(in.ID), Title: strings.TrimSpace(in.Title), Status: in.Status,
			Role: strings.TrimSpace(in.Role), ToolName: strings.TrimSpace(in.ToolName), DependsOn: in.DependsOn, Delegate: in.Delegate,
			Domain: in.Domain, Action: in.Action, Optional: in.Optional}
		if state.Request.Production == nil && (item.Domain != "" || item.Action != "" || item.Optional || item.ToolName == agenttool.ProductionControl) {
			return nil, BadAuthRequest("专业制作计划必须绑定当前作品")
		}
		if validateCloudAgentID(item.ID, "计划步骤 ID", 64) != nil || item.Title == "" || utf8.RuneCountInString(item.Title) > 240 || utf8.RuneCountInString(item.Role) > 40 || len(item.DependsOn) > 19 {
			return nil, BadAuthRequest("计划项需要 1–64 字的 id、1–240 字的标题，职责最多 40 字，依赖最多 19 项")
		}
		for j, id := range item.DependsOn {
			item.DependsOn[j] = strings.TrimSpace(id)
		}
		slices.Sort(item.DependsOn)
		if item.Status != "pending" && item.Status != "doing" && item.Status != "done" {
			return nil, BadAuthRequest("计划状态必须是 pending、doing 或 done")
		}
		old, exists := before[item.ID]
		same := samePlanStep(old, item)
		if item.ToolName == agenttool.ProductionControl && !(same && item.Status == "done" && old.Status == "done") &&
			(!productionActionAllowed(item.Domain, item.Action, "prepare") || state.Request.TargetScope != nil && item.Domain != "canvas") {
			return nil, BadAuthRequest("该制作动作不在当前工作范围内")
		}
		if item.Delegate && item.Status == "done" && (!same || old.Status != "done") {
			return nil, BadAuthRequest("委派步骤只能由原任务回执完成")
		}
		if item.ToolName != "" && !(same && old.Status == "done" && item.Status == "done") && !cloudAgentPlanToolAvailable(state, item.ToolName) {
			return nil, BadAuthRequest("本轮不支持该计划工具绑定：" + item.ToolName)
		}
		if exists && (!same || (old.Status == "done" && item.Status != "done")) {
			changed = append(changed, item.ID)
		}
		if same && old.Status == item.Status {
			item = old
		} else if item.Status == "done" {
			if item.ToolName != "" && !exists {
				return nil, BadAuthRequest("工具步骤必须由真实回执确认完成")
			} else if same && item.ToolName != "" {
				return nil, BadAuthRequest("尚未收到该步骤的成功回执")
			} else {
				item.Verification = "reported"
			}
		} else if item.ToolName != "" || item.Delegate {
			item.Verification = "unverified"
		}
		items[i] = item
	}
	if err := validateProductionWindowChange(state, items); err != nil {
		return nil, err
	}
	affected := planning.Affected(planSteps(items), changed)
	// Changing a definition invalidates the old result and its descendants.
	// Independent completed work keeps its immutable receipt.
	for i := range items {
		item := &items[i]
		if !affected[item.ID] {
			continue
		}
		item.ResultRefs, item.ApprovalID, item.Verification, item.BlockedReason = nil, "", "", ""
		if item.Status == "done" || (item.Status == "doing" && !slices.Contains(changed, item.ID)) {
			item.Status = "pending"
		}
		if item.ToolName != "" || item.Delegate {
			item.Verification = "unverified"
		}
	}
	if err := validateAgentPlan(items); err != nil {
		return nil, err
	}
	if !preview {
		for i := range items {
			item := &items[i]
			if !item.Delegate || item.Status != "doing" || item.ApprovalID != "" {
				continue
			}
			a := state.Approval
			if a == nil || a.ID == "" || state.Decisions[a.ID] != "approve" || a.Decision != "approve" || !cloudAgentToolCallsEquivalent(a.Call, call) {
				return nil, BadAuthRequest("委派须由用户确认当前计划")
			}
			item.ApprovalID = a.ID
		}
	}
	if state.PlanReplanRequired || !slices.EqualFunc(state.Plan, items, func(a, b cloudAgentPlanItem) bool { return samePlanStep(a, b) && a.Status == b.Status }) {
		// A later write from this same model response may still refer to the removed target.
		after := planStepIndex(items)
		if len(changed) > 0 || slices.ContainsFunc(state.Plan, func(old cloudAgentPlanItem) bool { _, kept := after[old.ID]; return !kept }) {
			state.PlanHoldUntilStep = state.Step + 1
		}
		state.PlanRevision++
		state.ActionNudged = false
		state.PlanReplanRequired = false
		state.Plan = items
	}
	return cloudAgentPlanPayload(state), nil
}

// Verify dependencies on restore as well as update. Existing unversioned
// checklists have no bindings; their original proof-free status remains readable.
func validateAgentPlan(items []cloudAgentPlanItem) error {
	if len(items) > 20 {
		return fmt.Errorf("待办清单最多 20 项")
	}
	if len(items) == 0 {
		return nil
	}
	schedule, err := productionPlanSchedule(items)
	if err != nil {
		return err
	}
	doing := map[string]bool{}
	delegates := 0
	for _, item := range items {
		if err := validateProductionPlanItem(item); err != nil {
			return err
		}
		if item.Status != "pending" && item.Status != "doing" && item.Status != "done" {
			return fmt.Errorf("计划状态无效")
		}
		if item.Status != "pending" && len(schedule.Waiting[item.ID]) > 0 {
			return fmt.Errorf("前置步骤尚未完成：%s", item.ID)
		}
		if item.Delegate {
			if childRoleLabel(item.Role) == "" || item.ToolName != "" || sanitizeCloudAgentChildText(item.Title) == "" {
				return fmt.Errorf("委派需要有效职责、独立目标且不可绑定工具")
			}
			if item.Status == "doing" {
				delegates++
				if delegates > 2 {
					return fmt.Errorf("同时最多委派两个分析步骤")
				}
			}
		}
		if item.ToolName == "" && !item.Delegate {
			continue
		}
		if item.Status == "done" && (item.Verification != "verified" || len(item.ResultRefs) == 0 || item.ResultRefs[0] == "") {
			return fmt.Errorf("计划工具步骤缺少已核验回执")
		}
		if item.Status == "doing" && !item.Delegate {
			if doing[item.ToolName] {
				return fmt.Errorf("同一工具同时只能绑定一个进行中步骤")
			}
			doing[item.ToolName] = true
		}
	}
	return nil
}

// Supported bindings have a concrete result contract. Other steps can still
// report progress, but their text never manufactures a verified tool receipt.
var cloudAgentPlanToolNames = []string{
	agenttool.CanvasGetState, agenttool.CanvasListNodeTypes, agenttool.CanvasApplyOps,
	agenttool.CanvasCreateCharacter, agenttool.CanvasReadStoryboard, agenttool.CanvasReadBatchTable,
	agenttool.CanvasCreateStoryboard, agenttool.CanvasEditStoryboard, agenttool.CanvasEditBatchTable,
	agenttool.GenerateMedia, agenttool.GenerateMediaBatch, agenttool.ImageLayerSplit,
	agenttool.CanvasArrangeNodes, agenttool.CanvasBuildBoard, agenttool.PrevisSceneCreate, agenttool.PrevisApplyPatch,
	agenttool.DramaProjectCreate, agenttool.DramaEpisodeCreate, agenttool.DramaShotUpdate,
	agenttool.DramaAdoptCanvasMedia, agenttool.DramaChapterUpdate, agenttool.DramaSettingsUpdate,
	agenttool.PersonaGetProfile, agenttool.EcommerceGetProduct, agenttool.EcommerceGetDelivery, agenttool.EcommerceQualityCheck, agenttool.RemakeGetAnalysis,
}

func cloudAgentPlanToolAvailable(state *cloudAgentRuntime, name string) bool {
	if !slices.Contains(cloudAgentPlanToolNames, name) && (state.Request.Production == nil || name != agenttool.ProductionControl) {
		return false
	}
	for _, tool := range state.Canonical.Tools {
		fn, _ := tool["function"].(map[string]any)
		if fn["name"] == name {
			return cloudAgentToolAllowed(state.Request, name)
		}
	}
	return false
}

// Require an explicit doing item for a bound tool. An unrelated read remains
// possible, but a skipped dependency cannot create a draft or prompt for money.
func cloudAgentPlanGate(state *cloudAgentRuntime, call cloudAgentCall) error {
	name := call.Function.Name
	if state.ProductionPending != "" && !agenttool.Of(name).ReadOnly() {
		return BadAuthRequest("专业阶段已有在途作业，等待原回执")
	}
	if name == agenttool.PlanUpdate || name == agenttool.AskUser {
		return nil
	}
	policy := agenttool.Of(name)
	if name == agenttool.MediaBatchControl {
		var args cloudAgentMediaBatchControlArgs
		if json.Unmarshal([]byte(call.Function.Arguments), &args) == nil && (args.Action == "cancel" || args.Action == "status") {
			return nil
		}
		// Never release an old trial after the plan removed its original step.
		if batch := state.MediaBatch; batch != nil && batch.ID != "" && batch.ID == state.PlanBatchID &&
			!slices.ContainsFunc(state.Plan, func(item cloudAgentPlanItem) bool {
				return item.Status == "doing" && item.ToolName == agenttool.GenerateMediaBatch && item.ApprovalID == batch.ID
			}) {
			return BadAuthRequest("原批次的计划步骤已调整，请核对原任务")
		}
	}
	if policy.Write() || policy.Media() || (policy.RequiresWriteMode && !policy.ReadOnly()) {
		if state.PlanHoldUntilStep > state.Step {
			return BadAuthRequest("本批计划已调整，旧操作未执行")
		}
		if state.PlanReplanRequired {
			return BadAuthRequest("用户已追加要求，需先复核计划")
		}
	}
	matched := false
	for _, item := range state.Plan {
		if item.ToolName != name || (item.Status == "done" && policy.ReadOnly()) {
			continue
		}
		matched = true
		if item.Status == "doing" && slices.Contains(cloudAgentPlanView(state).ReadyIDs, item.ID) {
			return nil
		}
	}
	if matched || name == agenttool.ProductionControl {
		return BadAuthRequest("该工具尚无就绪且进行中的计划步骤")
	}
	return nil
}

func planReceiptConfirmed(state *cloudAgentRuntime, name string, fields map[string]any) bool {
	if fields == nil || fields["skipped"] == true || fields["readLoopGuard"] == true || fields["cacheReplay"] == true ||
		fields["isError"] == true || fields["error"] != nil || fields["writebackError"] != nil || fields["phase"] == "superseded_by_user" {
		return false
	}
	if state.CallIndex < 0 || state.CallIndex >= len(state.Calls) {
		return false
	}
	proof := state.deliveryForCall(state.Calls[state.CallIndex])
	if deliveryCanvasWrite(name) || deliveryProfessional(name) {
		if proof == nil || proof.Status != "verified" || proof.Tool != name {
			return false
		}
		if deliveryProfessional(name) {
			return true
		}
		return proof.SourceVersion != "" && state.Request.CanvasID != "" && fields["canvasId"] == state.Request.CanvasID
	}
	switch name {
	case agenttool.CanvasGetState:
		return fields["source"] == "canvas_snapshot" && fields["nodes"] != nil && stringField(fields, "snapshotHash") != ""
	case agenttool.CanvasListNodeTypes:
		return len(creationMaps(fields["nodes"])) > 0
	case agenttool.CanvasReadStoryboard:
		return stringField(fields, "nodeId") != "" && stringField(fields, "nodeSnapshotHash") != "" && fields["storyboard"] != nil
	case agenttool.CanvasReadBatchTable:
		return stringField(fields, "nodeId") != "" && stringField(fields, "snapshotHash") != "" && fields["batchTable"] != nil
	case agenttool.GenerateMedia, agenttool.ImageLayerSplit:
		return proof != nil && proof.Status == "verified" && proof.TaskID == state.MediaTaskID && proof.NodeID == stringField(fields, "nodeId") &&
			state.MediaTaskID != "" && fields["taskId"] == state.MediaTaskID && fields["taskSubmitted"] == true &&
			fields["phase"] == "completion" && fields["status"] == model.TaskStatusSucceeded && stringField(fields, "nodeId") != ""
	case agenttool.GenerateMediaBatch:
		batch := state.MediaBatch
		return batch != nil && batch.ID != "" && fields["batchId"] == batch.ID && batch.Phase == cloudAgentMediaBatchPhaseDone &&
			fields["phase"] == cloudAgentMediaBatchPhaseDone && state.verifiedBatchItems(batch)
	}
	return false
}

// Called only as part of the server's tool-result transaction, before clearing
// the approval or advancing the call cursor. Never infer proof from model text.
func (state *cloudAgentRuntime) observePlanResult(runID string, call cloudAgentCall, result any, err error) {
	// Only observeProductionStep may credit a versioned native job receipt.
	if call.Function.Name == agenttool.ProductionControl {
		return
	}
	fields, _ := result.(map[string]any)
	if err == nil && (call.Function.Name == agenttool.GenerateMediaBatch || call.Function.Name == agenttool.MediaBatchControl) {
		state.observeDeliveryBatchResult(runID, call, fields)
	}
	if len(state.Plan) == 0 || runID == "" || call.ID == "" || state.PlanReplanRequired ||
		state.CallIndex < 0 || state.CallIndex >= len(state.Calls) || state.Calls[state.CallIndex].ID != call.ID ||
		state.Calls[state.CallIndex].Function.Name != call.Function.Name {
		return
	}
	name := call.Function.Name
	if name == agenttool.MediaBatchControl && state.MediaBatch != nil && state.MediaBatch.CallID == call.ID {
		name = agenttool.GenerateMediaBatch
	}
	for i, item := range state.Plan {
		if item.ToolName != name || item.Status != "doing" {
			continue
		}
		if name == agenttool.GenerateMediaBatch {
			batch := state.MediaBatch
			if batch == nil || batch.ID == "" || batch.CallID != call.ID || fields["batchId"] != batch.ID {
				return
			}
			if call.Function.Name == agenttool.MediaBatchControl && item.ApprovalID != batch.ID {
				return
			}
			if call.Function.Name == agenttool.GenerateMediaBatch {
				state.PlanBatchID = batch.ID
				item.ApprovalID = batch.ID
			}
			if batch.Phase == cloudAgentMediaBatchPhaseCanaryDone {
				item.BlockedReason = "等待原批次试跑确认"
			} else if batch.Phase == cloudAgentMediaBatchPhaseDone && !planReceiptConfirmed(state, name, fields) {
				item.BlockedReason = "批次未全部交付，请核对原任务"
			}
		}
		confirmed := err == nil && planReceiptConfirmed(state, name, fields)
		proof := state.deliveryForCall(call)
		if name != agenttool.GenerateMediaBatch && proof != nil {
			if proof.StepID != item.ID {
				return
			}
			if !confirmed {
				item.BlockedReason = "实际结果尚未核验，请核对原记录"
			}
		}
		if !confirmed && fields["taskSubmitted"] == true && (name == agenttool.GenerateMedia || name == agenttool.ImageLayerSplit) &&
			state.MediaTaskID != "" && fields["taskId"] == state.MediaTaskID && fields["phase"] == "completion" {
			item.BlockedReason = "已提交任务未成功交付，请核对原任务"
		}
		if !confirmed && item.BlockedReason == "" {
			return
		}
		if approval := state.Approval; approval != nil && approval.Decision == "approve" && approval.Call.ID == call.ID {
			item.ApprovalID = approval.ID
		}
		stepID := firstNonEmpty(state.PiModelTaskID, fmt.Sprintf("step-%d", state.Step))
		item.ResultRefs = []string{runID + "/" + stepID + "/" + call.ID}
		if proof != nil && name != agenttool.GenerateMediaBatch && proof.TaskID != "" {
			item.ResultRefs = append(item.ResultRefs, proof.TaskID)
		} else if id := firstNonEmpty(stringField(fields, "taskId"), stringField(fields, "batchId")); id != "" {
			item.ResultRefs = append(item.ResultRefs, id)
		}
		if confirmed {
			item.Status, item.Verification, item.BlockedReason = "done", "verified", ""
		} else if item.BlockedReason == state.Plan[i].BlockedReason && item.ApprovalID == state.Plan[i].ApprovalID {
			return
		}
		state.Plan = slices.Clone(state.Plan)
		state.Plan[i] = item
		state.planChanged(runID)
		return
	}
}

func cloudAgentConfirmationPointFingerprint(_ string, options []map[string]any, fields []map[string]any) string {
	// Options and form field definitions are the durable identity of a decision point.
	// Question wording is intentionally ignored so harmless paraphrases do not consume
	// another confirmation round.
	parts := make([]string, 0, len(options)+len(fields))
	for _, option := range options {
		label := strings.ToLower(strings.Join(strings.Fields(stringValue(option["label"])), " "))
		detail := strings.ToLower(strings.Join(strings.Fields(stringValue(option["detail"])), " "))
		parts = append(parts, "option\x00"+label+"\x00"+detail)
	}
	for _, field := range fields {
		id := strings.ToLower(strings.Join(strings.Fields(stringValue(field["id"])), " "))
		typ := strings.ToLower(strings.Join(strings.Fields(stringValue(field["type"])), " "))
		parts = append(parts, "field\x00"+id+"\x00"+typ+"\x00"+stringValue(field["defaultValue"]))
	}
	sort.Strings(parts)
	canonical := strings.Join(parts, "\x00")
	sum := sha256.Sum256([]byte(canonical))
	return hex.EncodeToString(sum[:])
}

func cloudAgentHasConfirmationFingerprint(state *cloudAgentRuntime, fingerprint string) bool {
	if state == nil || fingerprint == "" {
		return false
	}
	for _, existing := range state.ConfirmationFingerprints {
		if existing == fingerprint {
			return true
		}
	}
	return false
}

func cloudAgentCanRecordDecision(req CloudAgentRequest) bool {
	return req.TargetScope == nil && req.CanvasID != "" && len(req.ContextScope) == 1 && req.ContextScope[0] == "canvas" &&
		(req.PermissionMode == "request_approval" || req.PermissionMode == "auto")
}

func cloudAgentAskUser(call cloudAgentCall, states ...*cloudAgentRuntime) (any, error) {
	var state *cloudAgentRuntime
	if len(states) > 0 {
		state = states[0]
	}
	var args struct {
		Question   string `json:"question"`
		QuestionID string `json:"questionId"`
		Options    []struct {
			Label       string `json:"label"`
			Detail      string `json:"detail"`
			Recommended bool   `json:"recommended"`
		} `json:"options"`
		Fields []struct {
			ID      string `json:"id"`
			Title   string `json:"title"`
			Section string `json:"section"`
			Type    string `json:"type"`
			Options []struct {
				ID          string `json:"id"`
				Label       string `json:"label"`
				Detail      string `json:"detail"`
				Recommended bool   `json:"recommended"`
			} `json:"options"`
			DefaultValue json.RawMessage `json:"defaultValue"`
			Required     bool            `json:"required"`
			AllowCustom  bool            `json:"allowCustom"`
			Placeholder  string          `json:"placeholder"`
		} `json:"fields"`
		AllowFreeform  *bool `json:"allowFreeform"`
		RecordDecision bool  `json:"recordDecision"`
		Round          int   `json:"round"`
		MaxRounds      int   `json:"maxRounds"`
	}
	if err := decodeCloudAgentJSONObject(call.Function.Arguments, &args); err != nil {
		return nil, BadAuthRequest("工具参数必须是只含支持字段的JSON对象")
	}
	question := strings.TrimSpace(args.Question)
	if question == "" {
		return nil, BadAuthRequest("ask_user 必须给出 question：把要用户拍板的那一个问题一句话写清")
	}
	options := make([]map[string]any, 0, len(args.Options))
	for _, option := range args.Options {
		label := strings.TrimSpace(option.Label)
		if label == "" {
			continue
		}
		entry := map[string]any{"label": truncateRunes(label, 120)}
		if detail := strings.TrimSpace(option.Detail); detail != "" {
			entry["detail"] = truncateRunes(detail, 240)
		}
		// 推荐标记只给界面预选用；指纹只看选项文字，换个推荐项不算重复确认。
		if option.Recommended {
			entry["recommended"] = true
		}
		options = append(options, entry)
	}
	fields := make([]map[string]any, 0, len(args.Fields))
	validTypes := map[string]bool{"single_select": true, "multi_select": true, "segmented": true, "text": true, "textarea": true, "model_picker": true}
	for _, field := range args.Fields {
		id := strings.TrimSpace(field.ID)
		title := strings.TrimSpace(field.Title)
		if id == "" || title == "" || !validTypes[field.Type] {
			continue
		}
		entry := map[string]any{"id": truncateRunes(id, 80), "title": truncateRunes(title, 80), "type": field.Type, "required": field.Required, "allowCustom": field.AllowCustom}
		if section := strings.TrimSpace(field.Section); section != "" {
			entry["section"] = truncateRunes(section, 40)
		}
		var defaultValue string
		if len(field.DefaultValue) > 0 && json.Unmarshal(field.DefaultValue, &defaultValue) == nil {
			if value := strings.TrimSpace(defaultValue); value != "" {
				entry["defaultValue"] = truncateRunes(value, 200)
			}
		} else {
			var defaultValues []string
			if len(field.DefaultValue) > 0 && json.Unmarshal(field.DefaultValue, &defaultValues) == nil && len(defaultValues) > 0 {
				if len(defaultValues) > 8 {
					defaultValues = defaultValues[:8]
				}
				entry["defaultValue"] = defaultValues
			}
		}
		if placeholder := strings.TrimSpace(field.Placeholder); placeholder != "" {
			entry["placeholder"] = truncateRunes(placeholder, 200)
		}
		fieldOptions := make([]map[string]any, 0, len(field.Options))
		for _, option := range field.Options {
			label := strings.TrimSpace(option.Label)
			if label == "" {
				continue
			}
			optionEntry := map[string]any{"label": truncateRunes(label, 100), "recommended": option.Recommended}
			if id := strings.TrimSpace(option.ID); id != "" {
				optionEntry["id"] = truncateRunes(id, 80)
			}
			if detail := strings.TrimSpace(option.Detail); detail != "" {
				optionEntry["detail"] = truncateRunes(detail, 180)
			}
			fieldOptions = append(fieldOptions, optionEntry)
		}
		if len(fieldOptions) > 8 {
			fieldOptions = fieldOptions[:8]
		}
		if len(fieldOptions) > 0 {
			entry["options"] = fieldOptions
		}
		fields = append(fields, entry)
	}
	if len(fields) > cloudAgentAskUserMaxFields {
		fields = fields[:cloudAgentAskUserMaxFields]
	}
	if len(fields) > 0 && len(options) > 0 {
		return nil, BadAuthRequest("ask_user 的 options 与 fields 只能二选一；多个参数请只使用 fields")
	}
	if len(fields) == 0 && len(options) < 2 {
		return nil, BadAuthRequest("ask_user 必须提供动态表单字段，或至少 2 个候选项；若你自己能定，直接做完继续，不要问")
	}
	allowFreeform := true
	if args.AllowFreeform != nil {
		allowFreeform = *args.AllowFreeform
	}
	maxRounds := cloudAgentMaxConfirmationRounds
	currentRound := 1
	fingerprint := cloudAgentConfirmationPointFingerprint(question, options, fields)
	duplicate := false
	if state != nil {
		currentRound = state.ConfirmationRounds + 1
		duplicate = cloudAgentHasConfirmationFingerprint(state, fingerprint)
	}
	payload := map[string]any{
		"phase":         "question",
		"kind":          "form",
		"question":      truncateRunes(question, 400),
		"options":       options,
		"fields":        fields,
		"questionId":    truncateRunes(firstNonEmpty(strings.TrimSpace(args.QuestionID), call.ID), 100),
		"allowFreeform": allowFreeform,
		"round":         currentRound,
		"maxRounds":     maxRounds,
	}
	if len(fields) == 0 {
		payload["kind"] = "choice"
		delete(payload, "fields")
	}
	if args.RecordDecision && len(fields) > 0 && state != nil && cloudAgentCanRecordDecision(state.Request) {
		payload["recordDecision"] = true
		payload["decisionCanvasId"] = state.Request.CanvasID
	}
	if duplicate || currentRound > maxRounds {
		payload["phase"] = "defaulted"
		payload["defaulted"] = true
		payload["reason"] = "repeated_confirmation_point"
		if currentRound > maxRounds {
			payload["reason"] = "confirmation_round_limit"
		}
		payload["text"] = "确认次数已达到上限或确认点已重复。请使用安全默认方案继续，不要再次询问；最终回复中列出采用的默认假设。"
		if state != nil {
			state.PendingConfirmationFingerprint = ""
		}
		return payload, nil
	}
	if state != nil {
		state.ConfirmationRounds = currentRound
		state.ConfirmationFingerprints = append(state.ConfirmationFingerprints, fingerprint)
		state.PendingConfirmationFingerprint = fingerprint
	}
	return payload, nil
}

// skipRemainingCloudAgentCalls 结束本批剩余调用（ask_user 之后本轮不再继续执行）。
// 末尾的 flush 让"本批前面的看图结果"仍能落在全部 tool 结果之后：这批调用到这里已经
// 完整（每个声明的 tool_call_id 都有回执），但本轮就此结束、不会再走 advanceCloudAgent
// 的兜底 flush，少了这一步缓冲的图片会被丢掉。
func skipRemainingCloudAgentCalls(runID string, state *cloudAgentRuntime) {
	for index := state.CallIndex + 1; index < len(state.Calls); index++ {
		cloudAgentToolResult(runID, state, state.Calls[index], map[string]any{"skipped": true}, BadAuthRequest("本轮已结束（等待用户决定），该调用未执行"))
	}
	cloudAgentFlushPendingImages(state)
}

func cloudAgentCanonicalWithPlan(state *cloudAgentRuntime) canonicalAgentRequest {
	canonical := state.Canonical
	attachCloudAgentPlanView(&canonical, state)
	return canonical
}
