package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"gorm.io/gorm"
	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/canvas/contract"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// 批量生成：一次审批覆盖一组占位节点的收费生成。批准后由服务端执行器按并发提交、
// 逐条回写画布，阶段结束（试跑完成或全部结束）再把结果交回 Agent。
// 每次实际提交仍走 CreateTask 的完整准入：模型能力、参考归属、额度与报价都重新校验，
// 批次授权只放宽"每条都要用户点一次"，不放宽任何业务校验。
const (
	cloudAgentMediaBatchMaxItems      = 40
	cloudAgentMediaBatchStateLimit    = 200 << 10
	cloudAgentMediaBatchLeaseLifetime = 24 * time.Hour
	cloudAgentMediaBatchTaskLease     = 30 * time.Minute
	cloudAgentMediaBatchPollInterval  = time.Second
	cloudAgentMediaBatchDefaultSlots  = 3
)

const (
	cloudAgentMediaBatchPhaseApproval   = "approval"
	cloudAgentMediaBatchPhaseCanary     = "canary"
	cloudAgentMediaBatchPhaseCanaryDone = "canary_done"
	cloudAgentMediaBatchPhaseRunning    = "running"
	cloudAgentMediaBatchPhaseDone       = "done"
)

const (
	cloudAgentMediaBatchItemPending   = "pending"
	cloudAgentMediaBatchItemSubmitted = "submitted"
	cloudAgentMediaBatchItemSucceeded = "succeeded"
	cloudAgentMediaBatchItemFailed    = "failed"
	cloudAgentMediaBatchItemCancelled = "cancelled"
)

// cloudAgentPiMediaBatchPauseText 是批次在后台执行时交给运行时的占位结果；
// 批次结束后由真实回执替换（见 cloudAgentToolResultIsPlaceholder）。
const cloudAgentPiMediaBatchPauseText = "批次正在后台执行，完成后会把结果发给你。"

var errCloudAgentMediaBatchWait = errors.New("media batch submission must wait")

type cloudAgentMediaBatch struct {
	ID              string                     `json:"id"`
	CallID          string                     `json:"callId"`
	Mode            string                     `json:"mode"`
	ModelName       string                     `json:"modelName,omitempty"`
	Phase           string                     `json:"phase"`
	Concurrency     int                        `json:"concurrency"`
	Canary          bool                       `json:"canary,omitempty"`
	CapMicrocredits int64                      `json:"capMicrocredits"`
	Items           []cloudAgentMediaBatchItem `json:"items"`
}

type cloudAgentMediaBatchItem struct {
	NodeID       string   `json:"nodeId"`
	Title        string   `json:"title,omitempty"`
	Arguments    string   `json:"arguments"`
	ResolvedHash string   `json:"resolvedHash"`
	Amount       int64    `json:"amountMicrocredits"`
	Duration     int      `json:"durationSeconds,omitempty"`
	ResourceIDs  []string `json:"resourceIds,omitempty"`
	Status       string   `json:"status"`
	TaskIDs      []string `json:"taskIds,omitempty"`
	FailureStage string   `json:"failureStage,omitempty"`
	Error        string   `json:"error,omitempty"`
}

func (b *cloudAgentMediaBatch) active() bool {
	return b != nil && (b.Phase == cloudAgentMediaBatchPhaseCanary || b.Phase == cloudAgentMediaBatchPhaseRunning)
}

func (item cloudAgentMediaBatchItem) taskID() string {
	if len(item.TaskIDs) == 0 {
		return ""
	}
	return item.TaskIDs[len(item.TaskIDs)-1]
}

func cloudAgentMediaBatchActive(state *cloudAgentRuntime) bool {
	return state != nil && state.MediaBatch.active()
}

func (b *cloudAgentMediaBatch) counts() map[string]int {
	counts := map[string]int{"total": len(b.Items)}
	for _, item := range b.Items {
		counts[item.Status]++
	}
	return counts
}

func (b *cloudAgentMediaBatch) inFlight() int {
	count := 0
	for _, item := range b.Items {
		if item.Status == cloudAgentMediaBatchItemSubmitted {
			count++
		}
	}
	return count
}

func (b *cloudAgentMediaBatch) nextPending() int {
	for index, item := range b.Items {
		if item.Status == cloudAgentMediaBatchItemPending {
			if b.Phase == cloudAgentMediaBatchPhaseCanary && index != 0 {
				return -1
			}
			return index
		}
	}
	return -1
}

type cloudAgentMediaBatchArgs struct {
	Mode                       string `json:"mode"`
	LogicalModelID             string `json:"logicalModelId"`
	ChannelID                  string `json:"channelId"`
	ChannelModelKey            string `json:"channelModelKey"`
	Size                       string `json:"size"`
	Quality                    string `json:"quality"`
	ImageResolution            string `json:"imageResolution"`
	Duration                   int    `json:"durationSeconds"`
	VideoGenerateAudio         *bool  `json:"videoGenerateAudio"`
	VideoPromptOptimization    *bool  `json:"videoPromptOptimization,omitempty"`
	ImageParameters            string `json:"imageParameters,omitempty"`
	ModelOperation             string `json:"modelOperation,omitempty"`
	ModelParameters            string `json:"modelParameters,omitempty"`
	VideoWatermark             *bool  `json:"videoWatermark,omitempty"`
	VideoArkPrivateAssetUpload *bool  `json:"videoArkPrivateAssetUpload,omitempty"`
	Concurrency                int    `json:"concurrency"`
	Canary                     bool   `json:"canary"`
	Items                      []struct {
		NodeID      string                      `json:"nodeId"`
		Prompt      string                      `json:"prompt"`
		Duration    int                         `json:"durationSeconds"`
		VideoTarget *cloudAgentDramaVideoTarget `json:"videoTarget,omitempty"`
	} `json:"items"`
}

func decodeCloudAgentMediaBatchArgs(raw string) (cloudAgentMediaBatchArgs, error) {
	var args cloudAgentMediaBatchArgs
	if err := decodeCloudAgentJSONObject(raw, &args); err != nil {
		return args, cloudAgentJSONArgumentError(err)
	}
	args.Mode = strings.ToLower(strings.TrimSpace(args.Mode))
	if !cloudAgentGenerationModeSupported(args.Mode) {
		return args, cloudAgentFieldError("mode", "invalid_value", "批量生成模式不受支持；同一批只能是一种模式")
	}
	if len(args.Items) == 0 {
		return args, cloudAgentFieldError("items", "required", "批量生成至少需要一个条目")
	}
	if len(args.Items) > cloudAgentMediaBatchMaxItems {
		return args, cloudAgentFieldError("items", "item_count", fmt.Sprintf("一批最多 %d 条，请拆成多批", cloudAgentMediaBatchMaxItems))
	}
	seen := map[string]bool{}
	for index, item := range args.Items {
		if err := validateCloudAgentID(item.NodeID, "占位节点 ID", 80); err != nil {
			return args, cloudAgentFieldError(fmt.Sprintf("items[%d].nodeId", index), "invalid_value", cloudAgentSafeToolError(err))
		}
		if seen[item.NodeID] {
			return args, cloudAgentFieldError(fmt.Sprintf("items[%d].nodeId", index), "duplicate", "同一批里每个占位节点只能出现一次")
		}
		seen[item.NodeID] = true
		if item.Duration < 0 || (item.Duration > 0 && args.Mode != "video") {
			return args, cloudAgentFieldError(fmt.Sprintf("items[%d].durationSeconds", index), "invalid_value", "只有视频条目可以单独设置时长")
		}
	}
	if args.Concurrency < 0 || args.Concurrency > 10 {
		return args, cloudAgentFieldError("concurrency", "invalid_value", "并发数必须在 1 到 10 之间")
	}
	return args, nil
}

// cloudAgentMediaBatchNodePrompt 读取占位节点里保存的提示词：生成合同优先，旧节点退回编辑器正文。
func cloudAgentMediaBatchNodePrompt(node map[string]any) string {
	meta, _ := node["metadata"].(map[string]any)
	if raw, exists := meta["generationSpec"]; exists {
		if encoded, err := json.Marshal(raw); err == nil {
			if spec, err := contract.DecodeCanvasGenerationSpec(encoded); err == nil && strings.TrimSpace(spec.Prompt) != "" {
				return strings.TrimSpace(spec.Prompt)
			}
		}
	}
	for _, key := range []string{"composerContent", "prompt"} {
		if text := strings.TrimSpace(stringValue(meta[key])); text != "" {
			return text
		}
	}
	return ""
}

// cloudAgentMediaBatchItemArgs 把一个占位节点换算成等价的 generate_media 参数：
// 提示词来自条目覆盖或节点本身，参考来自节点现有入边（按连线顺序），首尾帧来自节点字段。
func cloudAgentMediaBatchItemArgs(doc map[string]any, args cloudAgentMediaBatchArgs, index int) (cloudAgentMediaArgs, error) {
	field := func(name string) string { return fmt.Sprintf("items[%d].%s", index, name) }
	item := args.Items[index]
	nodes, err := creationObjects(doc["nodes"])
	if err != nil {
		return cloudAgentMediaArgs{}, err
	}
	node := nodes[item.NodeID]
	if node == nil {
		return cloudAgentMediaArgs{}, cloudAgentFieldError(field("nodeId"), "not_found", "占位节点不在当前画布；请重新读取画布并使用真实节点 ID")
	}
	if stringValue(node["type"]) != args.Mode {
		return cloudAgentMediaArgs{}, cloudAgentFieldError(field("nodeId"), "invalid_value", "占位节点类型与本批生成模式不一致；图片、视频、音频请分批")
	}
	if reason, issue := cloudAgentMediaTargetIssue(node, args.Mode); reason != "" {
		return cloudAgentMediaArgs{}, cloudAgentFieldError(field("nodeId"), reason, issue+"；请把它移出本批")
	}
	prompt := strings.TrimSpace(item.Prompt)
	if prompt == "" {
		prompt = cloudAgentMediaBatchNodePrompt(node)
	}
	bound, isBound := cloudAgentDramaRefOf(node, nodes)
	if prompt == "" && args.Mode != "model" && args.Mode != "audio" && !(args.Mode == "video" && ((item.VideoTarget != nil && item.VideoTarget.Kind == "drama_segment") || (isBound && bound.Kind == "segment"))) {
		return cloudAgentMediaArgs{}, cloudAgentFieldError(field("prompt"), "required", "占位节点没有提示词；请在条目里提供 prompt，或先用 canvas_apply_ops 写入节点提示词")
	}
	a := cloudAgentMediaArgs{
		Mode: args.Mode, Prompt: prompt, LogicalModelID: args.LogicalModelID, ChannelID: args.ChannelID, ChannelModelKey: args.ChannelModelKey,
		Size: args.Size, Quality: args.Quality, ImageResolution: args.ImageResolution, ImageParameters: args.ImageParameters, NodeID: item.NodeID,
		ModelOperation: args.ModelOperation, ModelParameters: args.ModelParameters,
		Title: strings.TrimSpace(stringValue(node["title"])), ReferenceNodeIDs: []string{},
		VideoTarget: item.VideoTarget,
	}
	if a.Title == "" {
		a.Title = map[string]string{"image": "图片创作", "video": "视频创作", "audio": "音频创作", "model": "3D 模型创作"}[args.Mode]
	}
	if args.Mode == "video" {
		a.Duration = args.Duration
		if item.Duration > 0 {
			a.Duration = item.Duration
		}
		a.VideoGenerateAudio = args.VideoGenerateAudio
		a.VideoPromptOptimization = args.VideoPromptOptimization
		a.VideoWatermark = args.VideoWatermark
		a.VideoArkPrivateAssetUpload = args.VideoArkPrivateAssetUpload
	}
	seen := map[string]bool{}
	for _, edge := range creationMaps(doc["connections"]) {
		if stringValue(edge["toNodeId"]) != item.NodeID || stringValue(edge["fromHandleId"]) != "" || stringValue(edge["toHandleId"]) != "" {
			continue
		}
		fromID := stringValue(edge["fromNodeId"])
		source := nodes[fromID]
		if source == nil || seen[fromID] {
			continue
		}
		seen[fromID] = true
		switch {
		case cloudAgentCharacterNode(source):
			a.ReferenceNodeIDs = append(a.ReferenceNodeIDs, fromID)
		case stringValue(source["type"]) == "image" || stringValue(source["type"]) == "video" || stringValue(source["type"]) == "audio":
			a.ReferenceNodeIDs = append(a.ReferenceNodeIDs, fromID)
		case (stringValue(source["type"]) == "text" || stringValue(source["type"]) == "markdown") && a.SourceNodeID == "":
			a.SourceNodeID = fromID
		}
	}
	if len(a.ReferenceNodeIDs) > 16 {
		return cloudAgentMediaArgs{}, cloudAgentFieldError(field("nodeId"), "item_count", "占位节点的参考连线超过 16 个；请减少参考后再生成")
	}
	if args.Mode == "video" {
		meta, _ := node["metadata"].(map[string]any)
		for _, frame := range []struct {
			id     string
			target *string
		}{{stringValue(meta["videoStartFrameNodeId"]), &a.VideoStartFrameNodeID}, {stringValue(meta["videoEndFrameNodeId"]), &a.VideoEndFrameNodeID}} {
			if frame.id != "" && cloudAgentContainsString(a.ReferenceNodeIDs, frame.id) {
				*frame.target = frame.id
			}
		}
	}
	return a, nil
}

func cloudAgentMediaBatchItemCall(callID string, index int, a cloudAgentMediaArgs) (cloudAgentCall, error) {
	raw, err := json.Marshal(a)
	if err != nil {
		return cloudAgentCall{}, err
	}
	call := cloudAgentCall{ID: fmt.Sprintf("%s-item-%d", callID, index)}
	call.Function.Name, call.Function.Arguments = agenttool.GenerateMedia, string(raw)
	return call, nil
}

// cloudAgentMediaBatchProbeState 让条目准入按"未进入审批"的路径解析模型与规格：
// 批次没有单条 Prepared，也不能复用单条审批的报价。
func cloudAgentMediaBatchProbeState(state *cloudAgentRuntime) *cloudAgentRuntime {
	probe := *state
	probe.Approval = nil
	probe.AutoPreparedMedia = nil
	probe.AutoPreparedCallHash = ""
	return &probe
}

func cloudAgentMediaBatchResourceIDs(input map[string]any) []string {
	ids := []string{}
	seen := map[string]bool{}
	for _, field := range []string{"referenceImages", "referenceVideos", "referenceAudios"} {
		for _, ref := range creationMaps(input[field]) {
			key := stringValue(ref["storageKey"])
			if !strings.HasPrefix(key, "resource:") {
				continue
			}
			id := strings.TrimPrefix(key, "resource:")
			if id != "" && !seen[id] {
				seen[id] = true
				ids = append(ids, id)
			}
		}
	}
	return ids
}

func cloudAgentCreditsLabel(micro int64) string {
	return formatCreditAmount(micro) + " 积分"
}

// cloudAgentMediaBatchItemAdmissionError 只把"去掉这一条就能继续"的问题交回模型修正；
// 预算、权限和模型不可用等问题保持原分类，由通用准入路径决定是否终止。
func cloudAgentMediaBatchItemAdmissionError(index int, err error) error {
	var argumentErr *cloudAgentArgumentError
	if errors.As(err, &argumentErr) {
		var fieldErr *cloudAgentFieldArgumentError
		if errors.As(err, &fieldErr) && !strings.HasPrefix(fieldErr.Field, "items[") {
			return cloudAgentFieldErrorWithAllowed(fmt.Sprintf("items[%d].%s", index, fieldErr.Field), fieldErr.Issue, cloudAgentSafeToolError(err), fieldErr.AllowedValues)
		}
		return err
	}
	var admissionErr *cloudAgentMediaAdmissionError
	if errors.As(err, &admissionErr) {
		switch admissionErr.Reason {
		case "task_bound", "output_exists", "target_locked", "target_not_idle", "target_type_mismatch", "snapshot_conflict":
			return cloudAgentFieldError(fmt.Sprintf("items[%d].nodeId", index), admissionErr.Reason, cloudAgentSafeToolError(err)+"；请把它移出本批或重新读取画布")
		}
	}
	return err
}

type cloudAgentMediaBatchPrepared struct {
	plan  *cloudAgentMediaPlan
	item  cloudAgentMediaBatchItem
	model string
}

// requestCloudAgentMediaBatchApproval 逐条做无扣费准入，建好草稿节点后发出一张审批卡。
func (s *Service) requestCloudAgentMediaBatchApproval(run *model.CloudAgentExecution, state *cloudAgentRuntime, call cloudAgentCall) error {
	args, err := decodeCloudAgentMediaBatchArgs(call.Function.Arguments)
	if err != nil {
		return s.cloudAgentMediaError(run, state, "admission", false, false, err)
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return s.terminateCloudAgentContext(state.runnerCtx, run, "Agent 运行策略不可用，本轮已停止")
	}
	limit := policy.Task.ActiveTaskLimit
	if limit <= 0 {
		limit = 1
	}
	concurrency := args.Concurrency
	if concurrency == 0 {
		concurrency = cloudAgentMediaBatchDefaultSlots
	}
	if concurrency > limit {
		concurrency = limit
	}
	if active, countErr := s.repo.ActiveTaskCountForUser(run.UserID); countErr == nil && active >= int64(limit) {
		return s.cloudAgentMediaError(run, state, "admission", false, false, &cloudAgentMediaAdmissionError{
			error: BadAuthRequest(fmt.Sprintf("当前已有 %d 个任务在排队或运行，达到同时任务上限；请等它们完成后再申请批次", active)), Reason: "active_task_limit", Retryable: true,
		})
	}
	canvas, err := s.repo.CanvasProjectForUser(run.UserID, state.Request.CanvasID)
	if err != nil {
		return err
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		return err
	}
	probe := cloudAgentMediaBatchProbeState(state)
	prepared := make([]cloudAgentMediaBatchPrepared, 0, len(args.Items))
	var total int64
	videoSeconds := 0
	for index := range args.Items {
		itemArgs, err := cloudAgentMediaBatchItemArgs(doc, args, index)
		if err != nil {
			return s.cloudAgentMediaError(run, state, "admission", false, false, err)
		}
		itemCall, err := cloudAgentMediaBatchItemCall(call.ID, index, itemArgs)
		if err != nil {
			return err
		}
		req, plan, err := s.prepareCloudAgentMedia(run, probe, itemCall)
		if err != nil {
			return s.cloudAgentMediaError(run, state, "admission", false, false, cloudAgentMediaBatchItemAdmissionError(index, err))
		}
		preparation := &creationTaskPreparation{}
		req.creationPrepare = preparation
		task, err := s.CreateTask(run.UserID, req)
		if err != nil {
			return s.cloudAgentMediaError(run, state, "admission", false, false, cloudAgentMediaBatchItemAdmissionError(index, err))
		}
		if err := applyCloudAgentResolvedMediaDefaults(&req, plan, task); err != nil {
			return s.cloudAgentMediaError(run, state, "admission", false, false, cloudAgentMediaBatchItemAdmissionError(index, err))
		}
		resolvedHash, err := cloudAgentResolvedMediaHash(task)
		if err != nil {
			return err
		}
		modelName, err := s.cloudAgentMediaModelName(plan.Args)
		if err != nil {
			return s.cloudAgentMediaError(run, state, "admission", false, false, cloudAgentMediaBatchItemAdmissionError(index, err))
		}
		stored := plan.Args
		stored.Prompt, stored.SnapshotHash, stored.ConfigurationChange = itemArgs.Prompt, "", nil
		raw, err := json.Marshal(stored)
		if err != nil {
			return err
		}
		amount := int64(0)
		if preparation.Order != nil {
			amount = preparation.Order.AmountMicrocredits
		}
		total += amount
		videoSeconds += plan.Args.Duration
		prepared = append(prepared, cloudAgentMediaBatchPrepared{plan: plan, model: modelName, item: cloudAgentMediaBatchItem{
			NodeID: plan.Args.NodeID, Title: plan.Args.Title, Arguments: string(raw), ResolvedHash: resolvedHash,
			Amount: amount, Duration: plan.Args.Duration, ResourceIDs: cloudAgentMediaBatchResourceIDs(req.Input), Status: cloudAgentMediaBatchItemPending,
		}})
	}
	budget := state.Request.Budget
	// 预算不足是"拆小一点就能继续"的问题：按参数错误交回模型，由它拆批或告诉用户调高预算。
	if budget.MaxGenerationTasks > 0 && state.Generations+len(prepared) > budget.MaxGenerationTasks {
		return s.cloudAgentMediaError(run, state, "admission", false, false, cloudAgentFieldError("items", "item_count", fmt.Sprintf("本轮最多还能生成 %d 条，本批有 %d 条；请拆批，或请用户调高本轮生成次数预算", budget.MaxGenerationTasks-state.Generations, len(prepared))))
	}
	if args.Mode == "video" && budget.MaxVideoSeconds > 0 && state.VideoSeconds+videoSeconds > budget.MaxVideoSeconds {
		return s.cloudAgentMediaError(run, state, "admission", false, false, cloudAgentFieldError("items", "item_count", fmt.Sprintf("本批视频共 %d 秒，超过本轮剩余视频时长预算 %d 秒；请拆批，或请用户调高预算", videoSeconds, budget.MaxVideoSeconds-state.VideoSeconds)))
	}
	remaining, err := s.cloudAgentRemainingBudget(run, state)
	if err != nil {
		return err
	}
	if total > remaining {
		return s.cloudAgentMediaError(run, state, "admission", false, false, cloudAgentFieldError("items", "item_count", fmt.Sprintf("本批预计 %s，超过本轮剩余积分预算 %s；请拆批，或请用户调高本轮积分预算", cloudAgentCreditsLabel(total), cloudAgentCreditsLabel(remaining))))
	}
	approvalID := fmt.Sprintf("%s-%d-%d", run.ID, state.Step, state.CallIndex)
	batch := &cloudAgentMediaBatch{
		ID: approvalID, CallID: call.ID, Mode: args.Mode, ModelName: prepared[0].model, Phase: cloudAgentMediaBatchPhaseApproval,
		Concurrency: concurrency, Canary: args.Canary && len(prepared) > 1,
		CapMicrocredits: total, Items: make([]cloudAgentMediaBatchItem, 0, len(prepared)),
	}
	for _, entry := range prepared {
		batch.Items = append(batch.Items, entry.item)
	}
	if raw, err := json.Marshal(batch); err != nil {
		return err
	} else if len(raw) > cloudAgentMediaBatchStateLimit {
		return s.cloudAgentMediaError(run, state, "admission", false, false, cloudAgentFieldError("items", "item_count", "本批条目的提示词合计过长，请拆成两批"))
	}
	preview := cloudAgentMediaBatchApprovalPreview(batch, prepared)
	return s.mutateCloudAgentWithStorageLock(s.runnerRepo(state), run, func(current *model.CloudAgentExecution, repo *repository.Repository) error {
		plans := make([]*cloudAgentMediaPlan, 0, len(prepared))
		for i := range prepared {
			plans = append(plans, prepared[i].plan)
		}
		if err := createCloudAgentMediaDraftBatch(repoForAgentTarget(repo, state), run.UserID, state.Request.CanvasID, plans, policy, cloudAgentCanvasEventRecorder(run.ID, state)); err != nil {
			return err
		}
		resourceIDs := []string{}
		seen := map[string]bool{}
		for _, entry := range prepared {
			for _, id := range entry.item.ResourceIDs {
				if !seen[id] {
					seen[id] = true
					resourceIDs = append(resourceIDs, id)
				}
			}
		}
		if len(resourceIDs) > 0 {
			if err := repo.UpsertCloudAgentResourceLeases(run.UserID, run.ID, approvalID, resourceIDs, time.Now().UTC().Add(cloudAgentMediaBatchLeaseLifetime)); err != nil {
				return err
			}
		}
		state.MediaBatch = batch
		state.Approval = &cloudAgentApproval{ID: approvalID, Call: call, CallHash: cloudAgentApprovalCallHash(call), Preview: preview, ModelName: batch.ModelName}
		state.PiResumePrompt = ""
		current.Status = "waiting_approval"
		state.event(run.ID, "approval_requested", map[string]any{
			"approvalId": approvalID, "toolName": call.Function.Name, "modelName": batch.ModelName,
			"arguments": json.RawMessage(call.Function.Arguments), "preview": preview, "text": preview.Description,
			"batch": cloudAgentMediaBatchSummary(batch, false),
		})
		return cloudAgentSave(current, state)
	})
}

func cloudAgentMediaBatchApprovalPreview(batch *cloudAgentMediaBatch, prepared []cloudAgentMediaBatchPrepared) cloudAgentApprovalPreview {
	descriptor, _ := cloudAgentNodeCapabilityForGenerationMode(batch.Mode)
	var total int64
	items := make([]cloudAgentApprovalPreviewItem, 0, len(prepared))
	for index, entry := range prepared {
		total += entry.item.Amount
		args := entry.plan.Args
		details := []string{fmt.Sprintf("单价：%s", cloudAgentCreditsLabel(entry.item.Amount))}
		if label := args.dramaVideoApprovalLabel(); label != "" {
			details = append(details, label)
		}
		if entry.model != batch.ModelName {
			details = append(details, "模型："+truncateRunes(entry.model, 80))
		}
		if len(args.ReferenceNodeIDs) > 0 {
			details = append(details, fmt.Sprintf("参考 %d 个", len(args.ReferenceNodeIDs)))
		}
		if args.Duration > 0 {
			details = append(details, fmt.Sprintf("时长：%d 秒", args.Duration))
		}
		if index == 0 && batch.Canary {
			details = append(details, "先试跑这一条")
		}
		var promptHint struct {
			Prompt string `json:"prompt"`
		}
		_ = json.Unmarshal([]byte(entry.item.Arguments), &promptHint)
		items = append(items, cloudAgentApprovalPreviewItem{
			Operation: "generate_media_item", NodeID: args.NodeID, NodeTitle: truncateRunes(args.Title, 120),
			NodeType: descriptor.Type, NodeTypeLabel: descriptor.Label, Details: details,
			Summary: truncateRunes(strings.Join(strings.Fields(promptHint.Prompt), " "), 90),
		})
	}
	spec := []string{}
	first := prepared[0].plan.Args
	for _, value := range []string{first.Size, first.Quality, first.ImageResolution} {
		if strings.TrimSpace(value) != "" {
			spec = append(spec, value)
		}
	}
	description := fmt.Sprintf("一次批准 %d 个%s生成：模型 %s", len(items), descriptor.Label, truncateRunes(batch.ModelName, 60))
	if len(spec) > 0 {
		description += "，规格 " + strings.Join(spec, " · ")
	}
	description += fmt.Sprintf("；预计 %s，并发 %d", cloudAgentCreditsLabel(total), batch.Concurrency)
	if batch.Canary {
		description += "；先试跑第 1 条，成功后等待放行其余条目"
	}
	description += "。草稿节点已建好，批准后才提交收费任务，结果逐条回写画布。"
	return cloudAgentApprovalPreview{
		Kind: "media_batch", Title: fmt.Sprintf("确认批量生成 %d 个%s", len(items), descriptor.Label),
		Description: description, Items: items,
	}
}

// cloudAgentMediaBatchSummary 是事件与工具回执共用的批次摘要；条目只带状态，不带提示词。
func cloudAgentMediaBatchSummary(batch *cloudAgentMediaBatch, includeAll bool) map[string]any {
	counts := batch.counts()
	items := []map[string]any{}
	for index, item := range batch.Items {
		if !includeAll && item.Status == cloudAgentMediaBatchItemPending && len(batch.Items) > 12 {
			continue
		}
		entry := map[string]any{"index": index, "nodeId": item.NodeID, "title": truncateRunes(item.Title, 60), "status": item.Status}
		if taskID := item.taskID(); taskID != "" {
			entry["taskId"] = taskID
		}
		if item.Error != "" {
			entry["error"] = truncateRunes(item.Error, 90)
		}
		if item.FailureStage != "" {
			entry["failureStage"] = item.FailureStage
		}
		items = append(items, entry)
	}
	return map[string]any{
		"batchId": batch.ID, "mode": batch.Mode, "phase": batch.Phase, "concurrency": batch.Concurrency,
		"total": counts["total"], "pending": counts[cloudAgentMediaBatchItemPending], "submitted": counts[cloudAgentMediaBatchItemSubmitted],
		"succeeded": counts[cloudAgentMediaBatchItemSucceeded], "failed": counts[cloudAgentMediaBatchItemFailed], "cancelled": counts[cloudAgentMediaBatchItemCancelled],
		"items": items,
	}
}

func (s *Service) emitCloudAgentMediaBatchProgress(runID string, state *cloudAgentRuntime, changed ...int) {
	batch := state.MediaBatch
	if batch == nil {
		return
	}
	summary := cloudAgentMediaBatchSummary(batch, true)
	if len(changed) > 0 {
		items := []map[string]any{}
		all, _ := summary["items"].([]map[string]any)
		for _, index := range changed {
			if index >= 0 && index < len(all) {
				items = append(items, all[index])
			}
		}
		summary["items"] = items
		summary["delta"] = true
	}
	counts := batch.counts()
	summary["text"] = fmt.Sprintf("批量生成：完成 %d / %d，运行 %d，失败 %d", counts[cloudAgentMediaBatchItemSucceeded], counts["total"], counts[cloudAgentMediaBatchItemSubmitted], counts[cloudAgentMediaBatchItemFailed])
	summary["callId"] = batch.CallID
	state.event(runID, "media_batch_progress", summary)
}

// startCloudAgentMediaBatch 在用户批准后打开批次；真正的提交由后台执行器完成。
func (s *Service) startCloudAgentMediaBatch(run *model.CloudAgentExecution, state *cloudAgentRuntime, call cloudAgentCall) error {
	batch := state.MediaBatch
	if batch == nil || batch.ID != state.Approval.ID || batch.CallID != call.ID {
		return s.terminateCloudAgentContext(state.runnerCtx, run, "批量生成审批与待执行批次不一致，本轮已停止")
	}
	if batch.active() {
		return nil
	}
	return s.runnerRepo(state).MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		batch.Phase = cloudAgentMediaBatchPhaseRunning
		if batch.Canary {
			batch.Phase = cloudAgentMediaBatchPhaseCanary
		}
		s.emitCloudAgentMediaBatchProgress(run.ID, state)
		return cloudAgentSave(current, state)
	})
}

func (s *Service) startCloudAgentMediaBatchRunner(userID, runID string) {
	if s == nil || runID == "" {
		return
	}
	key := "batch:" + runID
	ctx, cancel := context.WithCancel(context.Background())
	s.approvedMediaMu.Lock()
	if s.approvedMediaClosed {
		s.approvedMediaMu.Unlock()
		cancel()
		return
	}
	if s.approvedMediaWaiters == nil {
		s.approvedMediaWaiters = make(map[string]context.CancelFunc)
	}
	if _, exists := s.approvedMediaWaiters[key]; exists {
		s.approvedMediaMu.Unlock()
		cancel()
		return
	}
	s.approvedMediaWaiters[key] = cancel
	s.approvedMediaWg.Add(1)
	s.approvedMediaMu.Unlock()
	go func() {
		defer func() {
			cancel()
			s.approvedMediaMu.Lock()
			delete(s.approvedMediaWaiters, key)
			s.approvedMediaMu.Unlock()
			s.approvedMediaWg.Done()
		}()
		_ = s.runCloudAgentHandoff(ctx, userID, runID, true, func(owner context.Context) error {
			return s.runCloudAgentMediaBatch(owner, userID, runID)
		})
	}()
}

func (s *Service) runCloudAgentMediaBatch(ctx context.Context, userID, runID string) error {
	conflicts := 0
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		done, err := s.stepCloudAgentMediaBatch(ctx, userID, runID)
		switch {
		case errors.Is(err, repository.ErrCreationConflict):
			conflicts++
			if conflicts > 50 {
				return err
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(min(conflicts, 10)) * 20 * time.Millisecond):
			}
			continue
		case err != nil:
			return err
		case done:
			return nil
		}
		conflicts = 0
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(cloudAgentMediaBatchPollInterval):
		}
	}
}

func cloudAgentBatchOwnsTask(run *model.CloudAgentExecution, batch *cloudAgentMediaBatch, id string, task *model.Task) bool {
	return task != nil && id != "" && task.ID == id && task.UserID == run.UserID &&
		task.AgentRunID == run.ID && task.ProjectID == run.CanvasID && batch.ID != "" && task.ApprovalID == batch.ID
}

// stepCloudAgentMediaBatch 推进一轮：先回写已结束的条目，再判断阶段，最后按空余并发提交。
// 返回 true 表示执行器可以退出（阶段已结束或批次已收尾）。
func (s *Service) stepCloudAgentMediaBatch(ctx context.Context, userID, runID string) (bool, error) {
	repo := s.repo.WithContext(ctx)
	run, err := repo.CloudAgent(userID, runID)
	if err != nil {
		return false, err
	}
	state, err := cloudAgentDecode(run)
	if err != nil {
		return false, err
	}
	state.runnerCtx = ctx
	batch := state.MediaBatch
	if batch == nil {
		return true, nil
	}
	var pendingIDs []string
	for _, item := range batch.Items {
		if item.Status == cloudAgentMediaBatchItemSubmitted {
			pendingIDs = append(pendingIDs, item.taskID())
		}
	}
	statuses, err := repo.CloudAgentBatchTaskStatuses(run, batch.ID, pendingIDs)
	if err != nil {
		return false, err
	}
	for index, item := range batch.Items {
		if item.Status != cloudAgentMediaBatchItemSubmitted {
			continue
		}
		var task *model.Task
		if status, ok := statuses[item.taskID()]; ok {
			if !cloudAgentTaskTerminal(status) {
				continue
			}
			// A retry can move a task out of its terminal state between reads.
			task, err = repo.TaskForUser(userID, item.taskID())
			if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
				return false, err
			}
			if !cloudAgentBatchOwnsTask(run, batch, item.taskID(), task) {
				task = nil
			} else if !cloudAgentTaskTerminal(task.Status) {
				continue
			}
		}
		err = s.settleCloudAgentMediaBatchItem(run, &state, index, task)
		if agentStorageCapacityError(err) && cloudAgentRunTerminal(run.Status) {
			return s.finishCloudAgentMediaBatchAtCapacity(ctx, run)
		}
		return false, err
	}
	if cloudAgentRunTerminal(run.Status) {
		done, err := s.closeCloudAgentMediaBatchAfterStop(ctx, run, &state)
		if agentStorageCapacityError(err) {
			return s.finishCloudAgentMediaBatchAtCapacity(ctx, run)
		}
		return done, err
	}
	if !batch.active() {
		return batch.inFlight() == 0, nil
	}
	if batch.Phase == cloudAgentMediaBatchPhaseCanary && batch.Items[0].Status != cloudAgentMediaBatchItemPending && batch.Items[0].Status != cloudAgentMediaBatchItemSubmitted {
		return s.finishCloudAgentMediaBatchPhase(run, &state, cloudAgentMediaBatchPhaseCanaryDone)
	}
	next := batch.nextPending()
	if next < 0 && batch.inFlight() == 0 {
		return s.finishCloudAgentMediaBatchPhase(run, &state, cloudAgentMediaBatchPhaseDone)
	}
	if next < 0 || batch.inFlight() >= batch.Concurrency {
		return false, nil
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return false, err
	}
	if active, err := repo.ActiveTaskCountForUser(userID); err != nil {
		return false, err
	} else if active >= int64(policy.Task.ActiveTaskLimit) {
		return false, nil
	}
	err = s.submitCloudAgentMediaBatchItem(run, &state, next, policy)
	if errors.Is(err, errCloudAgentMediaBatchWait) {
		return false, nil
	}
	return false, err
}

func (s *Service) markCloudAgentMediaBatchItemFailed(run *model.CloudAgentExecution, state *cloudAgentRuntime, index int, message string) error {
	return s.runnerRepo(state).MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		item := &state.MediaBatch.Items[index]
		item.FailureStage = "admission"
		item.Status, item.Error = cloudAgentMediaBatchItemFailed, truncateRunes(message, 200)
		s.emitCloudAgentMediaBatchProgress(run.ID, state, index)
		return cloudAgentSave(current, state)
	})
}

func lockedCloudAgentBatchDocument(repo *repository.Repository, userID string, state *cloudAgentRuntime) (map[string]any, error) {
	if err := repo.LockCanvasMutation(userID, state.Request.CanvasID); err != nil {
		return nil, err
	}
	canvas, err := repo.CanvasProjectForUser(userID, state.Request.CanvasID)
	if err != nil {
		return nil, err
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		return nil, err
	}
	if err := checkAgentTarget(state.Request.TargetScope, canvas, doc); err != nil {
		return nil, err
	}
	return doc, nil
}

func (p *cloudAgentMediaPlan) batchDependenciesMatch(doc map[string]any) bool {
	digest, err := cloudAgentMediaDependencyHash(doc, p.Args)
	return err == nil && digest != "" && digest == p.batchDependencyHash
}

func (s *Service) submitCloudAgentMediaBatchItem(run *model.CloudAgentExecution, state *cloudAgentRuntime, index int, policy RuntimePolicySetting) error {
	// An old batch may still settle existing orders. A new submission needs
	// both the current execution contract and the original durable approval.
	if err := cloudAgentPiCheckPolicy(state); err != nil {
		return err
	}
	batch := state.MediaBatch
	if !batch.active() || state.Decisions[batch.ID] != "approve" || index < 0 || index >= len(batch.Items) || batch.Items[index].Status != cloudAgentMediaBatchItemPending {
		return BadAuthRequest("未找到有效的原批次审批或待提交条目，未提交生成任务")
	}
	if err := s.RequireSkillAccess(run.UserID); err != nil {
		return err
	}
	item := batch.Items[index]
	budget := state.Request.Budget
	if budget.MaxGenerationTasks > 0 && state.Generations >= budget.MaxGenerationTasks {
		return s.markCloudAgentMediaBatchItemFailed(run, state, index, "已达到本轮媒体生成次数上限，未提交")
	}
	if batch.Mode == "video" && budget.MaxVideoSeconds > 0 && state.VideoSeconds+item.Duration > budget.MaxVideoSeconds {
		return s.markCloudAgentMediaBatchItemFailed(run, state, index, "已超过本轮视频时长预算，未提交")
	}
	rows, err := cloudAgentBudgetRows(s.repo, run.UserID, run.ID, state, false)
	if err != nil {
		return err
	}
	used, err := cloudAgentBudgetExposure(rows, "")
	if err != nil {
		return err
	}
	remaining := cloudAgentBudgetLimit(state) - used
	batchTasks := map[string]model.Task{}
	for _, entry := range batch.Items {
		for _, id := range entry.TaskIDs {
			batchTasks[id] = model.Task{}
		}
	}
	for _, task := range rows.Tasks {
		if _, inBatch := batchTasks[task.ID]; inBatch {
			batchTasks[task.ID] = task
		}
	}
	var batchSpent int64
	for _, order := range rows.Orders {
		if task, inBatch := batchTasks[order.TaskID]; inBatch {
			batchSpent += cloudAgentTaskAuthorizedAmount(task, order)
		}
	}
	maxCharge := item.Amount
	if remaining < maxCharge || batch.CapMicrocredits-batchSpent < maxCharge {
		return s.markCloudAgentMediaBatchItemFailed(run, state, index, "本轮积分预算或批次总额上限不足，未提交")
	}
	var a cloudAgentMediaArgs
	if err := json.Unmarshal([]byte(item.Arguments), &a); err != nil {
		return s.markCloudAgentMediaBatchItemFailed(run, state, index, "批次条目参数无效，未提交")
	}
	call, err := cloudAgentMediaBatchItemCall(batch.CallID, index, a)
	if err != nil {
		return err
	}
	probe := cloudAgentMediaBatchProbeState(state)
	// Stored item arguments already contain the user-approved model and specs.
	// Do not inherit the pre-approval draft configuration again at submission.
	// The empty approval disables inheritance without reusing a single-item quote.
	probe.Approval = &cloudAgentApproval{}
	req, plan, err := s.prepareCloudAgentMedia(run, probe, call)
	if err != nil {
		return s.markCloudAgentMediaBatchItemFailed(run, state, index, "提交前校验未通过："+cloudAgentSafeToolError(err))
	}
	preparation := &creationTaskPreparation{}
	req.creationPrepare = preparation
	req.admission = &taskAdmission{
		ID:        cloudAgentID(run.UserID, fmt.Sprintf("%s:batch:%s:%d:0", run.ID, batch.ID, index)),
		MaxCharge: maxCharge, AgentRunID: run.ID, GenerationID: newID(), ApprovalID: batch.ID,
	}
	task, err := s.CreateTask(run.UserID, req)
	if err != nil {
		if strings.Contains(err.Error(), "同时排队或运行的任务") {
			return errCloudAgentMediaBatchWait
		}
		return s.markCloudAgentMediaBatchItemFailed(run, state, index, "提交前校验未通过："+cloudAgentSafeToolError(err))
	}
	if hash, hashErr := cloudAgentResolvedMediaHash(task); hashErr != nil || hash != item.ResolvedHash {
		return s.markCloudAgentMediaBatchItemFailed(run, state, index, "节点内容、参考或规格与批准时不同，未提交；需要重新申请批次")
	}
	var input map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return err
	}
	if err := s.protectTaskSecrets(input); err != nil {
		return err
	}
	raw, err := json.Marshal(input)
	if err != nil {
		return err
	}
	task.InputJSON = string(raw)
	if preparation.Order != nil {
		task.BillingOrderID = preparation.Order.ID
	}
	return s.mutateCloudAgentWithStorageLock(s.runnerRepo(state), run, func(current *model.CloudAgentExecution, repo *repository.Repository) error {
		doc, err := lockedCloudAgentBatchDocument(repo, run.UserID, state)
		if err != nil {
			return err
		}
		if !plan.batchDependenciesMatch(doc) {
			entry := &state.MediaBatch.Items[index]
			entry.FailureStage = "admission"
			entry.Status, entry.Error = cloudAgentMediaBatchItemFailed, "画布生成依赖已变化，未提交；请重新申请批次"
			s.emitCloudAgentMediaBatchProgress(run.ID, state, index)
			return cloudAgentSave(current, state)
		}
		plan.Args.SnapshotHash = cloudAgentMediaContentHash(doc)
		if err := cloudAgentCheckBudgetAdmission(repo, current, state, preparation.Order); err != nil {
			return err
		}
		if err := createCloudAgentMediaNode(repoForAgentTarget(repo, state), run.UserID, state.Request.CanvasID, plan, task, policy, cloudAgentCanvasEventRecorder(run.ID, state)); err != nil {
			return err
		}
		if err := createTaskWithStorageQuotaRepository(repo, task, preparation.Order, policy); err != nil {
			return err
		}
		if len(item.ResourceIDs) > 0 {
			if err := repo.UpsertCloudAgentResourceLeases(run.UserID, run.ID, "task:"+task.ID, item.ResourceIDs, time.Now().UTC().Add(cloudAgentMediaBatchTaskLease)); err != nil {
				return err
			}
		}
		state.TaskIDs = append(state.TaskIDs, task.ID)
		state.Generations++
		state.VideoSeconds += plan.Args.Duration
		entry := &state.MediaBatch.Items[index]
		entry.Status, entry.Error = cloudAgentMediaBatchItemSubmitted, ""
		entry.TaskIDs = append(entry.TaskIDs, task.ID)
		s.emitCloudAgentMediaBatchProgress(run.ID, state, index)
		return cloudAgentSave(current, state)
	})
}

func (s *Service) settleCloudAgentMediaBatchItem(run *model.CloudAgentExecution, state *cloudAgentRuntime, index int, task *model.Task) error {
	item := state.MediaBatch.Items[index]
	probe := s.probeAgentDelivery(task)
	policy, err := s.RuntimePolicy()
	if err != nil {
		return err
	}
	return s.mutateCloudAgentWithStorageLock(s.runnerRepo(state), run, func(current *model.CloudAgentExecution, repo *repository.Repository) error {
		entry := &state.MediaBatch.Items[index]
		if task == nil {
			entry.FailureStage = "unknown"
			entry.Status, entry.Error = cloudAgentMediaBatchItemFailed, "任务记录不存在或已失去归属，结果未回写画布"
			s.emitCloudAgentMediaBatchProgress(run.ID, state, index)
			return cloudAgentSave(current, state)
		}
		before, readErr := repo.CanvasProjectForUser(run.UserID, state.Request.CanvasID)
		nodeID, writeErr := completeCloudAgentMediaNode(repoForAgentTarget(repo, state), run.UserID, state.Request.CanvasID, item.NodeID, task, policy)
		if writeErr != nil {
			var appErr *AppError
			if !errors.Is(writeErr, gorm.ErrRecordNotFound) && !(errors.As(writeErr, &appErr) && (appErr.Status == 400 || appErr.Status == 409 || appErr.Status == 403)) {
				return writeErr
			}
		}
		if nodeID != "" {
			if readErr != nil {
				return readErr
			}
			if err := emitCloudAgentCanvasChange(repo, run.ID, state, cloudAgentMutationInput{UserID: run.UserID, CanvasID: state.Request.CanvasID, BeforeJSON: before.PayloadJSON, Operation: "generate_media_complete"}); err != nil {
				return err
			}
		}
		entry.setOutcome(task, writeErr)
		s.recordAgentBatchDelivery(repo, run, state, task, item.NodeID, probe, writeErr)
		if writeErr != nil {
			recordTaskWritebackDiagnostic(task, item.NodeID, "failed", "canvas_writeback_failed", writeErr)
		} else {
			if entry.Status == cloudAgentMediaBatchItemSucceeded {
				cloudAgentInvalidateReadCache(state)
			}
			recordTaskWritebackDiagnostic(task, item.NodeID, "succeeded", "", nil)
		}
		if err := repo.UpdateTaskExecutionDiagnostic(run.UserID, task.ID, task.ExecutionDiagnosticJSON); err != nil {
			return err
		}
		s.emitCloudAgentMediaBatchProgress(run.ID, state, index)
		return cloudAgentSave(current, state)
	})
}

// 只有上游成功后才把失败归为画布回写；保存失败必须走原任务恢复。
func (item *cloudAgentMediaBatchItem) setOutcome(task *model.Task, writeErr error) {
	item.Status = cloudAgentMediaBatchItemFailed
	switch {
	case task.Status == model.TaskStatusCancelled:
		item.Status, item.FailureStage, item.Error = cloudAgentMediaBatchItemCancelled, "", "任务已取消"
	case task.Status == model.TaskStatusFailed && task.MediaRecoveryJSON != "":
		item.FailureStage, item.Error = "persistence", "作品已生成，资源保存未完成"
	case task.Status != model.TaskStatusSucceeded:
		item.FailureStage = "generation"
		item.Error = truncateRunes(cloudAgentSafeMediaTaskError(task), 90)
		if !cloudAgentSafeUserMessage(item.Error) {
			item.Error = "媒体任务未成功"
		}
	case writeErr != nil:
		item.FailureStage = "writeback"
		item.Error = "生成成功，画布回写未完成：" + truncateRunes(cloudAgentSafeToolError(writeErr), 80)
	default:
		item.Status, item.FailureStage, item.Error = cloudAgentMediaBatchItemSucceeded, "", ""
	}
}

func cloudAgentMediaBatchResult(batch *cloudAgentMediaBatch) map[string]any {
	result := cloudAgentMediaBatchSummary(batch, false)
	failed := []string{}
	for index, item := range batch.Items {
		if item.Status == cloudAgentMediaBatchItemFailed {
			label := fmt.Sprintf("#%d《%s》", index+1, truncateRunes(item.Title, 30))
			if item.Error != "" {
				label += "：" + truncateRunes(item.Error, 40)
			}
			failed = append(failed, label)
		}
	}
	counts := batch.counts()
	next := "请按条目回执核对结果，未实际审看的内容交给用户验收。"
	if batch.Mode == "image" {
		next = "有看图能力时可用 canvas_inspect_image 核验已就绪图片。"
	}
	switch batch.Phase {
	case cloudAgentMediaBatchPhaseCanaryDone:
		canary := batch.Items[0]
		status := map[string]string{cloudAgentMediaBatchItemSucceeded: "成功", cloudAgentMediaBatchItemFailed: "失败", cloudAgentMediaBatchItemCancelled: "取消"}[canary.Status]
		result["summary"] = fmt.Sprintf("试跑结束：第 1 条%s，其余 %d 条等待放行", status, counts[cloudAgentMediaBatchItemPending])
		if canary.Status == cloudAgentMediaBatchItemSucceeded {
			next += "确认符合要求后才可 continue；用户要求亲自验收时先等用户决定。"
		} else {
			next = "首条未成功，不得放行。" + canary.Error
		}
	default:
		summary := fmt.Sprintf("批次完成：成功 %d / %d", counts[cloudAgentMediaBatchItemSucceeded], counts["total"])
		if len(failed) > 0 {
			summary += "，失败 " + strings.Join(failed, "；")
		}
		if counts[cloudAgentMediaBatchItemCancelled] > 0 {
			summary += fmt.Sprintf("，取消 %d", counts[cloudAgentMediaBatchItemCancelled])
		}
		result["summary"] = truncateRunes(summary, 600)
	}
	result["next"] = next + "retry 仅恢复原任务的保存或回写，不生成新内容。重新生成需用户要求并重新审批。"
	return result
}

// finishCloudAgentMediaBatchPhase 记录当前调用的工具结果并把运行交回 Agent。
func (s *Service) finishCloudAgentMediaBatchPhase(run *model.CloudAgentExecution, state *cloudAgentRuntime, phase string) (bool, error) {
	// 发起本阶段的 Pi 会话还没退出时先等：否则恢复提示词和旧会话会同时继续本轮。
	if s.cloudAgentPiSessionLive(run.ID) {
		return false, nil
	}
	batch := state.MediaBatch
	if state.CallIndex < 0 || state.CallIndex >= len(state.Calls) || state.Calls[state.CallIndex].ID != batch.CallID {
		return true, s.runnerRepo(state).MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
			batch.Phase = phase
			return cloudAgentSave(current, state)
		})
	}
	call := state.Calls[state.CallIndex]
	err := s.runnerRepo(state).MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, repo *repository.Repository) error {
		batch.Phase = phase
		if phase == cloudAgentMediaBatchPhaseDone {
			if err := repo.ReleaseCloudAgentResourceLeases(run.UserID, batch.ID); err != nil {
				return err
			}
		}
		result := cloudAgentMediaBatchResult(batch)
		s.emitCloudAgentMediaBatchProgress(run.ID, state)
		cloudAgentToolResult(run.ID, state, call, result, nil)
		prompt := "批量生成" + map[string]string{cloudAgentMediaBatchPhaseCanaryDone: "试跑", cloudAgentMediaBatchPhaseDone: "批次"}[phase] + "已结束，回执如下：\n" +
			truncateRunes(stringValue(result["summary"]), 600) + "\n" + stringValue(result["next"]) + "\n不要重复调用 generate_media_batch 提交同一批节点。"
		if state.CallIndex < len(state.Calls) {
			prompt += " 你上一步同批发出的其余调用未被执行，仍需要请重发。"
		}
		state.PiResumePrompt = prompt
		return cloudAgentSave(current, state)
	})
	if err != nil {
		return false, err
	}
	latest, err := s.repo.CloudAgent(run.UserID, run.ID)
	if err != nil {
		return false, err
	}
	fresh, err := cloudAgentDecode(latest)
	if err != nil {
		return false, err
	}
	fresh.runnerCtx = state.runnerCtx
	return true, s.resumeCloudAgentAfterApproval(run.UserID, run.ID, &fresh)
}

// closeCloudAgentMediaBatchAfterStop 处理已停止或失败的运行：未提交的条目取消，
// 在途任务由收尾流程决定继续或取消，全部落定后释放批次租约并完成收尾。
func (s *Service) closeCloudAgentMediaBatchAfterStop(ctx context.Context, run *model.CloudAgentExecution, state *cloudAgentRuntime) (bool, error) {
	batch := state.MediaBatch
	changed := []int{}
	for index, item := range batch.Items {
		if item.Status == cloudAgentMediaBatchItemPending {
			changed = append(changed, index)
		}
	}
	if len(changed) > 0 || batch.active() {
		err := s.runnerRepo(state).MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
			for _, index := range changed {
				state.MediaBatch.Items[index].Status = cloudAgentMediaBatchItemCancelled
			}
			if batch.inFlight() == 0 {
				batch.Phase = cloudAgentMediaBatchPhaseDone
			}
			s.emitCloudAgentMediaBatchProgress(run.ID, state, changed...)
			return cloudAgentSave(current, state)
		})
		if err != nil {
			return false, err
		}
		return false, nil
	}
	if batch.inFlight() > 0 {
		return false, nil
	}
	if err := s.runnerRepo(state).Transaction(func(tx *repository.Repository) error {
		if err := tx.CheckCloudAgentRunner(run.UserID, run.ID); err != nil {
			return err
		}
		return tx.ReleaseCloudAgentResourceLeases(run.UserID, batch.ID)
	}); err != nil {
		return false, err
	}
	latest, err := s.repo.CloudAgent(run.UserID, run.ID)
	if err != nil {
		return false, err
	}
	return true, s.finishCloudAgentCleanup(ctx, latest)
}

func (s *Service) cloudAgentPiSessionLive(runID string) bool {
	if s == nil {
		return false
	}
	s.piRunnerMu.Lock()
	defer s.piRunnerMu.Unlock()
	_, live := s.piRunners[runID]
	return live
}

// retry 仅恢复既有成果，不允许覆盖提示词。
type cloudAgentMediaBatchControlArgs struct {
	Action string `json:"action"`
	Items  []struct {
		Index  *int   `json:"index"`
		NodeID string `json:"nodeId"`
	} `json:"items"`
}

func (s *Service) advanceCloudAgentMediaBatchControl(run *model.CloudAgentExecution, state *cloudAgentRuntime, call cloudAgentCall) error {
	var args cloudAgentMediaBatchControlArgs
	record := func(result any, toolErr error) error {
		return s.mutateCloudAgentWithStorageLock(s.runnerRepo(state), run, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
			cloudAgentRecordToolResult(current, state, call, result, toolErr)
			return cloudAgentSave(current, state)
		})
	}
	if err := decodeCloudAgentJSONObject(call.Function.Arguments, &args); err != nil {
		return record(nil, cloudAgentJSONArgumentError(err))
	}
	batch := state.MediaBatch
	if batch == nil || batch.Phase == cloudAgentMediaBatchPhaseApproval {
		return record(nil, cloudAgentFieldError("action", "invalid_value", "本轮没有已批准的批次；请先调用 generate_media_batch 申请批准"))
	}
	if batch.active() {
		return record(nil, cloudAgentFieldError("action", "invalid_value", "批次仍在执行，等它结束后再操作"))
	}
	var trialTask *model.Task
	var trialProbe agentMediaDeliveryProbe
	switch args.Action {
	case "status":
		return record(cloudAgentMediaBatchResult(batch), nil)
	case "cancel":
		return s.runnerRepo(state).MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, repo *repository.Repository) error {
			changed := []int{}
			for index := range batch.Items {
				if batch.Items[index].Status == cloudAgentMediaBatchItemPending {
					batch.Items[index].Status = cloudAgentMediaBatchItemCancelled
					changed = append(changed, index)
				}
			}
			batch.Phase = cloudAgentMediaBatchPhaseDone
			if err := repo.ReleaseCloudAgentResourceLeases(run.UserID, batch.ID); err != nil {
				return err
			}
			s.emitCloudAgentMediaBatchProgress(run.ID, state, changed...)
			cloudAgentRecordToolResult(current, state, call, cloudAgentMediaBatchResult(batch), nil)
			return cloudAgentSave(current, state)
		})
	case "continue":
		if batch.Phase != cloudAgentMediaBatchPhaseCanaryDone {
			return record(nil, cloudAgentFieldError("action", "invalid_value", "只有试跑结束后才需要放行；批次已全部执行"))
		}
		if !state.agentBatchCanaryVerified(batch) {
			return record(nil, BadAuthRequest("试跑结果尚未完成文件与画布核验，不能放行后续条目"))
		}
		// Review can last much longer than the initial check. Probe the same
		// artifact again outside the transaction, then re-read its binding inside.
		first := batch.Items[0]
		var err error
		trialTask, err = s.repo.TaskForUser(run.UserID, first.taskID())
		if err != nil || trialTask.AgentRunID != run.ID || trialTask.ApprovalID != batch.ID || trialTask.ProjectID != run.CanvasID {
			return record(nil, BadAuthRequest("原试跑任务不可用，不能放行后续条目"))
		}
		trialProbe = s.probeAgentDelivery(trialTask)
	case "retry":
		if len(args.Items) == 0 || len(args.Items) > len(batch.Items) {
			return record(nil, cloudAgentFieldError("items", "required", "retry 需要列出要恢复的条目（index 或 nodeId）"))
		}
	default:
		return record(nil, cloudAgentFieldError("action", "invalid_value", "action 只能是 continue、retry、cancel 或 status"))
	}
	err := s.mutateCloudAgentWithStorageLock(s.runnerRepo(state), run, func(current *model.CloudAgentExecution, repo *repository.Repository) error {
		var changed []int
		nextPhase := cloudAgentMediaBatchPhaseRunning
		if trialTask != nil {
			first := batch.Items[0]
			checked := verifyAgentMediaDelivery(repo, run, trialTask, first.NodeID, trialProbe)
			if !state.canReleaseAgentTrial(batch, checked) {
				state.recordStaleAgentTrial(run.ID, batch, checked)
				cloudAgentRecordToolResult(current, state, call, nil, BadAuthRequest("首个作品已变化或无法核实，不能放行后续条目"))
				return cloudAgentSave(current, state)
			}
		}
		if args.Action == "retry" {
			if batch.Phase == cloudAgentMediaBatchPhaseCanaryDone {
				nextPhase = cloudAgentMediaBatchPhaseCanary
			}
			for position, request := range args.Items {
				index := -1
				if request.Index != nil && request.NodeID == "" {
					index = *request.Index
				} else if request.Index == nil && request.NodeID != "" {
					for candidate, item := range batch.Items {
						if item.NodeID == request.NodeID {
							index = candidate
							break
						}
					}
				}
				field := fmt.Sprintf("items[%d]", position)
				if index < 0 || index >= len(batch.Items) || (nextPhase == cloudAgentMediaBatchPhaseCanary && index != 0) {
					return cloudAgentFieldError(field, "invalid_value", "只可选择当前阶段的条目，index 与 nodeId 二选一")
				}
				if err := s.restoreCloudAgentBatchItem(repo, run, state, &batch.Items[index]); err != nil {
					return &cloudAgentMediaAdmissionError{error: err, Reason: "batch_recovery_blocked", NodeID: batch.Items[index].NodeID}
				}
				changed = append(changed, index)
			}
		}
		batch.CallID, batch.Phase = call.ID, nextPhase
		s.emitCloudAgentMediaBatchProgress(run.ID, state, changed...)
		return cloudAgentSave(current, state)
	})
	if err != nil {
		var argumentErr *cloudAgentArgumentError
		var recoveryErr *cloudAgentMediaAdmissionError
		if errors.As(err, &argumentErr) || errors.As(err, &recoveryErr) {
			latest, readErr := s.repo.CloudAgent(run.UserID, run.ID)
			if readErr != nil {
				return err
			}
			fresh, decodeErr := cloudAgentDecode(latest)
			if decodeErr != nil {
				return err
			}
			if latest.Revision != run.Revision {
				return repository.ErrCreationConflict
			}
			fresh.runnerCtx = state.runnerCtx
			run, *state = latest, fresh
			return record(nil, err)
		}
		return err
	}
	if batch.active() {
		afterCloudAgentHandoff(state.runnerCtx, func() { s.startCloudAgentMediaBatchRunner(run.UserID, run.ID) })
	}
	return nil
}

// 恢复只重新排队或观察原任务，决不重置为 pending（pending 会创建新任务）。
// 原任务入队和批次检查点使用同一事务；执行器在回写时再次校验锁和绑定。
func (s *Service) restoreCloudAgentBatchItem(repo *repository.Repository, run *model.CloudAgentExecution, state *cloudAgentRuntime, item *cloudAgentMediaBatchItem) error {
	if item.Status != cloudAgentMediaBatchItemFailed || item.taskID() == "" ||
		(item.FailureStage != "persistence" && item.FailureStage != "writeback") {
		return BadAuthRequest("只能恢复保存或回写失败的原任务；重新生成请重新申请审批")
	}
	task, err := repo.TaskForUser(run.UserID, item.taskID())
	if err != nil || task.ProjectID != state.Request.CanvasID || task.AgentRunID != run.ID || task.ApprovalID != state.MediaBatch.ID {
		return BadAuthRequest("无法核实原任务与本批次的归属，不会重新生成")
	}
	canvas, err := repo.CanvasProjectForUser(run.UserID, state.Request.CanvasID)
	if err != nil {
		return err
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		return err
	}
	node := cloudAgentNodeByID(creationMaps(doc["nodes"]), item.NodeID)
	meta, _ := node["metadata"].(map[string]any)
	if node == nil || meta["locked"] == true || stringValue(meta["taskId"]) != task.ID || stringValue(node["type"]) != state.MediaBatch.Mode {
		return BadAuthRequest("原节点已删除、锁定或改绑；未改动画布，请在任务中心核对已有成果")
	}
	switch task.Status {
	case model.TaskStatusSucceeded:
		// completeCloudAgentMediaNode 核验资源就绪与归属，仅凭任务状态不能报告完成。
	case model.TaskStatusFailed:
		if item.FailureStage != "persistence" || task.MediaRecoveryJSON == "" {
			return BadAuthRequest("没有可恢复的已生成资源，重新生成需要审批")
		}
		if _, err := s.recoverTaskMedia(repo, run.UserID, task.ID); err != nil {
			return err
		}
	case model.TaskStatusRunning, model.TaskStatusQueued:
		return BadAuthRequest("原任务正在处理，请等待完成")
	default:
		return BadAuthRequest("原任务已取消或无法确认状态，不会重提")
	}
	item.Status, item.Error, item.FailureStage = cloudAgentMediaBatchItemSubmitted, "", ""
	return nil
}

// validateCloudAgentMediaBatch 是检查点不变量：激活的批次必须挂在当前调用上，且与单媒体任务互斥。
func validateCloudAgentMediaBatch(state *cloudAgentRuntime) error {
	batch := state.MediaBatch
	if batch == nil {
		return nil
	}
	if validateCloudAgentID(batch.ID, "批次 ID", 200) != nil || len(batch.Items) == 0 || len(batch.Items) > cloudAgentMediaBatchMaxItems || batch.Concurrency < 1 {
		return errors.New("Agent runtime media batch is invalid")
	}
	switch batch.Phase {
	case cloudAgentMediaBatchPhaseApproval, cloudAgentMediaBatchPhaseCanary, cloudAgentMediaBatchPhaseCanaryDone, cloudAgentMediaBatchPhaseRunning, cloudAgentMediaBatchPhaseDone:
	default:
		return errors.New("Agent runtime media batch phase is invalid")
	}
	for _, item := range batch.Items {
		switch item.Status {
		case cloudAgentMediaBatchItemPending, cloudAgentMediaBatchItemSubmitted, cloudAgentMediaBatchItemSucceeded, cloudAgentMediaBatchItemFailed, cloudAgentMediaBatchItemCancelled:
		default:
			return errors.New("Agent runtime media batch item is invalid")
		}
		if item.Status == cloudAgentMediaBatchItemSubmitted && (item.taskID() == "" || !cloudAgentContainsString(state.TaskIDs, item.taskID())) {
			return errors.New("Agent runtime media batch task is not in task history")
		}
	}
	if batch.active() {
		if state.MediaTaskID != "" || state.ActiveTaskID != "" {
			return errors.New("Agent runtime has multiple active tasks")
		}
		if state.CallIndex < 0 || state.CallIndex >= len(state.Calls) || state.Calls[state.CallIndex].ID != batch.CallID {
			return errors.New("Agent runtime media batch is not attached to current call")
		}
	}
	return nil
}
