package app

import (
	"encoding/json"
	"errors"
	"gorm.io/gorm"
	"time"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func (s *Service) ControlEcommerceQueue(userID, id string, req EcommerceQueueControlRequest) (*model.EcommerceQueue, error) {
	return s.controlEcommerceQueue(userID, id, req, nil)
}

func (s *Service) controlEcommerceQueue(userID, id string, req EcommerceQueueControlRequest, guard commerceProductionGuard) (*model.EcommerceQueue, error) {
	row, err := s.EcommerceQueue(userID, id)
	if err != nil {
		return nil, err
	}
	if req.Version < 1 || req.Version != row.Version {
		return nil, creationConflict("清单已更新，请刷新后再操作")
	}
	var changed []model.EcommerceQueueItem
	switch req.Action {
	case "pause":
		if row.Status != "running" {
			return nil, creationConflict("当前不能暂停派发")
		}
		row.Status, row.Message = "paused", "已暂停后续派发，已受理任务继续核对"
	case "cancel":
		if row.Status != "running" && row.Status != "paused" && row.Status != "quoted" {
			return nil, creationConflict("此清单当前不可取消")
		}
		row.Status, row.Message = "cancelled", "已取消后续提交，已受理的任务不会重新派发"
		for i := range row.Items {
			item := &row.Items[i]
			switch item.Status {
			case "pending":
				item.Status, item.Message, item.ActiveKey = "cancelled", "已取消未受理项", nil
				changed = append(changed, *item)
			case "queued", "running":
				row.Status, row.Message = "cancelling", "已停止新提交，正在核对已受理任务"
			}
		}
	case "resume", "approve_remaining":
		if req.Action == "resume" && row.Status != "paused" || req.Action == "approve_remaining" && (row.Status != "quoted" || req.MaxChargeMicrocredits == nil || *req.MaxChargeMicrocredits != row.MaxChargeMicrocredits) {
			return nil, creationConflict("状态或费用已变化，请核对最新报价")
		}
		if !row.ExpiresAt.After(time.Now()) {
			return nil, creationConflict("报价过期，请先重核剩余项")
		}
		row.Status, row.Message = "running", "费用已确认，等待继续"
	case "requote":
		if row.Status != "paused" && row.Status != "quoted" {
			return nil, creationConflict("请先暂停再核对剩余项")
		}
		row.ExpiresAt = time.Now().UTC().Add(10 * time.Minute)
		row.MaxChargeMicrocredits = row.UsedMicrocredits
		for i := range row.Items {
			item := &row.Items[i]
			if item.Status != "pending" {
				continue
			}
			input, e := s.queueSnapshot(*item)
			if e != nil {
				return nil, e
			}
			if e = s.prepareQueueItem(row, item, input, true); e != nil {
				return nil, e
			}
			if item.AmountMicrocredits < 0 || item.AmountMicrocredits > ecommerceBatchMaxAmount-row.MaxChargeMicrocredits {
				return nil, BadAuthRequest("剩余项费用超限")
			}
			row.MaxChargeMicrocredits += item.AmountMicrocredits
			changed = append(changed, *item)
		}
		if len(changed) == 0 {
			return nil, creationConflict("没有待派发的任务，请等待已受理项完成")
		}
		row.Status, row.Message = "quoted", "仅对未提交项重新报价，确认后才继续"
	case "retry_failed":
		return s.retryEcommerceQueue(row)
	default:
		return nil, BadAuthRequest("不支持的清单操作")
	}
	// Clear the old lease together with the version bump to fence stale workers.
	row.LeaseID, row.LeaseUntil, row.NextRunAt = "", time.Time{}, time.Now().UTC()
	if e := guard.write(s.repo, func(tx *repository.Repository) error { return tx.SaveEcommerceQueue(row, changed) }); e != nil {
		if errors.Is(e, repository.ErrEcommerceQueueConflict) {
			return nil, creationConflict("清单进度已更新，请刷新后重试")
		}
		return nil, e
	}
	return row, nil
}

// A retry is a new, unpaid quote. The prior task IDs, decisions and all
// successful results in the source queue remain unchanged.
func (s *Service) retryEcommerceQueue(row *model.EcommerceQueue) (*model.EcommerceQueue, error) {
	if row.Status != "failed" && row.Status != "partial" {
		return nil, creationConflict("仅能重做已核清的失败项")
	}
	operation := creationHash([]any{"ecommerce-retry", row.ID, row.Version})
	previous, err := s.repo.EcommerceQueueByKey(row.UserID, creationHash(operation))
	if err == nil {
		return previous, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	total := int64(0)
	req := EcommerceQueueRequest{Kind: row.Kind, Name: row.Name, IdempotencyKey: operation, MaxChargeMicrocredits: &total}
	for _, item := range row.Items {
		if item.Status != "failed" || item.TaskID == "" {
			continue
		}
		input, err := s.queueSnapshot(item)
		if err != nil {
			return nil, err
		}
		var amount int64
		if row.Kind == "quality" && input.Quality != nil {
			original, err := s.repo.EcommerceQueueReview(row.UserID, item.ProjectID, item.ReviewID)
			if err != nil {
				return nil, err
			}
			allowed, err := s.qualityRetryAllowed(original)
			if err != nil {
				return nil, err
			}
			if !allowed || original.TaskID != item.TaskID {
				return nil, creationConflict("检查费用或上游状态待核对")
			}
			target := input.Quality
			check, err := s.ecommerceInspection(row.UserID, item.ProjectID, target.EcommerceQualityRequest)
			if err != nil {
				return nil, err
			}
			if check.row == nil || check.key.EvidenceHash != original.EvidenceHash {
				return nil, creationConflict("原商品的检查依据已变化，请另行核对")
			}
			target.QuoteKey = ""
			next, err := s.QuoteEcommerceQuality(row.UserID, item.ProjectID, target.EcommerceQualityRequest)
			if err != nil {
				return nil, err
			}
			if next.Status != "quoted" || next.QuoteKey == "" || next.AmountMicrocredits == nil || next.ReviewID == item.ReviewID {
				return nil, creationConflict("已有新的检查记录，请重新读取")
			}
			target.QuoteKey, amount = next.QuoteKey, *next.AmountMicrocredits
		} else if row.Kind == "planning" && input.Planning != nil {
			previous, err := s.repo.EcommerceProject(row.UserID, item.ProjectID)
			if err != nil {
				return nil, wrapEcommerceNotFound(err)
			}
			var draft EcommerceDraft
			if previous.Revision != item.Revision || json.Unmarshal([]byte(previous.DraftJSON), &draft) != nil {
				return nil, creationConflict("原策划资料已更新，请重新核对")
			}
			target, err := s.ClaimEcommercePlanningTarget(row.UserID, EcommercePlanningTargetRequest{SourceProjectID: item.SourceProjectID, SourceRevision: item.SourceRevision, Draft: draft, RetryTaskID: item.TaskID})
			if err != nil {
				return nil, err
			}
			if target.TaskID != "" || target.Project == nil {
				return nil, creationConflict("该商品已受理新的策划，请查看原回执")
			}
			planning := input.Planning
			planning.Request.ProjectID = target.Project.ID
			planning.ProjectRevision = target.Project.Revision
			planning.IdempotencyKey = target.Operation
			meta, _ := planning.Request.Input["metadata"].(map[string]any)
			if meta == nil {
				return nil, creationConflict("策划快照不完整")
			}
			meta["ecommerceProjectId"] = target.Project.ID
			price, err := s.QuoteEcommercePlanning(row.UserID, planning.EcommercePlanningQuoteRequest)
			if err != nil {
				return nil, err
			}
			planning.QuoteKey, amount = price.QuoteKey, price.MaxChargeMicrocredits
			planning.MaxChargeMicrocredits = &amount
		} else {
			return nil, creationConflict("无法核实失败项的原始快照")
		}
		if amount < 0 || amount > ecommerceBatchMaxAmount-total {
			return nil, BadAuthRequest("失败项报价超限")
		}
		total += amount
		req.Items = append(req.Items, input)
	}
	if len(req.Items) == 0 {
		return nil, BadAuthRequest("没有可安全重做的失败项")
	}
	return s.newEcommerceQueue(row.UserID, req, true)
}
