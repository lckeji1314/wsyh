package repository

import (
	"time"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
)

func (r *Repository) SaveDramaVoiceBatch(rows []model.DramaVoiceBatchLine) error {
	return r.db.CreateInBatches(&rows, 50).Error
}

func (r *Repository) DramaVoiceBatchRows(userID, projectID, batchID string) ([]model.DramaVoiceBatchLine, error) {
	var rows []model.DramaVoiceBatchLine
	err := r.db.Omit("RequestJSON").Where("user_id = ? AND project_id = ? AND batch_id = ?", userID, projectID, batchID).
		Order("position ASC").Find(&rows).Error
	return rows, err
}

func (r *Repository) DramaVoiceEpisodeLines(userID, projectID, episodeID string, adoptedOnly bool) ([]model.DramaVoiceBatchLine, error) {
	rows := []model.DramaVoiceBatchLine{}
	q := r.db.Omit("RequestJSON").Where("user_id = ? AND project_id = ? AND episode_id = ?", userID, projectID, episodeID)
	if adoptedOnly {
		q = q.Where("adopted = ?", true).Order("start_ms ASC, line_id ASC")
	} else {
		q = q.Order("created_at DESC, position ASC")
	}
	err := q.Find(&rows).Error
	return rows, err
}

// 每轮只读取少量已批准的行。执行、重启与上游回执恢复仍由公共任务队列负责。
func (r *Repository) DramaVoiceLineWork(statuses []string, limit int) ([]model.DramaVoiceBatchLine, error) {
	var rows []model.DramaVoiceBatchLine
	err := r.db.Where("status IN ?", statuses).Order("updated_at ASC, position ASC, id ASC").Limit(limit).Find(&rows).Error
	return rows, err
}

// 任务中心可以将保存失败的原单重新打开。只同步原任务 ID 的更新，不购买新任务。
func (r *Repository) DramaRecoveredVoiceLines(limit int) ([]model.DramaVoiceBatchLine, error) {
	var rows []model.DramaVoiceBatchLine
	err := r.db.Table("drama_voice_batch_lines AS line").Select("line.*").
		Joins("JOIN tasks AS t ON t.id = line.task_id AND t.user_id = line.user_id AND t.project_id = line.project_id").
		Where("line.status = ? AND t.status IN ? AND t.updated_at > line.updated_at", "failed", []model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning, model.TaskStatusSucceeded}).
		Order("line.updated_at ASC").Limit(limit).Scan(&rows).Error
	return rows, err
}

func (r *Repository) PatchDramaVoiceLine(row model.DramaVoiceBatchLine, fields map[string]any) error {
	fields["updated_at"] = time.Now()
	result := r.db.Model(&model.DramaVoiceBatchLine{}).
		Where("id = ? AND user_id = ? AND project_id = ? AND status = ? AND task_id = ?", row.ID, row.UserID, row.ProjectID, row.Status, row.TaskID).
		Updates(fields)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	return nil
}

func (r *Repository) CancelPendingDramaVoices(userID, projectID, batchID string) error {
	return r.db.Model(&model.DramaVoiceBatchLine{}).
		Where("user_id = ? AND project_id = ? AND batch_id = ? AND status = ?", userID, projectID, batchID, "pending").
		Updates(map[string]any{"status": "cancelled", "request_json": "", "updated_at": time.Now()}).Error
}

// 调用方先持有剧集锁，核对用户所见的旧配音版本。切换采用只更改当前一句，保留全部候选。
func (r *Repository) SelectDramaVoice(row model.DramaVoiceBatchLine, adopt bool) error {
	lines := func() *gorm.DB {
		return r.db.Model(&model.DramaVoiceBatchLine{}).Where("user_id = ? AND project_id = ? AND episode_id = ? AND line_id = ?", row.UserID, row.ProjectID, row.EpisodeID, row.LineID)
	}
	if err := lines().Where("adopted = ?", true).Update("adopted", false).Error; err != nil || !adopt {
		return err
	}
	result := lines().Where("id = ? AND resource_id = ? AND status = ?", row.ID, row.ResourceID, "succeeded").Update("adopted", true)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	return nil
}
