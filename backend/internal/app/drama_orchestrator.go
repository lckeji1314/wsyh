package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

// 短剧调度循环：每个运行中的项目按“同步任务结果 → 规划新工作 → 按优先级派发”推进。
// 所有状态都在数据库里，进程重启或多副本部署时由租约保证同一项目只被一个循环推进。

const (
	dramaTickInterval           = 3 * time.Second
	dramaLeaseTTL               = 2 * time.Minute
	dramaProjectsPerTick        = 20
	dramaEpisodeWindow          = 12
	dramaPlanBatchRunes         = 30000
	dramaPlanBatchChapters      = 12
	dramaBibleSampleRunes       = 40000
	dramaBudgetPauseReason      = "已达到预算上限，提高预算后可继续"
	dramaCreditsReason          = "积分不足，充值后点击继续制作"
	dramaPromptAutoRewriteLimit = 1
	dramaJSONAutoRewriteLimit   = 2
	dramaAttemptAutoRewrite     = "auto_rewrite"
)

var dramaWake = struct {
	once sync.Once
	ch   chan struct{}
}{}

func dramaWakeChannel() chan struct{} {
	dramaWake.once.Do(func() { dramaWake.ch = make(chan struct{}, 1) })
	return dramaWake.ch
}

func (s *Service) wakeDramaScheduler() {
	select {
	case dramaWakeChannel() <- struct{}{}:
	default:
	}
}

// wakeDramaAfterTask 在短剧任务进入终态后立即唤醒调度，回写结果和派发下一步不用等下一个轮询周期。
// 只看短剧提交的任务；分离式回查中的任务每 15 秒执行一次但仍未结束，不唤醒。
func (s *Service) wakeDramaAfterTask(taskID string, inputJSON string) {
	if !strings.Contains(inputJSON, `"drama_production"`) {
		return
	}
	task, err := s.repo.Task(taskID)
	if err != nil {
		return
	}
	switch task.Status {
	case model.TaskStatusSucceeded, model.TaskStatusFailed, model.TaskStatusCancelled:
		s.wakeDramaScheduler()
	}
}

func (s *Service) startDramaScheduler() {
	s.runWorkerLoop(func(ctx context.Context) {
		ticker := time.NewTicker(dramaTickInterval)
		defer ticker.Stop()
		for {
			s.tickDramaProductions(ctx)
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			case <-dramaWakeChannel():
			}
		}
	})
}

func (s *Service) tickDramaProductions(ctx context.Context) {
	if s.IsDraining() {
		return
	}
	s.finishDramaShotDeletions(ctx)
	productions, err := s.repo.RunningDramaProductions(dramaProjectsPerTick)
	if err != nil {
		slog.Warn("drama scheduler load failed", "error", err)
		return
	}
	for i := range productions {
		if ctx.Err() != nil {
			return
		}
		if err := s.tickDramaOnce(ctx, productions[i].ProjectID); err != nil {
			slog.Warn("drama tick failed", "project", productions[i].ProjectID, "error", err)
		}
	}
}

// dramaRun 是一次 tick 内的工作集，避免同一 tick 反复读库。
type dramaRun struct {
	directorEpisodes map[string]bool
	directorCasts    map[string]bool
	scheduleCtx      context.Context
	s                *Service
	production       *model.DramaProduction
	project          *model.Project
	settings         DramaSettings
	approval         *dramaApproval
	meta             dramaBibleMeta
	casts            []model.DramaCast
	castByID         map[string]*model.DramaCast
	active           map[string]bool
	// running 是各并发池（见 dramaDispatchPool）正在运行的作业数。
	running            map[string]int
	newJobs            []model.DramaJob
	pendingShotDeletes map[string]bool
	// 暂停期间排队且尚未派发的原稿任务，恢复制作时仍须等用户先选稿。
	heldStoryboards map[string]bool
	// imageSizes 缓存本轮调度中“期望画幅 → 模型尺寸参数”的换算，避免每张参考图重复读取能力合同。
	imageSizes     map[string]dramaImageRequest
	videoProfiles  map[DramaModelChoice]dramaVideoProfile
	preflight      map[string]*dramaPreflightContext
	scriptStory    *dramaStorySnapshot
	timelineBlocks map[string]*dramaTimelineBlocks
}

func dramaJobKey(kind, episodeID, shotID, castID string) string {
	if kind == model.DramaJobCompose {
		kind = model.DramaJobRender
	}
	return kind + "|" + episodeID + "|" + shotID + "|" + castID
}

func (s *Service) tickDrama(productionRow *model.DramaProduction) error {
	return s.tickDramaOnce(context.Background(), productionRow.ProjectID)
}

// normalizeLegacyCastImageStatus 把 image_status 为 NULL 的历史设定行归一为 draft，不修改 updated_at。
// 功能上线前的设定行 image_status 为 NULL，GORM 扫进 string 会变成空串，与“从未请求（放行后自动生成）”
// 混淆后每轮都被重新排队；归一后由 dramaCastHasImageBrief 等既有条件决定能否生成。空串写入也可能落成 NULL，须落库归一。
func normalizeLegacyCastImageStatus(repo *repository.Repository, projectID string) error {
	return repo.NormalizeLegacyDramaCastImageStatus(projectID)
}

func (r *dramaRun) loadCasts() error {
	if r.castByID != nil {
		return nil
	}
	casts, err := r.s.repo.DramaCasts(r.production.ProjectID)
	if err != nil {
		return err
	}
	r.casts = casts
	r.castByID = make(map[string]*model.DramaCast, len(casts))
	for i := range r.casts {
		r.castByID[r.casts[i].ID] = &r.casts[i]
	}
	return nil
}

// syncJobs 读取已派发任务的终态并写回业务对象。
func (r *dramaRun) syncJobs() error {
	jobs, err := r.s.repo.DramaJobsByStatus(r.project.ID, model.DramaJobQueued, model.DramaJobRunning, model.DramaJobFailed)
	if err != nil {
		return err
	}
	r.active = map[string]bool{}
	r.running = map[string]int{}
	for i := range jobs {
		if err := r.scheduleError(); err != nil {
			return err
		}
		job := &jobs[i]
		job.ScheduleToken = r.production.ScheduleToken
		continuationHeld := false
		if job.Status == model.DramaJobFailed && r.approval.forJob(r.production, job).allows(job) {
			// 暂停后掉出运行中列表的可恢复失败：拉回运行并重新排队下载/保存。
			if err := r.recoverFailedJobMedia(job); err != nil {
				var deferred *dramaSyncDeferred
				if !errors.As(err, &deferred) {
					return err
				}
				slog.Warn("drama recoverable job sync deferred", "project", r.project.ID, "job", job.ID, "error", deferred.err)
			}
		}
		if job.Status == model.DramaJobRunning {
			if err := r.syncRunningJob(job); err != nil {
				var deferred *dramaSyncDeferred
				if !errors.As(err, &deferred) {
					return err
				}
				// 任务或账单暂时读不到、或订单还没结算：本作业保持运行、下一轮再读，不按失败或 0 花费落账。
				// 不中断本轮，前面已回写的作业花费随本轮进度一起保存。等待结算与后台抽尾帧是正常过程，不记告警。
				var pending *dramaPendingBilling
				var tail *dramaPendingTail
				continuationHeld = errors.Is(deferred.err, errDramaContinuationPaused)
				if !errors.As(deferred.err, &pending) && !errors.As(deferred.err, &tail) && !continuationHeld {
					slog.Warn("drama job sync deferred", "project", r.project.ID, "job", job.ID, "error", deferred.err)
				}
			}
		}
		if job.Status == model.DramaJobQueued || job.Status == model.DramaJobRunning {
			r.active[dramaJobKey(job.Kind, job.EpisodeID, job.ShotID, job.CastID)] = true
			if job.Status == model.DramaJobRunning && !continuationHeld {
				r.running[dramaDispatchPool(job.Kind)]++
			}
		}
	}
	return nil
}

// dramaTaskMediaRecoveryRetryable 表示失败任务仍有作品恢复检查点且未用尽自动重试窗口。
func (s *Service) dramaTaskMediaRecoveryRetryable(task *model.Task) bool {
	if task == nil || task.Status != model.TaskStatusFailed || strings.TrimSpace(task.MediaRecoveryJSON) == "" {
		return false
	}
	// 下载工作线程已判为终态（例如 403）时，不能用剩余次数重新打开自动恢复。
	if diagnostic := taskExecutionDiagnostic(task); diagnostic != nil && diagnostic.Phase == "result_persistence" {
		return false
	}
	checkpoint, err := s.decodeMediaCheckpoint(task)
	if err != nil {
		return false
	}
	return checkpoint.Attempts < len(mediaRecoveryDelays) && time.Since(checkpoint.StartedAt) < 20*time.Minute
}

// recoverFailedJobMedia 把“上游已成功、本地保存失败”的作业重新置为运行并排队恢复下载。
func (r *dramaRun) recoverFailedJobMedia(job *model.DramaJob) error {
	if (job.Kind != model.DramaJobCastImage && job.Kind != model.DramaJobSegmentVideo) || job.TaskID == "" {
		return nil
	}
	task, err := r.s.repo.TaskForUser(r.project.UserID, job.TaskID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		return &dramaSyncDeferred{err: err}
	}
	if !r.s.dramaTaskMediaRecoveryRetryable(task) || !dramaMediaTaskMatchesJob(task, job) {
		return nil
	}
	next := *job
	err = r.s.repo.Transaction(func(repo *repository.Repository) error {
		if err := resumeDramaMediaJob(repo, &next, false); err != nil {
			return err
		}
		return repo.RequeueTaskMediaRecovery(task, task.MediaRecoveryJSON)
	})
	if errors.Is(err, repository.ErrTaskStateConflict) || errors.Is(err, repository.ErrDramaJobChanged) {
		return nil
	}
	if err != nil {
		return &dramaSyncDeferred{err: err}
	}
	*job = next
	r.s.wakeTaskDispatcher()
	return nil
}

// dramaSyncDeferred 表示作业的任务或账单暂时读不到（如数据库繁忙），本轮跳过、下一轮重读。
type dramaSyncDeferred struct{ err error }

func (e *dramaSyncDeferred) Error() string { return e.err.Error() }

func (r *dramaRun) syncRunningJob(job *model.DramaJob) error {
	task, err := r.s.repo.TaskForUser(r.project.UserID, job.TaskID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return r.failJob(job, "任务记录丢失或无权访问")
	}
	if err != nil {
		// 读库出错不等于任务丢失：已付费的生成结果可能还在，不能直接判失败。
		return &dramaSyncDeferred{err: err}
	}
	switch task.Status {
	case model.TaskStatusSucceeded:
		return r.applyCompletedJob(job, task)
	case model.TaskStatusFailed, model.TaskStatusCancelled:
		// 任务状态可能已被保存阶段标为失败，但结果仍已登记了媒体资源。
		// 先应用这个原任务，避免把已付费且可用的结果重新提交给模型。
		resourceID, resourceErr := dramaTaskResource(task)
		if resourceErr == nil && resourceID != "" {
			return r.applyCompletedJob(job, task)
		}
		// 上游已出结果、仅本地下载/保存失败：若仍有自动重试额度则重新排队恢复，
		// 不把设定/段标失败，也不因作品暂停而丢掉已付费结果。
		if r.s.dramaTaskMediaRecoveryRetryable(task) && dramaMediaTaskMatchesJob(task, job) {
			if err := r.s.repo.RequeueTaskMediaRecovery(task, task.MediaRecoveryJSON); err != nil {
				if !errors.Is(err, repository.ErrTaskStateConflict) {
					return &dramaSyncDeferred{err: err}
				}
			} else {
				r.s.wakeTaskDispatcher()
			}
			return nil
		}
		reason := firstNonEmpty(task.Error, "生成失败")
		canResubmit, err := r.settleTaskAttempt(job, task, reason)
		if err != nil {
			return err
		}
		if err := verifyDramaJobTimeline(r.s.repo, job); err != nil {
			if errors.Is(err, errDramaTimelineChanged) {
				return r.failJob(job, err.Error())
			}
			return &dramaSyncDeferred{err: err}
		}
		if job.Kind == model.DramaJobSegmentPrompt {
			var payload dramaRevisionPayload
			if json.Unmarshal([]byte(job.PayloadJSON), &payload) == nil && payload.PromptCheck.hasDraft() {
				return r.failJob(job, "本段提示词修正未完成，请复核上一稿。")
			}
		}
		if r.approval.directed() || r.approval.retrying() && r.approval.allows(job) {
			return r.failJob(job, firstNonEmpty(task.Error, "生成失败"))
		}
		if !canResubmit {
			return r.failJob(job, "原任务费用尚未确认退回，已停止自动重试，请核对订单。"+reason)
		}
		if resourceErr != nil && (job.Kind == model.DramaJobCastImage || job.Kind == model.DramaJobSegmentVideo) {
			return r.failJob(job, reason+"，"+resourceErr.Error())
		}
		if handled, err := r.scheduleJobRetry(job, task); err != nil || handled {
			return err
		}
		return r.failJob(job, firstNonEmpty(task.Error, "生成失败"))
	}
	return nil
}

func (r *dramaRun) applyCompletedJob(job *model.DramaJob, task *model.Task) error {
	if _, err := r.settleTaskAttempt(job, task, ""); err != nil {
		return err
	}
	// 视频先归档已付费原片再验证时序。其他结果须在技能续写、关键帧回流和文本修复之前核对。
	if job.Kind != model.DramaJobSegmentVideo || task.Type != "canvas_video" {
		if err := verifyDramaJobTimeline(r.s.repo, job); err != nil {
			if errors.Is(err, errDramaTimelineChanged) {
				return r.failJob(job, err.Error())
			}
			return &dramaSyncDeferred{err: err}
		}
	}
	if reading, err := dramaJobSkillReading(job); err != nil {
		return r.failJob(job, "读取作业写作技能失败："+err.Error())
	} else if reading != nil {
		return r.queueDramaSkillWriter(job, reading, task.ID)
	}
	if handled, err := r.advanceMediaPrepTask(job, task); err != nil || handled {
		return err
	}
	if applyErr := r.applyJob(job, task); applyErr != nil {
		if errors.Is(applyErr, repository.ErrDramaRewriteStale) || errors.Is(applyErr, errDramaTargetRemoved) {
			return r.cancelObsoleteJob(job)
		}
		var deferred *dramaSyncDeferred
		if errors.As(applyErr, &deferred) {
			return applyErr
		}
		var next *dramaJobContinued
		if errors.As(applyErr, &next) {
			if job.TaskID == next.taskID {
				return nil
			}
			previousTaskID := job.TaskID
			job.TaskID, job.CostMicrocredits = next.taskID, 0
			return r.s.repo.BindDramaJobTask(job, model.DramaJobRunning, previousTaskID)
		}
		var issue *dramaResultIssue
		if errors.As(applyErr, &issue) {
			if err := r.failJob(job, issue.message); err != nil {
				return err
			}
			if issue.qcRetryExhausted && job.Status == model.DramaJobFailed && job.FinishedAt != nil &&
				job.ProjectID == r.project.ID && task.UserID == r.project.UserID && task.ID == job.TaskID && dramaMediaTaskMatchesJob(task, job) {
				r.s.observeQuality(context.Background(), qualitySignal{
					Source: "drama", UserID: task.UserID, ProjectID: job.ProjectID, RefType: "drama_segment", RefID: job.ShotID,
					EventID: task.ID, EvidenceRefID: task.ID, ObservedAt: *job.FinishedAt, Severity: "error", Code: "qc_retry_exhausted",
					Summary: "剧情段重试后仍未通过质检，已保留原视频待审片。",
				})
			}
			return nil
		}
		var textIssue *dramaTextOutputIssue
		if errors.As(applyErr, &textIssue) {
			return r.resolveInvalidTextOutput(job, textIssue)
		}
		// 段视频已落库但尾帧抽取失败属于结果处理失败，需要落到段上让用户重试；
		// 其他未分类错误（多为数据库瞬时失败）保留任务与已结算花费，下一轮重读重放。
		if job.Kind == model.DramaJobSegmentVideo {
			if resourceID, resourceErr := dramaTaskResource(task); resourceErr == nil && resourceID != "" {
				if segment, loadErr := r.s.repo.DramaSegment(r.project.ID, job.ShotID); loadErr == nil &&
					segment.VideoResourceID == resourceID && segment.TailFrameResourceID == "" && segment.VideoStatus == model.DramaMediaRunning {
					return r.failJob(job, applyErr.Error())
				}
			}
		}
		return &dramaSyncDeferred{err: applyErr}
	}
	// 质检或备用模型已将原作业放回队列。保留内存中的排队状态，
	// 本轮计划阶段才能按原作业去重，并在派发时重新检查预算和暂停状态。
	if job.Status != model.DramaJobRunning || job.TaskID != task.ID {
		return nil
	}
	now := time.Now()
	job.Status, job.FinishedAt, job.Error = model.DramaJobSucceeded, &now, ""
	err := r.s.repo.BindDramaJobTask(job, model.DramaJobRunning, job.TaskID)
	if errors.Is(err, repository.ErrDramaJobChanged) {
		return nil
	}
	return err
}

var errDramaTargetRemoved = errors.New("作业对应的集或剧情段已删除")

func (r *dramaRun) cancelObsoleteJob(job *model.DramaJob) error {
	next := *job
	now := time.Now()
	next.Status, next.FinishedAt = model.DramaJobCanceled, &now
	if err := r.s.repo.BindDramaJobTask(&next, job.Status, job.TaskID); err != nil {
		return &dramaSyncDeferred{err: err}
	}
	*job = next
	return nil
}

// 结算与重试共用同一份订单状态。中断恢复只重放结果，不重复计费或更新模型健康样本。
func (r *dramaRun) settleTaskAttempt(job *model.DramaJob, task *model.Task, reason string) (bool, error) {
	recorded := dramaAttemptRecorded(job, task.ID)
	if recorded && reason == "" {
		return false, nil
	}
	cost, canResubmit, err := r.taskSettlement(task)
	if err != nil {
		return false, &dramaSyncDeferred{err: err}
	}
	if recorded {
		return canResubmit, nil
	}
	previousAttempts := job.AttemptsJSON
	job.CostMicrocredits = cost
	recordDramaAttempt(job, task.ID, string(task.Status), reason, cost)
	// 先原子保存去重记录与作品花费，再处理结果；中断恢复只重做结果应用。
	if err := r.s.repo.RecordDramaJobCost(job, previousAttempts); err != nil {
		job.AttemptsJSON = previousAttempts
		return false, &dramaSyncDeferred{err: err}
	}
	r.production.SpentMicrocredits += cost
	if task.Status != model.TaskStatusCancelled {
		r.recordDramaTaskHealth(task, reason == "")
	}
	return canResubmit, nil
}

// dramaResultIssue 是生成结果本身不合格（例如参考图画幅不符）：任务已成功结算，失败原因原样展示给用户。
type dramaResultIssue struct {
	message          string
	qcRetryExhausted bool
}

func (e *dramaResultIssue) Error() string { return e.message }

func (r *dramaRun) recordDramaTaskHealth(task *model.Task, success bool) {
	if task.UserID == "" || task.Status == model.TaskStatusCancelled || task.CancellationRequestedAt != nil ||
		(task.CompletedAt != nil && time.Since(*task.CompletedAt) >= dramaHealthWindow) {
		return
	}
	capability, choice := dramaTaskHealthChoice(task)
	if choice.Empty() {
		return
	}
	if !success {
		// 业务拒绝、写回失败、未知受理和个人余额等不代表上游服务不可用。
		if task.MediaRecoveryJSON != "" {
			return
		}
		if d := taskExecutionDiagnostic(task); d != nil && (d.Phase != "execution" || d.Code == string(agentModelFailureSubmission) || d.RetryClass == "recover_result") {
			return
		}
		call, err := r.s.repo.LatestAPICallForTask(task.ID)
		if err != nil || call.Status != model.ApiCallStatusFailed || call.ProviderStatus == "cancelled" || isDramaContentPolicyFailure(task, call) {
			return
		}
		reason := agentModelUpstreamReason(call.StatusCode, call.ErrorCode)
		if reason != agentModelFailureTimeout && reason != agentModelFailureTransient {
			return
		}
	}
	globalDramaModelHealth.record(task.UserID, capability, choice, success)
}

// advanceMediaPrepTask 处理媒体作业前置子任务（合规润色文本任务 / 关键帧起幅图片任务）完成后的回流。
func (r *dramaRun) advanceMediaPrepTask(job *model.DramaJob, task *model.Task) (bool, error) {
	if (job.Kind != model.DramaJobCastImage && job.Kind != model.DramaJobSegmentVideo) || strings.TrimSpace(job.PayloadJSON) == "" {
		return false, nil
	}
	var payload dramaRevisionPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return false, nil
	}
	if payload.SafeRewriting {
		text, err := dramaTaskText(task)
		if err != nil {
			return true, r.failJob(job, "画面描述触发安全规范，自动合规润色未成功，请手动调整后重试")
		}
		payload.SafeRewriting = false
		payload.SafeRewritePrompt = production.CleanWrittenPrompt(text)
		return true, r.requeueMediaAfterPrep(job, payload, nil)
	}
	if payload.KeyframePending && job.Kind == model.DramaJobSegmentVideo {
		if task.Status == model.TaskStatusCancelled || !dramaMediaTaskMatchesJob(task, job) {
			return true, r.failJob(job, "关键帧已取消或任务绑定不匹配，未继续生成视频")
		}
		id, err := dramaTaskResource(task)
		if err != nil || id == "" {
			return true, r.skipDramaKeyframe(job, payload, "关键帧未返回可用图片")
		}
		if _, err := r.outputResource(id, "image"); err != nil {
			var issue *dramaResultIssue
			if errors.As(err, &issue) {
				return true, r.skipDramaKeyframe(job, payload, issue.Error())
			}
			return true, &dramaSyncDeferred{err: err}
		}
		payload.KeyframePending = false
		payload.KeyframeResourceID = id
		return true, r.requeueMediaAfterPrep(job, payload, nil)
	}
	return false, nil
}

func (r *dramaRun) requeueMediaAfterPrep(job *model.DramaJob, payload dramaRevisionPayload, qcSource *model.DramaSegment) error {
	if payload.ReplayOnly {
		return r.failJob(job, "本次仅允许恢复原媒体，需重新生成时请另行确认")
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	next := *job
	next.PayloadJSON = string(encoded)
	next.Status, next.TaskID, next.Error = model.DramaJobQueued, "", ""
	err = r.s.repo.Transaction(func(tx *repository.Repository) error {
		var updated bool
		var err error
		switch {
		case qcSource != nil:
			// 仅重排同一修订、同一视频且仍没有尾帧的段，原视频与版本记录保留。
			updated, err = tx.UpdateDramaSegmentTail(*qcSource, map[string]any{"video_status": model.DramaMediaQueued})
		case job.Kind == model.DramaJobSegmentVideo:
			updated, err = tx.UpdateDramaSegmentRevision(job.ShotID, payload.Revision, map[string]any{"video_status": model.DramaMediaQueued})
		default:
			updated, err = tx.UpdateDramaCastRevision(job.CastID, payload.Revision, map[string]any{"image_status": model.DramaMediaQueued})
		}
		if err != nil {
			return err
		}
		if !updated {
			next.Status = model.DramaJobCanceled
		}
		return tx.BindDramaJobTask(&next, model.DramaJobRunning, job.TaskID)
	})
	if err != nil {
		return &dramaSyncDeferred{err: err}
	}
	*job = next
	return nil
}

func (r *dramaRun) recoverMediaPrepFailure(job *model.DramaJob, task *model.Task, payload dramaRevisionPayload) (bool, error) {
	if payload.KeyframePending && job.Kind == model.DramaJobSegmentVideo {
		if !dramaMediaTaskMatchesJob(task, job) {
			return true, r.failJob(job, "关键帧任务与当前作业不匹配，未继续生成视频")
		}
		held, err := dramaSubmissionHeld(r.s.repo, task)
		if err != nil {
			return true, &dramaSyncDeferred{err: err}
		}
		if held {
			return true, r.failJob(job, firstNonEmpty(task.Error, "关键帧任务待核对，未继续生成视频"))
		}
		return true, r.skipDramaKeyframe(job, payload, "关键帧生成失败")
	}
	if payload.SafeRewriting {
		payload.SafeRewriting = false
		if encoded, err := json.Marshal(payload); err == nil {
			job.PayloadJSON = string(encoded)
		}
		return true, r.failJob(job, "画面描述触发模型安全规范，请手动微调描述后重试")
	}
	return false, nil
}

// failJob 让失败落到具体镜头或设定上，进入“待处理”而不是卡住整条流水线。
func (r *dramaRun) failJob(job *model.DramaJob, reason string) error {
	now := time.Now()
	next := *job
	next.Status, next.FinishedAt, next.Error = model.DramaJobFailed, &now, truncateRunes(reason, 500)
	planning := job.Kind == model.DramaJobBible || job.Kind == model.DramaJobPlan
	pauseReason := "作品改编失败：" + truncateRunes(reason, 200)
	err := r.s.repo.Transaction(func(repo *repository.Repository) error {
		if planning && job.ScheduleToken != "" {
			if err := repo.PauseDramaPlanning(job, pauseReason); err != nil {
				return err
			}
		}
		if err := r.markFailedTarget(repo, &next); err != nil {
			return err
		}
		return repo.BindDramaJobTask(&next, job.Status, job.TaskID)
	})
	if errors.Is(err, repository.ErrDramaJobChanged) {
		return nil
	}
	if err != nil {
		return err
	}
	*job = next
	if planning {
		r.production.Status = model.DramaStatusPaused
		r.production.PauseReason = pauseReason
	}
	return nil
}

func (r *dramaRun) markFailedTarget(repo *repository.Repository, job *model.DramaJob) error {
	var revisionPayload dramaRevisionPayload
	var renderPayload dramaRenderRevision
	var payloadErr error
	switch job.Kind {
	case model.DramaJobCastImage, model.DramaJobSegmentPrompt, model.DramaJobSegmentVideo:
		payloadErr = json.Unmarshal([]byte(job.PayloadJSON), &revisionPayload)
	case model.DramaJobScript, model.DramaJobRender, model.DramaJobCompose:
		payloadErr = json.Unmarshal([]byte(job.PayloadJSON), &renderPayload)
	}
	// 作业载荷损坏时仍要把作业标成失败，避免调度器反复读取同一坏载荷而永远无法收敛。
	// 无法安全定位版本时不回写业务对象，原始失败原因保留在作业错误中供诊断。
	if payloadErr != nil {
		return nil
	}
	switch job.Kind {
	case model.DramaJobCastImage, model.DramaJobSegmentPrompt, model.DramaJobSegmentVideo:
		if job.Kind == model.DramaJobCastImage {
			_, err := repo.UpdateDramaCastRevision(job.CastID, revisionPayload.Revision, map[string]any{"image_status": model.DramaMediaFailed})
			return err
		}
		fields := map[string]any{"video_status": model.DramaMediaFailed, "video_error": job.Error}
		if job.Kind == model.DramaJobSegmentPrompt {
			fields = map[string]any{"prompt_status": model.DramaMediaFailed, "prompt_error": truncateRunes(job.Error, 300)}
			if draft := revisionPayload.PromptCheck.previousPrompt(repo, r.project.UserID, job.ProjectID); draft != "" && verifyDramaJobTimeline(repo, job) == nil {
				fields["video_prompt"], fields["prompt_status"] = draft, model.DramaPromptReview
				fields["prompt_seconds"] = revisionPayload.Seconds
				fields["prompt_content_duration_ms"] = production.ConfirmedSegmentEditPoint(draft, revisionPayload.ContentDurationMs)
				if revisionPayload.Rewrite != nil {
					return repo.ApplyDramaRewritePrompt(job.ProjectID, job.EpisodeID, job.ShotID, revisionPayload.Revision, fields)
				}
			}
		}
		_, err := repo.UpdateDramaSegmentRevision(job.ShotID, revisionPayload.Revision, fields)
		return err
	case model.DramaJobScript, model.DramaJobRender, model.DramaJobCompose:
		episode, err := repo.DramaEpisode(r.project.ID, job.EpisodeID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		if job.Kind == model.DramaJobCompose && (renderPayload.Incomplete || episode.Stage != model.DramaEpisodeRender) {
			return nil
		}
		_, err = repo.UpdateDramaEpisodeIfRevision(episode.ID, renderPayload.Revision, map[string]any{"error": truncateRunes(job.Error, 300)})
		return err
	}
	return nil
}

// recordDramaAttempt 追加一次提交记录；最多保留最近 20 次，供队列详情回看历次请求。
func recordDramaAttempt(job *model.DramaJob, taskID, status, reason string, cost int64) {
	var attempts []DramaJobAttempt
	_ = json.Unmarshal([]byte(job.AttemptsJSON), &attempts)
	if taskID != "" {
		for _, attempt := range attempts {
			if attempt.TaskID == taskID {
				return
			}
		}
	}
	attempts = append(attempts, DramaJobAttempt{TaskID: taskID, Status: status, Error: truncateRunes(reason, 500), CostMicrocredits: cost, At: time.Now().Format(time.RFC3339)})
	if len(attempts) > 20 {
		attempts = attempts[len(attempts)-20:]
	}
	encoded, _ := json.Marshal(attempts)
	job.AttemptsJSON = string(encoded)
}

func dramaAttemptRecorded(job *model.DramaJob, taskID string) bool {
	var attempts []DramaJobAttempt
	_ = json.Unmarshal([]byte(job.AttemptsJSON), &attempts)
	for _, a := range attempts {
		if a.TaskID == taskID {
			return true
		}
	}
	return false
}

// ===== 结果回写 =====

func (r *dramaRun) applyJob(job *model.DramaJob, task *model.Task) error {
	switch job.Kind {
	case model.DramaJobBible:
		return r.applyBibleResult(job, task)
	case model.DramaJobPlan:
		return r.applyPlan(job, task)
	case model.DramaJobScript:
		return r.applyScript(job, task)
	case model.DramaJobCastImage:
		return r.applyCastImage(job, task)
	case model.DramaJobCastExtract:
		return r.applyCastExtract(job, task)
	case model.DramaJobSegmentVideo:
		return r.applySegmentVideo(job, task)
	case model.DramaJobRender, model.DramaJobCompose:
		return r.applyRender(job, task)
	case model.DramaJobSegmentPrompt:
		return r.applySegmentPrompt(job, task)
	}
	return nil
}

// dramaTaskResource 从任务结果中取第一个媒体资源 ID；兼容 storageKey 与裸 resourceId 两种写法。
func dramaTaskResource(task *model.Task) (string, error) {
	if strings.TrimSpace(task.ResultJSON) == "" {
		return "", nil
	}
	var value any
	if err := json.Unmarshal([]byte(task.ResultJSON), &value); err != nil {
		return "", &dramaResultIssue{message: "媒体任务结果格式错误：" + err.Error()}
	}
	if id, _ := findTaskOutputResource(value, taskOutputMediaType(task.Type)); id != "" {
		return id, nil
	}
	var find func(any) string
	find = func(node any) string {
		switch item := node.(type) {
		case map[string]any:
			if id, ok := item["resourceId"].(string); ok && strings.TrimSpace(id) != "" {
				return strings.TrimSpace(id)
			}
			for _, child := range item {
				if id := find(child); id != "" {
					return id
				}
			}
		case []any:
			for _, child := range item {
				if id := find(child); id != "" {
					return id
				}
			}
		}
		return ""
	}
	return find(value), nil
}

// 任务成功只表示有结果。写版本记录和切换当前素材前，按作品所有者读取实际资源。
func (r *dramaRun) outputResource(resourceID, kind string) (*model.Resource, error) {
	if resourceID == "" {
		return nil, &dramaResultIssue{message: "生成任务没有返回媒体资源"}
	}
	resource, err := r.s.repo.ResourceForUser(r.project.UserID, resourceID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, &dramaResultIssue{message: "生成的媒体资源不存在或无权使用"}
	}
	if err != nil {
		return nil, fmt.Errorf("读取生成的媒体资源失败：%w", err)
	}
	if resource.Status != model.ResourceStatusReady || dramaResourceMediaKind(*resource) != kind {
		return nil, &dramaResultIssue{message: "生成的媒体资源尚未就绪或类型不匹配"}
	}
	return resource, nil
}

func (r *dramaRun) applyCastImage(job *model.DramaJob, task *model.Task) error {
	var payload dramaRevisionPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return &dramaResultIssue{message: "读取参考图任务版本失败：" + err.Error()}
	}
	cast, err := r.s.repo.DramaCast(r.project.ID, job.CastID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	id, err := dramaTaskResource(task)
	if err != nil {
		return err
	}
	resource, err := r.outputResource(id, "image")
	if err != nil {
		return err
	}
	// 版本始终入库；只有槽位仍在等待本任务时才切换当前参考图，用户期间发起的重做不会被旧结果覆盖。
	if err := r.s.repo.CreateDramaTake(&model.DramaTake{ID: newID(), ProjectID: r.project.ID, OwnerID: job.CastID, Kind: "cast", ResourceID: resource.ID, TaskID: task.ID, Prompt: truncateRunes(task.Prompt, 2000), CreatedAt: time.Now()}); err != nil {
		return err
	}
	if cast.Revision != payload.Revision || cast.Locked || !mediaBusyStatus(cast.ImageStatus) {
		return nil
	}
	// 有的模型会无视尺寸参数出方图：画幅明显不符时不设为当前参考图（否则会带进每个剧情段），
	// 若开启了自动切换备用模型且尚未切换过，先尝试换用支持目标画幅的备用图片模型重出一次；
	// 否则保留在版本记录里，设定标记失败并写明实际尺寸。
	ratio := r.castImageRatio(cast.Kind)
	if dramaImageRatioMismatch(resource.Width, resource.Height, ratio) {
		if !payload.ReplayOnly && !payload.UseFallbackModel && r.settings.AutoFallbackModel {
			if _, switched := r.resolveDramaCastFallback(cast, true); switched {
				payload.UseFallbackModel = true
				recordDramaAttempt(job, "", "auto_fallback_model", fmt.Sprintf("图片模型返回 %d×%d 与 %s 不符，已自动切换备用模型重绘", resource.Width, resource.Height, ratio), 0)
				return r.requeueMediaAfterPrep(job, payload, nil)
			}
		}
		return &dramaResultIssue{message: fmt.Sprintf("图片模型返回了 %d×%d（%s）的参考图，与要求的 %s 不符；结果已保留在版本记录中，请换用支持 %s 的图片模型后重新生成", resource.Width, resource.Height, dramaRatioLabel(fmt.Sprintf("%dx%d", resource.Width, resource.Height)), ratio, ratio)}
	}
	_, err = r.s.repo.UpdateDramaCastImage(r.project.ID, job.CastID, payload.Revision, []string{model.DramaMediaRunning, model.DramaMediaQueued}, map[string]any{"image_resource_id": resource.ID, "image_status": model.DramaMediaReady, "image_version": gorm.Expr("image_version + 1")})
	return err
}

func (r *dramaRun) applyRender(job *model.DramaJob, task *model.Task) error {
	var result timelineRenderResult
	if err := json.Unmarshal([]byte(task.ResultJSON), &result); err != nil {
		return &dramaResultIssue{message: "成片渲染结果格式错误：" + err.Error()}
	}
	if _, err := r.outputResource(result.ResourceID, "video"); err != nil {
		return err
	}
	episode, err := r.s.repo.DramaEpisode(r.project.ID, job.EpisodeID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return errDramaTargetRemoved
	}
	if err != nil {
		return err
	}
	if err := r.s.repo.CreateDramaTake(&model.DramaTake{ID: newID(), ProjectID: r.project.ID, OwnerID: episode.ID, Kind: "final", ResourceID: result.ResourceID, TaskID: task.ID, DurationMs: result.DurationMs, CreatedAt: time.Now()}); err != nil {
		return err
	}
	var payload dramaRenderRevision
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return &dramaResultIssue{message: "读取成片任务版本失败：" + err.Error()}
	}
	if episode.Revision != payload.Revision || (job.Kind == model.DramaJobRender && episode.Stage != model.DramaEpisodeRender) {
		return nil
	}
	fields := map[string]any{"final_resource_id": result.ResourceID, "subtitle_srt": result.SubtitleSRT, "final_stale": payload.Incomplete}
	if !payload.Incomplete && (episode.Stage == model.DramaEpisodeRender || episode.Stage == model.DramaEpisodeDone || (episode.Stage == model.DramaEpisodeVideo && !r.needsReview(episode) && !r.mediaHeld(episode) && !r.sampleBlocked(episode))) {
		fields["duration_ms"], fields["stage"], fields["error"] = result.DurationMs, model.DramaEpisodeDone, ""
	}
	_, err = r.s.repo.UpdateDramaEpisodeIfRevision(episode.ID, episode.Revision, fields)
	return err
}

// ===== 任务构建 =====

var errDramaContinuationPaused = errors.New("作业等待继续制作后提交后续任务")

// imageRequest 把某类参考图的期望画幅与分辨率换算到该类所用图片模型真正支持的尺寸；一轮调度内按模型、画幅与档位缓存。
func (r *dramaRun) imageRequest(kind string) dramaImageRequest {
	if r.imageSizes == nil {
		r.imageSizes = map[string]dramaImageRequest{}
	}
	choice, ratio, tier := r.settings.Models.imageFor(kind), r.castImageRatio(kind), r.settings.Assets.ResolutionFor(kind)
	key := dramaChoiceCacheKey(choice) + "|" + ratio + "|" + tier
	request, cached := r.imageSizes[key]
	if !cached {
		request = r.s.dramaImageRequestFor(choice, ratio, tier)
		r.imageSizes[key] = request
	}
	return request
}

func dramaChoiceCacheKey(choice DramaModelChoice) string {
	if choice.LogicalModelID != "" {
		return "l:" + choice.LogicalModelID
	}
	return "c:" + choice.ChannelID + ":" + choice.ModelKey
}

// castImageRatio 是设定参考图的期望画幅：场景与道具统一横版 16:9，角色按参考图方案。
func (r *dramaRun) castImageRatio(kind string) string {
	if kind == "character" {
		return r.settings.Assets.CharacterRatio
	}
	return production.AssetImageRatio
}

func (r *dramaRun) submitCastImage(job *model.DramaJob) (*model.Task, bool, error) {
	cast, err := r.s.repo.DramaCast(r.project.ID, job.CastID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, true, nil
		}
		return nil, false, err
	}
	if cast.Locked || cast.ImageStatus == model.DramaMediaReady || cast.ImageStatus == model.DramaMediaFailed || cast.ImageStatus == model.DramaMediaRunning {
		return nil, true, nil
	}
	var queuedPayload dramaRevisionPayload
	if job.PayloadJSON != "" {
		if err := json.Unmarshal([]byte(job.PayloadJSON), &queuedPayload); err != nil {
			return nil, false, dramaReject(err)
		} else if job.AutoRetry > 0 && queuedPayload.Revision != cast.Revision {
			return nil, true, nil
		}
	}
	queuedPayload.Revision = cast.Revision
	if encoded, encErr := json.Marshal(queuedPayload); encErr == nil {
		job.PayloadJSON = string(encoded)
	} else {
		job.PayloadJSON = encodeDramaRevision(cast.Revision)
	}
	if !dramaCastHasImageBrief(*cast) {
		// 没有外貌或外形描述时不凭名字和画风编造参考图，等补全后再生成。
		if cast.ImageStatus == model.DramaMediaQueued {
			if _, err := r.s.repo.UpdateDramaCastIf(cast.ID, []string{model.DramaMediaQueued}, map[string]any{"image_status": ""}); err != nil {
				return nil, false, err
			}
		}
		return nil, true, nil
	}
	assets := r.settings.Assets
	// 造型以所属角色参考图识别身份，年龄、体态和服装按本次造型，仍使用作品的参考图方案。
	var baseImage *model.DramaCast
	operation := "text_to_image"
	if cast.ParentID != "" {
		base, baseErr := r.s.repo.DramaCast(r.project.ID, cast.ParentID)
		if errors.Is(baseErr, gorm.ErrRecordNotFound) {
			return nil, false, dramaReject(errors.New("角色本体已被删除，无法生成造型参考图"))
		}
		if baseErr != nil {
			return nil, false, baseErr
		}
		// 底图还没生成：等角色本体参考图就绪后再排造型，保证同一张脸。
		if base.ImageStatus != model.DramaMediaReady || base.ImageResourceID == "" {
			return nil, true, nil
		}
		baseImage = base
		operation = "image_to_image"
	}
	prompt := buildDramaCastImagePrompt(r.settings, r.meta, *cast)
	if strings.TrimSpace(queuedPayload.SafeRewritePrompt) != "" {
		prompt = queuedPayload.SafeRewritePrompt
	}
	// 资产参考图统一横版 16:9，与作品画幅无关：场景要容纳完整空间，道具要留足展示余量。
	// 角色按参考图方案的画幅（内置方案均为 16:9，自定义方案可改）。画幅通过尺寸参数约束，
	// 不只靠提示词；模型给不出接近的尺寸时直接失败并说明原因，不退回模型默认的方图。
	ratio := r.castImageRatio(cast.Kind)
	imageChoice := r.settings.Models.imageFor(cast.Kind)
	if fallback, switched := r.resolveDramaCastFallback(cast, queuedPayload.UseFallbackModel); switched {
		imageChoice = fallback
	}
	request := r.s.dramaImageRequestFor(imageChoice, ratio, r.settings.Assets.ResolutionFor(cast.Kind))
	if request.Issue != "" {
		return nil, false, dramaReject(errors.New(request.Issue))
	}
	metadata := r.metadata(job)
	metadata["assetMode"], metadata["assetRatio"] = assets.Mode, ratio
	if assets.SourceSkillID != "" {
		metadata["assetSourceSkillId"], metadata["assetSourcePath"] = assets.SourceSkillID, assets.SourcePath
	}
	config := map[string]any{"count": "1"}
	request.apply(config)
	input := map[string]any{"config": config, "metadata": metadata}
	if baseImage != nil {
		ref, refErr := r.s.dramaResourceReference(r.project.UserID, baseImage.ImageResourceID, "参考图1", "reference_image")
		if refErr != nil {
			return nil, false, refErr
		}
		input["referenceImages"] = []any{ref}
	}
	task, err := r.createTaskWith(job, imageChoice, "image", operation, prompt, input)
	return task, false, err
}

func dramaRenderSize(aspect string) (int, int) {
	switch aspect {
	case "16:9":
		return 1920, 1080
	case "1:1":
		return 1080, 1080
	case "3:4":
		return 1080, 1440
	case "4:3":
		return 1440, 1080
	}
	return 1080, 1920
}

// 同一轮调度和批量放行只读取一次各视频模型的能力。
func (r *dramaRun) videoProfile(choice DramaModelChoice) (dramaVideoProfile, error) {
	key := dramaVideoProfileChoice(choice)
	if profile, ok := r.videoProfiles[key]; ok {
		return profile, nil
	}
	profile, err := r.s.dramaVideoProfile(choice)
	if err == nil {
		if r.videoProfiles == nil {
			r.videoProfiles = make(map[DramaModelChoice]dramaVideoProfile)
		}
		r.videoProfiles[key] = profile
	}
	return profile, err
}

func (s *Service) advanceDramaSchedule(ctx context.Context, productionRow *model.DramaProduction) error {
	project, err := s.repo.ProjectForUser(productionRow.UserID, productionRow.ProjectID)
	if err != nil {
		return err
	}
	stored, err := readStoredDramaSettings(productionRow.SettingsJSON)
	if err != nil {
		slog.Warn("drama scheduler skipped invalid settings", "project", productionRow.ProjectID, "error", err)
		return nil
	}
	run := &dramaRun{s: s, scheduleCtx: ctx, production: productionRow, project: project, settings: stored.DramaSettings, approval: stored.Approval, meta: parseDramaBibleMeta(productionRow.BibleJSON)}
	if run.approval.directed() {
		// A failed operation needs its own decision. Do not substitute another
		// model, request a rewrite or pay for an automatic regeneration.
		run.settings.AutoFallbackModel, run.settings.AutoSafeRewrite = false, false
		run.settings.FallbackModels = DramaFallbackModels{}
		run.settings.MediaRetries = 0
	}
	if run.approval.retrying() && productionRow.Status == model.DramaStatusRunning {
		// 只重试原工序。临时禁用会增加模型调用或切换模型的步骤，不改动用户保存的配置。
		run.settings.AutoFallbackModel, run.settings.AutoSafeRewrite, run.settings.KeyframeFirst = false, false, false
		run.settings.FallbackModels = DramaFallbackModels{}
	}
	run.pendingShotDeletes, err = s.repo.PendingDramaShotEpisodes(project.ID)
	if err != nil {
		return err
	}
	status := productionRow.Status
	if err := run.syncJobs(); err != nil {
		return err
	}
	if err := run.scheduleError(); err != nil {
		return err
	}
	if err := run.recoverPlanningCheckpoint(); err != nil {
		return err
	}
	allowGeneration := run.production.Status == model.DramaStatusRunning
	if allowGeneration {
		if err := normalizeLegacyCastImageStatus(s.repo, run.production.ProjectID); err != nil {
			return err
		}
		if err := run.loadCasts(); err != nil {
			return err
		}
		if !run.approval.retrying() {
			if err := run.plan(); err != nil {
				return err
			}
		}
		// plan 内分集失败会把作品置为暂停，本轮不能再按运行中派发生成任务。
		allowGeneration = run.production.Status == model.DramaStatusRunning
		now := time.Now()
		run.production.LastTickAt = &now
	}
	if err := s.repo.WithContext(ctx).ScheduleDramaJobs(run.production, run.newJobs); err != nil {
		return err
	}
	if err := run.dispatch(allowGeneration); err != nil {
		return err
	}
	return s.repo.WithContext(ctx).SaveDramaProductionProgress(run.production, status, run.production.Status != status)
}

// dramaJobContinued 表示结果需要同一作业再跑一轮（例如段提示词超长时自动精简），taskID 是已提交的新任务。
type dramaJobContinued struct{ taskID string }

func (e *dramaJobContinued) Error() string { return "作业继续运行：" + e.taskID }

// 降级决定随原作业落库，服务重启、视频退避和质检重做也不能为同一版本再次购买起幅图。
func (r *dramaRun) skipDramaKeyframe(job *model.DramaJob, payload dramaRevisionPayload, reason string) error {
	payload.KeyframePending, payload.KeyframeSkipped = false, true
	recordDramaAttempt(job, "", "keyframe_fallback", reason+"，已自动回退常规参考图生视频", 0)
	return r.requeueMediaAfterPrep(job, payload, nil)
}
