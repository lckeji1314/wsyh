package app

import (
	"encoding/json"
	"slices"
	"strings"
	"time"

	"yingce/backend/internal/model"
)

// Only persisted project/round data can identify the selected image and its
// facts. No client-supplied resource, draft or model observation is authoritative.
type ecommerceQualitySource struct {
	SourceResourceID              string
	SelectionRevision             int64
	RoundID, SkuID, Ratio, Reason string
	Inputs                        []EcommerceQualityInput
	Facts                         map[string]any
	Revision, RoundVersion        int64
	RouteRun                      int
	RoundOrdinal                  int
	ArchivedAt                    time.Time
}

func (s *Service) ecommerceQualitySnapshot(userID, projectID string, req EcommerceQualityRequest) (*ecommerceQualitySource, error) {
	if err := s.RequireFeature(FeatureEcommerce); err != nil {
		return nil, err
	}
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(projectID) == "" || strings.TrimSpace(req.ImageID) == "" || strings.TrimSpace(req.TaskID) == "" || req.OutputIndex < 0 || (req.SelectionRevision != nil && *req.SelectionRevision < 0) {
		return nil, BadAuthRequest("请指定已保存的商品作品和版本")
	}
	project, err := s.repo.EcommerceProject(userID, projectID)
	if err != nil {
		return nil, wrapEcommerceNotFound(err)
	}
	source := &ecommerceQualitySource{RoundID: project.ActiveRoundID, Revision: project.Revision}
	rawPlan, rawDraft := project.PlanJSON, project.DraftJSON
	if req.RoundID != "" && req.RoundID != project.ActiveRoundID {
		id, err := s.repo.ResolveEcommerceRoundID(userID, projectID, req.RoundID, req.ImageID, req.TaskID)
		if err != nil {
			return nil, wrapEcommerceNotFound(err)
		}
		round, err := s.repo.EcommerceRound(userID, projectID, id)
		if err != nil {
			return nil, wrapEcommerceNotFound(err)
		}
		rawPlan, rawDraft = round.PlanJSON, round.DraftJSON
		source.RoundID, source.RoundVersion = round.ID, round.Version
		source.RoundOrdinal, source.ArchivedAt = round.Ordinal, round.CreatedAt
	}
	var plan model.EcommercePlan
	if json.Unmarshal([]byte(rawPlan), &plan) != nil {
		return nil, BadAuthRequest("商品方案无法读取，请检查作品记录")
	}
	image, err := ecommerceQualityVersion(plan.Images, req.ImageID, req.TaskID)
	if err != nil {
		return nil, err
	}
	if image.Reused {
		rawDraft = string(image.SourceDraft)
	}
	var draft EcommerceDraft
	if json.Unmarshal([]byte(rawDraft), &draft) != nil {
		return nil, BadAuthRequest("作品商品资料无法读取，请检查原轮次")
	}
	task, err := s.repo.TaskForUser(userID, req.TaskID)
	if err != nil {
		return nil, wrapEcommerceNotFound(err)
	}
	if task.ProjectID != projectID || task.Type != "canvas_image" || task.Status != model.TaskStatusSucceeded {
		return nil, BadAuthRequest("仅支持本项目已生成并保存的商品图片")
	}
	var result struct {
		Images []ecommerceQualityMedia `json:"images"`
	}
	if json.Unmarshal([]byte(task.ResultJSON), &result) != nil || req.OutputIndex >= len(result.Images) {
		return nil, BadAuthRequest("该版本没有对应的生成结果")
	}
	outputID := result.Images[req.OutputIndex].id()
	if outputID == "" {
		return nil, BadAuthRequest("生成结果缺少可核验的原图资源")
	}
	if req.SourceResourceID != "" && req.SourceResourceID != outputID {
		return nil, creationConflict("原图资源已变化，请重新读取作品版本")
	}
	source.SourceResourceID = outputID
	if req.SelectionRevision != nil {
		source.SelectionRevision = *req.SelectionRevision
	}
	if err := s.verifyEcommerceQualityDelivery(s.repo, userID, projectID, source.RoundID, image.ID, task, req.OutputIndex, outputID, req.DeliverableID, &source.SelectionRevision); err != nil {
		return nil, err
	}
	label := "待检生成图"
	if req.DeliverableID != "" {
		item, err := s.repo.EcommerceDeliverable(userID, projectID, req.DeliverableID)
		if err != nil {
			return nil, wrapEcommerceNotFound(err)
		}
		var layout EcommerceDeliveryLayout
		if item.TaskID != task.ID || item.SourceResourceID != outputID || item.ResourceID == "" || item.ResourceID == outputID ||
			json.Unmarshal([]byte(item.LayoutJSON), &layout) != nil || validateEcommerceDeliveryLayout(layout) != nil {
			return nil, BadAuthRequest("交付成品与所选版本或排版文案不一致")
		}
		outputID, label, image.Copy = item.ResourceID, "待检排版成品", layout.Copy
	} else if image.LayoutMode == "precise" {
		// The renderer inserts the approved copy only in the final composition.
		// The original generated background must have no added lettering.
		label, draft.NoText, image.Copy = "待检无字底图", true, ""
	}
	source.Inputs = []EcommerceQualityInput{{ResourceID: outputID, Role: "result", Label: label}}
	source.SkuID, source.Ratio = image.SkuID, image.Ratio
	source.RouteRun = task.RouteRun
	var submitted struct {
		ReferenceImages []ecommerceQualityMedia
		Metadata        struct {
			EcommerceSampleTaskID   string
			EcommerceSampleTextOnly bool
		}
		Config struct{ Size string }
	}
	if task.InputJSON != "" && json.Unmarshal([]byte(task.InputJSON), &submitted) != nil {
		return nil, BadAuthRequest("生成任务的参考图片记录无法核验")
	}
	if submitted.Config.Size != "" && (source.Ratio == "" || source.Ratio == "auto") {
		source.Ratio = submitted.Config.Size
	}
	source.loadProduct(draft, image)

	// A newly adopted sample must never be mistaken for the sample actually
	// used by this generation. Text-only sample guidance sends no image.
	if sampleID := submitted.Metadata.EcommerceSampleTaskID; sampleID != "" {
		sample, err := s.repo.TaskForUser(userID, sampleID)
		if err != nil {
			return nil, wrapEcommerceNotFound(err)
		}
		if sample.ProjectID != projectID || sampleID == task.ID {
			return nil, BadAuthRequest("样稿与生成任务不匹配")
		}
		if submitted.Metadata.EcommerceSampleTextOnly {
			// This generation carried the sample's approved description only.
			// It must not acquire another visual input during inspection.
			return source, nil
		}
		id, err := s.ecommerceSavedImage(sample)
		if err != nil {
			return nil, err
		}
		if !slices.ContainsFunc(submitted.ReferenceImages, func(ref ecommerceQualityMedia) bool { return ref.id() == id }) {
			return nil, BadAuthRequest("样稿与本次生成的参考图片不匹配")
		}
		source.addInput(id, "sample", "已采用样稿，仅核对风格")
	}
	return source, nil
}

type ecommerceQualityMedia struct {
	ResourceID string `json:"resourceId"`
	StorageKey string `json:"storageKey"`
}

func (m ecommerceQualityMedia) id() string {
	id := strings.TrimSpace(m.ResourceID)
	if storageID, ok := strings.CutPrefix(m.StorageKey, "resource:"); ok {
		if id != "" && id != storageID {
			return ""
		}
		return strings.TrimSpace(storageID)
	}
	return id
}

func ecommerceQualityVersion(images []model.EcommercePlanTask, imageID, taskID string) (model.EcommercePlanTask, error) {
	for _, image := range images {
		if image.ID != imageID {
			continue
		}
		if len(image.Versions) == 0 && image.TaskID == taskID {
			return image, nil
		}
		for _, version := range image.Versions {
			if version.TaskID != taskID || version.ID != taskID {
				continue
			}
			// The adopted image may have a newer saved copy edit. Other
			// versions must use their own ratio, copy and photo selection.
			if image.TaskID != taskID {
				image.TaskID, image.Ratio, image.Copy = taskID, version.Ratio, version.Copy
				image.ProductReferenceIDs = version.ProductReferenceIDs
			}
			return image, nil
		}
		break
	}
	return model.EcommercePlanTask{}, BadAuthRequest("该版本不属于指定轮次的作品，请重新选择")
}

func (source *ecommerceQualitySource) addInput(id, role, label string) {
	if id == "" {
		source.Reason = "参考图片记录不完整，请先核实本轮素材"
		return
	}
	for _, entry := range source.Inputs {
		if entry.ResourceID == id {
			if entry.Role != role {
				source.Reason = "同一图片承担了不同的核验用途，请分开选择实物、风格和成品"
			}
			return
		}
	}
	source.Inputs = append(source.Inputs, EcommerceQualityInput{ResourceID: id, Role: role, Label: label})
}

func (source *ecommerceQualitySource) loadProduct(draft EcommerceDraft, image model.EcommercePlanTask) {
	if image.Platform != "" {
		draft.Platform = image.Platform
	}
	source.Facts = map[string]any{
		"productName": draft.ProductName, "category": draft.Category, "brand": draft.Brand, "brandText": draft.BrandText,
		"description": draft.Description, "claims": draft.Claims, "materials": draft.Materials, "colors": draft.Colors,
		"specifications": draft.Specifications, "packaging": draft.Packaging, "dimensions": draft.Dimensions,
		"lockedDetails": draft.LockedDetails, "forbiddenContent": draft.ForbiddenContent, "modelNumber": draft.ModelNumber,
		"expectedQuantity": draft.ExpectedQuantity, "copy": image.Copy, "language": image.Language, "imageType": image.ImageType,
		"noText": ecommerceNoNewText(draft, image.ImageType),
	}
	// Missing SKU photos block paid analysis, but the manual decision must
	// still expire when its specification or any visible reference changes.
	var skuResourceID string
	if image.SkuID != "" || draft.ImageType == "sku" || image.ImageType == "sku" {
		matches := 0
		for _, sku := range draft.Skus {
			if sku.ID != image.SkuID || sku.ID == "" {
				continue
			}
			matches++
			skuResourceID = sku.ResourceID
			source.Facts["sku"] = map[string]any{
				"name": sku.Name, "color": sku.Color, "spec": sku.Spec, "packaging": sku.Packaging, "claims": sku.Claims,
				"price": sku.Price, "modelNumber": sku.ModelNumber, "expectedQuantity": sku.ExpectedQuantity,
			}
			if sku.ExpectedQuantity > 0 {
				source.Facts["expectedQuantity"] = sku.ExpectedQuantity
			}
			if sku.ModelNumber != "" {
				source.Facts["modelNumber"] = sku.ModelNumber
			}
		}
		if matches != 1 {
			skuResourceID = ""
			source.Reason = "作品未关联有效 SKU，请先核对商品资料"
		} else if skuResourceID == "" || !ecommerceDraftHasReference(draft.References, "sku", skuResourceID) {
			source.Reason = "请核实当前 SKU 的专属参考图和规格"
		}
	}

	var layouts []EcommerceReference
	if draft.ReferenceMode == "style" || draft.ReferenceMode == "detail" {
		layouts = ecommerceLayoutSources(draft)
	}
	roles := map[string]string{"primary": "商品实物", "detail": "商品细节", "package": "原包装", "logo": "品牌标识", "sku": "当前 SKU 实物"}
	hasProduct := false
	for _, ref := range draft.References {
		if ref.Role == "sku" {
			if ref.ResourceID != skuResourceID || skuResourceID == "" {
				continue
			}
		} else if !isEcommerceProductPhoto(ref.Role) || (image.ProductReferenceIDs != nil && !slices.Contains(image.ProductReferenceIDs, ref.ResourceID)) {
			continue
		}
		if slices.ContainsFunc(layouts, func(layout EcommerceReference) bool { return layout.ResourceID == ref.ResourceID }) {
			// A legacy layout reference can still be marked as a primary photo.
			continue
		}
		label := roles[ref.Role]
		if ref.View != "" {
			label += " · " + ref.View
		}
		source.addInput(ref.ResourceID, ref.Role, label)
		hasProduct = hasProduct || ref.Role == "primary" || ref.Role == "sku"
	}
	if !hasProduct && source.Reason == "" {
		source.Reason = "缺少商品主图或对应 SKU 实物图，无法核验商品身份"
	}
	if screen := image.ReferenceScreen; screen != nil {
		source.addInput(screen.ResourceID, "style", "该屏版式裁片")
	} else {
		matched := false
		for _, ref := range layouts {
			if image.LayoutReferenceID != "" && image.LayoutReferenceID != ref.ResourceID {
				continue
			}
			if ref.Role == "competitor" {
				source.addInput(ref.ResourceID, "competitor", "竞品参考")
			} else {
				source.addInput(ref.ResourceID, "style", "风格参考")
			}
			matched = true
		}
		if !matched && (image.LayoutReferenceID != "" || draft.ReferenceMode == "style" || draft.ReferenceMode == "detail") {
			source.Reason = "所选版本缺少对应的风格参考图"
		}
	}
}
