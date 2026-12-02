package repository

import (
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

func (r *Repository) CreateSkillWithPackage(skill *model.Skill, version *model.SkillVersion, files []model.SkillFile, ownerState *model.UserSkillState) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(skill).Error; err != nil {
			return err
		}
		if err := tx.Create(version).Error; err != nil {
			return err
		}
		if len(files) > 0 {
			if err := tx.Create(&files).Error; err != nil {
				return err
			}
		}
		return tx.Create(ownerState).Error
	})
}

type SkillVersionWrite struct {
	BaseVersionID          string
	BaseSourceType         string
	BaseContentHash        string
	RequireUneditedContent bool
	Info                   *SkillInfoUpdate
	AdminContentEditedAt   *time.Time
}

// CommitSkillVersion only writes package-owned columns. Explicit author edits
// may include presentation fields in the same transaction; stale snapshots never do.
func (r *Repository) CommitSkillVersion(skill *model.Skill, version *model.SkillVersion, files []model.SkillFile, write SkillVersionWrite) (bool, error) {
	applied := false
	err := r.db.Transaction(func(tx *gorm.DB) error {
		updates := map[string]any{
			"instruction": skill.Instruction, "current_version_id": version.ID, "version_label": version.VersionLabel,
			"content_hash": version.ContentHash, "file_count": version.FileCount, "total_bytes": version.TotalBytes,
			"source_type": skill.SourceType, "source_url": skill.SourceURL, "source_ref": skill.SourceRef,
			"source_subdir": skill.SourceSubdir, "source_commit": skill.SourceCommit, "auto_update": skill.AutoUpdate,
			"sync_status": skill.SyncStatus, "sync_error": skill.SyncError, "last_checked_at": skill.LastCheckedAt,
			"last_synced_at": skill.LastSyncedAt, "updated_at": time.Now(),
		}
		if write.Info != nil {
			for column, value := range write.Info.columns() {
				updates[column] = value
			}
		}
		if write.AdminContentEditedAt != nil {
			updates["admin_content_edited_at"] = write.AdminContentEditedAt
		}
		query := tx.Model(&model.Skill{}).
			Where("id = ? AND owner_id = ? AND source = ? AND COALESCE(source_type, '') = ? AND COALESCE(current_version_id, '') = ? AND COALESCE(content_hash, '') = ?", skill.ID, skill.OwnerID, skill.Source, write.BaseSourceType, write.BaseVersionID, write.BaseContentHash)
		if write.RequireUneditedContent {
			query = query.Where("admin_content_edited_at IS NULL")
		} else {
			query = query.Where(map[string]any{"admin_content_edited_at": skill.AdminContentEditedAt})
		}
		if write.Info != nil {
			query = query.Where(map[string]any{"admin_info_edited_at": skill.AdminInfoEditedAt})
		}
		result := query.UpdateColumns(updates)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return nil
		}
		if err := tx.Create(version).Error; err != nil {
			return err
		}
		if len(files) > 0 {
			if err := tx.Create(&files).Error; err != nil {
				return err
			}
		}
		applied = true
		return nil
	})
	return applied, err
}

func (r *Repository) SkillVersion(id string) (*model.SkillVersion, error) {
	var version model.SkillVersion
	if err := r.db.First(&version, "id = ?", id).Error; err != nil {
		return nil, err
	}
	return &version, nil
}

func (r *Repository) SkillFiles(versionID string) ([]model.SkillFile, error) {
	var files []model.SkillFile
	err := r.db.Where("skill_version_id = ?", versionID).Order("path asc").Find(&files).Error
	return files, err
}

func (r *Repository) SkillsForPackageEnsure() ([]model.Skill, error) {
	var skills []model.Skill
	err := r.db.Scopes(readableSkills).Find(&skills).Error
	return skills, err
}

func (r *Repository) AutoUpdatingGitHubSkills() ([]model.Skill, error) {
	var skills []model.Skill
	err := r.db.Where("status = ? AND source_type = ? AND auto_update = ?", 1, "github", true).Find(&skills).Error
	return skills, err
}

func (r *Repository) ApplyGitHubSkillSync(base *model.Skill, updates map[string]any, version *model.SkillVersion, files []model.SkillFile, name, description string) (bool, error) {
	applied := false
	err := r.db.Transaction(func(tx *gorm.DB) error {
		result := tx.Model(&model.Skill{}).Where("id = ? AND owner_id = ? AND status = 1 AND source_type = 'github' AND current_version_id = ? AND source_commit = ?", base.ID, base.OwnerID, base.CurrentVersionID, base.SourceCommit).UpdateColumns(updates)
		if result.Error != nil || result.RowsAffected == 0 {
			return result.Error
		}
		if version != nil {
			if err := tx.Create(version).Error; err != nil {
				return err
			}
			if err := tx.Create(&files).Error; err != nil {
				return err
			}
		}
		if name != "" {
			if err := tx.Model(&model.Skill{}).Where("id = ? AND admin_info_edited_at IS NULL", base.ID).Updates(map[string]any{"name": name, "description": description}).Error; err != nil {
				return err
			}
		}
		applied = true
		return nil
	})
	return applied, err
}

func (r *Repository) RepairSkillPackageMetadata(skill *model.Skill, version *model.SkillVersion, fileCount int) (bool, error) {
	result := r.db.Model(&model.Skill{}).
		Where("id = ? AND owner_id = ? AND source = ? AND COALESCE(source_type, '') = ? AND COALESCE(current_version_id, '') = ? AND COALESCE(content_hash, '') = ?", skill.ID, skill.OwnerID, skill.Source, skill.SourceType, skill.CurrentVersionID, skill.ContentHash).
		UpdateColumns(map[string]any{
			"current_version_id": version.ID, "version_label": version.VersionLabel, "content_hash": version.ContentHash,
			"file_count": fileCount, "total_bytes": version.TotalBytes,
		})
	return result.RowsAffected == 1, result.Error
}
