package model

import "time"

type InspirationReference struct {
	Kind       string `json:"kind"`
	URL        string `json:"url"`
	ResourceID string `json:"resourceId,omitempty"`
}

// UserInspirationCanvas 是灵感关联画布的公开分享信息，不落库，由接口返回前解析。
type UserInspirationCanvas struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Revision int64  `json:"revision"`
}

type InspirationAuthor struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	AvatarURL string `json:"avatarUrl,omitempty"`
}

const (
	InspirationPending  = "pending"
	InspirationApproved = "approved"
	InspirationRejected = "rejected"
)

// UserInspiration 保存用户自建灵感；ClientID 仅用于同一作者的创建重试去重。
// 只有审核通过的修订公开可读；作者和管理员可以读取待审内容。
type UserInspiration struct {
	PreviewImage    string                 `json:"-" gorm:"size:2000"`
	PreviewVideo    string                 `json:"-" gorm:"size:2000"`
	HasReferences   bool                   `json:"-" gorm:"->;-:migration"`
	HasCanvas       bool                   `json:"-" gorm:"->;-:migration"`
	ID              string                 `json:"id" gorm:"primaryKey;size:64"`
	OwnerID         string                 `json:"ownerId" gorm:"size:36;not null;index;uniqueIndex:idx_user_inspirations_owner_client,priority:1"`
	ClientID        *string                `json:"-" gorm:"size:200;uniqueIndex:idx_user_inspirations_owner_client,priority:2"`
	Mode            string                 `json:"mode" gorm:"size:16;not null"`
	Title           string                 `json:"title" gorm:"size:200;not null"`
	Image           string                 `json:"image" gorm:"size:2000"`
	CoverResourceID string                 `json:"coverResourceId,omitempty" gorm:"size:80"`
	WorkURL         string                 `json:"workUrl" gorm:"size:2000"`
	WorkResourceID  string                 `json:"workResourceId,omitempty" gorm:"size:80"`
	WorkKind        string                 `json:"workKind,omitempty" gorm:"-"`
	WorkFromCanvas  bool                   `json:"workFromCanvas,omitempty" gorm:"-"`
	CoverFromCanvas bool                   `json:"coverFromCanvas,omitempty" gorm:"-"`
	Prompt          string                 `json:"prompt" gorm:"type:text"`
	Category        string                 `json:"category,omitempty" gorm:"size:80"`
	References      []InspirationReference `json:"references" gorm:"serializer:json;type:text"`
	CanvasID        string                 `json:"canvasId,omitempty" gorm:"size:80"`
	Canvas          *UserInspirationCanvas `json:"canvas,omitempty" gorm:"-"`
	CanvasPrepared  bool                   `json:"canvasPrepared" gorm:"-"`
	CanvasSnapshot  string                 `json:"-" gorm:"type:text"`
	CanvasResources []string               `json:"-" gorm:"serializer:json;type:text"`
	Author          *InspirationAuthor     `json:"author,omitempty" gorm:"-"`
	Status          string                 `json:"status" gorm:"size:16;not null;default:pending;index"`
	Revision        int64                  `json:"revision" gorm:"not null;default:1"`
	ReviewNote      string                 `json:"reviewNote" gorm:"size:1000"`
	ReviewedBy      string                 `json:"reviewedBy,omitempty" gorm:"size:36"`
	ReviewedAt      *time.Time             `json:"reviewedAt,omitempty"`
	CreatedAt       time.Time              `json:"createdAt"`
	UpdatedAt       time.Time              `json:"updatedAt"`
}

// InspirationFeedEntry only replays migrations 87 and 124; migration 141 drops the table.
type InspirationFeedEntry struct {
	ID          string     `json:"id" gorm:"primaryKey;size:200"`
	SourceID    string     `json:"sourceId" gorm:"size:32;not null;index"`
	Mode        string     `json:"mode" gorm:"size:16;not null"`
	Title       string     `json:"title" gorm:"size:200;not null"`
	Description string     `json:"description" gorm:"size:200"`
	Image       string     `json:"image" gorm:"size:1000;not null"`
	Prompt      string     `json:"prompt" gorm:"type:text;not null"`
	Category    string     `json:"category" gorm:"size:80"`
	Credit      string     `json:"credit" gorm:"size:200"`
	SourceURL   string     `json:"sourceUrl" gorm:"size:1000"`
	ContentHash string     `json:"-" gorm:"size:64;not null"`
	PublishedAt *time.Time `json:"publishedAt,omitempty"`
	FirstSeenAt time.Time  `json:"firstSeenAt" gorm:"not null;index"`
	CreatedAt   time.Time  `json:"createdAt"`
	UpdatedAt   time.Time  `json:"updatedAt"`
}
