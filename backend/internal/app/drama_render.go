package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const dramaRenderOperation = "drama_standard_render"

type DramaRenderRequest struct {
	director         *dramaDirectorApproval
	Action           string `json:"action"`
	ExpectedRevision *int64 `json:"expectedRevision"`
	Snapshot         string `json:"snapshot"`
	OperationID      string `json:"operationId"`
}

type DramaRenderView struct {
	Revision    int64  `json:"revision"`
	Auto        bool   `json:"auto"`
	Ready       bool   `json:"ready"`
	Status      string `json:"status"`
	TaskID      string `json:"taskId,omitempty"`
	ResourceID  string `json:"resourceId,omitempty"`
	Progress    int    `json:"progress,omitempty"`
	Reason      string `json:"reason,omitempty"`
	SubtitleSRT string `json:"subtitleSrt,omitempty"`
	Snapshot    string `json:"snapshot"`
	VoiceCount  int    `json:"voiceCount"`
}

type dramaRenderSource struct {
	view       DramaRenderView
	state      model.DramaRenderState
	plan       dramaRenderPlan
	episode    *model.DramaEpisode
	running    bool
	archived   bool
	lease      string
	leaseUntil int64
}

func (s *Service) DramaRender(userID, projectID, episodeID string) (DramaRenderView, error) {
	source, err := loadDramaRender(s.repo, userID, projectID, episodeID)
	return source.view, err
}

// The director addresses a single episode. Never accept an arbitrary timeline,
// candidate ID or provider task from tool arguments.
func (s *Service) productionDramaRender(ctx context.Context, a productionAction) (productionResult, error) {
	var empty productionResult
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	if len(a.Params) != 0 {
		if err := decodeCloudAgentJSONObject(string(a.Params), &struct{}{}); err != nil {
			return empty, cloudAgentJSONArgumentError(err)
		}
	}
	src, err := loadDramaRender(s.repo.WithContext(ctx), a.UserID, a.ProjectID, a.ObjectID)
	if err != nil {
		return empty, err
	}
	if a.Action == "render_read" && a.Mode == "read" {
		return directorRenderResult(src), nil
	}
	if a.ObjectID == "" || a.OperationKey == "" || src.archived || (a.Mode != "prepare" && a.Mode != "execute") ||
		(a.Action != "render_start" && a.Action != "render_adopt") {
		return empty, BadAuthRequest("请指定当前剧集与支持的合成操作")
	}
	op := "agdrender-" + creationHash([]string{a.UserID, a.ProjectID, a.ObjectID, a.Action, a.OperationKey})
	v := src.view
	if a.Mode == "execute" {
		if a.Binding == nil || a.Binding.ObjectVersion == "" || a.Binding.AuthorizedMicrocredits != 0 || a.ApprovalID == "" ||
			(a.Binding.NativeJobID != "" && a.Binding.NativeJobID != op) {
			return empty, dramaRenderConflict()
		}
		// A reply may have been lost after the native transaction committed.
		// This operation identity cannot be supplied by the model.
		if src.state.OperationID == op {
			return directorRenderReceipt(a, src, op)
		}
		if a.Binding.ObjectVersion != v.Snapshot {
			return empty, dramaRenderConflict()
		}
	}
	if a.Version != "" && a.Version != v.Snapshot {
		return empty, dramaRenderConflict()
	}
	action := strings.TrimPrefix(a.Action, "render_")
	if action == "start" && !v.Ready {
		return empty, BadAuthRequest(firstNonEmpty(v.Reason, "当前版本已有合成候选，请查看原结果"))
	}
	if action == "adopt" && (v.Status != "succeeded" || v.ResourceID == "" || src.plan.digest == "") {
		return empty, dramaRenderConflict()
	}
	if a.Mode == "prepare" {
		preview := directorRenderResult(src)
		preview.TaskID, preview.ReceiptRef = "", ""
		preview.NativeJobID = op
		return preview, nil
	}
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	_, err = s.ChangeDramaRender(a.UserID, a.ProjectID, a.ObjectID, DramaRenderRequest{
		director: &dramaDirectorApproval{ctx, a},
		Action:   action, ExpectedRevision: &v.Revision, Snapshot: v.Snapshot, OperationID: op,
	})
	if err != nil {
		return empty, err
	}
	current, err := loadDramaRender(s.repo.WithContext(ctx), a.UserID, a.ProjectID, a.ObjectID)
	if err != nil {
		return empty, err
	}
	return directorRenderReceipt(a, current, op)
}

func directorRenderResult(src dramaRenderSource) productionResult {
	v, ep := src.view, src.episode
	adopted := v.Status == "succeeded" && v.ResourceID != "" && ep.FinalResourceID == v.ResourceID && !ep.FinalStale && ep.Stage == model.DramaEpisodeDone
	// Keep the subtitle document and timeline in the studio. Only return the
	// current task, candidate and selected version to the assistant.
	return productionResult{Version: v.Snapshot, TaskID: v.TaskID, ReceiptRef: v.ResourceID, Data: map[string]any{
		"episodeId": ep.ID, "revision": ep.Revision, "ready": v.Ready, "status": v.Status, "reason": truncateRunes(v.Reason, 240),
		"taskId": v.TaskID, "resourceId": v.ResourceID, "voiceCount": v.VoiceCount, "hasSubtitles": v.SubtitleSRT != "",
		"finalResourceId": ep.FinalResourceID, "finalStale": ep.FinalStale, "adopted": adopted,
		"requiresAdoption": v.Status == "succeeded" && !adopted, "plannedDurationMs": src.plan.timeline.DurationMs,
	}}
}

func directorRenderReceipt(a productionAction, src dramaRenderSource, op string) (productionResult, error) {
	if op == "" || src.state.OperationID != op || src.view.TaskID == "" ||
		(a.Binding != nil && a.Binding.TaskID != "" && a.Binding.TaskID != src.view.TaskID) {
		return productionResult{}, dramaRenderConflict()
	}
	result := directorRenderResult(src)
	result.NativeJobID = op
	switch src.view.Status {
	case "running", "queued":
		if a.Action != "render_start" {
			return result, dramaRenderConflict()
		}
		result.Pending = true
	case "succeeded":
		if a.Action == "render_adopt" && (src.episode.FinalResourceID != src.view.ResourceID || src.episode.FinalStale || src.episode.Stage != model.DramaEpisodeDone) {
			return result, dramaRenderConflict()
		}
	default:
		return result, NewAppError(409, "本集标准合成未交付，请核对原任务或已过期的输入")
	}
	return result, nil
}

func (s *Service) pollProductionDramaRender(ctx context.Context, a productionAction) (productionResult, error) {
	if a.Binding == nil || a.Binding.NativeJobID == "" || (a.Action != "render_start" && a.Action != "render_adopt") {
		return productionResult{}, dramaRenderConflict()
	}
	src, err := loadDramaRender(s.repo.WithContext(ctx), a.UserID, a.ProjectID, a.ObjectID)
	if err != nil {
		return productionResult{}, err
	}
	return directorRenderReceipt(a, src, a.Binding.NativeJobID)
}

// GET 和写操作按同一组原料构建快照。任务进度不参与摘要，任务标识、目标版本、
// 实际素材、音轨和项目状态均参与。旧页面无法采用另一项候选。
func loadDramaRender(repo *repository.Repository, userID, projectID, episodeID string) (dramaRenderSource, error) {
	var src dramaRenderSource
	project, err := repo.ProjectForUser(userID, projectID)
	if err != nil {
		return src, dramaLookupError(err)
	}
	row, err := repo.DramaProduction(project.ID)
	if err != nil {
		return src, dramaLookupError(err)
	}
	if row.UserID != userID || userID == "" || project.Type != "short-drama" {
		return src, NotFound("短剧不存在")
	}
	ep, err := repo.DramaEpisode(projectID, episodeID)
	if err != nil {
		return src, dramaLookupError(err)
	}
	state, err := repo.DramaRenderState(userID, projectID, episodeID)
	if err != nil {
		return src, err
	}
	plan, err := readDramaRenderPlan(repo, row, ep)
	if err != nil {
		return src, err
	}
	src.state, src.episode, src.plan = state, ep, plan
	src.running = row.Status == model.DramaStatusRunning
	src.lease, src.leaseUntil = row.ScheduleToken, row.ScheduleUntil
	v := &src.view
	*v = DramaRenderView{Revision: ep.Revision, Auto: state.Auto, Ready: plan.reason == "", Status: "idle", TaskID: state.TaskID, Reason: plan.reason, VoiceCount: plan.voiceCount}
	v.Snapshot = creationHash([]any{projectID, episodeID, ep.Revision, ep.FinalResourceID, ep.Stage, row.Status, row.SampleApproved, state.Revision, state.TaskID, plan.digest})
	if project.Status == model.ProjectStatusArchived {
		v.Ready, v.Reason = false, "项目已归档"
		src.archived = true
		src.running = false
	} else if _, err := renderFfmpegBinary(); v.Ready && (err != nil || !mediaProbeAvailable()) {
		v.Ready, v.Reason = false, "后台合成需安装 FFmpeg 和 ffprobe，可在本机精剪导出"
	}
	if state.TaskID == "" {
		return src, nil
	}
	task, err := repo.TaskForUser(userID, state.TaskID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		v.Status, v.Reason = "failed", "原合成任务不存在，可重新合成"
		return src, nil
	}
	if err != nil {
		return src, err
	}
	if task.Type != model.TaskTypeTimelineRender || task.ProjectID != projectID || task.RequestID != episodeID || task.Operation != dramaRenderOperation || task.BillingOrderID != "" || task.Provider != "local" || task.SubmissionHash != state.InputDigest {
		return src, NotFound("当前合成任务不属于本集")
	}
	v.Progress = task.Progress
	v.Status = string(task.Status)
	switch task.Status {
	case model.TaskStatusQueued, model.TaskStatusRunning:
		v.Ready = false
		v.Reason = task.Stage
	case model.TaskStatusCancelled, model.TaskStatusFailed:
		v.Reason = task.Error
	case model.TaskStatusSucceeded:
		var result timelineRenderResult
		if json.Unmarshal([]byte(task.ResultJSON), &result) != nil || result.ResourceID == "" {
			v.Status, v.Reason = "failed", "合成结果缺失，请重新合成"
			return src, nil
		}
		video, err := repo.ResourceForUser(userID, result.ResourceID)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return src, err
		}
		if err != nil || video.Kind != "video" || video.MimeType != "video/mp4" || video.Status != model.ResourceStatusReady || video.DurationMs <= 0 || video.DurationMs != result.DurationMs {
			v.Status, v.Reason = "failed", "合成视频不可用，请检查资源后重试"
			return src, nil
		}
		v.ResourceID, v.SubtitleSRT = video.ID, result.SubtitleSRT
		// 提交时的快照尚未包含成片，不能拿它批准完成后才出现的候选。
		v.Snapshot = creationHash([]any{v.Snapshot, video.ID, video.ETag, video.DurationMs, result.SubtitleSRT})
		if state.TaskRevision != ep.Revision || plan.digest != state.InputDigest {
			v.Status, v.Reason = "stale", firstNonEmpty(plan.reason, "分镜、片段或配音已变化，旧候选仅供查看")
		} else {
			v.Ready = false
		}
	default:
		return src, BadAuthRequest("合成任务状态无效")
	}
	return src, nil
}

func dramaRenderConflict() error {
	return NewAppError(409, "本集或合成任务已经变化，请刷新后重试")
}

func (s *Service) ChangeDramaRender(userID, projectID, episodeID string, req DramaRenderRequest) (DramaRenderView, error) {
	if req.ExpectedRevision == nil || *req.ExpectedRevision < 0 || len(req.Snapshot) != 64 || req.OperationID != strings.TrimSpace(req.OperationID) || req.OperationID == "" || len(req.OperationID) > 96 {
		return DramaRenderView{}, BadAuthRequest("请提供有效的集版本、合成快照和操作号")
	}
	return s.updateDramaRender(userID, projectID, episodeID, req, nil)
}

func (s *Service) updateDramaRender(userID, projectID, episodeID string, req DramaRenderRequest, schedule *model.DramaProduction) (DramaRenderView, error) {
	automatic := schedule != nil
	var zero DramaRenderView
	initial, err := loadDramaRender(s.repo, userID, projectID, episodeID)
	if err != nil {
		return zero, err
	}
	digest := creationHash(req)
	if !automatic && initial.state.OperationID == req.OperationID {
		if initial.state.OperationHash != digest {
			return zero, dramaRenderConflict()
		}
		return initial.view, nil
	}
	if !automatic && (*req.ExpectedRevision != initial.view.Revision || initial.view.Snapshot != req.Snapshot) {
		return zero, dramaRenderConflict()
	}
	var task *model.Task
	var policy RuntimePolicySetting
	if req.Action == "start" {
		if automatic && (!initial.running || !initial.state.Auto || !initial.view.Ready || initial.episode.Stage != model.DramaEpisodeRender || (initial.state.TaskID != "" && initial.state.TaskRevision == initial.view.Revision)) {
			return initial.view, nil
		}
		if !initial.view.Ready {
			return zero, BadAuthRequest(firstNonEmpty(initial.view.Reason, "已经有该版本的候选，请直接查看"))
		}
		policy, err = s.RuntimePolicy()
		if err != nil {
			return zero, err
		}
		task, err = s.CreateTimelineRenderTask(userID, TimelineRenderCreateRequest{ProjectID: projectID, Timeline: initial.plan.timeline, prepareOnly: true})
		if err != nil {
			return zero, err
		}
		task.Prompt = fmt.Sprintf("短剧第 %d 集 · 后台标准成片", initial.episode.Number)
		task.Operation, task.RequestID, task.SubmissionHash = dramaRenderOperation, episodeID, initial.plan.digest
	}
	cancelID := ""
	if task != nil {
		s.storageMu.Lock()
	}
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		if err := req.director.check(tx); err != nil {
			return err
		}
		if err := tx.LockDramaRender(userID, projectID, episodeID); err != nil {
			return dramaLookupError(err)
		}
		src, err := loadDramaRender(tx, userID, projectID, episodeID)
		if err != nil {
			return err
		}
		state, v := src.state, src.view
		if !automatic && state.OperationID == req.OperationID {
			if state.OperationHash != digest {
				return dramaRenderConflict()
			}
			return nil
		}
		if v.Snapshot != initial.view.Snapshot {
			return dramaRenderConflict()
		}
		if src.archived && req.Action != "disable" && req.Action != "cancel" {
			return BadAuthRequest("项目已归档")
		}
		switch req.Action {
		case "enable":
			if !src.running {
				return BadAuthRequest("请在制作运行时开启自动合成")
			}
			state.Auto = true
		case "disable":
			state.Auto = false
		case "start":
			if !v.Ready || (automatic && (!state.Auto || !src.running)) {
				return dramaRenderConflict()
			}
			if automatic && (schedule.ScheduleToken == "" || schedule.ScheduleToken != src.lease || src.leaseUntil <= time.Now().UnixMilli()) {
				return repository.ErrDramaJobChanged
			}
			if err := requireStoredFileCapacityWhileLocked(tx, userID, task.Type, policy); err != nil {
				return err
			}
			if err := createTaskWithStorageQuotaRepository(tx, task, nil, policy); err != nil {
				return err
			}
			state.TaskID, state.TaskRevision, state.InputDigest = task.ID, v.Revision, src.plan.digest
		case "cancel":
			// 此处只可撤销已经核对过的本地、无账单时间线任务。与停用自动合成原子提交。
			if v.Status != "queued" && v.Status != "running" {
				return dramaRenderConflict()
			}
			now := time.Now()
			ok, err := tx.CancelTaskIfStatus(userID, state.TaskID, model.TaskStatus(v.Status), now, model.TaskCancellationIntent{Source: model.TaskCancellationUserRequest, ActorID: userID, RequestedAt: now})
			if err != nil {
				return err
			}
			if !ok {
				return dramaRenderConflict()
			}
			cancelID, state.Auto = state.TaskID, false
		case "adopt":
			if v.Status != "succeeded" || v.ResourceID == "" || src.plan.digest == "" || src.plan.digest != state.InputDigest {
				return dramaRenderConflict()
			}
			if src.episode.FinalResourceID != v.ResourceID || src.episode.FinalStale {
				if err := adoptDramaRender(tx, src); err != nil {
					return err
				}
				state.TaskRevision = v.Revision + 1
			}
		default:
			return BadAuthRequest("未知的合成操作")
		}
		if !automatic {
			state.OperationID, state.OperationHash = req.OperationID, digest
		}
		return tx.SaveDramaRenderState(&state)
	})
	if task != nil {
		s.storageMu.Unlock()
	}
	if errors.Is(err, repository.ErrActiveTaskLimit) {
		return zero, BadAuthRequest("同时运行的任务数已达上限，请稍后重新合成")
	}
	if errors.Is(err, repository.ErrTaskStateConflict) {
		return zero, dramaRenderConflict()
	}
	if err != nil {
		return zero, err
	}
	if cancelID != "" {
		s.cancelActiveTask(cancelID)
	}
	if task != nil {
		s.wakeTaskDispatcher()
	}
	if req.Action == "enable" || req.Action == "adopt" {
		s.wakeDramaScheduler()
	}
	return s.DramaRender(userID, projectID, episodeID)
}

func adoptDramaRender(tx *repository.Repository, src dramaRenderSource) error {
	ep, v := src.episode, src.view
	media, err := tx.ResourceForUser(src.state.UserID, v.ResourceID)
	if err != nil {
		return err
	}
	updated, err := tx.UpdateDramaEpisodeIfRevision(ep.ID, ep.Revision, map[string]any{
		"stage": model.DramaEpisodeDone, "final_resource_id": media.ID, "duration_ms": media.DurationMs,
		"subtitle_srt": v.SubtitleSRT, "final_stale": false, "error": "", "revision": ep.Revision + 1,
	})
	if err != nil {
		return err
	}
	if !updated {
		return dramaRenderConflict()
	}
	if ep.Number == 1 {
		return tx.InvalidateDramaSample(ep.ProjectID)
	}
	return nil
}

// 自动出样只排本地任务，独立于已退场的 compose/旧 render 作业；不会触发上游。
func (r *dramaRun) scheduleStandardRender() {
	if r.production.Status != model.DramaStatusRunning || r.approval.retrying() {
		return
	}
	ids, err := r.s.repo.PendingDramaRenders(r.project.UserID, r.project.ID)
	if err != nil {
		slog.Warn("drama render plan unavailable", "project", r.project.ID, "error", err)
		return
	}
	for _, id := range ids {
		if r.scheduleError() != nil {
			return
		}
		if !r.authorizedDirectorRender(id) {
			continue
		}
		v, err := r.s.updateDramaRender(r.project.UserID, r.project.ID, id, DramaRenderRequest{Action: "start"}, r.production)
		if err != nil {
			slog.Warn("drama automatic render deferred", "project", r.project.ID, "episode", id, "error", err)
			continue
		}
		if v.Status == "queued" {
			break
		}
	}
}
