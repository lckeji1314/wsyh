package app

import (
	"time"
	"yingce/backend/internal/model"
)

type NovelWorkflowRequest struct {
	RequestID          string                    `json:"requestId"`
	ChapterIDs         []string                  `json:"chapterIds"`
	Model              NovelModelChoice          `json:"model"`
	Config             map[string]any            `json:"config,omitempty"`
	BudgetMicrocredits int64                     `json:"budgetMicrocredits"`
	MaxOutputTokens    int                       `json:"maxOutputTokens"`
	Checks             []string                  `json:"checks"`
	WritingContext     model.NovelWritingContext `json:"writingContext"`
	Instruction        string                    `json:"instruction"`
	StopAfter          string                    `json:"stopAfter"`
	PreviewToken       string                    `json:"previewToken,omitempty"`
}

type NovelWorkflowControlRequest struct {
	Revision           int64  `json:"revision"`
	Action             string `json:"action"`
	PreviewToken       string `json:"previewToken,omitempty"`
	BudgetMicrocredits *int64 `json:"budgetMicrocredits,omitempty"`
}

type NovelWorkflowPreview struct {
	PreviewToken       string                     `json:"previewToken"`
	ExpiresAt          time.Time                  `json:"expiresAt"`
	ChapterCount       int                        `json:"chapterCount"`
	TaskCount          int                        `json:"taskCount"`
	FirstChapterID     string                     `json:"firstChapterId"`
	Preview            NovelWritingPreview        `json:"preview"`
	BudgetMicrocredits int64                      `json:"budgetMicrocredits"`
	ContextPolicy      string                     `json:"contextPolicy"`
	AuditCoverage      []model.NovelAuditCoverage `json:"auditCoverage"`
	HighIssueCount     int                        `json:"highIssueCount"`
}

type NovelWorkflowView struct {
	Workflow              *model.NovelWorkflow      `json:"workflow"`
	Steps                 []model.NovelWorkflowStep `json:"steps"`
	Model                 NovelModelChoice          `json:"model"`
	MaxOutputTokens       int                       `json:"maxOutputTokens"`
	Checks                []string                  `json:"checks"`
	Instruction           string                    `json:"instruction"`
	WritingContext        model.NovelWritingContext `json:"writingContext"`
	SpentMicrocredits     int64                     `json:"spentMicrocredits"`
	HeldMicrocredits      int64                     `json:"heldMicrocredits"`
	FrozenMicrocredits    int64                     `json:"frozenMicrocredits"`
	RemainingMicrocredits int64                     `json:"remainingMicrocredits"`
	ProviderCancelStatus  string                    `json:"providerCancelStatus,omitempty"`
}

type novelWorkflowApproval struct {
	Version      int       `json:"version"`
	UserID       string    `json:"userId"`
	ProjectID    string    `json:"projectId"`
	WorkflowID   string    `json:"workflowId"`
	Revision     int64     `json:"revision"`
	Action       string    `json:"action"`
	RequestHash  string    `json:"requestHash"`
	MaterialHash string    `json:"materialHash"`
	CatalogHash  string    `json:"catalogHash"`
	SourceHash   string    `json:"sourceHash"`
	ExpiresAt    time.Time `json:"expiresAt"`
}
