package repository

import (
	"slices"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"yingce/backend/internal/model"
)

func (r *Repository) EcommerceTranslations(userID string) ([]model.EcommerceTranslation, error) {
	rows := []model.EcommerceTranslation{}
	err := r.db.Select("id, name, revision, created_at, updated_at").Where("user_id = ?", userID).
		Order("updated_at DESC, id DESC").Find(&rows).Error
	return rows, err
}

func (r *Repository) EcommerceTranslation(userID, batchID string, lock bool) (*model.EcommerceTranslation, error) {
	var row model.EcommerceTranslation
	q := r.db.Where("user_id = ? AND id = ?", userID, batchID)
	if lock {
		q = q.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	err := q.Take(&row).Error
	return &row, err
}

func (r *Repository) EcommerceTranslationByKey(userID, hash string) (*model.EcommerceTranslation, error) {
	var row model.EcommerceTranslation
	err := r.db.Where("user_id = ? AND key_hash = ?", userID, hash).Take(&row).Error
	return &row, err
}

func (r *Repository) EcommerceTranslationLinks(userID, batchID string) (map[string]string, error) {
	var links []model.EcommerceTranslationResource
	if err := r.db.Where("user_id = ? AND batch_id = ?", userID, batchID).Find(&links).Error; err != nil {
		return nil, err
	}
	found := make(map[string]string, len(links))
	for _, link := range links {
		found[link.ResourceID] = link.Version
	}
	return found, nil
}

// Use the same resource lock order as deletion. Only image metadata is needed.
func (r *Repository) EcommerceTranslationFiles(userID string, ids []string) ([]model.Resource, error) {
	var files []model.Resource
	for page := range slices.Chunk(ids, 400) {
		var rows []model.Resource
		if err := r.db.Clauses(clause.Locking{Strength: "SHARE"}).
			Where("user_id = ? AND id IN ? AND status = ? AND kind = ?", userID, page, model.ResourceStatusReady, "image").
			Order("id").Find(&rows).Error; err != nil {
			return nil, err
		}
		if len(rows) != len(page) {
			return nil, gorm.ErrRecordNotFound
		}
		files = append(files, rows...)
	}
	return files, nil
}

// Save and delete run under the same batch row lock as model submission. The
// revision predicate also prevents lost updates when the driver omits FOR UPDATE.
func (r *Repository) SaveEcommerceTranslation(row *model.EcommerceTranslation, added []model.EcommerceTranslationResource, removed []string) error {
	if row.Revision == 1 {
		if err := r.db.Create(row).Error; err != nil {
			return err
		}
	} else {
		write := r.db.Model(&model.EcommerceTranslation{}).
			Where("user_id = ? AND id = ? AND revision = ?", row.UserID, row.ID, row.Revision-1).
			Updates(map[string]any{"name": row.Name, "images_json": row.ImagesJSON, "revision": row.Revision, "updated_at": row.UpdatedAt})
		if write.Error != nil {
			return write.Error
		}
		if write.RowsAffected != 1 {
			return ErrCreationConflict
		}
	}
	if len(added) > 0 {
		if err := r.db.CreateInBatches(&added, 150).Error; err != nil {
			return err
		}
	}
	for page := range slices.Chunk(removed, 400) {
		if err := r.db.Where("user_id = ? AND batch_id = ? AND resource_id IN ?", row.UserID, row.ID, page).
			Delete(&model.EcommerceTranslationResource{}).Error; err != nil {
			return err
		}
	}
	return nil
}

func (r *Repository) DeleteEcommerceTranslation(userID, id string, revision int64) error {
	write := r.db.Where("user_id = ? AND id = ? AND revision = ?", userID, id, revision).Delete(&model.EcommerceTranslation{})
	if write.Error != nil {
		return write.Error
	}
	if write.RowsAffected != 1 {
		return ErrCreationConflict
	}
	return r.db.Where("user_id = ? AND batch_id = ?", userID, id).Delete(&model.EcommerceTranslationResource{}).Error
}
