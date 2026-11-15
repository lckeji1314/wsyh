package repository

import (
	"database/sql"
	"errors"
	"strings"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

var ErrNovelExportTooLarge = errors.New("novel export exceeds the configured limits")

type NovelExportLimits struct {
	PerCollection int64
	TotalRecords  int64
	Bytes         int64
}

type NovelExportSnapshot struct {
	CapturedAt        time.Time
	Project           model.NovelProject
	Chapters          []model.NovelChapter
	ChapterCandidates []model.NovelChapterCandidate
	ChapterVersions   []model.NovelChapterVersion
	PlanNodes         []model.NovelPlanNode
	PlanCandidates    []model.NovelPlanCandidate
	PlanVersions      []model.NovelPlanVersion
	ReferenceBooks    []model.NovelReferenceBook
	ReferenceChapters []model.NovelReferenceChapter
	ReferenceEntries  []model.NovelReferenceEntry
	ReferenceVersions []model.NovelReferenceEntryVersion
	StoryAnalyses     []model.NovelStoryAnalysis
	StoryVersions     []model.NovelStoryAnalysisVersion
	Audits            []model.NovelAuditReport
}

// Export only reads persisted manuscript data. Calling workspace services here
// would reconcile task results and change the data being exported.
func (r *Repository) NovelProjectExportSnapshot(userID, projectID string, limits NovelExportLimits) (*NovelExportSnapshot, error) {
	result := &NovelExportSnapshot{}
	err := r.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Select("id, name, genre, synopsis, status, settings_json, created_at, updated_at").
			Where("id = ? AND user_id = ?", projectID, userID).First(&result.Project).Error; err != nil {
			return err
		}
		result.CapturedAt = time.Now().UTC()
		bytes := int64(len(result.Project.ID) + len(result.Project.Name) + len(result.Project.Genre) + len(result.Project.Synopsis) + len(result.Project.SettingsJSON))
		if bytes > limits.Bytes {
			return ErrNovelExportTooLarge
		}
		collections := []struct {
			model   any
			rows    any
			columns string
			order   string
		}{
			{&model.NovelChapter{}, &result.Chapters, "id, number, title, content, outline, summary, summary_revision, revision, word_count, status, created_at, updated_at", "number ASC, id ASC"},
			{&model.NovelChapterCandidate{}, &result.ChapterCandidates, "id, chapter_id, base_revision, revision, content, word_count, status, model_label, operation, reference_sources, story_sources, refinement, adopted_revision, created_at, updated_at", "created_at ASC, id ASC"},
			{&model.NovelChapterVersion{}, &result.ChapterVersions, "id, chapter_id, revision, number, title, outline, summary, summary_revision, content, word_count, reason, created_at", "chapter_id ASC, revision ASC, id ASC"},
			{&model.NovelPlanNode{}, &result.PlanNodes, "id, kind, revision, confirmed_revision, draft, confirmed, upstream_refs, confirmed_upstream_refs, created_at, updated_at", "created_at ASC, id ASC"},
			{&model.NovelPlanCandidate{}, &result.PlanCandidates, "id, node_id, base_revision, revision, title, fields, scope, upstream_refs, status, model_label, reference_sources, refinement, created_at, updated_at", "created_at ASC, id ASC"},
			{&model.NovelPlanVersion{}, &result.PlanVersions, "id, node_id, revision, draft, upstream_refs, reason, created_at", "node_id ASC, revision ASC, id ASC"},
			{&model.NovelReferenceBook{}, &result.ReferenceBooks, "id, title, file_name, revision, chapter_count, created_at, updated_at", "created_at ASC, id ASC"},
			{&model.NovelReferenceChapter{}, &result.ReferenceChapters, "id, book_id, number, title, content, content_hash, revision, word_count", "book_id ASC, number ASC, id ASC"},
			{&model.NovelReferenceEntry{}, &result.ReferenceEntries, "id, book_id, chapter_id, chapter_number, chapter_ids, input_refs, kind, title, fields, evidence, revision, reviewed_revision, source_revision, source_hash, coverage, status, model_label, created_at, updated_at", "created_at ASC, id ASC"},
			{&model.NovelReferenceEntryVersion{}, &result.ReferenceVersions, "id, entry_id, revision, title, fields, evidence, reviewed_revision, chapter_ids, input_refs, created_at", "entry_id ASC, revision ASC, id ASC"},
			{&model.NovelStoryAnalysis{}, &result.StoryAnalyses, "id, chapter_id, source_revision, source_content_hash, revision, reviewed_revision, status, model_label, items, created_at, updated_at", "created_at ASC, id ASC"},
			{&model.NovelStoryAnalysisVersion{}, &result.StoryVersions, "id, analysis_id, revision, reviewed_revision, items, created_at", "analysis_id ASC, revision ASC, id ASC"},
			{&model.NovelAuditReport{}, &result.Audits, "id, chapter_id, source_revision, source_candidate_id, source_candidate_revision, source_content, source_content_hash, source_chapter_number, revision, status, model_label, checks, plan_node_ids, plan_sources, story_sources, issues, coverage, created_at, updated_at", "created_at ASC, id ASC"},
		}
		var total int64
		for _, collection := range collections {
			// Check stored bytes before loading text/JSON. LENGTH on SQLite text
			// counts characters, so cast to BLOB to match PostgreSQL byte lengths.
			parts := []string{}
			for _, column := range strings.Split(collection.columns, ", ") {
				quoted := `"` + column + `"`
				part := "LENGTH(CAST(" + quoted + " AS BLOB))"
				if tx.Dialector.Name() == "postgres" {
					part = "OCTET_LENGTH(CAST(" + quoted + " AS TEXT))"
				}
				parts = append(parts, "COALESCE("+part+", 0)")
			}
			var size struct{ Count, Bytes int64 }
			if err := tx.Model(collection.model).Where("project_id = ?", projectID).
				Select("COUNT(*) AS count, COALESCE(SUM(" + strings.Join(parts, " + ") + "), 0) AS bytes").Scan(&size).Error; err != nil {
				return err
			}
			total += size.Count
			bytes += size.Bytes
			if size.Count > limits.PerCollection || total > limits.TotalRecords || bytes > limits.Bytes {
				return ErrNovelExportTooLarge
			}
		}
		for _, collection := range collections {
			if err := tx.Model(collection.model).Where("project_id = ?", projectID).Select(collection.columns).Order(collection.order).Find(collection.rows).Error; err != nil {
				return err
			}
		}
		return nil
	}, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return nil, err
	}
	return result, nil
}
