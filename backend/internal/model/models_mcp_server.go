package model

import "time"

// MCPAccessToken authorizes an external client; only its hash is persisted.
type MCPAccessToken struct {
	ID             string     `json:"id" gorm:"primaryKey;size:36"`
	UserID         string     `json:"-" gorm:"size:36;not null;index:idx_mcp_access_token_owner_created,priority:1"`
	Name           string     `json:"name" gorm:"size:100;not null"`
	TokenHash      string     `json:"-" gorm:"size:64;not null;uniqueIndex"`
	TokenPrefix    string     `json:"tokenPrefix" gorm:"size:20;not null"`
	TrustMode      bool       `json:"trustMode" gorm:"not null;default:false"`
	ScopesJSON     string     `json:"-" gorm:"type:text;not null"`
	CanvasIDsJSON  string     `json:"-" gorm:"type:text;not null;default:'[]'"`
	AllowedIPsJSON string     `json:"-" gorm:"type:text;not null;default:'[]'"`
	Revision       int64      `json:"revision" gorm:"not null;default:1"`
	ExpiresAt      time.Time  `json:"expiresAt" gorm:"not null;index"`
	RevokedAt      *time.Time `json:"revokedAt,omitempty"`
	CreatedAt      time.Time  `json:"createdAt" gorm:"not null;index:idx_mcp_access_token_owner_created,priority:2"`
	LastUsedAt     *time.Time `json:"lastUsedAt,omitempty"`
}

// MCPClientCredential belongs to one authorization and never stores its secret.
type MCPClientCredential struct {
	ID          string     `json:"id" gorm:"primaryKey;size:36"`
	TokenID     string     `json:"tokenId" gorm:"size:36;not null;index"`
	UserID      string     `json:"-" gorm:"size:36;not null;index"`
	Name        string     `json:"name" gorm:"size:100;not null"`
	TokenHash   string     `json:"-" gorm:"size:64;not null;uniqueIndex"`
	TokenPrefix string     `json:"tokenPrefix" gorm:"size:20;not null"`
	CreatedAt   time.Time  `json:"createdAt" gorm:"not null"`
	LastUsedAt  *time.Time `json:"lastUsedAt,omitempty"`
	ConnectedAt *time.Time `json:"connectedAt,omitempty"`
	RevokedAt   *time.Time `json:"revokedAt,omitempty"`
}

// MCPClientConsent binds a website decision to one installation and policy
// revision. RequestHash identifies a single call without storing its arguments.
type MCPClientConsent struct {
	ID            string     `json:"id" gorm:"primaryKey;size:36"`
	UserID        string     `json:"-" gorm:"size:36;not null;index:idx_mcp_consent_client,priority:1;index:idx_mcp_consent_user_open,priority:1"`
	TokenID       string     `json:"tokenId" gorm:"size:36;not null;index:idx_mcp_consent_client,priority:2"`
	CredentialID  string     `json:"credentialId" gorm:"size:36;not null;index:idx_mcp_consent_client,priority:3"`
	TokenRevision int64      `json:"tokenRevision" gorm:"not null;index:idx_mcp_consent_client,priority:4"`
	Feature       string     `json:"feature" gorm:"size:64;not null;index:idx_mcp_consent_client,priority:6"`
	ToolName      string     `json:"toolName" gorm:"size:100;not null"`
	RequestHash   string     `json:"-" gorm:"size:64;not null"`
	Status        string     `json:"status" gorm:"size:24;not null;index:idx_mcp_consent_client,priority:5;index:idx_mcp_consent_user_open,priority:2"`
	ExpiresAt     time.Time  `json:"expiresAt" gorm:"not null;index:idx_mcp_consent_expiry;index:idx_mcp_consent_user_open,priority:3"`
	DecidedAt     *time.Time `json:"decidedAt,omitempty"`
	CreatedAt     time.Time  `json:"createdAt" gorm:"not null"`
	UpdatedAt     time.Time  `json:"updatedAt" gorm:"not null"`
}

// An install ticket is stored only as a hash. Its short-lived encrypted replay
// response is cleared on expiry without removing the installed credential.
type MCPInstallGrant struct {
	ID                   string     `json:"id" gorm:"primaryKey;size:36"`
	UserID               string     `json:"-" gorm:"size:36;not null;index"`
	TokenID              string     `json:"tokenId" gorm:"size:36;not null;index"`
	TokenRevision        int64      `json:"tokenRevision" gorm:"not null"`
	TicketHash           string     `json:"-" gorm:"size:64;not null;uniqueIndex"`
	GuideSHA256          string     `json:"-" gorm:"size:64;not null"`
	Endpoint             string     `json:"-" gorm:"size:2000;not null"`
	ExpiresAt            time.Time  `json:"expiresAt" gorm:"not null;index"`
	CreatedAt            time.Time  `json:"createdAt" gorm:"not null"`
	ConsumedAt           *time.Time `json:"consumedAt,omitempty"`
	CredentialID         string     `json:"-" gorm:"size:36"`
	ClaimHash            string     `json:"-" gorm:"size:64"`
	CredentialCiphertext string     `json:"-" gorm:"type:text"`
}

const (
	MCPOperationPendingApproval = "pending_approval"
	MCPOperationApproved        = "approved"
	MCPOperationSubmitted       = "submitted"
	MCPOperationCompleted       = "completed"
	MCPOperationFailed          = "failed"
	MCPOperationRejected        = "rejected"
)

// MCPOperation keeps the business idempotency key independently of an MCP
// request or transport session. Receipts are retained to prevent replay.
type MCPOperation struct {
	SourceName     string    `json:"-" gorm:"size:160"`
	ID             string    `json:"id" gorm:"primaryKey;size:36"`
	UserID         string    `json:"-" gorm:"size:36;not null;uniqueIndex:idx_mcp_operation_owner_key,priority:1;index:idx_mcp_operation_owner_updated,priority:1"`
	TokenID        string    `json:"tokenId" gorm:"size:36;not null;index"`
	CredentialID   string    `json:"-" gorm:"size:36;not null;default:'';index"`
	CanvasID       string    `json:"canvasId,omitempty" gorm:"size:80;index"`
	ToolName       string    `json:"toolName" gorm:"size:100;not null"`
	IdempotencyKey string    `json:"idempotencyKey" gorm:"size:160;not null;uniqueIndex:idx_mcp_operation_owner_key,priority:2"`
	ArgumentsJSON  string    `json:"-" gorm:"type:text;not null"`
	ArgumentsHash  string    `json:"-" gorm:"size:64;not null"`
	Status         string    `json:"status" gorm:"size:24;not null;index"`
	ResultJSON     string    `json:"-" gorm:"type:text;not null;default:'{}'"`
	PreparedJSON   string    `json:"-" gorm:"type:text;not null;default:'{}'"`
	TaskIDsJSON    string    `json:"-" gorm:"type:text;not null;default:'[]'"`
	ExpiresAt      time.Time `json:"expiresAt" gorm:"not null;index"`
	CreatedAt      time.Time `json:"createdAt" gorm:"not null"`
	UpdatedAt      time.Time `json:"updatedAt" gorm:"not null;index:idx_mcp_operation_owner_updated,priority:2"`
}
