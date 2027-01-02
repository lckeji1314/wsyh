package app

import (
	"encoding/json"
	"errors"
	"strings"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type EcommercePlanningQuoteRequest struct {
	Request         CreateTaskRequest `json:"request"`
	ProjectRevision int64             `json:"projectRevision"`
}

type EcommercePlanningSubmitRequest struct {
	EcommercePlanningQuoteRequest
	QuoteKey              string `json:"quoteKey"`
	MaxChargeMicrocredits *int64 `json:"maxChargeMicrocredits"`
	IdempotencyKey        string `json:"idempotencyKey"`
}

type EcommercePlanningQuote struct {
	MaxChargeMicrocredits int64  `json:"maxChargeMicrocredits"`
	QuoteKey              string `json:"quoteKey"`
}

type ecommercePlanningPreparation struct {
	task      *model.Task
	order     *model.BillingOrder
	signature string
	quote     EcommercePlanningQuote
}

func (s *Service) ecommercePlanningProject(userID string, req EcommercePlanningQuoteRequest) (*model.EcommerceProject, error) {
	request := req.Request
	meta, _ := request.Input["metadata"].(map[string]any)
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(request.ProjectID) == "" || req.ProjectRevision < 1 ||
		request.Type != "canvas_text" || request.Operation != "text" || request.Input["mode"] != "text" ||
		meta["source"] != "ecommerce-agent" || meta["stage"] != "planning" || meta["ecommerceProjectId"] != request.ProjectID ||
		request.MaxChargeMicrocredits != nil || request.IdempotencyKey != "" || request.Input["agentRequests"] != nil ||
		request.Input["cloudAgent"] != nil || request.Input["mask"] != nil || isTextReplayTaskRequest(request.Input) || taskInputUsesWorkflowProvider(request.Input) {
		return nil, BadAuthRequest("批量策划仅接收已保存商品的策划文本任务")
	}
	if err := s.RequireFeature(FeatureEcommerce); err != nil {
		return nil, err
	}
	project, err := s.repo.EcommerceProject(userID, request.ProjectID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("商品项目不存在")
	}
	return project, err
}

// 报价和提交都使用服务端项目中的事实，拒绝引用其他商品或临时文件。
func ecommercePlanningInput(req CreateTaskRequest, project *model.EcommerceProject) (map[string]any, error) {
	var draft EcommerceDraft
	if json.Unmarshal([]byte(project.DraftJSON), &draft) != nil || draft.Count < 1 || draft.Count > ecommerceMaxImageCount ||
		draft.PlanningTaskID != "" || draft.CloneOptions["kind"] != "" {
		return nil, BadAuthRequest("请先保存独立商品草稿，已有策划任务请在原项目继续")
	}
	allowed := make(map[string]bool)
	for _, refs := range [][]EcommerceReference{draft.References, draft.LayoutReferences} {
		for _, ref := range refs {
			if ref.ResourceID != "" {
				allowed["resource:"+ref.ResourceID] = true
			}
		}
	}
	input, err := normalizeTaskInput(req.Input)
	if err != nil {
		return nil, err
	}
	for _, key := range []string{"referenceVideos", "referenceAudios"} {
		if list, ok := input[key].([]any); input[key] != nil && (!ok || len(list) != 0) {
			return nil, BadAuthRequest("商品批量策划只支持图片参考")
		}
	}
	refs, ok := input["referenceImages"].([]any)
	if !ok || len(refs) == 0 || len(refs) > ecommerceMaxReferences {
		return nil, BadAuthRequest("请提供本商品已保存的参考图")
	}
	for _, ref := range refs {
		image, _ := ref.(map[string]any)
		key := stringValue(image["storageKey"])
		if !allowed[key] {
			return nil, BadAuthRequest("策划图片重复或不在本商品的参考清单内")
		}
		delete(allowed, key)
	}
	// 共享前端配置中可能仍有上次出图的张数、分辨率或视频参数，不能把这些
	// 当作文本策划的规格传给通用报价器。只保留系统渠道与文本相关设置。
	config, _ := input["config"].(map[string]any)
	for key := range config {
		switch key {
		case "channelId", "channelModelKey", "model", "priceTierId", "apiFormat", "interfaceType", "systemPrompt":
		default:
			delete(config, key)
		}
	}
	// 批量入口不接受可改变执行路径的其他业务元数据。
	input["metadata"] = map[string]any{
		"source": "ecommerce-agent", "stage": "planning", "ecommerceProjectId": project.ID,
		"ecommerceDraft": draft, "ecommercePlanningAdmission": true,
	}
	return input, nil
}

func (s *Service) prepareEcommercePlanningAdmission(userID string, project *model.EcommerceProject, req EcommercePlanningQuoteRequest, ceiling *int64) (*ecommercePlanningPreparation, error) {
	if req.ProjectRevision != project.Revision {
		return nil, creationConflict("商品资料已更新，请重新核对策划报价")
	}
	request := req.Request
	input, err := ecommercePlanningInput(request, project)
	if err != nil {
		return nil, err
	}
	request.Input = input
	task, order, signature, err := s.prepareCreationTask(userID, request)
	if err != nil {
		return nil, err
	}
	if task.Status != model.TaskStatusQueued || task.UserID != userID || task.ProjectID != project.ID || task.Type != "canvas_text" {
		return nil, BadAuthRequest("策划任务与商品项目不一致")
	}
	var amount int64
	mode := "free"
	if order != nil {
		mode, amount = order.BillingMode, order.AmountMicrocredits
		if order.Capability != "text" || (mode != "fixed_request" && mode != "token") || amount < 0 || amount >= maxCreditBalanceMicrocredits {
			return nil, BadAuthRequest("当前策划模型不支持限额批量提交")
		}
	}
	// 自动策划每次会抽取不同的版式。Token 估计会随选读长度小幅变化，
	// 显示的授权上限包含 5% 余量，实际只冻结并最多结算本次重算的费用。
	limit := amount
	if mode == "token" && amount > 0 {
		limit = min(maxCreditBalanceMicrocredits, amount+(amount+19)/20)
	}
	if ceiling != nil {
		if amount > *ceiling {
			return nil, creationConflict("策划报价超过授权上限，请重新核价")
		}
		limit = *ceiling
	}
	key := creationHash([]any{"ecommerce-planning-v1", userID, req, signature, mode, limit})
	return &ecommercePlanningPreparation{task, order, signature, EcommercePlanningQuote{limit, key}}, nil
}

func (s *Service) QuoteEcommercePlanning(userID string, req EcommercePlanningQuoteRequest) (*EcommercePlanningQuote, error) {
	project, err := s.ecommercePlanningProject(userID, req)
	if err != nil {
		return nil, err
	}
	prepared, err := s.prepareEcommercePlanningAdmission(userID, project, req, nil)
	if err != nil {
		return nil, err
	}
	return &prepared.quote, nil
}

func (s *Service) existingEcommercePlanningAdmission(receipt *model.EcommercePlanningAdmission) (*model.Task, error) {
	saved, err := s.repo.EcommercePlanningReceipt(receipt.UserID, receipt.KeyHash, receipt.ProjectID, receipt.ProjectRevision)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if saved.RequestHash != receipt.RequestHash || saved.ProjectID != receipt.ProjectID || saved.ProjectRevision != receipt.ProjectRevision {
		return nil, creationConflict("本次操作号或该商品版本已有其他策划任务，请核对原回执")
	}
	task, err := s.repo.TaskForUser(receipt.UserID, saved.TaskID)
	if errors.Is(err, gorm.ErrRecordNotFound) || (err == nil && (task.ProjectID != saved.ProjectID || task.Type != "canvas_text")) {
		return nil, creationConflict("策划已受理但原任务不可用，请先核对任务和费用")
	}
	if err != nil {
		return nil, err
	}
	return taskForOutput(*task), nil
}

func (s *Service) SubmitEcommercePlanning(userID string, req EcommercePlanningSubmitRequest) (*model.Task, error) {
	return s.submitEcommercePlanning(userID, req, nil, "")
}

func (s *Service) submitEcommercePlanning(userID string, req EcommercePlanningSubmitRequest, queued func(*repository.Repository, string) error, queueID string) (*model.Task, error) {
	if req.IdempotencyKey == "" || strings.TrimSpace(req.IdempotencyKey) != req.IdempotencyKey || len(req.IdempotencyKey) > 160 ||
		len(req.QuoteKey) != 64 || req.MaxChargeMicrocredits == nil || *req.MaxChargeMicrocredits < 0 || *req.MaxChargeMicrocredits > maxCreditBalanceMicrocredits {
		return nil, BadAuthRequest("请核对策划操作号、报价和授权上限")
	}
	project, err := s.ecommercePlanningProject(userID, req.EcommercePlanningQuoteRequest)
	if err != nil {
		return nil, err
	}
	receipt := &model.EcommercePlanningAdmission{
		UserID: userID, ProjectID: project.ID, ProjectRevision: req.ProjectRevision,
		KeyHash: creationHash(req.IdempotencyKey), RequestHash: creationHash([]any{req.EcommercePlanningQuoteRequest, req.QuoteKey, *req.MaxChargeMicrocredits}),
	}
	// 重放先于报价和任务容量校验，保存 planningTaskId 后项目修订号也会改变。
	if existing, err := s.existingEcommercePlanningAdmission(receipt); err != nil || existing != nil {
		return existing, err
	}
	target, lookupErr := s.repo.EcommercePlanningTarget(userID, project.ID)
	if lookupErr != nil && !errors.Is(lookupErr, gorm.ErrRecordNotFound) {
		return nil, lookupErr
	}
	if target != nil {
		if target.ID != req.IdempotencyKey || target.ProjectRevision != req.ProjectRevision {
			return nil, creationConflict("策划目标与操作号不匹配，请核对原任务")
		}
		if queued == nil {
			id, e := s.repo.EcommercePlanningQueueID(userID, project.ID)
			if e != nil {
				return nil, e
			}
			if id != "" {
				return nil, creationConflict("已在后台策划队列中，请查看原任务")
			}
		}
	}
	prepared, err := s.prepareEcommercePlanningAdmission(userID, project, req.EcommercePlanningQuoteRequest, req.MaxChargeMicrocredits)
	if err != nil {
		// 并发窗口可能恰在预检之间占用最后一个名额并写入相同回执。
		if existing, lookupErr := s.existingEcommercePlanningAdmission(receipt); lookupErr != nil || existing != nil {
			return existing, lookupErr
		}
		return nil, err
	}
	if prepared.quote.QuoteKey != req.QuoteKey {
		return nil, creationConflict("商品、模型或价格已变化，请重新确认策划费用")
	}
	task, order := prepared.task, prepared.order
	receipt.TaskID = task.ID
	var input map[string]any
	if err = json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return nil, err
	}
	if err = s.protectTaskSecrets(input); err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	task.InputJSON = string(encoded)
	if order != nil {
		order.ChargeLimitSet, order.ChargeLimitMicrocredits = true, order.AmountMicrocredits
		task.AuthorizedChargeMicrocredits, task.BillingOrderID = order.AmountMicrocredits, order.ID
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	s.storageMu.Lock()
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		if err := tx.ReserveEcommercePlanning(receipt); err != nil {
			return err
		}
		if err := requireStoredFileCapacityWhileLocked(tx, userID, task.Type, policy); err != nil {
			return err
		}
		if err := checkCreationPriceSignature(tx, task, prepared.signature); err != nil {
			return err
		}
		if queueID != "" {
			if err := s.bindProductionTask(tx, task, order, "ecommerce", queueID); err != nil {
				return err
			}
		}
		if err := createTaskWithStorageQuotaRepository(tx, task, order, policy); err != nil {
			return err
		}
		if queued != nil {
			return queued(tx, task.ID)
		}
		return nil
	})
	s.storageMu.Unlock()
	if err != nil {
		if existing, lookupErr := s.existingEcommercePlanningAdmission(receipt); lookupErr != nil || existing != nil {
			return existing, lookupErr
		}
		return nil, creationError(err)
	}
	s.recordActivity(userID, "task", 1)
	s.wakeTaskDispatcher()
	return taskForOutput(*task), nil
}
