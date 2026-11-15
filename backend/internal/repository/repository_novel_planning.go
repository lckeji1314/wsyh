package repository

import (
	"time"
	"yingce/backend/internal/model"
)

func (r *Repository) ListNovelPlanNodes(projectID string) ([]model.NovelPlanNode, error) {
	items := []model.NovelPlanNode{}
	err := r.db.Where("project_id = ?", projectID).Order("created_at ASC, id ASC").Find(&items).Error
	return items, err
}

func (r *Repository) NovelPlanNode(projectID, id string) (*model.NovelPlanNode, error) {
	var item model.NovelPlanNode
	err := r.db.Where("project_id = ? AND id = ?", projectID, id).First(&item).Error
	return &item, err
}

func (r *Repository) CreateNovelPlanNode(node *model.NovelPlanNode) error {
	return r.db.Create(node).Error
}

func (r *Repository) SaveNovelPlanNode(node *model.NovelPlanNode, expected int64, version *model.NovelPlanVersion) error {
	node.Revision, node.UpdatedAt = expected+1, time.Now()
	result := r.db.Model(&model.NovelPlanNode{}).Where("id = ? AND project_id = ? AND revision = ?", node.ID, node.ProjectID, expected).
		Select("draft", "upstream_refs", "revision", "updated_at").Updates(node)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	return r.db.Create(version).Error
}

func (r *Repository) ConfirmNovelPlanNode(node *model.NovelPlanNode, expected int64) error {
	node.UpdatedAt = time.Now()
	result := r.db.Model(&model.NovelPlanNode{}).Where("id = ? AND project_id = ? AND revision = ?", node.ID, node.ProjectID, expected).
		Select("confirmed", "confirmed_revision", "confirmed_upstream_refs", "upstream_refs", "updated_at").Updates(node)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	return nil
}

func (r *Repository) ListNovelPlanVersions(projectID, nodeID string) ([]model.NovelPlanVersion, error) {
	items := []model.NovelPlanVersion{}
	err := r.db.Where("project_id = ? AND node_id = ?", projectID, nodeID).Order("revision DESC").Find(&items).Error
	return items, err
}

func (r *Repository) NovelPlanVersion(projectID, nodeID, id string) (*model.NovelPlanVersion, error) {
	var item model.NovelPlanVersion
	err := r.db.Where("project_id = ? AND node_id = ? AND id = ?", projectID, nodeID, id).First(&item).Error
	return &item, err
}

func (r *Repository) CreateNovelPlanCandidate(item *model.NovelPlanCandidate) error {
	return r.db.Create(item).Error
}

func (r *Repository) CreateNovelPlanBatch(item *model.NovelPlanBatch) error {
	return r.db.Create(item).Error
}

func (r *Repository) NovelPlanBatchByRequest(projectID, requestID string) (*model.NovelPlanBatch, error) {
	var item model.NovelPlanBatch
	err := r.db.Where("project_id = ? AND request_id = ?", projectID, requestID).First(&item).Error
	return &item, err
}

func (r *Repository) ListNovelPlanBatches(projectID, nodeID string) ([]model.NovelPlanBatch, error) {
	items := []model.NovelPlanBatch{}
	err := r.db.Where("project_id = ? AND node_id = ?", projectID, nodeID).Order("created_at DESC, id ASC").Find(&items).Error
	return items, err
}

func (r *Repository) NovelPlanBatchCandidates(projectID, nodeID, batchID string) ([]model.NovelPlanCandidate, error) {
	items := []model.NovelPlanCandidate{}
	err := r.db.Where("project_id = ? AND node_id = ? AND batch_id = ?", projectID, nodeID, batchID).Order("batch_index ASC").Find(&items).Error
	return items, err
}

func (r *Repository) NovelPlanCandidate(projectID, nodeID, id string) (*model.NovelPlanCandidate, error) {
	var item model.NovelPlanCandidate
	err := r.db.Where("project_id = ? AND node_id = ? AND id = ?", projectID, nodeID, id).First(&item).Error
	return &item, err
}

func (r *Repository) NovelPlanCandidateByTask(taskID string) (*model.NovelPlanCandidate, error) {
	var item model.NovelPlanCandidate
	err := r.db.Where("task_id = ?", taskID).First(&item).Error
	return &item, err
}

func (r *Repository) NovelPlanCandidateByRequest(projectID, requestID string) (*model.NovelPlanCandidate, error) {
	var item model.NovelPlanCandidate
	err := r.db.Where("project_id = ? AND request_id = ?", projectID, requestID).First(&item).Error
	return &item, err
}

func (r *Repository) ListNovelPlanCandidates(projectID, nodeID string) ([]model.NovelPlanCandidate, error) {
	items := []model.NovelPlanCandidate{}
	query := r.db.Where("project_id = ?", projectID)
	if nodeID != "" {
		query = query.Where("node_id = ?", nodeID)
	}
	err := query.Order("created_at DESC").Find(&items).Error
	return items, err
}

func (r *Repository) UpdateNovelPlanCandidate(item *model.NovelPlanCandidate, revision int64, status string) error {
	item.Revision, item.UpdatedAt = revision+1, time.Now()
	result := r.db.Model(&model.NovelPlanCandidate{}).Where("id = ? AND revision = ? AND status = ?", item.ID, revision, status).
		Select("title", "fields", "status", "error", "revision", "updated_at").Updates(item)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrTaskStateConflict
	}
	return nil
}
