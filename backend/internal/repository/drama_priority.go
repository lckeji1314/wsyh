package repository

import (
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"yingce/backend/internal/model"
)

// QueuedDramaPeers 只取同一集同一工序的待派发摘要，避免把原文及生成参数带入批量面板。
func (r *Repository) QueuedDramaPeers(job model.DramaJob, limit int) ([]model.DramaJob, int64, error) {
	var peers []model.DramaJob
	var total int64
	query := r.db.Model(&model.DramaJob{}).
		Where("project_id = ? AND episode_id = ? AND kind = ? AND status = ? AND id <> ?", job.ProjectID, job.EpisodeID, job.Kind, model.DramaJobQueued, job.ID)
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	err := query.Select("id", "label", "priority", "dispatch_rank", "created_at", "updated_at").
		Order("created_at ASC, id ASC").Limit(limit).Find(&peers).Error
	return peers, total, err
}

// SetDramaDispatchRank 批次中任一作业已被领走、重排或取消，整笔变更回滚。
func (r *Repository) SetDramaDispatchRank(projectID string, expected map[string]time.Time, rank int) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		ids := make([]string, 0, len(expected))
		for id := range expected {
			ids = append(ids, id)
		}
		var rows []model.DramaJob
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Select("id", "kind", "episode_id", "updated_at").
			Where("project_id = ? AND status = ? AND id IN ?", projectID, model.DramaJobQueued, ids).
			Order("id ASC").Find(&rows).Error; err != nil {
			return err
		}
		if len(rows) != len(ids) || len(rows) == 0 {
			return ErrDramaJobChanged
		}
		for _, row := range rows {
			if row.Kind != rows[0].Kind || row.EpisodeID != rows[0].EpisodeID || !row.UpdatedAt.Equal(expected[row.ID]) {
				return ErrDramaJobChanged
			}
		}
		change := tx.Model(&model.DramaJob{}).Where("project_id = ? AND status = ? AND id IN ?", projectID, model.DramaJobQueued, ids).
			Updates(map[string]any{"dispatch_rank": rank, "updated_at": time.Now()})
		if change.Error != nil {
			return change.Error
		}
		if change.RowsAffected != int64(len(ids)) {
			return ErrDramaJobChanged
		}
		return nil
	})
}
