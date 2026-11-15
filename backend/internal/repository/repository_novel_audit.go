package repository

import (
	"time"

	"yingce/backend/internal/model"
)

func (r *Repository) ListNovelAuditReports(projectID, chapterID string) ([]model.NovelAuditReport, error) {
	items := []model.NovelAuditReport{}
	query := r.db.Where("project_id = ?", projectID)
	if chapterID != "" {
		query = query.Where("chapter_id = ?", chapterID)
	}
	err := query.Order("created_at DESC, id ASC").Find(&items).Error
	return items, err
}

func (r *Repository) NovelAuditReport(projectID, id string) (*model.NovelAuditReport, error) {
	var item model.NovelAuditReport
	err := r.db.Where("project_id = ? AND id = ?", projectID, id).First(&item).Error
	return &item, err
}

func (r *Repository) NovelAuditReportByTask(taskID string) (*model.NovelAuditReport, error) {
	var item model.NovelAuditReport
	err := r.db.Where("task_id = ?", taskID).First(&item).Error
	return &item, err
}

func (r *Repository) NovelAuditReportByRequest(projectID, requestID string) (*model.NovelAuditReport, error) {
	var item model.NovelAuditReport
	err := r.db.Where("project_id = ? AND request_id = ?", projectID, requestID).First(&item).Error
	return &item, err
}

func (r *Repository) CreateNovelAuditReport(item *model.NovelAuditReport) error {
	return r.db.Create(item).Error
}

func (r *Repository) SaveNovelAuditReport(item *model.NovelAuditReport, revision int64, status string) error {
	item.Revision, item.UpdatedAt = revision+1, time.Now()
	result := r.db.Model(&model.NovelAuditReport{}).Where("id = ? AND project_id = ? AND revision = ? AND status = ?", item.ID, item.ProjectID, revision, status).
		Select("issues", "revision", "status", "error", "updated_at").Updates(item)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	return nil
}
