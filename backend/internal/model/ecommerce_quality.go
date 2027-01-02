package model

import "time"

// EcommerceQualityReview records a single authorized inspection attempt.
// The queued text task owns the exact evidence, billing order and immutable result.
// A manual decision never edits the automated findings.
type EcommerceQualityReview struct {
	ID                 string `gorm:"primaryKey;size:36"`
	UserID             string `gorm:"not null;size:36;index:idx_quality_source,priority:1;index:idx_quality_project,priority:1"`
	ProjectID          string `gorm:"not null;size:36;index:idx_quality_project,priority:2"`
	RoundID            string `gorm:"size:64;not null"`
	WasActive          bool   `gorm:"not null"`
	ImageID            string `gorm:"not null"`
	SourceTaskID       string `gorm:"size:36;not null;index:idx_quality_source,priority:2"`
	OutputIndex        int    `gorm:"not null"`
	DeliverableID      string `gorm:"size:36"`
	Mode               string `gorm:"size:16;not null"`
	EvidenceHash       string `gorm:"not null;size:64"`
	Fingerprint        string `gorm:"not null;size:64;uniqueIndex:idx_quality_attempt,priority:1"`
	Attempt            int    `gorm:"not null;uniqueIndex:idx_quality_attempt,priority:2"`
	TaskID             string `gorm:"size:36;index"`
	Model              string `gorm:"size:120"`
	QuoteKey           string `gorm:"size:36"`
	QuoteHash          string `gorm:"size:64"`
	ExpiresAt          *time.Time
	AmountMicrocredits int64
	Estimated          bool
	Unavailable        string
	SelectionRevision  int64  `gorm:"not null;default:0"`
	DecisionRevision   int64  `gorm:"not null;default:0"`
	Decision           string `gorm:"size:16;not null;default:pending"`
	Note               string
	DecidedAt          *time.Time
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

// A decision is append-only. The inspection row holds only the current value.
// Revision zero, when present, preserves a pre-existing decision from v8.
type EcommerceQualityDecision struct {
	ReviewID  string `gorm:"primaryKey;size:36"`
	Revision  int64  `gorm:"primaryKey;autoIncrement:false"`
	UserID    string `gorm:"not null;size:36;index:idx_ecommerce_decision_project,priority:1"`
	ProjectID string `gorm:"not null;size:36;index:idx_ecommerce_decision_project,priority:2"`
	Decision  string `gorm:"size:16;not null"`
	Note      string `gorm:"type:text"`
	CreatedAt time.Time
}
