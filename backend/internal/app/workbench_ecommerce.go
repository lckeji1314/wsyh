package app

import (
	"encoding/json"
	"errors"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

type EcommerceVideoMedia struct {
	ResourceID string `json:"resourceId"`
	Name       string `json:"name"`
	Source     string `json:"source"`
	TaskID     string `json:"taskId,omitempty"`
	SkuID      string `json:"skuId,omitempty"`
}

type EcommerceVideoSKU struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Claims     string `json:"claims"`
	ResourceID string `json:"resourceId,omitempty"`
}

type EcommerceVideoContext struct {
	ProjectID     string                `json:"projectId"`
	Revision      int64                 `json:"revision"`
	ActiveRoundID string                `json:"activeRoundId"`
	ProductName   string                `json:"productName"`
	Platform      string                `json:"platform"`
	Language      string                `json:"language"`
	Claims        string                `json:"claims"`
	SKUs          []EcommerceVideoSKU   `json:"skus"`
	Media         []EcommerceVideoMedia `json:"media"`
}

// Only the saved draft supplies product facts; AI plan inferences are not accepted claims.
func (s *Service) EcommerceVideoContext(userID, projectID string) (*EcommerceVideoContext, error) {
	projectID = strings.TrimSpace(projectID)
	if projectID == "" {
		return nil, BadAuthRequest("请选择商品项目")
	}
	project, err := s.repo.EcommerceProject(userID, projectID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("电商项目不存在")
	}
	if err != nil {
		return nil, err
	}
	if err := s.RequireFeature(FeatureEcommerce); err != nil {
		return nil, err
	}
	if err := s.RequireFeature(FeatureEcommerceVideo); err != nil {
		return nil, err
	}
	var draft EcommerceDraft
	if err := json.Unmarshal([]byte(project.DraftJSON), &draft); err != nil {
		return nil, BadAuthRequest("商品草稿无法读取，请重新保存商品信息")
	}
	var plan model.EcommercePlan
	if raw := strings.TrimSpace(project.PlanJSON); raw != "" && raw != "null" {
		if err := json.Unmarshal([]byte(raw), &plan); err != nil {
			return nil, BadAuthRequest("当前轮作品无法读取，请重新保存商品项目")
		}
	}
	result := &EcommerceVideoContext{ProjectID: project.ID, Revision: project.Revision, ActiveRoundID: project.ActiveRoundID, ProductName: draft.ProductName, Platform: draft.Platform, Language: draft.Language, Claims: draft.Claims, SKUs: []EcommerceVideoSKU{}, Media: []EcommerceVideoMedia{}}
	candidates := []EcommerceVideoMedia{}
	skuByResource := make(map[string]string, len(draft.Skus))
	for _, sku := range draft.Skus {
		if sku.ResourceID != "" {
			skuByResource[sku.ResourceID] = sku.ID
		}
	}
	for _, ref := range draft.References {
		if ref.Role == "style" || ref.Role == "competitor" {
			continue
		}
		name := strings.TrimSpace(ref.Name)
		if name == "" {
			name = "商品原图"
		}
		candidates = append(candidates, EcommerceVideoMedia{ResourceID: ref.ResourceID, Name: name, Source: "original", SkuID: skuByResource[ref.ResourceID]})
	}
	for _, sku := range draft.Skus {
		result.SKUs = append(result.SKUs, EcommerceVideoSKU{ID: sku.ID, Name: sku.Name, Claims: sku.Claims, ResourceID: sku.ResourceID})
		if sku.ResourceID != "" {
			candidates = append(candidates, EcommerceVideoMedia{ResourceID: sku.ResourceID, Name: sku.Name, Source: "original", SkuID: sku.ID})
		}
	}
	taskIDs := make([]string, 0, len(plan.Images))
	for _, image := range plan.Images {
		if image.TaskID != "" {
			taskIDs = append(taskIDs, image.TaskID)
		}
	}
	tasks, err := s.repo.EcommerceVideoImageTasks(userID, projectID, taskIDs)
	if err != nil {
		return nil, err
	}
	tasksByID := make(map[string]model.Task, len(tasks))
	for _, task := range tasks {
		tasksByID[task.ID] = task
	}
	for _, image := range plan.Images {
		task, ok := tasksByID[image.TaskID]
		if !ok {
			continue
		}
		var output struct {
			Images []struct {
				ResourceID string `json:"resourceId"`
				StorageKey string `json:"storageKey"`
			} `json:"images"`
		}
		if json.Unmarshal([]byte(task.ResultJSON), &output) != nil {
			continue
		}
		for _, generated := range output.Images {
			id := strings.TrimSpace(generated.ResourceID)
			if id == "" && strings.HasPrefix(generated.StorageKey, "resource:") {
				id = strings.TrimPrefix(generated.StorageKey, "resource:")
			}
			name := firstNonEmpty(image.Goal, image.Theme, "本轮生成图")
			candidates = append(candidates, EcommerceVideoMedia{ResourceID: id, Name: name, Source: "generated", TaskID: task.ID, SkuID: image.SkuID})
		}
	}
	resourceIDs := make([]string, 0, len(candidates))
	for _, item := range candidates {
		if item.ResourceID != "" {
			resourceIDs = append(resourceIDs, item.ResourceID)
		}
	}
	resources, err := s.repo.ResourcesForUserIDs(userID, resourceIDs)
	if err != nil {
		return nil, err
	}
	available := make(map[string]bool, len(resources))
	for _, resource := range resources {
		available[resource.ID] = resource.Kind == "image" && resource.Status == model.ResourceStatusReady
	}
	seen := make(map[string]bool)
	for _, item := range candidates {
		if !available[item.ResourceID] || seen[item.ResourceID] {
			continue
		}
		seen[item.ResourceID] = true
		result.Media = append(result.Media, item)
	}
	for index := range result.SKUs {
		if !available[result.SKUs[index].ResourceID] {
			result.SKUs[index].ResourceID = ""
		}
	}
	return result, nil
}
