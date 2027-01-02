package app

import (
	"encoding/json"
	"errors"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func ecommerceDeliveryKey(userID, projectID, roundID, imageID, taskID string, outputIndex int, sourceID string, run int) string {
	return creationHash([]any{"ecommerce-delivery-v1", userID, projectID, roundID, imageID, taskID, outputIndex, sourceID, run})
}

func deliverySourceID(task *model.Task, index int) (string, error) {
	var result struct{ Images []ecommerceQualityMedia }
	if task == nil || task.Type != "canvas_image" || task.Status != model.TaskStatusSucceeded || index < 0 || json.Unmarshal([]byte(task.ResultJSON), &result) != nil || index >= len(result.Images) {
		return "", BadAuthRequest("请确认生成版本和图片序号")
	}
	id := result.Images[index].id()
	if id == "" {
		return "", BadAuthRequest("缺少该输出的原图资源")
	}
	return id, nil
}

type deliveryState struct {
	head               model.EcommerceDeliverySelection
	previous           *model.EcommerceDeliverable
	versions           map[string]model.EcommerceDeliverable
	latest, maxVersion int64
	legacy             bool
}

func deliverySlot(repo *repository.Repository, userID, projectID, roundID, imageID string, task *model.Task, outputIndex int) (deliveryState, error) {
	state := deliveryState{versions: make(map[string]model.EcommerceDeliverable)}
	if task == nil || task.UserID != userID || task.ProjectID != projectID || imageID == "" || len(imageID) > 256 || len(roundID) > 64 {
		return state, BadAuthRequest("商品或作品图位无效")
	}
	sourceID, err := deliverySourceID(task, outputIndex)
	if err != nil {
		return state, err
	}
	resolved, err := repo.ResolveEcommerceRoundID(userID, projectID, roundID, imageID, task.ID)
	if err != nil {
		return state, err
	}
	id := ecommerceDeliveryKey(userID, projectID, resolved, imageID, task.ID, outputIndex, sourceID, task.RouteRun)
	heads, err := repo.EcommerceDeliveryHeads(userID, []string{task.ID})
	if err != nil {
		return state, err
	}
	head, loaded := heads[id]
	if !loaded {
		head = model.EcommerceDeliverySelection{ID: id, UserID: userID, ProjectID: projectID, TaskID: task.ID, RoundID: resolved, ImageID: imageID, OutputIndex: outputIndex, SourceResourceID: sourceID, RouteRun: task.RouteRun}
	}
	state.head = head
	rows, err := repo.EcommerceDeliveryHistory(userID, projectID, task.ID)
	if err != nil {
		return state, err
	}
	checked := false
	for _, row := range rows {
		state.maxVersion = max(state.maxVersion, row.Version)
		if row.SourceResourceID != sourceID {
			continue
		}
		if row.SelectionID == "" {
			if outputIndex != 0 || loaded {
				continue
			}
			if !checked {
				slots, e := repo.EcommerceLegacySlots(userID, projectID, map[string]bool{task.ID: true})
				if e != nil {
					return state, e
				}
				slot := slots[task.ID]
				state.legacy = !slot.Ambiguous && slot.RoundID == resolved && slot.ImageID == imageID
				checked = true
			}
			if !state.legacy {
				continue
			}
		} else if row.SelectionID != id {
			continue
		}
		state.latest = max(state.latest, row.Version)
		state.versions[row.ID] = row
		if row.Adopted {
			if state.previous != nil {
				return state, repository.ErrEcommerceDeliverableConflict
			}
			v := row
			state.previous = &v
			if !loaded {
				state.head.SelectedID = row.ID
			}
		}
	}
	if loaded && ((state.previous == nil && head.SelectedID != "") || (state.previous != nil && state.previous.ID != head.SelectedID)) {
		return state, repository.ErrEcommerceDeliverableConflict
	}
	return state, nil
}

func applyDeliveryIdentity(row *model.EcommerceDeliverable, head model.EcommerceDeliverySelection) {
	row.RoundID, row.ImageID, row.OutputIndex, row.SelectionRevision = head.RoundID, head.ImageID, head.OutputIndex, head.Revision
}

func deliveryConflict(err error) error {
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return NotFound("商品、作品或成品素材不存在")
	}
	if errors.Is(err, repository.ErrEcommerceDeliverableConflict) || errors.Is(err, repository.ErrEcommerceRoundConflict) {
		return creationConflict("成品版本、图位或采用选择已变化，请刷新后再试")
	}
	return err
}

func (s *Service) verifyEcommerceQualityDelivery(repo *repository.Repository, userID, projectID, roundID, imageID string, task *model.Task, outputIndex int, sourceResourceID, deliverableID string, selectionRevision *int64) error {
	state, err := deliverySlot(repo, userID, projectID, roundID, imageID, task, outputIndex)
	if err != nil {
		return deliveryConflict(err)
	}
	if (selectionRevision == nil && state.head.Revision != 0) || (selectionRevision != nil && *selectionRevision != state.head.Revision) ||
		state.head.SelectedID != deliverableID || (sourceResourceID != "" && state.head.SourceResourceID != sourceResourceID) {
		return creationConflict("所选成品版本已变化，请重新核对")
	}
	return nil
}

type EcommerceDeliveryCheck struct {
	RoundID                   string  `json:"roundId"`
	ImageID                   string  `json:"imageId"`
	TaskID                    string  `json:"taskId"`
	OutputIndex               int     `json:"outputIndex"`
	DeliverableID             *string `json:"deliverableId"`
	SourceResourceID          string  `json:"sourceResourceId"`
	ExpectedSelectionRevision *int64  `json:"expectedSelectionRevision"`
}
type VerifyEcommerceDeliveryRequest struct {
	Items []EcommerceDeliveryCheck `json:"items"`
}

func (s *Service) VerifyEcommerceDeliverySelection(userID, projectID string, req VerifyEcommerceDeliveryRequest) error {
	if err := s.RequireFeature(FeatureEcommerce); err != nil {
		return err
	}
	if userID == "" || projectID == "" || len(req.Items) == 0 || len(req.Items) > 500 {
		return BadAuthRequest("请选择 1 至 500 个交付版本")
	}
	// Hold the same project lock used by selection writes, so all items in the
	// readiness response refer to one coherent set of selections.
	return deliveryConflict(s.repo.Transaction(func(tx *repository.Repository) error {
		for _, item := range req.Items {
			if item.DeliverableID == nil || item.ExpectedSelectionRevision == nil || item.ImageID == "" || item.TaskID == "" || item.OutputIndex < 0 {
				return BadAuthRequest("缺少交付版本信息，请重新选择")
			}
			task, err := tx.LockEcommerceDeliverySource(userID, projectID, item.TaskID)
			if err != nil {
				return err
			}
			if item.SourceResourceID == "" && (*item.DeliverableID != "" || *item.ExpectedSelectionRevision != 0) {
				return BadAuthRequest("请先确认成品的原图")
			}
			if err := s.verifyEcommerceQualityDelivery(tx, userID, projectID, item.RoundID, item.ImageID, task, item.OutputIndex, item.SourceResourceID, *item.DeliverableID, item.ExpectedSelectionRevision); err != nil {
				return err
			}
		}
		return nil
	}))
}
