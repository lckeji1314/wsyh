package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// 仅推进控制记录，实际生成由既有任务 worker 接管。账号和渠道限额仍由公共准入层控制。
func (s *Service) startEcommerceBatchScheduler() {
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
				rows, err := s.repo.DueEcommerceBatches(time.Now().UTC(), 12)
				if err != nil {
					slog.Warn("ecommerce batch scan failed", "error", err)
					continue
				}
				for i := range rows {
					if s.IsDraining() || ctx.Err() != nil {
						break
					}
					if err := s.tickEcommerceBatch(ctx, &rows[i]); err != nil && !errors.Is(err, repository.ErrEcommerceBatchConflict) {
						slog.Warn("ecommerce batch advance failed", "batch", rows[i].ID, "error", err)
					}
				}
			}
		}
	})
}

func (s *Service) tickEcommerceBatch(ctx context.Context, candidate *model.EcommerceBatch) error {
	now := time.Now().UTC()
	ok, err := s.repo.ClaimEcommerceBatch(candidate, newID(), now, now.Add(2*time.Minute))
	if err != nil || !ok {
		return err
	}
	delay := time.Second
	defer func() {
		if e := s.repo.ReleaseEcommerceBatch(candidate, time.Now().UTC().Add(delay)); e != nil {
			slog.Warn("ecommerce batch lease release failed", "batch", candidate.ID, "error", e)
		}
	}()
	row, err := s.repo.EcommerceBatch(candidate.UserID, candidate.ID)
	if err != nil {
		return err
	}
	if row.Version != candidate.Version || row.LeaseID != candidate.LeaseID {
		return repository.ErrEcommerceBatchConflict
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return err
	}
	active, err := s.repo.ActiveTaskCountForUser(row.UserID)
	if err != nil {
		return err
	}
	slots := max(0, min(4, policy.Task.ActiveTaskLimit-int(active)))
	return advanceEcommerceBatch(row, slots, ecommerceBatchOps{
		Save: s.repo.SaveEcommerceBatch,
		Observe: func(item *model.EcommerceBatchItem) error {
			return s.observeEcommerceBatchItem(item, row.Status == "cancelling")
		},
		Submit: func(row *model.EcommerceBatch, index int) error {
			if ctx.Err() != nil || s.IsDraining() {
				return repository.ErrActiveTaskLimit
			}
			key := "tasks:" + row.UserID
			allowed, e := s.AllowRequest(ctx, key, policy.Request.TaskCreatePerMinute, time.Minute)
			if e != nil {
				return e
			}
			if !allowed {
				delay = max(time.Second, s.RequestRetryAfter(ctx, key, time.Minute))
				return repository.ErrActiveTaskLimit
			}
			e = s.enqueueEcommerceBatchImage(row, index, policy)
			if e == nil || errors.Is(e, repository.ErrActiveTaskLimit) {
				return e
			}
			var pool *repository.InsufficientPoolCreditsError
			switch {
			case errors.Is(e, repository.ErrInsufficientCredits), errors.As(e, &pool):
				row.Status, row.Message = "paused", "可用积分不足，已暂停后续制作。补充后可以继续"
			case errors.Is(e, repository.ErrEcommerceBatchConflict), errors.Is(e, gorm.ErrRecordNotFound):
				row.Status, row.Message = "paused", "商品、图位或批次已变化，请核对保存版本"
			default:
				row.Status, row.Message = "paused", videoSeriesStageError(e, "无法安全提交，请核对模型、资源和报价")
			}
			item := &row.Items[index]
			item.Message = row.Message
			return s.repo.SaveEcommerceBatch(row, []model.EcommerceBatchItem{*item})
		},
	})
}

func ecommerceBatchTaskForItem(repo *repository.Repository, item *model.EcommerceBatchItem) (*model.Task, error) {
	task, err := repo.TaskForUser(item.UserID, item.TaskID)
	if err != nil {
		return nil, err
	}
	if task.Type != "canvas_image" || task.ProjectID != item.ProjectID || task.UserID != item.UserID {
		return nil, repository.ErrEcommerceBatchConflict
	}
	return task, nil
}

func (s *Service) observeEcommerceBatchItem(item *model.EcommerceBatchItem, cancelling bool) error {
	task, err := ecommerceBatchTaskForItem(s.repo, item)
	if errors.Is(err, gorm.ErrRecordNotFound) || errors.Is(err, repository.ErrEcommerceBatchConflict) {
		item.Status, item.Message = "blocked", "原任务不存在或归属已变化，请人工核对"
		return nil
	}
	if err != nil {
		return err
	}
	if cancelling && (task.Status == model.TaskStatusQueued || task.Status == model.TaskStatusRunning) && !taskUpstreamSubmitted(task) {
		if _, err := s.CancelTask(context.Background(), item.UserID, item.TaskID); err != nil {
			// worker 可能已经接管，回读持久状态。
			item.Message = "取消结果尚未确认，正在核对原任务"
		}
		task, err = ecommerceBatchTaskForItem(s.repo, item)
		if err != nil {
			return err
		}
	}
	switch task.Status {
	case model.TaskStatusQueued:
		item.Status, item.Message = "queued", "已入队"
	case model.TaskStatusRunning:
		item.Status, item.Message = "running", "正在制作"
		if cancelling {
			item.Message = "已提交上游，等待原任务完成"
		}
	case model.TaskStatusSucceeded:
		resourceID, e := s.ecommerceSavedImage(task)
		if e != nil {
			item.Status, item.Message = "blocked", "生成已完成，原图尚不可用。请核对保存结果"
			return nil
		}
		item.ResourceID, item.Status, item.Message = resourceID, "succeeded", "已保存"
	case model.TaskStatusFailed, model.TaskStatusCancelled:
		if task.MediaRecoveryJSON != "" {
			item.Status, item.Message = "blocked", "作品已生成，请在任务中心恢复保存后重新核对，不要重做"
			return nil
		}
		retryable, e := mcpWorkRetryable(s.repo, task)
		if e != nil {
			return e
		}
		switch {
		case !retryable || task.ResultJSON != "":
			item.Status, item.Message = "blocked", "上次执行或费用尚未核清，请先核对原任务"
		case task.Status == model.TaskStatusCancelled:
			item.Status, item.Message = "cancelled", "已取消"
		case isContentModerationFailure(task.Error):
			item.Status, item.Message = "blocked", "内容审核未通过，请调整方案后重新制作"
		default:
			item.Status, item.Message = "failed", "生成失败，可核对后重试"
			if task.Error != "" {
				item.Message = truncateRunes(mcpEcommerceText(task.Error), 260)
			}
		}
	default:
		item.Status, item.Message = "running", "正在核对上游回执"
	}
	return nil
}

func verifyEcommerceBatchFailure(tx *repository.Repository, item *model.EcommerceBatchItem) error {
	prior, err := ecommerceBatchTaskForItem(tx, item)
	if err != nil {
		return err
	}
	retryable, err := mcpWorkRetryable(tx, prior)
	if err != nil {
		return err
	}
	if !retryable || prior.Status != model.TaskStatusFailed || prior.ResultJSON != "" || isContentModerationFailure(prior.Error) {
		return creationConflict("原任务已变化或费用未核清，请先核对执行结果")
	}
	return nil
}

// 版本、价格、项目图位、任务、计费和进度回执在同一事务提交。
func (s *Service) enqueueEcommerceBatchImage(row *model.EcommerceBatch, index int, policy RuntimePolicySetting) error {
	item := row.Items[index]
	var req WorkbenchTaskInput
	if item.UserID != row.UserID || item.BatchID != row.ID || json.Unmarshal([]byte(item.RequestJSON), &req) != nil || req.EcommerceProjectID != item.ProjectID {
		return repository.ErrEcommerceBatchConflict
	}
	task, order, binding, err := s.prepareEcommerceBatchImage(row.UserID, row.ID, item.ID, req, &item.AmountMicrocredits)
	if err != nil {
		return err
	}
	if task.ID == "" || task.UserID != row.UserID || task.ProjectID != item.ProjectID || task.Status != model.TaskStatusQueued ||
		task.AuthorizedChargeMicrocredits != item.AmountMicrocredits || binding == "" || item.Binding != binding {
		return creationConflict("模型线路、规格或价格已变化，请重新核价")
	}
	var input map[string]any
	if err = json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return err
	}
	config, _ := input["config"].(map[string]any)
	next := *row
	next.Items = slices.Clone(row.Items)
	changed, err := bindEcommerceBatchTask(&next, index, task.ID)
	if err != nil {
		return err
	}
	s.storageMu.Lock()
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		if item.TaskID != "" {
			if e := verifyEcommerceBatchFailure(tx, &item); e != nil {
				return e
			}
		}
		if e := requireStoredFileCapacityWhileLocked(tx, task.UserID, task.Type, policy); e != nil {
			return e
		}
		signature, e := tx.CreationPriceSignature(task, stringValue(config["channelId"]), stringValue(config["model"]))
		if e != nil {
			return e
		}
		if ecommerceBatchBinding(task, order, signature) != item.Binding {
			return creationConflict("报价已更新，请重新确认")
		}
		if e = tx.BindEcommerceBatchImage(item.UserID, item.ProjectID, item.RoundID, item.ImageID, item.TaskID, task.ID, item.Revision); e != nil {
			return e
		}
		if e = s.bindProductionTask(tx, task, order, "ecommerce", row.ID); e != nil {
			return e
		}
		if e = createTaskWithStorageQuotaRepository(tx, task, order, policy); e != nil {
			return e
		}
		return tx.SaveEcommerceBatch(&next, changed)
	})
	s.storageMu.Unlock()
	if err != nil {
		return err
	}
	*row = next
	s.recordActivity(row.UserID, "task", 1)
	s.wakeTaskDispatcher()
	return nil
}
