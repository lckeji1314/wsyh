package repository

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	MCPAccessTokenLimit        = 20
	MCPOperationRecordLimit    = 10000
	MCPOperationPendingLimit   = 100
	MCPOperationArgumentsLimit = 128 << 10
	MCPOperationDocumentLimit  = 256 << 10
)

var (
	ErrMCPAccessTokenLimit      = errors.New("MCP 有效访问令牌已达到上限，请先撤销不再使用的令牌")
	ErrMCPAccessTokenRevision   = errors.New("MCP 授权已被更新，请刷新后重试")
	ErrMCPOperationLimit        = errors.New("MCP 操作记录已达到账号容量上限，请联系管理员处理")
	ErrMCPOperationPendingLimit = errors.New("MCP 待审批及进行中操作已达到上限，请先处理已有操作")
	ErrMCPOperationConflict     = errors.New("MCP 操作身份、参数或状态已变化")
)

// Lock the account before reading quota counts. The same no-op write takes a
// PostgreSQL row lock and a SQLite write lock before any snapshot is read.
func (r *Repository) lockMCPServerUser(userID string) error {
	if strings.TrimSpace(userID) == "" {
		return gorm.ErrInvalidData
	}
	result := r.db.Model(&model.User{}).Where("id = ? AND status = ?", userID, model.UserStatusActive).
		UpdateColumn("updated_at", gorm.Expr("updated_at"))
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrProfileAuthorization
	}
	return nil
}

func (r *Repository) CreateMCPAccessToken(row *model.MCPAccessToken, maxActive int, now time.Time) error {
	if row == nil || row.ID == "" || row.UserID == "" || row.Name == "" || len(row.TokenHash) != 64 || row.TokenPrefix == "" || !row.ExpiresAt.After(now) || row.RevokedAt != nil {
		return gorm.ErrInvalidData
	}
	if maxActive <= 0 || maxActive > MCPAccessTokenLimit {
		maxActive = MCPAccessTokenLimit
	}
	return r.Transaction(func(repo *Repository) error {
		if err := repo.lockMCPServerUser(row.UserID); err != nil {
			return err
		}
		// Admission may have waited behind another account mutation.
		now = time.Now().UTC()
		if !row.ExpiresAt.After(now) {
			return ErrProfileAuthorization
		}
		var count int64
		if err := repo.db.Model(&model.MCPAccessToken{}).Where("user_id = ? AND revoked_at IS NULL AND expires_at > ?", row.UserID, now).Count(&count).Error; err != nil {
			return err
		}
		if count >= int64(maxActive) {
			return ErrMCPAccessTokenLimit
		}
		return repo.db.Create(row).Error
	})
}

func (r *Repository) MCPAccessTokens(userID string) ([]model.MCPAccessToken, error) {
	if strings.TrimSpace(userID) == "" {
		return nil, gorm.ErrInvalidData
	}
	rows := []model.MCPAccessToken{}
	err := r.db.Where("user_id = ?", userID).
		Order("CASE WHEN revoked_at IS NULL AND expires_at > CURRENT_TIMESTAMP THEN 0 ELSE 1 END, created_at DESC, id DESC").
		Limit(100).Find(&rows).Error
	return rows, err
}

func (r *Repository) UpdateMCPAccessToken(row *model.MCPAccessToken, expectedRevision int64) error {
	if row == nil || row.ID == "" || row.UserID == "" || expectedRevision < 1 || row.Revision != expectedRevision+1 || row.RevokedAt != nil {
		return gorm.ErrInvalidData
	}
	return r.Transaction(func(repo *Repository) error {
		if err := repo.lockMCPServerUser(row.UserID); err != nil {
			return err
		}
		current, err := repo.MCPAccessTokenForUser(row.UserID, row.ID)
		if err != nil {
			return err
		}
		if current.RevokedAt != nil || current.Revision != expectedRevision {
			return ErrMCPAccessTokenRevision
		}
		now := time.Now().UTC()
		if !row.ExpiresAt.After(now) || row.ExpiresAt.After(now.Add(365*24*time.Hour)) {
			return gorm.ErrInvalidData
		}
		if !current.ExpiresAt.After(now) {
			var count int64
			if err := repo.db.Model(&model.MCPAccessToken{}).Where("user_id = ? AND revoked_at IS NULL AND expires_at > ?", row.UserID, now).Count(&count).Error; err != nil {
				return err
			}
			if count >= MCPAccessTokenLimit {
				return ErrMCPAccessTokenLimit
			}
			parents := repo.db.Model(&model.MCPAccessToken{}).Select("id").Where("user_id = ? AND revoked_at IS NULL AND (expires_at > ? OR id = ?)", row.UserID, now, row.ID)
			if err := repo.db.Model(&model.MCPClientCredential{}).Where("user_id = ? AND revoked_at IS NULL AND token_id IN (?)", row.UserID, parents).Count(&count).Error; err != nil {
				return err
			}
			if count > MCPClientCredentialLimit {
				return ErrMCPClientCredentialLimit
			}
		}
		result := repo.db.Model(&model.MCPAccessToken{}).Where("id = ? AND user_id = ? AND revision = ? AND revoked_at IS NULL", row.ID, row.UserID, expectedRevision).Updates(map[string]any{
			"name": row.Name, "scopes_json": row.ScopesJSON, "canvas_ids_json": row.CanvasIDsJSON, "allowed_ips_json": row.AllowedIPsJSON, "expires_at": row.ExpiresAt, "revision": row.Revision,
		})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrMCPAccessTokenRevision
		}
		return nil
	})
}

func (r *Repository) MCPAccessTokenByHash(hash string) (*model.MCPAccessToken, error) {
	if len(hash) != 64 {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.MCPAccessToken
	if err := r.db.First(&row, "token_hash = ?", hash).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) MCPAccessTokenForUser(userID, id string) (*model.MCPAccessToken, error) {
	if userID == "" || id == "" {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.MCPAccessToken
	if err := r.db.First(&row, "id = ? AND user_id = ?", id, userID).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

// Call inside the effect transaction before operation and canvas locks.
// Revocation takes the same account lock, so whichever transaction commits
// first defines whether this operation was admitted before revocation.
func (r *Repository) LockMCPAccessToken(userID, id string, now time.Time) (*model.MCPAccessToken, error) {
	if err := r.lockMCPServerUser(userID); err != nil {
		return nil, err
	}
	now = time.Now().UTC()
	if err := r.TouchMCPAccessToken(userID, id, now); err != nil {
		return nil, err
	}
	return r.MCPAccessTokenForUser(userID, id)
}

func (r *Repository) RevokeMCPAccessToken(userID, id string, now time.Time) error {
	if userID == "" || id == "" {
		return gorm.ErrInvalidData
	}
	return r.Transaction(func(repo *Repository) error {
		if err := repo.lockMCPServerUser(userID); err != nil {
			return err
		}
		var row model.MCPAccessToken
		if err := repo.db.First(&row, "id = ? AND user_id = ?", id, userID).Error; err != nil {
			return err
		}
		if row.RevokedAt != nil {
			return nil
		}
		return repo.db.Model(&model.MCPAccessToken{}).Where("id = ? AND user_id = ? AND revoked_at IS NULL", id, userID).
			UpdateColumn("revoked_at", now).Error
	})
}

// Authentication is rechecked in the update so revocation cannot be lost
// between the hash lookup and recording the accepted request.
func (r *Repository) TouchMCPAccessToken(userID, id string, now time.Time) error {
	if userID == "" || id == "" {
		return gorm.ErrInvalidData
	}
	activeUser := r.db.Model(&model.User{}).Select("id").Where("id = ? AND status = ?", userID, model.UserStatusActive)
	query := r.db.Model(&model.MCPAccessToken{}).
		Where("id = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > ? AND user_id IN (?)", id, userID, now, activeUser)
	result := query.Session(&gorm.Session{}).Where("last_used_at IS NULL OR last_used_at <= ?", now.Add(-5*time.Minute)).
		UpdateColumn("last_used_at", now)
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

func validMCPOperationStatus(status string) bool {
	switch status {
	case model.MCPOperationPendingApproval, model.MCPOperationApproved, model.MCPOperationSubmitted,
		model.MCPOperationCompleted, model.MCPOperationFailed, model.MCPOperationRejected:
		return true
	default:
		return false
	}
}

func validateMCPOperationDocuments(row *model.MCPOperation) error {
	if row == nil || row.ID == "" || len(row.ID) > 36 || row.UserID == "" || row.TokenID == "" || row.ToolName == "" || len(row.ToolName) > 100 || len(row.CanvasID) > 80 || row.IdempotencyKey == "" || len(row.IdempotencyKey) > 160 || len(row.ArgumentsHash) != 64 || !validMCPOperationStatus(row.Status) {
		return gorm.ErrInvalidData
	}
	for _, doc := range []struct {
		value string
		limit int
	}{{row.ArgumentsJSON, MCPOperationArgumentsLimit}, {row.ResultJSON, MCPOperationDocumentLimit}, {row.PreparedJSON, MCPOperationDocumentLimit}, {row.TaskIDsJSON, 32 << 10}} {
		if len(doc.value) > doc.limit {
			return gorm.ErrInvalidData
		}
		if doc.value == "" {
			continue
		}
		var value any
		if json.Unmarshal([]byte(doc.value), &value) != nil {
			return gorm.ErrInvalidData
		}
		if mcpOperationContainsCredential(value) {
			return errors.New("MCP 操作记录不能包含访问令牌")
		}
	}
	return nil
}

func mcpOperationContainsCredential(value any) bool {
	switch typed := value.(type) {
	case map[string]any:
		for key, child := range typed {
			name := strings.ToLower(strings.NewReplacer("_", "", "-", "").Replace(key))
			switch name {
			case "token", "accesstoken", "refreshtoken", "apikey", "secretkey", "authorization", "cookie", "setcookie", "xapikey", "xgoogapikey", "runninghubwalletapikey", "runninghubuploadapikey":
				if child != nil && child != "" {
					return true
				}
			}
			if mcpOperationContainsCredential(child) {
				return true
			}
		}
	case []any:
		for _, child := range typed {
			if mcpOperationContainsCredential(child) {
				return true
			}
		}
	case string:
		return strings.Contains(typed, "wsyh_mcp_") || strings.Contains(typed, "wsyh_setup_") || strings.Contains(typed, "yc_mcp_")
	}
	return false
}

func mcpOperationMatches(existing, requested *model.MCPOperation) bool {
	return existing.UserID == requested.UserID && existing.TokenID == requested.TokenID &&
		existing.CanvasID == requested.CanvasID && existing.ToolName == requested.ToolName &&
		existing.IdempotencyKey == requested.IdempotencyKey && existing.ArgumentsHash == requested.ArgumentsHash
}

// The caller may use this inside its business transaction: both the operation
// identity and the effect then commit together. Existing identities and result
// bodies are retained; reaching the account limit rejects new operations.
func (r *Repository) CreateMCPOperation(row *model.MCPOperation, maxRecords int) (bool, *model.MCPOperation, error) {
	if err := validateMCPOperationDocuments(row); err != nil {
		return false, nil, err
	}
	if row.ArgumentsJSON == "" {
		return false, nil, gorm.ErrInvalidData
	}
	digest := sha256.Sum256([]byte(row.ArgumentsJSON))
	if row.ArgumentsHash != hex.EncodeToString(digest[:]) {
		return false, nil, ErrMCPOperationConflict
	}
	if maxRecords <= 0 || maxRecords > MCPOperationRecordLimit {
		maxRecords = MCPOperationRecordLimit
	}
	created := false
	var result *model.MCPOperation
	err := r.Transaction(func(repo *Repository) error {
		if err := repo.lockMCPServerUser(row.UserID); err != nil {
			return err
		}
		existing, err := repo.MCPOperationByKey(row.UserID, row.IdempotencyKey)
		if err == nil {
			if !mcpOperationMatches(existing, row) {
				return ErrMCPOperationConflict
			}
			result = existing
			return nil
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		now := time.Now().UTC()
		var count int64
		if err := repo.db.Model(&model.MCPOperation{}).Where("user_id = ?", row.UserID).Count(&count).Error; err != nil {
			return err
		}
		if count >= int64(maxRecords) {
			return ErrMCPOperationLimit
		}
		active := []string{model.MCPOperationPendingApproval, model.MCPOperationApproved, model.MCPOperationSubmitted}
		if row.Status == model.MCPOperationPendingApproval || row.Status == model.MCPOperationApproved || row.Status == model.MCPOperationSubmitted {
			if err := repo.db.Model(&model.MCPOperation{}).Where("user_id = ? AND status IN ?", row.UserID, active).Count(&count).Error; err != nil {
				return err
			}
			if count >= MCPOperationPendingLimit {
				return ErrMCPOperationPendingLimit
			}
		}
		var token model.MCPAccessToken
		if err := repo.db.First(&token, "id = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > ?", row.TokenID, row.UserID, now).Error; err != nil {
			return err
		}
		if row.CreatedAt.IsZero() {
			row.CreatedAt = now
		}
		row.UpdatedAt = now
		write := repo.db.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "user_id"}, {Name: "idempotency_key"}}, DoNothing: true}).Create(row)
		if write.Error != nil {
			return write.Error
		}
		if write.RowsAffected != 1 {
			existing, err := repo.MCPOperationByKey(row.UserID, row.IdempotencyKey)
			if err != nil {
				return err
			}
			if !mcpOperationMatches(existing, row) {
				return ErrMCPOperationConflict
			}
			result = existing
			return nil
		}
		created, result = true, row
		return nil
	})
	if err != nil {
		return false, nil, err
	}
	return created, result, nil
}

func (r *Repository) MCPOperationForUser(userID, id string) (*model.MCPOperation, error) {
	if userID == "" || id == "" {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.MCPOperation
	if err := r.db.First(&row, "id = ? AND user_id = ?", id, userID).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) MCPOperationByKey(userID, key string) (*model.MCPOperation, error) {
	if userID == "" || key == "" {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.MCPOperation
	if err := r.db.First(&row, "user_id = ? AND idempotency_key = ?", userID, key).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

// Call within the transaction that approves/submits/finishes the operation.
func (r *Repository) LockMCPOperation(userID, id string) (*model.MCPOperation, error) {
	if userID == "" || id == "" {
		return nil, gorm.ErrRecordNotFound
	}
	result := r.db.Model(&model.MCPOperation{}).Where("id = ? AND user_id = ?", id, userID).
		UpdateColumn("updated_at", gorm.Expr("updated_at"))
	if result.Error != nil {
		return nil, result.Error
	}
	if result.RowsAffected != 1 {
		return nil, gorm.ErrRecordNotFound
	}
	return r.MCPOperationForUser(userID, id)
}

func (r *Repository) UpdateMCPOperation(row *model.MCPOperation, expectedStatus string) error {
	if err := validateMCPOperationDocuments(row); err != nil {
		return err
	}
	if !validMCPOperationStatus(expectedStatus) {
		return gorm.ErrInvalidData
	}
	if row.Status != expectedStatus {
		allowed := false
		switch expectedStatus {
		case model.MCPOperationPendingApproval:
			allowed = row.Status == model.MCPOperationApproved || row.Status == model.MCPOperationRejected || row.Status == model.MCPOperationFailed
		case model.MCPOperationApproved:
			allowed = row.Status == model.MCPOperationSubmitted || row.Status == model.MCPOperationCompleted || row.Status == model.MCPOperationFailed
		case model.MCPOperationSubmitted:
			allowed = row.Status == model.MCPOperationCompleted || row.Status == model.MCPOperationFailed
		}
		if !allowed {
			return ErrMCPOperationConflict
		}
	}
	now := time.Now().UTC()
	result := r.db.Model(&model.MCPOperation{}).
		Where("id = ? AND user_id = ? AND token_id = ? AND tool_name = ? AND canvas_id = ? AND idempotency_key = ? AND arguments_hash = ? AND status = ?", row.ID, row.UserID, row.TokenID, row.ToolName, row.CanvasID, row.IdempotencyKey, row.ArgumentsHash, expectedStatus).
		Updates(map[string]any{"status": row.Status, "result_json": row.ResultJSON, "prepared_json": row.PreparedJSON, "task_ids_json": row.TaskIDsJSON, "expires_at": row.ExpiresAt, "updated_at": now})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrMCPOperationConflict
	}
	row.UpdatedAt = now
	return nil
}

func (r *Repository) ListMCPOperations(userID, status string, limit int) ([]model.MCPOperation, error) {
	if userID == "" || status != "" && !validMCPOperationStatus(status) {
		return nil, gorm.ErrInvalidData
	}
	rows := []model.MCPOperation{}
	query := r.db.Where("user_id = ?", userID)
	if status != "" {
		query = query.Where("status = ?", status)
	}
	err := query.Order("updated_at DESC, id DESC").Limit(min(max(limit, 1), 100)).Find(&rows).Error
	return rows, err
}

// Worker-only inventory. All business reads and writes still use user-scoped
// lookup/locking after selecting these bounded recovery candidates.
func (r *Repository) ListSubmittedMCPOperations(limit int) ([]model.MCPOperation, error) {
	rows := []model.MCPOperation{}
	err := r.db.Where("status = ? AND task_ids_json <> '' AND task_ids_json <> ?", model.MCPOperationSubmitted, "[]").
		Order("updated_at ASC, id ASC").Limit(min(max(limit, 1), 100)).Find(&rows).Error
	return rows, err
}

func (r *Repository) ListExpiredMCPOperations(now time.Time, limit int) ([]model.MCPOperation, error) {
	rows := []model.MCPOperation{}
	err := r.db.Where("status IN ? AND expires_at <= ?", []string{model.MCPOperationPendingApproval, model.MCPOperationApproved}, now).
		Order("expires_at ASC, id ASC").Limit(min(max(limit, 1), 100)).Find(&rows).Error
	return rows, err
}
