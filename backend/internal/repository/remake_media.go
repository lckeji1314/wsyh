package repository

import (
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

func (r *Repository) RemakeMediaSource(userID, resourceID, variant string) (*model.RemakeMediaJob, error) {
	var job model.RemakeMediaJob
	err := r.db.Where("user_id = ? AND resource_id = ? AND variant = ?", userID, resourceID, variant).Take(&job).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	return &job, err
}

func (r *Repository) RemakeMediaByID(userID, id string) (*model.RemakeMediaJob, error) {
	var job model.RemakeMediaJob
	err := r.db.Where("user_id = ? AND id = ?", userID, id).Take(&job).Error
	return &job, err
}

// Conditional takeover prevents two API replicas from processing the same input.
// The caller has already checked for unavailable output resources on cache hits.
func (r *Repository) ClaimRemakeMedia(job, previous *model.RemakeMediaJob) (bool, error) {
	if previous == nil {
		res := r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(job)
		return res.RowsAffected == 1, res.Error
	}
	query := r.db.Model(&model.RemakeMediaJob{}).Where("user_id = ? AND id = ? AND status = ?", job.UserID, previous.ID, previous.Status)
	if previous.Status == "running" {
		query = query.Where("lease_until <= ?", time.Now())
	}
	res := query.Updates(map[string]any{"id": job.ID, "status": "running", "stage": job.Stage, "lease_until": job.LeaseUntil, "result_json": "", "created_at": time.Now()})
	return res.RowsAffected == 1, res.Error
}

func (r *Repository) UpdateRemakeMedia(userID, id, status, stage string, until time.Time, data string) (bool, error) {
	values := map[string]any{"status": status, "stage": stage, "lease_until": until}
	if status == "completed" {
		values["result_json"] = data
	}
	res := r.db.Model(&model.RemakeMediaJob{}).Where("user_id = ? AND id = ? AND status = ?", userID, id, "running").Updates(values)
	return res.RowsAffected == 1, res.Error
}

// A manifest is a rebuildable cache. Deleting an otherwise unreferenced frame
// should cause a cache miss, not pin that asset forever.
func (r *Repository) RemakeMediaReady(userID string, ids []string) (bool, error) {
	for len(ids) > 0 {
		n := min(len(ids), 400)
		var count int64
		err := r.db.Model(&model.Resource{}).Where("user_id = ? AND id IN ? AND status = ?", userID, ids[:n], model.ResourceStatusReady).Count(&count).Error
		if err != nil || int(count) != n {
			return false, err
		}
		ids = ids[n:]
	}
	return true, nil
}

func (r *Repository) PruneRemakeMedia(now time.Time) error {
	// Remove only expired manifests. Normal resource reference checks, quotas and
	// deletion remain with the resource service.
	return r.db.Where("lease_until < ?", now.Add(-30*24*time.Hour)).Delete(&model.RemakeMediaJob{}).Error
}
