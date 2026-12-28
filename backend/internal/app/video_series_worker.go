package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func (s *Service) startVideoSeriesScheduler() {
	s.runWorkerLoop(func(ctx context.Context) {
		tick := time.NewTicker(2 * time.Second)
		cleanup := time.NewTicker(10 * time.Minute)
		defer tick.Stop()
		defer cleanup.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-cleanup.C:
				if err := s.repo.ExpireVideoSeriesQuotes(time.Now().UTC().Add(-videoSeriesQuoteTTL)); err != nil {
					slog.Warn("video series draft cleanup failed", "error", err)
				}
			case <-tick.C:
				if s.IsDraining() {
					continue
				}
				rows, err := s.repo.DueVideoSeries(time.Now().UTC(), 16)
				if err != nil {
					slog.Warn("video series load failed", "error", err)
					continue
				}
				for i := range rows {
					if ctx.Err() != nil || s.IsDraining() {
						break
					}
					if err := s.tickVideoSeries(&rows[i]); err != nil {
						slog.Warn("video series tick failed", "series", rows[i].ID, "error", err)
					}
				}
			}
		}
	})
}

func (s *Service) tickVideoSeries(row *model.VideoSeries) error {
	now := time.Now().UTC()
	ok, err := s.repo.ClaimVideoSeries(row, newID(), now, now.Add(3*time.Minute))
	if !ok || err != nil {
		return err
	}
	defer func() {
		if err := s.repo.ReleaseVideoSeries(row, time.Now().UTC().Add(time.Second)); err != nil {
			slog.Warn("video series release failed", "series", row.ID, "error", err)
		}
	}()
	v, err := videoSeriesView(row)
	if err != nil {
		return err
	}
	return s.advanceVideoSeries(row, v.Plan, &v.State)
}

func (s *Service) stopVideoSeries(row *model.VideoSeries, state *VideoSeriesState, reason string) error {
	state.Error = reason
	state.Stage = "制作已暂停"
	row.Status = "failed"
	return writeVideoSeries(s.repo, row, *state)
}

// 排队和运行都表示已有回执。成功但结果尚未落库时，保留原回执，绝不重新下单。
func (s *Service) videoSeriesResult(row *model.VideoSeries, id string, merge bool) (*model.Task, string, error) {
	task, err := s.repo.TaskForUser(row.UserID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, "", BadAuthRequest("未找到已提交的任务，请先核对制作记录")
	}
	if err != nil {
		return nil, "", err
	}
	if task.ProjectID != row.ProjectID || (merge && task.Type != model.TaskTypeTimelineRender) || (!merge && task.Type != "canvas_video") {
		return nil, "", BadAuthRequest("任务与长视频的来源不一致")
	}
	if task.Status != model.TaskStatusSucceeded {
		return task, "", nil
	}
	var resourceID string
	if merge {
		var out timelineRenderResult
		if json.Unmarshal([]byte(task.ResultJSON), &out) == nil {
			resourceID = out.ResourceID
		}
	} else {
		resourceID = mcpWorkResourceID(task)
	}
	if resourceID == "" {
		return nil, "", BadAuthRequest("任务已完成但没有可用的视频，请先核对该作品")
	}
	resource, err := s.repo.ResourceForUser(row.UserID, resourceID)
	if err != nil || resource.Status != model.ResourceStatusReady || resource.Kind != "video" {
		return nil, "", BadAuthRequest("视频结果尚未保存或已不可用，请先核对原任务")
	}
	return task, resourceID, nil
}

func (s *Service) reconcileSeriesRetry(row *model.VideoSeries, state *VideoSeriesState) error {
	for i := range state.Parts {
		part := &state.Parts[i]
		if part.Status == "done" || part.TaskID == "" {
			continue
		}
		task, id, err := s.videoSeriesResult(row, part.TaskID, false)
		if err != nil {
			return err
		}
		switch task.Status {
		case model.TaskStatusSucceeded:
			part.ResourceID, part.Status = id, "done"
		case model.TaskStatusFailed, model.TaskStatusCancelled:
			if task.MediaRecoveryJSON != "" {
				return BadAuthRequest("已有生成结果等待恢复保存，请先恢复该任务，避免重复生成")
			}
			retryable, err := mcpWorkRetryable(s.repo, task)
			if err != nil {
				return err
			}
			if !retryable {
				return BadAuthRequest("上次提交仍可找回结果或费用尚未核清，请先核对任务，避免重复生成")
			}
			part.TaskID = ""
		default:
			return BadAuthRequest("已提交的片段仍在生成，请等待完成后再继续")
		}
	}
	if state.MergeTaskID != "" {
		task, _, err := s.videoSeriesResult(row, state.MergeTaskID, true)
		if err != nil {
			return err
		}
		switch task.Status {
		case model.TaskStatusSucceeded:
			// 继续后只需同步合成回执。
		case model.TaskStatusFailed, model.TaskStatusCancelled:
			state.MergeTaskID = ""
		default:
			return BadAuthRequest("原合成任务还在执行，请稍后继续")
		}
	}
	return nil
}

// 每次推进只提交一个新任务。独立分镜可在前段执行时开始；续接必须等上一段成功落库。
func (s *Service) advanceVideoSeries(row *model.VideoSeries, p VideoSeriesPlan, state *VideoSeriesState) error {
	changed, active := false, false
	for i := range state.Parts {
		part := &state.Parts[i]
		if part.Status != "running" {
			continue
		}
		task, resourceID, err := s.videoSeriesResult(row, part.TaskID, false)
		if err != nil {
			return s.stopVideoSeries(row, state, videoSeriesStageError(err, "无法核对分段任务，请稍后重试"))
		}
		switch task.Status {
		case model.TaskStatusSucceeded:
			part.ResourceID, part.Status = resourceID, "done"
			changed = true
		case model.TaskStatusFailed, model.TaskStatusCancelled:
			part.Status = "failed"
			return s.stopVideoSeries(row, state, fmt.Sprintf("第 %d 段生成失败或已取消，已保留完成的片段", i+1))
		default:
			active = true
		}
	}
	if changed {
		return writeVideoSeries(s.repo, row, *state)
	}
	if state.MergeTaskID != "" {
		task, id, err := s.videoSeriesResult(row, state.MergeTaskID, true)
		if err != nil {
			return s.stopVideoSeries(row, state, videoSeriesStageError(err, "无法核对合成任务，请稍后重试"))
		}
		switch task.Status {
		case model.TaskStatusSucceeded:
			state.OutputResourceID = id
			row.Status, state.Stage = "done", "合成完成"
			return writeVideoSeries(s.repo, row, *state)
		case model.TaskStatusFailed, model.TaskStatusCancelled:
			return s.stopVideoSeries(row, state, "合成未完成，继续时仅重试合成")
		default:
			return nil
		}
	}
	for i := range state.Parts {
		part := &state.Parts[i]
		if part.Status == "done" || part.Status == "running" {
			continue
		}
		if part.Status != "waiting" || part.TaskID != "" {
			return s.stopVideoSeries(row, state, "分段状态待核对")
		}
		if p.Parts[i].Link && i > 0 && state.Parts[i-1].Status != "done" {
			return nil
		}
		if err := s.authorizeVideoSeries(row.UserID, p); err != nil {
			return s.stopVideoSeries(row, state, videoSeriesStageError(err, "当前账号或素材不可用"))
		}
		if p.Parts[i].Link && part.TailResourceID == "" {
			source, useMs := p.BaseResourceID, int64(0)
			if i > 0 {
				source, useMs = state.Parts[i-1].ResourceID, p.Parts[i-1].UseMs
			}
			tail, err := s.videoSeriesTail(row.UserID, source, useMs)
			if err != nil || tail == "" {
				return s.stopVideoSeries(row, state, fmt.Sprintf("第 %d 段开场帧提取失败，继续时将重新取帧", i+1))
			}
			part.TailResourceID = tail
			state.Stage = fmt.Sprintf("第 %d 段开场帧已就绪", i+1)
			return writeVideoSeries(s.repo, row, *state)
		}
		policy, err := s.RuntimePolicy()
		if err != nil {
			return err
		}
		count, err := s.repo.ActiveTaskCountForUser(row.UserID)
		if err != nil {
			return err
		}
		if count >= int64(policy.Task.ActiveTaskLimit) {
			return nil
		}
		task, order, err := s.prepareVideoSeriesPart(row.UserID, p, i, part.TailResourceID, newID(), &part.AmountMicrocredits)
		if err != nil {
			return s.stopVideoSeries(row, state, fmt.Sprintf("第 %d 段：%s", i+1, videoSeriesStageError(err, "当前素材或模型无法提交，请重新核价")))
		}
		if task.AuthorizedChargeMicrocredits != part.AmountMicrocredits || videoSeriesBinding(task, order) != part.ModelBinding {
			return s.stopVideoSeries(row, state, "模型线路、规格或价格已变化，请重新核价")
		}
		pending := *state
		pending.Parts = append([]VideoSeriesPartState(nil), state.Parts...)
		pending.Parts[i].TaskID, pending.Parts[i].Status = task.ID, "running"
		pending.Stage = fmt.Sprintf("正在生成第 %d/%d 段", i+1, len(state.Parts))
		return s.enqueueVideoSeries(row, state, pending, task, order)
	}
	if active {
		return nil
	}
	if !p.Merge {
		row.Status, state.Stage = "done", "片段已完成"
		return writeVideoSeries(s.repo, row, *state)
	}
	if err := s.authorizeVideoSeries(row.UserID, p); err != nil {
		return s.stopVideoSeries(row, state, videoSeriesStageError(err, "当前账号或项目不可用"))
	}
	task, err := s.prepareVideoSeriesMerge(row.UserID, p, *state)
	if err != nil {
		return s.stopVideoSeries(row, state, videoSeriesStageError(err, "无法准备合成，请检查源片和存储空间"))
	}
	pending := *state
	pending.MergeTaskID, pending.Stage = task.ID, "正在合成完整视频"
	return s.enqueueVideoSeries(row, state, pending, task, nil)
}

// 用同一事务提交任务、冻结费用与进度回执，用户暂停或另一 worker 抢先时整笔回滚。
func (s *Service) enqueueVideoSeries(row *model.VideoSeries, before *VideoSeriesState, next VideoSeriesState, task *model.Task, order *model.BillingOrder) error {
	if task.ID == "" || task.UserID != row.UserID || task.ProjectID != row.ProjectID || task.Status != model.TaskStatusQueued {
		return s.stopVideoSeries(row, before, "任务来源与制作记录不一致，已停止提交")
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return err
	}
	signature := ""
	if task.Type == "canvas_video" {
		var input map[string]any
		if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
			return err
		}
		config, _ := input["config"].(map[string]any)
		signature, err = s.repo.CreationPriceSignature(task, stringValue(config["channelId"]), stringValue(config["model"]))
		if err != nil {
			return s.stopVideoSeries(row, before, "无法确认模型报价，请重新核价")
		}
	}
	updated := *row
	s.storageMu.Lock()
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		if err := requireStoredFileCapacityWhileLocked(tx, task.UserID, task.Type, policy); err != nil {
			return err
		}
		if task.Type == "canvas_video" {
			if err := checkCreationPriceSignature(tx, task, signature); err != nil {
				return err
			}
		}
		if err := createTaskWithStorageQuotaRepository(tx, task, order, policy); err != nil {
			return err
		}
		return writeVideoSeries(tx, &updated, next)
	})
	s.storageMu.Unlock()
	if err != nil {
		if errors.Is(err, repository.ErrActiveTaskLimit) {
			return nil
		}
		if errors.Is(err, repository.ErrInsufficientCredits) {
			return s.stopVideoSeries(row, before, "积分不足，请补充积分后重新核价")
		}
		return s.stopVideoSeries(row, before, videoSeriesStageError(err, "任务未能入队，请核对模型和存储空间后继续"))
	}
	*row = updated
	s.recordActivity(task.UserID, "task", 1)
	s.wakeTaskDispatcher()
	return nil
}
