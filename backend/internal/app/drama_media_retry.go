package app

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

var (
	dramaMediaBackoff = [...]time.Duration{5 * time.Second, 15 * time.Second, 30 * time.Second}
	dramaTextBackoff  = [...]time.Duration{3 * time.Second, 10 * time.Second, 25 * time.Second}
)

func dramaMediaRetryDelay(attempt int) time.Duration {
	if attempt < len(dramaMediaBackoff) {
		return dramaMediaBackoff[attempt]
	}
	// 当用户将自动重试调高至 4-5 次时，拉长退避窗口扛住高峰期通道抖动。
	if attempt == len(dramaMediaBackoff) {
		return 90 * time.Second
	}
	return 180 * time.Second
}

func dramaRetryScopeIncludes(scope, kind string) bool {
	switch scope {
	case "images":
		return kind == model.DramaJobCastImage
	case "videos":
		return kind == model.DramaJobSegmentVideo
	case "all":
		return isDramaTextJob(kind) || kind == model.DramaJobCastImage || kind == model.DramaJobSegmentVideo
	}
	return false
}

// 报价和执行共用同一范围。历史失败、已替换的版本、锁定素材都不再是重试目标。
func approvedDramaRetryJobs(repo *repository.Repository, projectID, scope string) ([]model.DramaJob, error) {
	jobs, err := repo.LatestFailedDramaJobs(projectID)
	if err != nil {
		return nil, err
	}
	row, err := repo.DramaProduction(projectID)
	if err != nil {
		return nil, err
	}
	casts, err := repo.DramaCasts(projectID)
	if err != nil {
		return nil, err
	}
	segments, err := repo.FailedDramaSegments(projectID, 0)
	if err != nil {
		return nil, err
	}
	episodes, err := repo.DramaEpisodes(projectID)
	if err != nil {
		return nil, err
	}
	revisions := map[string]int64{}
	for _, c := range casts {
		if !c.Locked && c.ImageStatus == model.DramaMediaFailed {
			revisions[dramaJobKey(model.DramaJobCastImage, "", "", c.ID)] = c.Revision
		}
	}
	for _, seg := range segments {
		if seg.PromptStatus == model.DramaMediaFailed {
			revisions[dramaJobKey(model.DramaJobSegmentPrompt, seg.EpisodeID, seg.ID, "")] = seg.Revision
		}
		if seg.VideoStatus == model.DramaMediaFailed {
			revisions[dramaJobKey(model.DramaJobSegmentVideo, seg.EpisodeID, seg.ID, "")] = seg.Revision
		}
	}
	for _, ep := range episodes {
		if ep.Stage == model.DramaEpisodeScript && ep.Error != "" {
			revisions[dramaJobKey(model.DramaJobScript, ep.ID, "", "")] = ep.Revision
		}
	}
	result := make([]model.DramaJob, 0, len(jobs))
	for _, j := range jobs {
		if !dramaRetryScopeIncludes(scope, j.Kind) {
			continue
		}
		switch j.Kind {
		case model.DramaJobBible:
			if row.Stage != model.DramaStageBible {
				continue
			}
		case model.DramaJobPlan:
			var plan dramaTextJobPayload
			if row.PlanDone || json.Unmarshal([]byte(j.PayloadJSON), &plan) != nil || plan.Start != row.PlanCursor {
				continue
			}
		case model.DramaJobCastExtract:
			// submitCastExtract 只会为原作业中的空白设定请求文本。
		default:
			rev, ok := revisions[dramaJobKey(j.Kind, j.EpisodeID, j.ShotID, j.CastID)]
			var payload dramaRevisionPayload
			if !ok || json.Unmarshal([]byte(j.PayloadJSON), &payload) != nil || payload.Revision != rev {
				continue
			}
		}
		result = append(result, j)
	}
	return result, nil
}

func (s *Service) queueApprovedDramaRetries(tx *repository.Repository, row *model.DramaProduction, scope string, grant *dramaApproval, models DramaModels) (map[string]any, error) {
	jobs, err := approvedDramaRetryJobs(tx, row.ProjectID, scope)
	if err != nil {
		return nil, err
	}
	if len(jobs) == 0 {
		return nil, BadAuthRequest("当前范围内没有可重试的失败作业")
	}
	grant.RetryScope, grant.RetryJobs = scope, make(map[string]dramaRetryTarget, len(jobs))
	var casts, segments int
	for i := range jobs {
		job := &jobs[i]
		var payload dramaRevisionPayload
		if job.PayloadJSON != "" {
			if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
				return nil, err
			}
		}
		grant.RetryJobs[job.ID] = dramaRetryTarget{Kind: job.Kind, Revision: payload.Revision}
		if job.Kind == model.DramaJobCastImage {
			casts++
		} else if job.Kind == model.DramaJobSegmentVideo || job.Kind == model.DramaJobSegmentPrompt {
			segments++
		}
		if err := s.requeueApprovedDramaJob(tx, row.UserID, job, payload, models); err != nil {
			return nil, err
		}
	}
	return map[string]any{"jobs": len(jobs), "segments": segments, "casts": casts}, nil
}

func (s *Service) requeueApprovedDramaJob(tx *repository.Repository, userID string, job *model.DramaJob, payload dramaRevisionPayload, models DramaModels) error {
	previous := job.TaskID
	job.RunWhilePaused = false
	replay := false
	if previous != "" {
		task, err := tx.TaskForUser(userID, previous)
		if err != nil {
			return err
		}
		if !dramaTaskMatchesJob(task, job) {
			return BadAuthRequest("原任务与当前短剧作业不匹配")
		}
		if task.Status == model.TaskStatusCancelled {
			return BadAuthRequest("原任务已取消，不能按失败作业重试")
		}
		replay = task.Status == model.TaskStatusSucceeded
		if dramaMediaTaskMatchesJob(task, job) {
			resourceID, err := dramaTaskResource(task)
			if err != nil {
				return err
			}
			save := task.Status == model.TaskStatusFailed && resourceID == "" && task.MediaRecoveryJSON != ""
			if replay || resourceID != "" || save {
				if err := resumeDramaMediaJob(tx, job, false); err != nil {
					return err
				}
				if save {
					if s.IsDraining() {
						return BadAuthRequest("当前无法恢复作品保存，请稍后再试")
					}
					return s.requeueManualTaskMedia(tx, task)
				}
				return nil
			}
		}
		if !replay && task.Status != model.TaskStatusFailed {
			return repository.ErrDramaJobChanged
		}
		if !replay {
			held, err := dramaSubmissionHeld(tx, task)
			if err != nil {
				return err
			}
			if held {
				return BadAuthRequest("原任务受理结果尚未核实，请先核对原单")
			}
		}
		// 与网页重试一致，已成功的文本优先重放。审批时已换模型才重新生成，
		// 同时更新改写作业中固化的选模，仍沿用原作业 ID 的单次授权和计费检查。
		if choice, ok := dramaTextChoiceForJob(models, job.Kind); replay && ok {
			replay, err = dramaTextTaskUsesChoice(task, choice)
			if err != nil {
				return err
			}
			if !replay {
				job.PayloadJSON, _, err = refreshDramaJobTextModel(*job, choice)
				if err != nil {
					return err
				}
			}
		}
	}
	job.Status, job.Error, job.FinishedAt, job.NextRetryAt = model.DramaJobRunning, "", nil, nil
	if !replay {
		job.Status, job.TaskID, job.StartedAt, job.CostMicrocredits = model.DramaJobQueued, "", nil, 0
	}
	var err error
	updated := true
	switch job.Kind {
	case model.DramaJobCastImage:
		updated, err = tx.UpdateDramaCastImage(job.ProjectID, job.CastID, payload.Revision, []string{model.DramaMediaFailed}, map[string]any{"image_status": model.DramaMediaQueued})
	case model.DramaJobSegmentVideo:
		updated, err = tx.UpdateDramaSegmentRevision(job.ShotID, payload.Revision, map[string]any{"video_status": model.DramaMediaQueued, "video_error": ""})
	case model.DramaJobSegmentPrompt:
		status := ""
		if replay {
			status = model.DramaMediaRunning
		} else if payload.Rewrite != nil {
			status = model.DramaMediaQueued
		}
		updated, err = tx.UpdateDramaSegmentRevision(job.ShotID, payload.Revision, map[string]any{"prompt_status": status, "prompt_error": ""})
	case model.DramaJobScript:
		updated, err = tx.UpdateDramaEpisodeIfRevision(job.EpisodeID, payload.Revision, map[string]any{"error": ""})
	}
	if err != nil {
		return err
	}
	if !updated {
		return repository.ErrDramaJobChanged
	}
	return tx.BindDramaJobTask(job, model.DramaJobFailed, previous)
}

// 同一批中已取消、受理不明或仍有原单待核对的目标不得被后续的批量 UPDATE 重新排队。
type dramaRetryHolds struct {
	episodes []string
	segments []string
	casts    []string
}

func (h *dramaRetryHolds) add(job *model.DramaJob) {
	if job.Kind == model.DramaJobCastImage {
		h.casts = append(h.casts, job.CastID)
	} else {
		h.segments = append(h.segments, job.ShotID)
	}
}

// 从流水线按段重试时也必须先查原单。只恢复原任务下载的段不改修订、不重选模型，
// 不随同批的新请求解锁整集。等确认的目标不影响其他无依赖段。
type dramaSegmentRecovery struct {
	job      model.DramaJob
	download *model.Task
}

func (s *Service) planDramaSegmentRecovery(repo *repository.Repository, work dramaSegmentWork, episodeID string, indexes []int) ([]int, []dramaSegmentRecovery, int, error) {
	project := work.project
	rows, err := repo.SelectedDramaVideosForUpdate(project.ID, episodeID, indexes, work.retryFailed)
	if err != nil {
		return nil, nil, 0, err
	}
	failed := make(map[string]model.DramaSegment)
	for _, row := range rows {
		known, ok := work.known[row.SegmentIndex]
		if !ok || row.ID != known.ID || row.Revision != known.Revision || row.PromptStatus != known.PromptStatus || row.VideoStatus != known.VideoStatus || row.VideoResourceID != known.VideoResourceID {
			return nil, nil, 0, repository.ErrDramaSegmentChanged
		}
		if row.VideoStatus == model.DramaMediaFailed {
			failed[row.ID] = row
		}
	}
	if len(failed) == 0 {
		return indexes, nil, 0, nil
	}
	jobs, err := repo.RecentDramaSegmentJobs(project.ID, episodeID)
	if err != nil {
		return nil, nil, 0, err
	}
	skip := map[int]bool{}
	var recovery []dramaSegmentRecovery
	for _, job := range jobs {
		row, selected := failed[job.ShotID]
		if !selected || job.Kind != model.DramaJobSegmentVideo || job.Status != model.DramaJobFailed || job.TaskID == "" {
			continue
		}
		index := row.SegmentIndex
		task, err := repo.TaskForUser(project.UserID, job.TaskID)
		if err != nil {
			return nil, nil, 0, err
		}
		var payload dramaRevisionPayload
		if json.Unmarshal([]byte(job.PayloadJSON), &payload) != nil || payload.Revision != row.Revision || !dramaTaskMatchesJob(task, &job) {
			return nil, nil, 0, NewAppError(409, "原任务与当前剧情段不匹配，请刷新后核对")
		}
		if task.Status != model.TaskStatusFailed && task.Status != model.TaskStatusSucceeded {
			skip[index] = true
			continue
		}
		if dramaMediaTaskMatchesJob(task, &job) {
			resource, err := dramaTaskResource(task)
			if err != nil {
				return nil, nil, 0, err
			}
			// 已经保存在段上的视频可明确请求重拍。未交付的结果先找回，不能把“重试失败项”变成重购。
			if resource != "" && (work.retryFailed || resource != row.VideoResourceID) {
				recovery = append(recovery, dramaSegmentRecovery{job: job})
				skip[index] = true
				continue
			}
			if task.Status == model.TaskStatusFailed && resource == "" && task.MediaRecoveryJSON != "" {
				if s.IsDraining() || project.Status == model.ProjectStatusArchived {
					return nil, nil, 0, BadAuthRequest("当前无法恢复作品保存，请检查项目和服务状态")
				}
				recovery = append(recovery, dramaSegmentRecovery{job: job, download: task})
				skip[index] = true
				continue
			}
			if task.Status == model.TaskStatusSucceeded && resource == "" {
				skip[index] = true
				continue
			}
		} else if task.Type != "canvas_text" || payload.SafeRewritten == 0 {
			return nil, nil, 0, NewAppError(409, "原媒体任务与当前剧情段不匹配，请核对任务记录")
		}
		if task.Status != model.TaskStatusSucceeded {
			wait, err := dramaSubmissionHeld(repo, task)
			if err != nil {
				return nil, nil, 0, err
			}
			if wait {
				skip[index] = true
			}
		}
	}
	fresh := make([]int, 0, len(indexes)-len(skip))
	for _, index := range indexes {
		if !skip[index] {
			fresh = append(fresh, index)
		}
	}
	if len(fresh)+len(recovery) == 0 {
		return nil, nil, 0, NewAppError(409, "所选任务已取消或上游受理结果不明，请先核对原单")
	}
	return fresh, recovery, len(skip) - len(recovery), nil
}

func (s *Service) recoverDramaSegmentWork(repo *repository.Repository, items []dramaSegmentRecovery) error {
	for _, item := range items {
		if err := resumeDramaMediaJob(repo, &item.job, false); err != nil {
			return err
		}
		if item.download != nil {
			if err := s.requeueManualTaskMedia(repo, item.download); err != nil {
				return err
			}
		}
	}
	return nil
}

// 生成失败不一定意味着供应商没有受理。优先尊重实际提交凭据，不能因超时、退费或换模型直接再发。
func dramaSubmissionHeld(repo *repository.Repository, task *model.Task) (bool, error) {
	if task.Status != model.TaskStatusFailed || task.MediaRecoveryJSON != "" {
		return true, nil
	}
	diagnostic := taskExecutionDiagnostic(task)
	if diagnostic == nil && strings.TrimSpace(task.ExecutionDiagnosticJSON) != "" {
		return true, nil
	}
	if diagnostic != nil && (diagnostic.RetryClass == "recover_result" || diagnostic.Phase == "cancellation") {
		return true, nil
	}
	if task.BillingOrderID != "" {
		order, err := repo.BillingOrder(task.BillingOrderID)
		if err != nil {
			return true, err
		}
		if order.TaskID != task.ID || order.UserID != task.UserID || order.Status == model.BillingStatusUncertain {
			return true, nil
		}
	}
	attempt, err := repo.LatestRouteAttempt(task.ID)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return true, err
	}
	accepted := task.ProviderRequestID != ""
	if attempt != nil {
		switch attempt.DispatchState {
		case "submission_unknown":
			return true, nil
		case "not_sent", "rejected_no_job":
			return accepted, nil
		case "accepted":
			accepted = true
		}
	}
	if diagnostic != nil {
		if diagnostic.SubmissionOutcome == "unknown" || diagnostic.RetryClass == "reconcile_submission" || diagnostic.Code == string(agentModelFailureSubmission) {
			return true, nil
		}
		accepted = accepted || diagnostic.TaskSubmitted
	}
	if !accepted && diagnostic != nil && diagnostic.SubmissionOutcome == "not_submitted" {
		return false, nil
	}
	// 无扣费单的文本工序可能在已返回本地结果后失败，例如技能选章。
	if !accepted && attempt == nil && diagnostic == nil && task.Type == "canvas_text" && task.BillingOrderID == "" && task.ResultJSON != "" {
		return false, nil
	}
	call, err := repo.LatestAPICallForTask(task.ID)
	if err != nil {
		return true, err
	}
	if call.ProviderStatus == "failed" || call.ErrorCode == "task_failed" {
		return false, nil
	}
	// 缺少路由凭据的旧任务也必须有明确拒绝回执，不能从展示文案猜测是否可重发。
	return accepted || call.Status != model.ApiCallStatusFailed || call.StatusCode < 400, nil
}

// 同版视频失败时复用该作业已付费的起幅图或已完成的降级决定。
// 后续的 RetryFailedDramaSegments 会把段状态同步改回 queued。
func requeueDramaVideoWithOpening(tx *repository.Repository, job *model.DramaJob) error {
	var payload dramaRevisionPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return err
	}
	if payload.KeyframeResourceID == "" && !payload.KeyframeSkipped {
		return nil
	}
	segment, err := tx.DramaSegment(job.ProjectID, job.ShotID)
	if err != nil {
		return err
	}
	if segment.Revision != payload.Revision || segment.VideoStatus != model.DramaMediaFailed {
		return repository.ErrDramaJobChanged
	}
	previous := job.TaskID
	job.Status, job.TaskID, job.Error = model.DramaJobQueued, "", ""
	job.StartedAt, job.FinishedAt, job.NextRetryAt = nil, nil, nil
	job.CostMicrocredits, job.RunWhilePaused = 0, false
	return tx.BindDramaJobTask(job, model.DramaJobFailed, previous)
}

// 优先重放已生成的媒体或恢复原单保存。只有没产生结果的失败才交给后续的重新生成。
func (s *Service) retryDramaMediaResults(tx *repository.Repository, project *model.Project, targets repository.DramaRetryTargets, includePrompts bool, held *dramaRetryHolds) (int, int, error) {
	jobs, err := tx.LatestFailedDramaMediaJobs(project.ID, targets)
	if err != nil {
		return 0, 0, err
	}
	var segments, casts int
	for i := range jobs {
		job := &jobs[i]
		task, err := tx.TaskForUser(project.UserID, job.TaskID)
		if err != nil {
			return 0, 0, err
		}
		if !dramaMediaTaskMatchesJob(task, job) {
			// 合规润色只是媒体前置步骤。已确认失败的文本可以重排，但不能作为成片恢复。
			var payload dramaRevisionPayload
			if !dramaTaskMatchesJob(task, job) || task.Type != "canvas_text" || json.Unmarshal([]byte(job.PayloadJSON), &payload) != nil || payload.SafeRewritten == 0 {
				return 0, 0, BadAuthRequest("原媒体任务与当前作业不匹配，请核对任务记录")
			}
			if task.Status != model.TaskStatusSucceeded {
				wait, err := dramaSubmissionHeld(tx, task)
				if err != nil {
					return 0, 0, err
				}
				if wait {
					held.add(job)
				}
			}
			continue
		}
		if task.Status != model.TaskStatusSucceeded && task.Status != model.TaskStatusFailed {
			held.add(job)
			continue
		}
		var save bool
		if task.Status == model.TaskStatusFailed {
			resourceID, resourceErr := dramaTaskResource(task)
			if resourceErr != nil {
				return 0, 0, resourceErr
			}
			save = resourceID == "" && task.MediaRecoveryJSON != ""
			if resourceID == "" && !save {
				wait, err := dramaSubmissionHeld(tx, task)
				if err != nil {
					return 0, 0, err
				}
				if wait {
					held.add(job)
				} else if job.Kind == model.DramaJobSegmentVideo {
					if err := requeueDramaVideoWithOpening(tx, job); err != nil {
						return 0, 0, err
					}
				}
				continue
			}
		}
		if err := resumeDramaMediaJob(tx, job, includePrompts && !slices.Contains(held.segments, job.ShotID)); err != nil {
			return 0, 0, err
		}
		if save {
			if s.IsDraining() || project.Status == model.ProjectStatusArchived {
				return 0, 0, BadAuthRequest("当前无法恢复作品保存，请检查项目和服务状态")
			}
			if err := s.requeueManualTaskMedia(tx, task); err != nil {
				return 0, 0, err
			}
		}
		if job.Kind == model.DramaJobCastImage {
			casts++
		} else {
			segments++
		}
	}
	return segments, casts, nil
}

func dramaMediaTaskMatchesJob(task *model.Task, job *model.DramaJob) bool {
	if !dramaTaskMatchesJob(task, job) {
		return false
	}
	if job.Kind == model.DramaJobCastImage {
		return task.Type == "canvas_image"
	}
	var payload dramaRevisionPayload
	if job.Kind != model.DramaJobSegmentVideo || json.Unmarshal([]byte(job.PayloadJSON), &payload) != nil {
		return false
	}
	if !payload.KeyframePending {
		return task.Type == "canvas_video"
	}
	var input struct {
		Metadata struct {
			Keyframe bool `json:"dramaKeyframe"`
		} `json:"metadata"`
	}
	return task.Type == "canvas_image" && json.Unmarshal([]byte(task.InputJSON), &input) == nil && input.Metadata.Keyframe
}

func resumeDramaMediaJob(tx *repository.Repository, job *model.DramaJob, includePrompts bool) error {
	var payload dramaRevisionPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return err
	}
	if !payload.KeyframePending {
		payload.ReplayOnly = true
		encoded, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		job.PayloadJSON = string(encoded)
	}
	var updated bool
	var err error
	if job.Kind == model.DramaJobCastImage {
		updated, err = tx.UpdateDramaCastImage(job.ProjectID, job.CastID, payload.Revision, []string{model.DramaMediaFailed}, map[string]any{"image_status": model.DramaMediaRunning})
	} else {
		updated, err = tx.ResumeFailedDramaVideo(job.ProjectID, job.ShotID, payload.Revision, includePrompts)
	}
	if err != nil {
		return err
	}
	if !updated {
		return repository.ErrDramaJobChanged
	}
	job.Status, job.Error, job.FinishedAt = model.DramaJobRunning, "", nil
	return tx.BindDramaJobTask(job, model.DramaJobFailed, job.TaskID)
}

// scheduleJobRetry 统一处理文本、图片和视频作业的上游瞬时故障自动重试（429/5xx/超时/断连），
// 避免一次模型抽风就暂停整剧或直接把失败抛给创作者。
func (r *dramaRun) scheduleJobRetry(job *model.DramaJob, task *model.Task) (bool, error) {
	if isDramaTextJob(job.Kind) {
		return r.scheduleTextRetry(job, task)
	}
	return r.scheduleMediaRetry(job, task)
}

func (r *dramaRun) scheduleTextRetry(job *model.DramaJob, task *model.Task) (bool, error) {
	if task.Status != model.TaskStatusFailed {
		return false, nil
	}
	limit := job.RetryLimit
	if limit == 0 {
		limit = len(dramaTextBackoff)
	}
	if job.AutoRetry >= limit {
		return false, nil
	}
	call, err := r.s.repo.LatestAPICallForTask(task.ID)
	if err != nil {
		return false, &dramaSyncDeferred{err: err}
	}
	if !retryableDramaTextFailure(task, call) {
		return false, nil
	}
	if held, err := dramaSubmissionHeld(r.s.repo, task); err != nil {
		return false, &dramaSyncDeferred{err: err}
	} else if held {
		return false, nil
	}
	next := *job
	due := time.Now().Add(dramaTextBackoff[min(job.AutoRetry, len(dramaTextBackoff)-1)])
	next.AutoRetry, next.RetryLimit, next.NextRetryAt = job.AutoRetry+1, limit, &due
	next.Status, next.TaskID, next.Error = model.DramaJobQueued, "", task.Error
	next.Attempt++
	// 连续失败 2 次及以上时若开启自动容灾，标记使用备用模型。
	if next.AutoRetry >= 2 && (r.settings.AutoFallbackModel || !r.settings.FallbackModels.Text.Empty()) {
		next.PayloadJSON = setDramaPayloadBool(next.PayloadJSON, "useFallbackModel", true)
	}
	if err := r.s.repo.BindDramaJobTask(&next, model.DramaJobRunning, task.ID); err != nil {
		if errors.Is(err, repository.ErrDramaJobChanged) {
			return true, nil
		}
		return false, &dramaSyncDeferred{err: err}
	}
	*job = next
	return true, nil
}

func retryableDramaTextFailure(task *model.Task, call model.ApiCallLog) bool {
	if isDramaContentPolicyFailure(task, call) {
		return false
	}
	if call.Status == model.ApiCallStatusFailed {
		reason := agentModelUpstreamReason(call.StatusCode, call.ErrorCode)
		if call.ProviderStatus == "cancelled" || reason == agentModelFailurePermanent {
			return false
		}
		if reason == agentModelFailureTransient || reason == agentModelFailureTimeout ||
			call.StatusCode == 429 || call.StatusCode >= 500 ||
			call.ErrorCode == string(ReasonUpstreamDNSFailed) || call.ErrorCode == "task_failed" {
			return true
		}
	}
	lower := strings.ToLower(task.Error)
	return strings.Contains(lower, "429") || strings.Contains(lower, "502") || strings.Contains(lower, "503") ||
		strings.Contains(lower, "504") || strings.Contains(lower, "524") || strings.Contains(lower, "timeout") ||
		strings.Contains(lower, "deadline exceeded") || strings.Contains(lower, "connection reset") ||
		strings.Contains(lower, "eof") || strings.Contains(task.Error, "流式文本接口没有返回内容")
}

func setDramaPayloadBool(raw, key string, value bool) string {
	payload := map[string]any{}
	if strings.TrimSpace(raw) != "" {
		if err := json.Unmarshal([]byte(raw), &payload); err != nil {
			return raw
		}
	}
	payload[key] = value
	encoded, err := json.Marshal(payload)
	if err != nil {
		return raw
	}
	return string(encoded)
}

// 回执不明或产物已生成时沿用原单核对和保存，只有已知失败的生成才开下一次尝试。
func (r *dramaRun) scheduleMediaRetry(job *model.DramaJob, task *model.Task) (bool, error) {
	if job.Kind != model.DramaJobCastImage && job.Kind != model.DramaJobSegmentVideo {
		return false, nil
	}
	var payload dramaRevisionPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return true, r.failJob(job, "读取媒体作业版本失败："+err.Error())
	}
	if payload.ReplayOnly {
		return false, nil
	}
	if handled, err := r.recoverMediaPrepFailure(job, task, payload); err != nil || handled {
		return handled, err
	}
	if task.Status != model.TaskStatusFailed || task.MediaRecoveryJSON != "" {
		return false, nil
	}
	if held, err := dramaSubmissionHeld(r.s.repo, task); err != nil {
		return false, &dramaSyncDeferred{err: err}
	} else if held {
		return false, nil
	}
	call, err := r.s.repo.LatestAPICallForTask(task.ID)
	if err != nil {
		return false, &dramaSyncDeferred{err: err}
	}
	// 内容安全拦截：开启自动合规润色时先尝试安全改写，不直接判死。
	if handled, rwErr := r.scheduleSafeRewrite(job, task, call, payload); rwErr != nil || handled {
		return handled, rwErr
	}
	limit := job.RetryLimit
	if limit == 0 {
		limit = r.settings.MediaRetries
	}
	if job.AutoRetry >= limit {
		return false, nil
	}
	if !retryableDramaMediaFailure(task, call) {
		return false, nil
	}
	next := *job
	due := time.Now().Add(dramaMediaRetryDelay(job.AutoRetry))
	next.AutoRetry, next.RetryLimit, next.NextRetryAt = job.AutoRetry+1, limit, &due
	next.Status, next.TaskID, next.Error = model.DramaJobQueued, "", task.Error
	next.Attempt++
	if next.AutoRetry >= 2 && (r.settings.AutoFallbackModel || !r.settings.FallbackModels.forCapability(map[string]string{model.DramaJobCastImage: "image", model.DramaJobSegmentVideo: "video"}[job.Kind]).Empty()) {
		payload.UseFallbackModel = true
		if encoded, encErr := json.Marshal(payload); encErr == nil {
			next.PayloadJSON = string(encoded)
		}
	}
	return true, r.requeueDramaMediaJob(job, next, payload.Revision)
}

// 前置步骤回流、质检重做和瞬时故障重试都必须仍属于原来的素材版本。
func (r *dramaRun) requeueDramaMediaJob(job *model.DramaJob, next model.DramaJob, revision int64) error {
	err := r.s.repo.Transaction(func(tx *repository.Repository) error {
		var updated bool
		var err error
		if job.Kind == model.DramaJobSegmentVideo {
			updated, err = tx.UpdateDramaSegmentRevision(job.ShotID, revision, map[string]any{"video_status": model.DramaMediaQueued})
		} else {
			updated, err = tx.UpdateDramaCastRevision(job.CastID, revision, map[string]any{"image_status": model.DramaMediaQueued})
		}
		if err != nil {
			return err
		}
		if !updated {
			now := time.Now()
			next.Status, next.NextRetryAt, next.FinishedAt = model.DramaJobCanceled, nil, &now
		}
		return tx.BindDramaJobTask(&next, model.DramaJobRunning, job.TaskID)
	})
	if errors.Is(err, repository.ErrDramaJobChanged) {
		return nil
	}
	if err != nil {
		return &dramaSyncDeferred{err: err}
	}
	*job = next
	return nil
}

func retryableDramaMediaFailure(task *model.Task, call model.ApiCallLog) bool {
	diagnostic := taskExecutionDiagnostic(task)
	if diagnostic != nil && (diagnostic.Phase != "execution" || diagnostic.Code == string(agentModelFailureSubmission) || diagnostic.RetryClass == "recover_result") {
		return false
	}
	if call.Status != model.ApiCallStatusFailed {
		return false
	}
	// 供应商可能同时返回 failed 和明确的内容拒绝码。原样重提不能修正输入。
	switch strings.ToLower(strings.TrimSpace(call.ErrorCode)) {
	case "task_cancelled", "content_policy", "content_policy_violation", "sensitive_words_detected", "safety", "content_filter":
		return false
	}
	reason := agentModelUpstreamReason(call.StatusCode, call.ErrorCode)
	if call.ProviderStatus == "cancelled" || reason == agentModelFailurePermanent {
		return false
	}
	if call.ProviderStatus == "failed" || call.ErrorCode == "task_failed" {
		return true
	}
	if task.ProviderRequestID != "" {
		return false
	}
	// 连接断开不等于提交失败。有明确 HTTP 回执，或执行器确认从未提交，才允许重新生成。
	if call.StatusCode == 0 && (diagnostic == nil || diagnostic.SubmissionOutcome != "not_submitted") {
		return false
	}
	return reason == agentModelFailureTransient || reason == agentModelFailureTimeout || call.StatusCode == 0 && call.ErrorCode == string(ReasonUpstreamDNSFailed)
}
