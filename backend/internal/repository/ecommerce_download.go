package repository

import (
	"context"
	"slices"

	"yingce/backend/internal/model"
)

// EcommerceArchiveInputs returns only task/asset bindings and candidate review modes.
// Large task inputs, base64 media and model responses stay out of a batch preview.
func (r *Repository) EcommerceArchiveInputs(ctx context.Context, userID, batchID string, taskIDs []string) (map[string]string, map[string][]model.EcommerceQualityReview, error) {
	resources := make(map[string]string, len(taskIDs))
	reviews := make(map[string][]model.EcommerceQualityReview)
	for ids := range slices.Chunk(taskIDs, 500) {
		var refs []model.TaskResourceReference
		err := r.db.WithContext(ctx).Table("task_resource_references AS ref").
			Select("ref.task_id, ref.resource_id").
			Joins("JOIN tasks t ON t.id=ref.task_id AND t.user_id=?", userID).
			Joins("JOIN ecommerce_projects p ON p.id=t.project_id AND p.user_id=t.user_id").
			Joins("JOIN ecommerce_batch_items i ON i.task_id=t.id AND i.project_id=p.id AND i.user_id=t.user_id AND i.resource_id=ref.resource_id AND i.batch_id=?", batchID).
			Where("ref.task_id IN ? AND ref.role=? AND t.status=? AND t.type=?", ids, model.TaskResourceResult, model.TaskStatusSucceeded, "canvas_image").
			Scan(&refs).Error
		if err != nil {
			return nil, nil, err
		}
		for _, ref := range refs {
			resources[ref.TaskID] = ref.ResourceID
		}
		var rows []model.EcommerceQualityReview
		err = r.db.WithContext(ctx).Select("id, source_task_id, project_id, image_id, mode, deliverable_id").
			Where("user_id = ? AND source_task_id IN ? AND output_index=0", userID, ids).
			Order("updated_at DESC, id DESC").Find(&rows).Error
		if err != nil {
			return nil, nil, err
		}
		for _, v := range rows {
			reviews[v.SourceTaskID] = append(reviews[v.SourceTaskID], v)
		}
	}
	return resources, reviews, nil
}
