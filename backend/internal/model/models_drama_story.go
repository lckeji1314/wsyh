package model

import "time"

// DramaStoryFact 记录同一事实的当前修订。集号和镜号只还原叙述顺序，
// 故事发生顺序另存，允许倒叙。来源消失时保留原有证据供复核。
type DramaStoryFact struct {
	ID             string    `json:"id" gorm:"size:36;primaryKey"`
	ProjectID      string    `json:"-" gorm:"size:36;index:idx_drama_story_subject,priority:1;index:idx_drama_story_episode,priority:1"`
	EpisodeID      string    `json:"episodeId" gorm:"size:36;index:idx_drama_story_episode,priority:2"`
	EpisodeNumber  int       `json:"episodeNumber"`
	ShotID         string    `json:"shotId" gorm:"size:36"`
	ShotNumber     int       `json:"shotNumber"`
	SubjectID      string    `json:"subjectId" gorm:"size:36;index:idx_drama_story_subject,priority:2"`
	SubjectName    string    `json:"subjectName" gorm:"size:120"`
	Predicate      string    `json:"predicate" gorm:"size:24"`
	Topic          string    `json:"topic" gorm:"size:100"`
	Value          string    `json:"value" gorm:"size:300"`
	StoryOrder     int       `json:"storyOrder" gorm:"index:idx_drama_story_subject,priority:3"`
	UntilOrder     int       `json:"untilOrder,omitempty"`
	Status         string    `json:"status" gorm:"size:16"`
	Origin         string    `json:"origin" gorm:"size:16"`
	Reason         string    `json:"reason" gorm:"size:200"`
	SourceHash     string    `json:"sourceHash" gorm:"size:64"`
	SourceText     string    `json:"sourceText" gorm:"type:text"`
	SourceRevision int64     `json:"sourceRevision"`
	Revision       int64     `json:"revision"`
	UpdatedAt      time.Time `json:"updatedAt"`
}

// 每次确认、修正、撤回都追加不可变版本，与当前记录一起提交。
type DramaStoryFactVersion struct {
	ProjectID   string `gorm:"size:36;primaryKey"`
	FactID      string `gorm:"size:36;primaryKey"`
	Revision    int64  `gorm:"primaryKey;autoIncrement:false"`
	PayloadJSON string `gorm:"type:text;not null"`
	CreatedAt   time.Time
}
