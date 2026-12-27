package repository

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"yingce/backend/internal/bridge"
	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	mcpWorkWaiting  = []string{"pending", "awaiting_web"}
	mcpWorkActive   = []string{"pending", "awaiting_web", "executing", "submitted"}
	mcpWorkTerminal = []string{"completed", "failed", "rejected", "revoked", "expired"}
)

// Lock the active account first, in the same order as MCP admission. The
// account write also serializes SQLite, which does not support FOR UPDATE.
func (r *Repository) LockBridgeWorkDevice(userID, id string) (*model.BridgeDevice, error) {
	if strings.TrimSpace(id) == "" {
		return nil, gorm.ErrRecordNotFound
	}
	if err := r.lockMCPServerUser(userID); err != nil {
		return nil, err
	}
	var device model.BridgeDevice
	err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).
		Where("user_id = ? AND id = ? AND status = ? AND paused = ? AND revoked_at IS NULL", userID, id, bridge.DeviceStatusActive, false).
		First(&device).Error
	if err != nil {
		return nil, err
	}
	return &device, nil
}

func (r *Repository) RevokeMCPWork(userID, tokenID string) error {
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(tokenID) == "" {
		return gorm.ErrInvalidData
	}
	return r.db.Model(&model.MCPWorkAction{}).
		Where("user_id = ? AND source_type = ? AND source_id = ? AND status IN ?", userID, "mcp", tokenID, mcpWorkWaiting).
		Updates(map[string]any{"status": "revoked", "arguments_json": "", "updated_at": time.Now().UTC()}).Error
}

// Revoking one feature affects only proposals from this installation and
// revision. An empty tool set must not turn into a wildcard.
func (r *Repository) RevokeMCPFeatureWork(userID, tokenID, credentialID string, revision int64, tools []string, now time.Time) error {
	if userID == "" || tokenID == "" || credentialID == "" || revision < 1 || now.IsZero() {
		return gorm.ErrInvalidData
	}
	if len(tools) == 0 {
		return nil
	}
	return r.db.Model(&model.MCPWorkAction{}).
		Where("user_id = ? AND source_type = ? AND source_id = ? AND credential_id = ? AND source_revision = ?", userID, "mcp", tokenID, credentialID, revision).
		Where("tool_name IN ? AND status IN ?", tools, mcpWorkWaiting).
		Updates(map[string]any{"status": "revoked", "arguments_json": "", "updated_at": now.UTC()}).Error
}

func (r *Repository) ExpireMCPWork(userID string, now time.Time) error {
	if strings.TrimSpace(userID) == "" || now.IsZero() {
		return gorm.ErrInvalidData
	}
	return r.db.Model(&model.MCPWorkAction{}).
		Where("user_id = ? AND status IN ? AND expires_at <= ?", userID, mcpWorkWaiting, now.UTC()).
		Updates(map[string]any{"status": "expired", "arguments_json": "", "updated_at": now.UTC()}).Error
}

// SweepMCPWork releases abandoned proposals after a restart. A real paid
// submission atomically changes executing to submitted/completed. A stale
// claim is never sent again, even if the previous process lost its response.
func (r *Repository) SweepMCPWork(now time.Time) error {
	if now.IsZero() {
		return gorm.ErrInvalidData
	}
	if err := r.db.Model(&model.MCPWorkAction{}).Where("status IN ? AND expires_at <= ?", mcpWorkWaiting, now.UTC()).
		Updates(map[string]any{"status": "expired", "arguments_json": "", "updated_at": now.UTC()}).Error; err != nil {
		return err
	}
	return r.db.Model(&model.MCPWorkAction{}).
		Where("status = ? AND updated_at <= ? AND expires_at <= ?", "executing", now.UTC().Add(-5*time.Minute), now.UTC()).
		Updates(map[string]any{"status": "failed", "arguments_json": "", "error_message": "执行中断，请在网站核对原结果，系统不会重复派发", "updated_at": now.UTC()}).Error
}

func validateMCPWorkDocument(raw string, limit int) error {
	if len(raw) > limit {
		return gorm.ErrInvalidData
	}
	var value any
	if err := json.Unmarshal([]byte(raw), &value); err != nil {
		return gorm.ErrInvalidData
	}
	// Inspect decoded fields, so a normal billingMode value of "token" is valid.
	if mcpOperationContainsCredential(value) {
		return errors.New("MCP 工作单不能包含访问令牌")
	}
	return nil
}

func validateMCPWorkReceipt(row *model.MCPWorkAction) error {
	if len(row.TargetID) > 160 || len(row.ErrorMessage) > 4096 ||
		mcpOperationContainsCredential(row.TargetID) || mcpOperationContainsCredential(row.ErrorMessage) {
		return gorm.ErrInvalidData
	}
	if row.ResultJSON != "" {
		return validateMCPWorkDocument(row.ResultJSON, MCPOperationDocumentLimit)
	}
	return nil
}

func validateMCPWorkAction(row *model.MCPWorkAction) error {
	if row == nil || strings.TrimSpace(row.ID) == "" || len(row.ID) > 64 || strings.TrimSpace(row.UserID) == "" || len(row.UserID) > 36 ||
		strings.TrimSpace(row.SourceID) == "" || len(row.SourceID) > 160 || row.SourceRevision < 0 || len(row.SourceName) > 640 || len(row.CredentialID) > 36 ||
		strings.TrimSpace(row.ToolName) == "" || len(row.ToolName) > 100 || strings.TrimSpace(row.IdempotencyKey) == "" || len(row.IdempotencyKey) > 160 ||
		row.Fingerprint == "" || len(row.Fingerprint) > 128 || len(row.ArgumentsHash) != 64 ||
		row.AmountMicrocredits < 0 || row.AmountMicrocredits > maxPaymentCreditBalance || row.CapMicrocredits < 0 || row.CapMicrocredits > maxPaymentCreditBalance ||
		!slices.Contains(mcpWorkActive, row.Status) || row.ExpiresAt.IsZero() {
		return gorm.ErrInvalidData
	}
	for _, field := range []string{row.ID, row.UserID, row.SourceID, row.SourceName, row.CredentialID, row.ToolName, row.IdempotencyKey, row.Fingerprint} {
		if mcpOperationContainsCredential(field) {
			return gorm.ErrInvalidData
		}
	}
	limit := MCPOperationArgumentsLimit
	if row.SourceType == "bridge" {
		// A paired device may supply a complete drama manuscript.
		limit = 8 << 20
	} else if row.SourceType != "mcp" {
		return gorm.ErrInvalidData
	}
	if err := validateMCPWorkDocument(row.ArgumentsJSON, limit); err != nil {
		return err
	}
	digest := sha256.Sum256([]byte(row.ArgumentsJSON))
	if row.ArgumentsHash != hex.EncodeToString(digest[:]) {
		return ErrMCPOperationConflict
	}
	if err := validateMCPWorkDocument(row.SummaryJSON, MCPOperationDocumentLimit); err != nil {
		return err
	}
	if row.AmountMicrocredits > row.CapMicrocredits {
		// A full-production estimate may exceed this run's spending cap.
		var summary struct {
			Estimate bool `json:"estimate"`
		}
		if row.CapMicrocredits == 0 || json.Unmarshal([]byte(row.SummaryJSON), &summary) != nil || !summary.Estimate {
			return gorm.ErrInvalidData
		}
	}
	return validateMCPWorkReceipt(row)
}

func (r *Repository) CreateMCPWorkAction(row *model.MCPWorkAction) error {
	if err := validateMCPWorkAction(row); err != nil {
		return err
	}
	return r.Transaction(func(tx *Repository) error {
		if err := tx.lockMCPServerUser(row.UserID); err != nil {
			return err
		}
		now := time.Now().UTC()
		if !row.ExpiresAt.After(now) {
			return ErrMCPOperationConflict
		}
		if err := tx.ExpireMCPWork(row.UserID, now); err != nil {
			return err
		}
		// Check quotas after claiming the key so even a full account can replay
		// a competing request. Any quota failure rolls back the claim.
		result := tx.db.Clauses(clause.OnConflict{DoNothing: true}).Create(row)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrCreationConflict
		}
		return tx.checkMCPWorkLimits(row.UserID)
	})
}

func (r *Repository) checkMCPWorkLimits(userID string) error {
	var count int64
	if err := r.db.Model(&model.MCPWorkAction{}).Where("user_id = ? AND status IN ?", userID, mcpWorkActive).Count(&count).Error; err != nil {
		return err
	}
	if count > MCPOperationPendingLimit {
		return ErrMCPOperationPendingLimit
	}
	if err := r.db.Model(&model.MCPWorkAction{}).Where("user_id = ? AND arguments_json <> ''", userID).Count(&count).Error; err != nil {
		return err
	}
	if count <= MCPOperationRecordLimit {
		return nil
	}
	// Archive in batches. Keep source identity, digest, quote and task receipts
	// for replay and never discard arguments needed by a running operation.
	oldest := r.db.Model(&model.MCPWorkAction{}).Select("id").
		Where("user_id = ? AND status IN ? AND arguments_json <> ''", userID, mcpWorkTerminal).
		Order("updated_at ASC, id ASC").Limit(100)
	result := r.db.Model(&model.MCPWorkAction{}).
		Where("user_id = ? AND status IN ? AND id IN (?)", userID, mcpWorkTerminal, oldest).
		UpdateColumn("arguments_json", "")
	if result.Error != nil {
		return result.Error
	}
	if count-result.RowsAffected > MCPOperationRecordLimit {
		return ErrMCPOperationLimit
	}
	return nil
}

func (r *Repository) MCPWorkAction(userID, id string) (*model.MCPWorkAction, error) {
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(id) == "" {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.MCPWorkAction
	if err := r.db.First(&row, "user_id = ? AND id = ?", userID, id).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) MCPWorkByKey(userID, sourceType, sourceID, key string) (*model.MCPWorkAction, error) {
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(sourceType) == "" ||
		strings.TrimSpace(sourceID) == "" || strings.TrimSpace(key) == "" {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.MCPWorkAction
	if err := r.db.First(&row, "user_id = ? AND source_type = ? AND source_id = ? AND idempotency_key = ?", userID, sourceType, sourceID, key).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

// LockMCPWorkAction must run in the transaction that consumes the approval.
// A no-op write acquires a PostgreSQL row lock or a SQLite write lock.
func (r *Repository) LockMCPWorkAction(userID, id string) (*model.MCPWorkAction, error) {
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(id) == "" {
		return nil, gorm.ErrRecordNotFound
	}
	result := r.db.Model(&model.MCPWorkAction{}).Where("user_id = ? AND id = ?", userID, id).
		UpdateColumn("updated_at", gorm.Expr("updated_at"))
	if result.Error != nil {
		return nil, result.Error
	}
	if result.RowsAffected != 1 {
		return nil, gorm.ErrRecordNotFound
	}
	return r.MCPWorkAction(userID, id)
}

func (r *Repository) UpdateMCPWorkAction(row *model.MCPWorkAction, expectedStatus string) error {
	if row == nil || strings.TrimSpace(row.ID) == "" || strings.TrimSpace(row.UserID) == "" ||
		!slices.Contains(mcpWorkActive, expectedStatus) {
		return gorm.ErrInvalidData
	}
	terminal := slices.Contains(mcpWorkTerminal, row.Status)
	if !terminal && !slices.Contains(mcpWorkActive, row.Status) {
		return gorm.ErrInvalidData
	}
	if err := validateMCPWorkReceipt(row); err != nil {
		return err
	}
	now := time.Now().UTC()
	updates := map[string]any{
		"status": row.Status, "error_message": row.ErrorMessage, "result_json": row.ResultJSON,
		"target_id": row.TargetID, "updated_at": now,
	}
	if terminal {
		updates["arguments_json"] = ""
	}
	result := r.db.Model(&model.MCPWorkAction{}).
		Where("user_id = ? AND id = ? AND status = ?", row.UserID, row.ID, expectedStatus).
		Updates(updates)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrCreationConflict
	}
	if terminal {
		row.ArgumentsJSON = ""
	}
	row.UpdatedAt = now
	return nil
}

// MCPWorkReader is only supplied for a client request. The logged-in owner
// sees the history across all clients. Apply the restrictions before counting.
type MCPWorkReader struct {
	TokenID      string
	CredentialID string
	Revision     int64
	Tools        []string
}

func (r *Repository) ListMCPWorkActions(userID, status string, page int, reader *MCPWorkReader) ([]model.MCPWorkAction, int64, error) {
	if strings.TrimSpace(userID) == "" || page < 1 || page > 10000 {
		return nil, 0, gorm.ErrInvalidData
	}
	query := r.db.Model(&model.MCPWorkAction{}).Where("user_id = ?", userID)
	if reader != nil {
		if reader.TokenID == "" || reader.Revision < 1 {
			return nil, 0, gorm.ErrInvalidData
		}
		query = query.Where("source_type = ? AND source_id = ? AND source_revision = ? AND credential_id = ? AND tool_name IN ?", "mcp", reader.TokenID, reader.Revision, reader.CredentialID, reader.Tools)
	}
	if status != "" {
		query = query.Where("status = ?", status)
		if slices.Contains(mcpWorkWaiting, status) {
			query = query.Where("expires_at > ?", time.Now().UTC())
		}
	}
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	const size = 20
	var rows []model.MCPWorkAction
	if err := query.Omit("arguments_json").Order("created_at DESC, id DESC").Offset((page - 1) * size).Limit(size).Find(&rows).Error; err != nil {
		return nil, 0, err
	}
	return rows, total, nil
}
