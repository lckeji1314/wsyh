package model

import "time"

type InspirationReference struct {
	Kind string `json:"kind"`
	URL  string `json:"url"`
}

// UserInspiration 保存用户自建灵感；ClientID 仅用于同一作者的导入重试去重。
type UserInspiration struct {
	ID          string                 `json:"id" gorm:"primaryKey;size:64"`
	OwnerID     string                 `json:"ownerId" gorm:"size:36;not null;index;uniqueIndex:idx_user_inspirations_owner_client,priority:1"`
	ClientID    *string                `json:"-" gorm:"size:200;uniqueIndex:idx_user_inspirations_owner_client,priority:2"`
	Visibility  string                 `json:"visibility" gorm:"size:16;not null;default:private;index"`
	Mode        string                 `json:"mode" gorm:"size:16;not null"`
	Title       string                 `json:"title" gorm:"size:200;not null"`
	Description string                 `json:"description" gorm:"size:500"`
	Image       string                 `json:"image" gorm:"size:2000;not null"`
	Prompt      string                 `json:"prompt" gorm:"type:text;not null"`
	PromptZh    string                 `json:"promptZh,omitempty" gorm:"type:text"`
	Category    string                 `json:"category,omitempty" gorm:"size:80"`
	Tags        []string               `json:"tags" gorm:"serializer:json;type:text"`
	Ratio       string                 `json:"ratio,omitempty" gorm:"size:32"`
	References  []InspirationReference `json:"references" gorm:"serializer:json;type:text"`
	CreatedAt   time.Time              `json:"createdAt"`
	UpdatedAt   time.Time              `json:"updatedAt"`
}

// InspirationFeedEntry 是从上游提示词库定时同步的灵感条目，即灵感大厅的「上新」。
// ID 与前端静态目录同形（"<来源>:<上游标识>"）：前端按 ID 去重，静态目录已有的条目以静态目录为准。
type InspirationFeedEntry struct {
	ID          string     `json:"id" gorm:"primaryKey;size:200"`
	SourceID    string     `json:"sourceId" gorm:"size:32;not null;index"`
	Mode        string     `json:"mode" gorm:"size:16;not null"`
	Title       string     `json:"title" gorm:"size:200;not null"`
	Description string     `json:"description" gorm:"size:200"`
	Image       string     `json:"image" gorm:"size:1000;not null"`
	Prompt      string     `json:"prompt" gorm:"type:text;not null"`
	Category    string     `json:"category" gorm:"size:80"`
	Tags        []string   `json:"tags" gorm:"serializer:json;type:text"`
	Credit      string     `json:"credit" gorm:"size:200"`
	SourceURL   string     `json:"sourceUrl" gorm:"size:1000"`
	ContentHash string     `json:"-" gorm:"size:64;not null"`
	PublishedAt *time.Time `json:"publishedAt,omitempty"`
	FirstSeenAt time.Time  `json:"firstSeenAt" gorm:"not null;index"`
	CreatedAt   time.Time  `json:"createdAt"`
	UpdatedAt   time.Time  `json:"updatedAt"`
}
