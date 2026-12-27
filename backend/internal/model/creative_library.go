package model

import "time"

// CreativeRecord 只保存当前版本指针。档案或模板的历史正文独立保存，切换版本不会改写已拍摄的内容。
type CreativeRecord struct {
	ID        string `gorm:"primaryKey;size:64"`
	UserID    string `gorm:"size:64;not null;index:idx_creative_owner_kind,priority:1"`
	Kind      string `gorm:"size:24;not null;index:idx_creative_owner_kind,priority:2"`
	Version   int64  `gorm:"not null"`
	CreatedAt time.Time
	UpdatedAt time.Time `gorm:"index:idx_creative_owner_kind,priority:3"`
}

type CreativeRevision struct {
	RecordID  string `gorm:"primaryKey;size:64"`
	Version   int64  `gorm:"primaryKey;autoIncrement:false"`
	UserID    string `gorm:"size:64;not null;index"`
	Name      string `gorm:"size:120;not null"`
	DataJSON  string `gorm:"type:text;not null"`
	ByteCount int64  `gorm:"not null"`
	CreatedAt time.Time
}

// 每个保留版本都持有自己的素材引用，历史造型在回看时仍可用。
type CreativeResource struct {
	RecordID   string `gorm:"primaryKey;size:64"`
	Version    int64  `gorm:"primaryKey;autoIncrement:false"`
	ResourceID string `gorm:"primaryKey;size:64;index:idx_creative_resource_owner,priority:2"`
	UserID     string `gorm:"size:64;not null;index:idx_creative_resource_owner,priority:1"`
}
