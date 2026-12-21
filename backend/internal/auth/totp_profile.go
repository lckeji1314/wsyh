package auth

import (
	"time"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Initial enrollment requires the account's original proof. Changing an
// existing factor requires that factor or one of its unused recovery codes.
func (s *Service) changeProfileTOTP(actor *model.User, cookie string, req TOTPRequest, disable bool) (*TOTPSetup, error) {
	expected, session, err := s.profileSession(actor, cookie)
	if err != nil {
		return nil, err
	}
	var result *TOTPSetup
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		user, err := tx.LockTOTPUser(expected.ID)
		if err != nil {
			return err
		}
		if err := tx.CheckTOTPSession(expected, session); err != nil {
			return err
		}
		p, err := readTOTPPolicy(tx)
		if err != nil {
			return err
		}
		factor, err := tx.UserTOTP(user.ID)
		if err != nil {
			return err
		}
		if disable && (factor == nil || !p.canDisable(user.Role)) {
			return kernel.Forbidden("当前账号不能关闭两步验证")
		}
		setupAuthorized := !disable && session.TOTPSetupUntil != nil && session.TOTPSetupUntil.After(time.Now())
		if factor == nil {
			if !p.Enabled {
				return kernel.Forbidden("暂未开放两步验证绑定")
			}
			if !setupAuthorized || user.PasswordHash != "" {
				if err := authorizeProfileChange(user, session, req.CurrentPassword); err != nil {
					return err
				}
			}
		} else if !setupAuthorized {
			match, err := s.matchTOTP(factor, req.Code, true)
			if err != nil {
				return err
			}
			if !match {
				return kernel.BadAuthRequest("请输入尚未使用的动态码或恢复码")
			}
			if disable {
				return tx.ReplaceUserTOTP(user.ID, nil)
			}
			if err := tx.Save(factor); err != nil {
				return err
			}
		}
		key, encrypted, err := s.newTOTPKey(user)
		if err != nil {
			return err
		}
		token := RandomToken()
		result = &TOTPSetup{Ticket: token, Secret: key.Secret(), URI: key.URL()}
		return tx.CreateTOTPChallenge(&model.TOTPChallenge{
			TokenHash: HashToken(token), UserID: user.ID, SessionID: session.ID, EncryptedKey: encrypted,
			CredentialHash: credentialBinding(user, p, factor), ExpiresAt: time.Now().Add(totpLifetime),
		})
	})
	if err != nil {
		return nil, profileWriteError(err)
	}
	return result, nil
}

func (s *Service) StartProfileTOTP(actor *model.User, cookie string, req TOTPRequest) (*TOTPSetup, error) {
	return s.changeProfileTOTP(actor, cookie, req, false)
}

func (s *Service) ConfirmProfileTOTP(actor *model.User, cookie string, req TOTPRequest) ([]string, error) {
	_, session, err := s.profileSession(actor, cookie)
	if err != nil {
		return nil, err
	}
	result, err := s.completeTOTP(req.Ticket, req.Code, session, nil)
	if err != nil {
		return nil, err
	}
	return result.RecoveryCodes, nil
}

func (s *Service) DisableProfileTOTP(actor *model.User, cookie string, req TOTPRequest) error {
	_, err := s.changeProfileTOTP(actor, cookie, req, true)
	return err
}
