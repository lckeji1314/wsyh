package model

import "time"

// DramaPreflightGuard 仅在创建任务与绑定作业间使用，供落单事务复核。
type DramaPreflightGuard struct {
	UserID, Fingerprint, SourceDigest, LastReviewID string
	Revision                                        int64
	Dependencies                                    []DramaDependencySnapshot
}

// DramaDependencySnapshot 每行记录一次入队实际采用的一条依赖，和任务及订单在同一事务提交。
// 未送出的参考素材不写成 image / audio。可按项目、实际引用与版本反查受影响的段。
type DramaDependencySnapshot struct {
	ID            string    `json:"-" gorm:"primaryKey;size:36"`
	UserID        string    `json:"-" gorm:"size:36;not null"`
	ProjectID     string    `json:"-" gorm:"size:36;not null;index:idx_drama_dep_segment,priority:1;index:idx_drama_dep_cast,priority:1"`
	EpisodeID     string    `json:"-" gorm:"size:36;not null;index"`
	SegmentID     string    `json:"-" gorm:"size:36;not null;index:idx_drama_dep_segment,priority:2"`
	TaskID        string    `json:"-" gorm:"size:36;not null;uniqueIndex:idx_drama_dep_order,priority:1"`
	Position      int       `json:"-" gorm:"not null;uniqueIndex:idx_drama_dep_order,priority:2"`
	Revision      int64     `json:"-" gorm:"not null"`
	Fingerprint   string    `json:"-" gorm:"size:64;not null"`
	CreatedAt     time.Time `json:"-" gorm:"index:idx_drama_dep_segment,priority:3,sort:desc"`
	Kind          string    `json:"kind" gorm:"size:16;not null"`
	CastID        string    `json:"castId" gorm:"size:36;index:idx_drama_dep_cast,priority:2"`
	ResourceID    string    `json:"resourceId" gorm:"size:36;index"`
	ShotID        string    `json:"shotId" gorm:"size:36"`
	FactID        string    `json:"factId,omitempty" gorm:"size:36;index"`
	Label         string    `json:"label" gorm:"type:text"`
	InputRevision int64     `json:"revision"`
}

// DramaPreflightReview 每一次核对与撤回追加独立凭据，历史决定只对相同输入与规则版本生效。
type DramaPreflightReview struct {
	ID          string    `gorm:"primaryKey;size:36"`
	UserID      string    `gorm:"size:36;not null"`
	ProjectID   string    `gorm:"size:36;not null;index:idx_drama_preflight_scope,priority:1"`
	EpisodeID   string    `gorm:"size:36;not null;index:idx_drama_preflight_scope,priority:2"`
	SegmentID   string    `gorm:"size:36;not null;index:idx_drama_preflight_scope,priority:3"`
	Fingerprint string    `gorm:"size:64;not null;index:idx_drama_preflight_scope,priority:4"`
	Code        string    `gorm:"size:160;not null"`
	ShotID      string    `gorm:"size:36"`
	Waive       bool      `gorm:"not null"`
	Reason      string    `gorm:"size:200"`
	CreatedAt   time.Time `gorm:"not null"`
}
