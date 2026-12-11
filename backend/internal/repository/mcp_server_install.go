package repository

import (
	"errors"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

const (
	MCPInstallGrantLimit     = 20
	MCPClientCredentialLimit = 100
)

var (
	ErrMCPInstallGrantLimit     = errors.New("MCP 有效安装票据已达到上限，请等待已有票据失效")
	ErrMCPInstallGrantConflict  = errors.New("MCP 安装票据已兑换、已失效或授权已变化")
	ErrMCPClientCredentialLimit = errors.New("MCP 有效客户端凭据已达到上限")
)

func (r *Repository) CreateMCPInstallGrant(row *model.MCPInstallGrant) error {
	if row == nil || row.ID == "" || row.UserID == "" || row.TokenID == "" || row.TokenRevision < 1 || len(row.TicketHash) != 64 || len(row.GuideSHA256) != 64 || row.Endpoint == "" || len(row.Endpoint) > 2000 || row.ConsumedAt != nil || row.CredentialID != "" || row.ClaimHash != "" || row.CredentialCiphertext != "" {
		return gorm.ErrInvalidData
	}
	return r.Transaction(func(repo *Repository) error {
		token, err := repo.LockMCPAccessToken(row.UserID, row.TokenID, time.Now().UTC())
		if err != nil {
			return err
		}
		now := time.Now().UTC()
		if !row.ExpiresAt.After(now) || row.ExpiresAt.After(token.ExpiresAt) || token.Revision != row.TokenRevision {
			return ErrMCPInstallGrantConflict
		}
		if err := repo.db.Model(&model.MCPInstallGrant{}).Where("user_id = ? AND expires_at <= ? AND credential_ciphertext <> ''", row.UserID, now).UpdateColumn("credential_ciphertext", "").Error; err != nil {
			return err
		}
		var count int64
		if err := repo.db.Model(&model.MCPInstallGrant{}).Where("user_id = ? AND expires_at > ?", row.UserID, now).Count(&count).Error; err != nil {
			return err
		}
		if count >= MCPInstallGrantLimit {
			return ErrMCPInstallGrantLimit
		}
		if row.CreatedAt.IsZero() {
			row.CreatedAt = now
		}
		return repo.db.Create(row).Error
	})
}

func (r *Repository) MCPInstallGrantForUser(userID, id string) (*model.MCPInstallGrant, error) {
	if userID == "" || id == "" {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.MCPInstallGrant
	if err := r.db.First(&row, "id = ? AND user_id = ?", id, userID).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) MCPInstallGrantByHash(hash string) (*model.MCPInstallGrant, error) {
	if len(hash) != 64 {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.MCPInstallGrant
	if err := r.db.First(&row, "ticket_hash = ?", hash).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

// The caller holds the account/token lock before locking the ticket.
func (r *Repository) LockMCPInstallGrant(userID, id string) (*model.MCPInstallGrant, error) {
	if userID == "" || id == "" {
		return nil, gorm.ErrRecordNotFound
	}
	result := r.db.Model(&model.MCPInstallGrant{}).Where("id = ? AND user_id = ?", id, userID).UpdateColumn("created_at", gorm.Expr("created_at"))
	if result.Error != nil {
		return nil, result.Error
	}
	if result.RowsAffected != 1 {
		return nil, gorm.ErrRecordNotFound
	}
	return r.MCPInstallGrantForUser(userID, id)
}

// Consume and credential creation must commit in the same business transaction.
func (r *Repository) ConsumeMCPInstallGrant(row *model.MCPInstallGrant) error {
	if row == nil || row.ID == "" || row.UserID == "" || row.TokenID == "" || row.TokenRevision < 1 || row.ConsumedAt == nil || row.CredentialID == "" || len(row.ClaimHash) != 64 || row.CredentialCiphertext == "" {
		return gorm.ErrInvalidData
	}
	credential, err := r.MCPClientCredentialForUser(row.UserID, row.CredentialID)
	if err != nil {
		return err
	}
	if credential.TokenID != row.TokenID || credential.RevokedAt != nil {
		return ErrMCPInstallGrantConflict
	}
	result := r.db.Model(&model.MCPInstallGrant{}).Where("id = ? AND user_id = ? AND token_id = ? AND token_revision = ? AND ticket_hash = ? AND consumed_at IS NULL AND expires_at > ?", row.ID, row.UserID, row.TokenID, row.TokenRevision, row.TicketHash, time.Now().UTC()).Updates(map[string]any{
		"consumed_at": row.ConsumedAt, "credential_id": row.CredentialID, "claim_hash": row.ClaimHash, "credential_ciphertext": row.CredentialCiphertext,
	})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrMCPInstallGrantConflict
	}
	return nil
}

func (r *Repository) CreateMCPClientCredential(row *model.MCPClientCredential) error {
	if row == nil || row.ID == "" || row.UserID == "" || row.TokenID == "" || row.Name == "" || len(row.TokenHash) != 64 || row.TokenPrefix == "" || row.RevokedAt != nil {
		return gorm.ErrInvalidData
	}
	return r.Transaction(func(repo *Repository) error {
		if _, err := repo.LockMCPAccessToken(row.UserID, row.TokenID, time.Now().UTC()); err != nil {
			return err
		}
		now := time.Now().UTC()
		parents := repo.db.Model(&model.MCPAccessToken{}).Select("id").Where("user_id = ? AND revoked_at IS NULL AND expires_at > ?", row.UserID, now)
		var count int64
		if err := repo.db.Model(&model.MCPClientCredential{}).Where("user_id = ? AND revoked_at IS NULL AND token_id IN (?)", row.UserID, parents).Count(&count).Error; err != nil {
			return err
		}
		if count >= MCPClientCredentialLimit {
			return ErrMCPClientCredentialLimit
		}
		if row.CreatedAt.IsZero() {
			row.CreatedAt = now
		}
		return repo.db.Create(row).Error
	})
}

func (r *Repository) MCPClientCredentialForUser(userID, id string) (*model.MCPClientCredential, error) {
	if userID == "" || id == "" {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.MCPClientCredential
	if err := r.db.First(&row, "id = ? AND user_id = ?", id, userID).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) MCPClientCredentialByHash(hash string) (*model.MCPClientCredential, error) {
	if len(hash) != 64 {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.MCPClientCredential
	if err := r.db.First(&row, "token_hash = ?", hash).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) TouchMCPClientCredential(userID, tokenID, id string, now time.Time) error {
	if userID == "" || tokenID == "" || id == "" {
		return gorm.ErrInvalidData
	}
	query := r.db.Model(&model.MCPClientCredential{}).Where("id = ? AND user_id = ? AND token_id = ? AND revoked_at IS NULL", id, userID, tokenID)
	result := query.Session(&gorm.Session{}).Where("last_used_at IS NULL OR last_used_at <= ?", now.Add(-5*time.Minute)).UpdateColumn("last_used_at", now)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		var count int64
		if err := query.Count(&count).Error; err != nil {
			return err
		}
		if count != 1 {
			return ErrProfileAuthorization
		}
	}
	return nil
}

// Record connection only after a real MCP tool call succeeds. Authentication
// alone does not show that the client finished configuring its MCP transport.
func (r *Repository) MarkMCPClientConnected(userID, tokenID, id string, now time.Time) error {
	if userID == "" || tokenID == "" || id == "" {
		return gorm.ErrInvalidData
	}
	return r.Transaction(func(repo *Repository) error {
		if _, err := repo.LockMCPAccessToken(userID, tokenID, now); err != nil {
			return err
		}
		query := repo.db.Model(&model.MCPClientCredential{}).Where("id = ? AND user_id = ? AND token_id = ? AND revoked_at IS NULL", id, userID, tokenID)
		result := query.Session(&gorm.Session{}).Where("connected_at IS NULL").UpdateColumn("connected_at", now)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			var count int64
			if err := query.Count(&count).Error; err != nil {
				return err
			}
			if count != 1 {
				return ErrProfileAuthorization
			}
		}
		return nil
	})
}

// Cleanup removes only expired delivery material and old ticket receipts.
// Installed client credentials survive ticket expiry and receipt retention.
func (r *Repository) CleanupMCPInstallGrants(now time.Time, limit int) error {
	limit = min(max(limit, 1), 500)
	ids := []string{}
	if err := r.db.Model(&model.MCPInstallGrant{}).Where("expires_at <= ? AND credential_ciphertext <> ''", now).Order("expires_at ASC, id ASC").Limit(limit).Pluck("id", &ids).Error; err != nil {
		return err
	}
	if len(ids) > 0 {
		if err := r.db.Model(&model.MCPInstallGrant{}).Where("id IN ? AND expires_at <= ?", ids, now).UpdateColumn("credential_ciphertext", "").Error; err != nil {
			return err
		}
	}
	ids = []string{}
	retainedAfter := now.Add(-7 * 24 * time.Hour)
	if err := r.db.Model(&model.MCPInstallGrant{}).Where("expires_at <= ?", retainedAfter).Order("expires_at ASC, id ASC").Limit(limit).Pluck("id", &ids).Error; err != nil {
		return err
	}
	if len(ids) == 0 {
		return nil
	}
	return r.db.Where("id IN ? AND expires_at <= ?", ids, retainedAfter).Delete(&model.MCPInstallGrant{}).Error
}
