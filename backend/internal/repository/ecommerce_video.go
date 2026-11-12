package repository

import (
	"encoding/json"
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

var ErrEcommerceVideoChanged = errors.New("ecommerce video state changed")

// A stop must fence retries inside the same transaction that queues the task.
func lockEcommerceVideoTaskRun(tx *gorm.DB, task *model.Task) error {
	var input struct {
		Metadata struct {
			Source string `json:"source"`
			RunID  string `json:"ecommerceVideoRunId"`
		} `json:"metadata"`
	}
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return nil
	}
	if input.Metadata.Source != "ecommerce-video" {
		return nil
	}
	var run model.EcommerceVideoRun
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ? AND user_id = ?", input.Metadata.RunID, task.UserID).First(&run).Error; err != nil {
		return err
	}
	if (run.Status != "queued" && run.Status != "running") || run.CurrentTaskID != task.ID {
		return ErrEcommerceVideoChanged
	}
	return nil
}

func (r *Repository) ResumeEcommerceVideoRun(run *model.EcommerceVideoRun) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		if _, err := lockEcommerceProject(tx, run.UserID, run.ProjectID); err != nil {
			return err
		}
		return New(tx).SaveEcommerceVideoRun(run)
	})
}

func (r *Repository) CreateEcommerceVideoRun(run *model.EcommerceVideoRun) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		if _, err := lockEcommerceProject(tx, run.UserID, run.ProjectID); err != nil {
			return err
		}
		return tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "user_id"}, {Name: "idempotency_key"}}, DoNothing: true}).Create(run).Error
	})
}

func (r *Repository) EcommerceVideoRun(userID, id string) (*model.EcommerceVideoRun, error) {
	var run model.EcommerceVideoRun
	err := r.db.Where("user_id = ? AND id = ?", userID, id).First(&run).Error
	return &run, err
}

func (r *Repository) EcommerceVideoRunByKey(userID, key string) (*model.EcommerceVideoRun, error) {
	var run model.EcommerceVideoRun
	err := r.db.Where("user_id = ? AND idempotency_key = ?", userID, key).First(&run).Error
	return &run, err
}

func (r *Repository) EcommerceVideoRuns(userID, projectID, before string, limit int) ([]model.EcommerceVideoRun, error) {
	rows := make([]model.EcommerceVideoRun, 0)
	query := r.db.Where("user_id = ? AND project_id = ?", userID, projectID)
	if before != "" {
		cursor, err := r.EcommerceVideoRun(userID, before)
		if err != nil {
			return nil, err
		}
		if cursor.ProjectID != projectID {
			return nil, gorm.ErrRecordNotFound
		}
		query = query.Where("created_at < ? OR (created_at = ? AND id < ?)", cursor.CreatedAt, cursor.CreatedAt, cursor.ID)
	}
	err := query.Order("created_at desc, id desc").Limit(limit).Find(&rows).Error
	return rows, err
}

func (r *Repository) PendingEcommerceVideoRuns(limit int) ([]model.EcommerceVideoRun, error) {
	var rows []model.EcommerceVideoRun
	err := r.db.Where("status IN ? AND (lease_expires_at IS NULL OR lease_expires_at < ?)", []string{"queued", "running"}, time.Now()).Order("updated_at, id").Limit(limit).Find(&rows).Error
	return rows, err
}

func (r *Repository) ClaimEcommerceVideoRun(run *model.EcommerceVideoRun, owner string) (bool, error) {
	now := time.Now()
	expires := now.Add(10 * time.Minute)
	result := r.db.Model(&model.EcommerceVideoRun{}).Where("id = ? AND version = ? AND status IN ? AND (lease_expires_at IS NULL OR lease_expires_at < ?)", run.ID, run.Version, []string{"queued", "running"}, now).Updates(map[string]any{"lease_owner": owner, "lease_expires_at": expires})
	if result.Error != nil || result.RowsAffected != 1 {
		return false, result.Error
	}
	run.LeaseOwner, run.LeaseExpiresAt = owner, &expires
	return true, nil
}

func (r *Repository) ReleaseEcommerceVideoRun(id, owner string) error {
	return r.db.Model(&model.EcommerceVideoRun{}).Where("id = ? AND lease_owner = ?", id, owner).Updates(map[string]any{"lease_owner": "", "lease_expires_at": nil}).Error
}

// Version and lease checks also protect child-task binding in the caller's transaction.
func (r *Repository) SaveEcommerceVideoRun(run *model.EcommerceVideoRun) error {
	query := r.db.Model(&model.EcommerceVideoRun{}).Where("id = ? AND user_id = ? AND version = ?", run.ID, run.UserID, run.Version)
	if run.LeaseOwner != "" {
		query = query.Where("lease_owner = ? AND lease_expires_at > ?", run.LeaseOwner, time.Now())
	}
	result := query.Updates(map[string]any{"status": run.Status, "stage": run.Stage, "current_segment": run.CurrentSegment, "plan_json": run.PlanJSON, "planner_task_id": run.PlannerTaskID, "current_task_id": run.CurrentTaskID, "render_task_id": run.RenderTaskID, "error": run.Error, "version": run.Version + 1, "updated_at": time.Now()})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrEcommerceVideoChanged
	}
	run.Version++
	return nil
}
