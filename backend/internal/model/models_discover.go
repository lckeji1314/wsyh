package model

import "time"

type DiscoverCanvasStatus string

// These schemas only replay historical migration 121; custom migration 141 drops their tables.
type DiscoverCanvas struct {
	ID                      string               `json:"id" gorm:"primaryKey;size:36"`
	SourceCanvasID          string               `json:"sourceCanvasId" gorm:"index;size:80"`
	SourceUserID            string               `json:"sourceUserId" gorm:"index;size:36"`
	Title                   string               `json:"title" gorm:"size:200"`
	Description             string               `json:"description" gorm:"type:text"`
	CoverResourceID         string               `json:"coverResourceId" gorm:"index;size:36"`
	Category                string               `json:"category" gorm:"index;size:64"`
	TagsJSON                string               `json:"-" gorm:"type:text"`
	SnapshotPayloadJSON     string               `json:"-" gorm:"type:text"`
	SnapshotResourceIDsJSON string               `json:"-" gorm:"type:text"`
	NodeCount               int                  `json:"nodeCount"`
	AssetCount              int                  `json:"assetCount"`
	TotalBytes              int64                `json:"totalBytes"`
	Status                  DiscoverCanvasStatus `json:"status" gorm:"index;size:24;index:idx_discover_canvases_status_sort,priority:1"`
	SortOrder               int                  `json:"sortOrder" gorm:"index;index:idx_discover_canvases_status_sort,priority:2"`
	ViewCount               int64                `json:"viewCount"`
	LikeCount               int64                `json:"likeCount" gorm:"index"`
	CloneCount              int64                `json:"cloneCount" gorm:"index"`
	CreatedBy               string               `json:"createdBy" gorm:"index;size:36"`
	PublishedAt             *time.Time           `json:"publishedAt,omitempty" gorm:"index"`
	DeletedAt               *time.Time           `json:"deletedAt,omitempty" gorm:"index"`
	CreatedAt               time.Time            `json:"createdAt"`
	UpdatedAt               time.Time            `json:"updatedAt"`
}

func (DiscoverCanvas) TableName() string { return "discover_canvases" }

// DiscoverCanvasLike 记录用户对发现画布的点赞，联合唯一索引防止重复点赞。
type DiscoverCanvasLike struct {
	ID         string    `json:"id" gorm:"primaryKey;size:36"`
	DiscoverID string    `json:"discoverId" gorm:"size:36;uniqueIndex:idx_discover_like_unique,priority:1"`
	UserID     string    `json:"userId" gorm:"size:36;index;uniqueIndex:idx_discover_like_unique,priority:2"`
	CreatedAt  time.Time `json:"createdAt"`
}

func (DiscoverCanvasLike) TableName() string { return "discover_canvas_likes" }

// DiscoverCanvasClone 记录一次「一键同款」（方案 A 物理深拷贝）的进度与结果审计。
type DiscoverCanvasClone struct {
	ID                 string    `json:"id" gorm:"primaryKey;size:36"`
	DiscoverID         string    `json:"discoverId" gorm:"index;size:36"`
	UserID             string    `json:"userId" gorm:"index;size:36"`
	Status             string    `json:"status" gorm:"index;size:24"`
	Progress           int       `json:"progress"`
	Stage              string    `json:"stage" gorm:"size:120"`
	NewCanvasID        string    `json:"newCanvasId,omitempty" gorm:"index;size:80"`
	CopiedAssetCount   int       `json:"copiedAssetCount"`
	CopiedBytes        int64     `json:"copiedBytes"`
	CopiedAssetIDsJSON string    `json:"-" gorm:"type:text"`
	Error              string    `json:"error,omitempty" gorm:"type:text"`
	CreatedAt          time.Time `json:"createdAt"`
	UpdatedAt          time.Time `json:"updatedAt"`
}

func (DiscoverCanvasClone) TableName() string { return "discover_canvas_clones" }
