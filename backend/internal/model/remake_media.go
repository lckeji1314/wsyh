package model

import "time"

// RemakeMediaJob stores derived evidence, not a paid model task. A new attempt
// replaces the job ID so a late update or cancel cannot affect its successor.
type RemakeMediaJob struct {
	ID         string    `gorm:"primaryKey;size:36"`
	UserID     string    `gorm:"size:36;not null;uniqueIndex:uidx_remake_media_source"`
	ResourceID string    `gorm:"size:36;not null;uniqueIndex:uidx_remake_media_source"`
	Variant    string    `gorm:"size:32;not null;uniqueIndex:uidx_remake_media_source"`
	Status     string    `gorm:"size:24;not null;index:idx_remake_media_expiry"`
	Stage      string    `gorm:"size:120"`
	LeaseUntil time.Time `gorm:"index:idx_remake_media_expiry"`
	ResultJSON string    `gorm:"type:text"`
	CreatedAt  time.Time
	UpdatedAt  time.Time
}
