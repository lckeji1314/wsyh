package model

import "time"

// A workflow advances only at durable task and author-decision boundaries.
type NovelWorkflow struct {
	ID                    string           `json:"id" gorm:"primaryKey;size:36"`
	UserID                string           `json:"-" gorm:"size:36;not null;index"`
	ProjectID             string           `json:"projectId" gorm:"size:36;not null;uniqueIndex:idx_novel_workflow_request,priority:1;index"`
	RequestID             string           `json:"requestId" gorm:"size:128;not null;uniqueIndex:idx_novel_workflow_request,priority:2"`
	RequestHash           string           `json:"-" gorm:"size:64;not null"`
	Revision              int64            `json:"revision" gorm:"not null;default:1"`
	Status                string           `json:"status" gorm:"size:32;not null;index"`
	Phase                 string           `json:"phase" gorm:"size:32;not null"`
	ChapterIDs            []string         `json:"chapterIds" gorm:"serializer:json;type:text"`
	ChapterRevisions      map[string]int64 `json:"-" gorm:"serializer:json;type:text"`
	ChapterNumbers        map[string]int   `json:"-" gorm:"serializer:json;type:text"`
	CurrentIndex          int              `json:"currentIndex"`
	ChapterID             string           `json:"chapterId" gorm:"size:36"`
	CurrentTaskID         string           `json:"currentTaskId,omitempty" gorm:"size:36;index"`
	CandidateID           string           `json:"candidateId,omitempty" gorm:"size:36"`
	ReportID              string           `json:"reportId,omitempty" gorm:"size:36"`
	AnalysisID            string           `json:"analysisId,omitempty" gorm:"size:36"`
	AdoptedRevision       int64            `json:"adoptedRevision,omitempty"`
	AcceptedAuditRevision int64            `json:"-"`
	PreviousStoryRef      *NovelStoryRef   `json:"-" gorm:"serializer:json;type:text"`
	UseCurrent            bool             `json:"useCurrent"`
	StopAfter             string           `json:"stopAfter" gorm:"size:24"`
	PauseRequested        bool             `json:"pauseRequested"`
	BudgetMicrocredits    int64            `json:"budgetMicrocredits"`
	OptionsJSON           string           `json:"-" gorm:"type:text;not null"`
	EncryptedConfig       string           `json:"-" gorm:"type:text;not null"`
	SourceHash            string           `json:"-" gorm:"size:64"`
	CatalogHash           string           `json:"-" gorm:"size:64"`
	Reason                string           `json:"reason,omitempty" gorm:"size:80"`
	Message               string           `json:"message,omitempty" gorm:"size:1000"`
	CreatedAt             time.Time        `json:"createdAt"`
	UpdatedAt             time.Time        `json:"updatedAt"`
}

type NovelWorkflowStep struct {
	ID                      string    `json:"id" gorm:"primaryKey;size:36"`
	WorkflowID              string    `json:"workflowId" gorm:"size:36;not null;uniqueIndex:idx_novel_workflow_step,priority:1;index"`
	ProjectID               string    `json:"projectId" gorm:"size:36;not null;index"`
	ChapterID               string    `json:"chapterId" gorm:"size:36;not null;uniqueIndex:idx_novel_workflow_step,priority:2"`
	Phase                   string    `json:"phase" gorm:"size:32;not null;uniqueIndex:idx_novel_workflow_step,priority:3"`
	Attempt                 int       `json:"attempt" gorm:"not null;uniqueIndex:idx_novel_workflow_step,priority:4"`
	Status                  string    `json:"status" gorm:"size:24;not null"`
	TaskID                  string    `json:"taskId" gorm:"size:36;not null;uniqueIndex"`
	CandidateID             string    `json:"candidateId,omitempty" gorm:"size:36"`
	ReportID                string    `json:"reportId,omitempty" gorm:"size:36"`
	AnalysisID              string    `json:"analysisId,omitempty" gorm:"size:36"`
	SourceRevision          int64     `json:"sourceRevision"`
	SourceHash              string    `json:"-" gorm:"size:64"`
	EstimatedMicrocredits   int64     `json:"estimatedMicrocredits"`
	ChargeLimitMicrocredits int64     `json:"chargeLimitMicrocredits"`
	Error                   string    `json:"error,omitempty" gorm:"size:1000"`
	CreatedAt               time.Time `json:"createdAt"`
	UpdatedAt               time.Time `json:"updatedAt"`
}
