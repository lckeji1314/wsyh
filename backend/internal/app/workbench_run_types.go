package app

import (
	"time"
	"yingce/backend/internal/model"
	"yingce/backend/internal/workbench"
)

type WorkbenchShot struct {
	ID                    string   `json:"id"`
	Title                 string   `json:"title"`
	VisualPrompt          string   `json:"visualPrompt"`
	SourceObservation     string   `json:"sourceObservation,omitempty"`
	ImageGenerationPrompt string   `json:"imageGenerationPrompt,omitempty"`
	VideoMotionPrompt     string   `json:"videoMotionPrompt,omitempty"`
	Camera                string   `json:"camera,omitempty"`
	ShotSize              string   `json:"shotSize,omitempty"`
	LightingAndAtmosphere string   `json:"lightingAndAtmosphere,omitempty"`
	PerformanceBlocking   string   `json:"performanceBlocking,omitempty"`
	Motion                string   `json:"motion,omitempty"`
	TimeBeats             string   `json:"timeBeats,omitempty"`
	ContinuityOut         string   `json:"continuityOut,omitempty"`
	NegativePrompt        string   `json:"negativePrompt,omitempty"`
	ContinuityFromShotID  string   `json:"continuityFromShotId,omitempty"`
	Narration             string   `json:"narration"`
	DurationSeconds       int      `json:"durationSeconds"`
	ReferenceResourceIDs  []string `json:"referenceResourceIds"`
	VideoReferenceMode    string   `json:"videoReferenceMode,omitempty"`
	SourceResourceID      string   `json:"sourceResourceId,omitempty"`
	SourceStartMs         int64    `json:"sourceStartMs,omitempty"`
	SourceEndMs           int64    `json:"sourceEndMs,omitempty"`
	KeyframeMs            *int64   `json:"keyframeMs,omitempty"`
}
type WorkbenchRunPlan struct {
	Title string          `json:"title"`
	Shots []WorkbenchShot `json:"shots"`
}
type WorkbenchRunInput struct {
	ProductContext       *EcommerceVideoContext `json:"productContext,omitempty"`
	Prompt               string                 `json:"prompt"`
	ReferenceResourceIDs []string               `json:"referenceResourceIds"`
	ReferenceAspects     []string               `json:"referenceAspects"`
}
type CreateWorkbenchRunRequest struct {
	ClientKey string `json:"clientKey"`
	ToolID    string `json:"toolId"`
	Title     string `json:"title"`
	WorkbenchRunInput
	EcommerceProjectID       string `json:"ecommerceProjectId,omitempty"`
	EcommerceProjectRevision int64  `json:"ecommerceProjectRevision,omitempty"`
	EcommerceRoundID         string `json:"ecommerceRoundId,omitempty"`
}
type WorkbenchRunRevisionRequest struct {
	Revision int64 `json:"revision"`
}
type WorkbenchRunPlanRequest struct {
	Revision int64            `json:"revision"`
	Plan     WorkbenchRunPlan `json:"plan"`
}
type PrepareWorkbenchRunStepsRequest struct {
	Revision  int64             `json:"revision"`
	ClientKey string            `json:"clientKey"`
	Kind      string            `json:"kind"`
	ShotIDs   []string          `json:"shotIds,omitempty"`
	Request   CreateTaskRequest `json:"request"`
}
type WorkbenchStepQuote struct {
	AmountMicrocredits int64     `json:"amountMicrocredits"`
	BillingMode        string    `json:"billingMode"`
	Estimated          bool      `json:"estimated"`
	ExpiresAt          time.Time `json:"expiresAt"`
}
type WorkbenchRunView struct {
	model.WorkbenchRun
	Input WorkbenchRunInput `json:"input"`
	Plan  WorkbenchRunPlan  `json:"plan"`
}
type WorkbenchRunStepView struct {
	model.WorkbenchRunStep
	Reusable            bool               `json:"reusable"`
	Applicable          bool               `json:"applicable"`
	Adopted             bool               `json:"adopted"`
	SettledMicrocredits *int64             `json:"settledMicrocredits,omitempty"`
	Quote               WorkbenchStepQuote `json:"quote"`
	Result              map[string]any     `json:"result,omitempty"`
}
type WorkbenchRunDetail struct {
	Run   WorkbenchRunView       `json:"run"`
	Steps []WorkbenchRunStepView `json:"steps"`
}
type WorkbenchDefinition struct {
	NarrationRequirements workbench.CapabilityRequirements `json:"narrationRequirements"`
	ID                    string                           `json:"id"`
	ExecutionMode         string                           `json:"executionMode"`
	Label                 string                           `json:"label"`
	Description           string                           `json:"description"`
	Version               int                              `json:"version"`
	Available             bool                             `json:"available"`
	UnavailableReason     string                           `json:"unavailableReason,omitempty"`
	RenderIssue           string                           `json:"renderIssue,omitempty"`
}
