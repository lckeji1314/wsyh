package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/pquerna/otp"
	"github.com/pquerna/otp/totp"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const (
	totpPolicyKey    = "auth_totp_policy"
	totpDefaultsJSON = `{"enabled":true,"requireAdmin":true,"requireUser":false,"allowUserDisable":true}`
	totpLifetime     = 5 * time.Minute
	totpMaxAttempts  = 5
)

type TOTPPolicy struct {
	Enabled          bool `json:"enabled"`
	RequireAdmin     bool `json:"requireAdmin"`
	RequireUser      bool `json:"requireUser"`
	AllowUserDisable bool `json:"allowUserDisable"`
}

type TOTPStatus struct {
	SetupAuthorizedUntil *time.Time `json:"setupAuthorizedUntil,omitempty"`
	Enabled              bool       `json:"enabled"`
	Required             bool       `json:"required"`
	Available            bool       `json:"available"`
	CanDisable           bool       `json:"canDisable"`
	RecoveryRemaining    int        `json:"recoveryRemaining"`
}

type TOTPRequest struct {
	CurrentPassword string `json:"currentPassword"`
	Code            string `json:"code"`
	Ticket          string `json:"ticket"`
}

type TOTPSetup struct {
	Ticket string `json:"ticket"`
	Secret string `json:"secret"`
	URI    string `json:"uri"`
}

type TOTPChallengeInfo struct {
	TOTP   string `json:"totp"`
	Secret string `json:"secret,omitempty"`
	URI    string `json:"uri,omitempty"`
}

func readTOTPPolicy(repo *repository.Repository) (TOTPPolicy, error) {
	var p TOTPPolicy
	row, err := repo.TOTPPolicyForShare(totpPolicyKey, totpDefaultsJSON)
	if err != nil {
		return p, err
	}
	raw := row.ValueJSON
	if row.Key == "" {
		raw = totpDefaultsJSON
	}
	if json.Unmarshal([]byte(raw), &p) != nil || !p.Enabled && (p.RequireAdmin || p.RequireUser) {
		return p, kernel.NewAppError(503, "两步验证策略格式无效")
	}
	return p, nil
}

func (p TOTPPolicy) required(role model.UserRole) bool {
	if role == model.UserRoleAdmin {
		return p.RequireAdmin
	}
	return p.RequireUser
}

func (p TOTPPolicy) canDisable(role model.UserRole) bool {
	return !p.required(role) && (role == model.UserRoleAdmin || p.AllowUserDisable)
}

func (s *Service) AdminTOTPPolicy(actor *model.User) (*TOTPPolicy, error) {
	if err := s.host.RequireAdmin(actor); err != nil {
		return nil, err
	}
	p, err := readTOTPPolicy(s.repo)
	return &p, err
}

func (s *Service) UpdateTOTPPolicy(actor *model.User, p TOTPPolicy) (*TOTPPolicy, error) {
	if err := s.host.RequireAdmin(actor); err != nil {
		return nil, err
	}
	if !p.Enabled && (p.RequireAdmin || p.RequireUser) {
		return nil, kernel.BadAuthRequest("强制两步验证时必须开放绑定")
	}
	raw, err := json.Marshal(p)
	if err != nil {
		return nil, err
	}
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		if err := tx.SaveSystemSetting(&model.SystemSetting{Key: totpPolicyKey, ValueJSON: string(raw), UpdatedBy: actor.ID}); err != nil {
			return err
		}
		var roles []model.UserRole
		if p.RequireAdmin {
			roles = append(roles, model.UserRoleAdmin)
		}
		if p.RequireUser {
			roles = append(roles, model.UserRoleUser)
		}
		if len(roles) > 0 {
			if err := tx.RevokeUnverifiedSessions(roles); err != nil {
				return err
			}
		}
		return tx.AppendAdminAudit(&model.AdminAuditEvent{
			ID: kernel.NewID(), ActorUserID: actor.ID, Action: "auth.totp.update", TargetType: "setting",
			TargetID: totpPolicyKey, Summary: "更新两步验证策略", MetadataJSON: string(raw), CreatedAt: time.Now(),
		})
	})
	return &p, err
}

func (s *Service) totpStatus(user *model.User) (TOTPStatus, error) {
	p, err := readTOTPPolicy(s.repo)
	if err != nil {
		return TOTPStatus{}, err
	}
	factor, err := s.repo.UserTOTP(user.ID)
	if err != nil {
		return TOTPStatus{}, err
	}
	status := TOTPStatus{Available: p.Enabled, Required: p.required(user.Role), Enabled: factor != nil}
	if factor != nil {
		status.CanDisable = p.canDisable(user.Role)
		status.RecoveryRemaining = len(strings.Fields(factor.RecoveryHashes))
	}
	return status, nil
}

func (s *Service) newTOTPKey(user *model.User) (*otp.Key, string, error) {
	key, err := totp.Generate(totp.GenerateOpts{Issuer: DefaultBrandName, AccountName: user.Username})
	if err != nil {
		return nil, "", err
	}
	sealed, err := s.host.EncryptSecret(key.URL())
	if err != nil || sealed == "" || sealed == key.URL() {
		return nil, "", kernel.NewAppError(503, "验证器密钥加密不可用")
	}
	return key, sealed, nil
}

func (s *Service) openTOTPKey(sealed string) (*otp.Key, error) {
	raw, err := s.host.DecryptSecret(sealed)
	if err == nil && raw != sealed {
		if key, parseErr := otp.NewKeyFromURL(raw); parseErr == nil && key.Secret() != "" {
			return key, nil
		}
	}
	return nil, kernel.NewAppError(503, "无法读取验证器密钥，请检查站点加密配置")
}

func recoveryCodes() ([]string, string, error) {
	codes, hashes := make([]string, 10), make([]string, 10)
	for i := range codes {
		var b [8]byte
		if _, err := rand.Read(b[:]); err != nil {
			return nil, "", err
		}
		value := strings.ToUpper(hex.EncodeToString(b[:]))
		codes[i] = value[:4] + "-" + value[4:8] + "-" + value[8:12] + "-" + value[12:]
		hashes[i] = HashToken(value)
	}
	return codes, strings.Join(hashes, " "), nil
}

// Under the user lock, accept each time step or recovery code at most once.
// The caller commits its consumption with the authorized change.
func (s *Service) matchTOTP(factor *model.UserTOTP, input string, allowRecovery bool) (bool, error) {
	code := strings.ToUpper(strings.Join(strings.Fields(strings.ReplaceAll(input, "-", "")), ""))
	if len(code) == 16 && allowRecovery {
		hash := HashToken(code)
		hashes := strings.Fields(factor.RecoveryHashes)
		for i, saved := range hashes {
			if hmac.Equal([]byte(hash), []byte(saved)) {
				factor.RecoveryHashes = strings.Join(append(hashes[:i], hashes[i+1:]...), " ")
				return true, nil
			}
		}
		return false, nil
	}
	if len(code) != 6 || strings.Trim(code, "0123456789") != "" {
		return false, nil
	}
	key, err := s.openTOTPKey(factor.EncryptedKey)
	if err != nil {
		return false, err
	}
	now := time.Now().Unix() / 30
	for _, step := range []int64{now, now - 1, now + 1} {
		if step <= factor.LastStep {
			continue
		}
		expected, err := totp.GenerateCode(key.Secret(), time.Unix(step*30, 0))
		if err != nil {
			return false, errors.New("验证器配置无效")
		}
		if hmac.Equal([]byte(expected), []byte(code)) {
			factor.LastStep = step
			return true, nil
		}
	}
	return false, nil
}
