package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const mcpWorkQuotaReason = "storage_quota_exceeded"

// 仅追踪已经入单的任务。服务重启、令牌过期和客户端断线都不会重新创建任务或订单。
func (s *Service) startMCPWorkRecovery() {
	s.runWorkerLoop(func(ctx context.Context) {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		const limit = 64
		cursor := ""
		var sweepAt, nextQuotaCheck time.Time
		var retryQuota bool
		for {
			repo := s.repo.WithContext(ctx)
			now := time.Now().UTC()
			// 超额工作单每分钟重查一次。整个游标轮次共用同一个决定，避免只重查第一页。
			if cursor == "" {
				retryQuota = !now.Before(nextQuotaCheck)
				if retryQuota {
					nextQuotaCheck = now.Add(time.Minute)
				}
			}
			if !now.Before(sweepAt) {
				if err := repo.SweepMCPWork(now); err != nil && ctx.Err() == nil {
					slog.Warn("MCP approval cleanup deferred", "error_type", mcpRecoveryErrorType(err))
				}
				sweepAt = now.Add(time.Minute)
			}
			works, err := repo.SubmittedMCPCreativeWorks(mcpCreativeTaskTools, cursor, limit)
			if err != nil && ctx.Err() == nil {
				slog.Warn("MCP creative recovery scan deferred", "error_type", mcpRecoveryErrorType(err))
			}
			for _, work := range works {
				if ctx.Err() != nil {
					return
				}
				cursor = work.ID
				changed, err := mcpWorkTasksChanged(repo, work, retryQuota)
				if err == nil && changed {
					err = s.settleMCPCreativeWork(ctx, work.UserID, work.ID)
				}
				if err != nil && ctx.Err() == nil {
					slog.Warn("MCP creative recovery deferred", "error_type", mcpRecoveryErrorType(err))
				}
			}
			if len(works) < limit {
				cursor = ""
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	})
}

func mcpWorkTasksChanged(repo *repository.Repository, work model.MCPWorkAction, retryQuota bool) (bool, error) {
	receipt, err := decodeMCPWorkReceipt(work.ResultJSON)
	if err != nil {
		return true, nil // 在锁内重新读取并记录无效回执。
	}
	if receipt.fields["writebackReason"] == mcpWorkQuotaReason {
		return retryQuota, nil
	}
	states, err := repo.MCPWorkTaskStates(work.UserID, receipt.taskIDs)
	if err != nil {
		return false, err
	}
	if len(states) != len(receipt.taskIDs) {
		return true, nil
	}
	allFinished := true
	for _, task := range states {
		item := receipt.items[task.ID]
		if item["status"] != string(task.Status) || item["stage"] != bridgeTaskText(task.Stage, 80) || mcpInt(item, "progress") != task.Progress {
			return true, nil
		}
		allFinished = allFinished && !mcpWorkTaskPending(task.Status)
	}
	return allFinished, nil
}

func (receipt *mcpWorkReceipt) failWriteback(reason, message string) {
	receipt.fields["writebackStatus"], receipt.fields["writebackReason"], receipt.fields["writebackError"] = "failed", reason, message
}

func (s *Service) settleMCPCreativeWork(ctx context.Context, userID, workID string) error {
	policy, err := s.RuntimePolicy()
	if err != nil {
		return err
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	return s.repo.WithContext(ctx).Transaction(func(tx *repository.Repository) error {
		work, err := tx.LockMCPWorkAction(userID, workID)
		if err != nil {
			return err
		}
		if work.Status != "submitted" || work.SourceType != "mcp" || !slices.Contains(mcpCreativeTaskTools, work.ToolName) {
			return nil
		}
		receipt, err := decodeMCPWorkReceipt(work.ResultJSON)
		if err != nil {
			work.Status, work.ErrorMessage = "failed", "生成任务回执不完整，未改动创作记录，请在任务中心核对"
			return tx.UpdateMCPWorkAction(work, "submitted")
		}
		if receipt.fields["writebackReason"] == mcpWorkQuotaReason {
			delete(receipt.fields, "writebackReason")
			delete(receipt.fields, "writebackError")
		}
		tasks, err := tx.TasksForUserIDs(userID, receipt.taskIDs)
		if err != nil {
			return err
		}
		finished, succeeded, anyFinished := true, true, false
		for _, id := range receipt.taskIDs {
			task := tasks[id]
			if !mcpWorkOwnsTask(work, task) {
				receipt.failWriteback("task_unavailable", "原任务不可用，未改动创作记录，请在任务中心核对")
				succeeded = false
				continue
			}
			item := receipt.items[id]
			item["status"], item["progress"], item["stage"] = task.Status, task.Progress, bridgeTaskText(task.Stage, 80)
			pending := mcpWorkTaskPending(task.Status)
			finished, anyFinished = finished && !pending, anyFinished || !pending
			succeeded = succeeded && task.Status == model.TaskStatusSucceeded
		}
		// 分镜分析需要整批结果；逐镜制作和数字人按已经完成的行同步。
		if anyFinished && (finished || work.ToolName != "remake_analyze") && receipt.fields["writebackStatus"] != "failed" {
			err = receipt.writeRecord(tx, work, tasks, policy, finished, succeeded)
			if err != nil {
				var appErr *AppError
				switch {
				case errors.Is(err, repository.ErrCreationConflict), errors.Is(err, gorm.ErrRecordNotFound):
					receipt.failWriteback("record_changed", "创作记录已变更或删除，结果保留在原任务中")
				case errors.As(err, &appErr) && appErr.Reason == kernel.ReasonQuotaExceeded:
					// 保留 submitted 和原版本，额度恢复后重查同一批结果，不重提、不放宽写入校验。
					receipt.fields["writebackStatus"], receipt.fields["writebackReason"] = "pending", mcpWorkQuotaReason
					receipt.fields["writebackError"] = "结构化数据容量不足，请回到网页清理不需要的画布或素材，或增加结构化数据容量。容量恢复后系统会自动重试回写，无需重新提交。"
				case errors.As(err, &appErr) && appErr.Status >= 400 && appErr.Status < 500:
					receipt.failWriteback("record_rejected", "写入创作记录失败，请检查素材、内容和存储额度，结果保留在原任务中")
				default:
					return err // 存储故障回滚全部更新，由后台再次尝试。
				}
			}
		}
		if finished && receipt.fields["writebackReason"] != mcpWorkQuotaReason {
			work.Status = "completed"
			if receipt.fields["writebackStatus"] == "failed" {
				work.Status, work.ErrorMessage = "failed", stringValue(receipt.fields["writebackError"])
			} else {
				receipt.fields["writebackStatus"] = "succeeded"
				if !succeeded {
					work.Status, work.ErrorMessage = "failed", "有任务失败或已取消，请查看各项进度与费用"
				}
			}
		}
		raw, err := json.Marshal(receipt.fields)
		if err != nil {
			return err
		}
		if work.Status == "submitted" && string(raw) == work.ResultJSON {
			return nil
		}
		work.ResultJSON = string(raw)
		return tx.UpdateMCPWorkAction(work, "submitted")
	})
}

func (receipt *mcpWorkReceipt) writeRecord(tx *repository.Repository, work *model.MCPWorkAction, tasks map[string]*model.Task, policy RuntimePolicySetting, finished, succeeded bool) error {
	if (work.ToolName == "persona_generate" && receipt.fields["personaId"] != work.TargetID) || (work.ToolName != "persona_generate" && receipt.recordID != work.TargetID) {
		return repository.ErrCreationConflict
	}
	req, err := mcpWorkRecord(tx, work.UserID, receipt.recordID, receipt.version, work.ToolName)
	if err != nil {
		return err
	}
	data, rows, err := mcpWorkRecordData(req, work.ToolName)
	if err != nil {
		return err
	}
	original := req
	if work.ToolName == "remake_analyze" {
		active, _ := data["pendingAnalysis"].(map[string]any)
		if active["workId"] != work.ID || int64(mcpInt(active, "version")) != receipt.version {
			return repository.ErrCreationConflict
		}
		delete(data, "pendingAnalysis")
		if succeeded {
			ordered, texts := make([]model.Task, len(tasks)), make([]string, len(tasks))
			for i, id := range receipt.taskIDs {
				if mcpInt(receipt.items[id], "index") != i || tasks[id].Type != "canvas_text" {
					return repository.ErrCreationConflict
				}
				ordered[i], texts[i] = *tasks[id], taskResultText(tasks[id].ResultJSON)
			}
			if err := mcpApplyRemakeAnalysis(data, texts, ordered); err != nil {
				receipt.failWriteback("analysis_invalid", "模型回复与分析区间不匹配或内容不完整，原稿未替换，请核对任务结果")
			}
		} else {
			receipt.failWriteback("analysis_failed", "分析任务未全部成功，保留原稿，请核对各批次结果")
		}
	} else {
		changed := false
		for _, id := range receipt.taskIDs {
			index := mcpInt(receipt.items[id], "index")
			if index >= len(rows) {
				return repository.ErrCreationConflict
			}
			row, _ := rows[index].(map[string]any)
			if row["taskId"] != id || row["operationId"] != id {
				return repository.ErrCreationConflict
			}
			task := tasks[id]
			if row["state"] == "done" || row["state"] == "failed" || mcpWorkTaskPending(task.Status) {
				continue
			}
			if row["state"] != "pending" || row["mcpWorkId"] != work.ID {
				return repository.ErrCreationConflict
			}
			applied, err := applyMCPWorkTask(tx, row, task, work.ToolName)
			if err != nil {
				return err
			}
			if !applied && finished {
				receipt.failWriteback("task_review_required", "部分结果、上游状态或退款仍待确认，请在任务中心核对并同步，勿重复提交")
			}
			// 工作单接管期间由后台单独写入。需人工核账时仍保留 pending 和原回执，
			// 只释放同步权，网页可以继续查询已有任务，不会把该项当作可重新付费。
			if applied || finished {
				delete(row, "mcpWorkId")
				changed = true
			}
		}
		if !changed {
			return nil
		}
	}
	req.Data, err = json.Marshal(data)
	if err != nil {
		return err
	}
	saved, err := saveCreativeRecordTx(tx, work.UserID, receipt.recordID, req, policy)
	// 若模型返回的方案过大或含不可持久化字段，仍以同一版本清除分析标记。
	// 旧快照不含任何新模型数据，版本冲突或数据库错误均不走此路径。
	var appErr *AppError
	if work.ToolName == "remake_analyze" && succeeded && errors.As(err, &appErr) && appErr.Reason != kernel.ReasonQuotaExceeded && appErr.Status >= 400 && appErr.Status < 500 {
		before, _, decodeErr := mcpWorkRecordData(original, work.ToolName)
		if decodeErr != nil {
			return decodeErr
		}
		delete(before, "pendingAnalysis")
		original.Data, err = json.Marshal(before)
		if err != nil {
			return err
		}
		saved, err = saveCreativeRecordTx(tx, work.UserID, receipt.recordID, original, policy)
		receipt.failWriteback("record_rejected", "分析方案无法保存，保留原稿，请核对任务结果和存储额度")
	}
	if err != nil {
		return err
	}
	receipt.fields["version"] = saved.Version
	return nil
}

func applyMCPWorkTask(tx *repository.Repository, row map[string]any, task *model.Task, tool string) (bool, error) {
	if task.Status != model.TaskStatusSucceeded {
		retryable, err := mcpWorkRetryable(tx, task)
		if err != nil || !retryable {
			return false, err
		}
		row["state"] = "failed"
		if tool == "remake_produce" {
			row["error"] = "任务已终止，可修改后重新核价"
		}
		return true, nil
	}
	if task.Type == "canvas_text" {
		text := strings.TrimSpace(taskResultText(task.ResultJSON))
		if tool != "remake_produce" || text == "" {
			return false, nil
		}
		row["text"] = text
	} else {
		id := mcpWorkResourceID(task)
		if id == "" {
			return false, nil
		}
		resource, err := tx.ResourceForUser(task.UserID, id)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if resource.Status != model.ResourceStatusReady || resource.Kind != taskOutputMediaType(task.Type) {
			return false, nil
		}
		row["resourceId"] = id
	}
	row["state"] = "done"
	delete(row, "error")
	return true, nil
}
