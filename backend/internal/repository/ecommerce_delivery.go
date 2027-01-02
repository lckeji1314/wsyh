package repository

import (
	"encoding/json"
	"errors"
	"slices"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

var ErrEcommerceDeliverableConflict = errors.New("成品版本或采用选择已发生变化")

func (r *Repository) EcommerceDeliverable(userID, projectID, id string) (*model.EcommerceDeliverable, error) {
	var item model.EcommerceDeliverable
	if err := r.db.Where("user_id = ? AND project_id = ? AND id = ?", userID, projectID, id).Take(&item).Error; err != nil {
		return nil, err
	}
	return &item, nil
}

func (r *Repository) EcommerceDeliverablePage(userID, projectID, before string) ([]model.EcommerceDeliverable, error) {
	query := r.db.Where("user_id = ? AND project_id = ?", userID, projectID)
	if before != "" {
		query = query.Where("id < ?", before)
	}
	var rows []model.EcommerceDeliverable
	err := query.Order("id DESC").Limit(100).Find(&rows).Error
	return rows, err
}

// EcommerceAdoptedDeliverables resolves a complete batch in bounded SQL queries.
// Use the project and source output from the original task to verify each match.
func (r *Repository) EcommerceAdoptedDeliverables(userID string, taskIDs []string) (map[string]model.EcommerceDeliverable, error) {
	found := make(map[string]model.EcommerceDeliverable)
	for ids := range slices.Chunk(taskIDs, 400) {
		var rows []model.EcommerceDeliverable
		err := r.db.Where("user_id = ? AND task_id IN ? AND adopted = ?", userID, ids, true).Find(&rows).Error
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			if previous, exists := found[row.TaskID]; exists && previous.ID != row.ID {
				return nil, ErrEcommerceDeliverableConflict
			}
			found[row.TaskID] = row
		}
	}
	return found, nil
}

// LockEcommerceDeliverySource is used only within the service write transaction.
// Project selection and deletion serialize on the same row.
func (r *Repository) LockEcommerceDeliverySource(userID, projectID, taskID string) (*model.Task, error) {
	if _, err := lockEcommerceProject(r.db, userID, projectID); err != nil {
		return nil, err
	}
	var task model.Task
	err := r.db.Clauses(clause.Locking{Strength: "SHARE"}).
		Where("user_id = ? AND project_id = ? AND id = ?", userID, projectID, taskID).Take(&task).Error
	return &task, err
}

// Asset deletion takes the asset lock before resource locks, in the same order.
func (r *Repository) LockEcommerceDeliveryAsset(item *model.EcommerceDeliverable) (*model.Asset, error) {
	var asset model.Asset
	err := r.db.Clauses(clause.Locking{Strength: "SHARE"}).
		Where("id = ? AND user_id = ?", item.AssetID, item.UserID).Take(&asset).Error
	if err != nil {
		return nil, err
	}
	ids := []string{item.SourceResourceID, item.ResourceID}
	slices.Sort(ids)
	ready, err := r.CreativeResourcesReady(item.UserID, ids)
	if err != nil {
		return nil, err
	}
	if !ready {
		return nil, gorm.ErrRecordNotFound
	}
	return &asset, nil
}

func (r *Repository) EcommerceDeliverySelection(userID, projectID, taskID string) (int64, *model.EcommerceDeliverable, error) {
	query := func() *gorm.DB {
		return r.db.Model(&model.EcommerceDeliverable{}).Where("user_id = ? AND project_id = ? AND task_id = ?", userID, projectID, taskID)
	}
	var version int64
	if err := query().Select("COALESCE(MAX(version), 0)").Scan(&version).Error; err != nil {
		return 0, nil, err
	}
	var selected []model.EcommerceDeliverable
	if err := query().Where("adopted = ?", true).Limit(2).Find(&selected).Error; err != nil {
		return 0, nil, err
	}
	switch len(selected) {
	case 0:
		return version, nil, nil
	case 1:
		return version, &selected[0], nil
	default:
		return 0, nil, ErrEcommerceDeliverableConflict
	}
}

// The service holds the project lock and has checked the expected version and
// prior selection. If an insert or update fails, the original selection remains.
func (r *Repository) SelectEcommerceDeliverable(previous, next *model.EcommerceDeliverable, create bool) error {
	set := func(row *model.EcommerceDeliverable, adopted bool) error {
		result := r.db.Model(&model.EcommerceDeliverable{}).
			Where("id = ? AND user_id = ? AND project_id = ? AND task_id = ? AND adopted = ?", row.ID, row.UserID, row.ProjectID, row.TaskID, !adopted).
			Update("adopted", adopted)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrEcommerceDeliverableConflict
		}
		row.Adopted = adopted
		return nil
	}
	if previous != nil {
		if err := set(previous, false); err != nil {
			return err
		}
	}
	if next == nil {
		return nil
	}
	if create {
		next.Adopted = true
		return r.db.Create(next).Error
	}
	return set(next, true)
}

// Direct reads of v8 rows are retained until the first scoped selection.
// Never attach an ambiguous v8 adoption to every reused copy of a source.
type EcommerceLegacySlot struct {
	RoundID, ImageID string
	Ambiguous        bool
}

func (r *Repository) EcommerceLegacySlots(userID, projectID string, taskIDs map[string]bool) (map[string]EcommerceLegacySlot, error) {
	results := make(map[string]EcommerceLegacySlot)
	add := func(roundID, raw string) error {
		if raw == "" {
			return nil
		}
		var plan model.EcommercePlan
		if err := json.Unmarshal([]byte(raw), &plan); err != nil {
			return err
		}
		for _, img := range plan.Images {
			if img.Reused || img.ID == "" {
				continue
			}
			record := func(id string) {
				if !taskIDs[id] {
					return
				}
				seen, ok := results[id]
				if !ok {
					results[id] = EcommerceLegacySlot{RoundID: roundID, ImageID: img.ID}
				} else if seen.RoundID != roundID || seen.ImageID != img.ID {
					results[id] = EcommerceLegacySlot{Ambiguous: true}
				}
			}
			record(img.TaskID)
			for _, v := range img.Versions {
				record(v.TaskID)
			}
		}
		return nil
	}
	project, err := r.EcommerceProject(userID, projectID)
	if err != nil {
		return nil, err
	}
	if err = add(project.ActiveRoundID, project.PlanJSON); err != nil {
		return nil, err
	}
	rows, err := r.db.Model(&model.EcommerceRound{}).Select("id", "plan_json").Where("user_id=? AND project_id=?", userID, projectID).Rows()
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, raw string
		if err = rows.Scan(&id, &raw); err != nil {
			return nil, err
		}
		if err = add(id, raw); err != nil {
			return nil, err
		}
	}
	return results, rows.Err()
}

func (r *Repository) EcommerceDeliveryHeads(userID string, taskIDs []string) (map[string]model.EcommerceDeliverySelection, error) {
	heads := make(map[string]model.EcommerceDeliverySelection)
	for ids := range slices.Chunk(taskIDs, 400) {
		var rows []model.EcommerceDeliverySelection
		if err := r.db.Where("user_id=? AND task_id IN ?", userID, ids).Find(&rows).Error; err != nil {
			return nil, err
		}
		for _, row := range rows {
			heads[row.ID] = row
		}
	}
	return heads, nil
}

// Never load prompts, image bytes or the large result JSON for an archive listing.
func (r *Repository) EcommerceDeliveryTaskRuns(userID string, taskIDs []string) (map[string]int, error) {
	runs := make(map[string]int)
	for ids := range slices.Chunk(taskIDs, 400) {
		var rows []model.Task
		if err := r.db.Select("id", "route_run").Where("user_id=? AND id IN ?", userID, ids).Find(&rows).Error; err != nil {
			return nil, err
		}
		for _, row := range rows {
			runs[row.ID] = row.RouteRun
		}
	}
	return runs, nil
}

func (r *Repository) EcommerceActiveDeliveryRows(userID string, taskIDs []string) ([]model.EcommerceDeliverable, error) {
	var results []model.EcommerceDeliverable
	for ids := range slices.Chunk(taskIDs, 400) {
		var rows []model.EcommerceDeliverable
		if err := r.db.Omit("layout_json").Where("user_id=? AND task_id IN ? AND adopted=?", userID, ids, true).Find(&rows).Error; err != nil {
			return nil, err
		}
		results = append(results, rows...)
	}
	return results, nil
}

func (r *Repository) EcommerceDeliveryHistory(userID, projectID, taskID string) ([]model.EcommerceDeliverable, error) {
	var rows []model.EcommerceDeliverable
	err := r.db.Where("user_id=? AND project_id=? AND task_id=?", userID, projectID, taskID).Order("version DESC").Find(&rows).Error
	return rows, err
}

func (r *Repository) EcommerceLayoutOperation(userID, operationID string) (*model.EcommerceDeliverable, error) {
	var row model.EcommerceDeliverable
	if err := r.db.Where("user_id=? AND operation_id=?", userID, operationID).Limit(1).Find(&row).Error; err != nil {
		return nil, err
	}
	if row.ID == "" {
		return nil, nil
	}
	return &row, nil
}

// Caller holds the project lock. CAS also covers an ABA switch back to the
// same selected ID without inserting a new layout, even when selecting the original.
func (r *Repository) SaveEcommerceSelection(head model.EcommerceDeliverySelection, previous, next *model.EcommerceDeliverable, create, bindLegacy bool) error {
	if bindLegacy {
		if err := r.db.Model(&model.EcommerceDeliverable{}).Where("user_id=? AND project_id=? AND task_id=? AND source_resource_id=? AND selection_id=''", head.UserID, head.ProjectID, head.TaskID, head.SourceResourceID).Update("selection_id", head.ID).Error; err != nil {
			return err
		}
	}
	old := head.SelectedID
	head.SelectedID = ""
	if next != nil {
		head.SelectedID = next.ID
	}
	var res *gorm.DB
	if head.Revision == 0 {
		head.Revision = 1
		res = r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(&head)
	} else {
		res = r.db.Model(&model.EcommerceDeliverySelection{}).Where("id=? AND revision=? AND selected_id=?", head.ID, head.Revision, old).
			Updates(map[string]any{"selected_id": head.SelectedID, "revision": head.Revision + 1})
	}
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected != 1 {
		return ErrEcommerceDeliverableConflict
	}
	return r.SelectEcommerceDeliverable(previous, next, create)
}
