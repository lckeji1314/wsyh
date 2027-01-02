package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func (s *Service) startDramaVoiceScheduler() {
	s.runWorkerLoop(func(ctx context.Context) {
		ticker := time.NewTicker(dramaTickInterval)
		defer ticker.Stop()
		for {
			if !s.IsDraining() {
				s.tickDramaVoiceBatches(ctx)
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	})
}

// 此处只推进已确认的清单，绝不直接调用供应商。公共 Worker 负责锁、回执和断点恢复。
func (s *Service) tickDramaVoiceBatches(ctx context.Context) {
	for _, group := range []struct {
		statuses []string
		limit    int
	}{
		{nil, 8},
		{[]string{"queued", "running"}, 32},
		{[]string{"pending"}, 8},
	} {
		if ctx.Err() != nil || s.IsDraining() {
			return
		}
		var rows []model.DramaVoiceBatchLine
		var err error
		if group.statuses == nil {
			rows, err = s.repo.DramaRecoveredVoiceLines(group.limit)
		} else {
			rows, err = s.repo.DramaVoiceLineWork(group.statuses, group.limit)
		}
		if err != nil {
			slog.Warn("drama voice batch scan failed", "error", err)
			return
		}
		for _, line := range rows {
			if ctx.Err() != nil || s.IsDraining() {
				return
			}
			if line.Status == "pending" {
				err = s.dispatchDramaVoiceLine(line)
			} else {
				err = s.syncDramaVoiceLine(line)
			}
			if err != nil && !errors.Is(err, repository.ErrTaskStateConflict) {
				// 不把渠道、配音请求或明文密钥写入日志。数据库临时错误保留原行，下一轮重读。
				slog.Warn("drama voice line update deferred", "line", line.ID, "state", line.Status)
				// 错误行轮转到扫描末尾，避免少量无法解密的请求阻塞其他项目。
				if line.Status != "failed" {
					_ = s.repo.PatchDramaVoiceLine(line, map[string]any{"error": "暂时无法继续处理，等待恢复"})
				}
			}
		}
	}
}

func (s *Service) failDramaVoiceLine(line model.DramaVoiceBatchLine, message string) error {
	return s.repo.PatchDramaVoiceLine(line, map[string]any{
		"status": "failed", "error": message, "request_json": "",
	})
}

func (s *Service) dispatchDramaVoiceLine(line model.DramaVoiceBatchLine) error {
	policy, err := s.RuntimePolicy()
	if err != nil {
		return err
	}
	active, err := s.repo.ActiveTaskCountForUser(line.UserID)
	if err != nil {
		return err
	}
	wait := func() error {
		return s.repo.PatchDramaVoiceLine(line, map[string]any{"error": "等待账号任务名额"})
	}
	if active >= int64(policy.Task.ActiveTaskLimit) {
		return wait()
	}
	raw, err := s.decryptSettingSecret(line.RequestJSON)
	if err != nil {
		return err
	}
	var request CreateTaskRequest
	if json.Unmarshal([]byte(raw), &request) != nil || request.ProjectID != line.ProjectID || request.IdempotencyKey != line.OperationID {
		return s.failDramaVoiceLine(line, "配音请求与批准内容不匹配，已停止")
	}
	task, order, hash, err := s.prepareDramaVoiceLine(line.UserID, line.ID, request)
	if err != nil {
		var application *AppError
		if errors.As(err, &application) && !application.Retryable && application.Status < 500 {
			// 公共准入期间另一个工序可能刚好占满名额。
			if n, lookupErr := s.repo.ActiveTaskCountForUser(line.UserID); lookupErr == nil && n >= int64(policy.Task.ActiveTaskLimit) {
				return wait()
			}
			return s.failDramaVoiceLine(line, "本句配音未通过模型或费用校验，请核对原任务后重新报价")
		}
		return err
	}
	if hash != line.QuoteHash || order.AmountMicrocredits != line.AmountMicrocredits {
		return s.failDramaVoiceLine(line, "模型或报价已改变，请重新确认本句费用")
	}
	var input map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return err
	}
	if err := s.protectTaskSecrets(input); err != nil {
		return err
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		return err
	}
	task.InputJSON, task.BillingOrderID = string(encoded), order.ID
	task.AuthorizedChargeMicrocredits = line.AmountMicrocredits
	order.ChargeLimitSet, order.ChargeLimitMicrocredits = true, line.AmountMicrocredits
	// 批次行与普通单句任务共用 ID，比较更新失败必须回滚整个订单和任务。
	s.storageMu.Lock()
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		if _, err := tx.DramaBillingProductionForUpdate(line.UserID, line.ProjectID); err != nil {
			return err
		}
		ep, err := tx.DramaEpisodeForApproval(line.ProjectID, line.EpisodeID)
		if err != nil {
			return err
		}
		var script []directorVoiceSentence
		var selected *[]directorVoiceSentence
		if strings.HasPrefix(line.OperationID, directorVoicePrefix) && line.SampleResourceID != "" {
			selected = &script
		}
		sources, err := readDramaVoiceScript(tx, line.ProjectID, line.EpisodeID, selected, line.ShotID)
		if err != nil {
			return err
		}
		if ep.RewriteReviewRequired || line.SourceHash == "" || sources[line.LineID] != line.SourceHash {
			return NewAppError(409, "台词来源已变化")
		}
		if selected != nil {
			var sentence directorVoiceSentence
			for _, candidate := range script {
				if candidate.LineID == line.LineID {
					sentence = candidate
					break
				}
			}
			if sentence.sampleID != line.SampleResourceID {
				return creationConflict("角色声音已变更，请重新核对配音")
			}
			if err := directorVoiceSampleAllowed(tx, line.UserID, sentence); err != nil {
				return err
			}
		}
		if err := checkVoiceTimeline(tx, *ep, []model.DramaVoiceBatchLine{line}); err != nil {
			return err
		}
		current, err := dramaVoicePriceHash(tx, task, order)
		if err != nil {
			return err
		}
		if current != line.QuoteHash {
			return NewAppError(409, "模型或报价已变化，请重新确认本句费用")
		}
		if err := tx.PatchDramaVoiceLine(line, map[string]any{
			"task_id": task.ID, "status": "queued", "request_json": "", "error": "",
		}); err != nil {
			return err
		}
		// A director line belongs to both the approved production and this
		// drama. Reserve once, in the same transaction as its native receipt.
		if strings.HasPrefix(line.OperationID, directorVoicePrefix) {
			if err := bindRequiredProductionTask(tx, task, order, "drama", line.BatchID); err != nil {
				return err
			}
		}
		return createTaskWithStorageQuotaRepository(tx, task, order, policy)
	})
	s.storageMu.Unlock()
	if err == nil {
		s.wakeTaskDispatcher()
		return nil
	}
	var application *AppError
	var pool *repository.InsufficientPoolCreditsError
	switch {
	case errors.Is(err, repository.ErrActiveTaskLimit):
		return wait()
	case errors.Is(err, repository.ErrInsufficientCredits), errors.As(err, &pool):
		return s.failDramaVoiceLine(line, "积分不足，请充值后重新确认本句")
	case errors.Is(err, gorm.ErrRecordNotFound), errors.Is(err, repository.ErrLogicalModelUnavailable):
		return s.failDramaVoiceLine(line, "本句来源或模型已失效，请重新核对")
	case errors.As(err, &application) && !application.Retryable && application.Status < 500:
		return s.failDramaVoiceLine(line, truncateRunes(application.Message, 240))
	default:
		return err
	}
}

func (s *Service) syncDramaVoiceLine(line model.DramaVoiceBatchLine) error {
	task, err := s.repo.TaskForUser(line.UserID, line.TaskID)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	if task == nil || task.ProjectID != line.ProjectID || task.ID != line.ID || task.Type != "canvas_audio" {
		return s.failDramaVoiceLine(line, "原配音任务不可用，请先核对任务中心，未重复提交")
	}
	fields := map[string]any{"status": string(task.Status), "error": ""}
	switch task.Status {
	case model.TaskStatusQueued, model.TaskStatusRunning, model.TaskStatusCancelled:
		// 更新扫描时间，使长任务不会阻塞其他句子的回填。
	case model.TaskStatusFailed:
		if s.dramaTaskMediaRecoveryRetryable(task) {
			if err := s.repo.RequeueTaskMediaRecovery(task, task.MediaRecoveryJSON); err != nil {
				return err
			}
			s.wakeTaskDispatcher()
			return s.repo.PatchDramaVoiceLine(line, map[string]any{"status": "queued", "error": "等待恢复原单保存"})
		}
		if task.MediaRecoveryJSON != "" {
			fields["error"] = "已有上游结果，请在任务中心恢复原单保存"
		} else if d := taskExecutionDiagnostic(task); d != nil && d.Code == string(agentModelFailureSubmission) {
			fields["error"] = "提交结果待核对，禁止自动重发"
		} else {
			fields["error"] = "本句配音失败，详情见原任务"
		}
	case model.TaskStatusSucceeded:
		id := audioOutputResourceID(task.ResultJSON)
		audio, err := s.repo.ResourceForUser(line.UserID, id)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if id == "" || audio == nil || audio.Status != model.ResourceStatusReady || audio.Kind != "audio" {
			return s.failDramaVoiceLine(line, "原任务已完成但录音不可用，请核对原任务")
		}
		duration := audio.DurationMs
		if duration <= 0 {
			duration, err = s.AudioOutputDurationMs(*task)
			if err != nil || duration <= 0 {
				return s.failDramaVoiceLine(line, "录音已生成但未能核实音频时长，请保留原任务")
			}
		}
		fields["resource_id"], fields["duration_ms"] = id, duration
	default:
		return s.failDramaVoiceLine(line, "原配音任务状态异常，请核对原任务")
	}
	return s.repo.PatchDramaVoiceLine(line, fields)
}
