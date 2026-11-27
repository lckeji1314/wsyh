package repository

import (
	"yingce/backend/internal/model"

	"gorm.io/gorm/clause"
)

func (r *Repository) CreationTemplates(publicOnly bool) ([]model.CreationTemplate, error) {
	var items []model.CreationTemplate
	query := r.db.Model(&model.CreationTemplate{})
	if publicOnly {
		query = query.Where("enabled = ? AND status = ? AND visibility = ?", true, model.CreationTemplateStatusPublished, model.CreationTemplateVisibilityPublic)
	}
	err := query.Order("homepage_visible desc, homepage_order asc, sort_order asc, created_at asc").Find(&items).Error
	return items, err
}

func (r *Repository) CreationTemplate(id string) (*model.CreationTemplate, error) {
	var item model.CreationTemplate
	if err := r.db.First(&item, "id = ?", id).Error; err != nil {
		return nil, err
	}
	return &item, nil
}

func (r *Repository) CreationTemplatesByOwner(userID string) ([]model.CreationTemplate, error) {
	var items []model.CreationTemplate
	err := r.db.Where("owner_type = ? AND owner_user_id = ?", model.CreationTemplateOwnerUser, userID).Order("updated_at desc").Find(&items).Error
	return items, err
}

func (r *Repository) CountCreationTemplatesByOwner(userID string) (int64, error) {
	var count int64
	err := r.db.Model(&model.CreationTemplate{}).Where("owner_type = ? AND owner_user_id = ?", model.CreationTemplateOwnerUser, userID).Count(&count).Error
	return count, err
}

func (r *Repository) CreateCreationTemplate(item *model.CreationTemplate) error {
	return r.db.Create(item).Error
}

func (r *Repository) CreateCreationTemplateIfMissing(item *model.CreationTemplate) error {
	return r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(item).Error
}

func (r *Repository) SaveCreationTemplate(item *model.CreationTemplate) error {
	return r.db.Save(item).Error
}

func (r *Repository) DeleteCreationTemplate(id string) error {
	return r.db.Delete(&model.CreationTemplate{}, "id = ?", id).Error
}
