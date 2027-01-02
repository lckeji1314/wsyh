package model

import "time"

// DramaVoiceBatchLine 是用户已确认的配音清单行。ID 与原逐句配音 Task 的确定性 ID 相同。
// 未派发的行仅保存已核准的系统模型请求。派发事务同时创建公共任务并清空请求。
type DramaVoiceBatchLine struct {
	ID                 string    `json:"-" gorm:"primaryKey;size:36"`
	UserID             string    `json:"-" gorm:"size:36;index:idx_drama_voice_episode,priority:1"`
	ProjectID          string    `json:"-" gorm:"size:36;index:idx_drama_voice_episode,priority:2"`
	EpisodeID          string    `json:"-" gorm:"size:36;index:idx_drama_voice_episode,priority:3"`
	BatchID            string    `json:"batchId" gorm:"size:36;index"`
	OperationID        string    `json:"operationId" gorm:"size:128"`
	LineID             string    `json:"lineId" gorm:"size:96"`
	ShotID             string    `json:"shotId" gorm:"size:36"`
	Position           int       `json:"-"`
	StartMs            int64     `json:"startMs"`
	Signature          string    `json:"signature" gorm:"type:text"`
	Text               string    `json:"text" gorm:"type:text"`
	Model              string    `json:"model" gorm:"size:512"`
	AmountMicrocredits int64     `json:"amountMicrocredits"`
	RequestHash        string    `json:"-" gorm:"size:64"`
	SourceHash         string    `json:"-" gorm:"size:64"`
	QuoteHash          string    `json:"-" gorm:"size:64"`
	RequestJSON        string    `json:"-" gorm:"type:text"`
	SampleResourceID   string    `json:"-" gorm:"size:36;index"`
	TaskID             string    `json:"taskId,omitempty" gorm:"size:36;index"`
	ResourceID         string    `json:"resourceId,omitempty" gorm:"size:36;index"`
	DurationMs         int64     `json:"durationMs,omitempty"`
	Status             string    `json:"status" gorm:"size:16;index:idx_drama_voice_work,priority:1"`
	Error              string    `json:"error,omitempty" gorm:"size:512"`
	Adopted            bool      `json:"adopted"`
	Stale              bool      `json:"stale" gorm:"-"`
	CreatedAt          time.Time `json:"-"`
	UpdatedAt          time.Time `json:"-" gorm:"index:idx_drama_voice_work,priority:2"`
}
