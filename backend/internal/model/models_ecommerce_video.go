package model

import "time"

// EcommerceVideoRun owns the durable dependency chain. Model calls remain ordinary
// tasks so provider recovery, resource persistence and billing keep one execution path.
type EcommerceVideoRun struct {
	ID             string     `json:"id" gorm:"primaryKey;size:36"`
	UserID         string     `json:"-" gorm:"size:36;not null;uniqueIndex:idx_ecommerce_video_idempotency,priority:1;index:idx_ecommerce_video_project,priority:1"`
	ProjectID      string     `json:"projectId" gorm:"size:80;not null;index:idx_ecommerce_video_project,priority:2"`
	IdempotencyKey string     `json:"-" gorm:"size:80;not null;uniqueIndex:idx_ecommerce_video_idempotency,priority:2"`
	RequestHash    string     `json:"-" gorm:"size:64;not null"`
	Status         string     `json:"status" gorm:"size:24;not null;index:idx_ecommerce_video_claim,priority:1"`
	Stage          string     `json:"stage" gorm:"size:24;not null"`
	CurrentSegment int        `json:"currentSegment"`
	SegmentCount   int        `json:"segmentCount"`
	TargetSeconds  int        `json:"targetSeconds"`
	RequestJSON    string     `json:"-" gorm:"type:text;not null"`
	PlanJSON       string     `json:"-" gorm:"type:text;not null"`
	PlannerTaskID  string     `json:"-" gorm:"size:36"`
	CurrentTaskID  string     `json:"-" gorm:"size:36"`
	RenderTaskID   string     `json:"-" gorm:"size:36"`
	Error          string     `json:"error,omitempty" gorm:"type:text"`
	Version        int64      `json:"-" gorm:"not null;default:1"`
	LeaseOwner     string     `json:"-" gorm:"size:80"`
	LeaseExpiresAt *time.Time `json:"-" gorm:"index:idx_ecommerce_video_claim,priority:2"`
	CreatedAt      time.Time  `json:"createdAt" gorm:"index:idx_ecommerce_video_project,priority:3"`
	UpdatedAt      time.Time  `json:"updatedAt"`
}
