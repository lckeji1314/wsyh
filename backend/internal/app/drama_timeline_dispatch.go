package app

import (
	"encoding/json"
	"errors"
	"slices"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

var errDramaTimelineChanged = errors.New("故事时序已变化或存在冲突，请核对后再制作。已暂停追加生成")

// 调度作业已经绑定，但公共队列尚未被 worker 领取。只撤销可证明未发出的原单；
// 与 worker 通过状态和更新时间竞争，已领取、回执未明及仅恢复下载的任务均沿用原路径。
// 外层事务已锁定作品、集、段和作业，任务撤回、预留退回和作业状态须同时生效。
func cancelUnsentDramaTimelineJob(tx *repository.Repository, userID, projectID, jobID string) error {
	job, err := tx.DramaJob(projectID, jobID)
	if err != nil || job.Status != model.DramaJobRunning || job.TaskID == "" {
		return err
	}
	task, err := tx.TaskForUser(userID, job.TaskID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if task.Status != model.TaskStatusQueued || !dramaTaskMatchesJob(task, job) || taskUpstreamSubmitted(task) ||
		task.LeaseOwner != "" || task.LeaseExpiresAt != nil || task.StartedAt != nil || task.Attempts != 0 ||
		task.PollStage != "" || task.NextPollAt != nil || task.MediaRecoveryJSON != "" || task.ExecutionDiagnosticJSON != "" || task.ResultJSON != "" {
		return nil
	}
	if sent, err := tx.DramaTaskHasDispatchHistory(task.ID); err != nil || sent {
		return err
	}
	if task.BillingOrderID != "" {
		order, err := tx.BillingOrder(task.BillingOrderID)
		if err != nil {
			return err
		}
		if order.UserID != userID || order.TaskID != task.ID || order.ProviderRequestID != "" || order.Status != model.BillingStatusReserved {
			return nil
		}
	}
	const reason = "故事时序已变化，已撤回尚未发出的生成请求"
	now := time.Now()
	task.Error = reason
	recordTaskDiagnostic(task, "cancellation", "task_cancelled", "not_submitted", "reconcile_cancellation", nil)
	intent := model.TaskCancellationIntent{Source: model.TaskCancellationParentCancelled, ActorID: userID, RequestedAt: now, Diagnostic: *task.Diagnostic}
	ok, err := tx.CancelQueuedTaskIfCurrent(task, now, intent)
	if err != nil || !ok {
		return err
	}
	if task.BillingOrderID != "" {
		if err = tx.RefundBillingOrder(task.BillingOrderID, reason); err != nil {
			return err
		}
	}
	recordDramaAttempt(job, task.ID, string(model.TaskStatusCancelled), reason, 0)
	job.Status, job.Error, job.FinishedAt = model.DramaJobCanceled, reason, &now
	return tx.BindDramaJobTask(job, model.DramaJobRunning, task.ID)
}

type dramaTimelineBlocks struct {
	opening bool
	all     bool
	byIndex map[int]bool
}

func (r *dramaRun) timelineSegmentBlocked(seg model.DramaSegment) (bool, error) {
	blocks, err := r.timelineEpisodeBlocks(seg.EpisodeID)
	return blocks.byIndex[seg.SegmentIndex], err
}

// 排产窗口和分页共用本轮缓存。先按项目找出可能冲突的集，存在有效冲突才取镜头位置。
func (r *dramaRun) timelineEpisodeBlocks(episodeID string) (dramaTimelineBlocks, error) {
	var blocks dramaTimelineBlocks
	if r.timelineBlocks == nil {
		ids, err := r.s.repo.DramaTimelineCandidateEpisodes(r.project.ID)
		if err != nil {
			return blocks, err
		}
		r.timelineBlocks = make(map[string]*dramaTimelineBlocks, len(ids))
		for _, id := range ids {
			r.timelineBlocks[id] = nil
		}
	}
	if cached, ok := r.timelineBlocks[episodeID]; !ok {
		return blocks, nil
	} else if cached != nil {
		return *cached, nil
	}
	rows, err := activeDramaMarkers(r.s.repo, r.project.ID, episodeID)
	if err != nil {
		return blocks, err
	}
	if len(rows) > 1 {
		timeline := production.BuildStoryTimeline(model.DramaEpisode{ProjectID: r.project.ID, ID: episodeID}, rows)
		blocks.opening = timeline.Resolve(0).Conflicted
		if slices.ContainsFunc(rows, func(row model.DramaStoryFact) bool { return timeline.Resolve(row.ShotNumber).Conflicted }) {
			shots, err := r.s.repo.DramaShots(episodeID)
			if err != nil {
				return blocks, err
			}
			indices := make(map[int]bool)
			blocks.byIndex = make(map[int]bool)
			for _, shot := range shots {
				if shot.DeleteAfter != nil {
					continue
				}
				indices[shot.SegmentIndex] = true
				if timeline.Resolve(shot.Position + 1).Conflicted {
					blocks.byIndex[shot.SegmentIndex] = true
				}
			}
			blocks.all = len(indices) > 0 && len(indices) == len(blocks.byIndex)
		}
	}
	r.timelineBlocks[episodeID] = &blocks
	return blocks, nil
}

// 只在同一份上下文上生成一次摘要，后续精简、重试和关键帧不能更换原任务的时序依据。
func (r *dramaRun) prepareDramaTimeline(job *model.DramaJob, payload *dramaRevisionPayload, snapshot *dramaStorySnapshot, shots []model.DramaShot) error {
	if issue := snapshot.timelineConflict(shots); issue != nil {
		wait := dramaPreflightWaitPrefix + issue.Message
		if job.Error != wait {
			if err := r.s.repo.SetDramaPreflightWait(job, wait); err != nil {
				return err
			}
		}
		return errDramaVideoWaiting
	}
	digest := snapshot.timelineDigest(shots)
	if payload.TimelineDigest != digest && (payload.TimelineDigest != "" || job.Attempt > 0 || job.AutoRetry > 0 || job.StartedAt != nil) {
		return dramaReject(errDramaTimelineChanged)
	}
	payload.TimelineDigest = digest
	return nil
}

// 派发事务已经持有作品锁。按实际时序重算而非只核对旧事实 ID，覆盖原来没有标注、之后新增的情况。
func verifyDramaJobTimeline(tx *repository.Repository, job *model.DramaJob) error {
	switch job.Kind {
	case model.DramaJobScript, model.DramaJobSegmentPrompt, model.DramaJobSegmentVideo:
	default:
		return nil
	}
	if job.EpisodeID == "" {
		return nil
	}
	var payload dramaRevisionPayload
	if job.PayloadJSON != "" {
		if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
			return err
		}
	}
	rows, err := activeDramaMarkers(tx, job.ProjectID, job.EpisodeID)
	if err != nil || len(rows) == 0 && payload.TimelineDigest == "" {
		return err
	}
	var shots []model.DramaShot
	if job.Kind != model.DramaJobScript {
		seg, err := tx.DramaSegment(job.ProjectID, job.ShotID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			// 删除段的迟到视频仍由原有版本归档路径接管。落单时目标不存在会由版本条件回滚。
			return nil
		}
		if err != nil {
			return err
		}
		if seg.EpisodeID != job.EpisodeID {
			return errDramaTimelineChanged
		}
		shots, err = tx.DramaPreflightShots(job.ProjectID, job.EpisodeID, seg.SegmentIndex)
		if err != nil {
			return err
		}
		if len(shots) == 0 {
			return errDramaTimelineChanged
		}
	}
	ep := model.DramaEpisode{ProjectID: job.ProjectID, ID: job.EpisodeID}
	snapshot := dramaStorySnapshot{timeline: production.BuildStoryTimeline(ep, rows)}
	if snapshot.timelineConflict(shots) != nil || snapshot.timelineDigest(shots) != payload.TimelineDigest {
		return errDramaTimelineChanged
	}
	return nil
}

func verifyDramaResultTimeline(tx *repository.Repository, job *model.DramaJob) error {
	err := verifyDramaJobTimeline(tx, job)
	if errors.Is(err, errDramaTimelineChanged) {
		return &dramaResultIssue{message: err.Error()}
	}
	return err
}

// 与事实编辑按相同顺序持作品锁。迟到文本保留在原任务中，不覆盖手稿，不续购精简或格式修复。
func (r *dramaRun) saveDramaPromptResult(job *model.DramaJob, payload dramaRevisionPayload, fields map[string]any) error {
	return r.s.repo.Transaction(func(tx *repository.Repository) error {
		if _, err := tx.DramaBillingProductionForUpdate(r.project.UserID, r.project.ID); err != nil {
			return err
		}
		if err := verifyDramaResultTimeline(tx, job); err != nil {
			return err
		}
		if payload.Rewrite != nil && fields["prompt_status"] != nil {
			return tx.ApplyDramaRewritePrompt(job.ProjectID, job.EpisodeID, job.ShotID, payload.Revision, fields)
		}
		_, err := tx.UpdateDramaSegmentRevision(job.ShotID, payload.Revision, fields)
		return err
	})
}
