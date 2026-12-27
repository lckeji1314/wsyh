package model

import "time"

// MCPWorkAction stores a proposal and its receipt independently of canvas MCP
// operations. Only the service's explicit projections may expose the payload.
type MCPWorkAction struct {
	ID                 string    `json:"id" gorm:"primaryKey;size:64"`
	UserID             string    `json:"-" gorm:"size:36;not null;uniqueIndex:idx_mcp_work_owner_key,priority:1;index:idx_mcp_work_owner_created,priority:1;index:idx_mcp_work_owner_status,priority:1;index:idx_mcp_work_owner_source,priority:1;index:idx_mcp_work_owner_target,priority:1"`
	SourceType         string    `json:"-" gorm:"size:32;not null;uniqueIndex:idx_mcp_work_owner_key,priority:2;index:idx_mcp_work_owner_source,priority:2"`
	SourceID           string    `json:"-" gorm:"size:160;not null;uniqueIndex:idx_mcp_work_owner_key,priority:3;index:idx_mcp_work_owner_source,priority:3"`
	SourceName         string    `json:"-" gorm:"type:text;not null"`
	SourceRevision     int64     `json:"-" gorm:"not null"`
	CredentialID       string    `json:"-" gorm:"size:36;not null"`
	ToolName           string    `json:"toolName" gorm:"size:100;not null"`
	IdempotencyKey     string    `json:"-" gorm:"size:160;not null;uniqueIndex:idx_mcp_work_owner_key,priority:4"`
	ArgumentsHash      string    `json:"-" gorm:"size:64;not null"`
	ArgumentsJSON      string    `json:"-" gorm:"type:text;not null"`
	SummaryJSON        string    `json:"-" gorm:"type:text;not null"`
	Fingerprint        string    `json:"-" gorm:"size:128;not null"`
	AmountMicrocredits int64     `json:"-" gorm:"not null"`
	CapMicrocredits    int64     `json:"-" gorm:"not null"`
	TargetID           string    `json:"-" gorm:"size:160;not null;index:idx_mcp_work_owner_target,priority:2"`
	Status             string    `json:"status" gorm:"size:32;not null;index:idx_mcp_work_owner_status,priority:2"`
	ResultJSON         string    `json:"-" gorm:"type:text;not null"`
	ErrorMessage       string    `json:"-" gorm:"type:text;not null"`
	ExpiresAt          time.Time `json:"expiresAt" gorm:"not null;index:idx_mcp_work_owner_status,priority:3"`
	CreatedAt          time.Time `json:"createdAt" gorm:"not null;index:idx_mcp_work_owner_created,priority:2;index:idx_mcp_work_owner_source,priority:4"`
	UpdatedAt          time.Time `json:"updatedAt" gorm:"not null"`
}
