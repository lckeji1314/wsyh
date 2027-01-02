package model

import "time"

// DramaRenderState 只保留单集自动出样设置、当前候选任务和调用凭证。
// 时间线快照及终态在公共 Task，历史成片仍以 DramaTake 保存。
type DramaRenderState struct {
	EpisodeID     string `gorm:"primaryKey;size:36"`
	ProjectID     string `gorm:"size:36;index:idx_drama_render_auto,priority:1"`
	UserID        string `gorm:"size:36;index"`
	Auto          bool   `gorm:"not null;default:false;index:idx_drama_render_auto,priority:2"`
	TaskID        string `gorm:"size:36;index"`
	InputDigest   string `gorm:"size:64"`
	TaskRevision  int64
	OperationID   string `gorm:"size:96"`
	OperationHash string `gorm:"size:64"`
	Revision      int64
	CreatedAt     time.Time
	UpdatedAt     time.Time
}
