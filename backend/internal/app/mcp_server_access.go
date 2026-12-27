package app

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

const mcpAccessTokenPrefix = "wsyh_mcp_"

var mcpAccessScopes = append([]string{"read", "write", "generate", "skills", "resources", "projects", "memory", "ecommerce"}, mcpWorkScopes...)

type MCPAccessTokenInput struct {
	TrustMode     bool     `json:"trustMode"`
	Name          string   `json:"name"`
	Scopes        []string `json:"scopes"`
	CanvasIDs     []string `json:"canvasIds"`
	AllowedIPs    []string `json:"allowedIPs"`
	ExpiresInDays int      `json:"expiresInDays"`
}

type MCPAccessTokenView struct {
	TrustMode      bool       `json:"trustMode"`
	ID             string     `json:"id"`
	Name           string     `json:"name"`
	TokenPrefix    string     `json:"tokenPrefix"`
	Scopes         []string   `json:"scopes"`
	CanvasIDs      []string   `json:"canvasIds"`
	AllowedIPs     []string   `json:"allowedIPs"`
	Revision       int64      `json:"revision"`
	NeedsReinstall bool       `json:"needsReinstall"`
	ExpiresAt      time.Time  `json:"expiresAt"`
	RevokedAt      *time.Time `json:"revokedAt,omitempty"`
	CreatedAt      time.Time  `json:"createdAt"`
	LastUsedAt     *time.Time `json:"lastUsedAt,omitempty"`
}

type MCPAccessTokenCreated struct {
	Token       string             `json:"token"`
	AccessToken MCPAccessTokenView `json:"accessToken"`
}

// MCPAccessPrincipal carries only authorization identity, never the credential.
// Resource ownership must still be checked by each business service.
type MCPAccessPrincipal struct {
	TrustMode    bool `json:"-"`
	consent      *mcpCallConsent
	SourceName   string   `json:"-"`
	UserID       string   `json:"-"`
	TokenID      string   `json:"-"`
	Scopes       []string `json:"scopes"`
	CanvasIDs    []string `json:"canvasIds"`
	Revision     int64    `json:"-"`
	CredentialID string   `json:"-"`
	IP           string   `json:"-"`
}

func (p *MCPAccessPrincipal) HasScope(scope string) bool {
	if p == nil || p.UserID == "" || p.TokenID == "" || !slices.Contains(p.Scopes, scope) {
		return false
	}
	return !p.TrustMode || (p.consent != nil && slices.Contains(p.consent.scopes, scope))
}

// An empty allowlist grants all canvases owned by this user, never other users'
// canvases. Empty canvas IDs do not designate a resource and are rejected.
func (p *MCPAccessPrincipal) AllowCanvas(canvasID string) bool {
	return p != nil && p.UserID != "" && p.TokenID != "" && strings.TrimSpace(canvasID) != "" &&
		(len(p.CanvasIDs) == 0 || slices.Contains(p.CanvasIDs, canvasID))
}

func mcpAccessTokenHash(raw string) string {
	digest := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(digest[:])
}

func normalizeMCPAccessScopes(values []string) ([]string, error) {
	if len(values) == 0 || len(values) > len(mcpAccessScopes) {
		return nil, BadAuthRequest("请明确选择至少一项有效的 MCP 权限")
	}
	seen := make(map[string]bool, len(values))
	for _, value := range values {
		if !slices.Contains(mcpAccessScopes, value) || seen[value] {
			return nil, BadAuthRequest("MCP 权限包含无效或重复的项目")
		}
		seen[value] = true
	}
	result := append([]string(nil), values...)
	slices.Sort(result)
	return result, nil
}

func normalizeMCPCanvasIDs(values []string) ([]string, error) {
	if len(values) > 100 {
		return nil, BadAuthRequest("MCP 画布授权最多指定 100 张画布")
	}
	result := make([]string, 0, len(values))
	seen := make(map[string]bool, len(values))
	for _, value := range values {
		if err := validateCloudAgentID(value, "画布 ID", 80); err != nil {
			return nil, err
		}
		if seen[value] {
			return nil, BadAuthRequest("MCP 画布授权不能包含重复 ID")
		}
		seen[value] = true
		result = append(result, value)
	}
	slices.Sort(result)
	return result, nil
}

func mcpAccessTokenView(row model.MCPAccessToken) (MCPAccessTokenView, error) {
	view := MCPAccessTokenView{TrustMode: row.TrustMode, ID: row.ID, Name: row.Name, TokenPrefix: row.TokenPrefix, ExpiresAt: row.ExpiresAt,
		RevokedAt: row.RevokedAt, CreatedAt: row.CreatedAt, LastUsedAt: row.LastUsedAt, Revision: row.Revision, NeedsReinstall: strings.HasPrefix(row.TokenPrefix, "yc_mcp_")}
	if err := json.Unmarshal([]byte(row.ScopesJSON), &view.Scopes); err != nil {
		return MCPAccessTokenView{}, kernel.WrapAppError(500, "MCP 访问令牌权限记录无效", err)
	}
	if err := json.Unmarshal([]byte(row.CanvasIDsJSON), &view.CanvasIDs); err != nil {
		return MCPAccessTokenView{}, kernel.WrapAppError(500, "MCP 访问令牌画布记录无效", err)
	}
	if err := json.Unmarshal([]byte(row.AllowedIPsJSON), &view.AllowedIPs); err != nil {
		return MCPAccessTokenView{}, kernel.WrapAppError(500, "MCP 访问令牌 IP 记录无效", err)
	}
	allowedIPs, err := normalizeMCPAllowedIPs(view.AllowedIPs)
	if err != nil || view.Revision < 1 {
		return MCPAccessTokenView{}, kernel.WrapAppError(500, "MCP 访问令牌策略记录无效", err)
	}
	view.AllowedIPs = allowedIPs
	scopes, err := normalizeMCPAccessScopes(view.Scopes)
	if err != nil {
		return MCPAccessTokenView{}, kernel.WrapAppError(500, "MCP 访问令牌权限记录无效", err)
	}
	canvasIDs, err := normalizeMCPCanvasIDs(view.CanvasIDs)
	if err != nil {
		return MCPAccessTokenView{}, kernel.WrapAppError(500, "MCP 访问令牌画布记录无效", err)
	}
	view.Scopes, view.CanvasIDs = scopes, canvasIDs
	return view, nil
}

func (s *Service) ListMCPAccessTokens(userID string) ([]MCPAccessTokenView, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	rows, err := s.repo.MCPAccessTokens(userID)
	if err != nil {
		return nil, err
	}
	items := make([]MCPAccessTokenView, 0, len(rows))
	for _, row := range rows {
		view, err := mcpAccessTokenView(row)
		if err != nil {
			return nil, err
		}
		items = append(items, view)
	}
	return items, nil
}

func (s *Service) CreateMCPAccessToken(userID string, input MCPAccessTokenInput) (*MCPAccessTokenCreated, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	name, err := normalizeMCPTokenName(input.Name)
	if err != nil {
		return nil, err
	}
	if input.ExpiresInDays < 1 || input.ExpiresInDays > 365 {
		return nil, BadAuthRequest("MCP 访问令牌有效期必须明确设置为 1–365 天")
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
	var secret [32]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return nil, kernel.WrapAppError(500, "无法生成 MCP 访问令牌", err)
	}
	raw := mcpAccessTokenPrefix + base64.RawURLEncoding.EncodeToString(secret[:])
	scopesJSON, err := json.Marshal(scopes)
	if err != nil {
		return nil, err
	}
	canvasJSON, err := json.Marshal(canvasIDs)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	ipsJSON, _ := json.Marshal(allowedIPs)
	row := &model.MCPAccessToken{TrustMode: input.TrustMode, ID: newID(), UserID: userID, Name: name, TokenHash: mcpAccessTokenHash(raw),
		TokenPrefix: raw[:len(mcpAccessTokenPrefix)+6], ScopesJSON: string(scopesJSON), CanvasIDsJSON: string(canvasJSON),
		AllowedIPsJSON: string(ipsJSON), Revision: 1, ExpiresAt: now.Add(time.Duration(input.ExpiresInDays) * 24 * time.Hour), CreatedAt: now}
	for _, canvasID := range canvasIDs {
		if _, err := s.repo.CanvasProjectForUser(userID, canvasID); err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, NotFound("授权画布不存在或不属于当前账号")
			}
			return nil, err
		}
	}
	err = s.repo.CreateMCPAccessToken(row, repository.MCPAccessTokenLimit, now)
	if errors.Is(err, repository.ErrMCPAccessTokenLimit) {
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
	// An on-demand policy is never a usable credential. Each installation
	// receives its own credential and requires a separate website decision.
	if input.TrustMode {
		raw = ""
	}
	return &MCPAccessTokenCreated{Token: raw, AccessToken: view}, nil
}

func (s *Service) RevokeMCPAccessToken(userID, id string) error {
	if err := s.RequireSkillAccess(userID); err != nil {
		return err
	}
	if err := validateCloudAgentID(id, "令牌 ID", 36); err != nil {
		return err
	}
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.RevokeMCPAccessToken(userID, id, time.Now().UTC()); err != nil {
			return err
		}
		return invalidateMCPTokenApprovals(repo, userID, id)
	})
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return NotFound("MCP 访问令牌不存在")
	}
	if errors.Is(err, repository.ErrProfileAuthorization) {
		return Forbidden("账号状态已变化，请重新登录")
	}
	return err
}

func (s *Service) AuthenticateMCPAccessToken(raw string, visitorIP ...string) (*MCPAccessPrincipal, error) {
	if len(raw) != len(mcpAccessTokenPrefix)+43 || !strings.HasPrefix(raw, mcpAccessTokenPrefix) {
		return nil, Unauthorized("MCP 访问令牌无效或已失效")
	}
	decoded, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(raw, mcpAccessTokenPrefix))
	if err != nil || len(decoded) != 32 {
		return nil, Unauthorized("MCP 访问令牌无效或已失效")
	}
	row, err := s.repo.MCPAccessTokenByHash(mcpAccessTokenHash(raw))
	credentialID, source := "", ""
	if errors.Is(err, gorm.ErrRecordNotFound) {
		credential, credentialErr := s.repo.MCPClientCredentialByHash(mcpAccessTokenHash(raw))
		if errors.Is(credentialErr, gorm.ErrRecordNotFound) {
			return nil, Unauthorized("MCP 访问令牌无效或已失效")
		}
		if credentialErr != nil {
			return nil, credentialErr
		}
		if credential.RevokedAt != nil {
			return nil, Unauthorized("MCP 访问令牌无效或已失效")
		}
		credentialID, source = credential.ID, credential.Name
		row, err = s.repo.MCPAccessTokenForUser(credential.UserID, credential.TokenID)
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, Unauthorized("MCP 访问令牌无效或已失效")
	}
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	if row.RevokedAt != nil || !row.ExpiresAt.After(now) {
		return nil, Unauthorized("MCP 访问令牌无效或已失效")
	}
	if err := s.RequireSkillAccess(row.UserID); err != nil {
		return nil, err
	}
	view, err := mcpAccessTokenView(*row)
	if err != nil {
		return nil, err
	}
	if source == "" {
		source = row.Name
	}
	principal := &MCPAccessPrincipal{TrustMode: row.TrustMode, SourceName: source, UserID: row.UserID, TokenID: row.ID, Scopes: view.Scopes, CanvasIDs: view.CanvasIDs, Revision: view.Revision, CredentialID: credentialID}
	if len(visitorIP) > 0 {
		principal.IP = strings.TrimSpace(visitorIP[0])
	}
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		_, err := s.lockMCPAccessPrincipal(repo, principal)
		return err
	})
	if err != nil {
		return nil, err
	}
	return principal, nil
}

// Revalidate at the business action boundary, including resumed approvals.
// An earlier successful HTTP authentication does not authorize later effects
// after this token or its account has been revoked.
func (s *Service) ValidateMCPAccessPrincipal(principal *MCPAccessPrincipal) error {
	if principal == nil || principal.UserID == "" || principal.TokenID == "" {
		return Unauthorized("MCP 访问授权无效")
	}
	row, err := s.repo.MCPAccessTokenForUser(principal.UserID, principal.TokenID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return Unauthorized("MCP 访问令牌无效或已失效")
	}
	if err != nil {
		return err
	}
	if row.RevokedAt != nil || !row.ExpiresAt.After(time.Now().UTC()) {
		return Unauthorized("MCP 访问令牌无效或已失效")
	}
	if err := s.RequireSkillAccess(principal.UserID); err != nil {
		return err
	}
	return s.validateMCPPrincipalWithToken(s.repo, principal, row)
}
