package repository

import (
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

// Prevent background updates from overwriting concurrent administrator edits.
func (r *Repository) CompareAndSwapEcommerceSkill(key, previous, next string) (bool, error) {
	if previous == "" {
		result := r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(&model.SystemSetting{Key: key, ValueJSON: next})
		return result.RowsAffected == 1, result.Error
	}
	result := r.db.Model(&model.SystemSetting{}).Where("key = ? AND value_json = ?", key, previous).Update("value_json", next)
	return result.RowsAffected == 1, result.Error
}

func (r *Repository) EcommerceCatalogPreviouslyUsed(knowledgeSourceID, installedPrefix string) (bool, error) {
	var source model.EcommerceKnowledgeSource
	found := r.db.Select("id").Where("id = ?", knowledgeSourceID).Limit(1).Find(&source)
	if found.Error != nil || found.RowsAffected != 0 {
		return found.RowsAffected != 0, found.Error
	}
	var project model.EcommerceProject
	found = r.db.Select("id").Limit(1).Find(&project)
	if found.Error != nil || found.RowsAffected != 0 {
		return found.RowsAffected != 0, found.Error
	}
	installed, err := r.SystemSettingsWithPrefix(installedPrefix, 1)
	return len(installed) != 0, err
}
