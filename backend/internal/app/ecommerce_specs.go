package app

import (
	"context"
	"encoding/json"
	"strconv"
	"strings"

	"yingce/backend/internal/imagelimit"
)

type EcommerceSpecRequest struct {
	BatchID         string                `json:"batchId,omitempty"`
	ItemIDs         []string              `json:"itemIds,omitempty"`
	ApprovedOnly    bool                  `json:"approvedOnly,omitempty"`
	Items           []ecommerceSpecItem   `json:"items,omitempty"`
	Specs           []ecommerceSpecTarget `json:"specs"`
	IncludeOriginal bool                  `json:"includeOriginal"`
}

type ecommerceSpecItem struct {
	ResourceID        string `json:"resourceId"`
	ProjectID         string `json:"projectId,omitempty"`
	TaskID            string `json:"taskId,omitempty"`
	RoundID           string `json:"roundId,omitempty"`
	ImageID           string `json:"imageId,omitempty"`
	OutputIndex       int    `json:"outputIndex,omitempty"`
	SourceResourceID  string `json:"sourceResourceId,omitempty"`
	DeliverableID     string `json:"deliverableId,omitempty"`
	SelectionRevision *int64 `json:"selectionRevision,omitempty"`
	GroupID           string `json:"groupId,omitempty"`
	Name              string `json:"name,omitempty"`
	ProductCode       string `json:"productCode,omitempty"`
	SKUCode           string `json:"skuCode,omitempty"`
	Language          string `json:"language,omitempty"`
}

type ecommerceSpecTarget struct {
	Platform     string `json:"platform"`
	Kind         string `json:"kind"`
	Width        int    `json:"width"`
	Height       int    `json:"height"`
	Format       string `json:"format"`
	Fit          string `json:"fit"`
	MaxBytes     int64  `json:"maxBytes"`
	Background   string `json:"background"`
	White        bool   `json:"white"`
	AllowUpscale bool   `json:"allowUpscale"`
	MinSide      int    `json:"minSide"`
	MaxSide      int    `json:"maxSide"`
	Square       bool   `json:"square"`
}

type ecommerceSpecCheck struct {
	Name              string `json:"name"`
	ListingID         string `json:"listingId,omitempty"`
	ResourceID        string `json:"resourceId"`
	GroupID           string `json:"groupId"`
	Platform          string `json:"platform"`
	Kind              string `json:"kind"`
	Width             int    `json:"width"`
	Height            int    `json:"height"`
	Bytes             int64  `json:"bytes"`
	Format            string `json:"format"`
	Transparent       bool   `json:"transparent"`
	Warning           string `json:"warning"`
	SourceWidth       int    `json:"sourceWidth"`
	SourceHeight      int    `json:"sourceHeight"`
	SourceBytes       int64  `json:"sourceBytes"`
	SourceFormat      string `json:"sourceFormat"`
	SourceTransparent bool   `json:"sourceTransparent"`
}

type ecommerceSpecPart struct {
	Part    int      `json:"part"`
	Entries []string `json:"entries"`
	Files   int      `json:"files"`
	Bytes   int64    `json:"bytes"`
	Version string   `json:"version"`
}

type ecommerceSpecPreview struct {
	Parts   []ecommerceSpecPart        `json:"parts"`
	Skipped []ecommerceArchiveOmission `json:"skipped"`
	Checks  []ecommerceSpecCheck       `json:"checks"`
}

func (req EcommerceSpecRequest) validate() error {
	if len(req.Specs) < 1 || len(req.Specs) > 12 {
		return BadAuthRequest("请选择 1 至 12 个目标规格")
	}
	if req.BatchID == "" {
		if len(req.Items) < 1 || len(req.Items) > 500 || req.ItemIDs != nil || req.ApprovedOnly {
			return BadAuthRequest("请选择 1 至 500 张已保存的图片")
		}
	} else if len(req.BatchID) > 64 || req.Items != nil || len(req.ItemIDs) > 3000 {
		return BadAuthRequest("请选择一个有效的生产批次")
	}
	for _, target := range req.Specs {
		if strings.TrimSpace(target.Platform) == "" || len(target.Platform) > 160 || len(target.Kind) > 128 ||
			target.MaxBytes < 0 || target.MaxBytes > 128<<20 || target.MinSide < 0 || target.MaxSide < 0 ||
			(target.MaxSide > 0 && target.MinSide > target.MaxSide) {
			return BadAuthRequest("请核对目标平台、用途和文件限制")
		}
		if target.Format != "jpg" && target.Format != "png" || target.Fit != "crop" && target.Fit != "pad" && target.Fit != "convert" {
			return BadAuthRequest("请选择有效的图片格式和处理方式")
		}
		if target.Fit != "convert" && (max(target.Width, target.Height) > 8192 || imagelimit.ValidateConfig(target.Width, target.Height, imagelimit.MaxPixels) != nil) {
			return BadAuthRequest("目标宽高需为 1 至 8192 像素，且总像素数不能超过 20,971,520")
		}
		if target.Background == "transparent" && target.Format == "png" {
			continue
		}
		if len(target.Background) != 7 || target.Background[0] != '#' {
			return BadAuthRequest("请使用六位十六进制铺底颜色，仅 PNG 支持透明背景")
		}
		if _, err := strconv.ParseUint(target.Background[1:], 16, 24); err != nil {
			return BadAuthRequest("铺底颜色无效")
		}
	}
	return nil
}

type ecommerceSpecSource struct {
	ecommerceArchiveRow
	ProductCode string
	SKUCode     string
}

func (s *Service) ecommerceSpecSources(ctx context.Context, userID string, req EcommerceSpecRequest) ([]ecommerceSpecSource, []ecommerceArchiveOmission, error) {
	if err := s.ecommerceBatchAccess(userID); err != nil {
		return nil, nil, err
	}
	if err := req.validate(); err != nil {
		return nil, nil, err
	}
	skipped := []ecommerceArchiveOmission{}
	var sources []ecommerceSpecSource
	if req.BatchID != "" {
		// Use the same task, adopted version and review checks as the existing batch ZIP.
		preview, rows, err := s.planEcommerceArchive(ctx, userID, req.BatchID, EcommerceBatchArchiveRequest{ItemIDs: req.ItemIDs, ApprovedOnly: req.ApprovedOnly}, 0)
		if err != nil {
			return nil, nil, err
		}
		skipped = preview.Skipped
		for _, row := range rows {
			sources = append(sources, ecommerceSpecSource{ecommerceArchiveRow: row})
		}
	} else {
		for i, item := range req.Items {
			if err := ctx.Err(); err != nil {
				return nil, nil, err
			}
			source, err := s.ecommerceSpecSource(userID, item)
			if err != nil {
				return nil, nil, err
			}
			source.ItemID = strconv.Itoa(i + 1)
			sources = append(sources, source)
		}
	}
	return sources, skipped, s.hydrateEcommerceSpecCodes(ctx, userID, sources)
}

func (s *Service) ecommerceSpecSource(userID string, item ecommerceSpecItem) (ecommerceSpecSource, error) {
	var result ecommerceSpecSource
	if item.ResourceID == "" || len(item.ResourceID) > 80 || len(item.Name) > 1024 || len(item.GroupID) > 128 ||
		len(item.ProductCode) > 512 || len(item.SKUCode) > 512 || len(item.Language) > 128 {
		return result, BadAuthRequest("请核对图片、商品货号和用途")
	}
	result.ecommerceArchiveRow = ecommerceArchiveRow{
		ResourceID: item.ResourceID, Product: firstNonEmpty(item.Name, "商品图片"), Group: item.GroupID,
		Language: item.Language, Version: "原图", Status: "未随图片导出", Decision: "未随图片导出",
	}
	result.ProductCode, result.SKUCode = item.ProductCode, item.SKUCode
	if item.ProjectID == "" {
		// Standalone translated resources are resolved by OpenResource with the current owner.
		if item.TaskID != "" || item.RoundID != "" || item.ImageID != "" || item.DeliverableID != "" || item.SourceResourceID != "" || item.OutputIndex != 0 || item.SelectionRevision != nil {
			return result, BadAuthRequest("项目成品缺少所属商品")
		}
		return result, nil
	}
	if item.TaskID == "" || item.ImageID == "" || len(item.ProjectID) > 64 || len(item.TaskID) > 64 || item.OutputIndex < 0 {
		return result, BadAuthRequest("请指定商品作品及版本")
	}
	task, err := s.repo.TaskForUser(userID, item.TaskID)
	if err != nil {
		return result, wrapEcommerceNotFound(err)
	}
	state, err := deliverySlot(s.repo, userID, item.ProjectID, item.RoundID, item.ImageID, task, item.OutputIndex)
	if err != nil {
		return result, deliveryConflict(err)
	}
	head := state.head
	revision := int64(0)
	if item.SelectionRevision != nil {
		revision = *item.SelectionRevision
	}
	expectedID := head.SourceResourceID
	if state.previous != nil {
		expectedID = state.previous.ResourceID
		result.Version = "成品_v" + strconv.FormatInt(state.previous.Version, 10)
	}
	if head.SelectedID != item.DeliverableID || head.Revision != revision || expectedID != item.ResourceID ||
		(item.SourceResourceID != "" && item.SourceResourceID != head.SourceResourceID) {
		return result, creationConflict("交付版本已变化，请重新选择")
	}
	result.projectID, result.SourceTaskID, result.ImageID = item.ProjectID, item.TaskID, item.ImageID
	result.RoundID, result.SelectionRevision, result.DeliverableID = head.RoundID, head.Revision, head.SelectedID
	return result, nil
}

// Read each product/round once. Do not attach today's product code to an older round.
func (s *Service) hydrateEcommerceSpecCodes(ctx context.Context, userID string, sources []ecommerceSpecSource) error {
	type key struct{ project, round string }
	groups := map[key][]int{}
	for i, src := range sources {
		if src.projectID != "" {
			k := key{src.projectID, src.RoundID}
			groups[k] = append(groups[k], i)
		}
	}
	for k, indexes := range groups {
		if err := ctx.Err(); err != nil {
			return err
		}
		project, err := s.repo.EcommerceProject(userID, k.project)
		if err != nil {
			return wrapEcommerceNotFound(err)
		}
		planRaw, draftRaw := project.PlanJSON, project.DraftJSON
		if k.round != "" && k.round != project.ActiveRoundID {
			first := sources[indexes[0]]
			id, err := s.repo.ResolveEcommerceRoundID(userID, k.project, k.round, first.ImageID, first.SourceTaskID)
			if err != nil {
				return deliveryConflict(err)
			}
			round, err := s.repo.EcommerceRound(userID, k.project, id)
			if err != nil {
				return wrapEcommerceNotFound(err)
			}
			planRaw, draftRaw = round.PlanJSON, round.DraftJSON
		}
		var plan struct {
			Images []struct {
				ID, SkuID, ImageType, GroupID, LayoutMode, Language string
				Reused                                              bool
				SourceDraft                                         json.RawMessage
			}
		}
		var draft EcommerceDraft
		if json.Unmarshal([]byte(draftRaw), &draft) != nil || json.Unmarshal([]byte(planRaw), &plan) != nil {
			return BadAuthRequest("无法读取商品资料和方案，请重新核对交付图片")
		}
		for _, i := range indexes {
			src := &sources[i]
			for _, item := range plan.Images {
				if item.ID != src.ImageID {
					continue
				}
				if item.LayoutMode == "precise" && src.DeliverableID == "" {
					return creationConflict("请先完成精确排版并采用成品")
				}
				original := draft
				if item.Reused {
					original = EcommerceDraft{}
					if json.Unmarshal(item.SourceDraft, &original) != nil {
						return BadAuthRequest("无法核对复用图片的商品资料")
					}
				}
				src.ProductCode = original.ProductCode
				src.Product = firstNonEmpty(original.ProductName, src.Product)
				src.Language = firstNonEmpty(item.Language, original.Language, src.Language)
				src.Group = firstNonEmpty(item.GroupID, src.Group)
				if src.Group != "detail" {
					switch item.ImageType {
					case "main", "secondary", "detail", "sku", "white", "poster", "marketing", "social", "amazon-a-plus":
						src.Group = item.ImageType
					}
				}
				for _, sku := range original.Skus {
					if sku.ID == firstNonEmpty(src.skuID, item.SkuID) {
						src.SKUCode, src.SKU = sku.SKUCode, sku.Name
						break
					}
				}
				break
			}
		}
	}
	return nil
}
