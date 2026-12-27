package repository

import (
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

var ErrDramaEpisodeRevisionConflict = errors.New("本集镜头已被修改，请重新读取后再提交")

// ErrDramaRewriteStale 表示改写作业完成时本集已不在改写阶段或段落版本已变化，这一版新稿没有落库。
var ErrDramaRewriteStale = errors.New("本集状态或段落版本已变化，改写结果未应用")

func (r *Repository) DramaProductionStatusForUpdate(projectID string) (string, error) {
	var production model.DramaProduction
	err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Select("status").Where("project_id = ?", projectID).Take(&production).Error
	return production.Status, err
}

// PendingDramaStoryboards 只取当前版本已生成候选分镜的集 ID，避免摘要逐集读取整份分镜。
func (r *Repository) PendingDramaStoryboards(projectID string, episodeIDs []string) (map[string]bool, error) {
	pending := make(map[string]bool)
	if len(episodeIDs) == 0 {
		return pending, nil
	}
	query := r.db.Model(&model.DramaJob{}).
		Joins("JOIN drama_episodes ON drama_episodes.id = drama_jobs.episode_id AND drama_episodes.project_id = drama_jobs.project_id").
		Where("drama_jobs.project_id = ? AND drama_jobs.episode_id IN ? AND drama_jobs.kind = ? AND drama_jobs.status = ?", projectID, episodeIDs, model.DramaJobScript, model.DramaJobSucceeded)
	if r.db.Dialector.Name() == "postgres" {
		query = query.Where("(NULLIF(payload_json, '')::json ->> 'revision')::bigint = drama_episodes.revision AND NULLIF(payload_json, '')::json -> 'rewrite' -> 'candidate' IS NOT NULL")
	} else {
		query = query.Where("json_extract(NULLIF(payload_json, ''), '$.revision') = drama_episodes.revision AND json_type(NULLIF(payload_json, ''), '$.rewrite.candidate') = 'object'")
	}
	var ids []string
	if err := query.Pluck("drama_jobs.episode_id", &ids).Error; err != nil {
		return nil, err
	}
	for _, id := range ids {
		pending[id] = true
	}
	return pending, nil
}

func (r *Repository) FailedDramaRewriteTextJobs(projectID string) ([]model.DramaJob, error) {
	var jobs []model.DramaJob
	err := r.db.Model(&model.DramaJob{}).Select("drama_jobs.*").
		Joins("JOIN drama_episodes ON drama_episodes.id = drama_jobs.episode_id AND drama_episodes.project_id = drama_jobs.project_id").
		Where("drama_jobs.project_id = ? AND drama_jobs.status = ? AND drama_jobs.kind IN ? AND drama_episodes.rewrite_review_required = ?", projectID, model.DramaJobFailed, []string{model.DramaJobScript, model.DramaJobSegmentPrompt}, true).
		Find(&jobs).Error
	return jobs, err
}

func (r *Repository) ApplyDramaRewritePrompt(projectID, episodeID, segmentID string, revision int64, fields map[string]any) error {
	return r.Transaction(func(repo *Repository) error {
		locked := repo.db.Model(&model.DramaEpisode{}).
			Where("id = ? AND project_id = ? AND stage = ? AND rewrite_review_required = ?", episodeID, projectID, model.DramaEpisodePrompts, true).
			UpdateColumn("revision", gorm.Expr("revision"))
		if locked.Error != nil {
			return locked.Error
		}
		if locked.RowsAffected == 0 {
			return ErrDramaRewriteStale
		}
		applied, err := repo.UpdateDramaSegmentRevision(segmentID, revision, fields)
		if err != nil {
			return err
		}
		if !applied {
			return ErrDramaRewriteStale
		}
		unfinished := repo.db.Model(&model.DramaSegment{}).Select("1").Where("episode_id = ? AND prompt_status NOT IN ?", episodeID, []string{model.DramaMediaReady, model.DramaPromptReview, model.DramaPromptConflict})
		return repo.db.Model(&model.DramaEpisode{}).Where("id = ? AND NOT EXISTS (?)", episodeID, unfinished).
			Updates(map[string]any{"stage": model.DramaEpisodeReview, "updated_at": time.Now()}).Error
	})
}

// WithDramaEpisodeRevision 将版本校验与镜头修改包在同一个事务内。
// 无变化的 UPDATE 在 SQLite 和 PostgreSQL 都取得写锁；不能先读版本再另起事务保存。
func (r *Repository) WithDramaEpisodeRevision(projectID, episodeID string, revision int64, fn func(*Repository) error) error {
	return r.Transaction(func(repo *Repository) error {
		result := repo.db.Model(&model.DramaEpisode{}).
			Where("id = ? AND project_id = ? AND revision = ?", episodeID, projectID, revision).
			UpdateColumn("revision", gorm.Expr("revision"))
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrDramaEpisodeRevisionConflict
		}
		return fn(repo)
	})
}

func (r *Repository) UpdateDramaSettingsIfRevision(userID, projectID string, revision int64, fields map[string]any) (bool, error) {
	fields["revision"] = gorm.Expr("revision + 1")
	result := r.db.Model(&model.DramaProduction{}).Where("project_id = ? AND user_id = ? AND revision = ?", projectID, userID, revision).Updates(fields)
	return result.RowsAffected == 1, result.Error
}
