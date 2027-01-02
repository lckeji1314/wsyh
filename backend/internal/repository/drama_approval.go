package repository

import (
	"errors"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// InvalidateDramaSample 在替换首集成片或调整首集时与业务写入一起提交。
// 即使原首集随后再次排回第一位，也不能恢复上次的放行。
func (r *Repository) InvalidateDramaSample(projectID string) error {
	return r.db.Model(&model.DramaProduction{}).
		Where("project_id = ? AND sample_approved = ?", projectID, true).
		Updates(map[string]any{
			"sample_approved": false, "sample_episode_id": "", "sample_episode_revision": 0,
			"sample_resource_id": "", "revision": gorm.Expr("revision + 1"), "updated_at": time.Now(),
		}).Error
}

// DramaSampleBound 同时适用于工作台读模型和派发事务。旧记录只有布尔值时不能证明用户审阅过当前版本。
func (r *Repository) DramaSampleBound(p *model.DramaProduction, lock bool) (bool, error) {
	if !p.SampleApproved || p.SampleEpisodeID == "" || p.SampleResourceID == "" {
		return false, nil
	}
	query := r.db.Model(&model.DramaEpisode{}).Select("id").
		Where("project_id = ? AND number = 1 AND id = ? AND revision = ?", p.ProjectID, p.SampleEpisodeID, p.SampleEpisodeRevision).
		Where("stage = ? AND final_resource_id = ? AND final_stale = ? AND review_snapshot <> ''", model.DramaEpisodeDone, p.SampleResourceID, false)
	if lock {
		query = query.Clauses(clause.Locking{Strength: "SHARE"})
	}
	var episode model.DramaEpisode
	err := query.Take(&episode).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	return err == nil, err
}

func (r *Repository) DramaEpisodeForApproval(projectID, episodeID string) (*model.DramaEpisode, error) {
	var episode model.DramaEpisode
	err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).
		Where("project_id = ? AND id = ?", projectID, episodeID).Take(&episode).Error
	return &episode, err
}

// DramaReviewInputs 在已持有作品写锁的确认事务中读取。自动补齐、提示词写回不一定改变集版本，
// 因此还要锁定实际用于比较的段、镜头及角色行，直到确认落盘。
func (r *Repository) DramaReviewInputs(projectID, episodeID string) ([]model.DramaSegment, []model.DramaShot, []model.DramaCast, error) {
	var segments []model.DramaSegment
	var shots []model.DramaShot
	var casts []model.DramaCast
	lock := clause.Locking{Strength: "SHARE"}
	if err := r.db.Clauses(lock).Where("project_id = ? AND episode_id = ?", projectID, episodeID).
		Order("segment_index asc").Find(&segments).Error; err != nil {
		return nil, nil, nil, err
	}
	if err := r.db.Clauses(lock).Where("project_id = ? AND episode_id = ?", projectID, episodeID).
		Order("position asc").Find(&shots).Error; err != nil {
		return nil, nil, nil, err
	}
	if err := r.db.Clauses(lock).Where("project_id = ?", projectID).Order("id asc").Find(&casts).Error; err != nil {
		return nil, nil, nil, err
	}
	return segments, shots, casts, nil
}
