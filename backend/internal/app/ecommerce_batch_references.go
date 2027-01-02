package app

import (
	"slices"
	"strings"
	"unicode/utf16"

	"yingce/backend/internal/model"
)

// 与工作台 commerceImageGroup 对齐。套图里的细节特写仍属于套图。
func ecommerceBatchImageGroup(draft EcommerceDraft, image model.EcommercePlanTask, index int) string {
	if image.GroupID != "" {
		return image.GroupID
	}
	if image.ImageType == "main" || image.ImageType == "white" {
		return "main"
	}
	if draft.ImageType == "set" {
		if index == 0 && image.ImageType == "set" {
			return "main"
		}
		return "set"
	}
	if purpose := draft.TypeOptions["purpose"]; image.ImageType == "single" && (purpose == "" || purpose == "商品主图") {
		return "main"
	}
	return image.ImageType
}

// 样稿可来自该图位的已保存旧版本。是否允许延续取决于原图位和目标图位，
// 不能因模型剩余图片容量不足改成文字描述就跳过款式及语言校验。
func validateEcommerceSampleTarget(draft EcommerceDraft, plan model.EcommercePlan, index int, req WorkbenchTaskInput) error {
	if req.EcommerceSampleTaskID == "" {
		if req.EcommerceSampleTextOnly {
			return BadAuthRequest("样稿描述缺少来源任务")
		}
		return nil
	}
	sample := plan.Sample
	if sample == nil || sample.TaskID != req.EcommerceSampleTaskID || sample.ResourceID == "" || index < 0 || index >= len(plan.Images) {
		return BadAuthRequest("样稿已更换，请重新确认")
	}
	target := plan.Images[index]
	sourceIndex := slices.IndexFunc(plan.Images, func(other model.EcommercePlanTask) bool { return other.ID == sample.ImageID })
	if sourceIndex < 0 || sourceIndex == index {
		return BadAuthRequest("样稿与目标图位不符")
	}
	source := plan.Images[sourceIndex]
	if source.SkuID != target.SkuID || (draft.ImageType == "sku" && source.SkuID == "") {
		return BadAuthRequest("不能跨 SKU 引用其他款式的样稿")
	}
	if source.Language == "" || source.Language != target.Language || (draft.Language != "" && target.Language != draft.Language) {
		return BadAuthRequest("不能跨语言引用其他版本的样稿")
	}
	if sample.GroupID != "" && (source.GroupID != sample.GroupID || target.GroupID != sample.GroupID) {
		return BadAuthRequest("样稿与本轮制作分组不符")
	}
	if req.EcommerceSampleTextOnly {
		// 与浏览器按 UTF-16 单元截取的 1200 字描述保持一致。
		units := utf16.Encode([]rune(strings.TrimSpace(sample.Description)))
		if len(units) == 0 || !strings.Contains(req.Prompt, string(utf16.Decode(units[:min(1200, len(units))]))) {
			return BadAuthRequest("样稿描述已更新，请重新确认")
		}
		for _, ref := range req.References {
			if ref.ResourceID == sample.ResourceID {
				return BadAuthRequest("仅延续样稿描述时不能同时提交样稿图")
			}
		}
	}
	return nil
}

// 提示词用序号区分实物、人物、版式和样稿。按已保存的图位重建完整顺序，
// 避免同一用户的其他商品、备用图或不同 SKU 通过普通素材归属检查混入。
func validateEcommerceBatchReferences(draft EcommerceDraft, plan model.EcommercePlan, image model.EcommercePlanTask, req WorkbenchTaskInput) error {
	expected, err := expectedEcommerceBatchReferences(draft, plan, image, req)
	if err != nil {
		return err
	}
	actual := make([]string, 0, len(req.References))
	for _, ref := range req.References {
		actual = append(actual, ref.ResourceID)
	}
	if !slices.Equal(expected, actual) {
		return BadAuthRequest("商品、SKU、参考图或顺序与本轮方案不符，请重新核对")
	}
	return nil
}

// Agent and workbench must use the same ordered product references. A model
// cannot insert a different SKU image by supplying a valid personal resource.
func expectedEcommerceBatchReferences(draft EcommerceDraft, plan model.EcommercePlan, image model.EcommercePlanTask, req WorkbenchTaskInput) ([]string, error) {
	index := slices.IndexFunc(plan.Images, func(entry model.EcommercePlanTask) bool { return entry.ID == image.ID })
	if index < 0 || image.ID == "" || image.Reused {
		return nil, BadAuthRequest("请选择本轮待制作的图片")
	}
	if err := validateEcommerceProductSelections(draft, image); err != nil {
		return nil, err
	}
	actual := make([]string, 0, len(req.References))
	for _, ref := range req.References {
		if ref.Kind != "image" || (ref.Role != "" && ref.Role != "reference") || ref.SlotKey != "" || strings.TrimSpace(ref.ResourceID) == "" || slices.Contains(actual, ref.ResourceID) {
			return nil, BadAuthRequest("批量制作仅能引用本图位的有效图片，请检查重复或无效的素材")
		}
		actual = append(actual, ref.ResourceID)
	}
	var skuPhoto string
	if image.SkuID != "" || draft.ImageType == "sku" {
		sku := slices.IndexFunc(draft.Skus, func(s EcommerceSku) bool { return s.ID == image.SkuID })
		if image.SkuID == "" || sku < 0 {
			return nil, BadAuthRequest("当前图片未绑定有效 SKU，请重新核对方案")
		}
		skuPhoto = draft.Skus[sku].ResourceID
		if skuPhoto != "" && !ecommerceDraftHasReference(draft.References, "sku", skuPhoto) {
			return nil, BadAuthRequest("当前 SKU 的专用参考图已变化")
		}
	}
	for _, group := range draft.ProductionGroups {
		if group.ID == image.GroupID {
			draft = group.draft(draft)
			break
		}
	}
	// 工作台按镜头决定是否带入已启用的模特组。禁止用模特图替代实物。
	withModels := draft.ModelEnabled && ecommercePeopleAllowed(draft) && !ecommerceHandsOnly(draft) &&
		slices.ContainsFunc(draft.References, func(ref EcommerceReference) bool {
			return ref.Role == "model" && slices.Contains(actual, ref.ResourceID)
		})
	expected := make([]string, 0, len(draft.References)+2)
	hasProduct := false
	for _, ref := range draft.References {
		switch {
		case isEcommerceProductPhoto(ref.Role):
			if image.ProductReferenceIDs != nil && !slices.Contains(image.ProductReferenceIDs, ref.ResourceID) {
				continue
			}
			hasProduct = hasProduct || ref.Role != "logo"
		case ref.Role == "sku" && skuPhoto != "" && ref.ResourceID == skuPhoto:
			hasProduct = true
		case ref.Role == "model" && withModels:
		default:
			continue
		}
		expected = append(expected, ref.ResourceID)
	}
	if !hasProduct {
		return nil, BadAuthRequest("请为当前图位选择商品实物图或对应的 SKU 参考图")
	}
	if draft.ReferenceMode == "detail" {
		screen := image.ReferenceScreen
		if screen == nil || screen.ScreenIndex != index+1 || screen.ResourceID == "" || !slices.ContainsFunc(ecommerceLayoutSources(draft), func(ref EcommerceReference) bool {
			return ref.ResourceID == screen.SourceResourceID
		}) {
			return nil, BadAuthRequest("请先为本屏准备对应的详情参考裁片")
		}
		expected = append(expected, screen.ResourceID)
	} else if draft.CloneOptions != nil {
		if image.LayoutReferenceID == "" || image.LayoutReferenceID != draft.remakeSourceID(index) {
			return nil, BadAuthRequest("当前图位与复刻模板不对应")
		}
		expected = append(expected, image.LayoutReferenceID)
	} else if draft.ReferenceMode == "style" {
		sources := draft.LayoutReferences
		if sources == nil {
			sources = draft.References
		}
		for _, ref := range sources {
			if isEcommerceLayoutRole(ref.Role) {
				expected = append(expected, ref.ResourceID)
			}
		}
	}
	if err := validateEcommerceSampleTarget(draft, plan, index, req); err != nil {
		return nil, err
	}
	if req.EcommerceSampleTaskID != "" && !req.EcommerceSampleTextOnly && !slices.Contains(expected, plan.Sample.ResourceID) {
		expected = append(expected, plan.Sample.ResourceID)
	}
	return expected, nil
}
