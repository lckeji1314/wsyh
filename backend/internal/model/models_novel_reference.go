package model

import "time"

type NovelReferenceBook struct {
	ID           string    `json:"id" gorm:"primaryKey;size:36"`
	ProjectID    string    `json:"projectId" gorm:"size:36;not null;uniqueIndex:idx_novel_reference_import,priority:1"`
	RequestID    string    `json:"-" gorm:"size:128;not null;uniqueIndex:idx_novel_reference_import,priority:2"`
	RequestHash  string    `json:"-" gorm:"size:64;not null"`
	Title        string    `json:"title" gorm:"size:200;not null"`
	FileName     string    `json:"fileName" gorm:"size:240"`
	Revision     int64     `json:"revision" gorm:"not null;default:1"`
	ChapterCount int       `json:"chapterCount"`
	CreatedAt    time.Time `json:"createdAt"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

// Imported source chapters are immutable. Their numbers retain the file's ordinals.
type NovelReferenceChapter struct {
	ID          string `json:"id" gorm:"primaryKey;size:36"`
	ProjectID   string `json:"-" gorm:"size:36;not null;index"`
	BookID      string `json:"bookId" gorm:"size:36;not null;uniqueIndex:idx_novel_reference_chapter,priority:1"`
	Number      int    `json:"number" gorm:"not null;uniqueIndex:idx_novel_reference_chapter,priority:2"`
	Title       string `json:"title" gorm:"size:200"`
	Content     string `json:"content,omitempty" gorm:"type:text;not null"`
	ContentHash string `json:"contentHash" gorm:"size:64;not null"`
	Revision    int64  `json:"revision" gorm:"not null;default:1"`
	WordCount   int    `json:"wordCount"`
}

type NovelReferenceRun struct {
	ID                    string    `json:"id" gorm:"primaryKey;size:36"`
	ProjectID             string    `json:"-" gorm:"size:36;not null;uniqueIndex:idx_novel_reference_run_request,priority:1"`
	BookID                string    `json:"bookId" gorm:"size:36;not null;index"`
	RequestID             string    `json:"-" gorm:"size:128;not null;uniqueIndex:idx_novel_reference_run_request,priority:2"`
	RequestHash           string    `json:"-" gorm:"size:64;not null"`
	ChapterIDs            []string  `json:"chapterIds" gorm:"serializer:json;type:text"`
	Kinds                 []string  `json:"kinds" gorm:"serializer:json;type:text"`
	TaskIDs               []string  `json:"taskIds" gorm:"serializer:json;type:text"`
	Mode                  string    `json:"mode" gorm:"size:24"`
	Stage                 string    `json:"stage" gorm:"size:24;not null;default:'chapter'"`
	BudgetMicrocredits    int64     `json:"budgetMicrocredits"`
	EstimatedMicrocredits *int64    `json:"estimatedMicrocredits"`
	Status                string    `json:"status" gorm:"-"`
	Total                 int       `json:"total" gorm:"-"`
	Completed             int       `json:"completed" gorm:"-"`
	Failed                int       `json:"failed" gorm:"-"`
	Cancelled             int       `json:"cancelled" gorm:"-"`
	CreatedAt             time.Time `json:"createdAt"`
	UpdatedAt             time.Time `json:"updatedAt"`
}

type NovelReferenceEvidence struct {
	ChapterID string `json:"chapterId,omitempty"`
	Quote     string `json:"quote"`
	Note      string `json:"note"`
	Match     string `json:"match"`
}

type NovelReferenceInputRef struct {
	EntryID  string `json:"entryId"`
	Revision int64  `json:"revision"`
}

type NovelReferenceCoverage struct {
	Mode            string `json:"mode"`
	InputCharacters int    `json:"inputCharacters"`
	TotalCharacters int    `json:"totalCharacters"`
}

type NovelReferenceEntry struct {
	ID               string                   `json:"id" gorm:"primaryKey;size:36"`
	ProjectID        string                   `json:"projectId" gorm:"size:36;not null;index"`
	BookID           string                   `json:"bookId" gorm:"size:36;not null;index"`
	ChapterID        string                   `json:"chapterId" gorm:"size:36;not null;index"`
	ChapterNumber    int                      `json:"chapterNumber"`
	ChapterIDs       []string                 `json:"chapterIds" gorm:"serializer:json;type:text"`
	InputRefs        []NovelReferenceInputRef `json:"inputRefs" gorm:"serializer:json;type:text"`
	Stale            bool                     `json:"stale" gorm:"-"`
	RunID            string                   `json:"runId" gorm:"size:36;not null;index"`
	TaskID           string                   `json:"taskId" gorm:"size:36;default:null;uniqueIndex:idx_novel_reference_task_kind,priority:1"`
	Kind             string                   `json:"kind" gorm:"size:24;not null;uniqueIndex:idx_novel_reference_task_kind,priority:2"`
	Title            string                   `json:"title" gorm:"size:200"`
	Fields           map[string]string        `json:"fields" gorm:"serializer:json;type:text"`
	Evidence         []NovelReferenceEvidence `json:"evidence" gorm:"serializer:json;type:text"`
	Revision         int64                    `json:"revision" gorm:"not null;default:1"`
	ReviewedRevision int64                    `json:"reviewedRevision" gorm:"not null;default:0"`
	SourceRevision   int64                    `json:"sourceRevision"`
	SourceHash       string                   `json:"sourceHash" gorm:"size:64"`
	Coverage         NovelReferenceCoverage   `json:"coverage" gorm:"serializer:json;type:text"`
	Status           string                   `json:"status" gorm:"size:24;not null;default:'generating'"`
	Error            string                   `json:"error" gorm:"type:text"`
	ModelLabel       string                   `json:"modelLabel" gorm:"size:200"`
	CreatedAt        time.Time                `json:"createdAt"`
	UpdatedAt        time.Time                `json:"updatedAt"`
}

type NovelReferenceEntryVersion struct {
	ID               string                   `json:"id" gorm:"primaryKey;size:36"`
	ProjectID        string                   `json:"-" gorm:"size:36;not null;index"`
	EntryID          string                   `json:"entryId" gorm:"size:36;not null;uniqueIndex:idx_novel_reference_entry_version,priority:1"`
	Revision         int64                    `json:"revision" gorm:"not null;uniqueIndex:idx_novel_reference_entry_version,priority:2"`
	Title            string                   `json:"title" gorm:"size:200"`
	Fields           map[string]string        `json:"fields" gorm:"serializer:json;type:text"`
	Evidence         []NovelReferenceEvidence `json:"evidence" gorm:"serializer:json;type:text"`
	ReviewedRevision int64                    `json:"reviewedRevision"`
	ChapterIDs       []string                 `json:"chapterIds" gorm:"serializer:json;type:text"`
	InputRefs        []NovelReferenceInputRef `json:"inputRefs" gorm:"serializer:json;type:text"`
	CreatedAt        time.Time                `json:"createdAt"`
}

type NovelReferenceRef struct {
	EntryID  string `json:"entryId"`
	Revision int64  `json:"revision"`
	Mode     string `json:"mode"`
	Purpose  string `json:"purpose,omitempty"`
}

// Frozen sources deliberately exclude original excerpts and analysis evidence.
type NovelReferenceSource struct {
	TargetKind     string                   `json:"targetKind,omitempty"`
	EntryID        string                   `json:"entryId"`
	Revision       int64                    `json:"revision"`
	Mode           string                   `json:"mode"`
	Kind           string                   `json:"kind"`
	Purpose        string                   `json:"purpose,omitempty"`
	ChapterIDs     []string                 `json:"chapterIds"`
	InputRefs      []NovelReferenceInputRef `json:"inputRefs"`
	BookID         string                   `json:"bookId"`
	BookTitle      string                   `json:"bookTitle"`
	ChapterID      string                   `json:"chapterId"`
	ChapterNumber  int                      `json:"chapterNumber"`
	SourceRevision int64                    `json:"sourceRevision"`
	SourceHash     string                   `json:"sourceHash"`
	Title          string                   `json:"title"`
	Fields         map[string]string        `json:"fields"`
}
