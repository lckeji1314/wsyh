package repository

import (
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

// CreateNovelProject 创建小说项目
func (r *Repository) CreateNovelProject(project *model.NovelProject) error {
	return r.db.Create(project).Error
}

// UpdateNovelProject 更新小说项目
func (r *Repository) UpdateNovelProject(project *model.NovelProject) error {
	return r.db.Save(project).Error
}

func (r *Repository) UpdateNovelSettings(project *model.NovelProject, expected time.Time) (bool, error) {
	version := r.db.NowFunc().UTC().Truncate(time.Microsecond)
	if !version.After(expected) {
		version = expected.UTC().Truncate(time.Microsecond).Add(time.Microsecond)
	}
	project.UpdatedAt = version
	result := r.db.Model(&model.NovelProject{}).
		Where("id = ? AND user_id = ? AND updated_at = ?", project.ID, project.UserID, expected).
		Updates(map[string]any{"name": project.Name, "genre": project.Genre, "synopsis": project.Synopsis, "settings_json": project.SettingsJSON, "updated_at": version})
	return result.RowsAffected == 1, result.Error
}

// UpdateNovelDraft 的条件写锁定原草稿；调用方在同一事务内插入章节和任务。
func (r *Repository) UpdateNovelDraft(project *model.NovelProject) (bool, error) {
	chapters := r.db.Model(&model.NovelChapter{}).Select("1").Where("project_id = ?", project.ID)
	tasks := r.db.Model(&model.Task{}).Select("1").Where("project_id = ?", project.ID)
	project.UpdatedAt = time.Now()
	result := r.db.Model(&model.NovelProject{}).
		Where("id = ? AND user_id = ? AND status = ?", project.ID, project.UserID, "draft").
		Where("NOT EXISTS (?) AND NOT EXISTS (?)", chapters, tasks).
		Updates(map[string]any{
			"name": project.Name, "genre": project.Genre, "synopsis": project.Synopsis,
			"settings_json": project.SettingsJSON, "status": project.Status, "updated_at": project.UpdatedAt,
		})
	return result.RowsAffected == 1, result.Error
}

// GetNovelProject 获取小说项目详情
func (r *Repository) GetNovelProject(userID, projectID string) (*model.NovelProject, error) {
	var project model.NovelProject
	err := r.db.Where("id = ? AND user_id = ?", projectID, userID).First(&project).Error
	if err != nil {
		return nil, err
	}
	return &project, nil
}

// GetNovelProjectByID 根据项目 ID 获取小说项目（不验证用户归属）
func (r *Repository) GetNovelProjectByID(projectID string) (*model.NovelProject, error) {
	var project model.NovelProject
	err := r.db.Where("id = ?", projectID).First(&project).Error
	if err != nil {
		return nil, err
	}
	return &project, nil
}

// ListNovelProjects 列出用户的小说项目
func (r *Repository) ListNovelProjects(userID string, status string, offset, limit int) ([]model.NovelProject, int64, error) {
	var projects []model.NovelProject
	var total int64

	query := r.db.Model(&model.NovelProject{}).Where("user_id = ?", userID)
	if status != "" {
		query = query.Where("status = ?", status)
	}

	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}

	err := query.Order("updated_at DESC").Offset(offset).Limit(limit).Find(&projects).Error
	return projects, total, err
}

// DeleteNovelProject 删除小说项目
func (r *Repository) DeleteNovelProject(userID, projectID string) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		owned := tx.Model(&model.NovelProject{}).Where("id = ? AND user_id = ?", projectID, userID).Update("updated_at", time.Now())
		if owned.Error != nil {
			return owned.Error
		}
		if owned.RowsAffected != 1 {
			return gorm.ErrRecordNotFound
		}
		open, err := New(tx).HasOpenNovelWorkflow(projectID)
		if err != nil {
			return err
		}
		if open {
			return ErrCreationConflict
		}
		for _, item := range []any{&model.NovelWorkflowStep{}, &model.NovelWorkflow{}} {
			if err := tx.Where("project_id = ?", projectID).Delete(item).Error; err != nil {
				return err
			}
		}
		for _, item := range []any{&model.NovelAuditReport{}, &model.NovelStoryAnalysisVersion{}, &model.NovelStoryAnalysis{}, &model.NovelReferenceEntryVersion{}, &model.NovelReferenceEntry{}, &model.NovelReferenceRun{}, &model.NovelReferenceChapter{}, &model.NovelReferenceBook{}, &model.NovelPlanCandidate{}, &model.NovelPlanBatch{}, &model.NovelPlanVersion{}, &model.NovelPlanNode{}} {
			if err := tx.Where("project_id = ?", projectID).Delete(item).Error; err != nil {
				return err
			}
		}
		if err := tx.Where("project_id = ?", projectID).Delete(&model.NovelChapterCandidate{}).Error; err != nil {
			return err
		}
		if err := tx.Where("project_id = ?", projectID).Delete(&model.NovelChapterBatch{}).Error; err != nil {
			return err
		}
		if err := tx.Where("project_id = ?", projectID).Delete(&model.NovelChapterVersion{}).Error; err != nil {
			return err
		}
		// 删除所有章节
		if err := tx.Where("project_id = ?", projectID).Delete(&model.NovelChapter{}).Error; err != nil {
			return err
		}
		// 删除项目
		return tx.Where("id = ? AND user_id = ?", projectID, userID).Delete(&model.NovelProject{}).Error
	})
}

// LockNovelProject is the first statement in workspace write transactions. It
// serializes numbering, generation admission and deletion across server processes.
func (r *Repository) LockNovelProject(userID, projectID string) error {
	result := r.db.Model(&model.NovelProject{}).Where("id = ? AND user_id = ?", projectID, userID).Update("updated_at", time.Now())
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

func (r *Repository) SetNovelProjectWriting(projectID string) error {
	return r.db.Model(&model.NovelProject{}).Where("id = ?", projectID).Updates(map[string]any{"status": "writing", "updated_at": time.Now()}).Error
}

func (r *Repository) GetNovelChapterByID(projectID, chapterID string) (*model.NovelChapter, error) {
	var chapter model.NovelChapter
	err := r.db.Where("id = ? AND project_id = ?", chapterID, projectID).First(&chapter).Error
	return &chapter, err
}

// SaveNovelChapterRevision changes only manuscript fields; task completion can
// never restore a stale copy of the author’s content through a full-row Save.
func (r *Repository) SaveNovelChapterRevision(chapter *model.NovelChapter, expected int64, version *model.NovelChapterVersion) error {
	if chapter.SummaryRevision == expected && chapter.Content == version.Content {
		chapter.SummaryRevision = expected + 1
	}
	result := r.db.Model(&model.NovelChapter{}).Where("id = ? AND project_id = ? AND revision = ?", chapter.ID, chapter.ProjectID, expected).
		Updates(map[string]any{"number": chapter.Number, "title": chapter.Title, "outline": chapter.Outline, "content": chapter.Content, "summary": chapter.Summary, "summary_revision": chapter.SummaryRevision, "word_count": chapter.WordCount, "revision": expected + 1, "status": chapter.Status, "updated_at": time.Now()})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	if err := r.db.Create(version).Error; err != nil {
		return err
	}
	chapter.Revision = expected + 1
	return r.db.Where("id = ?", chapter.ID).First(chapter).Error
}

func (r *Repository) BindNovelChapterTask(chapterID, taskID string, revision int64) error {
	result := r.db.Model(&model.NovelChapter{}).Where("id = ? AND revision = ?", chapterID, revision).
		Updates(map[string]any{"task_id": taskID, "updated_at": time.Now()})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	return nil
}

func (r *Repository) ClearNovelChapterGenerating(chapterID, taskID string) error {
	return r.db.Model(&model.NovelChapter{}).Where("id = ? AND task_id = ? AND status = ?", chapterID, taskID, "generating").
		Update("status", gorm.Expr("CASE WHEN content = '' THEN 'draft' ELSE 'completed' END")).Error
}

func (r *Repository) CreateNovelCandidate(candidate *model.NovelChapterCandidate) error {
	return r.db.Create(candidate).Error
}

func (r *Repository) CreateNovelChapterBatch(batch *model.NovelChapterBatch) error {
	return r.db.Create(batch).Error
}

func (r *Repository) NovelChapterBatchByRequest(projectID, requestID string) (*model.NovelChapterBatch, error) {
	var batch model.NovelChapterBatch
	err := r.db.Where("project_id = ? AND request_id = ?", projectID, requestID).First(&batch).Error
	return &batch, err
}

func (r *Repository) ListNovelChapterBatches(projectID, chapterID string) ([]model.NovelChapterBatch, error) {
	rows := []model.NovelChapterBatch{}
	err := r.db.Where("project_id = ? AND chapter_id = ?", projectID, chapterID).Order("created_at DESC, id ASC").Find(&rows).Error
	return rows, err
}

func (r *Repository) NovelChapterBatchCandidates(projectID, chapterID, batchID string) ([]model.NovelChapterCandidate, error) {
	rows := []model.NovelChapterCandidate{}
	err := r.db.Where("project_id = ? AND chapter_id = ? AND batch_id = ?", projectID, chapterID, batchID).Order("batch_index ASC").Find(&rows).Error
	return rows, err
}

func (r *Repository) NovelCandidate(projectID, chapterID, id string) (*model.NovelChapterCandidate, error) {
	var item model.NovelChapterCandidate
	err := r.db.Where("id = ? AND project_id = ? AND chapter_id = ?", id, projectID, chapterID).First(&item).Error
	return &item, err
}

func (r *Repository) NovelCandidateByTask(taskID string) (*model.NovelChapterCandidate, error) {
	var item model.NovelChapterCandidate
	err := r.db.Where("task_id = ?", taskID).First(&item).Error
	return &item, err
}

func (r *Repository) NovelCandidateByRequest(projectID, requestID string) (*model.NovelChapterCandidate, error) {
	var item model.NovelChapterCandidate
	err := r.db.Where("project_id = ? AND request_id = ?", projectID, requestID).First(&item).Error
	return &item, err
}

func (r *Repository) ListNovelCandidates(projectID, chapterID string) ([]model.NovelChapterCandidate, error) {
	items := []model.NovelChapterCandidate{}
	err := r.db.Where("project_id = ? AND chapter_id = ?", projectID, chapterID).Order("created_at DESC").Find(&items).Error
	return items, err
}

func (r *Repository) UpdateNovelCandidate(candidate *model.NovelChapterCandidate, revision int64, status string) error {
	result := r.db.Model(&model.NovelChapterCandidate{}).Where("id = ? AND revision = ? AND status = ?", candidate.ID, revision, status).
		Updates(map[string]any{"content": candidate.Content, "word_count": candidate.WordCount, "status": candidate.Status, "revision": revision + 1, "adopted_revision": candidate.AdoptedRevision, "updated_at": time.Now()})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	candidate.Revision = revision + 1
	return r.db.Where("id = ?", candidate.ID).First(candidate).Error
}

func (r *Repository) ListNovelVersions(projectID, chapterID string) ([]model.NovelChapterVersion, error) {
	items := []model.NovelChapterVersion{}
	err := r.db.Where("project_id = ? AND chapter_id = ?", projectID, chapterID).Order("revision DESC").Find(&items).Error
	return items, err
}

func (r *Repository) NovelVersion(projectID, chapterID, versionID string) (*model.NovelChapterVersion, error) {
	var item model.NovelChapterVersion
	err := r.db.Where("id = ? AND project_id = ? AND chapter_id = ?", versionID, projectID, chapterID).First(&item).Error
	return &item, err
}

// CreateNovelChapter 创建章节
func (r *Repository) CreateNovelChapter(chapter *model.NovelChapter) error {
	return r.db.Create(chapter).Error
}

// UpdateNovelChapter 更新章节
func (r *Repository) UpdateNovelChapter(chapter *model.NovelChapter) error {
	return r.db.Save(chapter).Error
}

// GetNovelChapter 获取章节
func (r *Repository) GetNovelChapter(projectID string, number int) (*model.NovelChapter, error) {
	var chapter model.NovelChapter
	err := r.db.Where("project_id = ? AND number = ?", projectID, number).First(&chapter).Error
	if err != nil {
		return nil, err
	}
	return &chapter, nil
}

// ListNovelChapters 列出小说的所有章节
func (r *Repository) ListNovelChapters(projectID string) ([]model.NovelChapter, error) {
	var chapters []model.NovelChapter
	err := r.db.Where("project_id = ?", projectID).Order("number ASC").Find(&chapters).Error
	return chapters, err
}

// GetNovelChapterByTaskID 根据任务 ID 获取章节
func (r *Repository) GetNovelChapterByTaskID(taskID string) (*model.NovelChapter, error) {
	var chapter model.NovelChapter
	err := r.db.Where("task_id = ?", taskID).First(&chapter).Error
	if err != nil {
		return nil, err
	}
	return &chapter, nil
}
