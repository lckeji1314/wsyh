package repository

import (
	"time"
	"yingce/backend/internal/model"
)

func (r *Repository) ListNovelReferenceBooks(projectID string) ([]model.NovelReferenceBook, error) {
	items := []model.NovelReferenceBook{}
	err := r.db.Where("project_id = ?", projectID).Order("created_at DESC").Find(&items).Error
	return items, err
}
func (r *Repository) NovelReferenceBook(projectID, id string) (*model.NovelReferenceBook, error) {
	var item model.NovelReferenceBook
	err := r.db.Where("project_id = ? AND id = ?", projectID, id).First(&item).Error
	return &item, err
}
func (r *Repository) NovelReferenceBookByRequest(projectID, requestID string) (*model.NovelReferenceBook, error) {
	var item model.NovelReferenceBook
	err := r.db.Where("project_id = ? AND request_id = ?", projectID, requestID).First(&item).Error
	return &item, err
}
func (r *Repository) CreateNovelReferenceBook(book *model.NovelReferenceBook, chapters []model.NovelReferenceChapter) error {
	if err := r.db.Create(book).Error; err != nil {
		return err
	}
	return r.db.CreateInBatches(chapters, 50).Error
}
func (r *Repository) ListNovelReferenceChapters(projectID, bookID string, content bool) ([]model.NovelReferenceChapter, error) {
	items := []model.NovelReferenceChapter{}
	query := r.db.Where("project_id = ? AND book_id = ?", projectID, bookID).Order("number ASC")
	if !content {
		query = query.Omit("content")
	}
	err := query.Find(&items).Error
	return items, err
}
func (r *Repository) NovelReferenceChapter(projectID, bookID, id string) (*model.NovelReferenceChapter, error) {
	var item model.NovelReferenceChapter
	err := r.db.Where("project_id = ? AND book_id = ? AND id = ?", projectID, bookID, id).First(&item).Error
	return &item, err
}
func (r *Repository) ListNovelReferenceRuns(projectID, bookID string) ([]model.NovelReferenceRun, error) {
	items := []model.NovelReferenceRun{}
	err := r.db.Where("project_id = ? AND book_id = ?", projectID, bookID).Order("created_at DESC").Find(&items).Error
	return items, err
}
func (r *Repository) NovelReferenceRun(projectID, id string) (*model.NovelReferenceRun, error) {
	var item model.NovelReferenceRun
	err := r.db.Where("project_id = ? AND id = ?", projectID, id).First(&item).Error
	return &item, err
}
func (r *Repository) NovelReferenceRunByRequest(projectID, requestID string) (*model.NovelReferenceRun, error) {
	var item model.NovelReferenceRun
	err := r.db.Where("project_id = ? AND request_id = ?", projectID, requestID).First(&item).Error
	return &item, err
}
func (r *Repository) CreateNovelReferenceRun(run *model.NovelReferenceRun, entries []model.NovelReferenceEntry) error {
	if err := r.db.Create(run).Error; err != nil {
		return err
	}
	return r.db.CreateInBatches(entries, 50).Error
}
func (r *Repository) ListNovelReferenceEntries(projectID, bookID string) ([]model.NovelReferenceEntry, error) {
	items := []model.NovelReferenceEntry{}
	query := r.db.Where("project_id = ?", projectID)
	if bookID != "" {
		query = query.Where("book_id = ?", bookID)
	}
	err := query.Order("created_at DESC, id ASC").Find(&items).Error
	return items, err
}
func (r *Repository) NovelReferenceEntriesByTask(taskID string) ([]model.NovelReferenceEntry, error) {
	items := []model.NovelReferenceEntry{}
	err := r.db.Where("task_id = ?", taskID).Order("kind ASC").Find(&items).Error
	return items, err
}
func (r *Repository) NovelReferenceEntry(projectID, id string) (*model.NovelReferenceEntry, error) {
	var item model.NovelReferenceEntry
	err := r.db.Where("project_id = ? AND id = ?", projectID, id).First(&item).Error
	return &item, err
}
func (r *Repository) SaveNovelReferenceEntry(entry *model.NovelReferenceEntry, revision int64, status string, version *model.NovelReferenceEntryVersion) error {
	entry.Revision, entry.UpdatedAt = revision+1, time.Now()
	result := r.db.Model(&model.NovelReferenceEntry{}).Where("id = ? AND revision = ? AND status = ?", entry.ID, revision, status).Select("title", "fields", "evidence", "revision", "reviewed_revision", "status", "error", "updated_at").Updates(entry)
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
func (r *Repository) ReviewNovelReferenceEntry(entry *model.NovelReferenceEntry, revision int64) error {
	entry.ReviewedRevision, entry.UpdatedAt = revision, time.Now()
	result := r.db.Model(&model.NovelReferenceEntry{}).Where("id = ? AND revision = ? AND status = ?", entry.ID, revision, "ready").Updates(map[string]any{"reviewed_revision": revision, "updated_at": entry.UpdatedAt})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	return nil
}
func (r *Repository) ListNovelReferenceEntryVersions(projectID, entryID string) ([]model.NovelReferenceEntryVersion, error) {
	items := []model.NovelReferenceEntryVersion{}
	err := r.db.Where("project_id = ? AND entry_id = ?", projectID, entryID).Order("revision DESC").Find(&items).Error
	return items, err
}
