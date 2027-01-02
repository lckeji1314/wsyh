package repository

import (
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type DramaPromptEdits struct {
	Shots    map[string]map[string]any
	Segments map[string]map[string]any
}

// 确认时在 WithDramaEpisodeRevision 内先锁段再锁镜头。异步媒体回写可能只改变段版本。
func (r *Repository) DramaPromptBoard(episode *model.DramaEpisode, lock bool) ([]model.DramaShot, []model.DramaSegment, error) {
	scope := func() *gorm.DB {
		q := r.db.Where("project_id = ? AND episode_id = ?", episode.ProjectID, episode.ID)
		if lock {
			return q.Clauses(clause.Locking{Strength: "UPDATE"})
		}
		return q
	}
	var segments []model.DramaSegment
	if err := scope().Order("segment_index").Find(&segments).Error; err != nil {
		return nil, nil, err
	}
	var shots []model.DramaShot
	if err := scope().Order("position").Find(&shots).Error; err != nil {
		return nil, nil, err
	}
	return shots, segments, nil
}

// 本集的直接修改与尾帧连带影响已经合并，每个段只增加一次版本。
func (r *Repository) SaveDramaPromptImport(episode *model.DramaEpisode, edits DramaPromptEdits, episodeFields map[string]any) error {
	if err := r.CaptureDramaStoryboardRevision(episode.ProjectID, episode.ID, "导入提示词前"); err != nil {
		return err
	}
	now := time.Now()
	update := func(row any, id string, fields map[string]any) error {
		fields["updated_at"] = now
		q := r.db.Model(row).Where("project_id = ? AND episode_id = ? AND id = ?", episode.ProjectID, episode.ID, id).Updates(fields)
		if q.Error != nil {
			return q.Error
		}
		if q.RowsAffected != 1 {
			return ErrDramaEpisodeRevisionConflict
		}
		return nil
	}
	for id, fields := range edits.Shots {
		if err := update(&model.DramaShot{}, id, fields); err != nil {
			return err
		}
	}
	ids := make([]string, 0, len(edits.Segments))
	for id, fields := range edits.Segments {
		fields["revision"] = gorm.Expr("revision + 1")
		if err := update(&model.DramaSegment{}, id, fields); err != nil {
			return err
		}
		ids = append(ids, id)
	}
	if err := cancelQueuedDramaSegmentJobs(r.db, episode.ID, ids); err != nil {
		return err
	}
	return r.UpdateDramaEpisodeUser(episode.ID, episodeFields)
}
