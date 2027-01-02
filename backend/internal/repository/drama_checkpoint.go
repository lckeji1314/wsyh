package repository

import (
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

// ClaimDramaSchedule 与协调器共用同一令牌。数据库中的期限还保护单机多进程、
// Redis 重启丢失槽位及进程长时间挂起的情形。心跳不能推进业务版本或改变项目顺序。
func (r *Repository) ClaimDramaSchedule(projectID, token string, until time.Time) (bool, error) {
	now := time.Now().UnixMilli()
	if projectID == "" || token == "" || until.UnixMilli() <= now {
		return false, ErrDramaJobChanged
	}
	result := r.db.Model(&model.DramaProduction{}).
		Where("project_id = ? AND schedule_until <= ?", projectID, now).
		UpdateColumns(map[string]any{"schedule_token": token, "schedule_until": until.UnixMilli()})
	return result.RowsAffected == 1, result.Error
}

func (r *Repository) RenewDramaSchedule(projectID, token string, until time.Time) error {
	result := r.dramaScheduleOwner(projectID, token).UpdateColumn("schedule_until", until.UnixMilli())
	return dramaScheduleUpdated(result)
}

func (r *Repository) ReleaseDramaSchedule(projectID, token string) error {
	return r.db.Model(&model.DramaProduction{}).
		Where("project_id = ? AND schedule_token = ?", projectID, token).
		UpdateColumns(map[string]any{"schedule_token": "", "schedule_until": 0}).Error
}

func (r *Repository) dramaScheduleOwner(projectID, token string) *gorm.DB {
	return r.db.Model(&model.DramaProduction{}).
		Where("project_id = ? AND schedule_token = ? AND schedule_until > ?", projectID, token, time.Now().UnixMilli())
}

func dramaScheduleUpdated(result *gorm.DB) error {
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrDramaJobChanged
	}
	return nil
}

// ScheduleDramaJobs 只允许当前轮次写入待派发项。先取得作品行写锁，再与人工
// 排入的同目标作业合并。领到租约前已完成的工序由 plan 按业务对象状态跳过。
func (r *Repository) ScheduleDramaJobs(p *model.DramaProduction, jobs []model.DramaJob) error {
	if len(jobs) == 0 {
		return nil
	}
	return r.Transaction(func(tx *Repository) error {
		if err := dramaScheduleUpdated(tx.dramaScheduleOwner(p.ProjectID, p.ScheduleToken).
			UpdateColumn("schedule_until", gorm.Expr("schedule_until"))); err != nil {
			return err
		}
		var active []model.DramaJob
		if err := tx.db.Select("kind", "episode_id", "shot_id", "cast_id").
			Where("project_id = ? AND status IN ?", p.ProjectID, []string{model.DramaJobQueued, model.DramaJobRunning}).
			Find(&active).Error; err != nil {
			return err
		}
		key := func(j model.DramaJob) [4]string { return [4]string{j.Kind, j.EpisodeID, j.ShotID, j.CastID} }
		seen := make(map[[4]string]bool, len(active))
		for _, job := range active {
			seen[key(job)] = true
		}
		pending := make([]model.DramaJob, 0, len(jobs))
		for _, job := range jobs {
			if job.ProjectID != p.ProjectID {
				return ErrDramaJobChanged
			}
			if !seen[key(job)] {
				pending = append(pending, job)
				seen[key(job)] = true
			}
		}
		return tx.CreateDramaJobs(pending)
	})
}

// CompleteDramaBible 一起提交设定、元数据、作品阶段和原任务的成功回执。
// 后面的规划或派发即使失败，重启后也只会从 produce 阶段继续。
func (r *Repository) CompleteDramaBible(job *model.DramaJob, casts []model.DramaCast, bible string) error {
	return r.Transaction(func(tx *Repository) error {
		if err := dramaScheduleUpdated(tx.dramaScheduleOwner(job.ProjectID, job.ScheduleToken).
			Where("stage = ?", model.DramaStageBible).
			Updates(map[string]any{"stage": model.DramaStageProduce, "bible_json": bible})); err != nil {
			return err
		}
		if err := tx.CreateDramaCasts(casts); err != nil {
			return err
		}
		return tx.BindDramaJobTask(job, model.DramaJobRunning, job.TaskID)
	})
}

// PauseDramaPlanning 与作业失败在同一事务内执行。若用户先暂停，保留其暂停原因。
func (r *Repository) PauseDramaPlanning(job *model.DramaJob, reason string) error {
	return r.dramaScheduleOwner(job.ProjectID, job.ScheduleToken).
		Where("status = ?", model.DramaStatusRunning).
		Updates(map[string]any{"status": model.DramaStatusPaused, "pause_reason": reason}).Error
}

func (r *Repository) RestoreDramaBibleCheckpoint(p *model.DramaProduction, job *model.DramaJob, bible string) error {
	receipt := r.db.Model(&model.DramaJob{}).Select("1").
		Where("project_id = ? AND id = ? AND kind = ? AND task_id = ? AND status = ?",
			p.ProjectID, job.ID, model.DramaJobBible, job.TaskID, model.DramaJobSucceeded)
	return dramaScheduleUpdated(r.dramaScheduleOwner(p.ProjectID, p.ScheduleToken).
		Where("user_id = ? AND stage = ? AND EXISTS (?)", p.UserID, model.DramaStageBible, receipt).
		Updates(map[string]any{"stage": model.DramaStageProduce, "bible_json": bible}))
}
