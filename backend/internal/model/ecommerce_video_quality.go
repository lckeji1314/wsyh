package model

import "time"

// One row binds one approved attempt to one immutable video and evidence set.
// Quotes carry only opaque digests. The task holds the actual input, result and ledger reference.
type EcommerceVideoQualityReview struct {
	ID                 string `gorm:"primaryKey;size:36"`
	UserID             string `gorm:"not null;size:36;uniqueIndex:idx_ecom_video_review_attempt,priority:1"`
	ProjectID          string `gorm:"not null;size:36;uniqueIndex:idx_ecom_video_review_attempt,priority:2"`
	RoundID            string `gorm:"size:64;not null"`
	ResourceID         string `gorm:"size:36;not null"`
	SkuID              string
	Fingerprint        string    `gorm:"not null;size:64;uniqueIndex:idx_ecom_video_review_attempt,priority:3"`
	Attempt            int       `gorm:"not null;uniqueIndex:idx_ecom_video_review_attempt,priority:4"`
	QuoteKey           string    `gorm:"not null;size:36"`
	QuoteHash          string    `gorm:"not null;size:64"`
	ExpiresAt          time.Time `gorm:"not null"`
	AmountMicrocredits int64
	BillingMode        string `gorm:"size:32"`
	Quantity           int64
	TaskID             string `gorm:"size:36;index"`
	ReviewedAt         *time.Time
	CreatedAt          time.Time
	UpdatedAt          time.Time
}
