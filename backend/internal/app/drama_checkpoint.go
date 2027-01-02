package app

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

// tickDramaOnce 的协调器租约负责跨实例互斥，数据库令牌负责拒绝过期持有者的写入。
// 两个期限均以请求发送前的时间为基准，网络等待不会延长数据库授权。
func (s *Service) tickDramaOnce(ctx context.Context, projectID string) (err error) {
	until := time.Now().Add(dramaLeaseTTL)
	lease, held, err := s.coordinator.AcquireLease(ctx, "drama:"+projectID, 1, dramaLeaseTTL)
	if err != nil || !held {
		return err
	}
	defer lease.Release()
	token := lease.Token()
	held, err = s.repo.WithContext(ctx).ClaimDramaSchedule(projectID, token, until)
	if err != nil || !held {
		return err
	}
	runCtx, cancel := context.WithCancelCause(ctx)
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		ticker := time.NewTicker(dramaLeaseTTL / 3)
		defer ticker.Stop()
		for {
			select {
			case <-runCtx.Done():
				return
			case <-ticker.C:
				next := time.Now().Add(dramaLeaseTTL)
				if err := lease.Renew(runCtx); err != nil {
					cancel(err)
					return
				}
				if err := s.repo.WithContext(runCtx).RenewDramaSchedule(projectID, token, next); err != nil {
					cancel(err)
					return
				}
			}
		}
	}()
	defer func() {
		cancel(nil)
		<-stopped
		releaseCtx, stop := context.WithTimeout(context.Background(), 3*time.Second)
		defer stop()
		if releaseErr := s.repo.WithContext(releaseCtx).ReleaseDramaSchedule(projectID, token); releaseErr != nil {
			err = errors.Join(err, releaseErr)
		}
	}()
	row, err := s.repo.WithContext(runCtx).DramaProduction(projectID)
	if err != nil {
		return err
	}
	if row.ScheduleToken != token || row.ScheduleUntil <= time.Now().UnixMilli() {
		return repository.ErrDramaJobChanged
	}
	return s.advanceDramaSchedule(runCtx, row)
}

func (r *dramaRun) scheduleError() error {
	if r.scheduleCtx != nil {
		return context.Cause(r.scheduleCtx)
	}
	return nil
}

// 手工核对和失败的剧本不占用可执行分集名额。先前已经在运行的任务仍由
// syncJobs 和各模型池跟踪，不会因让出名额而重新派发。
func (r *dramaRun) usesEpisodeWindow(e *model.DramaEpisode) bool {
	switch e.Stage {
	case model.DramaEpisodeQueued, model.DramaEpisodeDone, model.DramaEpisodeReview, model.DramaEpisodeRender:
		return false
	case model.DramaEpisodeScript:
		if e.Error != "" {
			return false
		}
	}
	return !r.mediaHeld(e)
}

func dramaBibleMetadata(bible production.Bible) string {
	data, _ := json.Marshal(dramaBibleMeta{WorldAnchor: bible.WorldAnchor, Logline: bible.Logline, Tone: bible.Tone, VisualRules: bible.VisualRules})
	return string(data)
}

// 手动继续制作也不能跳过原单核对。失败重试入口已负责重开可恢复的原任务。
func (r *dramaRun) recoverPlanningCheckpoint() error {
	p := r.production
	if p.Status != model.DramaStatusRunning || r.approval.retrying() {
		return nil
	}
	kind := model.DramaJobBible
	if p.Stage != model.DramaStageBible {
		if p.PlanDone || r.settings.EpisodeMode == DramaEpisodeModeChapter {
			return nil
		}
		kind = model.DramaJobPlan
	}
	if r.active[dramaJobKey(kind, "", "", "")] {
		return nil
	}
	job, err := r.s.repo.LatestDramaJob(p.ProjectID, kind, "")
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	pause := func() error {
		p.Status, p.PauseReason = model.DramaStatusPaused, "已有设定或分集任务，请先核对原单，已停止重复生成"
		return nil
	}
	if job.Status == model.DramaJobFailed && job.TaskID != "" {
		if kind == model.DramaJobPlan {
			var batch dramaTextJobPayload
			if json.Unmarshal([]byte(job.PayloadJSON), &batch) != nil {
				return pause()
			}
			if batch.Start != p.PlanCursor {
				return nil
			}
		}
		task, err := r.s.repo.TaskForUser(p.UserID, job.TaskID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return pause()
		}
		if err != nil {
			return err
		}
		if task.ProjectID != p.ProjectID || task.Type != "canvas_text" {
			return pause()
		}
		held, err := dramaSubmissionHeld(r.s.repo, task)
		if err != nil {
			return err
		}
		if held {
			return pause()
		}
		return nil
	}
	if kind != model.DramaJobBible || job.Status != model.DramaJobSucceeded {
		return nil
	}
	// 设定行已保存、阶段提交却被中断。只恢复元数据，不重建手工编辑的角色。
	if job.TaskID == "" || !dramaAttemptRecorded(job, job.TaskID) {
		return pause()
	}
	task, err := r.s.repo.TaskForUser(p.UserID, job.TaskID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return pause()
	}
	if err != nil {
		return err
	}
	if task.Type != "canvas_text" || task.Status != model.TaskStatusSucceeded || !dramaTaskMatchesJob(task, job) {
		return pause()
	}
	text, err := dramaTaskText(task)
	if err != nil {
		return pause()
	}
	bible, err := production.ParseBible(text)
	if err != nil {
		return pause()
	}
	meta := dramaBibleMetadata(bible)
	if err := r.s.repo.RestoreDramaBibleCheckpoint(p, job, meta); err != nil {
		return err
	}
	p.Stage, p.BibleJSON = model.DramaStageProduce, meta
	r.meta = parseDramaBibleMeta(meta)
	return nil
}
