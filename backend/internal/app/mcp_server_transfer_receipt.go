package app

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func mcpPublicationReceipt(teamID, publicationID, assetID, versionID string) map[string]any {
	return map[string]any{"teamId": teamID, "publicationId": publicationID, "assetId": assetID, "versionId": versionID}
}

// 直接转交的结果和业务写入在同一事务提交。进程中断后，已产生的副本不会停留在执行中。
func completeMCPTransferCopy(tx *repository.Repository, scope transferScope, record *model.CanvasTransferImport, state CanvasTransferImportStatus) error {
	workID, linked := strings.CutPrefix(record.RequestID, mcpTransferPrefix)
	if !linked || record.Mode != "internal" {
		return nil
	}
	work, err := tx.MCPWorkAction(scope.actorID, workID)
	if err != nil || work.ToolName != "transfer_team_copy" {
		return err
	}
	req, err := decodeMCPTransfer(work.ToolName, work.ArgumentsJSON)
	if err != nil {
		return err
	}
	source, _, err := mcpTransferSpace(tx, scope.actorID, req.SourceTeamID)
	if err != nil {
		return err
	}
	if err := tx.DisableCanvasTransferExport(source, record.ExportID); err != nil {
		return err
	}
	work.Status, work.ResultJSON = "completed", transferJSON(mcpTransferImportReceipt(state))
	return tx.UpdateMCPWorkAction(work, "executing")
}

// 只回传业务编号和计数。导入结果中含成套画布、素材和媒体地址，不能原样返回外部客户端。
func mcpTransferImportReceipt(state CanvasTransferImportStatus) map[string]any {
	result := map[string]any{
		"mode": state.Mode, "importId": state.ID, "transferStatus": state.Status,
		"projectCount": state.ProjectCount, "assetCount": state.AssetCount,
		"fileCount": len(state.Files), "completedFiles": len(state.CompletedFiles),
	}
	if state.Result != nil && state.Status == "succeeded" {
		ids := []string{}
		for _, item := range state.Result.Projects {
			if id, ok := item["id"].(string); ok && id != "" {
				ids = append(ids, id)
			}
		}
		result["canvasIds"] = ids
		result["committed"] = true
	}
	return result
}

func (s *Service) mcpTransferProgress(ctx context.Context, work *model.MCPWorkAction, req mcpTransferRequest) (map[string]any, error) {
	repo := s.repo.WithContext(ctx)
	source, _, err := mcpTransferSpace(repo, work.UserID, req.SourceTeamID)
	if err != nil {
		return nil, err
	}
	target, _, err := mcpTransferSpace(repo, work.UserID, req.TargetTeamID)
	if err != nil {
		return nil, err
	}
	switch req.action {
	case "export":
		record, err := repo.CanvasTransferExport(mcpTransferExportID(work.UserID, work.ID), false)
		if err != nil {
			return nil, err
		}
		if record.UserID != source || record.Mode != req.Mode {
			return nil, Forbidden("导出包与工作单不一致")
		}
		status := "prepared"
		if !record.Enabled {
			status = "closed"
		} else if !record.ExpiresAt.After(time.Now()) {
			status = "expired"
		} else if work.Status == "completed" {
			status = "download_requested"
		}
		var snapshot struct{ Projects, Assets, Files []struct{} }
		if err := json.Unmarshal([]byte(record.SnapshotJSON), &snapshot); err != nil {
			return nil, err
		}
		return map[string]any{
			"mode": record.Mode, "exportId": record.ID, "transferStatus": status, "packageExpiresAt": record.ExpiresAt,
			"projectCount": len(snapshot.Projects), "assetCount": len(snapshot.Assets), "fileCount": len(snapshot.Files),
		}, nil
	case "import", "copy":
		record, err := repo.CanvasTransferImportByRequest(target, mcpTransferPrefix+work.ID)
		if err != nil {
			return nil, err
		}
		if record.Mode != req.Mode || record.TargetJSON != transferJSON(req.Target) {
			return nil, creationConflict("导入目标与工作单不一致")
		}
		state, err := transferState(record)
		if err != nil {
			return nil, err
		}
		return mcpTransferImportReceipt(state), nil
	}
	return map[string]any{}, nil
}

func (s *Service) mcpTransferStatus(ctx context.Context, p *MCPAccessPrincipal, workID string) (any, error) {
	work, err := s.repo.WithContext(ctx).MCPWorkAction(p.UserID, workID)
	if err != nil {
		return nil, err
	}
	if !strings.HasPrefix(work.ToolName, "transfer_") || !s.canReadMCPWork(p, work) {
		return nil, NotFound("当前授权下找不到转交工作单")
	}
	// 终态会清理原始参数，业务迁移记录也有独立的保留期。历史查询使用审批摘要和已核实的回执。
	spec, err := mcpStoredSpec(work)
	if err != nil {
		return nil, err
	}
	req, err := decodeMCPTransfer(work.ToolName, transferJSON(spec.Details))
	if err != nil {
		return nil, err
	}
	status := work.Status
	if (status == "pending" || status == "awaiting_web") && !work.ExpiresAt.After(time.Now()) {
		status = "expired"
	}
	progress := map[string]any{}
	switch status {
	case "completed":
		for _, teamID := range []string{req.SourceTeamID, req.TargetTeamID} {
			if _, _, err := mcpTransferSpace(s.repo.WithContext(ctx), p.UserID, teamID); err != nil {
				return nil, err
			}
		}
		if json.Unmarshal([]byte(work.ResultJSON), &progress) != nil || progress == nil {
			return nil, creationConflict("转交回执无效，请核对操作记录")
		}
	case "awaiting_web", "executing":
		progress, err = s.mcpTransferProgress(ctx, work, req)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			progress = map[string]any{}
		} else if err != nil {
			return nil, err
		}
	}
	progress["workId"], progress["status"], progress["action"], progress["expiresAt"] = work.ID, status, req.action, work.ExpiresAt
	return progress, nil
}

func (s *Service) finishTransferWork(ctx context.Context, work *model.MCPWorkAction, receipt map[string]any) (any, error) {
	if work == nil || work.Status != "awaiting_web" || len(receipt) != 1 {
		return nil, BadAuthRequest("请提交当前传输工作单的唯一回执编号")
	}
	req, err := decodeMCPTransfer(work.ToolName, work.ArgumentsJSON)
	if err != nil {
		return nil, err
	}
	result, err := s.mcpTransferProgress(ctx, work, req)
	if err != nil {
		return nil, err
	}
	switch req.action {
	case "export":
		if receipt["exportId"] != result["exportId"] || result["transferStatus"] != "prepared" {
			return nil, creationConflict("导出包已失效或回执与当前工作单不一致")
		}
		// 浏览器只能确认发起了下载，不能证明用户最终保存到磁盘。
		result["transferStatus"] = "download_requested"
	case "import":
		if receipt["importId"] != result["importId"] || result["committed"] != true {
			return nil, creationConflict("导入尚未完成或回执与当前工作单不一致")
		}
	default:
		return nil, BadAuthRequest("此操作不接受网站传输回执")
	}
	return result, nil
}

func (s *Service) cancelTransferWork(ctx context.Context, work *model.MCPWorkAction) error {
	if work == nil || work.Status != "awaiting_web" {
		return BadAuthRequest("该工作单不在等待网站传输")
	}
	req, err := decodeMCPTransfer(work.ToolName, work.ArgumentsJSON)
	if err != nil {
		return err
	}
	scope, err := s.canvasTransferScope(work.UserID, []string{req.TeamID})
	if err != nil {
		return err
	}
	switch req.action {
	case "export":
		err = s.CloseCanvasTransferExport(work.UserID, mcpTransferExportID(work.UserID, work.ID), req.TeamID)
	case "import":
		var record *model.CanvasTransferImport
		record, err = s.repo.WithContext(ctx).CanvasTransferImportByRequest(scope.ownerKey, mcpTransferPrefix+work.ID)
		if err == nil {
			state, e := s.CancelCanvasTransferImport(work.UserID, record.ID, req.TeamID)
			if e != nil {
				return e
			}
			if state.Status == "succeeded" {
				// 取消请求与提交并发时，以已落库的成功结果为准，不能回滚已归接收方的资产。
				work.Status, work.ResultJSON = "completed", transferJSON(mcpTransferImportReceipt(state))
			}
		}
	default:
		return BadAuthRequest("此操作不支持取消网页传输")
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	return err
}
