package repository

import (
	"encoding/json"
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

var ErrEcommerceBatchConflict = errors.New("电商批次或商品版本已变化，请刷新后重试")

func (r *Repository) CreateEcommerceBatch(row *model.EcommerceBatch) error {
	if row == nil || row.ID == "" || row.UserID == "" || row.IdempotencyKey == "" || row.InputHash == "" || len(row.Items) == 0 {
		return gorm.ErrInvalidData
	}
	for i := range row.Items {
		item := &row.Items[i]
		if item.ID == "" || item.UserID != row.UserID || item.BatchID != row.ID || item.ProjectID == "" || item.ImageID == "" {
			return gorm.ErrInvalidData
		}
	}
	// SQLite 按文本比较调度时间，所有时间边界统一用 UTC。
	row.LeaseUntil, row.NextRunAt = row.LeaseUntil.UTC(), row.NextRunAt.UTC()
	return r.Transaction(func(tx *Repository) error {
		if err := tx.db.Create(row).Error; err != nil {
			return err
		}
		// 保持单条语句低于 SQLite 的参数上限，所有分片共用外层事务。
		if err := tx.db.CreateInBatches(&row.Items, 30).Error; err != nil {
			return err
		}
		return tx.protectEcommerceBatchResources(row)
	})
}

func (r *Repository) EcommerceBatch(userID, id string) (*model.EcommerceBatch, error) {
	return r.loadEcommerceBatch(userID, "id = ?", id)
}

func (r *Repository) EcommerceBatchByKey(userID, key string) (*model.EcommerceBatch, error) {
	return r.loadEcommerceBatch(userID, "idempotency_key = ?", key)
}

func (r *Repository) loadEcommerceBatch(userID, condition, value string) (*model.EcommerceBatch, error) {
	if userID == "" || value == "" {
		return nil, gorm.ErrInvalidData
	}
	var row model.EcommerceBatch
	err := r.Transaction(func(tx *Repository) error {
		// 回执总是先更新批次版本，再写明细。读取时保证两者来自同一版。
		query := tx.db.Where("user_id = ?", userID).Where(condition, value)
		if tx.Dialect() == "postgres" {
			query = query.Clauses(clause.Locking{Strength: "SHARE"})
		}
		if err := query.Take(&row).Error; err != nil {
			return err
		}
		return tx.db.Where("user_id = ? AND batch_id = ?", userID, row.ID).
			Order("ordinal, id").Find(&row.Items).Error
	})
	if err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) EcommerceBatches(userID string, limit int) ([]model.EcommerceBatch, error) {
	rows := []model.EcommerceBatch{}
	if userID == "" || limit <= 0 {
		return rows, nil
	}
	err := r.db.Where("user_id = ?", userID).Order("updated_at DESC, id DESC").Limit(limit).Find(&rows).Error
	return rows, err
}

func dueEcommerceBatchQuery(db *gorm.DB, now time.Time) *gorm.DB {
	return db.Where("status IN ?", []string{"running", "cancelling"}).
		Where("(next_run_at IS NULL OR next_run_at <= ?) AND (lease_until IS NULL OR lease_until <= ?)", now.UTC(), now.UTC())
}

func (r *Repository) DueEcommerceBatches(now time.Time, limit int) ([]model.EcommerceBatch, error) {
	rows := []model.EcommerceBatch{}
	if limit <= 0 {
		return rows, nil
	}
	err := dueEcommerceBatchQuery(r.db, now).Order("next_run_at, updated_at, id").Limit(limit).Find(&rows).Error
	return rows, err
}

func (r *Repository) ClaimEcommerceBatch(row *model.EcommerceBatch, leaseID string, now, until time.Time) (bool, error) {
	if row == nil || row.ID == "" || row.UserID == "" || row.Version < 1 || leaseID == "" || now.IsZero() || !until.After(now) {
		return false, gorm.ErrInvalidData
	}
	result := dueEcommerceBatchQuery(r.db.Model(&model.EcommerceBatch{}), now).
		Where("user_id = ? AND id = ? AND version = ?", row.UserID, row.ID, row.Version).
		UpdateColumns(map[string]any{"lease_id": leaseID, "lease_until": until.UTC()})
	if result.Error != nil || result.RowsAffected != 1 {
		return false, result.Error
	}
	row.LeaseID, row.LeaseUntil = leaseID, until.UTC()
	return true, nil
}

func (r *Repository) ReleaseEcommerceBatch(row *model.EcommerceBatch, until time.Time) error {
	if row == nil || row.ID == "" || row.UserID == "" || row.LeaseID == "" {
		return gorm.ErrInvalidData
	}
	result := r.db.Model(&model.EcommerceBatch{}).
		Where("user_id = ? AND id = ? AND lease_id = ?", row.UserID, row.ID, row.LeaseID).
		UpdateColumns(map[string]any{"lease_id": "", "lease_until": time.Time{}, "next_run_at": until.UTC()})
	if result.Error == nil && result.RowsAffected == 1 {
		row.LeaseID, row.LeaseUntil, row.NextRunAt = "", time.Time{}, until.UTC()
	}
	return result.Error
}

// SaveEcommerceBatch 可嵌套在任务与预占事务内。后台只允许仍持有租约的实例写入，
// 用户控制操作清空 LeaseID，以版本校验撤销此前尚未提交的调度。
func (r *Repository) SaveEcommerceBatch(row *model.EcommerceBatch, changed []model.EcommerceBatchItem) error {
	if row == nil || row.ID == "" || row.UserID == "" || row.Version < 1 {
		return gorm.ErrInvalidData
	}
	next := *row
	next.Version++
	next.LeaseUntil, next.NextRunAt = next.LeaseUntil.UTC(), next.NextRunAt.UTC()
	err := r.Transaction(func(tx *Repository) error {
		next.UpdatedAt = tx.db.NowFunc().UTC()
		// Repricing can revive an expired quote. Starting may race with resource
		// removal at expiry. Revalidate before the batch row can become active.
		if next.Status == "quoted" || (next.Status == "running" && next.LeaseID == "" && len(changed) == 0) {
			if err := tx.protectEcommerceBatchResources(&next); err != nil {
				return err
			}
		}
		query := tx.db.Model(&model.EcommerceBatch{}).
			Where("user_id = ? AND id = ? AND version = ?", row.UserID, row.ID, row.Version)
		if next.LeaseID != "" {
			query = query.Where("lease_id = ? AND lease_until > ?", next.LeaseID, next.UpdatedAt)
		} else {
			next.LeaseUntil = time.Time{}
		}
		result := query.Updates(map[string]any{
			"version": next.Version, "status": next.Status, "approved": next.Approved,
			"amount_microcredits": next.AmountMicrocredits, "used_microcredits": next.UsedMicrocredits,
			"message": next.Message, "lease_id": next.LeaseID, "lease_until": next.LeaseUntil,
			"updated_at": next.UpdatedAt, "next_run_at": next.NextRunAt,
		})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrEcommerceBatchConflict
		}
		if next.Status == "completed" || next.Status == "cancelled" {
			if err := tx.db.Where("user_id = ? AND batch_id = ?", next.UserID, next.ID).Delete(&model.EcommerceBatchResource{}).Error; err != nil {
				return err
			}
		}
		for i := range changed {
			item := &changed[i]
			if item.ID == "" || item.UserID != row.UserID || item.BatchID != row.ID {
				return gorm.ErrInvalidData
			}
			result := tx.db.Model(&model.EcommerceBatchItem{}).
				Where("user_id = ? AND batch_id = ? AND id = ? AND project_id = ? AND image_id = ?", row.UserID, row.ID, item.ID, item.ProjectID, item.ImageID).
				Updates(map[string]any{
					"revision": item.Revision, "status": item.Status, "message": item.Message,
					"task_id": item.TaskID, "resource_id": item.ResourceID, "amount_microcredits": item.AmountMicrocredits,
					"binding": item.Binding, "history_json": item.HistoryJSON, "request_json": item.RequestJSON,
					"is_sample": item.IsSample, "updated_at": next.UpdatedAt,
				})
			if result.Error != nil {
				return result.Error
			}
			if result.RowsAffected != 1 {
				return ErrEcommerceBatchConflict
			}
		}
		return nil
	})
	if err == nil {
		*row = next
	}
	return err
}

// BindEcommerceBatchImage 仅替换活动方案目标图位的任务编号，不重建策划内容或历史轮次。
func (r *Repository) BindEcommerceBatchImage(userID, projectID, roundID, imageID, priorTaskID, newTaskID string, expectedRevision int64) error {
	if userID == "" || projectID == "" || imageID == "" || newTaskID == "" || newTaskID == priorTaskID || expectedRevision < 1 {
		return gorm.ErrInvalidData
	}
	return r.Transaction(func(tx *Repository) error {
		project, err := lockEcommerceProject(tx.db, userID, projectID)
		if err != nil {
			return err
		}
		if project.Revision != expectedRevision || project.ActiveRoundID != roundID {
			return ErrEcommerceBatchConflict
		}
		var plan map[string]json.RawMessage
		var images []json.RawMessage
		if json.Unmarshal([]byte(project.PlanJSON), &plan) != nil || json.Unmarshal(plan["images"], &images) != nil {
			return ErrEcommerceBatchConflict
		}
		found := false
		for i, raw := range images {
			var image model.EcommercePlanTask
			if json.Unmarshal(raw, &image) != nil || image.TaskID == newTaskID {
				return ErrEcommerceBatchConflict
			}
			if image.ID != imageID {
				continue
			}
			if found || image.Reused || len(image.Versions) != 0 || image.TaskID != priorTaskID {
				return ErrEcommerceBatchConflict
			}
			found = true
			var fields map[string]json.RawMessage
			if err := json.Unmarshal(raw, &fields); err != nil {
				return err
			}
			fields["taskId"], err = json.Marshal(newTaskID)
			if err != nil {
				return err
			}
			images[i], err = json.Marshal(fields)
			if err != nil {
				return err
			}
		}
		if !found {
			return ErrEcommerceBatchConflict
		}
		plan["images"], err = json.Marshal(images)
		if err != nil {
			return err
		}
		encoded, err := json.Marshal(plan)
		if err != nil {
			return err
		}
		result := tx.db.Model(&model.EcommerceProject{}).
			Where("user_id = ? AND id = ? AND revision = ?", userID, projectID, expectedRevision).
			Updates(map[string]any{"plan_json": string(encoded), "revision": expectedRevision + 1, "status": "queued"})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrEcommerceBatchConflict
		}
		return nil
	})
}
