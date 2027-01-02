package model

import "time"

// EcommercePlanningTarget binds a source variant to one server-assigned destination
// and operation (ID). A retry appends another attempt only after the old task is cleared.
type EcommercePlanningTarget struct {
	ID              string `gorm:"primaryKey;size:36"`
	UserID          string `gorm:"size:36;not null;uniqueIndex:idx_ecommerce_target_attempt,priority:1"`
	SourceProjectID string `gorm:"size:36;not null;index"`
	SourceRevision  int64  `gorm:"not null"`
	InputHash       string `gorm:"size:64;not null;uniqueIndex:idx_ecommerce_target_attempt,priority:2"`
	Attempt         int    `gorm:"not null;uniqueIndex:idx_ecommerce_target_attempt,priority:3"`
	RetryTaskID     string `gorm:"size:36;not null"`
	ProjectID       string `gorm:"size:36;not null;uniqueIndex:idx_ecommerce_target_project"`
	ProjectRevision int64  `gorm:"not null"`
	CreatedAt       time.Time
}
