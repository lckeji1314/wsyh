package repository

import (
	"encoding/json"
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
	var claimed bool
	err := r.Transaction(func(tx *Repository) error {
		// 与删除事务锁定同一原片，防止初次校验通过后原片已被删除。
		ids := []string{job.ResourceID}
		if job.ResultJSON != "" {
			var rendered string
			if json.Unmarshal([]byte(job.ResultJSON), &rendered) != nil || rendered == "" {
				return gorm.ErrRecordNotFound
			}
			ids = append(ids, rendered)
		}
		ready, err := tx.CreativeResourcesReady(job.UserID, ids)
		if err != nil {
			return err
		}
		if !ready {
			return gorm.ErrRecordNotFound
		}
		var result *gorm.DB
		if previous == nil {
			result = tx.db.Clauses(clause.OnConflict{DoNothing: true}).Create(job)
		} else {
			query := tx.db.Model(&model.RemakeMediaJob{}).
				Where("user_id = ? AND resource_id = ? AND variant = ? AND id = ? AND status = ?", job.UserID, job.ResourceID, job.Variant, previous.ID, previous.Status)
			if previous.Status == "running" {
				query = query.Where("lease_until <= ?", time.Now())
			}
			result = query.Updates(map[string]any{"id": job.ID, "status": "running", "stage": job.Stage, "lease_until": job.LeaseUntil, "result_json": job.ResultJSON, "created_at": time.Now()})
		}
		claimed = result.RowsAffected == 1
		return result.Error
	})
	return claimed && err == nil, err
}

func (r *Repository) UpdateRemakeMedia(userID, id, status, stage string, until time.Time, data string) (bool, error) {
	values := map[string]any{"status": status, "stage": stage, "lease_until": until}
	if status != "running" {
		values["result_json"] = data
	}
	query := r.db.Model(&model.RemakeMediaJob{}).Where("user_id = ? AND id = ? AND status = ?", userID, id, "running")
	if status == "running" || status == "completed" {
		// 过期租约已不再保护原片，须重新认领，旧心跳不能恢复它。
		query = query.Where("lease_until > ?", time.Now())
	}
	res := query.Updates(values)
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
