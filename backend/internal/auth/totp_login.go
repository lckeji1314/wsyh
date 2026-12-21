package auth

import (
	"errors"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func expiredTOTP() error {
	return kernel.NewAppError(410, "验证已过期或次数已用尽，请重新开始")
}

func credentialBinding(u *model.User, p TOTPPolicy, factor *model.UserTOTP) string {
	parts := u.ID + "\x00" + u.PasswordHash + "\x00" + u.Email + "\x00" + u.Phone + "\x00" + string(u.Role)
	if factor != nil {
		parts += "\x00" + factor.EncryptedKey
	}
	if p.required(u.Role) {
		parts += "\x00required"
	}
	if p.Enabled {
		parts += "\x00available"
	}
	return HashToken(parts)
}

func (s *Service) createAuthSession(expected *model.User, event *model.LoginLog) (*AuthSessionResult, error) {
	loginLogUser(event, expected)
	var result *AuthSessionResult
	err := s.repo.Transaction(func(tx *repository.Repository) error {
		user, err := tx.LockTOTPUser(expected.ID)
		if err != nil {
			return err
		}
		if user.Status != model.UserStatusActive || user.PasswordHash != expected.PasswordHash || user.Email != expected.Email || user.Phone != expected.Phone || user.Role != expected.Role {
			return repository.ErrProfileAuthorization
		}
		p, err := readTOTPPolicy(tx)
		if err != nil {
			return err
		}
		factor, err := tx.UserTOTP(user.ID)
		if err != nil {
			return err
		}
		if factor == nil && !p.required(user.Role) {
			result, err = s.issueSession(tx, user, event, false, false)
			return err
		}
		token := RandomToken()
		ticket := &model.TOTPChallenge{
			UserID: user.ID, TokenHash: HashToken(token), CredentialHash: credentialBinding(user, p, factor),
			ExpiresAt: time.Now().Add(totpLifetime), Method: event.Method, Source: event.Source,
		}
		result = &AuthSessionResult{Challenge: token, TOTP: "verify"}
		if factor == nil {
			_, ticket.EncryptedKey, err = s.newTOTPKey(user)
			if err != nil {
				return err
			}
			result.TOTP = "setup"
		}
		return tx.CreateTOTPChallenge(ticket)
	})
	if err != nil {
		return nil, profileWriteError(err)
	}
	if result.Session != "" {
		s.host.RecordActivity(expected.ID, "login", 1)
	}
	return result, nil
}

func loadChallenge(repo *repository.Repository, token, sessionID string) (*model.TOTPChallenge, error) {
	if len(token) != 64 {
		return nil, expiredTOTP()
	}
	ticket, err := repo.TOTPChallenge(HashToken(token))
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, expiredTOTP()
	}
	if err != nil {
		return nil, err
	}
	if ticket.SessionID != sessionID || ticket.Attempts >= totpMaxAttempts {
		return nil, expiredTOTP()
	}
	return ticket, nil
}

func (s *Service) TOTPChallenge(cookie string) (*TOTPChallengeInfo, error) {
	ticket, err := loadChallenge(s.repo, cookie, "")
	if err != nil {
		return nil, err
	}
	if ticket.EncryptedKey == "" {
		return &TOTPChallengeInfo{TOTP: "verify"}, nil
	}
	key, err := s.openTOTPKey(ticket.EncryptedKey)
	if err != nil {
		return nil, err
	}
	return &TOTPChallengeInfo{TOTP: "setup", Secret: key.Secret(), URI: key.URL()}, nil
}

// Both profile enrollment and pending logins consume the challenge and the
// proof in the same transaction, including the final session or revocation.
func (s *Service) completeTOTP(token, code string, session *model.AuthSession, event *model.LoginLog) (*AuthSessionResult, error) {
	sessionID := ""
	if session != nil {
		sessionID = session.ID
	}
	initial, err := loadChallenge(s.repo, token, sessionID)
	if err != nil {
		return nil, err
	}
	var rejected error
	var result AuthSessionResult
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		user, err := tx.LockTOTPUser(initial.UserID)
		if err != nil {
			return err
		}
		ticket, err := loadChallenge(tx, token, sessionID)
		if err != nil {
			return err
		}
		if session != nil {
			if err := tx.CheckTOTPSession(user, session); err != nil {
				return err
			}
		} else {
			event.Method, event.Source = ticket.Method, ticket.Source
			loginLogUser(event, user)
		}
		p, err := readTOTPPolicy(tx)
		if err != nil {
			return err
		}
		factor, err := tx.UserTOTP(user.ID)
		if err != nil {
			return err
		}
		if user.Status != model.UserStatusActive || ticket.CredentialHash != credentialBinding(user, p, factor) {
			return expiredTOTP()
		}
		setup := ticket.EncryptedKey != ""
		if setup {
			factor = &model.UserTOTP{UserID: user.ID, EncryptedKey: ticket.EncryptedKey}
		} else if factor == nil || session != nil {
			return expiredTOTP()
		}
		hadRecovery := factor.RecoveryHashes != ""
		match, err := s.matchTOTP(factor, code, !setup)
		if err != nil {
			return err
		}
		if !match {
			// Commit the failed attempt before returning the client error.
			ticket.Attempts++
			if ticket.Attempts >= totpMaxAttempts {
				rejected = expiredTOTP()
				return tx.DeleteTOTPChallenge(ticket.TokenHash)
			}
			rejected = kernel.BadAuthRequest("验证码无效或已使用，请检查后重试")
			return tx.Save(ticket)
		}
		var codes []string
		if setup {
			codes, factor.RecoveryHashes, err = recoveryCodes()
			if err != nil {
				return err
			}
			if err := tx.ReplaceUserTOTP(user.ID, factor); err != nil {
				return err
			}
		} else {
			if err := tx.Save(factor); err != nil {
				return err
			}
			if err := tx.DeleteTOTPChallenge(ticket.TokenHash); err != nil {
				return err
			}
		}
		if session == nil {
			if setup {
				event.Message = "已绑定验证器并完成两步验证"
			} else {
				event.Message = "已通过两步验证"
			}
			issued, err := s.issueSession(tx, user, event, true, hadRecovery && factor.RecoveryHashes == "")
			if err != nil {
				return err
			}
			result = *issued
		}
		result.RecoveryCodes = codes
		return nil
	})
	if err != nil {
		return nil, profileWriteError(err)
	}
	if rejected != nil {
		return nil, rejected
	}
	return &result, nil
}

func (s *Service) VerifyTOTPLogin(cookie, code string, ctx LoginContext) (*AuthSessionResult, error) {
	event := NewLoginLog("verification", "login", ctx)
	result, err := s.completeTOTP(cookie, code, nil, event)
	if err != nil {
		return nil, s.recordLoginFailure(event, err)
	}
	s.host.RecordActivity(result.User.ID, "login", 1)
	return result, nil
}
