package repository

import (
	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func (r *Repository) VisibleUserInspirations(ownerID string) ([]model.UserInspiration, error) {
	entries := []model.UserInspiration{}
	query := r.db.Where("visibility = ?", "public")
	if ownerID != "" {
		query = r.db.Where("owner_id = ? OR visibility = ?", ownerID, "public")
	}
	err := query.Order("created_at desc, id asc").Find(&entries).Error
	return entries, err
}

func (r *Repository) UserInspiration(id string) (*model.UserInspiration, error) {
	var entry model.UserInspiration
	err := r.db.First(&entry, "id = ?", id).Error
	return &entry, err
}

func (r *Repository) CreateUserInspiration(entry *model.UserInspiration) (*model.UserInspiration, error) {
	query := r.db
	if entry.ClientID != nil {
		query = query.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "owner_id"}, {Name: "client_id"}}, DoNothing: true})
	}
	result := query.Create(entry)
	if result.Error != nil {
		return nil, result.Error
	}
	if result.RowsAffected == 0 && entry.ClientID != nil {
		var existing model.UserInspiration
		err := r.db.Where("owner_id = ? AND client_id = ?", entry.OwnerID, *entry.ClientID).First(&existing).Error
		return &existing, err
	}
	return entry, nil
}

func (r *Repository) UpdateUserInspiration(entry *model.UserInspiration) error {
	result := r.db.Model(&model.UserInspiration{}).Where("id = ? AND owner_id = ?", entry.ID, entry.OwnerID).
		Select("visibility", "mode", "title", "description", "image", "prompt", "prompt_zh", "category", "tags", "ratio", "references", "updated_at").Updates(entry)
	if result.Error == nil && result.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return result.Error
}

func (r *Repository) DeleteUserInspiration(ownerID, id string) error {
	result := r.db.Where("id = ? AND owner_id = ?", id, ownerID).Delete(&model.UserInspiration{})
	if result.Error == nil && result.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return result.Error
}
