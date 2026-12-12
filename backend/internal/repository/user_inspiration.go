package repository

import (
	"errors"
	"fmt"
	"strings"
	"yingce/backend/internal/assets"
	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var ErrInspirationRevisionConflict = errors.New("inspiration revision changed")

func (r *Repository) UserInspirations(readerID string, options ...model.InspirationQuery) ([]model.UserInspiration, error) {
	filter := model.InspirationQuery{Page: 1, PageSize: 24}
	if len(options) > 0 {
		filter = options[0]
	}
	entries := []model.UserInspiration{}
	query := r.db.Where("status = ?", model.InspirationApproved)
	if readerID != "" {
		query = r.db.Where("(status = ? OR owner_id = ?)", model.InspirationApproved, readerID)
	}
	ordering := clause.OrderBy{Expression: clause.Expr{SQL: "created_at desc, id asc"}}
	if filter.Feed == "favorites" {
		if len(filter.FavoriteIDs) == 0 {
			return entries, nil
		}
		query = query.Where("id IN ?", filter.FavoriteIDs)
		ranks := make([]string, 0, len(filter.FavoriteIDs))
		values := make([]any, 0, len(filter.FavoriteIDs))
		for index, id := range filter.FavoriteIDs {
			ranks = append(ranks, fmt.Sprintf("WHEN ? THEN %d", index))
			values = append(values, id)
		}
		ordering = clause.OrderBy{Expression: clause.Expr{SQL: "CASE id " + strings.Join(ranks, " ") + " END", Vars: values}}
	} else if readerID != "" && (filter.Feed == "recommended" || filter.Feed == "featured") {
		ordering = clause.OrderBy{Expression: clause.Expr{SQL: "CASE WHEN owner_id = ? THEN 0 ELSE 1 END, created_at DESC, id ASC", Vars: []any{readerID}}}
	}
	if filter.Feed == "featured" {
		query = query.Where("status = ? AND (mode = 'canvas' OR COALESCE(canvas_id,'') <> '' OR COALESCE(\"references\",'') NOT IN ('','[]','null'))", model.InspirationApproved)
	}
	if filter.Media == "canvas" {
		query = query.Where("mode = 'canvas' OR COALESCE(canvas_id,'') <> ''")
	} else if filter.Media == "video" || filter.Media == "image" {
		pathSQL := "split_part(split_part(work_url, chr(63), 1), '#', 1)"
		if r.db.Dialector.Name() == "sqlite" {
			pathSQL = "substr(work_url, 1, instr(work_url || char(63), char(63)) - 1)"
			pathSQL = "substr(" + pathSQL + ", 1, instr(" + pathSQL + " || '#', '#') - 1)"
		}
		pathSQL = "LOWER(" + pathSQL + ")"
		// Decode the extension's ASCII characters just as url.Parse decodes Path.
		for _, pair := range [][2]string{{"%2e", "."}, {"%6d", "m"}, {"%70", "p"}, {"%34", "4"}, {"%77", "w"}, {"%65", "e"}, {"%62", "b"}, {"%6f", "o"}, {"%76", "v"}, {"%67", "g"}, {"%4d", "m"}, {"%50", "p"}, {"%57", "w"}, {"%45", "e"}, {"%42", "b"}, {"%4f", "o"}, {"%56", "v"}, {"%47", "g"}} {
			pathSQL = "REPLACE(" + pathSQL + ", '" + pair[0] + "', '" + pair[1] + "')"
		}
		videoURL := []string{}
		for _, extension := range []string{"mp4", "webm", "mov", "m4v", "ogv"} {
			videoURL = append(videoURL, pathSQL+" LIKE '%."+extension+"'")
		}
		// Match the bounded list projection without loading full canvas snapshots.
		mediaKind := `CASE
            WHEN mode IN ('image','video') THEN mode
            WHEN mode = 'canvas' AND EXISTS (SELECT 1 FROM resources WHERE resources.id = user_inspirations.work_resource_id AND resources.status = 'ready' AND resources.kind IN ('image','video'))
                THEN (SELECT resources.kind FROM resources WHERE resources.id = user_inspirations.work_resource_id)
            WHEN mode = 'canvas' AND COALESCE(work_url,'') <> '' THEN CASE WHEN (` + strings.Join(videoURL, " OR ") + `) THEN 'video' ELSE 'image' END
            WHEN COALESCE(preview_video,'') <> '' THEN 'video'
            WHEN COALESCE(preview_image,'') <> '' THEN 'image'
            ELSE '' END`
		query = query.Where("("+mediaKind+") = ?", filter.Media)
	}
	if filter.Category != "" {
		query = query.Where("category = ?", filter.Category)
	}
	if filter.Search != "" {
		literal := strings.NewReplacer("!", "!!", "%", "!%", "_", "!_").Replace(strings.ToLower(filter.Search))
		query = query.Where("(LOWER(title) LIKE ? ESCAPE '!' OR LOWER(category) LIKE ? ESCAPE '!')", "%"+literal+"%", "%"+literal+"%")
	}
	projection := []string{"id", "owner_id", "mode", "title", "image", "cover_resource_id", "work_url", "work_resource_id", "category", "canvas_id", "status", "revision", "preview_image", "preview_video",
		"COALESCE(\"references\",'') NOT IN ('','[]','null') AS has_references",
		"COALESCE(canvas_id,'') <> '' AS has_canvas"}
	err := query.Select(projection).Clauses(ordering).Offset((filter.Page - 1) * filter.PageSize).Limit(filter.PageSize + 1).Find(&entries).Error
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
	projection := []string{"id", "owner_id", "mode", "title", "image", "cover_resource_id", "work_url", "work_resource_id", "category", "canvas_id", "status", "revision", "review_note", "reviewed_by", "reviewed_at", "created_at", "updated_at", "preview_image", "preview_video"}
	if err := query().Select(projection).Order("updated_at desc, id asc").Offset((page - 1) * pageSize).Limit(pageSize).Find(&entries).Error; err != nil {
		return nil, 0, err
	}
	for index := range entries {
		if entries[index].References == nil {
			entries[index].References = []model.InspirationReference{}
		}
	}
	return entries, total, nil
}

func (r *Repository) UserInspiration(id string) (*model.UserInspiration, error) {
	var entry model.UserInspiration
	err := r.db.First(&entry, "id = ?", id).Error
	return &entry, err
}

func (r *Repository) CreateUserInspiration(entry *model.UserInspiration) (*model.UserInspiration, error) {
	assets.RefreshInspirationPreview(entry)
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
	assets.RefreshInspirationPreview(entry)
	return r.db.Transaction(func(tx *gorm.DB) error {
		query := tx.Model(&model.UserInspiration{}).Where("id = ? AND owner_id = ? AND revision = ?", entry.ID, entry.OwnerID, expectedRevision)
		if expectedStatus != "" {
			query = query.Where("status = ?", expectedStatus)
		}
		result := query.
			Select("mode", "title", "image", "cover_resource_id", "work_url", "work_resource_id", "prompt", "category", "references", "canvas_id", "canvas_snapshot", "canvas_resources", "status", "revision", "review_note", "reviewed_by", "reviewed_at", "updated_at", "preview_image", "preview_video").Updates(entry)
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
