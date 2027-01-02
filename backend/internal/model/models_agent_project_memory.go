package model

import "time"

// AgentProjectMemoryScope 分别绑定操作人和内容归属。空画布或分支只表示该层本身。
type AgentProjectMemoryScope struct {
	UserID      string `json:"-" gorm:"size:36;not null;uniqueIndex:ux_agent_memory_subject;index:idx_agent_memory_scope"`
	OwnerKey    string `json:"-" gorm:"size:80;not null;uniqueIndex:ux_agent_memory_subject;index:idx_agent_memory_scope"`
	ProjectKind string `json:"projectKind" gorm:"size:32;not null;uniqueIndex:ux_agent_memory_subject;index:idx_agent_memory_scope"`
	ProjectID   string `json:"projectId" gorm:"size:80;not null;uniqueIndex:ux_agent_memory_subject;index:idx_agent_memory_scope"`
	CanvasID    string `json:"canvasId,omitempty" gorm:"size:80;not null;uniqueIndex:ux_agent_memory_subject;index:idx_agent_memory_scope"`
	BranchID    string `json:"branchId,omitempty" gorm:"size:80;not null;uniqueIndex:ux_agent_memory_subject;index:idx_agent_memory_scope"`
}

// AgentProjectMemory 每个对象属性只持有一个正式版本，候选修订不移动该指针。
type AgentProjectMemory struct {
	AgentProjectMemoryScope `gorm:"embedded"`
	ID                      string    `json:"id" gorm:"primaryKey;size:80"`
	SubjectKind             string    `json:"subjectKind" gorm:"size:32;not null;uniqueIndex:ux_agent_memory_subject"`
	SubjectID               string    `json:"subjectId" gorm:"size:256;not null;uniqueIndex:ux_agent_memory_subject"`
	Facet                   string    `json:"facet" gorm:"size:64;not null;uniqueIndex:ux_agent_memory_subject"`
	State                   string    `json:"state" gorm:"size:24;not null"`
	ConfirmedRevisionID     string    `json:"confirmedRevisionId,omitempty" gorm:"size:80;not null"`
	Sequence                int64     `json:"sequence" gorm:"not null"`
	DeletedThrough          int64     `json:"-" gorm:"not null;default:0"`
	UpdatedAt               time.Time `json:"updatedAt" gorm:"not null;index:idx_agent_memory_scope,sort:desc"`
}

// AgentProjectMemoryRevision 只记录字段级内容和可重新核验的来源，不持有媒体文件。
type AgentProjectMemoryRevision struct {
	ID                          string    `json:"id" gorm:"primaryKey;size:80"`
	MemoryID                    string    `json:"memoryId" gorm:"size:80;not null;uniqueIndex:ux_agent_memory_sequence;uniqueIndex:ux_agent_memory_operation"`
	Sequence                    int64     `json:"sequence" gorm:"not null;uniqueIndex:ux_agent_memory_sequence"`
	Action                      string    `json:"action" gorm:"size:24;not null"`
	TargetRevisionID            string    `json:"targetRevisionId,omitempty" gorm:"size:80;not null"`
	PreviousConfirmedRevisionID string    `json:"previousConfirmedRevisionId,omitempty" gorm:"size:80;not null"`
	Value                       string    `json:"value,omitempty" gorm:"type:text;not null"`
	SourceType                  string    `json:"sourceType,omitempty" gorm:"size:48;not null;index:idx_agent_memory_source"`
	SourceID                    string    `json:"sourceId,omitempty" gorm:"size:256;not null;index:idx_agent_memory_source"`
	SourceVersion               string    `json:"sourceVersion,omitempty" gorm:"size:128;not null"`
	ResourceID                  string    `json:"resourceId,omitempty" gorm:"size:80;not null;index"`
	EvidenceKind                string    `json:"evidenceKind,omitempty" gorm:"size:32;not null"`
	EvidenceJSON                string    `json:"-" gorm:"type:text;not null"`
	RunID                       string    `json:"runId,omitempty" gorm:"size:80;not null"`
	OperationKey                string    `json:"-" gorm:"size:160;not null;uniqueIndex:ux_agent_memory_operation"`
	RequestHash                 string    `json:"-" gorm:"size:64;not null"`
	PayloadBytes                int64     `json:"-" gorm:"not null"`
	CreatedAt                   time.Time `json:"createdAt" gorm:"not null"`
}
