package app

import (
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"strings"

	"yingce/backend/internal/model"
)

// The materialized asset ID and source file resource ID are different IDs.
// Only the first, persisted output of a single image task is a valid sample.
func ecommerceSavedImageResourceID(task *model.Task) (string, error) {
	var result struct {
		Images []struct {
			ResourceID string `json:"resourceId"`
			StorageKey string `json:"storageKey"`
		} `json:"images"`
	}
	if task.Type != "canvas_image" || task.Status != model.TaskStatusSucceeded || json.Unmarshal([]byte(task.ResultJSON), &result) != nil || len(result.Images) == 0 {
		return "", BadAuthRequest("请先完成图片生成和保存")
	}
	image := result.Images[0]
	id := image.ResourceID
	if id == "" && strings.HasPrefix(image.StorageKey, "resource:") {
		id = strings.TrimPrefix(image.StorageKey, "resource:")
	}
	if id == "" {
		return "", BadAuthRequest("作品缺少原图资源")
	}
	return id, nil
}

func (s *Service) ecommerceSavedImage(task *model.Task) (string, error) {
	id, err := ecommerceSavedImageResourceID(task)
	if err != nil {
		return "", err
	}
	resource, err := s.repo.ResourceForUser(task.UserID, id)
	if err != nil || resource.Kind != "image" || resource.Status != model.ResourceStatusReady {
		return "", BadAuthRequest("作品原图不可用，请重新选择")
	}
	return id, nil
}

func (s *Service) validateEcommerceSample(userID, projectID string, plan *model.EcommercePlan) error {
	sample := plan.Sample
	trialFound := plan.TrialImageID == ""
	sourceFound := false
	for _, image := range plan.Images {
		if image.ID == plan.TrialImageID {
			trialFound = true
		}
		if sample == nil || image.ID != sample.ImageID {
			continue
		}
		if sample.GroupID != "" && image.GroupID != "" && sample.GroupID != image.GroupID {
			return BadAuthRequest("样稿不属于所选分组")
		}
		sourceFound = sample.TaskID == image.TaskID
		for _, v := range image.Versions {
			if v.TaskID == sample.TaskID {
				sourceFound = true
			}
		}
	}
	if !trialFound {
		return BadAuthRequest("试做图片不在本轮方案中")
	}
	if sample == nil {
		return nil
	}
	if !sourceFound || sample.TaskID == "" || sample.ImageID == "" || sample.ResourceID == "" || len(sample.Description) > 32000 {
		return BadAuthRequest("样稿版本无效，请重新选择")
	}
	switch sample.GroupID {
	case "", "main", "set", "detail":
	default:
		return BadAuthRequest("样稿分组无效")
	}
	task, err := s.repo.TaskForUser(userID, sample.TaskID)
	if err != nil || task.ProjectID != projectID {
		return BadAuthRequest("样稿任务不属于当前商品")
	}
	id, err := s.ecommerceSavedImage(task)
	if err != nil {
		return err
	}
	if id != sample.ResourceID {
		return BadAuthRequest("样稿原图与生成结果不一致")
	}
	return nil
}

func isEcommerceLayoutRole(role string) bool {
	return role == "style" || role == "competitor"
}

// A nil group identifies an older request. Only an explicitly selected legacy
// source, or old style/competitor entries, can participate in that compatibility path.
func ecommerceLayoutSources(draft EcommerceDraft) []EcommerceReference {
	if draft.LayoutReferences != nil {
		return draft.LayoutReferences
	}
	if draft.LayoutReferenceID != "" {
		for _, reference := range draft.References {
			if reference.ResourceID == draft.LayoutReferenceID && reference.Role != "model" && reference.Role != "logo" {
				return []EcommerceReference{reference}
			}
		}
		return nil
	}
	var sources []EcommerceReference
	for _, reference := range draft.References {
		if isEcommerceLayoutRole(reference.Role) {
			sources = append(sources, reference)
		}
	}
	return sources
}

func isEcommerceProductPhoto(role string) bool {
	return role == "primary" || role == "detail" || role == "package" || role == "logo"
}

// An omitted selection inherits this round's product photos. Other references
// (SKU, model, layout and sample) are governed by their own rules.
func validateEcommerceProductSelections(draft EcommerceDraft, image model.EcommercePlanTask) error {
	if image.ProductReferenceIDs == nil && !slices.ContainsFunc(image.Versions, func(v model.EcommerceImageVersion) bool { return v.ProductReferenceIDs != nil }) {
		return nil
	}
	if image.Reused && len(image.SourceDraft) > 0 {
		var source EcommerceDraft
		if json.Unmarshal(image.SourceDraft, &source) != nil {
			return BadAuthRequest("复用作品的商品素材快照无效")
		}
		draft = source
	}
	if len(draft.CloneOptions) > 0 || (draft.ReferenceMode != "" && draft.ReferenceMode != "product") || !slices.Contains([]string{"single", "main", "white", "set", "detail"}, draft.ImageType) {
		return BadAuthRequest("当前创作模式请沿用本轮素材")
	}
	photos := make(map[string]string)
	hasPrimary := false
	for _, ref := range draft.References {
		if isEcommerceProductPhoto(ref.Role) {
			photos[ref.ResourceID] = ref.Role
			hasPrimary = hasPrimary || ref.Role == "primary"
		}
	}
	check := func(ids []string) error {
		if ids == nil {
			return nil
		}
		if len(ids) == 0 || len(ids) > len(photos) {
			return BadAuthRequest("请选择本轮商品素材，或沿用全部素材")
		}
		seen := make(map[string]bool)
		primary := false
		for _, id := range ids {
			if id == "" || photos[id] == "" || seen[id] {
				return BadAuthRequest("所选商品素材不属于本轮或已重复")
			}
			seen[id] = true
			primary = primary || photos[id] == "primary"
		}
		if hasPrimary && !primary {
			return BadAuthRequest("请至少保留一张商品主图")
		}
		return nil
	}
	if err := check(image.ProductReferenceIDs); err != nil {
		return err
	}
	for _, version := range image.Versions {
		if err := check(version.ProductReferenceIDs); err != nil {
			return err
		}
		if image.TaskID == version.TaskID && !slices.Equal(image.ProductReferenceIDs, version.ProductReferenceIDs) {
			return BadAuthRequest("图片使用的商品素材与采用版本不一致")
		}
	}
	return nil
}

func (s *Service) validateEcommerceReferenceDraft(userID string, draft *EcommerceDraft, hasPlan bool) error {
	switch draft.ReferenceMode {
	case "", "product", "style", "detail":
	default:
		return BadAuthRequest("参考模式无效，请重新选择")
	}
	active := draft.ReferenceMode == "style" || draft.ReferenceMode == "detail"
	separated := draft.LayoutReferences != nil
	found := false
	sourceRole := ""
	hasPrimary := false
	for _, reference := range draft.References {
		if reference.Width < 0 || reference.Height < 0 {
			return BadAuthRequest("参考图片尺寸无效")
		}
		if separated && isEcommerceLayoutRole(reference.Role) {
			return BadAuthRequest("风格与竞品图片须放入独立借鉴图片列表")
		}
		hasPrimary = hasPrimary || reference.Role == "primary"
		if reference.ResourceID == draft.LayoutReferenceID {
			found = true
			sourceRole = reference.Role
		}
	}
	seen := make(map[string]bool, len(draft.LayoutReferences))
	for _, reference := range draft.LayoutReferences {
		if !isEcommerceLayoutRole(reference.Role) {
			return BadAuthRequest("借鉴图片只能使用风格或竞品用途，不能作为商品素材")
		}
		if reference.Width < 0 || reference.Height < 0 || reference.ResourceID == "" || seen[reference.ResourceID] {
			return BadAuthRequest("借鉴图片ID、尺寸无效或图片重复")
		}
		seen[reference.ResourceID] = true
		if reference.ResourceID == draft.LayoutReferenceID {
			found = true
			sourceRole = reference.Role
		}
	}
	if draft.CloneOptions["kind"] != "" {
		for _, ref := range draft.References {
			if seen[ref.ResourceID] {
				return BadAuthRequest("请将自己的商品图和复刻参考图分开选择")
			}
		}
	}
	if len(draft.ReserveReferences) > 0 {
		for _, ref := range draft.References {
			seen[ref.ResourceID] = true
		}
		for _, ref := range draft.ReserveReferences {
			if !isEcommerceProductPhoto(ref.Role) || ref.ResourceID == "" || ref.Width < 0 || ref.Height < 0 || seen[ref.ResourceID] {
				return BadAuthRequest("备用图片必须是未在本轮选用且不重复的商品素材")
			}
			seen[ref.ResourceID] = true
		}
	}
	if draft.LayoutReferenceID != "" && !found {
		if active && !separated {
			return BadAuthRequest("版式参考图必须属于本项目已添加的参考图片")
		}
		resource, err := s.repo.ResourceForUser(userID, draft.LayoutReferenceID)
		if err != nil || resource.Kind != "image" || resource.Status != model.ResourceStatusReady {
			return BadAuthRequest("版式参考图不存在或不属于当前用户")
		}
		// Removing an inactive source should not leave a dangling deletion-protection reference.
		draft.LayoutReferenceID = ""
	}
	if active && !separated && (sourceRole == "model" || sourceRole == "logo") {
		return BadAuthRequest("模特图或品牌标识不能作为版式参考来源")
	}
	if kind := draft.CloneOptions["kind"]; kind != "" {
		if !active || !separated || len(draft.LayoutReferences) == 0 || !hasPrimary {
			return BadAuthRequest("复刻需要独立的参考案例和自己的商品主图")
		}
		if !slices.Contains([]string{"overall", "layout", "style", "copy"}, draft.CloneOptions["focus"]) ||
			!slices.Contains([]string{"rewrite", "none"}, draft.CloneOptions["copyMode"]) ||
			!slices.Contains([]string{"follow", "selected"}, draft.CloneOptions["ratioMode"]) {
			return BadAuthRequest("请重新选择复刻设置")
		}
		switch kind {
		case "single":
			if draft.ReferenceMode != "style" || len(draft.LayoutReferences) != 1 || (draft.ImageType != "single" && draft.ImageType != "main") {
				return BadAuthRequest("单图复刻请选择一张参考图")
			}
		case "set":
			if draft.ReferenceMode != "style" || draft.ImageType != "set" || len(draft.LayoutReferences) != draft.Count {
				return BadAuthRequest("套图复刻须按参考图顺序逐张对应")
			}
		case "detail":
			if draft.ReferenceMode != "detail" || draft.ImageType != "detail" {
				return BadAuthRequest("详情页复刻须按长图逐屏参考")
			}
		default:
			return BadAuthRequest("复刻类型无效")
		}
	}
	if hasPlan && active {
		if len(ecommerceLayoutSources(*draft)) == 0 {
			return BadAuthRequest("参考方案缺少独立借鉴图片，请添加后重新策划")
		}
		if separated && !hasPrimary {
			return BadAuthRequest("请先上传商品主图，借鉴图片不能代替真实商品素材")
		}
	}
	return nil
}

// 单图可有多个版本。套图只在策划时按顺序分配来源，之后沿用绑定的资源。
func (draft EcommerceDraft) remakeSourceID(index int) string {
	switch draft.CloneOptions["kind"] {
	case "single":
		index = 0
	case "set":
	default:
		return ""
	}
	if index >= len(draft.LayoutReferences) {
		return ""
	}
	return draft.LayoutReferences[index].ResourceID
}

func (s *Service) validateEcommerceReferencePlan(userID string, draft EcommerceDraft, plan *model.EcommercePlan) error {
	active := draft.ReferenceMode == "style" || draft.ReferenceMode == "detail"
	if len(plan.ReferenceSummary) > 32000 {
		return BadAuthRequest("参考图分析摘要过长")
	}
	if active && strings.TrimSpace(plan.ReferenceSummary) == "" {
		return BadAuthRequest("参考方案缺少借鉴图片分析摘要，请重新策划")
	}
	sources := ecommerceLayoutSources(draft)
	references := make(map[string]int, len(sources))
	for index, reference := range sources {
		if _, duplicate := references[reference.ResourceID]; duplicate {
			return BadAuthRequest("借鉴图片不能重复")
		}
		references[reference.ResourceID] = index
	}
	detail := draft.ReferenceMode == "detail"
	previousBottom := 0.0
	groupIndex := -1
	for index, image := range plan.Images {
		if !image.Reused && image.LayoutReferenceID != draft.remakeSourceID(index) {
			return BadAuthRequest(fmt.Sprintf("第%d张作品与复刻参考图不对应", index+1))
		}
		screen := image.ReferenceScreen
		if screen == nil {
			if detail {
				return BadAuthRequest(fmt.Sprintf("第%d屏缺少详情参考分析，请重新策划", index+1))
			}
			continue
		}
		position, found := references[screen.SourceResourceID]
		// A reused result may originate from a long-image round. Its crop
		// belongs to the saved source, not to the current layout references.
		if image.Reused && !detail && !found {
			var source EcommerceDraft
			if json.Unmarshal(image.SourceDraft, &source) == nil {
				found = slices.ContainsFunc(ecommerceLayoutSources(source), func(ref EcommerceReference) bool { return ref.ResourceID == screen.SourceResourceID })
			}
		}
		if screen.SourceResourceID == "" || !found {
			return BadAuthRequest(fmt.Sprintf("第%d屏的来源与所选参考图不一致", index+1))
		}
		if screen.ScreenIndex < 1 || screen.ScreenIndex > 30 || (detail && screen.ScreenIndex != index+1) {
			return BadAuthRequest("详情参考屏次必须从1开始按顺序排列")
		}
		if math.IsNaN(screen.Top) || math.IsNaN(screen.Bottom) || math.IsInf(screen.Top, 0) || math.IsInf(screen.Bottom, 0) || screen.Top < 0 || screen.Bottom > 1 || screen.Top >= screen.Bottom {
			return BadAuthRequest(fmt.Sprintf("第%d屏的参考范围无效，应满足0≤top<bottom≤1", index+1))
		}
		if strings.TrimSpace(screen.Content) == "" || strings.TrimSpace(screen.Layout) == "" || strings.TrimSpace(screen.Visual) == "" {
			return BadAuthRequest(fmt.Sprintf("第%d屏缺少内容、排版或画面分析", index+1))
		}
		if len(screen.Content)+len(screen.Layout)+len(screen.Visual)+len(screen.SourceCopy) > 32000 {
			return BadAuthRequest(fmt.Sprintf("第%d屏的参考分析过长", index+1))
		}
		if detail {
			if position != groupIndex {
				if position != groupIndex+1 || (groupIndex >= 0 && math.Abs(previousBottom-1) > 0.010000001) {
					return BadAuthRequest("详情屏须按借鉴图片顺序完整分组，不能遗漏、交错或倒序")
				}
				groupIndex = position
				previousBottom = 0
			}
			// Small model rounding differences are acceptable; omitted or reordered sections are not.
			if math.Abs(screen.Top-previousBottom) > 0.010000001 || screen.Bottom <= previousBottom {
				return BadAuthRequest("详情参考范围须按原图从上到下连续覆盖，不能缺屏、重叠或倒序")
			}
			previousBottom = screen.Bottom
		}
		if screen.ResourceID != "" {
			resource, err := s.repo.ResourceForUser(userID, screen.ResourceID)
			if err != nil || resource.Kind != "image" || resource.Status != model.ResourceStatusReady {
				return BadAuthRequest(fmt.Sprintf("第%d屏的裁剪图片不存在或不属于当前用户", index+1))
			}
		}
	}
	if detail && (groupIndex != len(sources)-1 || groupIndex < 0 || math.Abs(previousBottom-1) > 0.010000001) {
		return BadAuthRequest("详情参考须完整覆盖每张借鉴图片及其底部，请重新策划")
	}
	return nil
}
