package app

import (
	"context"
	"encoding/json"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func mcpStoredSpec(row *model.MCPWorkAction) (mcpWorkSpec, error) {
	var spec mcpWorkSpec
	if json.Unmarshal([]byte(row.SummaryJSON), &spec) != nil || spec.Title == "" || spec.Fingerprint == "" ||
		spec.Fingerprint != row.Fingerprint || row.AmountMicrocredits != spec.AmountMicrocredits || row.CapMicrocredits != spec.CapMicrocredits {
		return spec, creationConflict("工作单摘要不完整，请核对操作记录")
	}
	return spec, nil
}

// Project the exact scoped response. Raw arguments, credentials and transfer
// manifests must never become part of a client-visible operation log.
func mcpWorkView(row *model.MCPWorkAction, website, detail bool) (map[string]any, error) {
	spec, err := mcpStoredSpec(row)
	if err != nil {
		return nil, err
	}
	status := row.Status
	if (status == "pending" || status == "awaiting_web") && !row.ExpiresAt.After(time.Now().UTC()) {
		status = "expired"
	}
	if !detail {
		spec.Details = nil
	}
	v := map[string]any{
		"id": row.ID, "workId": row.ID, "sourceType": row.SourceType, "sourceName": row.SourceName,
		"toolName": row.ToolName, "targetId": row.TargetID, "status": status, "fingerprint": row.Fingerprint,
		"summary": spec, "createdAt": row.CreatedAt, "updatedAt": row.UpdatedAt, "expiresAt": row.ExpiresAt,
		"approvalUrl": "/mcp?work=" + row.ID,
	}
	if row.ErrorMessage != "" {
		v["error"] = row.ErrorMessage
	}
	if detail && (status == "completed" || status == "submitted" || status == "failed" || (website && status == "awaiting_web")) && row.ResultJSON != "" && row.ResultJSON != "{}" {
		var result any
		if json.Unmarshal([]byte(row.ResultJSON), &result) != nil {
			return nil, creationConflict("工作单回执不完整，请核对任务")
		}
		v["result"] = result
	}
	return v, nil
}

func (s *Service) BridgeWorkStatus(device *model.BridgeDevice, id string) (any, error) {
	if err := s.requireActiveBridgeDevice(device); err != nil {
		return nil, err
	}
	if device.Paused || device.RevokedAt != nil {
		return nil, Forbidden("当前设备已停用")
	}
	row, err := s.repo.MCPWorkAction(device.UserID, id)
	if err != nil {
		return nil, MCPPublicError(err)
	}
	if row.SourceType != "bridge" || row.SourceID != device.ID || row.SourceRevision != device.GrantRevision || !bridgeWorkTool(row.ToolName) {
		return nil, NotFound("此设备没有该工作单")
	}
	if err = s.requireBridgeDrama(device); err != nil {
		return nil, err
	}
	return mcpWorkView(row, false, true)
}

func (s *Service) GetMCPWork(ctx context.Context, userID, id string) (any, error) {
	row, err := s.repo.WithContext(ctx).MCPWorkAction(userID, id)
	if err != nil {
		return nil, MCPPublicError(err)
	}
	return mcpWorkView(row, true, true)
}

func (s *Service) ListMCPWork(ctx context.Context, userID, status string, page int) (any, error) {
	return s.listMCPWork(ctx, userID, nil, status, page)
}

func (s *Service) listMCPWork(ctx context.Context, userID string, p *MCPAccessPrincipal, status string, page int) (any, error) {
	if userID == "" || page < 1 || page > 10000 {
		return nil, BadAuthRequest("请检查账号和分页")
	}
	switch status {
	case "", "pending", "executing", "submitted", "completed", "failed", "rejected", "expired", "revoked", "awaiting_web":
	default:
		return nil, BadAuthRequest("请选择有效的工作单状态")
	}
	var reader *repository.MCPWorkReader
	if p != nil {
		reader = &repository.MCPWorkReader{TokenID: p.TokenID, CredentialID: p.CredentialID, Revision: p.Revision}
		for _, def := range s.mcpAdditionalTools(p.HasScope, len(p.CanvasIDs) > 0) {
			if !def.ReadOnly {
				reader.Tools = append(reader.Tools, def.Name)
			}
		}
	}
	repo := s.repo.WithContext(ctx)
	if err := repo.ExpireMCPWork(userID, time.Now().UTC()); err != nil {
		return nil, err
	}
	rows, total, err := repo.ListMCPWorkActions(userID, status, page, reader)
	if err != nil {
		return nil, err
	}
	items := make([]map[string]any, 0, len(rows))
	for i := range rows {
		view, err := mcpWorkView(&rows[i], p == nil, p == nil)
		if err != nil {
			return nil, err
		}
		items = append(items, view)
	}
	return map[string]any{"items": items, "total": total, "page": page, "pageSize": 20, "hasMore": int64(page*20) < total}, nil
}
