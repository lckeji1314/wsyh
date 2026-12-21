package repository

import (
	"time"

	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

// Lock the account before reading challenges or factors. A second submission
// must observe any code consumption or factor change committed by the first.
func (r *Repository) LockTOTPUser(id string) (*model.User, error) {
	if err := lockProfileUser(r.db, id); err != nil {
		return nil, err
	}
	var user model.User
	if err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).First(&user, "id = ?", id).Error; err != nil {
		return nil, err
	}
	return &user, nil
}

func (r *Repository) CheckTOTPSession(user *model.User, session *model.AuthSession) error {
	if user.ID != session.UserID {
		return ErrProfileAuthorization
	}
	return profileAuthorization(r.db, user, session, time.Now(), false)
}

// Concurrent logins may share this lock. Saving a stricter policy waits for
// in-flight session issuance before revoking unverified sessions.
func (r *Repository) TOTPPolicyForShare(key, defaultJSON string) (*model.SystemSetting, error) {
	var value model.SystemSetting
	read := func() error {
		return r.db.Clauses(clause.Locking{Strength: "SHARE"}).Where("key = ?", key).Limit(1).Find(&value).Error
	}
	err := read()
	if err == nil && value.Key == "" && r.Dialect() == "postgres" {
		// An absent row cannot be locked. Materialize the defaults on first
		// use, leaving schema-only migration targets free of business rows.
		if err := r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(&model.SystemSetting{Key: key, ValueJSON: defaultJSON}).Error; err != nil {
			return nil, err
		}
		err = read()
	}
	return &value, err
}

func (r *Repository) RevokeUnverifiedSessions(roles []model.UserRole) error {
	users := r.db.Model(&model.User{}).Select("id").Where("role IN ?", roles)
	return r.db.Where("user_id IN (?) AND totp_verified_at IS NULL", users).Delete(&model.AuthSession{}).Error
}

func (r *Repository) UserTOTP(id string) (*model.UserTOTP, error) {
	var factor model.UserTOTP
	if err := r.db.Where("user_id = ?", id).Limit(1).Find(&factor).Error; err != nil {
		return nil, err
	}
	if factor.UserID == "" {
		return nil, nil
	}
	return &factor, nil
}

func (r *Repository) CreateTOTPChallenge(ticket *model.TOTPChallenge) error {
	if err := r.db.Where("expires_at <= ?", time.Now()).Delete(&model.TOTPChallenge{}).Error; err != nil {
		return err
	}
	return r.db.Create(ticket).Error
}

func (r *Repository) TOTPChallenge(hash string) (*model.TOTPChallenge, error) {
	var ticket model.TOTPChallenge
	err := r.db.Where("token_hash = ? AND expires_at > ?", hash, time.Now()).First(&ticket).Error
	return &ticket, err
}

func (r *Repository) DeleteTOTPChallenge(hash string) error {
	return r.db.Where("token_hash = ?", hash).Delete(&model.TOTPChallenge{}).Error
}

func (r *Repository) RevokeTOTPChallenges(userID string) error {
	return r.db.Where("user_id = ?", userID).Delete(&model.TOTPChallenge{}).Error
}

func (r *Repository) ReplaceUserTOTP(userID string, factor *model.UserTOTP) error {
	if err := r.RevokeTOTPChallenges(userID); err != nil {
		return err
	}
	if err := r.DeleteUserAuthSessions(userID); err != nil {
		return err
	}
	if factor == nil {
		return r.db.Where("user_id = ?", userID).Delete(&model.UserTOTP{}).Error
	}
	return r.db.Save(factor).Error
}
