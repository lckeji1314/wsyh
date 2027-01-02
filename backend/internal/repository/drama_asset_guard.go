package repository

import (
	"gorm.io/gorm/clause"

	"yingce/backend/internal/model"
)

// DramaCastForUpdate 由补全事务调用。锁住本作品的目标行后再决定哪些字段允许自动写入。
func (r *Repository) DramaCastForUpdate(projectID, castID string) (*model.DramaCast, error) {
	var cast model.DramaCast
	if err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).
		Where("project_id = ? AND id = ?", projectID, castID).Take(&cast).Error; err != nil {
		return nil, err
	}
	return &cast, nil
}

// DramaScriptSourceVersions 只读本集所用章节的版本。正式写入分镜时在同一事务内锁定这些章节。
func (r *Repository) DramaScriptSourceVersions(projectID string, ids []string, lock bool) ([]model.ProjectUnit, error) {
	var chapters []model.ProjectUnit
	query := r.db.Select("id", "position", "updated_at").
		Where("project_id = ? AND kind = ? AND id IN ?", projectID, model.ProjectUnitKindChapter, ids).
		Order("position ASC, id ASC")
	if lock {
		query = query.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	err := query.Find(&chapters).Error
	return chapters, err
}
