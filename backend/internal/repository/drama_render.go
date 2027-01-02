package repository

import (
	"errors"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"yingce/backend/internal/model"
)

// LockDramaRender 锁定作品和分集。SQLite 在第一条语句取得写锁，避免读出旧快照后再升级。
func (r *Repository) LockDramaRender(userID, projectID, episodeID string) error {
	if _, err := r.DramaBillingProductionForUpdate(userID, projectID); err != nil {
		return err
	}
	return r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Select("id").
		Where("project_id = ? AND id = ?", projectID, episodeID).Take(&model.DramaEpisode{}).Error
}

func (r *Repository) DramaRenderState(userID, projectID, episodeID string) (model.DramaRenderState, error) {
	var row model.DramaRenderState
	err := r.db.Where("user_id = ? AND project_id = ? AND episode_id = ?", userID, projectID, episodeID).Take(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return model.DramaRenderState{UserID: userID, ProjectID: projectID, EpisodeID: episodeID}, nil
	}
	return row, err
}

// SaveDramaRenderState 和新任务必须在同一事务中写入。重复或过期设置不能替换当前候选。
func (r *Repository) SaveDramaRenderState(row *model.DramaRenderState) error {
	before := row.Revision
	row.Revision++
	if before == 0 {
		return r.db.Create(row).Error
	}
	res := r.db.Model(&model.DramaRenderState{}).
		Where("user_id = ? AND project_id = ? AND episode_id = ? AND revision = ?", row.UserID, row.ProjectID, row.EpisodeID, before).
		Select("auto", "task_id", "input_digest", "task_revision", "operation_id", "operation_hash", "revision", "updated_at").Updates(row)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	return nil
}

// 只在进入待成片阶段且用户授权后尝试。失败、已取消、已成功的同版任务均不自动重发。
func (r *Repository) PendingDramaRenders(userID, projectID string) ([]string, error) {
	var ids []string
	err := r.db.Table("drama_render_states AS d").
		Joins("JOIN drama_episodes e ON e.project_id = d.project_id AND e.id = d.episode_id").
		Where("d.user_id = ? AND d.project_id = ? AND d.auto = ? AND e.stage = ?", userID, projectID, true, model.DramaEpisodeRender).
		Where("d.task_id = '' OR d.task_revision <> e.revision").Order("e.number ASC").Pluck("d.episode_id", &ids).Error
	return ids, err
}
