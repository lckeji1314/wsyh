package app

import (
	"context"
	"encoding/json"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Quote is the only operation that authorizes a fresh attempt. Looking up a
// completed, running or ambiguous inspection cannot enqueue another one.
func (s *Service) QuoteEcommerceQuality(userID, projectID string, req EcommerceQualityRequest) (*EcommerceQualityView, error) {
	check, err := s.ecommerceInspection(userID, projectID, req)
	if err != nil {
		return nil, err
	}
	previous := check.row
	if previous != nil && previous.TaskID != "" {
		if req.agentCheck {
			return s.ecommerceQualityView(check)
		}
		retry, err := s.qualityRetryAllowed(previous)
		if err != nil {
			return nil, err
		}
		if !retry {
			view, err := s.ecommerceQualityView(check)
			if err == nil && (view.Status == "failed" || view.Status == "cancelled") {
				view.Message = "上次检查的上游回执或费用尚需核对，暂不重复提交"
			}
			return view, err
		}
	}
	proposal, err := s.prepareEcommerceQuality(check)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	next := check.key
	next.ID, next.Attempt, next.Decision = newID(), 1, "pending"
	next.Unavailable = proposal.unavailable
	if proposal.task != nil {
		expiration := now.Add(10 * time.Minute)
		next.ExpiresAt, next.QuoteKey, next.QuoteHash = &expiration, newID(), proposal.hash
		next.Model = proposal.task.Model
		if proposal.order != nil {
			next.AmountMicrocredits = proposal.order.AmountMicrocredits
			next.Estimated = proposal.order.BillingMode == "token"
		}
	}
	err = s.mutateEcommerceQuality(check, func(tx *repository.Repository, current *model.EcommerceQualityReview) error {
		if current != nil {
			if current.SelectionRevision == next.SelectionRevision && current.QuoteHash == next.QuoteHash && current.Unavailable == next.Unavailable && current.TaskID == "" &&
				(current.Unavailable != "" || (current.ExpiresAt != nil && current.ExpiresAt.After(now))) {
				check.row = current
				return nil
			}
			if previous == nil || previous.ID != current.ID || previous.TaskID != current.TaskID || !previous.UpdatedAt.Equal(current.UpdatedAt) {
				check.row = current
				return nil
			}
			if current.Fingerprint == next.Fingerprint {
				if current.TaskID == "" && current.DecidedAt == nil {
					next.ID, next.Attempt, next.CreatedAt = current.ID, current.Attempt, current.CreatedAt
					check.row = &next
					return tx.UpdateEcommerceQualityReview(current, &next)
				}
				next.Attempt = current.Attempt + 1
			}
		} else if previous != nil {
			return repository.ErrEcommerceRoundConflict
		}
		check.row = &next
		return tx.InsertEcommerceQualityReview(&next)
	})
	if err != nil {
		return nil, err
	}
	return s.ecommerceQualityView(check)
}

func (s *Service) SubmitEcommerceQuality(userID, projectID string, req EcommerceQualityRequest) (*EcommerceQualityView, error) {
	if req.QuoteKey == "" {
		return nil, BadAuthRequest("请先核对本次检查报价")
	}
	check, err := s.ecommerceInspection(userID, projectID, req)
	if err != nil {
		return nil, err
	}
	row := check.row
	if row == nil || row.QuoteKey != req.QuoteKey {
		return nil, creationConflict("检查依据或报价已变化，请重新报价")
	}
	if row.TaskID != "" {
		return s.ecommerceQualityView(check)
	}
	if row.SelectionRevision != check.key.SelectionRevision || row.ExpiresAt == nil || !row.ExpiresAt.After(time.Now()) {
		return nil, creationConflict("报价已过期，请重新核价")
	}
	proposal, err := s.prepareEcommerceQuality(check)
	if err != nil {
		// A concurrent submission may already have filled the user's active
		// task slot. Recover its receipt instead of suggesting another call.
		if latest, lookupErr := s.ecommerceInspection(userID, projectID, req); lookupErr == nil &&
			latest.row != nil && latest.row.ID == row.ID && latest.row.QuoteKey == req.QuoteKey && latest.row.TaskID != "" {
			return s.ecommerceQualityView(latest)
		}
		return nil, err
	}
	if proposal.task == nil || proposal.hash != row.QuoteHash || row.Fingerprint != check.key.Fingerprint {
		return nil, creationConflict("商品资料、识图模型或报价已变化，请重新确认")
	}
	task, order := proposal.task, proposal.order
	task.SubmissionHash = row.EvidenceHash
	if order != nil {
		if order.AmountMicrocredits != row.AmountMicrocredits {
			return nil, creationConflict("费用已变动，请重新报价")
		}
		order.ChargeLimitSet, order.ChargeLimitMicrocredits = true, row.AmountMicrocredits
		task.BillingOrderID, task.AuthorizedChargeMicrocredits = order.ID, row.AmountMicrocredits
	}
	var input map[string]any
	if err = json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return nil, err
	}
	// 质检结束前商品、款式或采用版本可能已变更。保留本次已核对的图片顺序与角色，
	// 只在执行端用于判读报告，不向后续任务或模型传递商品快照。
	input["ecommerceInspection"] = ecommerceInspectionReceipt{ReviewID: row.ID, SkuID: check.source.SkuID, Inputs: check.source.Inputs}
	if err = s.protectTaskSecrets(input); err != nil {
		return nil, err
	}
	raw, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	task.InputJSON = string(raw)
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	created := false
	s.storageMu.Lock()
	err = s.mutateEcommerceQuality(check, func(tx *repository.Repository, current *model.EcommerceQualityReview) error {
		if current == nil || current.ID != row.ID || current.QuoteKey != req.QuoteKey || current.QuoteHash != proposal.hash {
			return repository.ErrEcommerceRoundConflict
		}
		if current.TaskID != "" {
			check.row = current
			return nil
		}
		if current.SelectionRevision != check.key.SelectionRevision || current.ExpiresAt == nil || !current.ExpiresAt.After(time.Now()) {
			return creationConflict("报价已过期，请重新核价")
		}
		if err := checkCreationPriceSignature(tx, task, proposal.signature); err != nil {
			return err
		}
		// Task-less authorizations only. Receipt replay and status requests do
		// not consume a slot. The queue scheduler already checks this limit.
		if req.queueAdmission == nil {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			allowed, err := s.AllowRequest(ctx, "tasks:"+userID, policy.Request.TaskCreatePerMinute, time.Minute)
			if err != nil {
				return err
			}
			if !allowed {
				return RateLimited("本分钟的检查任务提交次数已达上限，请稍后重试")
			}
		}
		if req.agentAdmission != nil {
			if err := req.agentAdmission(tx, task, order); err != nil {
				return err
			}
		}
		next := *current
		next.TaskID = task.ID
		if err := tx.UpdateEcommerceQualityReview(current, &next); err != nil {
			return err
		}
		if err := createTaskWithStorageQuotaRepository(tx, task, order, policy); err != nil {
			return err
		}
		if req.queueAdmission != nil {
			if err := req.queueAdmission(tx, task.ID); err != nil {
				return err
			}
		}
		check.row, created = &next, true
		return nil
	})
	if err == nil && created {
		s.recordTaskStorageDeltaLocked(userID, 1, int64(len(task.Prompt)+len(task.InputJSON)+len(task.Error)))
	}
	s.storageMu.Unlock()
	if err != nil {
		return nil, err
	}
	if created {
		s.wakeTaskDispatcher()
		s.recordActivity(userID, "task", 1)
	}
	return s.ecommerceQualityView(check)
}
