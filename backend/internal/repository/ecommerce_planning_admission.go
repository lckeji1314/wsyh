package repository

import (
	"yingce/backend/internal/model"

	"gorm.io/gorm/clause"
)

// EcommercePlanningReceipt 查同一用户的提交键和同一草稿版本，覆盖回执丢失和多窗口提交。
func (r *Repository) EcommercePlanningReceipt(userID, keyHash, projectID string, revision int64) (*model.EcommercePlanningAdmission, error) {
	var receipt model.EcommercePlanningAdmission
	err := r.db.Where("user_id = ? AND (key_hash = ? OR (project_id = ? AND project_revision = ?))", userID, keyHash, projectID, revision).
		Order(clause.OrderBy{Expression: clause.Expr{SQL: "CASE WHEN key_hash = ? THEN 0 ELSE 1 END", Vars: []any{keyHash}}}).
		Take(&receipt).Error
	return &receipt, err
}

// ReserveEcommercePlanning is called inside the task reservation transaction.
// The locked project prevents a concurrent save or deletion during admission.
func (r *Repository) ReserveEcommercePlanning(receipt *model.EcommercePlanningAdmission) error {
	project, err := lockEcommerceProject(r.db, receipt.UserID, receipt.ProjectID)
	if err != nil {
		return err
	}
	if project.Revision != receipt.ProjectRevision {
		return ErrCreationConflict
	}
	result := r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(receipt)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrCreationConflict
	}
	return nil
}
