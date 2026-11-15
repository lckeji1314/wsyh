package model

import "time"

type NovelStoryEvidence struct {
	Quote string `json:"quote"`
	From  int    `json:"from"`
	To    int    `json:"to"`
	Match string `json:"match"`
}

type NovelStoryItem struct {
	ID       string               `json:"id"`
	Category string               `json:"category"`
	Title    string               `json:"title"`
	Content  string               `json:"content"`
	Basis    string               `json:"basis"`
	Origin   string               `json:"origin"`
	Evidence []NovelStoryEvidence `json:"evidence"`
}

type NovelStoryAnalysis struct {
	ID                   string           `json:"id" gorm:"primaryKey;size:36"`
	ProjectID            string           `json:"projectId" gorm:"size:36;not null;uniqueIndex:idx_novel_story_request,priority:1;index"`
	ChapterID            string           `json:"chapterId" gorm:"size:36;not null;index"`
	TaskID               string           `json:"taskId" gorm:"size:36;default:null;uniqueIndex"`
	RequestID            string           `json:"requestId" gorm:"size:128;not null;uniqueIndex:idx_novel_story_request,priority:2"`
	RequestHash          string           `json:"-" gorm:"size:64;not null"`
	SourceRevision       int64            `json:"sourceRevision" gorm:"not null"`
	SourceContentHash    string           `json:"sourceContentHash" gorm:"size:64;not null"`
	Revision             int64            `json:"revision" gorm:"not null;default:1"`
	ReviewedRevision     int64            `json:"reviewedRevision" gorm:"not null;default:0"`
	Status               string           `json:"status" gorm:"size:24;not null;default:'generating'"`
	Error                string           `json:"error" gorm:"type:text"`
	ModelLabel           string           `json:"modelLabel" gorm:"size:200"`
	Items                []NovelStoryItem `json:"items" gorm:"serializer:json;type:text"`
	Stale                bool             `json:"stale" gorm:"-"`
	ItemCount            int              `json:"itemCount" gorm:"-"`
	ChapterNumber        int              `json:"chapterNumber" gorm:"-"`
	ChapterTitle         string           `json:"chapterTitle" gorm:"-"`
	TaskStatus           string           `json:"taskStatus" gorm:"-"`
	ProviderCancelStatus string           `json:"providerCancelStatus,omitempty" gorm:"-"`
	CreatedAt            time.Time        `json:"createdAt"`
	UpdatedAt            time.Time        `json:"updatedAt"`
}

type NovelStoryAnalysisVersion struct {
	ID               string           `json:"id" gorm:"primaryKey;size:36"`
	ProjectID        string           `json:"-" gorm:"size:36;not null;index"`
	AnalysisID       string           `json:"analysisId" gorm:"size:36;not null;uniqueIndex:idx_novel_story_version,priority:1"`
	Revision         int64            `json:"revision" gorm:"not null;uniqueIndex:idx_novel_story_version,priority:2"`
	ReviewedRevision int64            `json:"reviewedRevision"`
	Items            []NovelStoryItem `json:"items" gorm:"serializer:json;type:text"`
	CreatedAt        time.Time        `json:"createdAt"`
}

type NovelStoryRef struct {
	AnalysisID string `json:"analysisId"`
	Revision   int64  `json:"revision"`
}

type NovelStorySource struct {
	AnalysisID        string           `json:"analysisId"`
	Revision          int64            `json:"revision"`
	ChapterID         string           `json:"chapterId"`
	ChapterNumber     int              `json:"chapterNumber"`
	ChapterTitle      string           `json:"chapterTitle"`
	SourceRevision    int64            `json:"sourceRevision"`
	SourceContentHash string           `json:"sourceContentHash"`
	Items             []NovelStoryItem `json:"items"`
}
