package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func mcpTransferTools() []MCPServerTool {
	id := map[string]any{"type": "string", "minLength": 1, "maxLength": 80, "pattern": "^\\S+$"}
	team := map[string]any{"type": "string", "minLength": 1, "maxLength": 36, "pattern": "^\\S+$"}
	mode := map[string]any{"type": "string", "enum": []string{"internal", "portable"}, "description": "internal 站内轻量包，portable 含文件的完整包"}
	ids := map[string]any{"type": "array", "items": id, "minItems": 1, "maxItems": 100, "uniqueItems": true}
	point := map[string]any{"type": "number", "minimum": -10000000, "maximum": 10000000}
	target := mcpObject(map[string]any{"canvasId": id, "revision": map[string]any{"type": "integer", "minimum": 1}, "x": point, "y": point}, "canvasId", "revision")
	var tools []MCPServerTool
	add := func(name, description string, readOnly bool, fields map[string]any, required ...string) {
		scopes := []string{"read", "write", "resources", "transfer"}
		if strings.HasPrefix(name, "transfer_team_") {
			scopes = append(scopes, "team_transfer")
		}
		if !readOnly {
			fields["idempotencyKey"] = map[string]any{"type": "string", "minLength": 8, "maxLength": 128}
			required = append(required, "idempotencyKey")
		}
		tools = append(tools, MCPServerTool{Name: name, Description: description, InputSchema: mcpObject(fields, required...), ReadOnly: readOnly, Scopes: scopes})
	}
	add("transfer_team_list", "列出本人有权管理且可转交画布的团队和小组。", true, map[string]any{})
	add("transfer_team_canvases", "列出本人管理的团队内画布的编号、标题和修订号，每页 30 张。", true,
		map[string]any{"teamId": team, "page": map[string]any{"type": "integer", "minimum": 1, "maximum": 10000}, "search": map[string]any{"type": "string", "maxLength": 160}}, "teamId")
	add("transfer_status", "按当前授权的工作单查询进度。awaiting_web 表示仍需用户在网站继续，不能据此认定文件已下载或导入已完成。", true, map[string]any{"workId": id}, "workId")
	for _, space := range []struct{ prefix, name string }{{"transfer_", "个人"}, {"transfer_team_", "团队"}} {
		export := map[string]any{"canvasIds": ids, "mode": mode}
		imp := map[string]any{"mode": mode, "target": target}
		required := []string{"mode"}
		if space.prefix == "transfer_team_" {
			export["teamId"], imp["teamId"] = team, team
			required = append(required, "teamId")
		}
		add(space.prefix+"export", "请求导出"+space.name+"空间已保存的画布、素材和所需版本。审批后由用户在网站下载，领取凭证仅在网站处理。", false, export, append(required, "canvasIds")...)
		add(space.prefix+"import", "请求向"+space.name+"空间导入画布包。默认新建画布，合并时须指定 target 及其当前修订号。审批后由用户在网站选择 ZIP，不传文件、路径或凭证。", false, imp, required...)
	}
	add("transfer_team_copy", "在本人管理的不同空间间站内复制画布与所含素材。来源和目标至少一端指定团队，省略的一端为个人空间。默认新建，合并须提供 target 及其修订号。仅网站审批后执行。", false,
		map[string]any{"sourceTeamId": team, "targetTeamId": team, "canvasIds": ids, "target": target}, "canvasIds")
	add("transfer_team_publish", "申请把一项个人文本、图片、音频或视频素材发布到本人管理的团队，已发布的素材将新增版本。须在网站逐项确认。", false,
		map[string]any{"teamId": team, "assetId": id}, "teamId", "assetId")
	return tools
}

func (s *Service) mcpTransferTool(ctx context.Context, p *MCPAccessPrincipal, name string, args map[string]any) (any, error) {
	if !p.HasScope("transfer") || !p.HasScope("read") || !p.HasScope("write") || !p.HasScope("resources") || len(p.CanvasIDs) > 0 ||
		(strings.HasPrefix(name, "transfer_team_") && !p.HasScope("team_transfer")) {
		return nil, Forbidden("该授权不能跨空间或跨画布转交内容")
	}
	switch name {
	case "transfer_team_list":
		teams, err := s.repo.WithContext(ctx).TeamsForUser(p.UserID)
		if err != nil {
			return nil, err
		}
		rows := []map[string]any{}
		for _, team := range teams {
			if team.Role == model.TeamOwner && team.OwnerUserID == p.UserID {
				rows = append(rows, map[string]any{"teamId": team.ID, "name": team.Name, "parentName": team.ParentName})
			}
		}
		return map[string]any{"items": rows}, nil
	case "transfer_team_canvases":
		teamID := stringValue(args["teamId"])
		if teamID == "" {
			return nil, BadAuthRequest("请选择团队")
		}
		owner, _, err := mcpTransferSpace(s.repo.WithContext(ctx), p.UserID, teamID)
		if err != nil {
			return nil, err
		}
		page, err := s.UserCanvasProjectsPage(owner, max(1, mcpInt(args, "page")), 30, "", stringValue(args["search"]), "updated", "tutorial")
		if err != nil {
			return nil, err
		}
		rows := []map[string]any{}
		for _, row := range page.Projects {
			rows = append(rows, map[string]any{"id": row.ID, "title": row.Title, "revision": row.Revision})
		}
		return map[string]any{"projects": rows, "page": page.Page, "hasMore": page.HasMore, "total": page.Total}, nil
	case "transfer_status":
		return s.mcpTransferStatus(ctx, p, stringValue(args["workId"]))
	}
	return s.prepareMCPWork(ctx, p, name, args)
}

func mcpTransferSpace(repo *repository.Repository, userID, teamID string) (string, string, error) {
	if userID == "" {
		return "", "", Unauthorized("请先登录")
	}
	if _, isTeam := model.TeamIDFromContentKey(userID); isTeam {
		return "", "", Forbidden("请使用本人登录账号操作转交")
	}
	if teamID == "" {
		return userID, "个人空间", nil
	}
	team, err := repo.TeamForUser(teamID, userID)
	if err != nil {
		return "", "", teamNotFound(err)
	}
	if team.Role != model.TeamOwner || team.OwnerUserID != userID {
		return "", "", Forbidden("仅团队所有者可以转交该空间的画布和素材")
	}
	name := team.Name
	if team.ParentName != "" {
		name = team.ParentName + " / " + name
	}
	return model.TeamContentKey(team.ID), name, nil
}

// 只有已保存的编号和目标进入工作单。站内凭证、本机文件和画稿沿用网站传输通道。
type mcpTransferRequest struct {
	Mode         string               `json:"mode"`
	TeamID       string               `json:"teamId"`
	SourceTeamID string               `json:"sourceTeamId"`
	TargetTeamID string               `json:"targetTeamId"`
	CanvasIDs    []string             `json:"canvasIds"`
	AssetID      string               `json:"assetId"`
	Target       CanvasTransferTarget `json:"target"`
	action       string
}

func decodeMCPTransfer(tool, raw string) (mcpTransferRequest, error) {
	var req mcpTransferRequest
	if json.Unmarshal([]byte(raw), &req) != nil {
		return req, BadAuthRequest("转交参数无效")
	}
	switch tool {
	case "transfer_export", "transfer_team_export":
		req.action, req.SourceTeamID = "export", req.TeamID
	case "transfer_import", "transfer_team_import":
		req.action, req.TargetTeamID = "import", req.TeamID
	case "transfer_team_copy":
		req.action, req.Mode = "copy", "internal"
		if req.SourceTeamID == req.TargetTeamID {
			return req, BadAuthRequest("请选择不同的来源和目标空间，至少一端须为团队")
		}
	case "transfer_team_publish":
		req.action, req.TargetTeamID = "publish", req.TeamID
	default:
		return req, BadAuthRequest("不支持的转交操作")
	}
	if req.action != "copy" && strings.HasPrefix(tool, "transfer_team_") != (req.TeamID != "") {
		return req, BadAuthRequest("请明确指定操作空间")
	}
	if req.action != "publish" && req.Mode != "internal" && req.Mode != "portable" {
		return req, BadAuthRequest("请选择站内包或完整包")
	}
	return req, nil
}

func (s *Service) describeTransferWork(ctx context.Context, userID, tool string, args map[string]any) (mcpWorkSpec, error) {
	req, err := decodeMCPTransfer(tool, transferJSON(args))
	if err != nil {
		return mcpWorkSpec{}, err
	}
	return req.describe(s.repo.WithContext(ctx), userID)
}

func (req mcpTransferRequest) describe(repo *repository.Repository, userID string) (mcpWorkSpec, error) {
	var spec mcpWorkSpec
	source, from, err := mcpTransferSpace(repo, userID, req.SourceTeamID)
	if err != nil {
		return spec, err
	}
	target, to, err := mcpTransferSpace(repo, userID, req.TargetTeamID)
	if err != nil {
		return spec, err
	}
	if req.action == "publish" {
		return req.publication(repo, userID, to)
	}
	mode := "站内包"
	if req.Mode == "portable" {
		mode = "完整包"
	}
	switch req.action {
	case "import":
		from, spec.Title = "网站选取的"+mode, "导入画布"+mode
	case "export":
		to, spec.Title = "本机下载", "导出画布"+mode
	case "copy":
		spec.Title = "跨空间转交画布和素材"
	}
	details := map[string]any{"action": req.action, "mode": req.Mode, "sourceName": from, "targetName": to}
	if req.TeamID != "" {
		details["teamId"] = req.TeamID
	}
	if req.action == "copy" {
		details["sourceTeamId"], details["targetTeamId"] = req.SourceTeamID, req.TargetTeamID
	}
	spec.TargetID = firstNonEmpty(req.TargetTeamID, "personal")
	if req.action != "import" {
		if len(req.CanvasIDs) < 1 || len(req.CanvasIDs) > 100 {
			return spec, BadAuthRequest("请选择 1–100 张画布")
		}
		revisions := make(map[string]int64, len(req.CanvasIDs))
		canvases := make([]map[string]any, 0, len(req.CanvasIDs))
		for _, id := range req.CanvasIDs {
			row, err := repo.CanvasProjectMetadataForUser(source, id)
			if err != nil {
				return spec, err
			}
			if row.Revision < 1 || revisions[id] != 0 {
				return spec, BadAuthRequest("画布版本无效或重复")
			}
			revisions[id] = row.Revision
			canvases = append(canvases, map[string]any{"id": id, "title": row.Title, "revision": row.Revision})
		}
		details["canvasIds"], details["revisions"], details["canvases"] = req.CanvasIDs, revisions, canvases
		from += fmt.Sprintf("的 %d 张画布及关联素材", len(req.CanvasIDs))
	}
	if req.action == "export" {
		spec.TargetID = req.CanvasIDs[0]
		if req.Mode == "internal" {
			to += "，持包者在 30 天内可领取"
		} else {
			to += "，含实际媒体文件，可跨站使用"
		}
	} else {
		details["target"] = req.Target
		if id := req.Target.CanvasID; id != "" {
			row, err := repo.CanvasProjectMetadataForUser(target, id)
			if err != nil {
				return spec, err
			}
			if req.Target.Revision == nil || *req.Target.Revision != row.Revision {
				return spec, transferError(409, "transfer_target_conflict", "目标画布已变化，请重新核对版本")
			}
			spec.TargetID, details["targetTitle"] = id, row.Title
			to += fmt.Sprintf("，合并到「%s」第 %d 版", row.Title, row.Revision)
		} else {
			to += "，新建画布"
		}
		to += "，副本占用接收空间容量"
	}
	spec.Summary, spec.Details = from+" → "+to, details
	spec.Fingerprint = mcpWorkFingerprint([]any{userID, details})
	return spec, nil
}

func (req mcpTransferRequest) publication(repo *repository.Repository, userID, teamName string) (mcpWorkSpec, error) {
	var spec mcpWorkSpec
	source, err := repo.AssetForUser(userID, req.AssetID)
	if err != nil {
		return spec, err
	}
	if source.Status == model.AssetVersionStatusArchived || source.Category == model.AssetCategoryArk ||
		!slices.Contains([]string{"text", "image", "video", "audio"}, source.Kind) {
		return spec, BadAuthRequest("仅支持未归档、可共享的文本、图片、视频和音频素材")
	}
	target, err := repo.PublishedAssetForSource(req.TeamID, userID, source.ID)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return spec, err
	}
	description := "，创建团队素材"
	details := map[string]any{
		"action": "publish", "sourceName": "个人空间", "targetName": teamName, "teamId": req.TeamID,
		"assetId": source.ID, "title": source.Title, "kind": source.Kind, "versionId": source.PrimaryVersionID,
	}
	if err == nil {
		if target.Status == model.AssetVersionStatusArchived {
			return spec, BadAuthRequest("请先恢复团队中已归档的素材")
		}
		details["targetAssetId"], details["targetVersionId"] = target.ID, target.PrimaryVersionID
		description = "，为已发布素材新增版本"
	}
	return mcpWorkSpec{
		Title: "向团队发布个人素材", TargetID: req.TeamID, Details: details,
		Summary:     fmt.Sprintf("个人素材「%s」 → %s%s", source.Title, teamName, description),
		Fingerprint: mcpWorkFingerprint([]any{userID, details, source, target}),
	}, nil
}
