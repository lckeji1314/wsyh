package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"yingce/backend/internal/imagebilling"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const mcpCreativeMaxAmount int64 = 1<<53 - 1 // 网站须能精确核对微积分整数。

// 只在内存中保留本轮核价生成的任务与订单，网站审批记录仅保存展示明细和指纹。
type mcpCreativeBatch struct {
	spec        mcpWorkSpec
	tasks       []*model.Task
	admissions  []mcpCreativeAdmission
	items       []map[string]any
	resourceIDs []string
	resources   string
}

type mcpCreativeAdmission struct {
	input     map[string]any
	order     *model.BillingOrder
	signature string
}

func (s *Service) describeCreativeJobs(ctx context.Context, userID, tool, recordID string, version int64, args map[string]any, jobs []mcpCreativeJob) (mcpWorkSpec, error) {
	preview := &model.MCPWorkAction{UserID: userID, ToolName: tool, TargetID: recordID}
	batch, err := s.prepareMCPCreativeBatch(ctx, preview, version, args, jobs)
	if err != nil {
		return mcpWorkSpec{}, err
	}
	return batch.spec, nil
}

func checkMCPCreativeRecord(repo *repository.Repository, work *model.MCPWorkAction, version int64) error {
	if work.UserID == "" || work.TargetID == "" || version < 1 {
		return BadAuthRequest("请先选择创作记录和当前版本")
	}
	kind := "remake"
	switch work.ToolName {
	case "persona_generate":
		kind = "persona"
	case "remake_analyze", "remake_produce":
	default:
		return BadAuthRequest("不支持此创作任务")
	}
	current, err := repo.CreativeRecordForUpdate(work.UserID, work.TargetID)
	if err != nil {
		return creationError(err)
	}
	if current.Kind != kind || current.Version != version {
		return creationConflict("创作记录或版本已变化，请重新读取并核价")
	}
	return nil
}

// 同一素材 ID 对应的文件、时长或归属变化时，旧报价不能继续使用。
func mcpCreativeResourceSnapshot(repo *repository.Repository, userID string, ids []string) (string, error) {
	signatures := make(map[string]string, len(ids))
	for len(ids) > 0 {
		n := min(len(ids), 400)
		rows, err := repo.ResourcesForUserIDs(userID, ids[:n])
		if err != nil {
			return "", err
		}
		if len(rows) != n {
			return "", creationConflict("部分参考素材已删除或无权使用，请重新选择")
		}
		for i := range rows {
			if rows[i].Status != model.ResourceStatusReady {
				return "", creationConflict("参考素材尚未就绪，请重新选择")
			}
			signatures[rows[i].ID] = cloudAgentResourceSignature(&rows[i])
		}
		ids = ids[n:]
	}
	return mcpWorkFingerprint(signatures), nil
}

func (s *Service) prepareMCPCreativeBatch(ctx context.Context, work *model.MCPWorkAction, version int64, args map[string]any, jobs []mcpCreativeJob) (*mcpCreativeBatch, error) {
	if len(jobs) == 0 || len(jobs) > mcpBatchLimit {
		return nil, BadAuthRequest(fmt.Sprintf("每批可提交 1 到 %d 项创作任务", mcpBatchLimit))
	}
	repo := s.repo.WithContext(ctx)
	if err := checkMCPCreativeRecord(repo, work, version); err != nil {
		return nil, err
	}
	quoteOnly := args["quoteOnly"] == true
	if quoteOnly && work.ID != "" {
		return nil, Forbidden("试算不能提交生成任务")
	}
	limit := mcpCreativeMaxAmount
	if _, supplied := args["maxCredits"]; !quoteOnly || supplied {
		cap, err := mcpWorkCap(args)
		if err != nil {
			return nil, err
		}
		limit = cap
	}
	// CreateTask 每次只检查一个名额，试算不会占用名额。正式申请前先核对整批，
	// 入单时仍由仓储在账户锁下逐项检查，剩余名额发生变化则整批回滚。
	if !quoteOnly && len(jobs) > 1 {
		policy, err := s.RuntimePolicy()
		if err != nil {
			return nil, err
		}
		active, err := repo.ActiveTaskCountForUser(work.UserID)
		if err != nil {
			return nil, err
		}
		available := max(0, int64(policy.Task.ActiveTaskLimit)-active)
		if int64(len(jobs)) > available {
			return nil, BadAuthRequest(fmt.Sprintf("本批共 %d 项，当前还可排队 %d 项，请分批提交或等待已有任务结束", len(jobs), available))
		}
	}
	batch := &mcpCreativeBatch{}
	indices := make(map[int]bool, len(jobs))
	refs := make(map[string]bool)
	var fingerprints []string
	for i, job := range jobs {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if job.Index < 0 || indices[job.Index] {
			return nil, BadAuthRequest("创作任务的分项编号无效或重复")
		}
		indices[job.Index] = true
		fingerprint, err := s.prepareMCPCreativeJob(batch, work, version, job, refs)
		if err != nil {
			return nil, mcpBatchItemError(i, err)
		}
		fingerprints = append(fingerprints, fingerprint)
		amount := batch.tasks[i].AuthorizedChargeMicrocredits
		if amount < 0 || amount > limit-batch.spec.AmountMicrocredits {
			return nil, cloudAgentFieldError("maxCredits", "budget_exceeded", "本批报价超过积分上限，未提交任务或扣费")
		}
		batch.spec.AmountMicrocredits += amount
	}
	batch.resourceIDs = slices.Sorted(maps.Keys(refs))
	resources, err := mcpCreativeResourceSnapshot(repo, work.UserID, batch.resourceIDs)
	if err != nil {
		return nil, err
	}
	batch.resources = resources
	spec := &batch.spec
	spec.TargetID = work.TargetID
	spec.CapMicrocredits = limit
	if quoteOnly && args["maxCredits"] == nil {
		spec.CapMicrocredits = 0
	}
	spec.Title = map[string]string{"persona_generate": "数字人生成", "remake_analyze": "复刻分析", "remake_produce": "复刻制作"}[work.ToolName]
	spec.Summary = fmt.Sprintf("%s，共 %d 项，合计 %s", spec.Title, len(jobs), cloudAgentCreditsLabel(spec.AmountMicrocredits))
	spec.Details = map[string]any{"recordId": work.TargetID, "version": version, "taskCount": len(jobs), "items": batch.items}
	spec.Fingerprint = mcpWorkFingerprint([]any{work.UserID, work.ToolName, work.TargetID, version, jobs, fingerprints, resources})
	return batch, nil
}

func (s *Service) prepareMCPCreativeJob(batch *mcpCreativeBatch, work *model.MCPWorkAction, version int64, job mcpCreativeJob, refs map[string]bool) (string, error) {
	req := job.Request
	mode := stringValue(req.Input["mode"])
	// 回放在 CreateTask 内有独立写路径，必须在调用试算之前排除。
	if req.ProjectID != "" || req.Type != "canvas_"+mode || (mode != "text" && mode != "image" && mode != "video" && mode != "audio") ||
		req.Input["cloudAgent"] != nil || strings.HasPrefix(req.Operation, "cloud_agent") ||
		req.Input["replay"] != nil || req.Input["agentRequests"] != nil || taskInputUsesWorkflowProvider(req.Input) || taskInputUsesCustomChannel(req.Input) ||
		(req.LogicalModelID != "") == taskInputUsesSystemChannel(req.Input) {
		return "", BadAuthRequest("请使用个人工作区的系统模型创建创作任务")
	}
	id := cloudAgentID(work.UserID, fmt.Sprintf("mcp-work:%s:%d", work.ID, job.Index))
	req.creationPrepare = &creationTaskPreparation{}
	req.admission = &taskAdmission{ID: id, ApprovalID: work.ID, MaxCharge: mcpCreativeMaxAmount}
	if work.ID != "" {
		req.admission.MaxCharge = work.AmountMicrocredits
	}
	task, err := s.CreateTask(work.UserID, req)
	if err != nil {
		return "", err
	}
	order := req.creationPrepare.Order
	var input map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return "", err
	}
	config, _ := input["config"].(map[string]any)
	if mode == "image" || mode == "video" {
		requested, _ := req.Input["config"].(map[string]any)
		if cloudAgentImageTierSelectorConsumed(requested, input) {
			requested = maps.Clone(requested)
			delete(requested, "quality")
		}
		if err := validateCloudAgentResolvedMediaOptions(requested, input); err != nil {
			return "", err
		}
	}
	for _, field := range []string{"referenceImages", "referenceVideos", "referenceAudios"} {
		for _, ref := range creationMaps(input[field]) {
			resourceID, ok := strings.CutPrefix(stringValue(ref["storageKey"]), "resource:")
			if !ok || resourceID == "" {
				return "", BadAuthRequest("创作任务只能引用已保存的本人素材")
			}
			refs[resourceID] = true
		}
	}
	signature, err := s.repo.CreationPriceSignature(task, stringValue(config["channelId"]), stringValue(config["model"]))
	if err != nil {
		return "", creationError(err)
	}
	quote := creationQuoteFor(task, order, signature, time.Time{})
	quote.Estimated = quote.Estimated || quote.BillingMode == imagebilling.Mode
	for _, key := range []string{"imageResolution", "count", "videoGenerateAudio", "videoPromptOptimization", "videoWatermark", "audioSpeed", "audioFormat"} {
		if value, ok := config[key]; ok {
			quote.Options[key] = value
		}
	}
	batch.spec.Estimate = batch.spec.Estimate || quote.Estimated
	item := map[string]any{
		"index": job.Index, "label": mcpEcommerceText(job.Label), "mode": mode, "model": quote.Model, "options": quote.Options,
		"billingMode": quote.BillingMode, "quantity": quote.Quantity, "amountMicrocredits": quote.AmountMicrocredits, "estimated": quote.Estimated,
	}
	// 逻辑模型会按权重选择供应线路。审批绑定用户所选版本、实际规格和逐项报价，
	// 同价同规格的线路切换不改变审批。入单时仍在事务内锁定本次解析的配置。
	binding, pricing := signature, order
	if task.LogicalModelID != "" {
		binding = task.LogicalModelRevisionID
		if order != nil {
			effective := *order
			effective.PriceVersion, effective.PriceTierID, effective.PriceTierVersion = 0, "", 0
			pricing = &effective
		}
	}
	terms := []any{binding, item, input["capabilityOptions"], config["imageParameters"], config["audioParameters"], cloudAgentQuoteHash(pricing)}
	if order != nil {
		terms = append(terms, order.CacheWriteTokenPriceMicrocredits, order.PromptOptimizationFeeMicrocredits)
	}
	fingerprint := mcpWorkFingerprint(terms)
	if work.ID != "" {
		meta, _ := input["metadata"].(map[string]any)
		if meta == nil {
			meta = map[string]any{}
			input["metadata"] = meta
		}
		meta["clientOperationId"], meta["mcpWorkId"], meta["jobIndex"] = id, work.ID, job.Index
		meta["sourceRecordId"], meta["sourceRecordVersion"] = work.TargetID, version
		meta["nodeId"] = "remake-" + id
		if work.ToolName == "persona_generate" {
			meta["nodeId"] = "digital-human-" + id
		}
		if err := s.protectTaskSecrets(input); err != nil {
			return "", err
		}
		// 作品编号和新版本在同一事务内分配，补齐页面恢复信息后再序列化。
		task.InputJSON, task.SubmissionHash = "", work.Fingerprint
		if order != nil {
			task.BillingOrderID = order.ID
		}
		batch.admissions = append(batch.admissions, mcpCreativeAdmission{input: input, order: order, signature: signature})
	}
	batch.tasks = append(batch.tasks, task)
	batch.items = append(batch.items, item)
	return fingerprint, nil
}

func (s *Service) submitCreativeJobs(ctx context.Context, work *model.MCPWorkAction, recordID string, version int64, args map[string]any, jobs []mcpCreativeJob) (any, error) {
	if work == nil || work.ID == "" || work.UserID == "" || work.TargetID != recordID || work.Fingerprint == "" || args["quoteOnly"] == true {
		return nil, Forbidden("请先在网站确认创作任务和报价")
	}
	repo := s.repo.WithContext(ctx)
	current, err := repo.MCPWorkAction(work.UserID, work.ID)
	if err != nil {
		return nil, creationError(err)
	}
	previous, err := mcpCreativeExistingReceipt(work, current)
	if err != nil {
		return nil, err
	}
	if previous != nil {
		*work = *current
		return previous, nil
	}
	// 在持有存储锁之前通过正常准入重新选模和核价，避免在 SQLite 写事务中另开连接。
	batch, err := s.prepareMCPCreativeBatch(ctx, current, version, args, jobs)
	if err != nil {
		return nil, err
	}
	if batch.spec.Fingerprint != current.Fingerprint || batch.spec.AmountMicrocredits != current.AmountMicrocredits ||
		batch.spec.CapMicrocredits != current.CapMicrocredits || current.AmountMicrocredits > current.CapMicrocredits {
		return nil, creationConflict("模型、参考素材或报价已变化，请重新准备并审批")
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	var result map[string]any
	var submitted bool
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	err = repo.Transaction(func(tx *repository.Repository) error {
		if err := s.lockWorkSource(tx, current); err != nil {
			return err
		}
		locked, err := tx.LockMCPWorkAction(current.UserID, current.ID)
		if err != nil {
			return err
		}
		current = locked
		if result, err = mcpCreativeExistingReceipt(work, locked); err != nil || result != nil {
			return err
		}
		if err := tx.LockCreativeOwner(current.UserID); err != nil {
			return err
		}
		if err := checkMCPCreativeRecord(tx, current, version); err != nil {
			return err
		}
		outputID, outputVersion, err := s.bindMCPCreativeJobs(tx, current, recordID, version, args, jobs, batch.tasks, policy)
		if err != nil {
			return err
		}
		if err := batch.persist(tx, current, outputID, outputVersion, policy); err != nil {
			return err
		}
		result = batch.receipt(current, outputID, outputVersion, version)
		raw, err := json.Marshal(result)
		if err != nil || len(raw) > repository.MCPOperationDocumentLimit {
			return BadAuthRequest("创作任务回执过大或无效，请减少本次分项")
		}
		current.Status, current.ResultJSON = "submitted", string(raw)
		if err := tx.UpdateMCPWorkAction(current, "executing"); err != nil {
			return err
		}
		submitted = true
		return nil
	})
	if err != nil {
		var pool *repository.InsufficientPoolCreditsError
		if errors.As(err, &pool) {
			return nil, BadAuthRequest(pool.Error())
		}
		return nil, creationError(err)
	}
	*work = *current
	if submitted {
		delete(s.taskStorageUsageCache, current.UserID)
		s.wakeTaskDispatcher()
	}
	return result, nil
}

// 重试只能取回同一来源、同一审批的回执。已成功入单后记录版本会推进，不能再以旧版本重新派单。
func mcpCreativeExistingReceipt(work, current *model.MCPWorkAction) (map[string]any, error) {
	if current.ToolName != work.ToolName || current.TargetID != work.TargetID || current.SourceType != work.SourceType ||
		current.SourceID != work.SourceID || current.SourceRevision != work.SourceRevision || current.CredentialID != work.CredentialID ||
		current.ArgumentsHash != work.ArgumentsHash || current.Fingerprint != work.Fingerprint ||
		current.AmountMicrocredits != work.AmountMicrocredits || current.CapMicrocredits != work.CapMicrocredits {
		return nil, creationConflict("审批信息已变化，请重新核对")
	}
	switch current.Status {
	case "submitted", "completed", "failed":
		receipt, err := decodeMCPWorkReceipt(current.ResultJSON)
		if err != nil {
			return nil, err
		}
		return receipt.fields, nil
	case "executing":
		if current.ExpiresAt.After(time.Now().UTC()) {
			return nil, nil
		}
		return nil, creationConflict("创作报价已过期，请重新准备并审批")
	}
	return nil, Forbidden("此操作尚未获批或已结束，不能提交生成")
}

func (batch *mcpCreativeBatch) persist(repo *repository.Repository, work *model.MCPWorkAction, outputID string, outputVersion int64, policy RuntimePolicySetting) error {
	if outputID == "" || outputVersion < 1 || len(batch.admissions) != len(batch.tasks) {
		return creationConflict("创作任务与保存记录不匹配")
	}
	ready, err := repo.CreativeResourcesReady(work.UserID, batch.resourceIDs)
	if err != nil {
		return err
	}
	resources, err := mcpCreativeResourceSnapshot(repo, work.UserID, batch.resourceIDs)
	if err != nil {
		return err
	}
	if !ready || resources != batch.resources {
		return creationConflict("参考素材已变化，请重新准备并审批")
	}
	for _, task := range batch.tasks {
		if taskTypeProducesStoredFile(task.Type) {
			if err := requireStoredFileCapacityWhileLocked(repo, work.UserID, task.Type, policy); err != nil {
				return err
			}
			break
		}
	}
	for i, task := range batch.tasks {
		admission := batch.admissions[i]
		meta := admission.input["metadata"].(map[string]any)
		meta["recordId"], meta["recordVersion"] = outputID, outputVersion
		raw, err := json.Marshal(admission.input)
		if err != nil {
			return err
		}
		task.InputJSON = string(raw)
		if err := checkCreationPriceSignature(repo, task, admission.signature); err != nil {
			return err
		}
		if err := createTaskWithStorageQuotaRepository(repo, task, admission.order, policy); err != nil {
			return err
		}
	}
	return nil
}

func (batch *mcpCreativeBatch) receipt(work *model.MCPWorkAction, outputID string, outputVersion, sourceVersion int64) map[string]any {
	ids := make([]string, len(batch.tasks))
	for i, task := range batch.tasks {
		ids[i] = task.ID
		item := batch.items[i]
		item["operationId"], item["taskId"] = task.ID, task.ID
		item["status"], item["progress"], item["stage"] = task.Status, task.Progress, task.Stage
	}
	result := map[string]any{
		"taskSubmitted": true, "taskIds": ids, "items": batch.items, "recordId": outputID, "version": outputVersion,
		"amountMicrocredits": work.AmountMicrocredits, "writebackStatus": "pending",
	}
	if work.ToolName == "persona_generate" {
		result["personaId"], result["personaVersion"] = work.TargetID, sourceVersion
	}
	return result
}
