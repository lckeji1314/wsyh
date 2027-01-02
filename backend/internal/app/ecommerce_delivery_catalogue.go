package app

import (
	"errors"
	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// V8 saved layout versions on a task. A reused slot may share its task, but
// it must never inherit or mutate the original slot's live choice.
func (s *Service) hydrateDeliveryPage(userID, projectID string, rows []model.EcommerceDeliverable) error {
	ids := make([]string, 0, len(rows))
	legacy := make(map[string]bool)
	for _, row := range rows {
		ids = append(ids, row.TaskID)
		if row.SelectionID == "" {
			legacy[row.TaskID] = true
		}
	}
	heads, err := s.repo.EcommerceDeliveryHeads(userID, ids)
	if err != nil {
		return err
	}
	runs, err := s.repo.EcommerceDeliveryTaskRuns(userID, ids)
	if err != nil {
		return err
	}
	var origins map[string]repository.EcommerceLegacySlot
	if len(legacy) > 0 {
		origins, err = s.repo.EcommerceLegacySlots(userID, projectID, legacy)
		if err != nil {
			return err
		}
	}
	for i := range rows {
		row := &rows[i]
		if row.SelectionID == "" {
			slot := origins[row.TaskID]
			if slot.Ambiguous || slot.ImageID == "" {
				// Preserve page cursors and history, but never offer an orphan
				// as an adopted result for another placement.
				row.Adopted = false
				row.RoundID = "unbound"
				continue
			}
			row.RoundID, row.ImageID = slot.RoundID, slot.ImageID
			continue
		}
		head, ok := heads[row.SelectionID]
		if !ok || head.ProjectID != projectID || head.TaskID != row.TaskID || head.SourceResourceID != row.SourceResourceID ||
			head.Revision <= 0 || (head.SelectedID == row.ID) != row.Adopted {
			return repository.ErrEcommerceDeliverableConflict
		}
		run, ok := runs[row.TaskID]
		if !ok || run != head.RouteRun {
			row.Adopted = false
			row.RoundID = "unbound"
			continue
		}
		applyDeliveryIdentity(row, head)
	}
	return nil
}

// Batch receipts refer to the exact originally dispatched task. They do not
// switch to a later regeneration unless a new batch explicitly selects it.
func (s *Service) ecommerceBatchDeliverables(userID string, items []model.EcommerceBatchItem) (map[string]model.EcommerceDeliverable, error) {
	result := make(map[string]model.EcommerceDeliverable)
	ids := make([]string, 0, len(items))
	for _, item := range items {
		if item.Status == "succeeded" && item.TaskID != "" && item.ResourceID != "" {
			ids = append(ids, item.TaskID)
		}
	}
	heads, err := s.repo.EcommerceDeliveryHeads(userID, ids)
	if err != nil {
		return nil, err
	}
	active, err := s.repo.EcommerceActiveDeliveryRows(userID, ids)
	if err != nil {
		return nil, err
	}
	runs, err := s.repo.EcommerceDeliveryTaskRuns(userID, ids)
	if err != nil {
		return nil, err
	}
	choices := make(map[string]model.EcommerceDeliverable)
	legacy := make(map[string]map[string]bool)
	hasChoice := make(map[string]bool)
	for _, row := range active {
		if row.SelectionID == "" {
			if legacy[row.ProjectID] == nil {
				legacy[row.ProjectID] = make(map[string]bool)
			}
			legacy[row.ProjectID][row.TaskID] = true
		}
		hasChoice[row.TaskID] = true
	}
	for _, head := range heads {
		hasChoice[head.TaskID] = true
	}
	origins := make(map[string]repository.EcommerceLegacySlot)
	for projectID, tasks := range legacy {
		slots, e := s.repo.EcommerceLegacySlots(userID, projectID, tasks)
		if e != nil {
			if errors.Is(e, gorm.ErrRecordNotFound) {
				continue
			}
			return nil, e
		}
		for taskID, slot := range slots {
			origins[taskID] = slot
		}
	}
	for _, row := range active {
		key := row.SelectionID
		if key == "" {
			slot := origins[row.TaskID]
			if slot.ImageID == "" || slot.Ambiguous {
				continue
			}
			key = ecommerceDeliveryKey(userID, row.ProjectID, slot.RoundID, slot.ImageID, row.TaskID, 0, row.SourceResourceID, runs[row.TaskID])
			row.RoundID, row.ImageID = slot.RoundID, slot.ImageID
		} else {
			head, ok := heads[key]
			if !ok || head.SelectedID != row.ID || head.SourceResourceID != row.SourceResourceID || head.ProjectID != row.ProjectID || head.TaskID != row.TaskID {
				return nil, creationConflict("批次成品已变化，请刷新后重试")
			}
			applyDeliveryIdentity(&row, head)
		}
		if _, dup := choices[key]; dup {
			return nil, creationConflict("成品选择冲突，请重新选择交付版本")
		}
		choices[key] = row
	}
	for _, item := range items {
		run, ok := runs[item.TaskID]
		if !ok || !hasChoice[item.TaskID] || item.Status != "succeeded" {
			continue
		}
		roundID := item.RoundID
		key := ecommerceDeliveryKey(userID, item.ProjectID, roundID, item.ImageID, item.TaskID, 0, item.ResourceID, run)
		if _, ok := heads[key]; !ok && choices[key].ID == "" {
			// Resolve pre-upgrade archives only when the ordinary exact lookup
			// missed. The resolver requires a matching project, slot and receipt.
			actual, e := s.repo.ResolveEcommerceRoundID(userID, item.ProjectID, roundID, item.ImageID, item.TaskID)
			if errors.Is(e, gorm.ErrRecordNotFound) {
				continue
			}
			if e != nil {
				return nil, e
			}
			roundID = actual
			key = ecommerceDeliveryKey(userID, item.ProjectID, roundID, item.ImageID, item.TaskID, 0, item.ResourceID, run)
		}
		row := choices[key]
		if head, ok := heads[key]; ok {
			if head.SelectedID != row.ID {
				return nil, creationConflict("成品选择已更新，请重新核对")
			}
			applyDeliveryIdentity(&row, head)
		}
		if row.ID == "" {
			row.UserID, row.ProjectID, row.TaskID, row.SourceResourceID = userID, item.ProjectID, item.TaskID, item.ResourceID
			row.RoundID, row.ImageID = roundID, item.ImageID
		}
		result[item.ID] = row
	}
	return result, nil
}
