package repository

import (
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"yingce/backend/internal/model"
)

// Serialize admission against the same project row used by still-image inspections.
// SQLite additionally guards the write by quote, attempt and task ID.
func (r *Repository) WithEcommerceVideoQualitySource(userID, projectID string, revision int64, roundID string, fn func(*Repository) error) error {
	if userID == "" || projectID == "" || revision < 1 || fn == nil {
		return gorm.ErrInvalidData
	}
	return r.WithEcommerceQualitySource(&model.EcommerceQualityReview{UserID: userID, ProjectID: projectID, RoundID: roundID}, revision, 0, fn)
}
func (r *Repository) EcommerceVideoQualityLookup(userID, projectID, fingerprint string) (*model.EcommerceVideoQualityReview, error) {
	if userID == "" || projectID == "" || fingerprint == "" {
		return nil, gorm.ErrInvalidData
	}
	var row model.EcommerceVideoQualityReview
	err := r.db.Where("user_id = ? AND project_id = ? AND fingerprint = ?", userID, projectID, fingerprint).Order("attempt DESC").Limit(1).Find(&row).Error
	if err != nil || row.ID == "" {
		return nil, err
	}
	return &row, nil
}
func (r *Repository) InsertEcommerceVideoQualityReview(row *model.EcommerceVideoQualityReview) error {
	if row == nil || row.ID == "" || row.UserID == "" || row.ProjectID == "" || row.Fingerprint == "" || row.Attempt < 1 || row.QuoteKey == "" || row.ResourceID == "" {
		return gorm.ErrInvalidData
	}
	result := r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(row)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrEcommerceRoundConflict
	}
	return nil
}
func (r *Repository) UpdateEcommerceVideoQualityReview(before, after *model.EcommerceVideoQualityReview) error {
	if before == nil || after == nil || before.ID == "" || before.ID != after.ID || before.UserID != after.UserID || before.ProjectID != after.ProjectID || before.Fingerprint != after.Fingerprint || before.Attempt != after.Attempt {
		return gorm.ErrInvalidData
	}
	update := r.db.Model(&model.EcommerceVideoQualityReview{}).Where("id = ? AND user_id = ? AND project_id = ? AND attempt = ? AND fingerprint = ? AND quote_key = ? AND task_id = ? AND updated_at = ?", before.ID, before.UserID, before.ProjectID, before.Attempt, before.Fingerprint, before.QuoteKey, before.TaskID, before.UpdatedAt)
	if before.TaskID != "" {
		if before.TaskID != after.TaskID || before.ReviewedAt != nil || after.ReviewedAt == nil {
			return ErrEcommerceRoundConflict
		}
		update = update.Where("reviewed_at IS NULL").Select("ReviewedAt", "UpdatedAt")
	} else if after.TaskID != "" {
		if before.QuoteKey != after.QuoteKey {
			return ErrEcommerceRoundConflict
		}
		update = update.Select("TaskID", "UpdatedAt")
	} else {
		update = update.Select("QuoteKey", "QuoteHash", "ExpiresAt", "AmountMicrocredits", "BillingMode", "Quantity", "UpdatedAt")
	}
	result := update.Updates(after)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrEcommerceRoundConflict
	}
	return nil
}
