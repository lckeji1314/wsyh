package model

import "time"

const (
	DramaHistorySource = "source"
	DramaHistoryBoard  = "storyboard"
)

// TargetID 指向原文章节或分镜所属集，共用一章的各集读取同一份原文历史。
type DramaRevision struct {
	ID           string    `json:"id" gorm:"primaryKey;size:36"`
	ProjectID    string    `json:"-" gorm:"size:36;uniqueIndex:uidx_drama_revision_target,priority:1"`
	Kind         string    `json:"kind" gorm:"size:16;uniqueIndex:uidx_drama_revision_target,priority:2"`
	TargetID     string    `json:"-" gorm:"size:36;uniqueIndex:uidx_drama_revision_target,priority:3"`
	Number       int       `json:"number" gorm:"uniqueIndex:uidx_drama_revision_target,priority:4"`
	Label        string    `json:"label" gorm:"size:120"`
	Origin       string    `json:"origin" gorm:"size:16"`
	CreatedAt    time.Time `json:"createdAt"`
	ShotCount    int       `json:"shotCount"`
	SegmentCount int       `json:"segmentCount"`
	DurationMs   int64     `json:"durationMs"`
	WordCount    int       `json:"wordCount"`
	PayloadJSON  string    `json:"-" gorm:"type:text"`
	Fingerprint  string    `json:"fingerprint" gorm:"size:64"`
}

type DramaRevisionResource struct {
	RevisionID string `gorm:"primaryKey;size:36"`
	ResourceID string `gorm:"primaryKey;size:36;index"`
}
