package repository

import (
	"errors"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"slices"
	"time"
	"yingce/backend/internal/model"
)

var ErrEcommerceQueueConflict = errors.New("清单、报价或已受理的任务发生变化")

func (r *Repository) EcommerceQueueProjectsInUse(userID string, ids []string, all bool) (bool, error) {
	if userID == "" {
		return false, gorm.ErrInvalidData
	}
	if !all && len(ids) == 0 {
		return false, nil
	}
	var found int
	q := r.db.Model(&model.EcommerceQueueItem{}).Where("user_id = ? AND active_key IS NOT NULL", userID)
	if !all {
		q = q.Where("(project_id IN ? OR source_project_id IN ?)", ids, ids)
	}
	err := q.Select("1").Limit(1).Scan(&found).Error
	return found != 0, err
}

func (r *Repository) EcommercePlanningQueueID(userID, projectID string) (string, error) {
	var id string
	err := r.db.Model(&model.EcommerceQueueItem{}).Select("queue_id").Where("user_id = ? AND project_id = ? AND source_project_id <> '' AND active_key IS NOT NULL", userID, projectID).Limit(1).Scan(&id).Error
	return id, err
}

func (r *Repository) CreateEcommerceQueue(row *model.EcommerceQueue) error {
	if row == nil || row.ID == "" || row.UserID == "" || len(row.Items) == 0 || row.KeyHash == "" || row.InputHash == "" {
		return gorm.ErrInvalidData
	}
	ids := make([]string, 0, len(row.Items)*2)
	for _, item := range row.Items {
		if item.QueueID != row.ID || item.UserID != row.UserID || item.ProjectID == "" || item.ID == "" || item.ActiveKey == nil || *item.ActiveKey == "" {
			return gorm.ErrInvalidData
		}
		ids = append(ids, item.ProjectID)
		if item.SourceProjectID != "" {
			ids = append(ids, item.SourceProjectID)
		}
	}
	slices.Sort(ids)
	ids = slices.Compact(ids)
	return r.Transaction(func(tx *Repository) error {
		// Match project deletion and task admission lock order on both databases.
		var locked []model.EcommerceProject
		if err := tx.db.Clauses(clause.Locking{Strength: "UPDATE"}).Select("id", "revision").Where("user_id = ? AND id IN ?", row.UserID, ids).Order("id").Find(&locked).Error; err != nil {
			return err
		}
		versions := make(map[string]int64, len(locked))
		for _, p := range locked {
			versions[p.ID] = p.Revision
		}
		for _, i := range row.Items {
			if versions[i.ProjectID] != i.Revision || (i.SourceProjectID != "" && versions[i.SourceProjectID] != i.SourceRevision) {
				return ErrEcommerceQueueConflict
			}
		}
		saved := tx.db.Clauses(clause.OnConflict{DoNothing: true}).Create(row)
		if saved.Error != nil {
			return saved.Error
		}
		if saved.RowsAffected != 1 {
			return ErrEcommerceQueueConflict
		}
		// The nullable active key arbitrates overlapping approvals with unrelated client keys.
		items := tx.db.Clauses(clause.OnConflict{DoNothing: true}).CreateInBatches(&row.Items, 24)
		if items.Error != nil {
			return items.Error
		}
		if items.RowsAffected != int64(len(row.Items)) {
			return ErrEcommerceQueueConflict
		}
		return nil
	})
}

func (r *Repository) EcommerceQueue(userID, id string) (*model.EcommerceQueue, error) {
	return r.loadCommerceQueue(userID, "id = ?", id)
}
func (r *Repository) EcommerceQueueByKey(userID, key string) (*model.EcommerceQueue, error) {
	return r.loadCommerceQueue(userID, "key_hash = ?", key)
}
func (r *Repository) EcommerceQueueByInput(userID, digest string) (*model.EcommerceQueue, error) {
	return r.loadCommerceQueue(userID, "input_hash = ?", digest)
}
func (r *Repository) loadCommerceQueue(userID, condition, value string) (*model.EcommerceQueue, error) {
	if userID == "" || value == "" {
		return nil, gorm.ErrInvalidData
	}
	var row model.EcommerceQueue
	err := r.Transaction(func(tx *Repository) error {
		q := tx.db.Clauses(clause.Locking{Strength: "SHARE"}).Where("user_id = ?", userID).Where(condition, value)
		if err := q.Order("created_at DESC, id DESC").Take(&row).Error; err != nil {
			return err
		}
		return tx.db.Where("user_id = ? AND queue_id = ?", userID, row.ID).Order("ordinal").Find(&row.Items).Error
	})
	if err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) EcommerceQueues(userID, kind string) ([]model.EcommerceQueue, error) {
	rows := []model.EcommerceQueue{}
	q := r.db.Where("user_id = ?", userID)
	if kind != "" {
		q = q.Where("kind = ?", kind)
	}
	err := q.Order("updated_at DESC, id DESC").Limit(100).Find(&rows).Error
	return rows, err
}

func (r *Repository) EcommerceQueueReview(userID, projectID, id string) (*model.EcommerceQualityReview, error) {
	var row model.EcommerceQualityReview
	err := r.db.Where("user_id = ? AND project_id = ? AND id = ?", userID, projectID, id).Take(&row).Error
	return &row, err
}

func dueCommerceQueues(db *gorm.DB, now time.Time) *gorm.DB {
	return db.Where("(status IN ? OR (status IN ? AND EXISTS (SELECT 1 FROM ecommerce_queue_items i WHERE i.queue_id = ecommerce_queues.id AND i.status IN ?)))", []string{"running", "cancelling"}, []string{"paused", "quoted"}, []string{"queued", "running"}).
		Where("(lease_until IS NULL OR lease_until <= ?) AND (next_run_at IS NULL OR next_run_at <= ?)", now.UTC(), now.UTC())
}
func (r *Repository) DueEcommerceQueues(now time.Time) ([]model.EcommerceQueue, error) {
	var rows []model.EcommerceQueue
	err := dueCommerceQueues(r.db, now).Order("next_run_at, updated_at, id").Limit(12).Find(&rows).Error
	return rows, err
}
func (r *Repository) LeaseEcommerceQueue(row *model.EcommerceQueue, token string, now time.Time) (bool, error) {
	if row == nil || row.UserID == "" || row.ID == "" || token == "" || row.Version < 1 {
		return false, gorm.ErrInvalidData
	}
	result := dueCommerceQueues(r.db.Model(&model.EcommerceQueue{}), now).
		Where("user_id = ? AND id = ? AND version = ?", row.UserID, row.ID, row.Version).
		UpdateColumns(map[string]any{"lease_id": token, "lease_until": now.UTC().Add(2 * time.Minute)})
	return result.RowsAffected == 1, result.Error
}
func (r *Repository) ReleaseEcommerceQueue(userID, id, token string, next time.Time) error {
	if token == "" {
		return gorm.ErrInvalidData
	}
	return r.db.Model(&model.EcommerceQueue{}).Where("id = ? AND user_id = ? AND lease_id = ?", id, userID, token).
		UpdateColumns(map[string]any{"lease_id": "", "lease_until": time.Time{}, "next_run_at": next.UTC()}).Error
}

// SaveEcommerceQueue is also called inside the original task reservation
// transaction. An expired lease or intervening pause rolls back the charge.
func (r *Repository) SaveEcommerceQueue(row *model.EcommerceQueue, changed []model.EcommerceQueueItem) error {
	if row == nil || row.ID == "" || row.UserID == "" || row.Version < 1 {
		return gorm.ErrInvalidData
	}
	now := time.Now().UTC()
	err := r.Transaction(func(tx *Repository) error {
		q := tx.db.Model(&model.EcommerceQueue{}).Where("user_id = ? AND id = ? AND version = ?", row.UserID, row.ID, row.Version)
		if row.LeaseID != "" {
			q = q.Where("lease_id = ? AND lease_until > ?", row.LeaseID, now)
		}
		result := q.UpdateColumns(map[string]any{
			"version": row.Version + 1, "status": row.Status, "message": row.Message, "used_microcredits": row.UsedMicrocredits,
			"max_charge_microcredits": row.MaxChargeMicrocredits, "expires_at": row.ExpiresAt, "updated_at": now,
			"lease_id": row.LeaseID, "lease_until": row.LeaseUntil, "next_run_at": row.NextRunAt,
		})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrEcommerceQueueConflict
		}
		for _, item := range changed {
			if item.UserID != row.UserID || item.QueueID != row.ID || item.ID == "" {
				return gorm.ErrInvalidData
			}
			res := tx.db.Model(&model.EcommerceQueueItem{}).Where("id = ? AND user_id = ? AND queue_id = ? AND project_id = ?", item.ID, row.UserID, row.ID, item.ProjectID).
				UpdateColumns(map[string]any{"status": item.Status, "message": item.Message, "active_key": item.ActiveKey, "task_id": item.TaskID, "review_id": item.ReviewID,
					"amount_microcredits": item.AmountMicrocredits, "request_snapshot": item.RequestSnapshot, "updated_at": now})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected != 1 {
				return ErrEcommerceQueueConflict
			}
		}
		return nil
	})
	if err == nil {
		row.Version++
		row.UpdatedAt = now
	}
	return err
}
