package canvas

import (
	"encoding/json"
	"net/url"
	"regexp"
	"strings"
	"time"
	"yingce/backend/internal/assets"
	"yingce/backend/internal/kernel"
)

func (s *Service) UserAssetsByIDs(userID string, ids []string) ([]json.RawMessage, error) {
	if len(ids) > 100 {
		return nil, kernel.BadAuthRequest("每次最多读取 100 个素材")
	}
	unique := make([]string, 0, len(ids))
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || len(id) > 80 {
			return nil, kernel.BadAuthRequest("素材 ID 无效")
		}
		if !seen[id] {
			seen[id] = true
			unique = append(unique, id)
		}
	}
	assets, err := s.repo.AssetsForUserIDs(userID, unique)
	if err != nil {
		return nil, err
	}
	result := make([]json.RawMessage, 0, len(assets))
	for _, asset := range assets {
		if payload := ClientAssetPayload(asset); len(payload) > 0 {
			result = append(result, payload)
		}
	}
	return result, nil
}

type CanvasLibrarySummary struct {
	ID              string           `json:"id"`
	ProjectID       string           `json:"projectId,omitempty"`
	Title           string           `json:"title"`
	Revision        int64            `json:"revision"`
	Purpose         string           `json:"purpose,omitempty"`
	CreatedAt       time.Time        `json:"createdAt"`
	UpdatedAt       time.Time        `json:"updatedAt"`
	NodeCount       int              `json:"nodeCount"`
	ConnectionCount int              `json:"-"`
	PreviewNodes    []map[string]any `json:"previewNodes"`
}

type CanvasLibraryPage struct {
	Projects []CanvasLibrarySummary `json:"projects"`
	Page     int                    `json:"page"`
	PageSize int                    `json:"pageSize"`
	Total    int64                  `json:"total"`
	HasMore  bool                   `json:"hasMore"`
}

func (s *Service) UserCanvasProjectsPage(userID string, page int, pageSize int, projectID string, search string, sort string, excludePurpose string) (CanvasLibraryPage, error) {
	if excludePurpose != "" && excludePurpose != "tutorial" {
		return CanvasLibraryPage{}, kernel.BadAuthRequest("excludePurpose 仅支持 tutorial")
	}
	if page < 1 {
		page = 1
	}
	if page > 1000000 {
		return CanvasLibraryPage{}, kernel.BadAuthRequest("页码超出范围")
	}
	if pageSize < 1 {
		pageSize = 40
	}
	if pageSize > 50 {
		pageSize = 50
	}
	projects, total, err := s.repo.UserCanvasProjectsPage(userID, page, pageSize, projectID, search, sort, excludePurpose)
	if err != nil {
		return CanvasLibraryPage{}, err
	}
	result := CanvasLibraryPage{Projects: make([]CanvasLibrarySummary, 0, len(projects)), Page: page, PageSize: pageSize, Total: total, HasMore: int64(page)*int64(pageSize) < total}
	for _, project := range projects {
		var document struct {
			Nodes       []map[string]any  `json:"nodes"`
			Connections []json.RawMessage `json:"connections"`
			Purpose     string            `json:"purpose"`
		}
		if err := json.Unmarshal([]byte(project.PayloadJSON), &document); err != nil {
			return CanvasLibraryPage{}, err
		}
		preview := canvasLibraryPreviewNodes(document.Nodes)
		result.Projects = append(result.Projects, CanvasLibrarySummary{ID: project.ID, ProjectID: project.ProjectID, Title: project.Title, Revision: project.Revision, Purpose: document.Purpose, CreatedAt: project.CreatedAt, UpdatedAt: project.UpdatedAt, NodeCount: len(document.Nodes), ConnectionCount: len(document.Connections), PreviewNodes: preview})
	}
	return result, nil
}

func canvasLibraryPreviewNodes(nodes []map[string]any) []map[string]any {
	const limit = 4
	fallback := make([]map[string]any, 0, limit)
	var images []map[string]any
	for _, node := range nodes {
		if node["type"] != "image" && node["type"] != "video" {
			continue
		}
		original, _ := node["metadata"].(map[string]any)
		var metadata map[string]any
		if node["type"] == "image" {
			metadata = canvasImagePreviewMetadata(original)
		}
		usableImage := metadata != nil
		if !usableImage {
			if len(fallback) == limit {
				continue
			}
			metadata = map[string]any{}
			if key, ok := original["storageKey"].(string); ok && len(key) <= 512 {
				metadata["storageKey"] = key
			}
		}
		item := canvasLibraryPreviewNode(node, metadata)
		if len(fallback) < limit {
			fallback = append(fallback, item)
		}
		if usableImage {
			images = append(images, item)
			if len(images) == limit {
				return images
			}
		}
	}
	// 无图时保留原来的前四个媒体节点；有图时仍由原来的视频补足拼图。
	if len(images) == 0 {
		return fallback
	}
	for _, item := range fallback {
		if item["type"] == "video" && len(images) < limit {
			images = append(images, item)
		}
	}
	return images
}

func canvasLibraryPreviewNode(node, metadata map[string]any) map[string]any {
	item := map[string]any{"position": map[string]int{"x": 0, "y": 0}, "metadata": metadata}
	for _, key := range []string{"id", "type", "title"} {
		if value, ok := node[key].(string); ok {
			runes := []rune(value)
			item[key] = string(runes[:min(len(runes), 256)])
		}
	}
	for _, key := range []string{"width", "height"} {
		if value, ok := node[key].(float64); ok {
			item[key] = value
		}
	}
	return item
}

var (
	canvasBareResourceID  = regexp.MustCompile(`^[0-9a-fA-F]{32}$`)
	canvasSharedImagePath = regexp.MustCompile(`^/api/public/canvas-shares/[A-Za-z0-9_-]{32,128}/resources/[A-Za-z0-9_-]{1,80}/file$`)
)

// 摘要只返回一个可展示的资源标识或受信预览地址，不透传节点正文和临时签名。
func canvasImagePreviewMetadata(metadata map[string]any) map[string]any {
	key, _ := metadata["storageKey"].(string)
	if len(key) <= 512 {
		key = strings.TrimSpace(key)
		if canvasBareResourceID.MatchString(key) || (strings.HasPrefix(key, "resource:") && assets.ResourceID(key) != "") {
			return map[string]any{"storageKey": key}
		}
	}
	for _, field := range []string{"previewContent", "content"} {
		value, _ := metadata[field].(string)
		if value == "" || len(value) > 2048 {
			continue
		}
		value = strings.TrimSpace(value)
		if strings.HasPrefix(value, "/api/") || strings.HasPrefix(value, "resource:") {
			if id := assets.ResourceID(value); id != "" {
				return map[string]any{"storageKey": "resource:" + id}
			}
			if canvasSharedImagePath.MatchString(value) {
				return map[string]any{"previewContent": value + "?variant=thumbnail"}
			}
			continue
		}
		if !strings.HasPrefix(value, "https://") {
			continue
		}
		if preview := publicLibTVMediaURL(value, false); preview != "" {
			return map[string]any{"previewContent": preview}
		}
		if u, err := url.Parse(value); err == nil && u.Scheme == "https" && strings.EqualFold(u.Host, "files.tapnow.media") && u.User == nil && u.RawQuery == "" && u.Fragment == "" {
			return map[string]any{"previewContent": u.String()}
		}
	}
	return nil
}
