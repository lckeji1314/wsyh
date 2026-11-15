package model

import "time"

// A committed receipt remains after project deletion so replay cannot recreate it.
type NovelProjectImportReceipt struct {
	ID          string    `json:"-" gorm:"primaryKey;size:36"`
	UserID      string    `json:"-" gorm:"size:36;not null;uniqueIndex:idx_novel_project_import_request,priority:1"`
	RequestID   string    `json:"requestId" gorm:"size:128;not null;uniqueIndex:idx_novel_project_import_request,priority:2"`
	PayloadHash string    `json:"-" gorm:"size:64;not null"`
	ProjectID   string    `json:"projectId" gorm:"size:36;not null;index"`
	ProjectName string    `json:"projectName" gorm:"size:160;not null"`
	CreatedAt   time.Time `json:"createdAt"`
}
