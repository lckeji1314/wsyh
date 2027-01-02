package model

import "time"

// EcommercePlanningAdmission 与任务和预占订单同时落库。只留请求摘要，不保留正文或密钥。
type EcommercePlanningAdmission struct {
	UserID          string `gorm:"primaryKey;size:36;not null;uniqueIndex:idx_ecommerce_planning_revision,priority:1"`
	KeyHash         string `gorm:"primaryKey;size:64;not null"`
	ProjectID       string `gorm:"size:36;not null;uniqueIndex:idx_ecommerce_planning_revision,priority:2"`
	ProjectRevision int64  `gorm:"not null;uniqueIndex:idx_ecommerce_planning_revision,priority:3"`
	RequestHash     string `gorm:"size:64;not null"`
	TaskID          string `gorm:"size:36;not null;uniqueIndex"`
	CreatedAt       time.Time
}
