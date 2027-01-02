package repository

import (
	"encoding/json"
	"errors"
	"slices"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/assets"
	"yingce/backend/internal/model"
)

var ErrEcommerceProjectInBatch = errors.New("商品仍在生产批次中")

// A batch owns a reference from the quote until completion or cancellation.
// Expired quotes are rechecked and reacquire resource locks on repricing.
func (r *Repository) protectEcommerceBatchResources(row *model.EcommerceBatch) error {
	type link struct{ project, resource string }
	projects := make(map[string]struct{})
	ids := make(map[string]struct{})
	links := make(map[link]struct{})
	for _, item := range row.Items {
		projects[item.ProjectID] = struct{}{}
		var req struct {
			References []struct {
				ResourceID string `json:"resourceId"`
			} `json:"references"`
		}
		if err := json.Unmarshal([]byte(item.RequestJSON), &req); err != nil {
			return err
		}
		for _, ref := range req.References {
			if ref.ResourceID == "" {
				return ErrEcommerceBatchConflict
			}
			ids[ref.ResourceID] = struct{}{}
			links[link{item.ProjectID, ref.ResourceID}] = struct{}{}
		}
	}
	if len(projects) == 0 {
		return ErrEcommerceBatchConflict
	}
	for projectIDs := range slices.Chunk(assets.SortedIDs(projects), 400) {
		var found []string
		if err := r.db.Model(&model.EcommerceProject{}).Clauses(clause.Locking{Strength: "SHARE"}).
			Where("user_id = ? AND id IN ?", row.UserID, projectIDs).Order("id").Pluck("id", &found).Error; err != nil {
			return err
		}
		if len(found) != len(projectIDs) {
			return ErrEcommerceBatchConflict
		}
	}
	if len(ids) == 0 {
		return nil
	}
	ready, err := r.CreativeResourcesReady(row.UserID, assets.SortedIDs(ids))
	if err != nil {
		return err
	}
	if !ready {
		return ErrEcommerceBatchConflict
	}
	refs := make([]model.EcommerceBatchResource, 0, len(links))
	for key := range links {
		refs = append(refs, model.EcommerceBatchResource{
			BatchID: row.ID, UserID: row.UserID, ResourceID: key.resource, ProjectID: key.project,
		})
	}
	return r.db.Clauses(clause.OnConflict{DoNothing: true}).CreateInBatches(&refs, 200).Error
}

func activeEcommerceBatch(db *gorm.DB) *gorm.DB {
	return db.Where("batch.status NOT IN ? AND (batch.status <> ? OR batch.updated_at >= ?)",
		[]string{"completed", "cancelled"}, "quoted", time.Now().UTC().Add(-model.EcommerceBatchQuoteTTL))
}

// Called by both the deletion preview and its transactional recheck. Use indexed
// IDs, not a scan of all historical layout snapshots or batch input JSON.
func (r *Repository) ecommerceDeliveryReferences(userID string, ids []string) ([]ResourceDirectReference, error) {
	var result []ResourceDirectReference
	for page := range slices.Chunk(ids, 400) {
		for _, column := range []string{"resource_id", "source_resource_id"} {
			var refs []ResourceDirectReference
			err := r.db.Table("ecommerce_deliverables AS d").
				Select("DISTINCT p.id, p.name AS title, d."+column+" AS resource_id").
				Joins("JOIN ecommerce_projects AS p ON p.user_id = d.user_id AND p.id = d.project_id").
				Where("d.user_id = ? AND d."+column+" IN ?", userID, page).Scan(&refs).Error
			if err != nil {
				return nil, err
			}
			for i := range refs {
				refs[i].Kind = "电商排版成品"
			}
			result = append(result, refs...)
		}
		var inputs, outputs []ResourceDirectReference
		query := r.db.Table("ecommerce_batch_resources AS ref").
			Select("DISTINCT batch.id, batch.name AS title, ref.resource_id").
			Joins("JOIN ecommerce_batches AS batch ON batch.id = ref.batch_id AND batch.user_id = ref.user_id").
			Where("ref.user_id = ? AND ref.resource_id IN ?", userID, page)
		if err := activeEcommerceBatch(query).Scan(&inputs).Error; err != nil {
			return nil, err
		}
		// Keep successful output links while their product exists, even after
		// the rest of the batch has completed or has been cancelled.
		err := r.db.Table("ecommerce_batch_items AS item").
			Select("DISTINCT batch.id, batch.name AS title, item.resource_id").
			Joins("JOIN ecommerce_batches AS batch ON batch.id = item.batch_id AND batch.user_id = item.user_id").
			Joins("JOIN ecommerce_projects AS p ON p.id = item.project_id AND p.user_id = item.user_id").
			Where("item.user_id = ? AND item.resource_id IN ?", userID, page).Scan(&outputs).Error
		if err != nil {
			return nil, err
		}
		for _, ref := range append(inputs, outputs...) {
			ref.Kind = "电商生产批次"
			result = append(result, ref)
		}
		var translations []ResourceDirectReference
		if err := r.db.Table("ecommerce_translation_resources AS ref").
			Select("t.id, t.name AS title, ref.resource_id").
			Joins("JOIN ecommerce_translations AS t ON t.id = ref.batch_id AND t.user_id = ref.user_id").
			Where("ref.user_id = ? AND ref.resource_id IN ?", userID, page).Scan(&translations).Error; err != nil {
			return nil, err
		}
		for _, ref := range translations {
			ref.Kind = "电商图片翻译"
			result = append(result, ref)
		}
	}
	return result, nil
}

// Project rows are locked by the caller. Preserve cross-project batch receipts,
// tasks, assets and stored files, releasing only this project's associations.
func (r *Repository) releaseEcommerceProjectLinks(userID string, projectIDs []string) error {
	for ids := range slices.Chunk(projectIDs, 400) {
		query := r.db.Table("ecommerce_batch_items AS item").
			Joins("JOIN ecommerce_batches AS batch ON batch.id = item.batch_id AND batch.user_id = item.user_id").
			Where("item.user_id = ? AND item.project_id IN ?", userID, ids)
		var active int64
		if err := activeEcommerceBatch(query).Count(&active).Error; err != nil {
			return err
		}
		if active > 0 {
			return ErrEcommerceProjectInBatch
		}
		for _, record := range []any{&model.EcommerceBatchResource{}, &model.EcommerceQualityReview{}, &model.EcommerceDeliverable{}, &model.EcommerceDeliverySelection{}} {
			if err := r.db.Where("user_id = ? AND project_id IN ?", userID, ids).Delete(record).Error; err != nil {
				return err
			}
		}
	}
	return nil
}
