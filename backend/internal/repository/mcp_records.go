package repository

import "gorm.io/gorm"

func (r *Repository) mcpCreativeRevisions(userID, kind string) *gorm.DB {
	return r.db.Table("creative_records AS c").
		Joins("JOIN creative_revisions AS v ON v.record_id = c.id AND v.user_id = c.user_id").
		Where("c.user_id = ? AND c.kind = ?", userID, kind)
}

const mcpRecordFields = "c.id, c.kind, v.name, v.version, c.created_at, v.created_at AS updated_at"

// 列表和版本目录只读元数据，避免一次取回所有历史分镜及人物快照。
func (r *Repository) MCPCreativeRecordPage(userID, kind, id string, page, size int) ([]CreativeRecordView, error) {
	if userID == "" || kind == "" || page < 1 || page > 10000 || size < 1 || size > 100 {
		return nil, gorm.ErrInvalidData
	}
	query := r.mcpCreativeRevisions(userID, kind).Select(mcpRecordFields)
	if id == "" {
		query = query.Where("v.version = c.version").Order("c.updated_at DESC, c.id DESC")
	} else {
		query = query.Where("c.id = ?", id).Order("v.version DESC")
	}
	var rows []CreativeRecordView
	err := query.Offset((page - 1) * size).Limit(size + 1).Scan(&rows).Error
	return rows, err
}

// version 为零时读取当前版本。指定版本缺失时不回退到新版。
func (r *Repository) MCPCreativeRecord(userID, kind, id string, version int64) (*CreativeRecordView, error) {
	if userID == "" || kind == "" || id == "" || version < 0 {
		return nil, gorm.ErrRecordNotFound
	}
	query := r.mcpCreativeRevisions(userID, kind).Where("c.id = ?", id)
	if version == 0 {
		query = query.Where("v.version = c.version")
	} else {
		query = query.Where("v.version = ?", version)
	}
	var row CreativeRecordView
	if err := query.Select(mcpRecordFields + ", v.data_json").Take(&row).Error; err != nil {
		return nil, err
	}
	return &row, nil
}
