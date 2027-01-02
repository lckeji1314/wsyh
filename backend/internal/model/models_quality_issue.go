package model

import "time"

const (
	QualityIssueOpen         = "open"
	QualityIssueAcknowledged = "acknowledged"
	QualityIssueFixing       = "fixing"
	QualityIssueVerifying    = "verifying"
	QualityIssueResolved     = "resolved"
	QualityIssueDismissed    = "dismissed"
)

type QualityIssueEvidence struct {
	ID string `json:"id"`
}

// QualityIssue 按账号和业务对象归并同一规则的异常。只保存证据引用，不保存原片、提示词或上游响应。
type QualityIssue struct {
	ID              string                `json:"id" gorm:"primaryKey;size:36"`
	Source          string                `json:"source" gorm:"size:24;uniqueIndex:idx_quality_issue_source_fp,priority:1;index:idx_quality_issue_scope,priority:1"`
	Fingerprint     string                `json:"-" gorm:"size:64;uniqueIndex:idx_quality_issue_source_fp,priority:2"`
	UserID          string                `json:"userId" gorm:"size:36;index:idx_quality_issue_scope,priority:2"`
	ProjectID       string                `json:"projectId" gorm:"size:160;index:idx_quality_issue_scope,priority:3"`
	RefType         string                `json:"refType" gorm:"size:64;index:idx_quality_issue_scope,priority:4"`
	RefID           string                `json:"refId" gorm:"size:160;index:idx_quality_issue_scope,priority:5"`
	Code            string                `json:"code" gorm:"size:64"`
	Severity        string                `json:"severity" gorm:"size:16"`
	Status          string                `json:"status" gorm:"size:16;index:idx_quality_issue_status_seen,priority:1"`
	SafeSummary     string                `json:"safeSummary" gorm:"size:300"`
	EvidenceRefJSON *QualityIssueEvidence `json:"evidenceRef,omitempty" gorm:"serializer:json;type:text"`
	LastEventHash   string                `json:"-" gorm:"size:64"`
	LastSeenAt      time.Time             `json:"lastSeenAt" gorm:"index:idx_quality_issue_status_seen,priority:2"`
	Occurrences     int64                 `json:"occurrences"`
	Revision        int64                 `json:"revision"`
	FixAction       string                `json:"fixAction" gorm:"size:32"`
	FixNote         string                `json:"fixNote" gorm:"size:500"`
	FixRefID        string                `json:"fixRefId" gorm:"size:160"`
	AcknowledgedAt  *time.Time            `json:"acknowledgedAt,omitempty"`
	AcknowledgedBy  string                `json:"acknowledgedBy" gorm:"size:36"`
	FixedAt         *time.Time            `json:"fixedAt,omitempty"`
	FixedBy         string                `json:"fixedBy" gorm:"size:36"`
	VerifyingAt     *time.Time            `json:"verifyingAt,omitempty"`
	VerifyingBy     string                `json:"verifyingBy" gorm:"size:36"`
	ResolvedAt      *time.Time            `json:"resolvedAt,omitempty"`
	DismissedAt     *time.Time            `json:"dismissedAt,omitempty"`
	DismissedBy     string                `json:"dismissedBy" gorm:"size:36"`
	CreatedAt       time.Time             `json:"createdAt"`
	UpdatedAt       time.Time             `json:"updatedAt"`
}
