package app

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Only the coordinator lives here. Task execution, cancellation evidence,
// admission checks and charge reservations belong to the existing services.
func (s *Service) startEcommerceQueueScheduler() {
	s.runWorkerLoop(func(ctx context.Context) {
		ticker := time.NewTicker(2 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if s.IsDraining() {
					continue
				}
				rows, err := s.repo.DueEcommerceQueues(time.Now())
				if err != nil {
					slog.Warn("commerce queue scan failed")
					continue
				}
				for i := range rows {
					if ctx.Err() != nil || s.IsDraining() {
						return
					}
					if e := s.tickEcommerceQueue(ctx, &rows[i]); e != nil && !errors.Is(e, repository.ErrEcommerceQueueConflict) {
						slog.Warn("commerce queue deferred", "id", rows[i].ID)
					}
				}
			}
		}
	})
}

func (s *Service) tickEcommerceQueue(ctx context.Context, candidate *model.EcommerceQueue) error {
	token := newID()
	acquired, err := s.repo.LeaseEcommerceQueue(candidate, token, time.Now())
	if err != nil || !acquired {
		return err
	}
	delay := time.Second
	defer func() {
		if e := s.repo.ReleaseEcommerceQueue(candidate.UserID, candidate.ID, token, time.Now().Add(delay)); e != nil {
			slog.Warn("commerce queue lease release deferred", "id", candidate.ID)
		}
	}()
	row, err := s.repo.EcommerceQueue(candidate.UserID, candidate.ID)
	if err != nil {
		return err
	}
	if row.LeaseID != token || row.Version != candidate.Version {
		return repository.ErrEcommerceQueueConflict
	}
	var changed []model.EcommerceQueueItem
	active, pending, successes := 0, 0, 0
	for i := range row.Items {
		item := &row.Items[i]
		if ctx.Err() != nil {
			return ctx.Err()
		}
		switch item.Status {
		case "queued", "running":
			before := item.Status
			if err = s.observeQueueItem(row, item); err != nil {
				return err
			}
			if item.Status != before {
				changed = append(changed, *item)
			}
		case "pending":
			if row.Status == "cancelling" {
				item.Status, item.Message, item.ActiveKey = "cancelled", "已取消未提交项", nil
				changed = append(changed, *item)
			}
		}
		switch item.Status {
		case "queued", "running":
			active++
		case "pending":
			pending++
		case "succeeded":
			successes++
		}
	}
	if active == 0 && pending == 0 {
		switch {
		case row.Status == "cancelling":
			row.Status, row.Message = "cancelled", "后续提交已取消，已受理结果已保留"
		case successes == len(row.Items):
			row.Status, row.Message = "completed", "清单已完成"
		case successes > 0:
			row.Status, row.Message = "partial", "部分完成，请核对未完成项"
		default:
			row.Status, row.Message = "failed", "无成功项，请核对原任务与费用"
		}
		return s.repo.SaveEcommerceQueue(row, changed)
	}
	if len(changed) > 0 {
		if err := s.repo.SaveEcommerceQueue(row, changed); err != nil {
			return err
		}
	}
	if row.Status != "running" || pending == 0 || active >= 2 {
		return nil
	}
	pause := func(message string) error {
		row.Status, row.Message = "paused", message
		return s.repo.SaveEcommerceQueue(row, nil)
	}
	if !row.ExpiresAt.After(time.Now()) {
		return pause("报价已过期，请为剩余项重新核价并确认")
	}
	if err = s.ecommerceBatchAccess(row.UserID); err != nil {
		return pause("电商功能不可用，请确认权限后继续")
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return err
	}
	occupied, err := s.repo.ActiveTaskCountForUser(row.UserID)
	if err != nil {
		return err
	}
	slots := min(2-active, policy.Task.ActiveTaskLimit-int(occupied))
	for i := range row.Items {
		if slots <= 0 || ctx.Err() != nil || s.IsDraining() {
			return nil
		}
		if row.Items[i].Status != "pending" {
			continue
		}
		if !row.ExpiresAt.After(time.Now()) {
			return pause("报价已过期，请为剩余项重新核价并确认")
		}
		key := "tasks:" + row.UserID
		allowed, e := s.AllowRequest(ctx, key, policy.Request.TaskCreatePerMinute, time.Minute)
		if e != nil {
			return e
		}
		if !allowed {
			delay = max(time.Second, s.RequestRetryAfter(ctx, key, time.Minute))
			return nil
		}
		if e = s.dispatchQueueItem(row, i); e != nil {
			if errors.Is(e, repository.ErrEcommerceQueueConflict) {
				return e
			}
			var admission *AppError
			if errors.As(e, &admission) && admission.Status == 429 {
				return nil
			}
			return pause("任务尚未受理，请核对版本、模型、额度和报价后继续")
		}
		slots--
	}
	return nil
}

func (s *Service) observeQueueItem(row *model.EcommerceQueue, item *model.EcommerceQueueItem) error {
	original := *item
	block := func(reason string) error {
		item.Status, item.Message, item.ActiveKey = "blocked", reason, nil
		return nil
	}
	task, err := s.repo.TaskForUser(row.UserID, original.TaskID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return block("原任务不存在，请核对回执，未重新提交")
	}
	if err != nil {
		return err
	}
	if task.ProjectID != original.ProjectID || task.Type != "canvas_text" || task.UserID != row.UserID {
		return block("原任务与商品不匹配，请核对回执")
	}
	switch task.Status {
	case model.TaskStatusSucceeded:
		if row.Kind == "planning" {
			snapshot, err := s.queueSnapshot(original)
			if err != nil || snapshot.Planning == nil {
				return block("无法读取原策划快照，请核对原任务")
			}
			if err = s.settleQueuedEcommercePlanning(row.UserID, original.ProjectID, original.Revision, task, snapshot.PlanningSignature); err != nil {
				var appErr *AppError
				if errors.As(err, &appErr) && appErr.Status >= 400 && appErr.Status < 500 {
					return block("已收到策划结果，项目或内容校验未通过，请核对原任务")
				}
				return err
			}
		} else {
			review, err := s.repo.EcommerceQueueReview(row.UserID, item.ProjectID, item.ReviewID)
			if err != nil || review.TaskID != task.ID || review.EvidenceHash != task.SubmissionHash || !isEcommerceQualityTask(task) {
				return block("检查回执已变化，请核对原任务")
			}
		}
		item.Status, item.Message, item.ActiveKey = "succeeded", "已保存结果", nil
	case model.TaskStatusCancelled, model.TaskStatusFailed:
		var canRetry bool
		if row.Kind == "quality" {
			review, e := s.repo.EcommerceQueueReview(row.UserID, item.ProjectID, item.ReviewID)
			if e != nil || review.TaskID != task.ID {
				return block("未取得原检查记录，请核对任务")
			}
			canRetry, err = s.qualityRetryAllowed(review)
		} else {
			target, e := s.repo.EcommercePlanningTarget(row.UserID, item.ProjectID)
			if e != nil {
				return block("未取得策划认领记录，请核对任务")
			}
			err = s.repo.Transaction(func(tx *repository.Repository) error { return checkEcommercePlanningRetry(tx, target, task.ID) })
			canRetry = err == nil
		}
		if err != nil || !canRetry {
			return block("原任务或费用待核对，不重复提交")
		}
		item.Status, item.Message, item.ActiveKey = "failed", "原任务已失败且费用已核清，可重新报价", nil
	case model.TaskStatusQueued:
		item.Status = "queued"
	default:
		item.Status, item.Message = "running", "等待原任务回执"
	}
	return nil
}

// The item receipt is part of the same transaction as the original admission.
// Replaying an already accepted operation binds its receipt without a new order.
func (s *Service) dispatchQueueItem(row *model.EcommerceQueue, index int) error {
	item := row.Items[index]
	if item.TaskID != "" || item.ActiveKey == nil || item.Status != "pending" || item.AmountMicrocredits < 0 || row.UsedMicrocredits < 0 || item.AmountMicrocredits > row.MaxChargeMicrocredits-row.UsedMicrocredits {
		return repository.ErrEcommerceQueueConflict
	}
	input, err := s.queueSnapshot(item)
	if err != nil {
		return err
	}
	next := *row
	next.UsedMicrocredits += item.AmountMicrocredits
	next.Message = "等待后台任务完成"
	bind := func(tx *repository.Repository, id string) error {
		if id == "" || !next.ExpiresAt.After(time.Now()) {
			return creationConflict("报价已过期，请重新确认")
		}
		item.TaskID, item.Status, item.Message = id, "queued", "已入队"
		return tx.SaveEcommerceQueue(&next, []model.EcommerceQueueItem{item})
	}
	var id string
	if row.Kind == "planning" && input.Planning != nil {
		if input.Planning.Request.ProjectID != item.ProjectID || input.Planning.MaxChargeMicrocredits == nil || *input.Planning.MaxChargeMicrocredits != item.AmountMicrocredits {
			return creationConflict("策划请求与清单不一致")
		}
		source, e := s.repo.EcommerceProject(row.UserID, item.SourceProjectID)
		if e != nil {
			return e
		}
		if source.Revision != item.SourceRevision {
			return creationConflict("原商品资料已变化")
		}
		task, e := s.submitEcommercePlanning(row.UserID, *input.Planning, bind, row.ID)
		if e != nil {
			return e
		}
		id = task.ID
	} else if row.Kind == "quality" && input.Quality != nil {
		target := input.Quality
		if target.ProjectID != item.ProjectID {
			return creationConflict("质检项目与清单不一致")
		}
		target.queueAdmission = bind
		target.agentAdmission = func(tx *repository.Repository, task *model.Task, order *model.BillingOrder) error {
			return s.bindProductionTask(tx, task, order, "ecommerce", row.ID)
		}
		view, e := s.SubmitEcommerceQuality(row.UserID, item.ProjectID, target.EcommerceQualityRequest)
		if e != nil {
			return e
		}
		if view.ReviewID != item.ReviewID {
			return creationConflict("检查报价与清单不一致")
		}
		id = view.TaskID
	} else {
		return creationConflict("无法确认队列类型")
	}
	if item.TaskID == "" {
		if err := bind(s.repo, id); err != nil {
			return err
		}
	}
	*row = next
	row.Items[index] = item
	return nil
}
