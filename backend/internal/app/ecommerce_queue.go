package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"gorm.io/gorm"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type EcommerceQueueQualityInput struct {
	ProjectID string `json:"projectId"`
	EcommerceQualityRequest
}
type EcommerceQueueInput struct {
	Planning          *EcommercePlanningSubmitRequest `json:"planning,omitempty"`
	PlanningSignature string                          `json:"planningSignature,omitempty"`
	Quality           *EcommerceQueueQualityInput     `json:"quality,omitempty"`
}
type EcommerceQueueRequest struct {
	Kind                  string                `json:"kind"`
	Name                  string                `json:"name"`
	IdempotencyKey        string                `json:"idempotencyKey"`
	MaxChargeMicrocredits *int64                `json:"maxChargeMicrocredits"`
	Items                 []EcommerceQueueInput `json:"items"`
}
type EcommerceQueueControlRequest struct {
	Action                string `json:"action"`
	Version               int64  `json:"version"`
	MaxChargeMicrocredits *int64 `json:"maxChargeMicrocredits,omitempty"`
}

func (s *Service) EcommerceQueues(userID, kind string) ([]model.EcommerceQueue, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, err
	}
	if kind != "" && kind != "planning" && kind != "quality" {
		return nil, BadAuthRequest("请选择策划或图片质检")
	}
	return s.repo.EcommerceQueues(userID, kind)
}
func (s *Service) EcommerceQueue(userID, id string) (*model.EcommerceQueue, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, err
	}
	if strings.TrimSpace(id) == "" {
		return nil, BadAuthRequest("请选择生产清单")
	}
	row, err := s.repo.EcommerceQueue(userID, id)
	return row, wrapEcommerceNotFound(err)
}

func (s *Service) queueReplay(userID, key, digest string) (*model.EcommerceQueue, error) {
	row, err := s.repo.EcommerceQueueByKey(userID, key)
	if err == nil {
		if row.InputHash != digest {
			return nil, creationConflict("操作号已用于其他清单，请重新核对")
		}
		return row, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	row, err = s.repo.EcommerceQueueByInput(userID, digest)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if row.Status == "cancelled" {
		return nil, nil
	}
	return row, nil
}
func (s *Service) CreateEcommerceQueue(userID string, req EcommerceQueueRequest) (*model.EcommerceQueue, error) {
	return s.newEcommerceQueue(userID, req, false)
}

// Existing task APIs recheck prices and model capabilities before each payment.
// The user authorizes the exact set of quotes, never an open-ended retry.
func (s *Service) newEcommerceQueue(userID string, req EcommerceQueueRequest, quoteOnly bool) (*model.EcommerceQueue, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, err
	}
	req.Name = strings.TrimSpace(req.Name)
	if strings.TrimSpace(req.IdempotencyKey) == "" || len(req.IdempotencyKey) > 160 || req.Name == "" || utf8.RuneCountInString(req.Name) > 120 ||
		(req.Kind != "planning" && req.Kind != "quality") || len(req.Items) == 0 || len(req.Items) > 500 || (req.Kind == "planning" && len(req.Items) > 100) ||
		req.MaxChargeMicrocredits == nil || *req.MaxChargeMicrocredits < 0 || *req.MaxChargeMicrocredits > ecommerceBatchMaxAmount {
		return nil, BadAuthRequest("请核对清单名称、操作号、批准费用及数量（策划最多 100，质检最多 500）")
	}
	raw, err := json.Marshal(req.Items)
	if err != nil || len(raw) > 16<<20 {
		return nil, BadAuthRequest("清单内容过多，请分批确认")
	}
	parts := make([]string, len(req.Items))
	for i := range req.Items {
		parts[i] = creationHash(req.Items[i])
	}
	slices.Sort(parts)
	digest := creationHash([]any{req.Kind, parts, *req.MaxChargeMicrocredits, quoteOnly})
	key := creationHash(req.IdempotencyKey)
	if previous, e := s.queueReplay(userID, key, digest); e != nil || previous != nil {
		return previous, e
	}
	now := time.Now().UTC()
	row := &model.EcommerceQueue{ID: newID(), UserID: userID, KeyHash: key, InputHash: digest, Name: req.Name, Kind: req.Kind, Version: 1, Status: "running", Message: "费用已确认，等待后台派发", NextRunAt: now, ExpiresAt: now.Add(10 * time.Minute)}
	if quoteOnly {
		row.Status, row.Message = "quoted", "待提交项已核价，请确认后开始"
	}
	seen := map[string]bool{}
	for i, input := range req.Items {
		item := model.EcommerceQueueItem{ID: newID(), QueueID: row.ID, UserID: userID, Ordinal: i, Status: "pending"}
		if err = s.prepareQueueItem(row, &item, input, false); err != nil {
			if prior, e := s.queueReplay(userID, key, digest); e != nil || prior != nil {
				return prior, e
			}
			return nil, err
		}
		if seen[*item.ActiveKey] {
			return nil, BadAuthRequest(fmt.Sprintf("第 %d 项重复，请核对清单", i+1))
		}
		seen[*item.ActiveKey] = true
		if item.AmountMicrocredits < 0 || item.AmountMicrocredits > ecommerceBatchMaxAmount-row.MaxChargeMicrocredits {
			return nil, BadAuthRequest("总费用超出可用范围")
		}
		row.MaxChargeMicrocredits += item.AmountMicrocredits
		row.Items = append(row.Items, item)
	}
	if row.MaxChargeMicrocredits != *req.MaxChargeMicrocredits || !row.ExpiresAt.After(time.Now()) {
		return nil, creationConflict("费用或有效期已变化，请重新询价")
	}
	err = s.repo.CreateEcommerceQueue(row)
	if err != nil {
		if previous, e := s.queueReplay(userID, key, digest); e != nil || previous != nil {
			return previous, e
		}
		if errors.Is(err, repository.ErrEcommerceQueueConflict) {
			return nil, creationConflict("项目已修改或其他清单已受理相同项目，请查阅队列")
		}
		return nil, err
	}
	return row, nil
}

// Never return the input to the browser through status endpoints. Encrypt the
// private checkpoint with the existing service key, including draft copy.
func (s *Service) prepareQueueItem(row *model.EcommerceQueue, item *model.EcommerceQueueItem, input EcommerceQueueInput, requote bool) error {
	owner := row.UserID
	var active string
	switch row.Kind {
	case "planning":
		req := input.Planning
		if req == nil || input.Quality != nil || len(input.PlanningSignature) > 128000 || !strings.HasPrefix(input.PlanningSignature, "{") || !json.Valid([]byte(input.PlanningSignature)) {
			return BadAuthRequest("请提供策划快照和已核对的项目")
		}
		project, err := s.ecommercePlanningProject(owner, req.EcommercePlanningQuoteRequest)
		if err != nil {
			return err
		}
		target, err := s.repo.EcommercePlanningTarget(owner, project.ID)
		if err != nil {
			return wrapEcommerceNotFound(err)
		}
		if req.IdempotencyKey != target.ID || target.ProjectRevision != project.Revision || req.ProjectRevision != project.Revision || target.SourceProjectID == project.ID {
			return creationConflict("策划目标或商品版本已变化，请重新选择")
		}
		if _, e := s.repo.EcommercePlanningReceipt(owner, creationHash(target.ID), project.ID, target.ProjectRevision); e == nil {
			return creationConflict("已有策划任务，请恢复原回执")
		} else if !errors.Is(e, gorm.ErrRecordNotFound) {
			return e
		}
		if requote {
			price, e := s.QuoteEcommercePlanning(owner, req.EcommercePlanningQuoteRequest)
			if e != nil {
				return e
			}
			req.QuoteKey, req.MaxChargeMicrocredits = price.QuoteKey, &price.MaxChargeMicrocredits
		} else {
			if req.MaxChargeMicrocredits == nil || *req.MaxChargeMicrocredits < 0 || *req.MaxChargeMicrocredits > ecommerceBatchMaxAmount || req.QuoteKey == "" {
				return BadAuthRequest("策划费用未确认")
			}
			prepared, e := s.prepareEcommercePlanningAdmission(owner, project, req.EcommercePlanningQuoteRequest, req.MaxChargeMicrocredits)
			if e != nil {
				return e
			}
			if req.QuoteKey != prepared.quote.QuoteKey {
				return creationConflict("策划配置或报价已变化，请重新询价")
			}
		}
		item.ProjectID, item.Revision, item.ProjectName = project.ID, project.Revision, project.Name
		// Distinguish variants in the queue after a different device reconnects.
		// Use only the saved planning variant, never the client's project label.
		var variant EcommerceDraft
		if json.Unmarshal([]byte(project.DraftJSON), &variant) != nil || variant.Language == "" {
			return creationConflict("无法核对策划目标的语言，请重新读取商品")
		}
		label := variant.Language
		if variant.ImageType == "sku" && len(variant.Skus) == 1 {
			label += " · " + truncateRunes(variant.Skus[0].Name, 48)
		}
		item.ProjectName = label + " · " + truncateRunes(project.Name, 157-utf8.RuneCountInString(label))
		item.SourceProjectID, item.SourceRevision = target.SourceProjectID, target.SourceRevision
		item.AmountMicrocredits = *req.MaxChargeMicrocredits
		active = creationHash([]string{"planning", target.ID})
	case "quality":
		target := input.Quality
		if target == nil || input.Planning != nil || input.PlanningSignature != "" || target.ProjectID == "" || target.Decision != "" || target.Note != "" || target.ReviewID != "" {
			return BadAuthRequest("请核对质检清单")
		}
		if target.Mode == "" {
			target.Mode = "standard"
		}
		project, err := s.repo.EcommerceProject(owner, target.ProjectID)
		if err != nil {
			return wrapEcommerceNotFound(err)
		}
		var view *EcommerceQualityView
		if requote {
			target.QuoteKey = ""
			view, err = s.QuoteEcommerceQuality(owner, target.ProjectID, target.EcommerceQualityRequest)
			if err == nil {
				target.QuoteKey = view.QuoteKey
			}
		} else {
			view, err = s.EcommerceQualityStatus(owner, target.ProjectID, target.EcommerceQualityRequest)
		}
		if err != nil {
			return err
		}
		if view.Status != "quoted" || view.ReviewID == "" || target.QuoteKey == "" || view.QuoteKey != target.QuoteKey || view.TaskID != "" || view.AmountMicrocredits == nil || view.ExpiresAt == nil || !view.ExpiresAt.After(time.Now()) {
			return creationConflict("图片检查已受理或报价已失效，请刷新进度")
		}
		if view.ExpiresAt.Before(row.ExpiresAt) {
			row.ExpiresAt = view.ExpiresAt.UTC()
		}
		item.AmountMicrocredits = *view.AmountMicrocredits
		item.ProjectID, item.Revision, item.ProjectName = project.ID, project.Revision, project.Name
		item.ReviewID, item.ImageID, item.RoundID = view.ReviewID, target.ImageID, target.RoundID
		item.SourceTaskID, item.OutputIndex, item.DeliverableID, item.Mode = target.TaskID, target.OutputIndex, target.DeliverableID, target.Mode
		active = creationHash([]string{"quality", view.ReviewID})
	default:
		return BadAuthRequest("清单类型无效")
	}
	item.ActiveKey = &active
	raw, err := json.Marshal(input)
	if err != nil {
		return err
	}
	item.RequestSnapshot, err = s.encryptSettingSecret(string(raw))
	return err
}

func (s *Service) queueSnapshot(item model.EcommerceQueueItem) (EcommerceQueueInput, error) {
	var input EcommerceQueueInput
	raw, err := s.decryptSettingSecret(item.RequestSnapshot)
	if err != nil || !strings.HasPrefix(item.RequestSnapshot, encryptedSettingPrefix) || json.Unmarshal([]byte(raw), &input) != nil || (input.Planning == nil) == (input.Quality == nil) {
		return input, creationConflict("无法核验队列快照，请核对原任务")
	}
	return input, nil
}
