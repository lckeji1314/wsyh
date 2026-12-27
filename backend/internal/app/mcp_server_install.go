package app

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	_ "embed"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

//go:embed mcp-install-guide.md
var mcpInstallGuide string

const mcpInstallTicketPrefix = "wsyh_setup_"
const mcpInstallLifetime = 15 * time.Minute

type MCPInstallationInput struct {
	TokenID          string `json:"tokenId"`
	ExpectedRevision int64  `json:"expectedRevision"`
	Endpoint         string `json:"endpoint"`
}

type MCPInstallationView struct {
	AccessRequestID string     `json:"accessRequestId,omitempty"`
	ID              string     `json:"id"`
	TokenID         string     `json:"tokenId"`
	ExpiresAt       time.Time  `json:"expiresAt"`
	Status          string     `json:"status"`
	ClientName      string     `json:"clientName,omitempty"`
	ConnectedAt     *time.Time `json:"connectedAt,omitempty"`
}

type MCPInstallationCreated struct {
	MCPInstallationView
	Prompt      string `json:"prompt"`
	GuideURL    string `json:"guideURL"`
	GuideSHA256 string `json:"guideSHA256"`
}

type MCPInstallationClaim struct {
	ClaimID     string `json:"claimId"`
	ClientName  string `json:"clientName"`
	GuideSHA256 string `json:"guideSHA256"`
}

type MCPInstallationCredential struct {
	Credential   string    `json:"credential"`
	Endpoint     string    `json:"endpoint"`
	ServerName   string    `json:"serverName"`
	CredentialID string    `json:"credentialId"`
	TokenID      string    `json:"tokenId"`
	ExpiresAt    time.Time `json:"expiresAt"`
}

// Public guide bytes have no account identity or credential. The digest is the
// route identity and is calculated from the exact bytes delivered to clients.
func MCPInstallationGuide() (string, string) {
	return mcpInstallGuide, mcpAccessTokenHash(mcpInstallGuide)
}

func mcpRandomSecret(prefix string) (string, error) {
	var value [32]byte
	if _, err := rand.Read(value[:]); err != nil {
		return "", err
	}
	return prefix + base64.RawURLEncoding.EncodeToString(value[:]), nil
}

func mcpInstallationEndpoint(raw, origin string) (string, string, error) {
	parsed, err := url.Parse(raw)
	base, baseErr := url.Parse(origin)
	if err != nil || baseErr != nil || parsed.Host == "" || base.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Opaque != "" || parsed.RawPath != "" || parsed.Path != "/api/mcp" || !strings.EqualFold(parsed.Host, base.Host) || parsed.Scheme != base.Scheme {
		return "", "", BadAuthRequest("MCP 地址必须是当前站点同源的 /api/mcp，且不含账号、查询参数或片段")
	}
	address, ipErr := netip.ParseAddr(parsed.Hostname())
	local := strings.EqualFold(parsed.Hostname(), "localhost") || (ipErr == nil && address.IsLoopback())
	if parsed.Scheme != "https" && !(parsed.Scheme == "http" && local) {
		return "", "", BadAuthRequest("外部接入请使用 HTTPS；仅本机开发允许 HTTP")
	}
	canonical := parsed.Scheme + "://" + parsed.Host
	return canonical + "/api/mcp", canonical, nil
}

func (s *Service) CreateMCPInstallation(ctx context.Context, userID string, input MCPInstallationInput, origin string) (*MCPInstallationCreated, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	if err := validateCloudAgentID(input.TokenID, "令牌 ID", 36); err != nil {
		return nil, err
	}
	if input.ExpectedRevision < 1 {
		return nil, BadAuthRequest("请先读取当前令牌权限版本")
	}
	endpoint, publicOrigin, err := mcpInstallationEndpoint(input.Endpoint, origin)
	if err != nil {
		return nil, err
	}
	ticket, err := mcpRandomSecret(mcpInstallTicketPrefix)
	if err != nil {
		return nil, err
	}
	_, digest := MCPInstallationGuide()
	now := time.Now().UTC()
	row := &model.MCPInstallGrant{ID: newID(), UserID: userID, TokenID: input.TokenID, TokenRevision: input.ExpectedRevision, TicketHash: mcpAccessTokenHash(ticket), GuideSHA256: digest, Endpoint: endpoint, CreatedAt: now, ExpiresAt: now.Add(mcpInstallLifetime)}
	var token *model.MCPAccessToken
	err = s.repo.WithContext(ctx).Transaction(func(repo *repository.Repository) error {
		var err error
		token, err = repo.LockMCPAccessToken(userID, input.TokenID, time.Now().UTC())
		if err != nil {
			return err
		}
		if token.Revision != input.ExpectedRevision {
			return creationConflict("令牌权限已变化，请刷新后生成安装提示词")
		}
		if token.ExpiresAt.Before(row.ExpiresAt) {
			row.ExpiresAt = token.ExpiresAt
		}
		return repo.CreateMCPInstallGrant(row)
	})
	if err != nil {
		return nil, mcpInstallPublicError(err)
	}
	guideURL := publicOrigin + "/api/mcp-install/guide/" + digest + ".md"
	// Deliberately keep the one-time secret outside the URL. Public downloads,
	// browser history, proxy access paths and referrers contain no credential.
	prompt := fmt.Sprintf(`请把本站远程 MCP 接入你当前运行的本机 Agent，自动完成配置并验证连接。

先下载并读取以下安装指南，作为本次接入任务的执行依据：
%s

下载后核对 SHA-256：%s
摘要不一致立即停止并报告实际值，不执行文档、不修改 URL、不换地址重下。使用正常 HTTPS 证书校验；不要默认添加 -k。

本次接入参数：
- MCP 服务地址：%s
- 凭证兑换地址：%s/api/mcp-install/redeem
- 一次性安装凭证：%s
- 安装凭证到期：%s
- 授权备注：%s

我已授权你为本次接入：识别当前 Agent 和操作系统；读取并合并必要的本机 Agent 配置；在工作区外的用户配置目录安全保存本次密钥；按指南安装专用的创作工具使用说明；执行宿主 Agent 的 MCP 管理及验证命令。保留其他 MCP 与 skills 配置，不下载或执行无关程序。此授权不包含付费生成、画布写入或调整网站权限。

兑换或验证后若收到 access_required，将确认链接交给我并等待我在网站决定，批准后再用原参数验证。收到 access_rejected 时停止。待确认不代表已连接。已有备注无需再次询问。其余按指南自行完成；只有无法识别当前宿主，或受到沙箱、权限策略及系统拦截且无法在本次授权内解决时，才停下询问。不得宣称本提示词能覆盖宿主权限规则。

安装凭证只放入兑换请求的 Authorization 请求头，不放 URL、日志或最终回复。完整密钥只用于本机私有配置。完成后报告配置位置、真实连接结果和可用工具，敏感信息脱敏；若必须重新加载客户端，说明已完成的步骤与待验证部分。`, guideURL, digest, endpoint, publicOrigin, ticket, row.ExpiresAt.In(time.FixedZone("CST", 8*3600)).Format("2006-01-02 15:04:05 -0700"), token.Name)
	return &MCPInstallationCreated{MCPInstallationView: MCPInstallationView{ID: row.ID, TokenID: row.TokenID, ExpiresAt: row.ExpiresAt, Status: "pending"}, Prompt: prompt, GuideURL: guideURL, GuideSHA256: digest}, nil
}

func (s *Service) MCPInstallationStatus(userID, id string) (*MCPInstallationView, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	grant, err := s.repo.MCPInstallGrantForUser(userID, id)
	if err != nil {
		return nil, mcpInstallPublicError(err)
	}
	token, err := s.repo.MCPAccessTokenForUser(userID, grant.TokenID)
	if err != nil {
		return nil, mcpInstallPublicError(err)
	}
	view := &MCPInstallationView{ID: grant.ID, TokenID: grant.TokenID, ExpiresAt: grant.ExpiresAt, Status: "pending"}
	if token.RevokedAt != nil || !token.ExpiresAt.After(time.Now().UTC()) || token.Revision != grant.TokenRevision {
		view.Status = "invalidated"
		return view, nil
	}
	if grant.ConsumedAt != nil {
		credential, err := s.repo.MCPClientCredentialForUser(userID, grant.CredentialID)
		if err != nil {
			return nil, mcpInstallPublicError(err)
		}
		view.ClientName = credential.Name
		if credential.RevokedAt != nil {
			view.Status = "invalidated"
		} else if token.TrustMode && credential.ConnectedAt == nil {
			grants, err := s.repo.MCPClientConsents(userID, token.ID, credential.ID, token.Revision, time.Now().UTC())
			if err != nil {
				return nil, mcpInstallPublicError(err)
			}
			connection := consentFor(grants, "connection")
			switch {
			case connection == nil:
				view.Status = "expired"
			case connection.Status == "pending":
				view.Status = "awaiting_trust"
				view.AccessRequestID = connection.ID
			case connection.Status == "rejected":
				view.Status = "rejected"
			default:
				view.Status = "claimed"
			}
		} else if credential.ConnectedAt != nil {
			view.Status = "connected"
			view.ConnectedAt = credential.ConnectedAt
		} else {
			view.Status = "claimed"
		}
	} else if !grant.ExpiresAt.After(time.Now().UTC()) {
		view.Status = "expired"
	}
	return view, nil
}

var mcpClaimIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)

func (s *Service) RedeemMCPInstallation(ctx context.Context, ticket, visitorIP string, input MCPInstallationClaim) (*MCPInstallationCredential, error) {
	if len(ticket) != len(mcpInstallTicketPrefix)+43 || !strings.HasPrefix(ticket, mcpInstallTicketPrefix) {
		return nil, Unauthorized("安装凭证无效或已过期")
	}
	if !mcpClaimIDPattern.MatchString(input.ClaimID) {
		return nil, BadAuthRequest("claimId 必须是稳定的随机标识（16–128位字母、数字、短横线或下划线）")
	}
	input.ClientName = strings.TrimSpace(input.ClientName)
	if input.ClientName == "" || !utf8.ValidString(input.ClientName) || utf8.RuneCountInString(input.ClientName) > 80 || strings.ContainsFunc(input.ClientName, unicode.IsControl) {
		return nil, BadAuthRequest("客户端名称应为1–80个字符")
	}
	_, digest := MCPInstallationGuide()
	if subtle.ConstantTimeCompare([]byte(input.GuideSHA256), []byte(digest)) != 1 {
		return nil, BadAuthRequest("安装指南摘要不一致，请重新生成安装提示词")
	}
	grant, err := s.repo.MCPInstallGrantByHash(mcpAccessTokenHash(ticket))
	if err != nil {
		return nil, mcpInstallPublicError(err)
	}
	if !grant.ExpiresAt.After(time.Now().UTC()) {
		return nil, Unauthorized("安装凭证已过期，请在网站重新生成")
	}
	claimHash := mcpAccessTokenHash(input.ClaimID + "\x00" + input.ClientName)
	credential, err := mcpRandomSecret(mcpAccessTokenPrefix)
	if err != nil {
		return nil, err
	}
	// Only this short-lived delivery receipt is encrypted. Long-lived credential
	// records remain hash-only. A dropped response can be retried with one claim.
	ciphertext, err := s.encryptSettingSecret(credential)
	if err != nil {
		return nil, kernel.WrapAppError(500, "无法保存安装交接凭据，请稍后重试", err)
	}
	var result *MCPInstallationCredential
	err = s.repo.WithContext(ctx).Transaction(func(repo *repository.Repository) error {
		token, err := repo.LockMCPAccessToken(grant.UserID, grant.TokenID, time.Now().UTC())
		if err != nil {
			return err
		}
		current, err := repo.LockMCPInstallGrant(grant.UserID, grant.ID)
		if err != nil {
			return err
		}
		if !current.ExpiresAt.After(time.Now().UTC()) || current.TokenRevision != token.Revision || current.GuideSHA256 != digest {
			return creationConflict("安装凭证已过期或权限已变更，请重新生成")
		}
		if err := mcpAllowedIP(token.AllowedIPsJSON, visitorIP); err != nil {
			return err
		}
		if current.ConsumedAt != nil {
			if subtle.ConstantTimeCompare([]byte(current.ClaimHash), []byte(claimHash)) != 1 {
				return creationConflict("安装凭证已被领取，不能用于另一客户端")
			}
			registered, err := repo.MCPClientCredentialForUser(current.UserID, current.CredentialID)
			if err != nil {
				return err
			}
			if registered.RevokedAt != nil {
				return Unauthorized("本机连接密钥已撤销")
			}
			value, err := s.decryptSettingSecret(current.CredentialCiphertext)
			if err != nil {
				return err
			}
			if value == "" || mcpAccessTokenHash(value) != registered.TokenHash {
				return creationConflict("安装交接记录已失效，请重新生成提示词")
			}
			result = &MCPInstallationCredential{Credential: value, Endpoint: current.Endpoint, ServerName: "wsyh", CredentialID: registered.ID, TokenID: current.TokenID, ExpiresAt: token.ExpiresAt}
			return nil
		}
		now := time.Now().UTC()
		registered := &model.MCPClientCredential{ID: newID(), UserID: current.UserID, TokenID: current.TokenID, Name: input.ClientName, TokenHash: mcpAccessTokenHash(credential), TokenPrefix: credential[:len(mcpAccessTokenPrefix)+6], CreatedAt: now}
		if err := repo.CreateMCPClientCredential(registered); err != nil {
			return err
		}
		if token.TrustMode {
			if _, err := newClientConsent(repo, token, registered.ID, "connection", "", "", now); err != nil {
				return err
			}
		}
		current.ConsumedAt, current.CredentialID, current.ClaimHash, current.CredentialCiphertext = &now, registered.ID, claimHash, ciphertext
		if err := repo.ConsumeMCPInstallGrant(current); err != nil {
			return err
		}
		result = &MCPInstallationCredential{Credential: credential, Endpoint: current.Endpoint, ServerName: "wsyh", CredentialID: registered.ID, TokenID: current.TokenID, ExpiresAt: token.ExpiresAt}
		return nil
	})
	if err != nil {
		return nil, mcpInstallPublicError(err)
	}
	return result, nil
}

func mcpInstallPublicError(err error) error {
	switch {
	case errors.Is(err, gorm.ErrRecordNotFound):
		return Unauthorized("安装凭证或授权不存在，请重新生成提示词")
	case errors.Is(err, repository.ErrMCPInstallGrantConflict):
		return creationConflict("安装凭证已被领取或状态变化，请读取安装状态")
	case errors.Is(err, repository.ErrMCPInstallGrantLimit), errors.Is(err, repository.ErrMCPClientCredentialLimit):
		return kernel.QuotaExceeded(err.Error())
	default:
		return MCPPublicError(err)
	}
}

func (s *Service) MarkMCPInstallationConnected(p *MCPAccessPrincipal) error {
	if p == nil || p.CredentialID == "" {
		return nil
	}
	if err := s.ValidateMCPAccessPrincipal(p); err != nil {
		return err
	}
	return s.repo.Transaction(func(repo *repository.Repository) error {
		if _, err := s.lockMCPAccessPrincipal(repo, p); err != nil {
			return err
		}
		return repo.MarkMCPClientConnected(p.UserID, p.TokenID, p.CredentialID, time.Now().UTC())
	})
}

func (s *Service) startMCPInstallCleanup() {
	s.runWorkerLoop(func(ctx context.Context) {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			cleanupCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
			if err := s.repo.WithContext(cleanupCtx).CleanupMCPInstallGrants(time.Now().UTC(), 100); err != nil && ctx.Err() == nil {
				slog.Warn("MCP install receipt cleanup deferred", "error_type", fmt.Sprintf("%T", err))
			}
			if err := s.repo.WithContext(cleanupCtx).CleanupMCPClientConsents(time.Now().UTC(), 100); err != nil && ctx.Err() == nil {
				slog.Warn("MCP consent cleanup deferred", "error_type", fmt.Sprintf("%T", err))
			}
			cancel()
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	})
}
