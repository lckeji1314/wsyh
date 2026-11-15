package repository

import (
	"time"
	"yingce/backend/internal/model"
)

func (r *Repository) ListNovelStoryAnalyses(projectID, chapterID string) ([]model.NovelStoryAnalysis, error) {
	items := []model.NovelStoryAnalysis{}
	query := r.db.Where("project_id = ?", projectID)
	if chapterID != "" {
		query = query.Where("chapter_id = ?", chapterID)
	}
	err := query.Order("created_at DESC, id ASC").Find(&items).Error
	return items, err
}

func (r *Repository) NovelStoryAnalysis(projectID, id string) (*model.NovelStoryAnalysis, error) {
	var item model.NovelStoryAnalysis
	err := r.db.Where("project_id = ? AND id = ?", projectID, id).First(&item).Error
	return &item, err
}

func (r *Repository) NovelStoryAnalysisByTask(taskID string) (*model.NovelStoryAnalysis, error) {
	var item model.NovelStoryAnalysis
	err := r.db.Where("task_id = ?", taskID).First(&item).Error
	return &item, err
}

func (r *Repository) NovelStoryAnalysisByRequest(projectID, requestID string) (*model.NovelStoryAnalysis, error) {
	var item model.NovelStoryAnalysis
	err := r.db.Where("project_id = ? AND request_id = ?", projectID, requestID).First(&item).Error
	return &item, err
}

func (r *Repository) CreateNovelStoryAnalysis(item *model.NovelStoryAnalysis) error {
	return r.db.Create(item).Error
}

func (r *Repository) SaveNovelStoryAnalysis(item *model.NovelStoryAnalysis, revision int64, status string, version *model.NovelStoryAnalysisVersion) error {
	item.Revision, item.UpdatedAt = revision+1, time.Now()
	result := r.db.Model(&model.NovelStoryAnalysis{}).Where("id = ? AND project_id = ? AND revision = ? AND status = ?", item.ID, item.ProjectID, revision, status).
		Select("items", "revision", "reviewed_revision", "status", "error", "updated_at").Updates(item)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	if version != nil {
		return r.db.Create(version).Error
	}
	return nil
}

func (r *Repository) ReviewNovelStoryAnalysis(item *model.NovelStoryAnalysis, revision int64) error {
	item.ReviewedRevision, item.UpdatedAt = revision, time.Now()
	result := r.db.Model(&model.NovelStoryAnalysis{}).Where("id = ? AND project_id = ? AND revision = ? AND status = ?", item.ID, item.ProjectID, revision, "ready").
		Select("reviewed_revision", "updated_at").Updates(item)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	return nil
}

func (r *Repository) ListNovelStoryAnalysisVersions(projectID, analysisID string) ([]model.NovelStoryAnalysisVersion, error) {
	items := []model.NovelStoryAnalysisVersion{}
	err := r.db.Where("project_id = ? AND analysis_id = ?", projectID, analysisID).Order("revision DESC").Find(&items).Error
	return items, err
}

func (r *Repository) NovelChapterVersionByRevision(projectID, chapterID string, revision int64) (*model.NovelChapterVersion, error) {
	var item model.NovelChapterVersion
	err := r.db.Where("project_id = ? AND chapter_id = ? AND revision = ?", projectID, chapterID, revision).First(&item).Error
	return &item, err
}
