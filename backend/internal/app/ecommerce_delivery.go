package app

import (
	"encoding/json"
	"errors"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type EcommerceDeliveryLayout struct {
	Copy     string  `json:"copy"`
	Position string  `json:"position"`
	Font     string  `json:"font"`
	Size     float64 `json:"size"`
	Anchor   *struct {
		X    float64 `json:"x"`
		Y    float64 `json:"y"`
		Line int     `json:"line"`
	} `json:"anchor,omitempty"`
}

type EcommerceDeliverySelection struct {
	RoundID                   string  `json:"roundId"`
	ImageID                   string  `json:"imageId"`
	OutputIndex               int     `json:"outputIndex"`
	ExpectedSelectionRevision *int64  `json:"expectedSelectionRevision"`
	ProjectRevision           *int64  `json:"projectRevision,omitempty"`
	TaskID                    string  `json:"taskId"`
	ExpectedVersion           *int64  `json:"expectedVersion"`
	PreviousDeliverableID     *string `json:"previousDeliverableId"`
}

type SaveEcommerceDeliverableRequest struct {
	OperationID string `json:"operationId"`
	EcommerceDeliverySelection
	SourceResourceID string                  `json:"sourceResourceId"`
	ResourceID       string                  `json:"resourceId"`
	AssetID          string                  `json:"assetId"`
	Layout           EcommerceDeliveryLayout `json:"layout"`
}

type AdoptEcommerceDeliverableRequest struct {
	SourceResourceID string `json:"sourceResourceId,omitempty"`
	EcommerceDeliverySelection
	// An explicit empty ID selects the original. Omission is not an instruction.
	DeliverableID *string `json:"deliverableId"`
}

type EcommerceDeliveryView struct {
	model.EcommerceDeliverable
	Layout json.RawMessage `json:"layout"`
}

func (s *Service) EcommerceDeliverables(userID, projectID, before string) ([]EcommerceDeliveryView, error) {
	if err := s.RequireFeature(FeatureEcommerce); err != nil {
		return nil, err
	}
	if userID == "" || projectID == "" || len(before) > 36 {
		return nil, BadAuthRequest("商品成品查询条件无效")
	}
	if _, err := s.repo.EcommerceProject(userID, projectID); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, NotFound("电商项目不存在")
		}
		return nil, err
	}
	rows, err := s.repo.EcommerceDeliverablePage(userID, projectID, before)
	if err != nil {
		return nil, err
	}
	if err := s.hydrateDeliveryPage(userID, projectID, rows); err != nil {
		return nil, deliveryConflict(err)
	}
	result := make([]EcommerceDeliveryView, 0, len(rows))
	for _, row := range rows {
		if !json.Valid([]byte(row.LayoutJSON)) {
			return nil, creationConflict("成品排版记录损坏，请核对原始图片")
		}
		result = append(result, EcommerceDeliveryView{EcommerceDeliverable: row, Layout: json.RawMessage(row.LayoutJSON)})
	}
	return result, nil
}

func validateEcommerceDeliveryLayout(layout EcommerceDeliveryLayout) error {
	if strings.TrimSpace(layout.Copy) == "" || len(layout.Copy) > 32000 ||
		(layout.Position != "top" && layout.Position != "bottom") ||
		(layout.Font != "sans" && layout.Font != "serif") || layout.Size < 0 || layout.Size > 2048 {
		return BadAuthRequest("请核对成品配文、位置、字体和字号")
	}
	if anchor := layout.Anchor; anchor != nil {
		if anchor.X < 0 || anchor.X > 1 || anchor.Y < 0 || anchor.Y > 1 ||
			anchor.Line < 1 || anchor.Line > strings.Count(layout.Copy, "\n")+1 {
			return BadAuthRequest("请核对参数标注位置和对应文案段落")
		}
	}
	return nil
}

func (s *Service) SaveEcommerceDeliverable(userID, projectID string, req SaveEcommerceDeliverableRequest) (*EcommerceDeliveryView, error) {
	if strings.TrimSpace(req.OperationID) == "" || len(req.OperationID) > 80 || req.SourceResourceID == "" || req.ResourceID == "" || req.ResourceID == req.SourceResourceID ||
		req.AssetID == "" || len(req.AssetID) > 80 || len(req.SourceResourceID) > 80 || len(req.ResourceID) > 80 {
		return nil, BadAuthRequest("请先保存独立成品图片和对应素材")
	}
	if err := validateEcommerceDeliveryLayout(req.Layout); err != nil {
		return nil, err
	}
	raw, err := json.Marshal(req.Layout)
	if err != nil {
		return nil, BadAuthRequest("成品排版无效")
	}
	next := &model.EcommerceDeliverable{
		ID: newID(), OperationID: req.OperationID, UserID: userID, ProjectID: projectID, TaskID: req.TaskID,
		SourceResourceID: req.SourceResourceID, ResourceID: req.ResourceID, AssetID: req.AssetID, LayoutJSON: string(raw),
	}
	return s.selectEcommerceDeliverable(userID, projectID, req.EcommerceDeliverySelection, next, "", req.SourceResourceID)
}

func (s *Service) AdoptEcommerceDeliverable(userID, projectID string, req AdoptEcommerceDeliverableRequest) (*EcommerceDeliveryView, error) {
	if req.DeliverableID == nil || len(*req.DeliverableID) > 36 {
		return nil, BadAuthRequest("请选择要采用的成品版本或原图")
	}
	return s.selectEcommerceDeliverable(userID, projectID, req.EcommerceDeliverySelection, nil, *req.DeliverableID, req.SourceResourceID)
}

func validateEcommerceDeliveryAsset(tx *repository.Repository, item *model.EcommerceDeliverable) error {
	asset, err := tx.LockEcommerceDeliveryAsset(item)
	if err != nil {
		return err
	}
	var payload struct {
		Data struct {
			StorageKey string `json:"storageKey"`
		} `json:"data"`
	}
	if asset.Kind != "image" || json.Unmarshal([]byte(asset.PayloadJSON), &payload) != nil || payload.Data.StorageKey != "resource:"+item.ResourceID {
		return BadAuthRequest("成品素材与图片资源不一致")
	}
	resources, err := tx.EcommerceDownloadResources(item.UserID, []string{item.SourceResourceID, item.ResourceID})
	if err != nil {
		return err
	}
	if len(resources) != 2 {
		return NotFound("原图或成品资源不存在")
	}
	for _, image := range resources {
		if image.Kind != "image" || image.Status != model.ResourceStatusReady || image.Size <= 0 {
			return BadAuthRequest("原图或成品尚未保存完成")
		}
	}
	switch resources[item.ResourceID].MimeType {
	case "image/jpeg", "image/png", "image/webp":
		return nil
	default:
		return BadAuthRequest("成品仅支持 PNG、JPEG 或 WebP 图片")
	}
}

func (s *Service) selectEcommerceDeliverable(userID, projectID string, req EcommerceDeliverySelection, next *model.EcommerceDeliverable, chosen, expectedSourceID string, guards ...commerceProductionGuard) (*EcommerceDeliveryView, error) {
	if err := s.RequireFeature(FeatureEcommerce); err != nil {
		return nil, err
	}
	if userID == "" || projectID == "" || req.TaskID == "" || len(req.TaskID) > 64 || req.ImageID == "" || req.OutputIndex < 0 ||
		req.ExpectedVersion == nil || *req.ExpectedVersion < 0 || req.ExpectedSelectionRevision == nil || *req.ExpectedSelectionRevision < 0 ||
		req.PreviousDeliverableID == nil || len(*req.PreviousDeliverableID) > 36 {
		return nil, BadAuthRequest("请核对商品、生成版本和已采用的成品")
	}
	create := next != nil
	err := s.repo.Transaction(func(tx *repository.Repository) error {
		if len(guards) > 0 {
			if err := guards[0](tx); err != nil {
				return err
			}
		}
		task, err := tx.LockEcommerceDeliverySource(userID, projectID, req.TaskID)
		if err != nil {
			return err
		}
		state, err := deliverySlot(tx, userID, projectID, req.RoundID, req.ImageID, task, req.OutputIndex)
		if err != nil {
			return err
		}
		head := state.head
		if create {
			if next.SourceResourceID != head.SourceResourceID {
				return BadAuthRequest("排版对应的底图已发生变化")
			}
			seen, err := tx.EcommerceLayoutOperation(userID, next.OperationID)
			if err != nil {
				return err
			}
			if seen != nil {
				if seen.SelectionID != head.ID || seen.AssetID != next.AssetID || seen.ResourceID != next.ResourceID ||
					seen.SourceResourceID != next.SourceResourceID || seen.LayoutJSON != next.LayoutJSON || seen.ProjectID != projectID {
					return repository.ErrEcommerceDeliverableConflict
				}
				// Return the original receipt without re-adopting a superseded version.
				if err := validateEcommerceDeliveryAsset(tx, seen); err != nil {
					return err
				}
				applyDeliveryIdentity(seen, head)
				next = seen
				return nil
			}
		}
		if req.ProjectRevision != nil {
			p, err := tx.EcommerceProject(userID, projectID)
			if err != nil {
				return err
			}
			if p.Revision != *req.ProjectRevision {
				return repository.ErrEcommerceDeliverableConflict
			}
		}
		if state.latest != *req.ExpectedVersion || head.SelectedID != *req.PreviousDeliverableID || head.Revision != *req.ExpectedSelectionRevision ||
			(expectedSourceID != "" && expectedSourceID != head.SourceResourceID) {
			return repository.ErrEcommerceDeliverableConflict
		}
		if create {
			if len(state.versions) >= 50 {
				return BadAuthRequest("当前图位最多保留 50 个排版版本")
			}
			next.SelectionID = head.ID
			next.Version = state.maxVersion + 1
		} else if chosen != "" {
			row, ok := state.versions[chosen]
			if !ok {
				return BadAuthRequest("不能跨轮次或跨图位采用排版成品")
			}
			next = &row
		}
		if next != nil {
			if err := validateEcommerceDeliveryAsset(tx, next); err != nil {
				return err
			}
		} else if ready, err := tx.CreativeResourcesReady(userID, []string{head.SourceResourceID}); err != nil || !ready {
			if err != nil {
				return err
			}
			return NotFound("原始图片不可用")
		}
		// An explicit director approval may select the original for the first
		// time. Persist that revision even though both selection IDs are empty.
		if !create && chosen == head.SelectedID && (len(guards) == 0 || head.Revision != 0 || chosen != "") {
			if next != nil {
				applyDeliveryIdentity(next, head)
			}
			return nil
		}
		if err := tx.SaveEcommerceSelection(head, state.previous, next, create, state.legacy); err != nil {
			return err
		}
		if next != nil {
			head.Revision++
			applyDeliveryIdentity(next, head)
		}
		return nil
	})
	if err != nil || next == nil {
		return nil, deliveryConflict(err)
	}
	return &EcommerceDeliveryView{EcommerceDeliverable: *next, Layout: json.RawMessage(next.LayoutJSON)}, nil
}
