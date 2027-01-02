package model

import "time"

// DramaRetake 记录一次明确的镜内补拍。视频生成和本机合成都由公共 Task 执行。
// 原段被编辑后保留候选，但不得用旧版本的采用请求覆盖新段。
type DramaRetake struct {
	ID               string    `json:"id" gorm:"primaryKey;size:36"`
	UserID           string    `json:"-" gorm:"size:36;uniqueIndex:uidx_drama_retake_operation,priority:1"`
	ProjectID        string    `json:"-" gorm:"size:36;uniqueIndex:uidx_drama_retake_operation,priority:2;index:idx_drama_retake_source,priority:1"`
	EpisodeID        string    `json:"episodeId" gorm:"size:36"`
	SegmentID        string    `json:"segmentId" gorm:"size:36;index:idx_drama_retake_source,priority:2"`
	Revision         int64     `json:"revision"`
	SourceResourceID string    `json:"sourceResourceId" gorm:"size:36"`
	OperationID      string    `json:"operationId" gorm:"size:64;uniqueIndex:uidx_drama_retake_operation,priority:3"`
	RequestHash      string    `json:"-" gorm:"size:64"`
	QuoteRevision    string    `json:"-" gorm:"size:64"`
	CostMicrocredits int64     `json:"costMicrocredits"`
	FromMs           int64     `json:"fromMs"`
	ToMs             int64     `json:"toMs"`
	SourceDurationMs int64     `json:"sourceDurationMs"`
	Width            int       `json:"-"`
	Height           int       `json:"-"`
	KeepAudio        bool      `json:"keepAudio"`
	PatchFromMs      int64     `json:"patchFromMs"`
	PatchResourceID  string    `json:"patchResourceId,omitempty" gorm:"size:36"`
	GenerateTaskID   string    `json:"generateTaskId,omitempty" gorm:"size:36"`
	RenderTaskID     string    `json:"renderTaskId,omitempty" gorm:"size:36"`
	Status           string    `json:"status" gorm:"size:16;index:idx_drama_retake_pending,priority:1"`
	ResourceID       string    `json:"resourceId,omitempty" gorm:"size:36"`
	Error            string    `json:"error,omitempty" gorm:"size:500"`
	CreatedAt        time.Time `json:"createdAt" gorm:"index:idx_drama_retake_source,priority:3"`
	UpdatedAt        time.Time `json:"updatedAt" gorm:"index:idx_drama_retake_pending,priority:2"`
}
