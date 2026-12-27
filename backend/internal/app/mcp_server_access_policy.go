package app

import (
	"encoding/json"
	"errors"
	"math"
	"net/netip"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

type MCPAccessTokenUpdate struct {
	Name             string    `json:"name"`
	Scopes           []string  `json:"scopes"`
	CanvasIDs        []string  `json:"canvasIds"`
	AllowedIPs       []string  `json:"allowedIPs"`
	ExpiresAt        time.Time `json:"expiresAt"`
	ExpectedRevision int64     `json:"expectedRevision"`
}

func normalizeMCPTokenName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if !utf8.ValidString(name) || name == "" || utf8.RuneCountInString(name) > 100 || strings.ContainsFunc(name, unicode.IsControl) {
		return "", BadAuthRequest("令牌名称应为 1–100 个字符，且不能包含控制字符")
	}
	return name, nil
}

func normalizeMCPAllowedIPs(values []string) ([]string, error) {
	if len(values) > 32 {
		return nil, BadAuthRequest("MCP IP 白名单最多设置 32 个 IP 或网段")
	}
	result := make([]string, 0, len(values))
	seen := make(map[string]bool, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		canonical := ""
		if strings.Contains(value, "/") {
			prefix, err := netip.ParsePrefix(value)
			if err != nil || prefix.Addr().Zone() != "" {
				return nil, BadAuthRequest("MCP IP 白名单须填写有效 IPv4、IPv6 或 CIDR 网段")
			}
			if prefix.Addr().Is4In6() {
				if prefix.Bits() < 96 {
					return nil, BadAuthRequest("IPv4 映射网段须使用至少 96 位前缀")
				}
				prefix = netip.PrefixFrom(prefix.Addr().Unmap(), prefix.Bits()-96)
			}
			canonical = prefix.Masked().String()
		} else {
			address, err := netip.ParseAddr(value)
			if err != nil || address.Zone() != "" {
				return nil, BadAuthRequest("MCP IP 白名单须填写有效 IPv4、IPv6 或 CIDR 网段")
			}
			canonical = address.Unmap().String()
		}
		if seen[canonical] {
			return nil, BadAuthRequest("MCP IP 白名单不能包含重复项目")
		}
		seen[canonical] = true
		result = append(result, canonical)
	}
	slices.Sort(result)
	return result, nil
}

func mcpAllowsVisitorIP(allowed []string, visitorIP string) bool {
	if len(allowed) == 0 {
		return true
	}
	address, err := netip.ParseAddr(strings.TrimSpace(visitorIP))
	if err != nil || address.Zone() != "" {
		return false
	}
	address = address.Unmap()
	for _, value := range allowed {
		if strings.Contains(value, "/") {
			prefix, err := netip.ParsePrefix(value)
			if err == nil && prefix.Contains(address) {
				return true
			}
		} else if allowedAddress, err := netip.ParseAddr(value); err == nil && allowedAddress == address {
			return true
		}
	}
	return false
}

func mcpAllowedIP(allowedIPsJSON, visitorIP string) error {
	var values []string
	if err := json.Unmarshal([]byte(allowedIPsJSON), &values); err != nil {
		return kernel.WrapAppError(500, "MCP 访问令牌 IP 记录无效", err)
	}
	allowed, err := normalizeMCPAllowedIPs(values)
	if err != nil {
		return kernel.WrapAppError(500, "MCP 访问令牌 IP 记录无效", err)
	}
	if !mcpAllowsVisitorIP(allowed, visitorIP) {
		return Forbidden("当前 IP 不在 MCP 授权白名单内")
	}
	return nil
}

func (s *Service) UpdateMCPAccessToken(userID, id string, input MCPAccessTokenUpdate) (*MCPAccessTokenView, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	if err := validateCloudAgentID(id, "令牌 ID", 36); err != nil {
		return nil, err
	}
	if input.ExpectedRevision < 1 || input.ExpectedRevision == math.MaxInt64 {
		return nil, BadAuthRequest("请提供有效的 MCP 授权修订号")
	}
	now := time.Now().UTC()
	if !input.ExpiresAt.After(now) || input.ExpiresAt.After(now.Add(365*24*time.Hour)) {
		return nil, BadAuthRequest("MCP 授权到期时间须晚于当前时间且不超过 365 天")
	}
	name, err := normalizeMCPTokenName(input.Name)
	if err != nil {
		return nil, err
	}
	scopes, err := normalizeMCPAccessScopes(input.Scopes)
	if err != nil {
		return nil, err
	}
	canvasIDs, err := normalizeMCPCanvasIDs(input.CanvasIDs)
	if err != nil {
		return nil, err
	}
	if err := validateMCPWorkScopes(scopes, canvasIDs); err != nil {
		return nil, err
	}
	allowedIPs, err := normalizeMCPAllowedIPs(input.AllowedIPs)
	if err != nil {
		return nil, err
	}
	row, err := s.repo.MCPAccessTokenForUser(userID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("MCP 访问令牌不存在")
	}
	if err != nil {
		return nil, err
	}
	if row.RevokedAt != nil || row.Revision != input.ExpectedRevision {
		return nil, creationConflict("MCP 授权已撤销或已被修改，请刷新后重试")
	}
	for _, canvasID := range canvasIDs {
		if _, err := s.repo.CanvasProjectForUser(userID, canvasID); err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, NotFound("授权画布不存在或不属于当前账号")
			}
			return nil, err
		}
	}
	scopesJSON, _ := json.Marshal(scopes)
	canvasJSON, _ := json.Marshal(canvasIDs)
	ipsJSON, _ := json.Marshal(allowedIPs)
	row.Name, row.ScopesJSON, row.CanvasIDsJSON, row.AllowedIPsJSON = name, string(scopesJSON), string(canvasJSON), string(ipsJSON)
	row.ExpiresAt, row.Revision = input.ExpiresAt.UTC(), input.ExpectedRevision+1
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.UpdateMCPAccessToken(row, input.ExpectedRevision); err != nil {
			return err
		}
		return invalidateMCPTokenApprovals(repo, userID, id)
	})
	if errors.Is(err, repository.ErrMCPAccessTokenRevision) {
		return nil, creationConflict(err.Error())
	}
	if errors.Is(err, repository.ErrMCPAccessTokenLimit) || errors.Is(err, repository.ErrMCPClientCredentialLimit) {
		return nil, kernel.QuotaExceeded(err.Error())
	}
	if errors.Is(err, repository.ErrProfileAuthorization) {
		return nil, Forbidden("账号状态已变化，请重新登录")
	}
	if err != nil {
		return nil, err
	}
	view, err := mcpAccessTokenView(*row)
	if err != nil {
		return nil, err
	}
	return &view, nil
}

func (s *Service) validateMCPPrincipalWithToken(repo *repository.Repository, principal *MCPAccessPrincipal, row *model.MCPAccessToken) error {
	if principal == nil || row == nil || principal.TrustMode != row.TrustMode || (row.TrustMode && principal.CredentialID == "") || principal.UserID != row.UserID || principal.TokenID != row.ID || row.RevokedAt != nil || !row.ExpiresAt.After(time.Now().UTC()) {
		return Unauthorized("MCP 访问令牌无效或已失效")
	}
	view, err := mcpAccessTokenView(*row)
	if err != nil {
		return err
	}
	scopes, err := normalizeMCPAccessScopes(principal.Scopes)
	if err != nil {
		return Forbidden("MCP 访问权限已变化，请重新连接")
	}
	canvasIDs, err := normalizeMCPCanvasIDs(principal.CanvasIDs)
	if err != nil || principal.Revision != view.Revision || !slices.Equal(scopes, view.Scopes) || !slices.Equal(canvasIDs, view.CanvasIDs) {
		return Forbidden("MCP 访问权限已变化，请重新连接")
	}
	if !mcpAllowsVisitorIP(view.AllowedIPs, principal.IP) {
		return Forbidden("当前 IP 不在 MCP 授权白名单内")
	}
	if principal.CredentialID != "" {
		credential, err := repo.MCPClientCredentialForUser(principal.UserID, principal.CredentialID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return Unauthorized("MCP 客户端凭据无效或已失效")
		}
		if err != nil {
			return err
		}
		if credential.TokenID != row.ID || credential.RevokedAt != nil {
			return Unauthorized("MCP 客户端凭据无效或已失效")
		}
		if principal.TrustMode && principal.consent != nil {
			return principal.consent.recheck(repo, principal)
		}
	}
	return nil
}

// The same account lock serializes policy edits, credential revocation and
// business effects, so stale authentication cannot commit a later mutation.
func (s *Service) lockMCPAccessPrincipal(repo *repository.Repository, principal *MCPAccessPrincipal) (*model.MCPAccessToken, error) {
	if principal == nil || principal.UserID == "" || principal.TokenID == "" {
		return nil, Unauthorized("MCP 访问授权无效")
	}
	row, err := repo.LockMCPAccessToken(principal.UserID, principal.TokenID, time.Now().UTC())
	if errors.Is(err, gorm.ErrRecordNotFound) || errors.Is(err, repository.ErrProfileAuthorization) {
		return nil, Unauthorized("MCP 访问令牌无效或已失效")
	}
	if err != nil {
		return nil, err
	}
	if err := s.validateMCPPrincipalWithToken(repo, principal, row); err != nil {
		return nil, err
	}
	if principal.CredentialID != "" {
		if err := repo.TouchMCPClientCredential(principal.UserID, principal.TokenID, principal.CredentialID, time.Now().UTC()); err != nil {
			return nil, err
		}
	}
	return row, nil
}
