package repository

import (
	"errors"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"yingce/backend/internal/model"
)

func (r *Repository) EcommercePlanningTarget(userID, projectID string) (*model.EcommercePlanningTarget, error) {
	var row model.EcommercePlanningTarget
	if err := r.db.Where("user_id = ? AND project_id = ?", userID, projectID).Take(&row).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

// Serialize claims for one source. Acquire SQLite's writer before reading the
// latest attempt so that a concurrent reader never has to upgrade its snapshot.
func (r *Repository) WithEcommercePlanningSource(userID, sourceID string, revision int64, inputHash string, fn func(*Repository, *model.EcommercePlanningTarget) error) error {
	return r.Transaction(func(tx *Repository) error {
		if tx.Dialect() == "sqlite" {
			if err := tx.db.Model(&model.EcommerceProject{}).Where("user_id = ? AND id = ?", userID, sourceID).UpdateColumn("revision", gorm.Expr("revision")).Error; err != nil {
				return err
			}
		}
		source, err := lockEcommerceProject(tx.db, userID, sourceID)
		if err != nil {
			return err
		}
		if source.Revision != revision {
			return ErrCreationConflict
		}
		var latest model.EcommercePlanningTarget
		if err := tx.db.Where("user_id = ? AND input_hash = ?", userID, inputHash).Order("attempt DESC").Limit(1).Find(&latest).Error; err != nil {
			return err
		}
		if latest.ID == "" {
			return fn(tx, nil)
		}
		if latest.SourceProjectID != sourceID || latest.SourceRevision != revision {
			return ErrCreationConflict
		}
		return fn(tx, &latest)
	})
}

// Only use inside WithEcommercePlanningSource. Both inserts commit, or neither does.
func (r *Repository) InsertEcommercePlanningTarget(row *model.EcommercePlanningTarget, project *model.EcommerceProject) error {
	if row.ID == "" || row.UserID == "" || row.InputHash == "" || project.ID == "" || project.UserID != row.UserID || row.ProjectID != project.ID || row.ProjectRevision != project.Revision || row.Attempt < 1 {
		return gorm.ErrInvalidData
	}
	result := r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(row)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrCreationConflict
	}
	return r.CreateEcommerceProject(project)
}

// A planning retry must name the exact admitted task and its original billing order.
// Use the same transaction and keep both rows stable through the replacement claim.
func (r *Repository) EcommercePlanningRetryEvidence(userID, projectID, taskID string) (*model.Task, *model.BillingOrder, error) {
	var task model.Task
	if err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Where("user_id = ? AND project_id = ? AND id = ?", userID, projectID, taskID).Take(&task).Error; err != nil {
		return nil, nil, err
	}
	var order model.BillingOrder
	err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Where("user_id = ? AND task_id = ?", userID, taskID).Take(&order).Error
	if errors.Is(err, gorm.ErrRecordNotFound) && task.BillingOrderID == "" {
		return &task, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	if task.BillingOrderID == "" || order.ID != task.BillingOrderID {
		return nil, nil, ErrCreationConflict
	}
	return &task, &order, nil
}
