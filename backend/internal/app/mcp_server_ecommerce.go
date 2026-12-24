package app

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const mcpEcommercePageSize = 20

// Never return serialized drafts, task payloads or the original media links.
// The projection below is also used when a merchant pastes text into a field.
var mcpEcommerceCredential = regexp.MustCompile(`(?i)\b(?:wsyh_mcp_|yc_mcp_|sk-|rk-|pk-)[a-z0-9_-]{12,}|\bbearer\s+\S+|(?:api[_ -]?key|token|cookie|password|secret|密钥|令牌|密码)\s*[:：=]\s*\S+|(?:blob:|/api/resources/)\S+`)

func mcpEcommercePrivateText(value string) bool {
	return agentMemoryRecallURL.MatchString(value) || mcpEcommerceCredential.MatchString(value)
}

func mcpEcommerceText(value string) string {
	value = agentMemoryRecallURL.ReplaceAllString(value, "[链接已隐藏]")
	return truncateRunes(mcpEcommerceCredential.ReplaceAllString(value, "[已隐藏]"), 1200)
}

func (s *Service) mcpEcommerceTool(ctx context.Context, p *MCPAccessPrincipal, name string, args map[string]any) (any, error) {
	if !p.HasScope("ecommerce") || len(p.CanvasIDs) > 0 {
		return nil, Forbidden("当前授权不能读取电商项目")
	}
	features, err := s.FeatureAvailability()
	if err != nil {
		return nil, err
	}
	if !features.EcommerceEnabled {
		return nil, Forbidden("电商功能暂未开放")
	}
	repo := s.repo.WithContext(ctx)
	page := max(1, mcpInt(args, "page"))
	if name == "ecommerce_project_list" {
		rows, err := repo.MCPEcommerceProjects(p.UserID, page, mcpEcommercePageSize)
		if err != nil {
			return nil, err
		}
		items := make([]map[string]any, 0, len(rows))
		for _, row := range rows[:min(len(rows), mcpEcommercePageSize)] {
			items = append(items, map[string]any{"projectId": row.ID, "name": mcpEcommerceText(row.Name), "status": row.Status, "revision": row.Revision, "updatedAt": row.UpdatedAt})
		}
		return map[string]any{"items": items, "page": page, "hasMore": len(rows) > mcpEcommercePageSize}, nil
	}
	id := strings.TrimSpace(stringValue(args["projectId"]))
	if name == "ecommerce_script_read" {
		if !features.EcommerceVideoEnabled {
			return nil, Forbidden("商品视频暂未开放")
		}
		snapshot, err := s.EcommerceMCPScript(p.UserID, id)
		if err != nil {
			return nil, err
		}
		return map[string]any{"projectId": id, "shared": len(snapshot.Shots) > 0, "sharedAt": snapshot.SharedAt, "shots": snapshot.Shots}, nil
	}
	project, err := repo.EcommerceProject(p.UserID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("电商项目不存在")
	}
	if err != nil {
		return nil, err
	}
	result := map[string]any{"projectId": id, "name": mcpEcommerceText(project.Name), "revision": project.Revision}
	switch name {
	case "ecommerce_product_read":
		var draft EcommerceDraft
		if err := json.Unmarshal([]byte(project.DraftJSON), &draft); err != nil {
			return nil, err
		}
		product := map[string]string{"productName": draft.ProductName, "brand": draft.Brand, "category": draft.Category,
			"description": draft.Description, "claims": draft.Claims, "materials": draft.Materials, "colors": draft.Colors,
			"specifications": draft.Specifications, "dimensions": draft.Dimensions, "packaging": draft.Packaging,
			"audience": draft.Audience, "scene": draft.Scene, "platform": draft.Platform, "region": draft.Region, "language": draft.Language}
		for key, value := range product {
			product[key] = mcpEcommerceText(value)
		}
		result["product"] = product
		result["skuCount"] = len(draft.Skus)
		result["referenceCount"] = len(draft.References)
	case "ecommerce_plan_read":
		var plan model.EcommercePlan
		if err := json.Unmarshal([]byte(project.PlanJSON), &plan); err != nil {
			return nil, err
		}
		facts := []string{}
		for _, fact := range plan.ConfirmedFacts[:min(30, len(plan.ConfirmedFacts))] {
			facts = append(facts, mcpEcommerceText(fact))
		}
		images := make([]map[string]string, 0, len(plan.Images))
		for _, img := range plan.Images {
			images = append(images, map[string]string{"id": mcpEcommerceText(img.ID), "imageType": mcpEcommerceText(img.ImageType),
				"goal": mcpEcommerceText(img.Goal), "theme": mcpEcommerceText(img.Theme), "composition": mcpEcommerceText(img.Composition),
				"mainVisual": mcpEcommerceText(img.MainVisual), "copy": mcpEcommerceText(img.Copy), "ratio": mcpEcommerceText(img.Ratio)})
		}
		result["productSummary"] = mcpEcommerceText(plan.ProductSummary)
		result["confirmedFacts"] = facts
		result["visualStrategy"] = mcpEcommerceText(plan.VisualStrategy)
		result["images"] = images
	case "ecommerce_results_list":
		return mcpEcommerceResults(repo, p, id, page, features.EcommerceVideoEnabled)
	default:
		return nil, BadAuthRequest("未知电商工具")
	}
	return result, nil
}

func mcpEcommerceResults(repo *repository.Repository, p *MCPAccessPrincipal, id string, page int, video bool) (any, error) {
	kinds := []string{"canvas_image"}
	if video {
		kinds = append(kinds, "canvas_video", "canvas_audio")
	}
	rows, err := repo.MCPEcommerceResults(p.UserID, id, kinds, page, mcpEcommercePageSize)
	if err != nil {
		return nil, err
	}
	hasMore := len(rows) > mcpEcommercePageSize
	rows = rows[:min(len(rows), mcpEcommercePageSize)]
	items := make([]map[string]any, 0, len(rows))
	resourceIDs := make([]string, len(rows))
	for i, task := range rows {
		items = append(items, map[string]any{"taskId": task.ID, "kind": strings.TrimPrefix(task.Type, "canvas_"), "updatedAt": task.UpdatedAt})
		if p.HasScope("resources") {
			resourceIDs[i], _ = taskOutputResource(task.ResultJSON, task.Type)
		}
	}
	if p.HasScope("resources") && len(rows) > 0 {
		resources, err := repo.EcommerceDownloadResources(p.UserID, resourceIDs)
		if err != nil {
			return nil, err
		}
		for i, id := range resourceIDs {
			if resource := resources[id]; id != "" && resource != nil && resource.Status == model.ResourceStatusReady {
				items[i]["resourceId"] = resource.ID
			}
		}
	}
	return map[string]any{"projectId": id, "items": items, "page": page, "hasMore": hasMore}, nil
}
