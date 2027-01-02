package model

import "time"

// DramaQualityReport 固定到一次使用的正片区间。证据帧以资源及时间戳定位，复用已有 Take 的资源保护。
type DramaQualityReport struct {
	ID                string     `gorm:"primaryKey;size:36" json:"id"`
	UserID            string     `gorm:"size:36;not null" json:"-"`
	ProjectID         string     `gorm:"size:36;not null;index:idx_drama_qc_project_episode,priority:1" json:"-"`
	EpisodeID         string     `gorm:"size:36;not null;index:idx_drama_qc_project_episode,priority:2" json:"episodeId"`
	SegmentID         string     `gorm:"size:36;not null;uniqueIndex:uidx_drama_qc_evidence,priority:1" json:"segmentId"`
	SegmentIndex      int        `json:"segmentIndex"`
	Revision          int64      `gorm:"not null;uniqueIndex:uidx_drama_qc_evidence,priority:2" json:"revision"`
	ResourceID        string     `gorm:"size:36;not null;uniqueIndex:uidx_drama_qc_evidence,priority:3" json:"resourceId"`
	ContentDurationMs int64      `gorm:"not null;uniqueIndex:uidx_drama_qc_evidence,priority:4" json:"contentDurationMs"`
	RuleVersion       string     `gorm:"size:32;not null;uniqueIndex:uidx_drama_qc_evidence,priority:5" json:"ruleVersion"`
	Status            string     `gorm:"size:16;not null" json:"status"`
	IssuesJSON        string     `gorm:"type:text;not null" json:"-"`
	Decision          string     `gorm:"size:16" json:"decision"`
	Note              string     `gorm:"size:500" json:"note"`
	ReviewVersion     int64      `gorm:"not null" json:"reviewVersion"`
	ReviewedAt        *time.Time `json:"reviewedAt,omitempty"`
	CreatedAt         time.Time  `json:"createdAt"`
}
