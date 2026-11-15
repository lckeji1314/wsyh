package model

import "time"

type NovelPlanDraft struct {
	Title         string              `json:"title"`
	Fields        map[string]string   `json:"fields"`
	ParentID      string              `json:"parentId"`
	ReferenceIDs  []string            `json:"referenceIds"`
	ReferenceRefs []NovelReferenceRef `json:"referenceRefs,omitempty"`
	ChapterID     string              `json:"chapterId"`
	Strategy      string              `json:"strategy"`
	Instruction   string              `json:"instruction"`
}

type NovelPlanReference struct {
	NodeID     string `json:"nodeId"`
	Revision   int64  `json:"revision"`
	Source     string `json:"source"`
	Title      string `json:"title,omitempty"`
	Characters int    `json:"characters,omitempty"`
}

type NovelPlanDraftRef struct {
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
}

type NovelPlanIssue struct {
	NodeID            string `json:"nodeId"`
	Title             string `json:"title"`
	Revision          int64  `json:"revision"`
	ConfirmedRevision int64  `json:"confirmedRevision"`
	Reason            string `json:"reason"`
}

type NovelPlanNode struct {
	ID                    string               `json:"id" gorm:"primaryKey;size:36"`
	ProjectID             string               `json:"projectId" gorm:"size:36;not null;index"`
	Kind                  string               `json:"kind" gorm:"size:32;not null"`
	Revision              int64                `json:"revision" gorm:"not null;default:1"`
	ConfirmedRevision     int64                `json:"confirmedRevision" gorm:"not null;default:0"`
	Draft                 NovelPlanDraft       `json:"draft" gorm:"serializer:json;type:text;not null"`
	Confirmed             *NovelPlanDraft      `json:"confirmed" gorm:"serializer:json;type:text"`
	UpstreamRefs          []NovelPlanReference `json:"upstreamRefs" gorm:"serializer:json;type:text"`
	ConfirmedUpstreamRefs []NovelPlanReference `json:"confirmedUpstreamRefs" gorm:"serializer:json;type:text"`
	Issues                []NovelPlanIssue     `json:"issues" gorm:"-"`
	CreatedAt             time.Time            `json:"createdAt"`
	UpdatedAt             time.Time            `json:"updatedAt"`
}

type NovelPlanVersion struct {
	ID           string               `json:"id" gorm:"primaryKey;size:36"`
	ProjectID    string               `json:"projectId" gorm:"size:36;not null;index"`
	NodeID       string               `json:"nodeId" gorm:"size:36;not null;uniqueIndex:idx_novel_plan_version,priority:1"`
	Revision     int64                `json:"revision" gorm:"not null;uniqueIndex:idx_novel_plan_version,priority:2"`
	Draft        NovelPlanDraft       `json:"draft" gorm:"serializer:json;type:text;not null"`
	UpstreamRefs []NovelPlanReference `json:"upstreamRefs" gorm:"serializer:json;type:text"`
	Reason       string               `json:"reason" gorm:"size:32"`
	CreatedAt    time.Time            `json:"createdAt"`
}

type NovelPlanCandidate struct {
	ID                   string                 `json:"id" gorm:"primaryKey;size:36"`
	ProjectID            string                 `json:"projectId" gorm:"size:36;not null;uniqueIndex:idx_novel_plan_request,priority:1"`
	NodeID               string                 `json:"nodeId" gorm:"size:36;not null;index"`
	TaskID               string                 `json:"taskId" gorm:"size:36;default:null;uniqueIndex"`
	RequestID            string                 `json:"requestId" gorm:"size:128;not null;uniqueIndex:idx_novel_plan_request,priority:2"`
	RequestHash          string                 `json:"-" gorm:"size:64;not null"`
	BatchID              string                 `json:"batchId,omitempty" gorm:"size:36;index:idx_novel_plan_batch_member,priority:1"`
	BatchIndex           int                    `json:"batchIndex" gorm:"not null;default:0;index:idx_novel_plan_batch_member,priority:2"`
	BaseRevision         int64                  `json:"baseRevision" gorm:"not null"`
	Revision             int64                  `json:"revision" gorm:"not null;default:1"`
	Title                string                 `json:"title" gorm:"size:200"`
	Fields               map[string]string      `json:"fields" gorm:"serializer:json;type:text"`
	Scope                []string               `json:"scope" gorm:"serializer:json;type:text"`
	UpstreamRefs         []NovelPlanReference   `json:"upstreamRefs" gorm:"serializer:json;type:text"`
	Status               string                 `json:"status" gorm:"size:32;not null;default:'generating'"`
	Error                string                 `json:"error" gorm:"type:text"`
	ModelLabel           string                 `json:"modelLabel" gorm:"size:200"`
	TaskStatus           string                 `json:"taskStatus,omitempty" gorm:"-"`
	TaskError            string                 `json:"taskError,omitempty" gorm:"-"`
	ProviderCancelStatus string                 `json:"providerCancelStatus,omitempty" gorm:"-"`
	ReferenceSources     []NovelReferenceSource `json:"referenceSources,omitempty" gorm:"serializer:json;type:text"`
	Refinement           *NovelPlanRefinement   `json:"refinement,omitempty" gorm:"serializer:json;type:text"`
	CreatedAt            time.Time              `json:"createdAt"`
	UpdatedAt            time.Time              `json:"updatedAt"`
}

// NovelPlanBatch is the immutable admission receipt; task state stays on its candidates.
type NovelPlanBatch struct {
	ID                    string    `json:"id" gorm:"primaryKey;size:36"`
	ProjectID             string    `json:"projectId" gorm:"size:36;not null;uniqueIndex:idx_novel_plan_batch_request,priority:1"`
	NodeID                string    `json:"nodeId" gorm:"size:36;not null;index"`
	RequestID             string    `json:"requestId" gorm:"size:128;not null;uniqueIndex:idx_novel_plan_batch_request,priority:2"`
	RequestHash           string    `json:"-" gorm:"size:64;not null"`
	BaseRevision          int64     `json:"baseRevision" gorm:"not null"`
	CandidateCount        int       `json:"candidateCount" gorm:"not null"`
	BudgetMicrocredits    int64     `json:"budgetMicrocredits" gorm:"not null;default:0"`
	EstimatedMicrocredits *int64    `json:"estimatedMicrocredits"`
	CreatedAt             time.Time `json:"createdAt"`
}

type NovelPlanRefinement struct {
	SourceCandidateID string                 `json:"sourceCandidateId"`
	SourceRevision    int64                  `json:"sourceRevision"`
	BaseRevision      int64                  `json:"baseRevision"`
	ContentHash       string                 `json:"contentHash"`
	Title             string                 `json:"title"`
	Fields            map[string]string      `json:"fields"`
	Scope             []string               `json:"scope"`
	Instruction       string                 `json:"instruction"`
	ModelLabel        string                 `json:"modelLabel"`
	CreatedAt         time.Time              `json:"createdAt"`
	UpstreamRefs      []NovelPlanReference   `json:"upstreamRefs"`
	ReferenceSources  []NovelReferenceSource `json:"referenceSources,omitempty"`
}
