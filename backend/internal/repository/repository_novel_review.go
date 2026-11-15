package repository

import "yingce/backend/internal/model"

// NovelReviewSnapshot contains existing records only. Loading it must never
// reconcile a task, change a project timestamp, or create an analysis.
type NovelReviewSnapshot struct {
	Chapters       []model.NovelChapter
	Plans          []model.NovelPlanNode
	Candidates     []model.NovelChapterCandidate
	PlanCandidates []model.NovelPlanCandidate
	Stories        []model.NovelStoryAnalysis
	Audits         []model.NovelAuditReport
	Tasks          []model.Task
}

func (r *Repository) NovelReviewSnapshot(userID, projectID string) (*NovelReviewSnapshot, error) {
	result := &NovelReviewSnapshot{}
	queries := []struct {
		columns string
		rows    any
	}{
		{"id, project_id, number, title, content, revision, updated_at", &result.Chapters},
		{"*", &result.Plans},
		{"id, project_id, chapter_id, task_id, base_revision, revision, content, adopted_revision, status, model_label, created_at, updated_at", &result.Candidates},
		{"id, project_id, node_id, task_id, base_revision, revision, status, title, upstream_refs, created_at, updated_at", &result.PlanCandidates},
		{"id, project_id, chapter_id, task_id, source_revision, source_content_hash, revision, reviewed_revision, status, items, created_at, updated_at", &result.Stories},
		{"id, project_id, chapter_id, task_id, source_revision, source_candidate_id, source_candidate_revision, source_content_hash, source_chapter_number, revision, status, checks, plan_node_ids, plan_sources, story_sources, issues, created_at, updated_at", &result.Audits},
	}
	for _, query := range queries {
		if err := r.db.Select(query.columns).Where("project_id = ?", projectID).Order("created_at DESC, id ASC").Find(query.rows).Error; err != nil {
			return nil, err
		}
	}
	// Task payloads can contain model configuration. Only lifecycle fields are
	// needed here, and ownership remains part of the query even after project auth.
	if err := r.db.Select("id, user_id, project_id, status, provider_cancel_status, updated_at").Where("user_id = ? AND project_id = ?", userID, projectID).Find(&result.Tasks).Error; err != nil {
		return nil, err
	}
	return result, nil
}
