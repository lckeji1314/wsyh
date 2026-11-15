package model

import (
	"time"
)

// NovelProject 存储小说项目的基本信息和配置
type NovelProject struct {
	ID           string    `json:"id" gorm:"primaryKey;size:36"`
	UserID       string    `json:"userId" gorm:"size:36;not null;index:idx_novel_owner_updated,priority:1"`
	Name         string    `json:"name" gorm:"size:160;not null"`
	Genre        string    `json:"genre" gorm:"size:50"`
	Synopsis     string    `json:"synopsis" gorm:"type:text"`
	Status       string    `json:"status" gorm:"size:32;not null;default:'draft'"`
	SettingsJSON string    `json:"settingsJson" gorm:"type:text;not null"`
	CreatedAt    time.Time `json:"createdAt"`
	UpdatedAt    time.Time `json:"updatedAt" gorm:"index:idx_novel_owner_updated,priority:2"`
}

// NovelChapter 存储小说章节内容
type NovelChapter struct {
	ID              string    `json:"id" gorm:"primaryKey;size:36"`
	ProjectID       string    `json:"projectId" gorm:"size:36;not null;index:idx_novel_chapter_project"`
	Number          int       `json:"number" gorm:"not null;index:idx_novel_chapter_project"`
	Title           string    `json:"title" gorm:"size:200"`
	Content         string    `json:"content" gorm:"type:text"`
	Outline         string    `json:"outline" gorm:"type:text"`
	Summary         string    `json:"summary" gorm:"type:text;not null;default:''"`
	SummaryRevision int64     `json:"summaryRevision" gorm:"not null;default:0"`
	Revision        int64     `json:"revision" gorm:"not null;default:1"`
	WordCount       int       `json:"wordCount" gorm:"not null;default:0"`
	Status          string    `json:"status" gorm:"size:32;not null;default:'draft'"`
	TaskID          string    `json:"taskId" gorm:"size:36;index"`
	CreatedAt       time.Time `json:"createdAt"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

// NovelChapterCandidate keeps model output separate from the author's current manuscript.
type NovelChapterCandidate struct {
	ID                   string                  `json:"id" gorm:"primaryKey;size:36"`
	ProjectID            string                  `json:"projectId" gorm:"size:36;not null;uniqueIndex:idx_novel_candidate_request,priority:1"`
	ChapterID            string                  `json:"chapterId" gorm:"size:36;not null;index"`
	BatchID              string                  `json:"batchId,omitempty" gorm:"size:36;not null;default:'';index:idx_novel_chapter_candidate_batch,priority:1"`
	BatchIndex           int                     `json:"batchIndex" gorm:"not null;default:0;index:idx_novel_chapter_candidate_batch,priority:2"`
	TaskID               string                  `json:"taskId" gorm:"size:36;default:null;uniqueIndex"`
	RequestID            string                  `json:"requestId" gorm:"size:128;not null;uniqueIndex:idx_novel_candidate_request,priority:2"`
	RequestHash          string                  `json:"-" gorm:"size:64;not null"`
	BaseRevision         int64                   `json:"baseRevision" gorm:"not null"`
	Revision             int64                   `json:"revision" gorm:"not null;default:1"`
	Content              string                  `json:"content" gorm:"type:text"`
	WordCount            int                     `json:"wordCount" gorm:"not null;default:0"`
	Status               string                  `json:"status" gorm:"size:32;not null;default:'generating'"`
	ModelLabel           string                  `json:"modelLabel" gorm:"size:200"`
	Operation            *NovelWritingOperation  `json:"operation,omitempty" gorm:"serializer:json;type:text"`
	ReferenceSources     []NovelReferenceSource  `json:"referenceSources,omitempty" gorm:"serializer:json;type:text"`
	StorySources         []NovelStorySource      `json:"storySources,omitempty" gorm:"serializer:json;type:text"`
	Refinement           *NovelChapterRefinement `json:"refinement,omitempty" gorm:"serializer:json;type:text"`
	AdoptedRevision      int64                   `json:"adoptedRevision,omitempty"`
	TaskStatus           string                  `json:"taskStatus,omitempty" gorm:"-"`
	TaskError            string                  `json:"taskError,omitempty" gorm:"-"`
	ProviderCancelStatus string                  `json:"providerCancelStatus,omitempty" gorm:"-"`
	CreatedAt            time.Time               `json:"createdAt"`
	UpdatedAt            time.Time               `json:"updatedAt"`
}

// NovelChapterBatch freezes admission; progress is projected from its candidate tasks.
type NovelChapterBatch struct {
	ID                    string    `json:"id" gorm:"primaryKey;size:36"`
	ProjectID             string    `json:"projectId" gorm:"size:36;not null;uniqueIndex:idx_novel_chapter_batch_request,priority:1"`
	ChapterID             string    `json:"chapterId" gorm:"size:36;not null;index"`
	RequestID             string    `json:"requestId" gorm:"size:128;not null;uniqueIndex:idx_novel_chapter_batch_request,priority:2"`
	RequestHash           string    `json:"-" gorm:"size:64;not null"`
	BaseRevision          int64     `json:"baseRevision" gorm:"not null"`
	CandidateCount        int       `json:"candidateCount" gorm:"not null"`
	BudgetMicrocredits    int64     `json:"budgetMicrocredits" gorm:"not null;default:0"`
	EstimatedMicrocredits *int64    `json:"estimatedMicrocredits"`
	CreatedAt             time.Time `json:"createdAt"`
}

// NovelChapterRefinement freezes the immediate source without copying its ancestry.
type NovelChapterRefinement struct {
	SourceCandidateID string                 `json:"sourceCandidateId"`
	SourceRevision    int64                  `json:"sourceRevision"`
	BaseRevision      int64                  `json:"baseRevision"`
	ContentHash       string                 `json:"contentHash"`
	Content           string                 `json:"content"`
	Operation         *NovelWritingOperation `json:"operation,omitempty"`
	Instruction       string                 `json:"instruction"`
	ModelLabel        string                 `json:"modelLabel"`
	CreatedAt         time.Time              `json:"createdAt"`
	ReferenceSources  []NovelReferenceSource `json:"referenceSources,omitempty"`
	StorySources      []NovelStorySource     `json:"storySources,omitempty"`
}

type NovelChapterVersion struct {
	ID              string    `json:"id" gorm:"primaryKey;size:36"`
	ProjectID       string    `json:"projectId" gorm:"size:36;not null;index"`
	ChapterID       string    `json:"chapterId" gorm:"size:36;not null;uniqueIndex:idx_novel_version_revision,priority:1"`
	Revision        int64     `json:"revision" gorm:"not null;uniqueIndex:idx_novel_version_revision,priority:2"`
	Number          int       `json:"number"`
	Title           string    `json:"title" gorm:"size:200"`
	Outline         string    `json:"outline" gorm:"type:text"`
	Summary         string    `json:"summary" gorm:"type:text;not null;default:''"`
	SummaryRevision int64     `json:"summaryRevision" gorm:"not null;default:0"`
	Content         string    `json:"content" gorm:"type:text"`
	WordCount       int       `json:"wordCount"`
	Reason          string    `json:"reason" gorm:"size:40"`
	CreatedAt       time.Time `json:"createdAt"`
}

// Selection offsets use JavaScript UTF-16 code units; the service checks rune
// boundaries before mapping them to Go string byte positions.
type NovelWritingSelection struct {
	From int    `json:"from"`
	To   int    `json:"to"`
	Text string `json:"text"`
}

type NovelWritingSnippet struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Content string `json:"content"`
}

type NovelWritingContext struct {
	CurrentChapter     bool                  `json:"currentChapter"`
	PreviousChapterIDs []string              `json:"previousChapterIds"`
	SummaryChapterIDs  []string              `json:"summaryChapterIds"`
	CharacterIDs       []string              `json:"characterIds"`
	WorldFields        []string              `json:"worldFields"`
	Snippets           []NovelWritingSnippet `json:"snippets"`
	PlanNodeIDs        []string              `json:"planNodeIds,omitempty"`
	UseDraftRefs       []NovelPlanDraftRef   `json:"useDraftRefs,omitempty"`
	ReferenceRefs      []NovelReferenceRef   `json:"referenceRefs,omitempty"`
	StoryRefs          []NovelStoryRef       `json:"storyRefs,omitempty"`
}

type NovelWritingOperation struct {
	Kind            string                 `json:"kind"`
	ApplicationMode string                 `json:"applicationMode"`
	Instruction     string                 `json:"instruction"`
	Selection       *NovelWritingSelection `json:"selection,omitempty"`
	Context         NovelWritingContext    `json:"context"`
	MaxOutputTokens int                    `json:"maxOutputTokens,omitempty"`
	AuditRef        *NovelAuditRef         `json:"auditRef,omitempty"`
}

type NovelAuditRef struct {
	ReportID string `json:"reportId"`
	IssueID  string `json:"issueId"`
}
