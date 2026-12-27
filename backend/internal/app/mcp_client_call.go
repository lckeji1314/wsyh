package app

import (
	"bytes"
	"context"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// This proof is private to a single MCP tools/call. The HTTP principal and
// tools/list never retain a grant, even when two calls share a transport.
type mcpCallConsent struct {
	scopes []string
	proofs []model.MCPClientConsent
}

func (c *mcpCallConsent) recheck(tx *repository.Repository, p *MCPAccessPrincipal) error {
	for _, issued := range c.proofs {
		row, err := tx.MCPClientConsent(p.UserID, issued.ID)
		if err != nil {
			return err
		}
		if row.TokenID != p.TokenID || row.CredentialID != p.CredentialID || row.TokenRevision != p.Revision || row.Feature != issued.Feature ||
			row.Status != issued.Status || !row.ExpiresAt.After(time.Now().UTC()) {
			return Forbidden("客户端许可已变化，请重新申请")
		}
	}
	return nil
}

func (p *MCPAccessPrincipal) effectiveScopes() []string {
	if !p.TrustMode {
		return p.Scopes
	}
	if p.consent == nil {
		return []string{}
	}
	return p.consent.scopes
}

func IsMCPTrustResponse(value any) bool {
	v, ok := value.(map[string]any)
	return ok && (v["status"] == "access_required" || v["status"] == "access_rejected")
}

func trustResponse(row *model.MCPClientConsent) map[string]any {
	status, message := "access_required", "请本人在网站确认，批准后以原参数重试。尚未执行操作。"
	if row.Status == "rejected" {
		status, message = "access_rejected", "用户已拒绝此次访问，请停止操作。"
	}
	return map[string]any{"status": status, "feature": row.Feature, "requestId": row.ID, "expiresAt": row.ExpiresAt,
		"message": message, "approvalUrl": "/mcp?tab=tokens&accessRequest=" + row.ID}
}

func trustFeatureForScope(scope string) string {
	for name, feature := range mcpTrustFeatures {
		if slices.Contains(feature.scopes, scope) {
			return name
		}
	}
	return ""
}

func trustFeatureForTool(name string) string {
	switch {
	case strings.HasPrefix(name, "persona_"):
		return "digital_human"
	case strings.HasPrefix(name, "remake_"):
		return "remake"
	case strings.HasPrefix(name, "transfer_"):
		return "transfer"
	case strings.HasPrefix(name, "drama_") && name != "drama_get_context":
		return "drama"
	case strings.HasPrefix(name, "bridge_"):
		return "bridge"
	case strings.HasPrefix(name, "account_"):
		return "account"
	case strings.HasPrefix(name, "ecommerce_"):
		return "ecommerce"
	}
	return ""
}

// Work receipts inherit the module of the original request. Never ask for
// permission on an object belonging to another client, even of the same owner.
func trustWorkFeature(tx *repository.Repository, p *MCPAccessPrincipal, name string, args map[string]any) (string, error) {
	if !strings.HasPrefix(name, "work_") {
		return "", nil
	}
	id := stringValue(args["workId"])
	if taskID := stringValue(args["taskId"]); taskID != "" {
		task, err := tx.TaskForUser(p.UserID, taskID)
		if err != nil {
			return "", err
		}
		id = task.ApprovalID
		if id == "" {
			return "", NotFound("该连接下找不到工作单")
		}
	}
	if id == "" {
		return "", nil
	}
	row, err := tx.MCPWorkAction(p.UserID, id)
	if err != nil {
		return "", err
	}
	if row.SourceType != "mcp" || row.SourceID != p.TokenID || row.SourceRevision != p.Revision || row.CredentialID != p.CredentialID {
		return "", NotFound("该连接下找不到工作单")
	}
	return trustFeatureForTool(row.ToolName), nil
}

// A remake can contain an embedded persona, even when the incoming patch
// does not name it. Check the same fields as the record reader before
// spending a one-call permission, and only after the remake grant is ready.
func trustRemakeNeedsPersona(tx *repository.Repository, p *MCPAccessPrincipal, name string, args map[string]any) (bool, error) {
	if !strings.HasPrefix(name, "remake_") {
		return false, nil
	}
	item, action := mcpRecordAction(name)
	if action == "list" || action == "versions" || action == "delete" {
		return false, nil
	}
	needsPersona := false
	check := func(scope string) bool {
		if scope == "digital_human_read" {
			needsPersona = true
		}
		return slices.Contains(p.Scopes, scope)
	}
	if err := checkMCPRecordScopes(check, args["data"]); err != nil {
		return false, err
	}
	id := stringValue(args["recordId"])
	if id != "" {
		kind := item.kind
		if kind == "" {
			kind = "remake"
		}
		row, err := tx.MCPCreativeRecord(p.UserID, kind, id, int64(mcpInt(args, "version")))
		if err != nil {
			return false, creationError(err)
		}
		var data any
		if json.Unmarshal([]byte(row.DataJSON), &data) != nil {
			return false, BadAuthRequest("无法读取创作记录")
		}
		if err := checkMCPRecordScopes(check, data); err != nil {
			return false, err
		}
	}
	return needsPersona, nil
}

// Consent is checked after input validation and before any canvas, billing,
// resource or task handler. Only the normalized digest is retained.
func (s *Service) authorizeMCPCall(ctx context.Context, p *MCPAccessPrincipal, tool MCPServerTool, args map[string]any, raw json.RawMessage) (*MCPAccessPrincipal, any, error) {
	if !p.TrustMode {
		return p, nil, nil
	}
	if p.CredentialID == "" {
		return nil, nil, Forbidden("请通过远程接入向导安装客户端")
	}
	if canvasID := stringValue(args["canvasId"]); canvasID != "" && !p.AllowCanvas(canvasID) {
		return nil, nil, Forbidden("该画布不在授权范围内")
	}
	var canonical map[string]any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if decoder.Decode(&canonical) != nil {
		return nil, nil, BadAuthRequest("参数格式无效")
	}
	hash := mcpWorkFingerprint([]any{tool.Name, canonical})
	copyPrincipal := *p
	grant := &mcpCallConsent{scopes: []string{}}
	var pending *model.MCPClientConsent
	err := s.repo.WithContext(ctx).Transaction(func(tx *repository.Repository) error {
		token, err := s.lockMCPAccessPrincipal(tx, p)
		if err != nil {
			return err
		}
		now := time.Now().UTC()
		rows, err := tx.MCPClientConsents(p.UserID, p.TokenID, p.CredentialID, p.Revision, now)
		if err != nil {
			return err
		}

		connection := consentFor(rows, "connection")
		if connection == nil {
			pending, err = newClientConsent(tx, token, p.CredentialID, "connection", "", "", now)
			return err
		}
		if connection.Status != "always" && connection.Status != "once" {
			pending = connection
			return nil
		}
		required := []string{"connection"}
		for _, scope := range tool.Scopes {
			feature := trustFeatureForScope(scope)
			if feature == "" || !slices.Contains(p.Scopes, scope) {
				return Forbidden("超出授权范围")
			}
			if !slices.Contains(required, feature) {
				required = append(required, feature)
			}
		}
		feature, err := trustWorkFeature(tx, p, tool.Name, args)
		if err != nil {
			return err
		}
		if feature != "" && !slices.Contains(required, feature) {
			required = append(required, feature)
		}
		for i := 1; i < len(required); i++ {
			name := required[i]
			if len(trustScopes(p.Scopes, name)) == 0 {
				return Forbidden("超出授权范围")
			}
			row := consentFor(rows, name)
			if row == nil {
				pending, err = newClientConsent(tx, token, p.CredentialID, name, tool.Name, hash, now)
				return err
			}
			if row.Status == "rejected" {
				pending = row
				return nil
			}
			if row.Status != "always" && (row.RequestHash != hash || row.ToolName != tool.Name) {
				return creationConflict("已有该功能的其他请求，请先完成原请求或在网站撤销")
			}
			if row.Status == "pending" {
				pending = row
				return nil
			}
			if row.Status != "always" && row.Status != "once" {
				return Forbidden("客户端授权无效")
			}
			if name == "remake" && !slices.Contains(required, "digital_human") {
				needed, err := trustRemakeNeedsPersona(tx, p, tool.Name, args)
				if err != nil {
					return err
				}
				if needed {
					required = append(required, "digital_human")
				}
			}
		}
		// All necessary decisions are available. Claim a one-call grant only
		// now, not when a second approval or a capability lookup is pending.
		for i := range rows {
			row := &rows[i]
			if row.Status == "once" && slices.Contains(required, row.Feature) {
				if tool.Name != "capabilities_get" {
					row.Status = "consumed"
					if err := tx.UpdateMCPClientConsent(row, "once"); err != nil {
						return err
					}
				}
			} else if row.Status != "always" {
				continue
			}
			grant.proofs = append(grant.proofs, *row)
			grant.scopes = append(grant.scopes, trustScopes(p.Scopes, row.Feature)...)
		}
		slices.Sort(grant.scopes)
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	if pending != nil {
		return nil, trustResponse(pending), nil
	}
	copyPrincipal.consent = grant
	for _, scope := range tool.Scopes {
		if !copyPrincipal.HasScope(scope) {
			return nil, nil, Forbidden("未获得客户端权限")
		}
	}
	return &copyPrincipal, nil, nil
}
