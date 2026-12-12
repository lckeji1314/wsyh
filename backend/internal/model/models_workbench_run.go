package model

import "time"

type WorkbenchRun struct {
	ID                       string    `json:"id" gorm:"primaryKey;size:36"`
	UserID                   string    `json:"-" gorm:"size:36;index;uniqueIndex:idx_workbench_run_client,priority:1"`
	ClientKey                string    `json:"-" gorm:"size:160;uniqueIndex:idx_workbench_run_client,priority:2"`
	CreateHash               string    `json:"-" gorm:"size:64"`
	ToolID                   string    `json:"toolId" gorm:"size:36;index"`
	ToolVersion              int       `json:"toolVersion"`
	DefinitionID             string    `json:"definitionId" gorm:"size:64"`
	Title                    string    `json:"title" gorm:"size:160"`
	EcommerceProjectID       string    `json:"ecommerceProjectId,omitempty" gorm:"size:36;index"`
	EcommerceProjectRevision int64     `json:"ecommerceProjectRevision,omitempty"`
	EcommerceRoundID         string    `json:"ecommerceRoundId,omitempty" gorm:"size:64"`
	CanvasID                 string    `json:"canvasId,omitempty" gorm:"size:80"`
	AgentRunID               string    `json:"agentRunId,omitempty" gorm:"size:80"`
	Revision                 int64     `json:"revision"`
	PlanVersion              int64     `json:"planVersion"`
	ApprovedPlanVersion      int64     `json:"approvedPlanVersion"`
	Status                   string    `json:"status" gorm:"size:32;index"`
	InputJSON                string    `json:"-" gorm:"type:text"`
	PlanJSON                 string    `json:"-" gorm:"type:text"`
	CreatedAt                time.Time `json:"createdAt"`
	UpdatedAt                time.Time `json:"updatedAt" gorm:"index"`
}

// Each approved attempt owns at most one ordinary task and billing reservation.
type WorkbenchRunStep struct {
	ID                     string     `json:"id" gorm:"primaryKey;size:36"`
	UserID                 string     `json:"-" gorm:"size:36;index"`
	RunID                  string     `json:"runId" gorm:"size:36;index;uniqueIndex:idx_workbench_step_client,priority:1"`
	ClientKey              string     `json:"-" gorm:"size:200;uniqueIndex:idx_workbench_step_client,priority:2"`
	RequestHash            string     `json:"-" gorm:"size:64"`
	Kind                   string     `json:"kind" gorm:"size:24"`
	ShotID                 string     `json:"shotId,omitempty" gorm:"size:64"`
	ShotHash               string     `json:"shotHash,omitempty" gorm:"size:64"`
	Pinned                 bool       `json:"-" gorm:"not null;default:false"`
	PlanVersion            int64      `json:"planVersion"`
	Status                 string     `json:"status" gorm:"size:24;index"`
	Model                  string     `json:"model" gorm:"size:160"`
	TaskID                 string     `json:"taskId,omitempty" gorm:"size:36;index"`
	RequestJSON            string     `json:"-" gorm:"type:text"`
	ResolvedHash           string     `json:"-" gorm:"size:64"`
	ResourceSignaturesJSON string     `json:"-" gorm:"type:text"`
	QuoteJSON              string     `json:"-" gorm:"type:text"`
	QuoteHash              string     `json:"-" gorm:"size:64"`
	PriceSignature         string     `json:"-" gorm:"type:text"`
	ResultJSON             string     `json:"-" gorm:"type:text"`
	Error                  string     `json:"error,omitempty" gorm:"size:1000"`
	ExpiresAt              time.Time  `json:"expiresAt"`
	ApprovedAt             *time.Time `json:"approvedAt,omitempty"`
	CreatedAt              time.Time  `json:"createdAt"`
	UpdatedAt              time.Time  `json:"updatedAt"`
}
