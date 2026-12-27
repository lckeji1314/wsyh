package app

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const mcpTransferPrefix = "mcp-"

func mcpTransferExportID(userID, workID string) string {
	return cloudAgentID(userID, "mcp-transfer-export:"+workID)
}

func (s *Service) executeTransferWork(ctx context.Context, work *model.MCPWorkAction, args map[string]any) (any, error) {
	if work == nil || work.Status != "executing" || work.ID == "" || !work.ExpiresAt.After(time.Now()) {
		return nil, Forbidden("转交工作单未获批准或已过期")
	}
	req, err := decodeMCPTransfer(work.ToolName, transferJSON(args))
	if err != nil {
		return nil, err
	}
	spec, err := req.describe(s.repo.WithContext(ctx), work.UserID)
	if err != nil {
		return nil, err
	}
	if spec.Fingerprint != work.Fingerprint {
		return nil, creationConflict("转交范围或版本已变化，请重新发起审批")
	}
	switch req.action {
	case "publish":
		result, err := s.PublishTeamAssets(ctx, work.UserID, req.TeamID, PublishTeamAssetsRequest{
			AssetIDs: []string{req.AssetID}, IdempotencyKey: mcpTransferPrefix + work.ID, workID: work.ID,
		})
		if err != nil {
			return nil, err
		}
		item := result.Results[0]
		if item.Error != nil {
			return nil, transferError(409, item.Error.Reason, item.Error.Msg)
		}
		if item.Asset == nil || item.Asset.ID == "" || item.Asset.PrimaryVersionID == "" {
			return nil, creationConflict("团队素材尚未发布，请核对发布状态")
		}
		return mcpPublicationReceipt(req.TeamID, item.PublicationID, item.Asset.ID, item.Asset.PrimaryVersionID), nil
	case "copy":
		return s.copyMCPTransfer(ctx, work, req, spec.Details["revisions"].(map[string]int64))
	default:
		// 浏览器还须选择文件或补齐本机画稿并下载。只有核对真实回执后才能完成。
		work.Status = "awaiting_web"
		return spec.Details, nil
	}
}

// 跨空间传输在服务内使用一次站内包。凭证不落工作单，提交时关闭临时包并释放对象引用。
func (s *Service) copyMCPTransfer(ctx context.Context, work *model.MCPWorkAction, req mcpTransferRequest, revisions map[string]int64) (any, error) {
	exported, err := s.CreateCanvasTransferExport(work.UserID, CanvasTransferExportRequest{
		CanvasIDs: req.CanvasIDs, Mode: "internal", WorkID: work.ID, Revisions: revisions, teamCopy: true,
	}, req.SourceTeamID)
	if err != nil {
		return nil, err
	}
	closeExport := func() error { return s.CloseCanvasTransferExport(work.UserID, exported.ID, req.SourceTeamID) }
	if err := ctx.Err(); err != nil {
		return nil, errors.Join(err, closeExport())
	}
	prepared, err := s.PrepareCanvasTransferImport(work.UserID, CanvasTransferImportRequest{
		RequestID: mcpTransferPrefix + work.ID, Manifest: exported.Manifest, Target: req.Target, sourceTeamID: req.SourceTeamID,
	}, req.TargetTeamID)
	if err != nil {
		return nil, errors.Join(err, closeExport())
	}
	state, err := s.commitCanvasTransferImport(work.UserID, prepared.ID, req.SourceTeamID, req.TargetTeamID)
	if err != nil {
		_, cleanup := s.CancelCanvasTransferImport(work.UserID, prepared.ID, req.TargetTeamID)
		return nil, errors.Join(err, cleanup, closeExport())
	}
	return mcpTransferImportReceipt(state), nil
}

// 两个团队可能同时互相转交。先按公司和小组编号统一加锁，再锁接收空间容量与工作单。
// 来源参数仅来自服务端，不能代替写入时核对工作单中的两端身份。
func (scope transferScope) storageWriteFrom(repo *repository.Repository, sourceTeamID string, write func(*repository.Repository) error) error {
	if sourceTeamID == "" {
		return scope.storageWrite(repo, write)
	}
	order := map[string]string{}
	for _, id := range []string{sourceTeamID, scope.teamID} {
		if id == "" {
			continue
		}
		team, err := repo.TeamForUser(id, scope.actorID)
		if err != nil {
			return teamNotFound(err)
		}
		order[firstNonEmpty(team.ParentID, id)+"\x00"+id] = id
	}
	return repo.Transaction(func(tx *repository.Repository) error {
		for _, key := range slices.Sorted(maps.Keys(order)) {
			if _, err := tx.LockTeam(order[key]); err != nil {
				return teamNotFound(err)
			}
		}
		return scope.storageWrite(tx, write)
	})
}

// 在已有迁移或发布事务内复核账号、原授权、工作单有效期，以及审批时看到的来源与目标。
// 通过普通画布入口修改目标版本也不能沿用原工作单。
func (s *Service) lockTransferWork(tx *repository.Repository, userID, workID string) (mcpTransferRequest, mcpWorkSpec, error) {
	var req mcpTransferRequest
	var spec mcpWorkSpec
	// 与授权撤销及审批保持一致，先锁来源，然后锁定并重读工作单。
	work, err := tx.MCPWorkAction(userID, workID)
	if err != nil {
		return req, spec, err
	}
	if err = s.lockWorkSource(tx, work); err != nil {
		return req, spec, err
	}
	work, err = tx.LockMCPWorkAction(userID, workID)
	if err != nil {
		return req, spec, err
	}
	if _, err := workArguments(work); err != nil {
		return req, spec, err
	}
	req, err = decodeMCPTransfer(work.ToolName, work.ArgumentsJSON)
	if err != nil {
		return req, spec, err
	}
	status := "awaiting_web"
	if req.action == "copy" || req.action == "publish" {
		status = "executing"
	}
	if work.Status != status || !work.ExpiresAt.After(time.Now()) {
		return req, spec, Forbidden("转交工作单未获批准、已结束或已过期")
	}
	spec, err = req.describe(tx, userID)
	if err == nil && spec.Fingerprint != work.Fingerprint {
		err = creationConflict("转交范围、画布或素材版本已变化，请重新发起审批")
	}
	return req, spec, err
}

// 与创建导入会话或导出包同事务保存编号，刷新后可继续传输。此时仍是 awaiting_web。
func recordMCPTransferProgress(tx *repository.Repository, actorID, workID, field, id string) error {
	work, err := tx.MCPWorkAction(actorID, workID)
	if err != nil {
		return err
	}
	var result map[string]any
	if json.Unmarshal([]byte(work.ResultJSON), &result) != nil || result == nil {
		return creationConflict("工作单传输指令不可用")
	}
	if previous, exists := result[field]; exists {
		if previous != id {
			return creationConflict("该工作单已绑定其他传输记录")
		}
		return nil
	}
	result[field] = id
	work.ResultJSON = transferJSON(result)
	return tx.UpdateMCPWorkAction(work, "awaiting_web")
}

func (s *Service) checkMCPTransferExport(tx *repository.Repository, scope transferScope, export CanvasTransferExportRequest) error {
	req, spec, err := s.lockTransferWork(tx, scope.actorID, export.WorkID)
	if err != nil {
		return err
	}
	revisions, ok := spec.Details["revisions"].(map[string]int64)
	if !ok || (req.action != "export" && req.action != "copy") || (req.action == "copy") != export.teamCopy ||
		req.SourceTeamID != scope.teamID || req.Mode != export.Mode || !slices.Equal(req.CanvasIDs, export.CanvasIDs) || !maps.Equal(revisions, export.Revisions) {
		return Forbidden("导出空间、模式或画布版本与工作单不一致")
	}
	// 同一工作单只生成一次凭证。导出 ID 与工作单稳定绑定，不接受网页指定的 ID。
	_, err = tx.CanvasTransferExport(mcpTransferExportID(scope.actorID, export.WorkID), false)
	if err == nil {
		return creationConflict("该工作单已生成导出包，请核对原下载或重新发起审批")
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	if !export.teamCopy {
		return recordMCPTransferProgress(tx, scope.actorID, export.WorkID, "exportId", mcpTransferExportID(scope.actorID, export.WorkID))
	}
	return nil
}

func (s *Service) checkMCPTransferImport(tx *repository.Repository, scope transferScope, record *model.CanvasTransferImport) error {
	workID, linked := strings.CutPrefix(record.RequestID, mcpTransferPrefix)
	if !linked {
		return nil
	}
	req, _, err := s.lockTransferWork(tx, scope.actorID, workID)
	if err != nil {
		return err
	}
	if (req.action != "import" && req.action != "copy") || req.TargetTeamID != scope.teamID ||
		req.Mode != record.Mode || transferJSON(req.Target) != record.TargetJSON {
		return Forbidden("导入空间、模式或目标与工作单不一致")
	}
	if req.action == "copy" {
		if record.ExportID != mcpTransferExportID(scope.actorID, workID) {
			return Forbidden("转交来源与工作单不一致")
		}
		// 当前事务已锁定接收空间，导入依赖的团队来源也必须仍由发起人管理。
		source := transferScope{actorID: scope.actorID, teamID: req.SourceTeamID}
		return source.authorize(tx, true)
	}
	if record.Status == "prepared" {
		return recordMCPTransferProgress(tx, scope.actorID, workID, "importId", record.ID)
	}
	return nil
}

func (s *Service) checkMCPTeamPublication(tx *repository.Repository, actorID, teamID, sourceID, workID string) error {
	if workID == "" {
		return nil
	}
	if _, err := tx.LockPersonalAssetForTeamPublication(actorID, sourceID); err != nil {
		return teamNotFound(err)
	}
	req, _, err := s.lockTransferWork(tx, actorID, workID)
	if err != nil {
		return err
	}
	if req.action != "publish" || req.TeamID != teamID || req.AssetID != sourceID {
		return Forbidden("发布空间或素材与工作单不一致")
	}
	return nil
}
