package app

import (
	"encoding/json"
	"fmt"
	"slices"

	"yingce/backend/internal/assets"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Resolve only the primary file. Covers, history and URLs in descriptive metadata
// are not authoritative resource bindings.
func mcpAssetResources(repo *repository.Repository, userID string, rows []model.Asset) (map[string]model.Resource, error) {
	byAsset := make(map[string]string, len(rows))
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		var payload struct{ Data struct{ StorageKey string } }
		if json.Unmarshal([]byte(row.PayloadJSON), &payload) != nil {
			continue
		}
		if id := assets.ResourceID(payload.Data.StorageKey); id != "" {
			byAsset[row.ID] = id
			ids = append(ids, id)
		}
	}
	files, err := repo.ResourcesForUserIDs(userID, ids)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]model.Resource, len(files))
	for _, file := range files {
		byID[file.ID] = file
	}
	out := make(map[string]model.Resource, len(rows))
	for id, key := range byAsset {
		if file, ok := byID[key]; ok {
			out[id] = file
		}
	}
	return out, nil
}

func (s *Service) mcpListAssets(userID string, args map[string]any, limit int) (any, error) {
	page := max(1, mcpInt(args, "page"))
	filter := repository.UserAssetPageFilter{Kind: stringValue(args["kind"]), Category: stringValue(args["category"]), Query: stringValue(args["query"]), Status: "active"}
	if folder, ok := args["folderId"].(string); ok {
		filter.FolderID = &folder
	}
	rows, total, err := s.repo.UserAssetsPage(userID, page, limit, filter)
	if err != nil {
		return nil, err
	}
	files, err := mcpAssetResources(s.repo, userID, rows)
	if err != nil {
		return nil, err
	}
	items := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		item := map[string]any{}
		if file, ok := files[row.ID]; ok {
			item = mcpResourceSummary(&file)
			item["canInsert"] = mcpInsertableAsset(row, file)
		} else {
			item["canInsert"] = false
		}
		item["assetId"], item["kind"], item["title"], item["category"], item["folderId"], item["updatedAt"] = row.ID, row.Kind, row.Title, row.Category, row.FolderID, row.UpdatedAt
		items = append(items, item)
	}
	result := map[string]any{"items": items, "page": page, "total": total, "hasMore": int64(page*limit) < total}
	if page == 1 {
		rows, err := s.AssetFolders(userID)
		if err != nil {
			return nil, err
		}
		folders := make([]map[string]string, 0, len(rows))
		for _, folder := range rows {
			folders = append(folders, map[string]string{"id": folder.ID, "name": folder.Name})
		}
		result["folders"] = folders
	}
	return result, nil
}

func mcpInsertableAsset(row model.Asset, file model.Resource) bool {
	kind := normalizeResourceKind(file.Kind, file.MimeType)
	// Uploaded GLB/glTF files can be stored as "file", unlike generated models.
	if kind == "file" && (file.MimeType == "model/gltf-binary" || file.MimeType == "model/gltf+json") {
		kind = "model"
	}
	return row.Status != model.AssetVersionStatusArchived && file.Status == model.ResourceStatusReady && row.Kind == kind && slices.Contains([]string{"image", "video", "audio", "model"}, kind)
}

// The MCP write transaction already holds the token and canvas locks, and
// replays an existing receipt before attempting to insert any nodes.
func mcpAddCanvasAssets(repo *repository.Repository, userID, canvasID string, call cloudAgentCall, policy RuntimePolicySetting, _ ...cloudAgentMutationRecorder) (any, error) {
	var args struct {
		AssetIDs     []string
		SnapshotHash string
	}
	if err := json.Unmarshal([]byte(call.Function.Arguments), &args); err != nil {
		return nil, err
	}
	if len(args.AssetIDs) == 0 || len(args.AssetIDs) > 20 {
		return nil, BadAuthRequest("每次请选择 1 到 20 个素材")
	}
	canvas, err := repo.CanvasProjectForUser(userID, canvasID)
	if err != nil {
		return nil, err
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		return nil, err
	}
	if args.SnapshotHash != cloudAgentCanvasHash(doc) {
		return nil, creationConflict("画布已变化，请重新读取画布后再添加素材")
	}
	rows, err := repo.AssetsForUserIDs(userID, args.AssetIDs)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]model.Asset, len(rows))
	for _, row := range rows {
		byID[row.ID] = row
	}
	files, err := mcpAssetResources(repo, userID, rows)
	if err != nil {
		return nil, err
	}
	ops := make([]agentCanvasOp, 0, len(args.AssetIDs))
	for _, id := range args.AssetIDs {
		row, ok := byID[id]
		if !ok || !mcpInsertableAsset(row, files[id]) {
			return nil, BadAuthRequest("请选择本人素材库中已就绪的图片、视频、音频或 3D 模型")
		}
		ops = append(ops, agentCanvasOp{Type: "add_node", ID: newID(), NodeType: row.Kind, Title: &row.Title})
	}
	preview, err := applyCloudAgentCanvasPlan(doc, ops)
	if err != nil {
		return nil, err
	}
	nodes := creationMaps(doc["nodes"])
	for i, op := range ops {
		id := args.AssetIDs[i]
		file := files[id]
		node := cloudAgentNodeByID(nodes, op.ID)
		meta, ok := node["metadata"].(map[string]any)
		if !ok {
			return nil, BadAuthRequest("无法写入素材节点")
		}
		meta["assetId"], meta["storageKey"], meta["content"], meta["status"] = id, "resource:"+file.ID, resourceFileURL(file.ID), "success"
		meta["mimeType"], meta["bytes"] = file.MimeType, file.Size
		if file.DurationMs > 0 {
			meta["durationMs"] = file.DurationMs
		}
		if file.Width > 0 && file.Height > 0 && (op.NodeType == "image" || op.NodeType == "video") {
			meta["naturalWidth"], meta["naturalHeight"] = file.Width, file.Height
			if width, ok := node["width"].(float64); ok && width > 0 {
				node["height"] = width * float64(file.Height) / float64(file.Width)
			}
		}
		if op.NodeType == "model" {
			meta["fileName"] = "model.glb"
			if file.MimeType == "model/gltf+json" {
				meta["fileName"] = "model.gltf"
			}
		}
	}
	if err = saveCloudAgentDocument(repo, canvas, doc, policy); err != nil {
		return nil, err
	}
	return map[string]any{"canvasId": canvasID, "snapshotHash": cloudAgentCanvasHash(doc), "committed": true, "summary": fmt.Sprintf("添加 %d 个素材节点", len(ops)), "preview": cloudAgentCanvasAppliedPreview(cloudAgentCanvasApprovalPreview(preview))}, nil
}
