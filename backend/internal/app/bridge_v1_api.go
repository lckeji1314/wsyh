package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"path"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
)

// BridgeCreateCanvasRequest 创建新在线画布的设备 API 请求。
type BridgeCreateCanvasRequest struct {
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
}

// BridgeGetCanvasOptions 控制画布读取粒度：summary（默认省 token）、full（全量内容）或单节点精准读取。
type BridgeGetCanvasOptions struct {
	Mode   string
	NodeID string
}

// BridgeDramaActionRequest 控制短剧项目启停或失败重试。
type BridgeDramaActionRequest struct {
	Action         string             `json:"action"` // start | pause | retry
	Scope          bridgeDramaScope   `json:"scope,omitempty"`
	IdempotencyKey string             `json:"idempotencyKey"`
	MaxCredits     bridgeDramaCredits `json:"maxCredits,omitempty"`
}

func (s *Service) requireActiveBridgeDevice(device *model.BridgeDevice) error {
	if err := s.requireLocalBridgeEnabled(); err != nil {
		return err
	}
	if device == nil || device.Status != "active" {
		return kernel.Unauthorized("设备未授权")
	}
	return nil
}

// BridgeListCanvasesWithQuery 支持搜索与分页列出当前账号在线画布。
func (s *Service) BridgeListCanvasesWithQuery(device *model.BridgeDevice, page, limit int, search string) (map[string]any, error) {
	if err := s.requireActiveBridgeDevice(device); err != nil {
		return nil, err
	}
	if page <= 0 {
		page = 1
	}
	if limit <= 0 || limit > 50 {
		limit = 20
	}
	result, err := s.UserCanvasProjectsPage(device.UserID, page, limit, "", strings.TrimSpace(search), "updated", "tutorial")
	if err != nil {
		return nil, err
	}
	out := make([]BridgeMCPCanvasSummary, 0, len(result.Projects))
	for _, item := range result.Projects {
		title := item.Title
		if title == "" {
			title = item.ID
		}
		out = append(out, BridgeMCPCanvasSummary{
			ID:        item.ID,
			Title:     title,
			Revision:  item.Revision,
			NodeCount: item.NodeCount,
			UpdatedAt: item.UpdatedAt.UTC().Format("2006-01-02T15:04:05Z"),
		})
	}
	return map[string]any{
		"canvases": out,
		"page":     result.Page,
		"pageSize": result.PageSize,
		"total":    result.Total,
	}, nil
}

// BridgeCreateCanvas 为当前绑定账号新建一块空白画布。
func (s *Service) BridgeCreateCanvas(device *model.BridgeDevice, req BridgeCreateCanvasRequest) (map[string]any, error) {
	if err := s.requireActiveBridgeDevice(device); err != nil {
		return nil, err
	}
	title := sanitizeBridgeText(req.Title, 120, "未命名画布")
	id := "canvas_" + newID()
	now := time.Now().UTC().Format(time.RFC3339)
	doc := map[string]any{
		"id":          id,
		"name":        title,
		"title":       title,
		"description": sanitizeBridgeText(req.Description, 500, ""),
		"revision":    0,
		"nodes":       []any{},
		"connections": []any{},
		"createdAt":   now,
		"updatedAt":   now,
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		return nil, err
	}
	if _, err := s.UpsertUserCanvasProject(device.UserID, raw); err != nil {
		return nil, err
	}
	row, err := s.repo.CanvasProjectForUser(device.UserID, id)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"id":        row.ID,
		"title":     title,
		"revision":  row.Revision,
		"nodeCount": 0,
		"updatedAt": row.UpdatedAt.UTC().Format(time.RFC3339),
	}, nil
}

// BridgeGetCanvasWithOptions 按摘要、全量或单节点模式读取画布内容。
func (s *Service) BridgeGetCanvasWithOptions(device *model.BridgeDevice, canvasID string, opts BridgeGetCanvasOptions) (map[string]any, error) {
	return s.bridgeReadCanvas(device, canvasID, opts, 120, 200)
}

func (s *Service) bridgeReadCanvas(device *model.BridgeDevice, canvasID string, opts BridgeGetCanvasOptions, nodeLimit, edgeLimit int) (map[string]any, error) {
	if err := s.requireActiveBridgeDevice(device); err != nil {
		return nil, err
	}
	row, err := s.repo.CanvasProjectForUser(device.UserID, strings.TrimSpace(canvasID))
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("画布不存在或无权访问")
	}
	if err != nil {
		return nil, err
	}
	var doc struct {
		Name        string           `json:"name"`
		Title       string           `json:"title"`
		Description string           `json:"description"`
		Nodes       []map[string]any `json:"nodes"`
		Connections []map[string]any `json:"connections"`
	}
	if err := json.Unmarshal([]byte(row.PayloadJSON), &doc); err != nil {
		return nil, kernel.BadAuthRequest("画布内容无法解析")
	}
	title := firstNonEmpty(row.Title, doc.Title, doc.Name, row.ID)
	if nodeID := strings.TrimSpace(opts.NodeID); nodeID != "" {
		node := cloudAgentNodeByID(doc.Nodes, nodeID)
		if node == nil {
			return nil, kernel.NotFound("画布中不存在该节点: " + nodeID)
		}
		return map[string]any{
			"canvasId": row.ID,
			"title":    title,
			"revision": row.Revision,
			"node":     bridgeCanvasNodeView(node, true),
		}, nil
	}

	mode := "summary"
	if strings.EqualFold(strings.TrimSpace(opts.Mode), "full") {
		mode, nodeLimit, edgeLimit = "full", len(doc.Nodes), len(doc.Connections)
	}
	nodes := doc.Nodes[:min(len(doc.Nodes), nodeLimit)]
	for i, node := range nodes {
		nodes[i] = bridgeCanvasNodeView(node, mode == "full")
	}
	return map[string]any{
		"id":                   row.ID,
		"mode":                 mode,
		"title":                title,
		"description":          doc.Description,
		"revision":             row.Revision,
		"nodeCount":            len(doc.Nodes),
		"connectionCount":      len(doc.Connections),
		"truncatedNodes":       len(doc.Nodes) > nodeLimit,
		"truncatedConnections": len(doc.Connections) > edgeLimit,
		"nodes":                nodes,
		"connections":          doc.Connections[:min(len(doc.Connections), edgeLimit)],
		"updatedAt":            row.UpdatedAt.UTC().Format(time.RFC3339),
	}, nil
}

// 仅在读出的副本上投影 CLI 字段。媒体节点的正文是提示词，不能把产物 URL 当成提示词。
func bridgeCanvasNodeView(node map[string]any, full bool) map[string]any {
	meta, _ := node["metadata"].(map[string]any)
	content, ok := meta["content"].(string)
	if !ok {
		content, _ = node["content"].(string)
	}
	if cap, known := cloudAgentNodeCapabilityForNode(node); known && cap.GenerationMode != "" {
		spec, _ := meta["generationSpec"].(map[string]any)
		if prompt, ok := spec["prompt"].(string); ok {
			content = prompt
		} else {
			content, _ = meta["prompt"].(string)
		}
	}
	item := node
	if !full {
		item = map[string]any{
			"id":       node["id"],
			"type":     node["type"],
			"title":    node["title"],
			"position": node["position"],
			"width":    node["width"],
			"height":   node["height"],
			"locked":   meta["locked"] == true,
		}
		preview := truncateRunes(content, 240)
		item["contentTruncated"] = preview != content
		content = preview
	}
	if item != nil {
		item["content"] = content
		if resID := extractNodeResourceID(node); resID != "" {
			item["resourceId"] = resID
		}
	}
	return item
}

func extractNodeResourceID(node map[string]any) string {
	meta, _ := node["metadata"].(map[string]any)
	if id := canvasResourceID(stringValue(meta["storageKey"])); id != "" {
		return id
	}
	switch node["type"] {
	case "image", "video", "audio", "model", "file":
		if id := canvasResourceID(stringValue(meta["content"])); id != "" {
			return id
		}
	}
	data, _ := node["data"].(map[string]any)
	for _, fields := range []map[string]any{meta, node, data} {
		for _, key := range []string{"resourceId", "imageResourceId", "videoResourceId", "audioResourceId"} {
			if id := validCanvasResourceID(stringValue(fields[key])); id != "" {
				return id
			}
		}
	}
	return ""
}

// ===== 短剧项目域 =====

func (s *Service) BridgeListDramas(device *model.BridgeDevice, status string, page, limit int) (map[string]any, error) {
	if err := s.requireBridgeDrama(device); err != nil {
		return nil, err
	}
	if page <= 0 {
		page = 1
	}
	if limit <= 0 || limit > 50 {
		limit = 20
	}
	return s.ListDramas(device.UserID, DramaListRequest{Status: strings.TrimSpace(status), Page: page, PageSize: limit})
}

func (s *Service) BridgeGetDrama(device *model.BridgeDevice, projectID string) (DramaSummary, error) {
	if err := s.requireBridgeDrama(device); err != nil {
		return DramaSummary{}, err
	}
	return s.DramaSummary(device.UserID, strings.TrimSpace(projectID))
}

// BridgeGetDramaEpisode 支持通过 episodeId 或 1-based 集号读取单集剧本、镜头与剧情段详情。
func (s *Service) BridgeGetDramaEpisode(device *model.BridgeDevice, projectID, episodeRef string) (DramaEpisodeDetail, error) {
	if err := s.requireBridgeDrama(device); err != nil {
		return DramaEpisodeDetail{}, err
	}
	return s.externalDramaEpisode(device.UserID, projectID, episodeRef)
}

func (s *Service) externalDramaEpisode(userID, projectID, episodeRef string) (DramaEpisodeDetail, error) {
	pid := strings.TrimSpace(projectID)
	ref := strings.TrimSpace(episodeRef)
	if num, err := strconv.Atoi(ref); err == nil && num > 0 {
		if _, _, err := s.dramaForUser(userID, pid); err != nil {
			return DramaEpisodeDetail{}, err
		}
		episode, err := s.repo.DramaEpisodeByNumber(pid, num)
		if err != nil {
			return DramaEpisodeDetail{}, dramaLookupError(err)
		}
		ref = episode.ID
	}
	return s.DramaEpisodeDetail(userID, pid, ref)
}

func (s *Service) BridgeListDramaCasts(device *model.BridgeDevice, projectID, kind string) (map[string]any, error) {
	if err := s.requireBridgeDrama(device); err != nil {
		return nil, err
	}
	return s.externalDramaCasts(device.UserID, projectID, kind, true)
}

func (s *Service) externalDramaCasts(userID, projectID, kind string, resources bool) (map[string]any, error) {
	project, _, err := s.dramaForUser(userID, strings.TrimSpace(projectID))
	if err != nil {
		return nil, err
	}
	casts, err := s.repo.DramaCasts(project.ID)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, 2*len(casts))
	for _, c := range casts {
		ids = append(ids, c.ImageResourceID, c.VoiceSampleResourceID)
	}
	files, err := s.externalDramaResources(userID, resources, ids)
	if err != nil {
		return nil, err
	}
	filter := strings.TrimSpace(kind)
	out := make([]map[string]any, 0, len(casts))
	for _, c := range casts {
		if filter != "" && c.Kind != filter {
			continue
		}
		out = append(out, map[string]any{
			"id":                    c.ID,
			"kind":                  c.Kind,
			"parentId":              c.ParentID,
			"name":                  c.Name,
			"lookName":              c.LookName,
			"role":                  c.Role,
			"description":           c.Description,
			"appearance":            c.Appearance,
			"voiceInstructions":     c.VoiceInstructions,
			"imageStatus":           c.ImageStatus,
			"imageResourceId":       files[c.ImageResourceID],
			"voiceSampleResourceId": files[c.VoiceSampleResourceID],
			"locked":                c.Locked,
		})
	}
	return map[string]any{"projectId": project.ID, "casts": out}, nil
}

func (s *Service) BridgeQuoteDrama(device *model.BridgeDevice, args map[string]any) (any, error) {
	if err := s.requireBridgeDrama(device); err != nil {
		return nil, err
	}
	return s.externalDramaQuote(device.UserID, args)
}

func (s *Service) BridgeCreateDrama(ctx context.Context, device *model.BridgeDevice, args map[string]any) (any, error) {
	if err := s.requireBridgeDrama(device); err != nil {
		return nil, err
	}
	return s.prepareBridgeWork(ctx, device, "drama_create", args)
}

func (s *Service) BridgeDramaAction(ctx context.Context, device *model.BridgeDevice, projectID string, req BridgeDramaActionRequest) (any, error) {
	if err := s.requireBridgeDrama(device); err != nil {
		return nil, err
	}
	action, scope := strings.ToLower(strings.TrimSpace(req.Action)), strings.TrimSpace(string(req.Scope))
	if action != "start" && action != "pause" && action != "retry" {
		return nil, kernel.BadAuthRequest("短剧操作仅支持 start、pause 或 retry")
	}
	args := map[string]any{"projectId": strings.TrimSpace(projectID), "idempotencyKey": req.IdempotencyKey}
	if action == "retry" {
		args["scope"] = firstNonEmpty(scope, "all")
	} else if scope != "" && scope != "all" {
		return nil, kernel.BadAuthRequest("仅失败重试支持指定范围")
	}
	if action != "pause" {
		args["maxCredits"] = float64(req.MaxCredits)
	} else if req.MaxCredits != 0 {
		return nil, kernel.BadAuthRequest("暂停无需提供积分上限")
	}
	return s.prepareBridgeWork(ctx, device, "drama_"+action, args)
}

// ===== 资源库域 =====

func (s *Service) BridgeListResources(device *model.BridgeDevice, kind string, limit int) (map[string]any, error) {
	if err := s.requireActiveBridgeDevice(device); err != nil {
		return nil, err
	}
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	rows, err := s.repo.Resources(device.UserID, limit*2)
	if err != nil {
		return nil, err
	}
	filter := strings.TrimSpace(kind)
	items := make([]map[string]any, 0, min(len(rows), limit))
	for _, r := range rows {
		if filter != "" && r.Kind != filter {
			continue
		}
		items = append(items, bridgeResourceView(r))
		if len(items) >= limit {
			break
		}
	}
	return map[string]any{"resources": items, "total": len(items)}, nil
}

func (s *Service) BridgeGetResource(device *model.BridgeDevice, resourceID string) (map[string]any, error) {
	if err := s.requireActiveBridgeDevice(device); err != nil {
		return nil, err
	}
	r, err := s.repo.ResourceForUser(device.UserID, strings.TrimSpace(resourceID))
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("资源不存在或无权访问")
	}
	if err != nil {
		return nil, err
	}
	return bridgeResourceView(*r), nil
}

func (s *Service) BridgeOpenResource(device *model.BridgeDevice, resourceID string) (*model.Resource, io.ReadCloser, error) {
	if err := s.requireActiveBridgeDevice(device); err != nil {
		return nil, nil, err
	}
	return s.OpenResource(device.UserID, strings.TrimSpace(resourceID))
}

func (s *Service) BridgeUploadResource(device *model.BridgeDevice, header *multipart.FileHeader, kind string) (map[string]any, error) {
	if err := s.requireActiveBridgeDevice(device); err != nil {
		return nil, err
	}
	if header == nil {
		return nil, kernel.BadAuthRequest("缺少上传文件")
	}
	if strings.TrimSpace(kind) == "" {
		kind = inferBridgeResourceKind(header.Filename)
	}
	res, err := s.UploadResource(device.UserID, header, kind, 0, 0, 0)
	if err != nil {
		return nil, err
	}
	return bridgeResourceView(*res), nil
}

func inferBridgeResourceKind(filename string) string {
	lower := strings.ToLower(strings.TrimSpace(filename))
	switch {
	case strings.HasSuffix(lower, ".png"), strings.HasSuffix(lower, ".jpg"), strings.HasSuffix(lower, ".jpeg"), strings.HasSuffix(lower, ".webp"), strings.HasSuffix(lower, ".gif"):
		return "image"
	case strings.HasSuffix(lower, ".mp4"), strings.HasSuffix(lower, ".mov"), strings.HasSuffix(lower, ".webm"), strings.HasSuffix(lower, ".mkv"):
		return "video"
	case strings.HasSuffix(lower, ".mp3"), strings.HasSuffix(lower, ".wav"), strings.HasSuffix(lower, ".m4a"), strings.HasSuffix(lower, ".flac"), strings.HasSuffix(lower, ".ogg"):
		return "audio"
	default:
		return "file"
	}
}

func bridgeResourceView(r model.Resource) map[string]any {
	filename := strings.TrimSpace(path.Base(strings.TrimSpace(r.ObjectKey)))
	if filename == "" || filename == "." || filename == "/" {
		filename = r.ID
	}
	return map[string]any{
		"id":         r.ID,
		"kind":       r.Kind,
		"filename":   filename,
		"objectKey":  r.ObjectKey,
		"mimeType":   r.MimeType,
		"sizeBytes":  r.Size,
		"width":      r.Width,
		"height":     r.Height,
		"durationMs": r.DurationMs,
		"status":     r.Status,
		"createdAt":  r.CreatedAt.UTC().Format(time.RFC3339),
	}
}

// ===== 模型能力动态探索域（对标 LibTV model search） =====

type bridgeModelOption struct {
	DramaModelOption
	ModelRef string `json:"modelRef"`
}

// 只编码稳定的目录身份，避免型号中的斜线被路由当作路径分隔符。
// 查询时仍从当前账号可见的目录匹配，引用本身不授予模型访问权。
func bridgeModelView(option DramaModelOption) bridgeModelOption {
	choice := option.Choice
	identity, _ := json.Marshal([4]string{option.Capability, choice.LogicalModelID, choice.ChannelID, choice.ModelKey})
	return bridgeModelOption{DramaModelOption: option, ModelRef: "bm1_" + base64.RawURLEncoding.EncodeToString(identity)}
}

func (s *Service) BridgeListModels(device *model.BridgeDevice, capability, search string) (map[string]any, error) {
	if err := s.requireActiveBridgeDevice(device); err != nil {
		return nil, err
	}
	catalog, err := s.DramaModelCatalog(device.UserID)
	if err != nil {
		return nil, err
	}
	capFilter := strings.ToLower(strings.TrimSpace(capability))
	kw := strings.ToLower(strings.TrimSpace(search))
	items := []bridgeModelOption{}
	for _, capName := range dramaCapabilities {
		if capFilter != "" && capName != capFilter {
			continue
		}
		for _, opt := range catalog.Options[capName] {
			if kw != "" {
				hay := strings.ToLower(opt.Label + " " + opt.Choice.ModelKey + " " + opt.Choice.LogicalModelID + " " + capName)
				if !strings.Contains(hay, kw) {
					continue
				}
			}
			items = append(items, bridgeModelView(opt))
		}
	}
	return map[string]any{"models": items, "total": len(items)}, nil
}

func (s *Service) BridgeGetModelSchema(device *model.BridgeDevice, modelRef string) (map[string]any, error) {
	if err := s.requireActiveBridgeDevice(device); err != nil {
		return nil, err
	}
	target := strings.TrimSpace(modelRef)
	if target == "" {
		return nil, kernel.BadAuthRequest("请提供模型标识")
	}
	catalog, err := s.DramaModelCatalog(device.UserID)
	if err != nil {
		return nil, err
	}
	var matches []bridgeModelOption
	for _, capability := range dramaCapabilities {
		for _, opt := range catalog.Options[capability] {
			item := bridgeModelView(opt)
			if item.ModelRef == target {
				return map[string]any{"model": item}, nil
			}
			if opt.Choice.LogicalModelID == target || opt.Choice.ModelKey == target || opt.Label == target {
				matches = append(matches, item)
			}
		}
	}
	switch len(matches) {
	case 0:
		return nil, kernel.NotFound("未找到可用模型: " + target)
	case 1:
		return map[string]any{"model": matches[0]}, nil
	default:
		return nil, kernel.BadAuthRequest("匹配到多个模型，请从模型列表选择对应渠道的 modelRef 后重试")
	}
}
