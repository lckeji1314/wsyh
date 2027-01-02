package app

import (
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/canvas"
	"yingce/backend/internal/canvas/contract"
	"yingce/backend/internal/canvas/layout"
	"yingce/backend/internal/canvastransfer"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// BridgeMCPCanvasSummary exposes compact metadata so local Codex / Claude Code
// never pulls megabyte canvas blobs into context unless explicitly requested.
type BridgeMCPCanvasSummary struct {
	ID              string `json:"id"`
	Title           string `json:"title"`
	Revision        int64  `json:"revision"`
	NodeCount       int    `json:"nodeCount"`
	ConnectionCount int    `json:"connectionCount"`
	UpdatedAt       string `json:"updatedAt"`
}

type BridgeMCPCanvasOpRequest struct {
	ExpectedRevision int64            `json:"expectedRevision"`
	Ops              []map[string]any `json:"ops"`
}

// BridgeMCPListCanvases serves `yingce-bridge mcp` using the bound device identity.
func (s *Service) BridgeMCPListCanvases(device *model.BridgeDevice, limit int) ([]BridgeMCPCanvasSummary, error) {
	if err := s.requireLocalBridgeEnabled(); err != nil {
		return nil, err
	}
	if device == nil || device.Status != "active" {
		return nil, kernel.Unauthorized("设备未授权")
	}
	if limit <= 0 || limit > 50 {
		limit = 20
	}
	page, err := s.UserCanvasProjectsPage(device.UserID, 1, limit, "", "", "updated", "tutorial")
	if err != nil {
		return nil, err
	}
	return bridgeCanvasSummaries(page.Projects), nil
}

func bridgeCanvasSummaries(projects []CanvasLibrarySummary) []BridgeMCPCanvasSummary {
	out := make([]BridgeMCPCanvasSummary, 0, len(projects))
	for _, item := range projects {
		title := item.Title
		if title == "" {
			title = item.ID
		}
		out = append(out, BridgeMCPCanvasSummary{
			ID:              item.ID,
			Title:           title,
			Revision:        item.Revision,
			NodeCount:       item.NodeCount,
			ConnectionCount: item.ConnectionCount,
			UpdatedAt:       item.UpdatedAt.UTC().Format("2006-01-02T15:04:05Z"),
		})
	}
	return out
}

func (s *Service) BridgeMCPGetCanvas(device *model.BridgeDevice, canvasID string) (map[string]any, error) {
	return s.bridgeReadCanvas(device, canvasID, BridgeGetCanvasOptions{}, 80, 120)
}

func (s *Service) BridgeMCPApplyCanvasOps(device *model.BridgeDevice, canvasID string, req BridgeMCPCanvasOpRequest) (map[string]any, error) {
	if err := s.requireActiveBridgeDevice(device); err != nil {
		return nil, err
	}
	if len(req.Ops) == 0 || len(req.Ops) > 25 {
		return nil, kernel.BadAuthRequest("ops 数量必须在 1 到 25 之间")
	}
	if req.ExpectedRevision < 0 {
		return nil, kernel.BadAuthRequest("画布版本无效")
	}
	row, err := s.repo.CanvasProjectForUser(device.UserID, strings.TrimSpace(canvasID))
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("画布不存在或无权访问")
	}
	if err != nil {
		return nil, err
	}
	if req.ExpectedRevision > 0 && row.Revision != req.ExpectedRevision {
		return nil, kernel.NewAppError(409, "画布版本已更新，请先重新读取画布状态再提交修改")
	}
	doc, err := creationDocument(row.PayloadJSON)
	if err != nil {
		return nil, kernel.BadAuthRequest("画布内容无法解析")
	}
	for _, key := range []string{"nodes", "connections"} {
		if doc[key] == nil {
			doc[key] = []any{}
		}
		if _, err := creationObjects(doc[key]); err != nil {
			return nil, err
		}
	}
	batch := bridgeCanvasBatch{
		nodes: creationMaps(doc["nodes"]), edges: creationMaps(doc["connections"]),
		media: make(map[string]*model.Resource),
	}
	applied := 0
	for _, op := range req.Ops {
		edgeCount := len(batch.edges)
		if err := batch.apply(s.repo, device.UserID, op); err != nil {
			return nil, err
		}
		if op["type"] != "connect_nodes" || len(batch.edges) != edgeCount {
			applied++
		}
	}
	// 即使调用方省略 expectedRevision，也只能提交基于本次读取版本的改动。
	doc["id"], doc["revision"] = row.ID, row.Revision
	doc["title"], doc["projectId"] = row.Title, row.ProjectID
	doc["nodes"], doc["connections"] = batch.nodes, batch.edges
	summary := UserDataSummary{ID: row.ID, Title: row.Title, Revision: row.Revision, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}
	if applied > 0 {
		summary, err = s.saveBridgeCanvas(row, doc, batch)
		if err != nil {
			return nil, err
		}
	}
	return map[string]any{
		"canvasId": row.ID,
		"applied":  applied,
		"revision": summary.Revision,
		"summary":  summary,
	}, nil
}

type bridgeCanvasBatch struct {
	nodes []map[string]any
	edges []map[string]any
	media map[string]*model.Resource
}

func (b *bridgeCanvasBatch) apply(repo *repository.Repository, userID string, op map[string]any) error {
	for _, key := range []string{"nodeId", "nodeType", "title", "content", "resourceId", "connectFrom", "afterNodeId", "fromNodeId", "toNodeId"} {
		if value, ok := op[key]; ok {
			if _, valid := value.(string); !valid {
				return kernel.BadAuthRequest(key + " 必须是字符串")
			}
		}
	}
	id := stringValue(op["nodeId"])
	switch op["type"] {
	case "add_node":
		if id == "" {
			id = "node_" + newID()
		}
		if err := validateCloudAgentID(id, "节点 ID", 80); err != nil {
			return err
		}
		if cloudAgentNodeByID(b.nodes, id) != nil {
			return kernel.BadAuthRequest("新增节点 ID 重复")
		}
		nodeType := strings.ToLower(stringValue(op["nodeType"]))
		var resource *model.Resource
		if raw, exists := op["resourceId"]; exists {
			var err error
			resource, err = bridgeNodeResource(repo, userID, stringValue(raw))
			if err != nil {
				return err
			}
			if nodeType == "" {
				nodeType = bridgeResourceKind(resource)
			}
		}
		if nodeType == "" || nodeType == "note" {
			nodeType = "text"
		}
		descriptor, ok := cloudAgentNodeCapabilityForType(nodeType)
		if !ok {
			return kernel.BadAuthRequest("不支持的节点类型")
		}
		content, _ := op["content"].(string)
		length := utf8.RuneCountInString(content)
		if descriptor.GenerationMode != "" && length > contract.MaxPromptRunes {
			return kernel.BadAuthRequest("媒体提示词超过长度限制")
		}
		if length > 32000 {
			return kernel.BadAuthRequest("节点正文不能超过 32000 字")
		}
		if content != "" && descriptor.PatchFields["content"].Path == "" {
			return kernel.BadAuthRequest("该类型的节点不支持正文")
		}
		metadata := descriptor.Metadata(content)
		if raw, exists := op["metadata"]; exists {
			// 仅接受批量创建时的镜头编号，避免客户端覆写锁、任务、模型或资源绑定。
			extra, valid := raw.(map[string]any)
			if !valid {
				return kernel.BadAuthRequest("metadata 必须是对象")
			}
			for key, value := range extra {
				n := numberValue(value, 0)
				if key != "shotNumber" || n <= 0 || n != math.Trunc(n) {
					return kernel.BadAuthRequest("metadata 仅支持正整数 shotNumber")
				}
				metadata[key] = n
			}
		}
		node := creationAddedNode(CreationCanvasOp{ID: id, NodeType: nodeType, Title: sanitizeBridgeText(stringValue(op["title"]), 120, "新节点"), Metadata: metadata})
		if resource != nil {
			if err := bridgeBindNodeResource(node, resource); err != nil {
				return err
			}
			b.media[id] = resource
		}
		fromID := stringValue(op["connectFrom"])
		if raw, exists := op["position"]; exists {
			position, err := bridgeCanvasPosition(raw, true)
			if err != nil {
				return err
			}
			node["position"] = position
		} else {
			afterID := firstNonEmpty(stringValue(op["afterNodeId"]), fromID)
			position, err := b.newNodePosition(node, afterID)
			if err != nil {
				return err
			}
			node["position"] = position
		}
		b.nodes = append(b.nodes, node)
		if fromID != "" {
			return b.connect(fromID, id)
		}
		return nil
	case "update_node", "delete_node":
		node := cloudAgentNodeByID(b.nodes, id)
		if node == nil {
			return kernel.NotFound("目标节点不存在")
		}
		if bridgeNodeProtected(node) {
			return kernel.BadAuthRequest("不能修改锁定节点或生成配置")
		}
		if op["type"] == "delete_node" {
			return b.remove(id)
		}
		patch, _ := op["patch"].(map[string]any)
		return bridgePatchNode(node, patch)
	case "connect_nodes":
		return b.connect(stringValue(op["fromNodeId"]), stringValue(op["toNodeId"]))
	default:
		return kernel.BadAuthRequest("不支持的画布操作类型")
	}
}

func bridgeCanvasPosition(raw any, requireBoth bool) (map[string]any, error) {
	fields, ok := raw.(map[string]any)
	if !ok || len(fields) == 0 || requireBoth && len(fields) != 2 {
		return nil, kernel.BadAuthRequest("节点坐标格式无效")
	}
	position := make(map[string]any, len(fields))
	for key, value := range fields {
		n := numberValue(value, math.NaN())
		if (key != "x" && key != "y") || math.IsNaN(n) || math.Abs(n) > 1e6 {
			return nil, kernel.BadAuthRequest("坐标必须是有效的 x、y 数字")
		}
		position[key] = n
	}
	return position, nil
}

func (b *bridgeCanvasBatch) newNodePosition(node map[string]any, afterID string) (map[string]any, error) {
	occupied := cloudAgentLayoutNodes(map[string]any{"nodes": b.nodes})
	var preferred *layout.Position
	if afterID != "" {
		after, found := findLayoutNode(occupied, afterID)
		if !found {
			return nil, kernel.NotFound("排布参考节点不存在")
		}
		preferred = &layout.Position{X: after.X + after.Width + layout.PlacementGap, Y: after.Y}
	} else if len(occupied) == 0 {
		preferred = &layout.Position{X: 120, Y: 120}
	}
	lane, _ := cloudAgentLayoutLane(stringValue(node["type"]))
	pos := layout.FreeSlot(node["width"].(float64), node["height"].(float64), lane, occupied, preferred, layout.PlacementGap)
	return map[string]any{"x": pos.X, "y": pos.Y}, nil
}

func bridgeNodeProtected(node map[string]any) bool {
	metadata, _ := node["metadata"].(map[string]any)
	return node["type"] == "config" || metadata["locked"] == true
}

func bridgePatchNode(node, patch map[string]any) error {
	descriptor, known := cloudAgentNodeCapabilityForNode(node)
	if !known || !descriptor.CanUpdate || len(patch) == 0 {
		return kernel.BadAuthRequest("请为可编辑节点提供 patch")
	}
	fields := make(map[string]any)
	for key, value := range patch {
		switch key {
		case "title", "content":
			fields[key] = value
		case "position":
			position, err := bridgeCanvasPosition(value, false)
			if err != nil {
				return err
			}
			for axis, coord := range position {
				fields[axis] = coord
			}
		default:
			return kernel.BadAuthRequest("patch 仅支持 title、content 和 position")
		}
	}
	// CLI 正文文件与新增文本节点均允许 32000 字。描述符为注册表的独立副本。
	if descriptor.Type == "text" {
		field := descriptor.PatchFields["content"]
		field.MaxRunes = 32000
		descriptor.PatchFields["content"] = field
	}
	meta, _ := node["metadata"].(map[string]any)
	previousText, _ := meta["content"].(string)
	if err := descriptor.ApplyPatch(node, fields); err != nil {
		return kernel.BadAuthRequest(err.Error())
	}
	if content, changed := fields["content"]; changed {
		delete(node, "content")
		meta, _ := node["metadata"].(map[string]any)
		if descriptor.GenerationMode != "" {
			meta["prompt"], meta["composerContent"] = content, content
		} else if previousText != content {
			// 编辑器优先渲染 richText，纯文本替换后不能继续显示旧富文本。
			delete(meta, "richText")
		}
	}
	return nil
}

func (b *bridgeCanvasBatch) connect(from, to string) error {
	duplicate := false
	if err := validateCloudAgentConnection(b.nodes, from, to, b.edges); err != nil {
		// 普通连线重试不重写画布。分镜行的专用端点仍单独处理。
		duplicate = slices.ContainsFunc(b.edges, func(edge map[string]any) bool {
			return edge["fromNodeId"] == from && edge["toNodeId"] == to &&
				stringValue(edge["fromHandleId"]) == "" && stringValue(edge["toHandleId"]) == ""
		})
		if !duplicate || validateCloudAgentConnection(b.nodes, from, to) != nil {
			return err
		}
	}
	if bridgeNodeProtected(cloudAgentNodeByID(b.nodes, from)) || bridgeNodeProtected(cloudAgentNodeByID(b.nodes, to)) {
		return kernel.BadAuthRequest("不能修改锁定节点的连线")
	}
	if duplicate {
		return nil
	}
	// 从新边的目标沿已有边遍历，若能回到来源节点则会成环。
	next := make(map[string][]string)
	for _, edge := range b.edges {
		id := stringValue(edge["fromNodeId"])
		next[id] = append(next[id], stringValue(edge["toNodeId"]))
	}
	seen := make(map[string]bool)
	queue := []string{to}
	for len(queue) > 0 {
		id := queue[0]
		queue = queue[1:]
		if id == from {
			return kernel.BadAuthRequest("连线不能形成循环引用")
		}
		if !seen[id] {
			seen[id] = true
			queue = append(queue, next[id]...)
		}
	}
	b.edges = append(b.edges, map[string]any{
		"id": "conn_" + newID(), "fromNodeId": from, "toNodeId": to,
		"fromAnchorRatio": 0.5, "toAnchorRatio": 0.5,
	})
	return nil
}

func (b *bridgeCanvasBatch) remove(id string) error {
	for _, node := range b.nodes {
		if node["parentId"] == id {
			return kernel.BadAuthRequest("请先移出背板中的子节点")
		}
	}
	remaining := b.edges[:0]
	for _, edge := range b.edges {
		from, to := stringValue(edge["fromNodeId"]), stringValue(edge["toNodeId"])
		if from != id && to != id {
			remaining = append(remaining, edge)
		} else if bridgeNodeProtected(cloudAgentNodeByID(b.nodes, from)) || bridgeNodeProtected(cloudAgentNodeByID(b.nodes, to)) {
			return kernel.BadAuthRequest("不能移除锁定节点或生成配置的连线")
		}
	}
	b.edges = remaining
	b.nodes = slices.DeleteFunc(b.nodes, func(node map[string]any) bool { return node["id"] == id })
	delete(b.media, id)
	return nil
}

func bridgeNodeResource(repo *repository.Repository, userID, id string) (*model.Resource, error) {
	id = validCanvasResourceID(id)
	if id == "" {
		return nil, kernel.BadAuthRequest("资源标识无效")
	}
	res, err := repo.ResourceForUser(userID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("绑定的资源不存在或无权访问")
	}
	if err != nil {
		return nil, err
	}
	if res.Status != model.ResourceStatusReady {
		return nil, kernel.BadAuthRequest("绑定的资源尚未就绪")
	}
	return res, nil
}

func bridgeResourceKind(res *model.Resource) string {
	kind := normalizeResourceKind(res.Kind, res.MimeType)
	if kind == "file" && (res.MimeType == "model/gltf-binary" || res.MimeType == "model/gltf+json") {
		return "model"
	}
	return kind
}

func bridgeBindNodeResource(node map[string]any, res *model.Resource) error {
	kind := bridgeResourceKind(res)
	if kind != node["type"] || kind == "file" || !strings.HasPrefix(res.MimeType, kind+"/") {
		return kernel.BadAuthRequest("资源类型与节点不匹配")
	}
	meta := node["metadata"].(map[string]any)
	meta["storageKey"], meta["content"], meta["status"] = "resource:"+res.ID, resourceFileURL(res.ID), "success"
	meta["mimeType"], meta["bytes"] = res.MimeType, res.Size
	if res.DurationMs > 0 {
		meta["durationMs"] = res.DurationMs
	}
	if res.Width > 0 && res.Height > 0 && (kind == "image" || kind == "video") {
		meta["naturalWidth"], meta["naturalHeight"] = res.Width, res.Height
		node["height"] = node["width"].(float64) * float64(res.Height) / float64(res.Width)
	}
	if kind == "model" {
		meta["fileName"] = "model.glb"
		if res.MimeType == "model/gltf+json" {
			meta["fileName"] = "model.gltf"
		}
	}
	return nil
}

// 上传后第一次挂载可能还没有素材记录。与画布导入共用登记和额度检查，
// 只复用同账号、同类型、主文件精确匹配的素材，不能用封面或历史记录冒充。
func bridgeMediaAssetID(tx *repository.Repository, res *model.Resource, title string, usage *repository.UserStorageUsage, policy RuntimePolicySetting) (string, error) {
	kind, key := bridgeResourceKind(res), "resource:"+res.ID
	filter := repository.UserAssetPageFilter{Kind: kind, Query: key, Status: "active"}
	for page := 1; ; page++ {
		rows, total, err := tx.UserAssetsPage(res.UserID, page, 50, filter)
		if err != nil {
			return "", err
		}
		for _, row := range rows {
			var payload struct{ Data struct{ StorageKey string } }
			if json.Unmarshal([]byte(row.PayloadJSON), &payload) == nil && payload.Data.StorageKey == key {
				return row.ID, nil
			}
		}
		if int64(page*50) >= total {
			break
		}
	}
	file := canvastransfer.File{ID: res.ID, Kind: kind, MimeType: res.MimeType, Bytes: res.Size, Width: res.Width, Height: res.Height, DurationMs: res.DurationMs}
	payload := transferMediaAsset(newID(), res.ID, file, "/api/resources/")
	payload["title"] = title
	record, _, err := persistCanvasTransferAsset(tx, res.UserID, payload, nil, usage, policy)
	return record.ID, err
}

func (s *Service) saveBridgeCanvas(row *model.CanvasProject, doc map[string]any, batch bridgeCanvasBatch) (UserDataSummary, error) {
	if len(batch.media) == 0 {
		raw, err := json.Marshal(doc)
		if err != nil {
			return UserDataSummary{}, err
		}
		return s.UpsertUserCanvasProject(row.UserID, raw)
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return UserDataSummary{}, err
	}
	// 资产与画布必须一起提交。事务内复用画布域的版本、编辑租约、媒体归属与历史校验。
	var summary UserDataSummary
	var created int
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		if err := tx.LockCanvasMutation(row.UserID, row.ID); err != nil {
			return err
		}
		usage, err := tx.UserStructuredStorageUsage(row.UserID)
		if err != nil {
			return err
		}
		before := usage.AssetCount
		byResource := make(map[string]string)
		for _, node := range batch.nodes {
			res := batch.media[stringValue(node["id"])]
			if res == nil {
				continue
			}
			if byResource[res.ID] == "" {
				// 自动排版使用事务外读取的尺寸，写入前在事务内核对实际绑定的版本。
				current, err := bridgeNodeResource(tx, row.UserID, res.ID)
				if err != nil {
					return err
				}
				if current.ObjectID != res.ObjectID || current.ContentSHA256 != res.ContentSHA256 ||
					current.Kind != res.Kind || current.MimeType != res.MimeType || current.Size != res.Size ||
					current.Width != res.Width || current.Height != res.Height || current.DurationMs != res.DurationMs {
					return creationConflict("绑定资源已变化，请重新读取后再提交")
				}
				id, err := bridgeMediaAssetID(tx, current, stringValue(node["title"]), &usage, policy)
				if err != nil {
					return err
				}
				byResource[res.ID] = id
			}
			node["metadata"].(map[string]any)["assetId"] = byResource[res.ID]
		}
		created = int(usage.AssetCount - before)
		raw, err := json.Marshal(doc)
		if err != nil {
			return err
		}
		if err := validateStructuredStorageQuotaWithPolicy(usage, "canvas", false, int64(len(raw)-len(row.PayloadJSON)), policy.Resource); err != nil {
			return err
		}
		summary, err = canvas.New(tx, nil).UpsertUserCanvasProject(row.UserID, raw)
		return err
	})
	if err != nil {
		return UserDataSummary{}, err
	}
	if created > 0 {
		s.recordActivity(row.UserID, "asset", created)
	}
	s.recordActivity(row.UserID, "canvas", 1)
	return summary, nil
}

func (s *Service) BridgeMCPListAssets(device *model.BridgeDevice, limit int) ([]map[string]any, error) {
	if err := s.requireLocalBridgeEnabled(); err != nil {
		return nil, err
	}
	if device == nil || device.Status != "active" {
		return nil, kernel.Unauthorized("设备未授权")
	}
	if limit <= 0 || limit > 50 {
		limit = 20
	}
	assets, err := s.repo.AssetSummaries(device.UserID)
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, min(len(assets), limit))
	for i, a := range assets {
		if i >= limit {
			break
		}
		out = append(out, map[string]any{
			"id":        a.ID,
			"title":     a.Title,
			"kind":      a.Kind,
			"category":  a.Category,
			"status":    a.Status,
			"updatedAt": a.UpdatedAt,
		})
	}
	return out, nil
}

const (
	bridgeTaskTextLimit     = 32000
	bridgeTaskResourceLimit = 20
)

func (s *Service) BridgeMCPGetTask(device *model.BridgeDevice, taskID string) (map[string]any, error) {
	if err := s.requireActiveBridgeDevice(device); err != nil {
		return nil, err
	}
	task, err := s.repo.TaskForUser(device.UserID, strings.TrimSpace(taskID))
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("任务不存在或无权访问")
	}
	if err != nil {
		return nil, err
	}
	view := map[string]any{
		"id":                 task.ID,
		"type":               task.Type,
		"status":             task.Status,
		"stage":              bridgeTaskText(task.Stage, 80),
		"progress":           task.Progress,
		"error":              "",
		"resultStatus":       "pending",
		"text":               "",
		"textTruncated":      false,
		"resources":          []map[string]any{},
		"resourcesTruncated": false,
	}
	switch task.Status {
	case model.TaskStatusCancelled:
		view["resultStatus"], view["error"] = "cancelled", "任务已取消"
	case model.TaskStatusFailed:
		view["resultStatus"] = "failed"
		view["error"] = safeTaskDiagnosticMessage(bridgeTaskText(userFacingTaskError(task.Error), 240))
	case model.TaskStatusSucceeded:
		if err := s.bridgeTaskResult(device.UserID, task.ResultJSON, view); err != nil {
			return nil, err
		}
	}
	return view, nil
}

// 先处理带引号的字段、整行认证头和独立凭据，避免只隐藏 Bearer 前缀。
var bridgeTaskPrivateText = regexp.MustCompile(`(?i)\b(?:authorization|cookie|x-api-key|x-goog-api-key|api[_-]?key|secret(?:[_-]?key)?|(?:access|refresh|session)[_-]?token|password|token|signature)["']?\s*[:=][^\r\n]*|\b(?:sk-|wsyh_mcp_|yc_mcp_)[a-z0-9_-]+|\b(?:basic|bearer)\s+[^\s,;"'}]+|/[^\s<>"']*\?[^\s<>"']+`)

func bridgeTaskText(value string, limit int) string {
	return safeGenerationText(bridgeTaskPrivateText.ReplaceAllString(generationLinkPattern.ReplaceAllString(value, "[媒体地址已隐藏]"), "[REDACTED]"), limit)
}

func (s *Service) bridgeTaskResult(userID, raw string, view map[string]any) error {
	// 只读取产物字段，绝不递归扫描上游响应、输入引用、推理过程或附件元数据。
	view["resultStatus"] = "unavailable"
	var result map[string]any
	if err := json.Unmarshal([]byte(raw), &result); err != nil {
		return nil
	}
	text, _ := result["text"].(string)
	runes := []rune(bridgeTaskText(text, bridgeTaskTextLimit+1))
	view["textTruncated"] = len(runes) > bridgeTaskTextLimit
	view["text"] = string(runes[:min(len(runes), bridgeTaskTextLimit)])

	ids := make([]string, 0, bridgeTaskResourceLimit)
	seen := make(map[string]bool)
	unavailable := false
	add := func(item map[string]any) {
		id := bridgeTaskOutputID(item)
		if id == "" {
			unavailable = true
		} else if !seen[id] {
			if len(ids) >= bridgeTaskResourceLimit {
				view["resourcesTruncated"] = true
				return
			}
			seen[id] = true
			ids = append(ids, id)
		}
	}
	if result["resourceId"] != nil || result["storageKey"] != nil || result["url"] != nil || result["dataUrl"] != nil {
		add(result)
	}
	for _, key := range []string{"images", "image", "videos", "video", "audios", "audio", "models", "model", "files", "file"} {
		switch entry := result[key].(type) {
		case map[string]any:
			add(entry)
		case []any:
			for _, value := range entry {
				item, _ := value.(map[string]any)
				add(item)
			}
		}
	}
	rows, err := s.repo.ResourcesForUserIDs(userID, ids)
	if err != nil {
		return err
	}
	ready := make(map[string]model.Resource, len(rows))
	for _, row := range rows {
		if row.Status == model.ResourceStatusReady {
			ready[row.ID] = row
		}
	}
	resources := make([]map[string]any, 0, len(ready))
	for _, id := range ids {
		if row, ok := ready[id]; ok {
			resources = append(resources, map[string]any{"resourceId": row.ID, "mediaType": bridgeResourceKind(&row), "mimeType": row.MimeType})
		}
	}
	view["resources"] = resources
	if len(resources) != 0 || strings.TrimSpace(text) != "" {
		view["resultStatus"] = "ready"
		if unavailable || len(resources) < len(ids) || view["resourcesTruncated"] == true || view["textTruncated"] == true {
			view["resultStatus"] = "partial"
		}
	}
	return nil
}

func bridgeTaskOutputID(item map[string]any) string {
	id, _ := item["resourceId"].(string)
	id = validCanvasResourceID(id)
	for _, key := range []string{"storageKey", "url", "dataUrl"} {
		value, _ := item[key].(string)
		candidate := canvasResourceID(value)
		if candidate == "" {
			continue
		}
		if id != "" && id != candidate {
			return ""
		}
		id = candidate
	}
	return id
}
