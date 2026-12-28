package model

import "time"

// VideoSeries 以一次制作计划为单位推进，版本号同时约束用户操作和后台租约。
type VideoSeries struct {
	ID         string    `gorm:"primaryKey;size:64"`
	UserID     string    `gorm:"size:36;not null;index:idx_video_series_scope,priority:1"`
	Source     string    `gorm:"size:32;not null;index:idx_video_series_scope,priority:2"`
	ProjectID  string    `gorm:"size:64;not null;index:idx_video_series_scope,priority:3"`
	Status     string    `gorm:"size:24;not null;index:idx_video_series_due,priority:1"`
	PlanJSON   string    `gorm:"type:text;not null"`
	StateJSON  string    `gorm:"type:text;not null"`
	LeaseID    string    `gorm:"size:128;not null"`
	Version    int64     `gorm:"not null;default:1"`
	LeaseUntil time.Time `gorm:"index:idx_video_series_due,priority:2"`
	CreatedAt  time.Time
	UpdatedAt  time.Time `gorm:"index:idx_video_series_scope,priority:4"`
}

func (VideoSeries) TableName() string { return "video_series" }

// VideoSeriesResource 只索引当前计划和进度使用的素材，归属通过批次主表校验。
type VideoSeriesResource struct {
	SeriesID   string `gorm:"primaryKey;size:64"`
	ResourceID string `gorm:"primaryKey;size:36;index"`
}
