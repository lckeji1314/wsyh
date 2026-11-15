package model

import "time"

type NovelAuditPlanSource struct {
	NodeID   string         `json:"nodeId"`
	Revision int64          `json:"revision"`
	Kind     string         `json:"kind"`
	Title    string         `json:"title"`
	Draft    NovelPlanDraft `json:"draft"`
}

type NovelAuditCoverage struct {
	Check  string `json:"check"`
	Status string `json:"status"`
	Reason string `json:"reason"`
}

type NovelAuditEvidence struct {
	Source   string `json:"source"`
	SourceID string `json:"sourceId"`
	ItemID   string `json:"itemId,omitempty"`
	Field    string `json:"field,omitempty"`
	Quote    string `json:"quote"`
	From     int    `json:"from"`
	To       int    `json:"to"`
	Match    string `json:"match"`
}

type NovelAuditIssue struct {
	ID          string               `json:"id"`
	Check       string               `json:"check"`
	Severity    string               `json:"severity"`
	Title       string               `json:"title"`
	Description string               `json:"description"`
	Suggestion  string               `json:"suggestion"`
	Evidence    []NovelAuditEvidence `json:"evidence"`
	Status      string               `json:"status"`
	Note        string               `json:"note"`
}

type NovelAuditReport struct {
	ID                      string                 `json:"id" gorm:"primaryKey;size:36"`
	ProjectID               string                 `json:"projectId" gorm:"size:36;not null;uniqueIndex:idx_novel_audit_request,priority:1;index"`
	ChapterID               string                 `json:"chapterId" gorm:"size:36;not null;index"`
	TaskID                  string                 `json:"taskId" gorm:"size:36;default:null;uniqueIndex"`
	RequestID               string                 `json:"requestId" gorm:"size:128;not null;uniqueIndex:idx_novel_audit_request,priority:2"`
	RequestHash             string                 `json:"-" gorm:"size:64;not null"`
	SourceRevision          int64                  `json:"sourceRevision" gorm:"not null"`
	SourceCandidateID       string                 `json:"sourceCandidateId,omitempty" gorm:"size:36;not null;default:''"`
	SourceCandidateRevision int64                  `json:"sourceCandidateRevision,omitempty" gorm:"not null;default:0"`
	SourceContent           string                 `json:"-" gorm:"type:text;not null;default:''"`
	SourceContentHash       string                 `json:"sourceContentHash" gorm:"size:64;not null"`
	SourceChapterNumber     int                    `json:"sourceChapterNumber" gorm:"not null"`
	Revision                int64                  `json:"revision" gorm:"not null;default:1"`
	Status                  string                 `json:"status" gorm:"size:24;not null;default:'generating'"`
	Error                   string                 `json:"error" gorm:"type:text"`
	ModelLabel              string                 `json:"modelLabel" gorm:"size:200"`
	Checks                  []string               `json:"checks" gorm:"serializer:json;type:text"`
	PlanNodeIDs             []string               `json:"planNodeIds" gorm:"serializer:json;type:text"`
	PlanSources             []NovelAuditPlanSource `json:"planSources" gorm:"serializer:json;type:text"`
	StorySources            []NovelStorySource     `json:"storySources" gorm:"serializer:json;type:text"`
	Issues                  []NovelAuditIssue      `json:"issues" gorm:"serializer:json;type:text"`
	Coverage                []NovelAuditCoverage   `json:"coverage" gorm:"serializer:json;type:text"`
	Stale                   bool                   `json:"stale" gorm:"-"`
	StaleReasons            []string               `json:"staleReasons" gorm:"-"`
	IssueCount              int                    `json:"issueCount" gorm:"-"`
	TaskStatus              string                 `json:"taskStatus" gorm:"-"`
	ProviderCancelStatus    string                 `json:"providerCancelStatus,omitempty" gorm:"-"`
	CreatedAt               time.Time              `json:"createdAt"`
	UpdatedAt               time.Time              `json:"updatedAt"`
}
