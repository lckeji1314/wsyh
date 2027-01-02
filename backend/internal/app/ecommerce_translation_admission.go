package app

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type EcommerceTranslationQuoteRequest struct {
	Request CreateTaskRequest `json:"request"`
}

type EcommerceTranslationSubmitRequest struct {
	EcommerceTranslationQuoteRequest
	QuoteKey              string `json:"quoteKey"`
	MaxChargeMicrocredits *int64 `json:"maxChargeMicrocredits"`
}

type EcommerceTranslationQuote struct {
	MaxChargeMicrocredits int64  `json:"maxChargeMicrocredits"`
	QuoteKey              string `json:"quoteKey"`
	Estimated             bool   `json:"estimated"`
}

type translationPreparation struct {
	task      *model.Task
	order     *model.BillingOrder
	signature string
	quote     EcommerceTranslationQuote
	origin    string
}

type translationStep struct {
	source, stage, language, operation string
}

// 操作号在提交前已写入批次。丢失回执和并发提交都只能落到同一个任务主键。
func translationTaskID(userID, operationID string) string {
	return creationHash([]string{"ecommerce-translation", userID, operationID})[:32]
}

func translationTaskInput(batchID string, req CreateTaskRequest) (translationStep, map[string]any, error) {
	raw, err := normalizeTaskInput(req.Input)
	if err != nil {
		return translationStep{}, nil, err
	}
	meta, _ := raw["metadata"].(map[string]any)
	config, _ := raw["config"].(map[string]any)
	step := translationStep{stringValue(meta["sourceResourceId"]), stringValue(meta["stage"]), stringValue(meta["language"]), req.IdempotencyKey}
	mode := "text"
	if step.stage == "render" {
		mode = "image"
	}
	if batchID == "" || step.source == "" || step.operation == "" || len(step.operation) > 128 || strings.TrimSpace(step.operation) != step.operation ||
		(step.stage != "detect" && step.stage != "translate" && step.stage != "render") || (step.stage == "detect") != (step.language == "") ||
		meta["source"] != "ecommerce-translation" || meta["translationBatchId"] != batchID || meta["clientOperationId"] != step.operation ||
		meta["nodeId"] != "commerce-translation-"+step.operation || req.ProjectID != "" || req.Type != "canvas_"+mode || req.Operation != mode ||
		raw["mode"] != mode || strings.TrimSpace(req.Prompt) == "" || raw["prompt"] != req.Prompt || req.Provider != "" ||
		req.MaxChargeMicrocredits != nil || raw["mask"] != nil || raw["agentRequests"] != nil || raw["cloudAgent"] != nil ||
		taskInputUsesWorkflowProvider(raw) || isTextReplayTaskRequest(raw) ||
		(strings.TrimSpace(req.LogicalModelID) == "") == (strings.TrimSpace(stringValue(config["channelId"])) == "") {
		return step, nil, BadAuthRequest("请核对翻译批次、操作号、任务类型和系统模型")
	}
	for _, key := range []string{"referenceVideos", "referenceAudios"} {
		if list, ok := raw[key].([]any); raw[key] != nil && (!ok || len(list) != 0) {
			return step, nil, BadAuthRequest("翻译任务只能使用当前商品图片")
		}
	}
	refs, ok := raw["referenceImages"].([]any)
	if raw["referenceImages"] != nil && !ok || step.stage == "translate" && len(refs) != 0 || step.stage != "translate" && len(refs) != 1 {
		return step, nil, BadAuthRequest("翻译任务的参考图片数量不正确")
	}

	// 仅保留本轮选用的模型、规格和已登记的素材，不转发通用配置中的其他协议或凭据。
	settings := map[string]any{}
	fields := []string{"channelId", "channelModelKey", "model", "priceTierId", "apiFormat", "interfaceType"}
	if mode == "image" {
		if count := providerConfigOptionValue(config["count"]); count != "" && count != "1" {
			return step, nil, BadAuthRequest("每项翻译只生成一张图片")
		}
		fields = append(fields, "size", "quality", "imageResolution", "transparentBackground", "imageParameters")
		settings["count"] = "1"
	}
	for _, key := range fields {
		if value, ok := config[key]; ok {
			settings[key] = value
		}
	}
	input := map[string]any{
		"mode": mode, "prompt": req.Prompt, "config": settings,
		"metadata": map[string]any{
			"source": "ecommerce-translation", "stage": step.stage, "translationBatchId": batchID, "sourceResourceId": step.source,
			"clientOperationId": step.operation, "nodeId": "commerce-translation-" + step.operation, "language": step.language,
		},
	}
	if mode == "text" {
		input["textOptions"] = raw["textOptions"]
	} else if raw["capabilityOptions"] != nil {
		input["capabilityOptions"] = raw["capabilityOptions"]
	}
	if len(refs) == 1 {
		ref, _ := refs[0].(map[string]any)
		if ref["storageKey"] != "resource:"+step.source || stringValue(ref["url"]) != "" || stringValue(ref["dataUrl"]) != "" {
			return step, nil, BadAuthRequest("翻译任务须引用当前已保存的商品图片")
		}
		input["referenceImages"] = []any{map[string]any{"id": step.source, "storageKey": "resource:" + step.source, "role": "reference", "name": "商品图片"}}
	}
	return step, input, validateCreationJSON(input)
}

func (step translationStep) checkContent(image *EcommerceTranslationImage) ([]string, error) {
	if step.stage == "detect" {
		if image.Recognized || image.DeliverableID != "" {
			return nil, BadAuthRequest("请直接使用已识别或已排版的原文")
		}
		return nil, nil
	}
	if !image.Recognized || !slices.ContainsFunc(image.Lines, func(line EcommerceTranslationLine) bool {
		return !line.Locked && strings.TrimSpace(line.Original) != ""
	}) {
		return nil, BadAuthRequest("请先确认可翻译的原文")
	}
	var target EcommerceTranslationTarget
	for _, row := range image.Targets {
		if row.Language == step.language {
			target = row
			break
		}
	}
	if target.ResultResourceID != "" {
		return nil, BadAuthRequest("本项已有译图，请先确认是否重做")
	}
	if step.stage == "translate" {
		if len(target.Texts) > 0 {
			return nil, BadAuthRequest("本项已有译稿，请先核对")
		}
		return nil, nil
	}
	if len(target.Texts) != len(image.Lines) || image.DeliverableID != "" && !target.UseModel {
		return nil, BadAuthRequest("请先核对译稿和译图方式")
	}
	changed := false
	for i, line := range image.Lines {
		if strings.TrimSpace(target.Texts[i]) == "" || line.Locked && target.Texts[i] != line.Original {
			return nil, BadAuthRequest("译稿不能为空，已锁定的原文不能修改")
		}
		changed = changed || target.Texts[i] != line.Original
	}
	if !changed {
		return nil, BadAuthRequest("本图没有需要修改的文字")
	}
	return target.Texts, nil
}

func (step translationStep) checkSource(repo *repository.Repository, userID, batchID string, submit bool) (string, error) {
	row, err := repo.EcommerceTranslation(userID, batchID, submit)
	if err != nil {
		return "", creationError(err)
	}
	payload, err := translationPayload(row)
	if err != nil {
		return "", err
	}
	if step.language != "" && !slices.Contains(payload.Languages, step.language) {
		return "", BadAuthRequest("目标语言不在翻译批次中")
	}
	for i := range payload.Images {
		image := &payload.Images[i]
		if image.ResourceID != step.source {
			continue
		}
		if err := validateTranslationSource(repo, row, step.source); err != nil {
			return "", err
		}
		if submit {
			order := image.orderFor(step.stage, step.language)
			if order == nil || order.Local || order.State != "submitted" || order.OperationID != step.operation || order.TaskID != "" {
				return "", creationConflict("翻译操作已变化，请核对原任务")
			}
		}
		// 仅冻结本步骤使用的内容。其他图片或语种的任务进度不会使该报价失效。
		texts, err := step.checkContent(image)
		if err != nil {
			return "", err
		}
		return creationHash([]any{payload.SourceLanguage, image.ResourceID, image.DeliverableID, image.Lines, texts}), nil
	}
	return "", BadAuthRequest("图片不在当前翻译批次中")
}

func (s *Service) prepareTranslationStep(userID, batchID string, step translationStep, req CreateTaskRequest, input map[string]any) (*translationPreparation, error) {
	if step.stage == "render" {
		if err := s.RequireFeature(FeatureImageWorkbench); err != nil {
			return nil, err
		}
	}
	origin, err := step.checkSource(s.repo, userID, batchID, false)
	if err != nil {
		return nil, err
	}
	prep := &creationTaskPreparation{}
	req.Input = input
	req.creationPrepare = prep
	req.admission = &taskAdmission{ID: translationTaskID(userID, step.operation), MaxCharge: ecommerceBatchMaxAmount}
	task, err := s.CreateTask(userID, req)
	if err != nil {
		return nil, err
	}
	var resolved map[string]any
	if err = json.Unmarshal([]byte(task.InputJSON), &resolved); err != nil {
		return nil, err
	}
	config, _ := resolved["config"].(map[string]any)
	channelID := stringValue(config["channelId"])
	if task.Status != model.TaskStatusQueued || task.ID != req.admission.ID || task.UserID != userID || task.ProjectID != "" ||
		task.Type != req.Type || task.Operation != req.Operation || channelID == "" {
		return nil, BadAuthRequest("翻译模型与实际任务不一致")
	}
	if step.stage == "detect" {
		cm, err := s.repo.ChannelModelByKey(channelID, stringValue(config["model"]))
		if err != nil {
			return nil, creationError(err)
		}
		profile, err := DecodeModelCapabilityConfig(cm.CapabilityConfigJSON)
		if err != nil || profile == nil || profile.Text == nil || profile.Text.References.MaxImages < 1 {
			return nil, BadAuthRequest("当前模型不支持图片识别")
		}
	}
	signature, err := s.repo.CreationPriceSignature(task, channelID, stringValue(config["model"]))
	if err != nil {
		return nil, err
	}
	var quote EcommerceTranslationQuote
	mode := "free"
	if order := prep.Order; order != nil {
		if order.TaskID != task.ID || order.UserID != userID || order.ID == "" || order.Capability != req.Operation ||
			order.AmountMicrocredits < 0 || order.AmountMicrocredits > ecommerceBatchMaxAmount || !order.ChargeLimitSet || order.ChargeLimitMicrocredits != order.AmountMicrocredits {
			return nil, BadAuthRequest("翻译订单与本次操作或授权上限不一致")
		}
		task.BillingOrderID = order.ID
		mode = order.BillingMode
		quote.MaxChargeMicrocredits = order.AmountMicrocredits
		quote.Estimated = mode != "fixed_request"
	}
	quote.QuoteKey = creationHash([]any{"ecommerce-translation-v1", userID, batchID, req, origin, signature, mode, quote.MaxChargeMicrocredits})
	if err = s.protectTaskSecrets(resolved); err != nil {
		return nil, err
	}
	raw, err := json.Marshal(resolved)
	if err != nil {
		return nil, err
	}
	task.InputJSON = string(raw)
	return &translationPreparation{task, prep.Order, signature, quote, origin}, nil
}

func (s *Service) QuoteEcommerceTranslation(userID, batchID string, req EcommerceTranslationQuoteRequest) (*EcommerceTranslationQuote, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, err
	}
	step, input, err := translationTaskInput(batchID, req.Request)
	if err != nil {
		return nil, err
	}
	prepared, err := s.prepareTranslationStep(userID, batchID, step, req.Request, input)
	if err != nil {
		return nil, err
	}
	return &prepared.quote, nil
}

func (s *Service) existingTranslationTask(userID, operationID, digest string) (*model.Task, error) {
	task, err := s.repo.TaskForUser(userID, translationTaskID(userID, operationID))
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if task.SubmissionHash != digest {
		return nil, creationConflict("本次翻译操作号已有不同的任务，请核对原回执")
	}
	return taskForOutput(*task), nil
}

func translationQuoteChanged() error {
	return &AppError{Status: 409, Code: 409, Reason: "translation_quote_changed", Message: "翻译内容、模型或价格已变化，请重新核价"}
}

func (s *Service) SubmitEcommerceTranslation(userID, batchID string, req EcommerceTranslationSubmitRequest) (*model.Task, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, err
	}
	if len(req.QuoteKey) != 64 || req.MaxChargeMicrocredits == nil || *req.MaxChargeMicrocredits < 0 || *req.MaxChargeMicrocredits > ecommerceBatchMaxAmount {
		return nil, BadAuthRequest("请核对翻译报价和授权上限")
	}
	step, input, err := translationTaskInput(batchID, req.Request)
	if err != nil {
		return nil, err
	}
	digest := creationHash([]any{batchID, req})
	if task, err := s.existingTranslationTask(userID, step.operation, digest); err != nil || task != nil {
		return task, err
	}
	prepared, err := s.prepareTranslationStep(userID, batchID, step, req.Request, input)
	if err != nil {
		if existing, lookupErr := s.existingTranslationTask(userID, step.operation, digest); lookupErr != nil || existing != nil {
			return existing, lookupErr
		}
		return nil, err
	}
	if req.QuoteKey != prepared.quote.QuoteKey || *req.MaxChargeMicrocredits != prepared.quote.MaxChargeMicrocredits {
		return nil, translationQuoteChanged()
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	task := prepared.task
	task.SubmissionHash = digest
	s.storageMu.Lock()
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		origin, err := step.checkSource(tx, userID, batchID, true)
		if err != nil {
			return err
		}
		if origin != prepared.origin {
			return translationQuoteChanged()
		}
		if err = requireStoredFileCapacityWhileLocked(tx, userID, task.Type, policy); err != nil {
			return err
		}
		if err = checkCreationPriceSignature(tx, task, prepared.signature); err != nil {
			return err
		}
		return createTaskWithStorageQuotaRepository(tx, task, prepared.order, policy)
	})
	s.storageMu.Unlock()
	if err != nil {
		if existing, lookupErr := s.existingTranslationTask(userID, step.operation, digest); lookupErr != nil || existing != nil {
			return existing, lookupErr
		}
		return nil, creationError(err)
	}
	s.recordActivity(userID, "task", 1)
	s.wakeTaskDispatcher()
	return taskForOutput(*task), nil
}
