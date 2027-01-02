package repository

import (
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

// LockOrCreateQualityIssue 在调用方事务中先尝试插入，避免 SQLite 读事务升级；
// PostgreSQL 冲突时锁住已有记录，确保并发检测只产生一次新建或重开。
func (r *Repository) LockOrCreateQualityIssue(candidate *model.QualityIssue) (*model.QualityIssue, bool, error) {
	insert := r.db.Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "source"}, {Name: "fingerprint"}}, DoNothing: true,
	}).Create(candidate)
	if insert.Error != nil {
		return nil, false, insert.Error
	}
	if insert.RowsAffected == 1 {
		return candidate, true, nil
	}
	query := r.db.Where("source = ? AND fingerprint = ?", candidate.Source, candidate.Fingerprint)
	if r.Dialect() == "postgres" {
		query = query.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	var current model.QualityIssue
	if err := query.First(&current).Error; err != nil {
		return nil, false, err
	}
	return &current, false, nil
}

func (r *Repository) QualityIssue(id string) (*model.QualityIssue, error) {
	var issue model.QualityIssue
	if err := r.db.First(&issue, "id = ?", id).Error; err != nil {
		return nil, err
	}
	return &issue, nil
}

// ReplaceQualityIssue 也写入零值，以清空重开前的操作人和时间。
func (r *Repository) ReplaceQualityIssue(next *model.QualityIssue) (bool, error) {
	update := r.db.Model(&model.QualityIssue{}).
		Where("id = ? AND revision = ?", next.ID, next.Revision-1).
		Select("*").Omit("id", "created_at").UpdateColumns(next)
	return update.RowsAffected == 1, update.Error
}

func (r *Repository) ResolveVerifiedQualityIssues(scope model.QualityIssue, passedAt time.Time) error {
	query := r.db.Model(&model.QualityIssue{}).
		Where("source = ? AND user_id = ? AND project_id = ? AND ref_type = ? AND ref_id = ?",
			scope.Source, scope.UserID, scope.ProjectID, scope.RefType, scope.RefID).
		Where("status = ? AND verifying_at < ? AND last_seen_at < ? AND last_event_hash <> ?",
			model.QualityIssueVerifying, passedAt, passedAt, scope.LastEventHash)
	if scope.Code != "" {
		query = query.Where("code = ?", scope.Code)
	}
	return query.Updates(map[string]any{
		"status": model.QualityIssueResolved, "resolved_at": passedAt,
		"updated_at": time.Now().UTC(), "revision": gorm.Expr("revision + 1"),
	}).Error
}

type QualityIssueFilter struct {
	Source, Status, Severity, ProjectID, Code string
}

func (r *Repository) qualityIssues(filter QualityIssueFilter) *gorm.DB {
	return r.db.Model(&model.QualityIssue{}).Where(&model.QualityIssue{
		Source: filter.Source, Status: filter.Status, Severity: filter.Severity, ProjectID: filter.ProjectID, Code: filter.Code,
	})
}

func (r *Repository) AdminQualityIssues(filter QualityIssueFilter, offset, limit int) ([]model.QualityIssue, int64, error) {
	query := r.qualityIssues(filter)
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var issues []model.QualityIssue
	err := query.Order("last_seen_at DESC, id DESC").Offset(offset).Limit(limit).Find(&issues).Error
	return issues, total, err
}

func (r *Repository) QualityIssueCounts(filter QualityIssueFilter) (map[string]int64, error) {
	var rows []struct {
		Status string
		Count  int64
	}
	err := r.qualityIssues(filter).Select("status, COUNT(*) AS count").Group("status").Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	counts := make(map[string]int64, len(rows))
	for _, row := range rows {
		counts[row.Status] = row.Count
	}
	return counts, nil
}
