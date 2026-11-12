package repository

import (
	"yingce/backend/internal/model"

	"gorm.io/gorm/clause"
)

// Prevent background updates from overwriting concurrent administrator edits.
func (r *Repository) CompareAndSwapEcommerceSkill(key, previous, next string) (bool, error) {
	result := r.db.Model(&model.SystemSetting{}).Where("key = ? AND value_json = ?", key, previous).Update("value_json", next)
	return result.RowsAffected == 1, result.Error
}

func (r *Repository) UserEcommerceSkills(userID string) ([]model.UserEcommerceSkill, error) {
	items := []model.UserEcommerceSkill{}
	err := r.db.Where("user_id = ?", userID).Find(&items).Error
	return items, err
}

func (r *Repository) HasUserEcommerceSkill(userID, skillID string) (bool, error) {
	var count int64
	err := r.db.Model(&model.UserEcommerceSkill{}).Where("user_id = ? AND skill_id = ?", userID, skillID).Count(&count).Error
	return count > 0, err
}

func (r *Repository) AddUserEcommerceSkill(item *model.UserEcommerceSkill) error {
	return r.db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "user_id"}, {Name: "skill_id"}},
		DoUpdates: clause.AssignmentColumns([]string{"installed_content_hash", "updated_at"}),
	}).Create(item).Error
}
