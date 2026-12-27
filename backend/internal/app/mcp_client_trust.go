package app

import (
	"context"
	"slices"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// A policy is an upper bound. Each installation records its own decisions;
// a client-supplied display name is never an identity or a permission.
type mcpTrustFeature struct {
	label, description string
	scopes             []string
}

var mcpTrustFeatures = map[string]mcpTrustFeature{
	"connection":    {"远程连接", "允许这个客户端按下方范围使用画布、素材和技能。编辑权限可直接修改内容。涉及生成费用仍需你审批。", []string{"read", "write", "resources", "skills", "generate"}},
	"account":       {"账户与余额", "查看账户身份、用户组及可用和冻结积分。", []string{"account"}},
	"projects":      {"项目", "查看本人的项目与创作上下文。", []string{"projects"}},
	"memory":        {"助手记忆", "读取助手记忆和创作偏好。", []string{"memory"}},
	"ecommerce":     {"电商", "读取本人全部商品资料、策划、已同步分镜及作品摘要，包含后续更新。", []string{"ecommerce"}},
	"drama":         {"短剧", "查看短剧内容、进度和制作记录。允许编辑时可创建草稿、暂停制作，开工和重试另需审批。", []string{"drama_read", "drama_write"}},
	"remake":        {"智能复刻", "查看复刻记录、模板和拆镜结果。允许编辑时可改编和套用模板。分析与制作仍需你审批。", []string{"remake_read", "remake_write"}},
	"digital_human": {"数字人", "查看数字人档案、音色和创作记录。涉及生成费用和素材使用权时仍需确认。", []string{"digital_human_read", "digital_human_write"}},
	"transfer":      {"画布转交", "申请导入或导出画布包。团队转交还可申请跨空间复制或发布素材，须本人批准。", []string{"transfer", "team_transfer"}},
	"bridge":        {"本地设备", "查看已配对设备、功能和任务。运行任务另需审批，设备也可能要求确认。运行权限允许请求取消本授权的设备任务。", []string{"bridge_read", "bridge_run"}},
}

func consentFor(rows []model.MCPClientConsent, feature string) *model.MCPClientConsent {
	for i := range rows {
		if rows[i].Feature == feature {
			return &rows[i]
		}
	}
	return nil
}

func trustScopes(ceiling []string, feature string) []string {
	scopes := []string{}
	for _, scope := range mcpTrustFeatures[feature].scopes {
		if slices.Contains(ceiling, scope) {
			scopes = append(scopes, scope)
		}
	}
	return scopes
}

func consentDeadline(token *model.MCPAccessToken, now time.Time) time.Time {
	until := now.Add(mcpInstallLifetime)
	if token.ExpiresAt.Before(until) {
		return token.ExpiresAt
	}
	return until
}

func newClientConsent(tx *repository.Repository, token *model.MCPAccessToken, credentialID, feature, tool, hash string, now time.Time) (*model.MCPClientConsent, error) {
	if _, ok := mcpTrustFeatures[feature]; !ok || !token.TrustMode || credentialID == "" {
		return nil, Forbidden("不支持的客户端授权")
	}
	row := &model.MCPClientConsent{ID: newID(), UserID: token.UserID, TokenID: token.ID, CredentialID: credentialID, TokenRevision: token.Revision, Feature: feature, ToolName: tool, RequestHash: hash, Status: "pending", CreatedAt: now, UpdatedAt: now, ExpiresAt: consentDeadline(token, now)}
	if err := tx.CreateMCPClientConsent(row); err != nil {
		return nil, err
	}
	return row, nil
}

func clientConsentView(row model.MCPClientConsent, client model.MCPClientCredential, policy MCPAccessTokenView) map[string]any {
	info := mcpTrustFeatures[row.Feature]
	scopes := trustScopes(policy.Scopes, row.Feature)
	title := client.Name + " 请求访问" + info.label + "功能"
	once := "15 分钟内仅允许当前请求执行一次，参数变化须重新申请。"
	if row.Feature == "connection" {
		title = client.Name + " 请求建立远程连接"
		once = "15 分钟内允许下一次业务调用，查询可用工具不占次数。"
		if !slices.Contains(scopes, "write") {
			info.description = "允许这个客户端连接网站，按下列范围访问数据。其他功能需要另行确认。"
		}
	}
	if row.Feature == "digital_human" && slices.Contains(scopes, "digital_human_write") {
		info.description = "允许查看和编辑你的数字人档案及创作记录。涉及生成费用和素材使用权时仍需确认。"
	}
	return map[string]any{
		"id": row.ID, "credentialId": client.ID, "clientName": client.Name, "tokenId": policy.ID, "tokenName": policy.Name, "tokenRevision": row.TokenRevision,
		"feature": row.Feature, "toolName": row.ToolName, "title": title, "description": info.description, "status": row.Status, "scopes": scopes,
		"canvasIds": append([]string{}, policy.CanvasIDs...), "canvasCount": len(policy.CanvasIDs), "createdAt": row.CreatedAt, "expiresAt": row.ExpiresAt, "onceHint": once,
		"alwaysHint": "仅对本次安装有效，授权到期、调整或撤销后失效。"}
}

// Keep polling a fixed number of queries even when one user has many clients.
func (s *Service) MCPClientTrust(ctx context.Context, userID string) (any, error) {
	if userID == "" {
		return nil, Unauthorized("请登录后管理连接")
	}
	repo := s.repo.WithContext(ctx)
	clients, err := repo.MCPTrustClients(userID)
	if err != nil {
		return nil, err
	}
	pending, items := []map[string]any{}, []map[string]any{}
	result := map[string]any{"pending": pending, "clients": items}
	if len(clients) == 0 {
		return result, nil
	}
	policies, err := repo.MCPAccessTokens(userID)
	if err != nil {
		return nil, err
	}
	byID := map[string]MCPAccessTokenView{}
	for _, token := range policies {
		if token.RevokedAt != nil || !token.ExpiresAt.After(time.Now()) {
			continue
		}
		v, err := mcpAccessTokenView(token)
		if err != nil {
			return nil, err
		}
		byID[token.ID] = v
	}
	rows, err := repo.MCPUserClientConsents(userID, time.Now().UTC())
	if err != nil {
		return nil, err
	}
	byClient := make(map[string][]model.MCPClientConsent)
	for _, row := range rows {
		byClient[row.CredentialID] = append(byClient[row.CredentialID], row)
	}
	for _, c := range clients {
		policy, ok := byID[c.TokenID]
		if !ok || c.UserID != userID {
			continue
		}
		grants := []map[string]any{}
		for _, row := range byClient[c.ID] {
			if !policy.TrustMode || policy.Revision != row.TokenRevision || row.TokenID != c.TokenID || !row.ExpiresAt.After(time.Now()) {
				continue
			}
			if _, ok := mcpTrustFeatures[row.Feature]; !ok {
				continue
			}
			v := clientConsentView(row, c, policy)
			switch row.Status {
			case "pending":
				pending = append(pending, v)
			case "always", "once":
				grants = append(grants, v)
			}
		}
		items = append(items, map[string]any{"credentialId": c.ID, "clientName": c.Name, "tokenId": policy.ID, "tokenName": policy.Name, "tokenRevision": policy.Revision, "trustMode": policy.TrustMode,
			"createdAt": c.CreatedAt, "lastUsedAt": c.LastUsedAt, "expiresAt": policy.ExpiresAt, "canvasCount": len(policy.CanvasIDs), "grants": grants})
	}
	result["pending"], result["clients"] = pending, items
	return result, nil
}

func (s *Service) DecideMCPClientTrust(ctx context.Context, userID, id, decision string, revision int64) error {
	if decision != "reject" && decision != "once" && decision != "always" {
		return BadAuthRequest("请选择拒绝、仅本次允许或始终允许")
	}
	if decision != "reject" {
		if err := s.RequireSkillAccess(userID); err != nil {
			return err
		}
	}
	return s.changeClientConsent(ctx, userID, id, decision, revision)
}

func (s *Service) RevokeMCPClientGrant(ctx context.Context, userID, id string, revision int64) error {
	return s.changeClientConsent(ctx, userID, id, "revoke", revision)
}

func (s *Service) changeClientConsent(ctx context.Context, userID, id, decision string, revision int64) error {
	if userID == "" || id == "" || revision < 1 {
		return BadAuthRequest("请核对授权请求")
	}
	repo := s.repo.WithContext(ctx)
	original, err := repo.MCPClientConsent(userID, id)
	if err != nil {
		return err
	}
	return repo.Transaction(func(tx *repository.Repository) error {
		now := time.Now().UTC()
		token, err := tx.LockMCPAccessToken(userID, original.TokenID, now)
		if err != nil {
			return err
		}
		row, err := tx.MCPClientConsent(userID, id)
		if err != nil {
			return err
		}
		if !token.TrustMode || token.Revision != revision || row.TokenRevision != revision || row.TokenID != token.ID || !row.ExpiresAt.After(now) {
			return creationConflict("请求已失效，请刷新")
		}
		client, err := tx.MCPClientCredentialForUser(userID, row.CredentialID)
		if err != nil {
			return err
		}
		if client.TokenID != token.ID || client.RevokedAt != nil {
			return creationConflict("此安装已撤销")
		}
		before := row.Status
		if decision == "revoke" {
			if row.Feature == "connection" {
				return BadAuthRequest("请在已信任连接中移除此客户端")
			}
			if before != "once" && before != "always" {
				return creationConflict("该授权已失效")
			}
			row.Status = "revoked"
			if err := tx.UpdateMCPClientConsent(row, before); err != nil {
				return err
			}
			// Once admitted, a paid task keeps its original receipt. Only
			// outstanding approvals and browser transfers are withdrawn.
			var tools []string
			for _, defs := range [][]MCPServerTool{mcpRecordTools(), mcpDramaTools(), mcpRemakeTools(), mcpPersonaTools(), mcpTransferTools(), mcpDeviceTools()} {
				for _, def := range defs {
					if trustFeatureForTool(def.Name) == row.Feature && !def.ReadOnly {
						tools = append(tools, def.Name)
					}
				}
			}
			return tx.RevokeMCPFeatureWork(userID, token.ID, client.ID, revision, tools, now)
		}
		if before != "pending" {
			return creationConflict("申请已处理，请刷新")
		}
		if _, ok := mcpTrustFeatures[row.Feature]; !ok {
			return Forbidden("无效的授权类型")
		}
		if row.Feature != "connection" && decision != "reject" {
			policy, err := mcpAccessTokenView(*token)
			if err != nil {
				return err
			}
			if len(trustScopes(policy.Scopes, row.Feature)) == 0 {
				return Forbidden("超出当前授权范围")
			}
			rows, err := tx.MCPClientConsents(userID, token.ID, client.ID, revision, now)
			if err != nil {
				return err
			}
			if connection := consentFor(rows, "connection"); connection == nil || (connection.Status != "always" && connection.Status != "once") {
				return creationConflict("请先重新确认客户端连接")
			}
		}
		row.DecidedAt = &now
		row.Status = decision
		row.ExpiresAt = consentDeadline(token, now)
		if decision == "always" {
			row.ExpiresAt = token.ExpiresAt
		}
		if decision == "reject" {
			row.Status = "rejected"
			if row.Feature == "connection" {
				row.ExpiresAt = token.ExpiresAt
			}
		}
		return tx.UpdateMCPClientConsent(row, before)
	})
}

func (s *Service) RevokeMCPTrustedClient(ctx context.Context, userID, tokenID, credentialID string, revision int64) error {
	if userID == "" || tokenID == "" || credentialID == "" || revision < 1 {
		return BadAuthRequest("请核对连接和授权版本")
	}
	return s.repo.WithContext(ctx).Transaction(func(tx *repository.Repository) error {
		now := time.Now().UTC()
		token, err := tx.LockMCPAccessToken(userID, tokenID, now)
		if err != nil {
			return err
		}
		if token.Revision != revision {
			return creationConflict("此授权已变化，请刷新")
		}
		if err := tx.RevokeMCPTrustClient(userID, tokenID, credentialID, now); err != nil {
			return err
		}
		if !token.TrustMode {
			return nil
		}
		ids, err := tx.MCPUnsubmittedGenerationIDs(userID, tokenID, credentialID)
		if err != nil {
			return err
		}
		for _, id := range ids {
			if err := invalidateMCPGeneration(tx, userID, id, "authorization_changed", "此客户端已撤销，请重新准备并审批"); err != nil {
				return err
			}
		}
		return nil
	})
}
