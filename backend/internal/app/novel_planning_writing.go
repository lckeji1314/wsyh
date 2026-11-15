package app

import (
	"slices"
	"yingce/backend/internal/model"
)

// A linked chapter plan always participates; extra references are explicitly selected.
// The resulting prompt is frozen in the task, never rebuilt by the worker.
func (s *Service) novelWritingPlanningContext(projectID, chapterID string, operation *model.NovelWritingOperation) (string, []NovelWritingReference, error) {
	nodes, err := s.repo.ListNovelPlanNodes(projectID)
	if err != nil {
		return "", nil, err
	}
	ids := []string{}
	var permissions []model.NovelPlanDraftRef
	if operation != nil {
		ids = append(ids, operation.Context.PlanNodeIDs...)
		permissions = operation.Context.UseDraftRefs
	}
	if len(ids) > 100 || len(permissions) > 100 {
		return "", nil, BadAuthRequest("本次引用的规划过多")
	}
	seen := map[string]bool{}
	for _, id := range ids {
		if id == "" || seen[id] {
			return "", nil, BadAuthRequest("规划引用无效或重复")
		}
		seen[id] = true
	}
	for _, node := range nodes {
		if node.Kind == "chapter" && (node.Draft.ChapterID == chapterID || node.Confirmed != nil && node.Confirmed.ChapterID == chapterID) && !slices.Contains(ids, node.ID) {
			ids = append(ids, node.ID)
		}
	}
	refs, prompt, err := resolveNovelPlanReferences(ids, novelPlanMap(nodes), permissions)
	if err != nil {
		return "", nil, err
	}
	result := []NovelWritingReference{}
	for _, ref := range refs {
		result = append(result, NovelWritingReference{Kind: "planning", ID: ref.NodeID, Title: ref.Title, Revision: ref.Revision, Characters: ref.Characters})
	}
	return prompt, result, nil
}
