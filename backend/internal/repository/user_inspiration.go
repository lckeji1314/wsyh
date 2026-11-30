package repository

import (
	"errors"
	"strings"
	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var ErrInspirationRevisionConflict = errors.New("inspiration revision changed")

func (r *Repository) UserInspirations(readerID string) ([]model.UserInspiration, error) {
	entries := []model.UserInspiration{}
	query := r.db.Where("status = ?", model.InspirationApproved)
	if readerID != "" {
		query = r.db.Where("status = ? OR owner_id = ?", model.InspirationApproved, readerID)
	}
	err := query.Order("created_at desc, id asc").Find(&entries).Error
	return entries, err
}

func (r *Repository) AdminUserInspirations(status, search string, page, pageSize int) ([]model.UserInspiration, int64, error) {
	query := func() *gorm.DB {
		q := r.db.Model(&model.UserInspiration{})
		if status != "" {
			q = q.Where("status = ?", status)
		}
		if search != "" {
			literal := strings.NewReplacer("!", "!!", "%", "!%", "_", "!_").Replace(strings.ToLower(search))
			q = q.Where("LOWER(title) LIKE ? ESCAPE '!'", "%"+literal+"%")
		}
		return q
	}
	var total int64
	if err := query().Count(&total).Error; err != nil {
		return nil, 0, err
	}
	entries := []model.UserInspiration{}
	err := query().Order("updated_at desc, id asc").Offset((page - 1) * pageSize).Limit(pageSize).Find(&entries).Error
	return entries, total, err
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

func (r *Repository) UpdateUserInspiration(entry *model.UserInspiration, expectedRevision int64, expectedStatus string, audit *model.AdminAuditEvent) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		query := tx.Model(&model.UserInspiration{}).Where("id = ? AND owner_id = ? AND revision = ?", entry.ID, entry.OwnerID, expectedRevision)
		if expectedStatus != "" {
			query = query.Where("status = ?", expectedStatus)
		}
		result := query.
			Select("mode", "title", "image", "cover_resource_id", "work_url", "work_resource_id", "prompt", "category", "references", "canvas_id", "canvas_snapshot", "canvas_resources", "status", "revision", "review_note", "reviewed_by", "reviewed_at", "updated_at").Updates(entry)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return ErrInspirationRevisionConflict
		}
		if audit != nil {
			return tx.Create(audit).Error
		}
		return nil
	})
}

func (r *Repository) ReviewUserInspiration(entry *model.UserInspiration, audit *model.AdminAuditEvent) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		result := tx.Model(&model.UserInspiration{}).Where("id = ? AND revision = ? AND status = ?", entry.ID, entry.Revision, model.InspirationPending).
			Select("status", "review_note", "reviewed_by", "reviewed_at").Updates(entry)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return ErrInspirationRevisionConflict
		}
		return tx.Create(audit).Error
	})
}

func (r *Repository) InspirationAuthors(ids []string) (map[string]model.User, map[string]string, error) {
	users := []model.User{}
	identities := []model.UserIdentity{}
	if err := r.db.Select("id", "username", "display_name", "avatar_mode", "avatar_version").Where("id IN ?", ids).Find(&users).Error; err != nil {
		return nil, nil, err
	}
	if err := r.db.Select("user_id", "provider", "avatar_url").Where("user_id IN ? AND provider IN ?", ids, []string{"linuxdo", "wechat"}).Order("provider asc").Find(&identities).Error; err != nil {
		return nil, nil, err
	}
	byID, avatars := map[string]model.User{}, map[string]string{}
	for _, user := range users {
		byID[user.ID] = user
	}
	for _, identity := range identities {
		if _, exists := avatars[identity.UserID]; !exists {
			avatars[identity.UserID] = identity.AvatarURL
		}
	}
	return byID, avatars, nil
}

func (r *Repository) DeleteUserInspiration(ownerID, id string) error {
	result := r.db.Where("id = ? AND owner_id = ?", id, ownerID).Delete(&model.UserInspiration{})
	if result.Error == nil && result.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return result.Error
}
