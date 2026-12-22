package repository

import (
	"slices"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// SaveDramaArrangement 在 WithDramaEpisodeRevision 的写事务内执行。异步任务只更新段版本，
// 因此锁住并复核段、镜头快照，不能只依赖集版本。
func (r *Repository) SaveDramaArrangement(episode model.DramaEpisode, beforeShots, shots []model.DramaShot, beforeSegments, segments []model.DramaSegment) error {
	scope := func() *gorm.DB {
		return r.db.Where("project_id = ? AND episode_id = ?", episode.ProjectID, episode.ID)
	}
	var current []model.DramaSegment
	var currentShots []model.DramaShot
	if err := scope().Clauses(clause.Locking{Strength: "UPDATE"}).Order("segment_index").Find(&current).Error; err != nil {
		return err
	}
	if err := scope().Clauses(clause.Locking{Strength: "UPDATE"}).Order("position").Find(&currentShots).Error; err != nil {
		return err
	}
	if !slices.Equal(current, beforeSegments) || !slices.Equal(currentShots, beforeShots) {
		return ErrDramaEpisodeRevisionConflict
	}
	if err := r.CaptureDramaStoryboardRevision(episode.ProjectID, episode.ID, "分镜编排前"); err != nil {
		return err
	}
	oldShots := make(map[string]model.DramaShot, len(currentShots))
	for _, row := range currentShots {
		oldShots[row.ID] = row
	}
	var created []model.DramaShot
	var duration int64
	for _, shot := range shots {
		duration += shot.DurationMs
		old, found := oldShots[shot.ID]
		delete(oldShots, shot.ID)
		if !found {
			created = append(created, shot)
		} else if shot != old {
			if err := scope().Where("id = ?", shot.ID).Select("*").Updates(&shot).Error; err != nil {
				return err
			}
		}
	}
	if len(created) > 0 {
		if err := r.db.CreateInBatches(&created, 24).Error; err != nil {
			return err
		}
	}
	for id := range oldShots {
		if err := scope().Where("id = ?", id).Delete(&model.DramaShot{}).Error; err != nil {
			return err
		}
	}

	// 段号有唯一索引。先暂存要换位的旧段，复用原 ID，确保历史版本仍指向原段。
	kept := make(map[string]model.DramaSegment, len(segments))
	for _, row := range segments {
		kept[row.ID] = row
	}
	for _, row := range current {
		next, ok := kept[row.ID]
		delete(kept, row.ID)
		if !ok {
			if err := scope().Where("id = ?", row.ID).Delete(&model.DramaSegment{}).Error; err != nil {
				return err
			}
		} else if next.SegmentIndex != row.SegmentIndex {
			if err := scope().Model(&model.DramaSegment{}).Where("id = ?", row.ID).UpdateColumn("segment_index", -row.SegmentIndex-1).Error; err != nil {
				return err
			}
		}
	}
	for _, row := range segments {
		if _, fresh := kept[row.ID]; fresh {
			if err := r.db.Create(&row).Error; err != nil {
				return err
			}
		} else if row.SegmentIndex >= len(current) || current[row.SegmentIndex] != row {
			if err := scope().Where("id = ?", row.ID).Select("*").Updates(&row).Error; err != nil {
				return err
			}
		}
	}
	return r.UpdateDramaEpisodeUser(episode.ID, map[string]any{
		"shot_count": len(shots), "duration_ms": duration, "stage": model.DramaEpisodePrompts, "error": "",
		"approved": false, "media_released": false, "final_stale": true,
	})
}
