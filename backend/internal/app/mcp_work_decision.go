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

// The approval endpoint is cookie-only. External clients can read a receipt,
// never invoke this operation through the tool registry.
func (s *Service) DecideMCPWork(ctx context.Context, userID, id, decision, fingerprint string, amount, cap int64, personConsent bool) (any, error) {
	if userID == "" || id == "" || (decision != "approve" && decision != "reject") {
		return nil, BadAuthRequest("请选择工作单和处理方式")
	}
	repo := s.repo.WithContext(ctx)
	row, err := repo.MCPWorkAction(userID, id)
	if err != nil {
		return nil, err
	}
	if fingerprint == "" || row.Fingerprint != fingerprint || row.CapMicrocredits != cap || row.AmountMicrocredits != amount {
		return nil, creationConflict("审批版本或积分上限不符，请刷新工作单")
	}
	if row.Status != "pending" {
		return decidedWorkView(row, decision)
	}
	if !row.ExpiresAt.After(time.Now().UTC()) {
		return nil, creationConflict("审批已过期，请重新准备")
	}
	if decision == "approve" {
		if err = s.workFeature(row); err != nil {
			return nil, err
		}
		// Authorization check before any potentially expensive re-quote.
		if err = s.checkWorkSource(ctx, row); err != nil {
			return nil, err
		}
		spec, err := mcpStoredSpec(row)
		if err != nil {
			return nil, err
		}
		if spec.Direct {
			return nil, creationConflict("该操作无需审批")
		}
		if spec.PersonConsent && !personConsent {
			return nil, BadAuthRequest("请本人确认形象、声音与动作素材的使用授权")
		}
		args, err := workArguments(row)
		if err != nil {
			return nil, err
		}
		module := mcpAdditionalModule(row.ToolName)
		if module.describe == nil {
			return nil, Forbidden("不支持的审批类型")
		}
		check, err := module.describe(s, ctx, userID, row.ToolName, args)
		if err != nil {
			return nil, err
		}
		if check.Direct || check.Fingerprint != row.Fingerprint || check.TargetID != row.TargetID ||
			check.AmountMicrocredits != amount || check.CapMicrocredits != cap || check.PersonConsent != spec.PersonConsent || check.Estimate != spec.Estimate {
			return nil, creationConflict("计划、资源、费用或目标版本已变化，请重新准备并核对")
		}
	}
	claimed := false
	err = repo.Transaction(func(tx *repository.Repository) error {
		if decision == "approve" {
			if e := s.lockWorkSource(tx, row); e != nil {
				return e
			}
		}
		current, e := tx.LockMCPWorkAction(userID, id)
		if e != nil {
			return e
		}
		if current.Status != "pending" {
			row = current
			return nil
		}
		if !current.ExpiresAt.After(time.Now().UTC()) || current.Fingerprint != row.Fingerprint ||
			current.ArgumentsHash != row.ArgumentsHash || current.SourceRevision != row.SourceRevision ||
			current.AmountMicrocredits != amount || current.CapMicrocredits != cap {
			return creationConflict("工作单已变化或过期，请重新准备")
		}
		if decision == "reject" {
			current.Status = "rejected"
		} else {
			current.Status = "executing"
		}
		if e = tx.UpdateMCPWorkAction(current, "pending"); e != nil {
			return e
		}
		row = current
		claimed = true
		return nil
	})
	if err != nil {
		return nil, MCPPublicError(err)
	}
	if !claimed || decision == "reject" {
		return decidedWorkView(row, decision)
	}
	return s.executeMCPWork(ctx, row, true)
}

func decidedWorkView(row *model.MCPWorkAction, decision string) (any, error) {
	switch row.Status {
	case "executing", "submitted", "completed", "awaiting_web", "failed":
		if decision == "approve" {
			return mcpWorkView(row, true, true)
		}
	case "rejected":
		if decision == "reject" {
			return mcpWorkView(row, true, true)
		}
	}
	return nil, creationConflict("当前工作单已处理、过期或撤销，请刷新")
}

func workArguments(w *model.MCPWorkAction) (map[string]any, error) {
	var args map[string]any
	if json.Unmarshal([]byte(w.ArgumentsJSON), &args) != nil || args == nil || mcpWorkFingerprint(args) != w.ArgumentsHash {
		return nil, creationConflict("工作单内容已变化，请重新发起")
	}
	return args, nil
}

func (s *Service) checkWorkSource(ctx context.Context, row *model.MCPWorkAction) error {
	return s.repo.WithContext(ctx).Transaction(func(tx *repository.Repository) error {
		if err := s.lockWorkSource(tx, row); err != nil {
			var appErr *AppError
			if errors.Is(err, gorm.ErrRecordNotFound) || errors.Is(err, repository.ErrProfileAuthorization) || errors.As(err, &appErr) && (appErr.Status == 401 || appErr.Status == 403) {
				return creationConflict("授权已变更或失效，请重新准备")
			}
			return err
		}
		return nil
	})
}

func (s *Service) executeMCPWork(ctx context.Context, w *model.MCPWorkAction, website bool) (any, error) {
	if w.Status != "executing" {
		return nil, creationConflict("未取得执行许可")
	}
	// Approval is durable before dispatch. Disconnects must not interrupt the
	// recording of a successful effect, or cause a second call to execute it.
	run, cancel := context.WithTimeout(context.WithoutCancel(ctx), 90*time.Second)
	defer cancel()
	args, err := workArguments(w)
	var value any
	module := mcpAdditionalModule(w.ToolName)
	if err == nil && module.execute == nil {
		err = Forbidden("不支持的工作单类型")
	}
	if err == nil {
		err = s.checkWorkSource(run, w)
	}
	if err == nil {
		value, err = module.execute(s, run, w, args)
	}
	// Task and device admission, as well as record writes, can persist the
	// receipt in the same transaction as the side effect.
	saved, readErr := s.repo.MCPWorkAction(w.UserID, w.ID)
	if readErr != nil {
		return nil, readErr
	}
	if saved.Status != "executing" {
		return mcpWorkView(saved, website, true)
	}
	if err == nil {
		encoded, e := json.Marshal(value)
		if e != nil || len(encoded) > repository.MCPOperationDocumentLimit {
			err = BadAuthRequest("执行回执无法保存，请核对目标记录，勿重复提交")
		} else {
			saved.Status = "completed"
			if w.Status == "awaiting_web" {
				saved.Status = w.Status
			}
			saved.ResultJSON = string(encoded)
		}
	}
	if err != nil {
		saved.Status = "failed"
		saved.ErrorMessage = "工作单执行失败，请先核对操作记录"
		var appErr *AppError
		if errors.As(MCPPublicError(err), &appErr) && appErr.Status < 500 {
			saved.ErrorMessage = truncateRunes(appErr.Message, 300)
		}
	}
	if saveErr := s.repo.UpdateMCPWorkAction(saved, "executing"); saveErr != nil {
		return nil, MCPPublicError(saveErr)
	}
	if err != nil {
		return nil, MCPPublicError(err)
	}
	return mcpWorkView(saved, website, true)
}

// Browser-side files never pass through an MCP JSON envelope. A transfer only
// finishes after the server has checked its own import/export ledger.
func (s *Service) FinishMCPWork(ctx context.Context, userID, id string, receipt map[string]any, cancel bool) (any, error) {
	row, err := s.repo.WithContext(ctx).MCPWorkAction(userID, id)
	if err != nil {
		return nil, err
	}
	if row.SourceType != "mcp" || !strings.HasPrefix(row.ToolName, "transfer_") {
		return nil, Forbidden("无法在此完成该操作")
	}
	if row.Status == "completed" || row.Status == "rejected" {
		return mcpWorkView(row, true, true)
	}
	if row.Status != "awaiting_web" || !row.ExpiresAt.After(time.Now().UTC()) {
		return nil, creationConflict("网站操作已过期或状态已变化")
	}
	if err = s.checkWorkSource(ctx, row); err != nil {
		return nil, err
	}
	previousReceipt := row.ResultJSON
	if cancel {
		if err = s.cancelTransferWork(ctx, row); err != nil {
			return nil, err
		}
		if row.Status != "completed" {
			row.Status = "rejected"
			row.ErrorMessage = "已取消转交"
			row.ResultJSON = "{}"
		}
	} else {
		value, err := s.finishTransferWork(ctx, row, receipt)
		if err != nil {
			return nil, err
		}
		b, err := json.Marshal(value)
		if err != nil || len(b) > repository.MCPOperationDocumentLimit {
			return nil, BadAuthRequest("转交回执无效")
		}
		row.ResultJSON = string(b)
		row.Status = "completed"
	}
	// If the browser prepared a transfer during cancellation, its receipt was
	// recorded in the same transaction. Clean that transfer before closing.
	err = s.repo.WithContext(ctx).Transaction(func(tx *repository.Repository) error {
		if e := s.lockWorkSource(tx, row); e != nil {
			return e
		}
		current, e := tx.LockMCPWorkAction(userID, id)
		if e != nil {
			return e
		}
		if current.Status != "awaiting_web" {
			return repository.ErrCreationConflict
		}
		if cancel && current.ResultJSON != previousReceipt {
			return creationConflict("传输进度已更新，请重新核对后取消")
		}
		return tx.UpdateMCPWorkAction(row, "awaiting_web")
	})
	if err != nil {
		if errors.Is(err, repository.ErrCreationConflict) {
			if saved, e := s.repo.MCPWorkAction(userID, id); e == nil && (saved.Status == "completed" || saved.Status == "rejected") {
				return mcpWorkView(saved, true, true)
			}
		}
		return nil, err
	}
	return mcpWorkView(row, true, true)
}
