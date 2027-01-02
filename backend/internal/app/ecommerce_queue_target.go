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

type EcommercePlanningTargetRequest struct {
	SourceProjectID string         `json:"sourceProjectId"`
	SourceRevision  int64          `json:"sourceRevision"`
	Draft           EcommerceDraft `json:"draft"`
	RetryTaskID     string         `json:"retryTaskId,omitempty"`
}

type EcommercePlanningTargetView struct {
	Project   *model.EcommerceProject `json:"project"`
	Operation string                  `json:"operation"`
	TaskID    string                  `json:"taskId,omitempty"`
	QueueID   string                  `json:"queueId,omitempty"`
}

// Build the variant from the saved product. A client can select one SKU and
// production options, but cannot supply a replacement identity or photo set.
func ecommercePlanningVariant(source EcommerceDraft, requested EcommerceDraft) (EcommerceDraft, error) {
	if requested.PlanningTaskID != "" || requested.DirectionsTaskID != "" || len(requested.CloneOptions) > 0 ||
		len(requested.ProductionGroups) > 0 || len(requested.LayoutReferences) > 0 || requested.LayoutReferenceID != "" ||
		(requested.ReferenceMode != "" && requested.ReferenceMode != "product") || requested.CreativeRecommendationID != "" || requested.CreativeDirectionID != "" ||
		len(requested.TypeOptions) > 0 {
		return EcommerceDraft{}, BadAuthRequest("批量策划仅支持商品自主创作，请先核对清单")
	}
	language := strings.TrimSpace(requested.Language)
	if language == "" || strings.EqualFold(language, "auto") || len(language) > 40 || strings.TrimSpace(source.ProductName) == "" || requested.ProductName != source.ProductName {
		return EcommerceDraft{}, BadAuthRequest("请核对原商品和交付语言")
	}
	switch requested.ImageType {
	case "main", "set", "white", "sku", "scene", "selling", "detail":
	default:
		return EcommerceDraft{}, BadAuthRequest("请选择支持批量策划的图片用途")
	}
	skus := []EcommerceSku{}
	skuResourceID := ""
	if requested.ImageType == "sku" {
		if len(requested.Skus) != 1 {
			return EcommerceDraft{}, BadAuthRequest("每份 SKU 方案需对应一个款式")
		}
		i := slices.IndexFunc(source.Skus, func(s EcommerceSku) bool { return s.ID == requested.Skus[0].ID })
		if i < 0 {
			return EcommerceDraft{}, BadAuthRequest("请核对原商品的 SKU")
		}
		sku := source.Skus[i]
		sku.Count = requested.Count
		if sku != requested.Skus[0] || strings.TrimSpace(sku.Name) == "" {
			return EcommerceDraft{}, BadAuthRequest("SKU 资料或参考图已变化，请重新选择")
		}
		skuResourceID = sku.ResourceID
		skus = append(skus, sku)
	} else if len(requested.Skus) != 0 {
		return EcommerceDraft{}, BadAuthRequest("请在 SKU 图模式下选择具体款式")
	}
	var refs []EcommerceReference
	hasPrimary := false
	for _, ref := range source.References {
		if isEcommerceLayoutRole(ref.Role) || (ref.Role == "sku" && (skuResourceID == "" || ref.ResourceID != skuResourceID)) {
			continue
		}
		hasPrimary = hasPrimary || ref.Role == "primary"
		refs = append(refs, ref)
	}
	if !hasPrimary || !slices.Equal(refs, requested.References) || !slices.Equal(source.ReserveReferences, requested.ReserveReferences) {
		return EcommerceDraft{}, BadAuthRequest("请使用原商品的主图及该款式对应的参考图")
	}
	// Standardize UI defaults so omitting an optional setting or changing JSON
	// property order cannot produce another chargeable destination.
	source.Skus, source.References, source.LayoutReferences = skus, refs, []EcommerceReference{}
	source.LayoutReferenceID, source.ReferenceMode = "", "product"
	source.DirectionsTaskID, source.PlanningTaskID, source.CreativeRecommendationID, source.CreativeDirectionID = "", "", "", ""
	source.ProductionGroups, source.CloneOptions, source.TypeOptions = nil, nil, nil
	source.clearSkillSelection()
	source.Platform, source.Language, source.ImageType, source.Count = strings.TrimSpace(requested.Platform), language, requested.ImageType, requested.Count
	source.ImageModel, source.AgentModel = strings.TrimSpace(requested.ImageModel), strings.TrimSpace(requested.AgentModel)
	source.Ratio, source.Resolution = strings.TrimSpace(requested.Ratio), strings.TrimSpace(requested.Resolution)
	source.Instruction = strings.TrimSpace(requested.Instruction)
	if source.Style != requested.Style {
		source.StylePrompt = ""
	}
	source.Style = requested.Style
	source.ModelEnabled = source.ModelEnabled && source.ImageType != "white"
	source.NoText = requested.NoText || source.ImageType == "white"
	options := EcommerceCreativeOptions{}
	if source.CreativeOptions != nil {
		options = *source.CreativeOptions
	}
	options.TextMode = "auto"
	if source.NoText {
		options.TextMode = "none"
	}
	if options.CopyTone == "" {
		options.CopyTone = "professional"
	}
	if options.FontStyle == "" {
		options.FontStyle = "auto"
	}
	if options.ColorRhythm == "" {
		options.ColorRhythm = "unified"
	}
	if options.InformationDensity == "" {
		options.InformationDensity = "balanced"
	}
	if options.LayoutStyle == "" {
		options.LayoutStyle = "auto"
	}
	source.CreativeOptions = &options
	return source, nil
}

func (s *Service) ClaimEcommercePlanningTarget(userID string, req EcommercePlanningTargetRequest) (*EcommercePlanningTargetView, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, err
	}
	if strings.TrimSpace(req.SourceProjectID) == "" || req.SourceRevision < 1 || strings.TrimSpace(req.RetryTaskID) != req.RetryTaskID {
		return nil, BadAuthRequest("请选择已保存的商品版本")
	}
	source, err := s.repo.EcommerceProject(userID, req.SourceProjectID)
	if err != nil {
		return nil, wrapEcommerceNotFound(err)
	}
	if source.Revision != req.SourceRevision {
		return nil, creationConflict("原商品已变更，请重新选择")
	}
	var original EcommerceDraft
	if json.Unmarshal([]byte(source.DraftJSON), &original) != nil {
		return nil, BadAuthRequest("原商品资料无法读取")
	}
	draft, err := ecommercePlanningVariant(original, req.Draft)
	if err != nil {
		return nil, err
	}
	save := SaveEcommerceProjectRequest{Draft: draft, HistoryMode: ecommerceHistoryModeRounds}
	if _, err = s.validateEcommerceDraft(userID, source.ID, &save); err != nil {
		return nil, err
	}
	canonical, err := json.Marshal(save.Draft)
	if err != nil {
		return nil, err
	}
	inputHash := creationHash([]any{"batch-planning-target-v1", userID, source.ID, source.Revision, source.ActiveRoundID, save.Draft})
	view := &EcommercePlanningTargetView{}
	err = s.repo.WithEcommercePlanningSource(userID, source.ID, source.Revision, inputHash, func(tx *repository.Repository, previous *model.EcommercePlanningTarget) error {
		attempt := 1
		if previous != nil {
			found, err := readEcommercePlanningTarget(tx, previous)
			if err != nil {
				return err
			}
			if req.RetryTaskID == "" || previous.RetryTaskID == req.RetryTaskID {
				view = found
				return nil
			}
			if req.RetryTaskID != found.TaskID {
				return creationConflict("该策划已有新版本，请先核对当前回执")
			}
			if err = checkEcommercePlanningRetry(tx, previous, req.RetryTaskID); err != nil {
				return err
			}
			attempt = previous.Attempt + 1
		} else if req.RetryTaskID != "" {
			return creationConflict("未找到此商品版本的原策划，不能重做")
		}
		p := &model.EcommerceProject{ID: newID(), UserID: userID, ActiveRoundID: newID(), Name: strings.TrimSpace(save.Draft.ProductName), Revision: 1, Status: "draft", DraftJSON: string(canonical), PlanJSON: "{}"}
		target := &model.EcommercePlanningTarget{ID: newID(), UserID: userID, SourceProjectID: source.ID, SourceRevision: source.Revision, InputHash: inputHash, Attempt: attempt, RetryTaskID: req.RetryTaskID, ProjectID: p.ID, ProjectRevision: p.Revision}
		if err := tx.InsertEcommercePlanningTarget(target, p); err != nil {
			return err
		}
		view.Project, view.Operation = p, target.ID
		return nil
	})
	if err != nil {
		return nil, creationError(err)
	}
	return view, nil
}

func readEcommercePlanningTarget(tx *repository.Repository, target *model.EcommercePlanningTarget) (*EcommercePlanningTargetView, error) {
	project, err := tx.EcommerceProject(target.UserID, target.ProjectID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, creationConflict("已认领的策划项目不存在，请检查原任务和费用")
	}
	if err != nil {
		return nil, err
	}
	queueID, err := tx.EcommercePlanningQueueID(target.UserID, target.ProjectID)
	if err != nil {
		return nil, err
	}
	view := &EcommercePlanningTargetView{Project: project, Operation: target.ID, QueueID: queueID}
	key := creationHash(target.ID)
	receipt, err := tx.EcommercePlanningReceipt(target.UserID, key, target.ProjectID, target.ProjectRevision)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		if project.Revision != target.ProjectRevision {
			return nil, creationConflict("目标项目已修改，请直接打开该项目核对")
		}
		return view, nil
	}
	if err != nil {
		return nil, err
	}
	if receipt.ProjectID != target.ProjectID || receipt.ProjectRevision != target.ProjectRevision || receipt.KeyHash != key || receipt.TaskID == "" {
		return nil, creationConflict("目标项目的原始策划回执不匹配")
	}
	view.TaskID = receipt.TaskID
	return view, nil
}

func checkEcommercePlanningRetry(tx *repository.Repository, target *model.EcommercePlanningTarget, taskID string) error {
	task, order, err := tx.EcommercePlanningRetryEvidence(target.UserID, target.ProjectID, taskID)
	if err != nil {
		return err
	}
	blocked := creationConflict("原策划未确认失败或费用仍待核对，请先查看原任务")
	if task.Status != model.TaskStatusFailed && task.Status != model.TaskStatusCancelled || task.Type != "canvas_text" ||
		task.ProviderCancelStatus == model.ProviderCancelStatusRequested || task.ProviderCancelStatus == model.ProviderCancelStatusUncertain ||
		task.ResultJSON != "" || task.TextDraft != "" || task.MediaRecoveryJSON != "" || isContentModerationFailure(task.Error) {
		return blocked
	}
	var input struct {
		Metadata struct {
			Source, Stage, EcommerceProjectID string
			EcommercePlanningAdmission        bool
		}
	}
	if json.Unmarshal([]byte(task.InputJSON), &input) != nil || input.Metadata.Source != "ecommerce-agent" || input.Metadata.Stage != "planning" ||
		input.Metadata.EcommerceProjectID != target.ProjectID || !input.Metadata.EcommercePlanningAdmission {
		return blocked
	}
	if order != nil {
		if order.Status != model.BillingStatusRefunded {
			return blocked
		}
		if task.StartedAt != nil {
			if err := authorizeRetryBillingRelease(tx, task, order); err != nil {
				if errors.Is(err, repository.ErrTaskBillingReview) {
					return blocked
				}
				return err
			}
			return nil
		}
	} else if task.AuthorizedChargeMicrocredits != 0 {
		return blocked
	}
	if task.ProviderCancelStatus == model.ProviderCancelStatusConfirmed {
		return nil
	}
	if task.ProviderRequestID != "" || task.MediaStage != "" || order != nil && order.ProviderRequestID != "" {
		return blocked
	}
	if task.StartedAt != nil {
		diag := taskExecutionDiagnostic(task)
		if diag == nil || diag.TaskSubmitted || diag.SubmissionOutcome != "not_submitted" {
			return blocked
		}
	}
	return nil
}
