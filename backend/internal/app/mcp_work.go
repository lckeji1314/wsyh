package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Never turn an account-level proposal into a canvas operation. The selected
// model, business revision and spending limit all belong to the same receipt.
type mcpWorkSpec struct {
	Title              string         `json:"title"`
	Summary            string         `json:"summary"`
	TargetID           string         `json:"targetId,omitempty"`
	Fingerprint        string         `json:"fingerprint"`
	AmountMicrocredits int64          `json:"amountMicrocredits"`
	CapMicrocredits    int64          `json:"capMicrocredits"`
	Estimate           bool           `json:"estimate"`
	PersonConsent      bool           `json:"personConsent"`
	Direct             bool           `json:"direct"`
	Details            map[string]any `json:"details,omitempty"`
}

type mcpCreativeJob struct {
	Request CreateTaskRequest
	Index   int
	Label   string
}

func mcpWorkFingerprint(value any) string {
	b, err := json.Marshal(value)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func mcpWorkKey(args map[string]any) (string, error) {
	key, _ := args["idempotencyKey"].(string)
	if len(key) < 8 || len(key) > 128 || strings.TrimSpace(key) != key || strings.ContainsAny(key, "\r\n\t") {
		return "", BadAuthRequest("请为本次操作指定稳定的 8 至 128 字节幂等键")
	}
	if err := validateCloudAgentID(key, "幂等键", 128); err != nil {
		return "", err
	}
	return key, nil
}

func (s *Service) prepareMCPWork(ctx context.Context, p *MCPAccessPrincipal, tool string, args map[string]any) (any, error) {
	if err := s.ValidateMCPAccessPrincipal(p); err != nil {
		return nil, err
	}
	if len(p.CanvasIDs) > 0 {
		return nil, Forbidden("请使用未限定画布的独立授权")
	}
	defs := s.mcpAdditionalTools(p.HasScope, false)
	if !slices.ContainsFunc(defs, func(d MCPServerTool) bool { return !d.ReadOnly && d.Name == tool }) {
		return nil, Forbidden("工作单未获授权")
	}
	return s.createWork(ctx, p, nil, tool, args)
}

// Bridge uses its own pairing identity, never a synthetic MCP credential.
func (s *Service) prepareBridgeWork(ctx context.Context, device *model.BridgeDevice, tool string, args map[string]any) (any, error) {
	if err := s.requireActiveBridgeDevice(device); err != nil {
		return nil, err
	}
	if device.Paused || device.RevokedAt != nil || device.UserID == "" || device.ID == "" || !bridgeWorkTool(tool) {
		return nil, Forbidden("设备未获操作授权")
	}
	return s.createWork(ctx, nil, device, tool, args)
}

func bridgeWorkTool(name string) bool {
	switch name {
	case "drama_create", "drama_start", "drama_retry", "drama_pause":
		return true
	}
	return false
}

func (s *Service) createWork(ctx context.Context, p *MCPAccessPrincipal, device *model.BridgeDevice, tool string, args map[string]any) (any, error) {
	module := mcpAdditionalModule(tool)
	if module.describe == nil || module.execute == nil {
		return nil, BadAuthRequest("操作类型不支持审批")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := validateCreationContent(args); err != nil {
		return nil, err
	}
	raw, err := json.Marshal(args)
	if err != nil || len(raw) > repository.MCPOperationArgumentsLimit && device == nil || len(raw) > 8<<20 {
		return nil, BadAuthRequest("工作单参数过大，请使用记录编号或分段提交")
	}
	row := &model.MCPWorkAction{ID: newID(), ToolName: tool, ResultJSON: "{}", Status: "pending"}
	if p != nil {
		row.UserID, row.SourceType, row.SourceID, row.SourceName, row.SourceRevision, row.CredentialID = p.UserID, "mcp", p.TokenID, p.SourceName, p.Revision, p.CredentialID
	} else if device != nil {
		row.UserID, row.SourceType, row.SourceID, row.SourceName, row.SourceRevision = device.UserID, "bridge", device.ID, device.Name, device.GrantRevision
	} else {
		return nil, Unauthorized("缺少操作来源")
	}
	// Persist exactly the arguments used by the website on replay, including
	// Bridge structs whose JSON representation is a map in the approval step.
	var frozen map[string]any
	if json.Unmarshal(raw, &frozen) != nil || !mcpSafeNumbers(frozen) {
		return nil, BadAuthRequest("工作单参数无效")
	}
	row.ArgumentsHash = mcpWorkFingerprint(frozen)
	normalized, err := json.Marshal(frozen)
	if err != nil {
		return nil, err
	}
	row.ArgumentsJSON = string(normalized)
	quoteOnly, _ := args["quoteOnly"].(bool)
	repo := s.repo.WithContext(ctx)
	if !quoteOnly {
		row.IdempotencyKey, err = mcpWorkKey(args)
		if err != nil {
			return nil, err
		}
		old, e := repo.MCPWorkByKey(row.UserID, row.SourceType, row.SourceID, row.IdempotencyKey)
		if e == nil {
			return replayWorkView(old, row)
		}
		if !errors.Is(e, gorm.ErrRecordNotFound) {
			return nil, e
		}
	}
	if err = s.workFeature(row); err != nil {
		return nil, err
	}
	spec, err := module.describe(s, ctx, row.UserID, tool, frozen)
	if err != nil {
		return nil, err
	}
	if spec.Fingerprint == "" || spec.Title == "" || spec.AmountMicrocredits < 0 || spec.CapMicrocredits < 0 || spec.AmountMicrocredits > 9007199254740991 || spec.CapMicrocredits > 9007199254740991 {
		return nil, BadAuthRequest("工作单版本、操作或金额无效")
	}
	if spec.Direct && (spec.PersonConsent || spec.AmountMicrocredits != 0 || spec.CapMicrocredits != 0 || spec.Estimate) {
		return nil, Forbidden("此操作必须由本人在网站确认")
	}
	paid := workNeedsBudget(tool, spec)
	if paid && p != nil && !p.HasScope("generate") {
		return nil, Forbidden("请单独授权生成媒体")
	}
	if quoteOnly {
		if !paid {
			return nil, BadAuthRequest("该操作不提供试算")
		}
		return map[string]any{"status": "quote", "summary": spec, "taskSubmitted": false}, nil
	}
	if paid {
		cap, err := mcpWorkCap(frozen)
		if err != nil {
			return nil, err
		}
		if cap != spec.CapMicrocredits || !spec.Estimate && spec.AmountMicrocredits > cap {
			return nil, BadAuthRequest("报价超出本次积分上限，请核对后重新准备")
		}
	}
	b, err := json.Marshal(spec)
	if err != nil || len(b) > repository.MCPOperationDocumentLimit {
		return nil, BadAuthRequest("审批明细过长，请缩小本次操作范围")
	}
	now := time.Now().UTC()
	row.CreatedAt, row.UpdatedAt, row.ExpiresAt = now, now, now.Add(cloudAgentMediaQuoteLifetime)
	row.Fingerprint, row.SummaryJSON, row.AmountMicrocredits, row.CapMicrocredits, row.TargetID = spec.Fingerprint, string(b), spec.AmountMicrocredits, spec.CapMicrocredits, spec.TargetID
	if spec.Direct {
		row.Status = "executing"
	}
	err = repo.Transaction(func(tx *repository.Repository) error {
		if p != nil {
			if _, e := s.lockMCPAccessPrincipal(tx, p); e != nil {
				return e
			}
		} else if e := s.lockWorkSource(tx, row); e != nil {
			return e
		}
		return tx.CreateMCPWorkAction(row)
	})
	if errors.Is(err, repository.ErrCreationConflict) {
		old, e := repo.MCPWorkByKey(row.UserID, row.SourceType, row.SourceID, row.IdempotencyKey)
		if e != nil {
			return nil, e
		}
		return replayWorkView(old, row)
	}
	if err != nil {
		return nil, err
	}
	if spec.Direct {
		return s.executeMCPWork(ctx, row, false)
	}
	return mcpWorkView(row, false, true)
}

func workNeedsBudget(tool string, spec mcpWorkSpec) bool {
	switch tool {
	case "drama_start", "drama_retry", "persona_generate", "remake_analyze", "remake_produce":
		return true
	case "drama_create":
		return !spec.Direct
	}
	return spec.CapMicrocredits > 0 || spec.AmountMicrocredits > 0 || spec.Estimate
}

func replayWorkView(old, row *model.MCPWorkAction) (any, error) {
	if old.ArgumentsHash != row.ArgumentsHash || old.ToolName != row.ToolName || old.SourceRevision != row.SourceRevision || old.CredentialID != row.CredentialID {
		return nil, repository.ErrMCPOperationConflict
	}
	return mcpWorkView(old, false, true)
}

// Enforce policy again inside the transaction admitting the real effect.
// The website approving this proposal is not required to use the agent's IP.
func (s *Service) lockWorkSource(tx *repository.Repository, w *model.MCPWorkAction) error {
	if w == nil || w.UserID == "" || w.SourceID == "" || !w.ExpiresAt.After(time.Now().UTC()) {
		return creationConflict("工作单已过期，请重新准备")
	}
	switch w.SourceType {
	case "bridge":
		dev, err := tx.LockBridgeWorkDevice(w.UserID, w.SourceID)
		if err != nil {
			return err
		}
		if !bridgeWorkTool(w.ToolName) || dev.GrantRevision != w.SourceRevision {
			return Forbidden("设备授权已变化，请重新准备")
		}
	case "mcp":
		token, err := tx.LockMCPAccessToken(w.UserID, w.SourceID, time.Now().UTC())
		if err != nil {
			return err
		}
		view, err := mcpAccessTokenView(*token)
		if err != nil {
			return err
		}
		if view.Revision != w.SourceRevision || len(view.CanvasIDs) != 0 {
			return Forbidden("MCP 授权已变化，请重新准备")
		}
		if w.CredentialID != "" {
			cred, err := tx.MCPClientCredentialForUser(w.UserID, w.CredentialID)
			if err != nil {
				return err
			}
			if cred.TokenID != w.SourceID || cred.RevokedAt != nil {
				return Forbidden("MCP 客户端授权已撤销")
			}
		}
	default:
		return Forbidden("不支持的工作单来源")
	}
	return nil
}

func (s *Service) workFeature(w *model.MCPWorkAction) error {
	if w.SourceType == "mcp" {
		if err := s.RequireSkillAccess(w.UserID); err != nil {
			return err
		}
	} else if w.SourceType == "bridge" {
		if err := s.requireLocalBridgeEnabled(); err != nil {
			return err
		}
	} else {
		return Forbidden("无效来源")
	}
	if strings.HasPrefix(w.ToolName, "drama_") {
		if err := s.RequireFeature(FeatureShortDrama); err != nil {
			return err
		}
	}
	if strings.HasPrefix(w.ToolName, "bridge_") {
		if err := s.requireLocalBridgeEnabled(); err != nil {
			return err
		}
	}
	switch w.ToolName {
	case "drama_pause", "bridge_job_cancel", "remake_media_cancel":
		return nil
	default:
		return s.RequireStorageWritable(w.UserID)
	}
}
