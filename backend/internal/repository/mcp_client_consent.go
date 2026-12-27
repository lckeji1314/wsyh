package repository

import (
	"encoding/hex"
	"slices"
	"strings"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
)

var mcpCurrentConsentStates = []string{"pending", "once", "always", "rejected"}

// Each installation has its own consent history even when several clients share
// the same policy. Revoked clients and grants for old revisions cannot be reused.
func (r *Repository) mcpConsentClient(userID, tokenID, credentialID string, revision int64, now time.Time) *gorm.DB {
	parent := r.db.Model(&model.MCPAccessToken{}).Select("id").
		Where("user_id = ? AND id = ? AND revision = ? AND trust_mode = ? AND revoked_at IS NULL AND expires_at > ?", userID, tokenID, revision, true, now)
	return r.db.Model(&model.MCPClientCredential{}).Select("id").
		Where("user_id = ? AND id = ? AND token_id IN (?) AND revoked_at IS NULL", userID, credentialID, parent)
}

func (r *Repository) MCPClientConsents(userID, tokenID, credentialID string, revision int64, now time.Time) ([]model.MCPClientConsent, error) {
	if userID == "" || tokenID == "" || credentialID == "" || revision < 1 || now.IsZero() {
		return nil, gorm.ErrInvalidData
	}
	rows := []model.MCPClientConsent{}
	client := r.mcpConsentClient(userID, tokenID, credentialID, revision, now.UTC())
	err := r.db.Where("user_id = ? AND token_id = ? AND credential_id IN (?) AND token_revision = ?", userID, tokenID, client, revision).
		Where("status IN ? AND expires_at > ?", mcpCurrentConsentStates, now.UTC()).
		Order("created_at DESC, id DESC").Find(&rows).Error
	return rows, err
}

// The owner dashboard polls once for every installation. The service matches
// each row to the active client and parent revision before projecting it.
func (r *Repository) MCPUserClientConsents(userID string, now time.Time) ([]model.MCPClientConsent, error) {
	if userID == "" || now.IsZero() {
		return nil, gorm.ErrInvalidData
	}
	rows := []model.MCPClientConsent{}
	err := r.db.Where("user_id = ? AND status IN ? AND expires_at > ?", userID, []string{"pending", "once", "always"}, now.UTC()).
		Order("created_at ASC, id ASC").Find(&rows).Error
	return rows, err
}

func (r *Repository) MCPClientConsent(userID, id string) (*model.MCPClientConsent, error) {
	if userID == "" || id == "" {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.MCPClientConsent
	if err := r.db.First(&row, "user_id = ? AND id = ?", userID, id).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

func validMCPConsentIdentity(row *model.MCPClientConsent) bool {
	return row != nil && row.ID != "" && row.UserID != "" && row.TokenID != "" && row.CredentialID != "" &&
		row.TokenRevision > 0 && !row.ExpiresAt.IsZero()
}

// Callers hold LockMCPAccessToken while creating, deciding or consuming a request.
func (r *Repository) CreateMCPClientConsent(row *model.MCPClientConsent) error {
	if !validMCPConsentIdentity(row) || row.Status != "pending" || row.DecidedAt != nil ||
		strings.TrimSpace(row.Feature) == "" || len(row.Feature) > 64 || len(row.ToolName) > 100 {
		return gorm.ErrInvalidData
	}
	if row.ToolName != "" || row.RequestHash != "" {
		if strings.TrimSpace(row.ToolName) == "" || len(row.RequestHash) != 64 {
			return gorm.ErrInvalidData
		}
		if _, err := hex.DecodeString(row.RequestHash); err != nil {
			return gorm.ErrInvalidData
		}
	}
	now := time.Now().UTC()
	if !row.ExpiresAt.After(now) {
		return gorm.ErrInvalidData
	}
	var count int64
	if err := r.mcpConsentClient(row.UserID, row.TokenID, row.CredentialID, row.TokenRevision, now).Count(&count).Error; err != nil {
		return err
	}
	if count != 1 {
		return ErrProfileAuthorization
	}
	return r.db.Create(row).Error
}

func (r *Repository) UpdateMCPClientConsent(row *model.MCPClientConsent, expected string) error {
	if !validMCPConsentIdentity(row) || !slices.Contains(mcpCurrentConsentStates, expected) {
		return gorm.ErrInvalidData
	}
	switch row.Status {
	case "once", "always", "rejected", "consumed", "expired", "revoked":
	default:
		return gorm.ErrInvalidData
	}
	now := time.Now().UTC()
	query := r.db.Model(&model.MCPClientConsent{}).
		Where("id = ? AND user_id = ? AND token_id = ? AND credential_id = ? AND token_revision = ? AND status = ?",
			row.ID, row.UserID, row.TokenID, row.CredentialID, row.TokenRevision, expected)
	if row.Status != "expired" && row.Status != "revoked" {
		client := r.mcpConsentClient(row.UserID, row.TokenID, row.CredentialID, row.TokenRevision, now)
		query = query.Where("expires_at > ? AND credential_id IN (?)", now, client)
	}
	result := query.Updates(map[string]any{
		"status": row.Status, "expires_at": row.ExpiresAt, "decided_at": row.DecidedAt, "updated_at": now,
	})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrCreationConflict
	}
	row.UpdatedAt = now
	return nil
}

// Include existing installations of manually configured policies for individual
// revocation. No credential hash is needed for the management screen.
func (r *Repository) MCPTrustClients(userID string) ([]model.MCPClientCredential, error) {
	if userID == "" {
		return nil, gorm.ErrInvalidData
	}
	active := r.db.Model(&model.MCPAccessToken{}).Select("id").
		Where("user_id = ? AND revoked_at IS NULL AND expires_at > ?", userID, time.Now().UTC())
	clients := []model.MCPClientCredential{}
	err := r.db.Omit("token_hash").Where("user_id = ? AND token_id IN (?) AND revoked_at IS NULL", userID, active).
		Order("created_at DESC, id DESC").Find(&clients).Error
	return clients, err
}

func (r *Repository) RevokeMCPTrustClient(userID, tokenID, credentialID string, now time.Time) error {
	if userID == "" || tokenID == "" || credentialID == "" || now.IsZero() {
		return gorm.ErrInvalidData
	}
	now = now.UTC()
	return r.Transaction(func(repo *Repository) error {
		result := repo.db.Model(&model.MCPClientCredential{}).
			Where("id = ? AND user_id = ? AND token_id = ?", credentialID, userID, tokenID).
			UpdateColumn("revoked_at", gorm.Expr("COALESCE(revoked_at, ?)", now))
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return gorm.ErrRecordNotFound
		}
		if err := repo.db.Model(&model.MCPClientConsent{}).
			Where("user_id = ? AND token_id = ? AND credential_id = ? AND status IN ?", userID, tokenID, credentialID, mcpCurrentConsentStates).
			Updates(map[string]any{"status": "revoked", "updated_at": now}).Error; err != nil {
			return err
		}
		// Already admitted tasks keep settling against their original receipts.
		return repo.db.Model(&model.MCPWorkAction{}).
			Where("user_id = ? AND source_type = ? AND source_id = ? AND credential_id = ? AND status IN ?", userID, "mcp", tokenID, credentialID, mcpWorkWaiting).
			Updates(map[string]any{"status": "revoked", "arguments_json": "", "updated_at": now}).Error
	})
}

// Match the short retention of install handoffs. Recheck the deadline on each
// write so cleanup cannot expire a policy that was extended during the scan.
func (r *Repository) CleanupMCPClientConsents(now time.Time, limit int) error {
	if now.IsZero() {
		return gorm.ErrInvalidData
	}
	limit = min(max(limit, 1), 500)
	now = now.UTC()
	expired := r.db.Model(&model.MCPClientConsent{}).Select("id").
		Where("expires_at <= ? AND status IN ?", now, mcpCurrentConsentStates).Order("expires_at ASC,id ASC").Limit(limit)
	if err := r.db.Model(&model.MCPClientConsent{}).Where("id IN (?) AND expires_at <= ? AND status IN ?", expired, now, mcpCurrentConsentStates).
		Updates(map[string]any{"status": "expired", "updated_at": now}).Error; err != nil {
		return err
	}
	cutoff := now.Add(-7 * 24 * time.Hour)
	old := r.db.Model(&model.MCPClientConsent{}).Select("id").
		Where("expires_at <= ?", cutoff).Order("expires_at ASC,id ASC").Limit(limit)
	return r.db.Where("id IN (?) AND expires_at <= ?", old, cutoff).Delete(&model.MCPClientConsent{}).Error
}
