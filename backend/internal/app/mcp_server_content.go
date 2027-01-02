package app

import (
	"context"
	"encoding/json"
	"io"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/assets"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/skills"
)

// Binary content is carried separately from JSON so clients receive a real MCP
// image block and receipts never persist base64 media or temporary access URLs.
type MCPResourceContent struct {
	Metadata map[string]any `json:"metadata"`
	MIMEType string         `json:"-"`
	Data     []byte         `json:"-"`
}

func (s *Service) mcpSkillTool(p *MCPAccessPrincipal, name string, args map[string]any) (any, error) {
	if err := s.RequireSkillAccess(p.UserID); err != nil {
		return nil, err
	}
	if name == "prompt_templates_list" {
		user, err := s.repo.User(p.UserID)
		if err != nil {
			return nil, err
		}
		items, err := s.promptDomain().UserPromptPreferences(user)
		if err != nil {
			return nil, err
		}
		return map[string]any{"items": items}, nil
	}
	if name == "skill_add" {
		var item *SkillItem
		err := s.repo.Transaction(func(repo *repository.Repository) error {
			if _, err := s.lockMCPAccessPrincipal(repo, p); err != nil {
				return err
			}
			var err error
			item, err = skills.New(repo, s.dataDir, nil).SetSkillAdded(p.UserID, stringValue(args["skillId"]), true)
			return err
		})
		if err != nil {
			return nil, err
		}
		return map[string]any{"skillId": item.SkillID, "name": item.SkillName, "readRef": item.ReadRef, "installed": item.IsAdded}, nil
	}
	if name == "skill_read_file" {
		id, ref := stringValue(args["skillId"]), stringValue(args["readRef"])
		catalog, err := s.skillDomain().AgentSkillCatalogByIDs(p.UserID, []string{id})
		if err != nil {
			return nil, err
		}
		if len(catalog) != 1 || !catalog[0].Installed || catalog[0].SkillID != id || ref == "" ||
			skills.SkillReadRef(p.UserID, id, catalog[0].VersionID) != ref {
			return nil, creationConflict("技能已变化或不可用，请重新读取技能目录")
		}
		version := catalog[0].VersionID
		state := &cloudAgentRuntime{SkillVersions: map[string]string{id: version}}
		page, err := s.readSkillDocument(p.UserID, state, agenttool.SkillReadArgs{SkillID: id, Path: stringValue(args["path"]), Offset: mcpInt(args, "offset")}, true)
		if err != nil {
			return nil, err
		}
		fields, ok := page.(map[string]any)
		if !ok {
			return nil, creationConflict("技能资料不可用，请重新读取技能目录")
		}
		view := map[string]any{"skillId": id, "readRef": ref}
		for _, key := range []string{"skillName", "entryPath", "files", "path", "content", "offset", "nextOffset", "hasMore", "guidance"} {
			if value, present := fields[key]; present {
				view[key] = value
			}
		}
		return view, nil
	}
	entries, err := s.skillDomain().AgentSkillCatalog(p.UserID)
	if name == "skill_market_search" {
		entries, err = s.skillDomain().MarketSkillCatalog(p.UserID)
	}
	if err != nil {
		return nil, err
	}
	if name == "skills_list" {
		limit := mcpInt(args, "limit")
		if limit == 0 {
			limit = 30
		}
		start := min(len(entries), mcpInt(args, "offset"))
		end := min(len(entries), start+limit)
		items := make([]map[string]any, 0, end-start)
		for _, entry := range entries[start:end] {
			items = append(items, map[string]any{
				"skillId": entry.SkillID, "name": entry.Name, "description": entry.Description, "tag": entry.Tag,
				"owned": entry.Owned, "installed": entry.Installed, "agentMode": entry.AgentMode,
				"readRef": skills.SkillReadRef(p.UserID, entry.SkillID, entry.VersionID),
			})
		}
		return map[string]any{"items": items, "total": len(entries), "nextOffset": end, "hasMore": end < len(entries)}, nil
	}
	versions := []string{}
	for _, entry := range entries {
		if name != "skill_market_search" && entry.AgentMode == model.UserSkillAgentModeAuto {
			versions = append(versions, entry.VersionID)
		}
	}
	paths, err := s.skillDomain().SkillVersionTextPaths(versions)
	if err != nil {
		return nil, err
	}
	pool := []cloudAgentSkill{}
	for _, entry := range entries {
		if name != "skill_market_search" && entry.AgentMode != model.UserSkillAgentModeAuto {
			continue
		}
		files := map[string]string{"SKILL.md": ""}
		if name != "skill_market_search" {
			for _, path := range paths[entry.VersionID] {
				if skills.PublicSkillDocumentPath(path) {
					files[path] = ""
				}
			}
		}
		pool = append(pool, cloudAgentSkill{ID: entry.SkillID, Name: entry.Name, Description: entry.Description, Version: entry.VersionID, Hash: entry.ContentHash, Files: files})
	}
	result, err := cloudAgentSearchSkills(pool, stringValue(args["keyword"]), mcpInt(args, "limit"))
	if err != nil {
		return nil, err
	}
	if name == "skill_market_search" {
		result["guidance"] = "仅返回市场简介。用户要求加入后调用 skill_add，再读取技能；不能把市场命中当作正文授权。"
	} else if matches, ok := result["matches"].([]map[string]any); ok {
		refs := make(map[string]string, len(pool))
		for _, entry := range pool {
			refs[entry.ID] = skills.SkillReadRef(p.UserID, entry.ID, entry.Version)
		}
		for _, match := range matches {
			match["readRef"] = refs[stringValue(match["skillId"])]
		}
	}
	return result, nil
}

func mcpResourceSummary(resource *model.Resource) map[string]any {
	return map[string]any{"resourceId": resource.ID, "kind": resource.Kind, "mimeType": resource.MimeType, "size": resource.Size, "width": resource.Width, "height": resource.Height, "durationMs": resource.DurationMs, "status": resource.Status}
}

func (s *Service) mcpResourceTool(ctx context.Context, p *MCPAccessPrincipal, name string, args map[string]any) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if name == "resource_list" {
		if len(p.CanvasIDs) > 0 {
			return nil, Forbidden("限定画布令牌不能读取账号全局素材目录，请从画布节点读取资源")
		}
		limit := mcpInt(args, "limit")
		if limit == 0 {
			limit = 30
		}
		if _, hasLimit := args["limit"]; len(args) > 1 || (len(args) == 1 && !hasLimit) {
			return s.mcpListAssets(p.UserID, args, limit)
		}
		resources, err := s.Resources(p.UserID, limit)
		if err != nil {
			return nil, err
		}
		items := make([]map[string]any, 0, len(resources))
		for i := range resources {
			items = append(items, mcpResourceSummary(&resources[i]))
		}
		return map[string]any{"items": items}, nil
	}
	resourceID := stringValue(args["resourceId"])
	canvasID := stringValue(args["canvasId"])
	if name == "canvas_inspect_image" {
		canvas, err := s.repo.CanvasProjectForUser(p.UserID, canvasID)
		if err != nil {
			return nil, err
		}
		doc, err := creationDocument(canvas.PayloadJSON)
		if err != nil {
			return nil, err
		}
		node := cloudAgentNodeByID(creationMaps(doc["nodes"]), stringValue(args["nodeId"]))
		if node == nil || stringValue(node["type"]) != "image" {
			return nil, BadAuthRequest("目标不是图片节点")
		}
		ref, _, err := cloudAgentReference(s.repo, p.UserID, node)
		if err != nil {
			return nil, err
		}
		resourceID = assets.ResourceID(stringValue(ref["storageKey"]))
		if resourceID == "" {
			resourceID = stringValue(ref["resourceId"])
		}
		if resourceID == "" {
			return nil, BadAuthRequest("图片节点没有就绪的持久资源")
		}
	}
	if len(p.CanvasIDs) > 0 {
		if !p.AllowCanvas(canvasID) {
			return nil, Forbidden("请指定令牌授权且引用此素材的画布")
		}
		canvas, err := s.repo.CanvasProjectForUser(p.UserID, canvasID)
		if err != nil {
			return nil, err
		}
		if !mcpCanvasReferencesResource(canvas.PayloadJSON, resourceID) {
			return nil, Forbidden("资源未被授权画布引用")
		}
	}
	resource, err := s.Resource(p.UserID, resourceID)
	if err != nil {
		return nil, err
	}
	if resource.Status != model.ResourceStatusReady {
		return nil, BadAuthRequest("资源尚未就绪")
	}
	metadata := mcpResourceSummary(resource)
	image := strings.HasPrefix(resource.MimeType, "image/")
	if stringValue(args["variant"]) == "thumbnail" {
		if !image {
			return nil, BadAuthRequest("仅图片支持缩略预览")
		}
		if variant, _ := assets.ThumbnailVariant(resource); variant == assets.VariantThumbnail {
			thumb := *resource
			thumb.ObjectKey = assets.ThumbnailObjectKey(resource.ObjectKey)
			thumb.MimeType, thumb.Size = resource.ThumbnailMimeType, resource.ThumbnailSize
			thumb.Width, thumb.Height = resource.ThumbnailWidth, resource.ThumbnailHeight
			resource = &thumb
			metadata = mcpResourceSummary(resource)
			metadata["variant"] = "thumbnail"
		} else {
			metadata["variant"] = "original"
		}
	}
	text := isReadableTextResource(resource)
	if !image && !text {
		url, err := s.signedResourceAccessURL(resource, assets.VariantOriginal, time.Now().Add(5*time.Minute), true)
		if err != nil {
			return nil, err
		}
		metadata["url"], metadata["expiresAt"] = url, time.Now().Add(5*time.Minute)
		return metadata, nil
	}
	const maxBytes = 8 << 20
	if resource.Size > maxBytes {
		return nil, BadAuthRequest("资源超过8MiB读取上限，请使用较小的图片或拆分文本")
	}
	stream, err := s.openResourceRange(p.UserID, resource, "")
	if err != nil {
		return nil, err
	}
	defer stream.Body.Close()
	data, err := io.ReadAll(io.LimitReader(stream.Body, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxBytes {
		return nil, BadAuthRequest("资源超过读取上限")
	}
	if image {
		return &MCPResourceContent{Metadata: metadata, MIMEType: resource.MimeType, Data: data}, nil
	}
	if !utf8.Valid(data) {
		return nil, BadAuthRequest("文本资源不是 UTF-8")
	}
	runes := []rune(string(data))
	offset := mcpInt(args, "offset")
	if offset > len(runes) {
		return nil, BadAuthRequest("文本读取偏移超过长度")
	}
	end := min(len(runes), offset+16000)
	metadata["content"], metadata["offset"], metadata["nextOffset"], metadata["hasMore"] = string(runes[offset:end]), offset, end, end < len(runes)
	return metadata, nil
}

// Deletion guards conservatively scan text for references. Authorization must
// instead use typed, durable resource bindings; prose cannot grant access.
func mcpCanvasReferencesResource(payload, resourceID string) bool {
	if resourceID == "" {
		return false
	}
	doc, err := creationDocument(payload)
	if err != nil {
		return false
	}
	for _, node := range creationMaps(doc["nodes"]) {
		switch stringValue(node["type"]) {
		case "image", "video", "audio", "model", "file":
		default:
			continue
		}
		metadata, _ := node["metadata"].(map[string]any)
		if assets.ResourceID(stringValue(metadata["storageKey"])) == resourceID {
			return true
		}
	}
	return false
}

func mcpRestrictedTextReadAllowed(payload string, call cloudAgentCall) bool {
	var args struct {
		NodeID string `json:"nodeId"`
	}
	if json.Unmarshal([]byte(call.Function.Arguments), &args) != nil {
		return false
	}
	doc, err := creationDocument(payload)
	if err != nil {
		return false
	}
	node := cloudAgentNodeByID(creationMaps(doc["nodes"]), args.NodeID)
	if node == nil {
		return false
	}
	metadata, _ := node["metadata"].(map[string]any)
	for _, field := range []string{"storageKey", "content"} {
		if id := assets.ResourceID(stringValue(metadata[field])); id != "" && !mcpCanvasReferencesResource(payload, id) {
			return false
		}
	}
	return true
}

type mcpHistoryItem struct {
	ID              string    `json:"id"`
	Source          string    `json:"source"`
	CanvasID        string    `json:"canvasId"`
	CanvasTitle     string    `json:"canvasTitle"`
	CanvasAvailable bool      `json:"canvasAvailable"`
	ToolName        string    `json:"toolName"`
	Status          string    `json:"status"`
	CreatedAt       time.Time `json:"createdAt"`
	UpdatedAt       time.Time `json:"updatedAt"`
	ExpiresAt       time.Time `json:"expiresAt"`
	Title           string    `json:"title,omitempty"`
	NodeID          string    `json:"nodeId,omitempty"`
	Detail          string    `json:"detail,omitempty"`
	TaskIDs         []string  `json:"taskIds"`
	TaskStatus      string    `json:"taskStatus,omitempty"`
	Estimated       *int64    `json:"estimatedMicrocredits,omitempty"`
	Settled         *int64    `json:"settledMicrocredits,omitempty"`
	Refunded        bool      `json:"refunded,omitempty"`
}

func (s *Service) MCPOperationHistory(userID, canvasID, kind, status string, page int) (any, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	if canvasID != "" {
		if err := validateCloudAgentID(canvasID, "画布 ID", 80); err != nil {
			return nil, err
		}
	}
	if page < 1 || page > 10000 || !slices.Contains([]string{"", "generation", "canvas", "assets"}, kind) ||
		!slices.Contains([]string{"", model.MCPOperationPendingApproval, model.MCPOperationApproved, model.MCPOperationSubmitted, model.MCPOperationCompleted, model.MCPOperationFailed, model.MCPOperationRejected}, status) {
		return nil, BadAuthRequest("请检查记录类型、状态或页码")
	}
	rows, titles, more, err := s.repo.MCPHistory(userID, canvasID, kind, status, page)
	if err != nil {
		return nil, err
	}
	items := make([]mcpHistoryItem, 0, len(rows))
	var ids []string
	for _, row := range rows {
		item := mcpHistoryItem{ID: row.ID, Source: row.SourceName, CanvasID: row.CanvasID, ToolName: row.ToolName, Status: row.Status, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt, ExpiresAt: row.ExpiresAt}
		item.CanvasTitle, item.CanvasAvailable = titles[row.CanvasID]
		if err = json.Unmarshal([]byte(row.TaskIDsJSON), &item.TaskIDs); err != nil {
			return nil, err
		}
		ids = append(ids, item.TaskIDs...)
		// Project a small, safe summary. Never forward raw parameters or model inputs.
		var receipt struct {
			NodeID, Summary, Message, GenerationError, WritebackError string
			Preview                                                   cloudAgentApprovalPreview
		}
		if err = json.Unmarshal([]byte(row.ResultJSON), &receipt); err != nil {
			return nil, err
		}
		item.NodeID = receipt.NodeID
		if item.NodeID == "" && len(receipt.Preview.Items) > 0 {
			item.NodeID = receipt.Preview.Items[0].NodeID
		}
		item.Title = receipt.Summary
		if row.ToolName == "generate_media" {
			var plan struct {
				Args     struct{ Title, NodeID string }
				Prepared *struct{ Quote cloudAgentMediaQuote }
			}
			if err = json.Unmarshal([]byte(row.PreparedJSON), &plan); err != nil {
				return nil, err
			}
			item.Title = plan.Args.Title
			if item.NodeID == "" {
				item.NodeID = plan.Args.NodeID
			}
			if plan.Prepared != nil {
				item.Estimated = &plan.Prepared.Quote.AmountMicrocredits
			}
			for _, msg := range []string{receipt.GenerationError, receipt.WritebackError, receipt.Message} {
				if msg != "" {
					item.Detail = truncateRunes(msg, 400)
					break
				}
			}
		}
		items = append(items, item)
	}
	if len(ids) > 0 {
		orders, err := s.repo.BillingOrdersByTaskIDs(userID, ids)
		if err != nil {
			return nil, err
		}
		tasks, err := s.repo.MCPTaskSummaries(userID, "", ids, 1)
		if err != nil {
			return nil, err
		}
		statuses := make(map[string]string, len(tasks))
		for _, task := range tasks {
			statuses[task.ID] = string(task.Status)
		}
		// A batch stores an individual receipt per generation, never double-count a reservation.
		for i := range items {
			item := &items[i]
			if len(item.TaskIDs) != 1 {
				continue
			}
			id := item.TaskIDs[0]
			item.TaskStatus = statuses[id]
			order := orders[id]
			switch order.Status {
			case model.BillingStatusSettled:
				item.Settled = &order.ActualAmountMicrocredits
			case model.BillingStatusRefunded:
				item.Refunded = true
				item.Settled = new(int64)
			}
		}
	}
	return map[string]any{"items": items, "page": page, "hasMore": more}, nil
}

func (s *Service) MCPListOperations(userID, kind string, page int) (any, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	if (kind != "" && kind != "generation") || page < 1 || page > 10000 {
		return nil, BadAuthRequest("请检查操作类型和页码")
	}
	return s.repo.ListMCPOperations(userID, "", nil, kind == "generation", page)
}
