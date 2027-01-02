package model

import "time"

// AgentProduction keeps the bounded planning window and control intent across
// turns. Native jobs, assets, orders and approvals keep their original owners.
type AgentProduction struct {
	ID                      string `gorm:"primaryKey;size:80;index:idx_agent_production_owner,priority:2"`
	UserID                  string `gorm:"size:36;not null;index:idx_agent_production_owner,priority:1;uniqueIndex:ux_agent_production_root,priority:1;index:idx_agent_production_conversation,priority:1"`
	RootRunID               string `gorm:"size:80;not null;uniqueIndex:ux_agent_production_root,priority:2"`
	ConversationID          string `gorm:"size:80;not null;index:idx_agent_production_conversation,priority:2"`
	BranchID                string `gorm:"size:80;not null;default:''"`
	ScopeDigest             string `gorm:"size:128;not null"`
	Kind                    string `gorm:"size:64;not null"`
	GoalJSON                string `gorm:"type:text;not null"`
	WindowJSON              string `gorm:"type:text;not null"`
	SelectedOutputBindingID string `gorm:"size:80;not null;default:''"`
	BudgetLimitMicrocredits int64  `gorm:"not null"`
	AuthorizationRevision   int64  `gorm:"not null;default:1"`
	ControlRevision         int64  `gorm:"not null;default:1"`
	PauseRequested          bool   `gorm:"not null;default:false"`
	StopRequested           bool   `gorm:"not null;default:false"`
	CreatedAt               time.Time
	UpdatedAt               time.Time
}

// AgentProductionBinding records an immutable action identity and its native
// references. It has no independent execution state or dispatch lease.
type AgentProductionBinding struct {
	ID                     string `gorm:"primaryKey;size:80;index:idx_agent_binding_page,priority:3"`
	UserID                 string `gorm:"size:36;not null;uniqueIndex:ux_agent_binding_operation,priority:1;index:idx_agent_binding_page,priority:1;index:idx_agent_binding_run,priority:1;index:idx_agent_binding_step,priority:1;index:idx_agent_binding_object,priority:1;index:idx_agent_binding_job,priority:1"`
	ProductionID           string `gorm:"size:80;not null;index:idx_agent_binding_page,priority:2;index:idx_agent_binding_step,priority:2"`
	RunID                  string `gorm:"size:80;not null;index:idx_agent_binding_run,priority:2"`
	StepID                 string `gorm:"size:64;not null;index:idx_agent_binding_step,priority:3"`
	OperationKey           string `gorm:"size:256;not null;uniqueIndex:ux_agent_binding_operation,priority:2"`
	Domain                 string `gorm:"size:64;not null;index:idx_agent_binding_object,priority:2;index:idx_agent_binding_job,priority:2"`
	Action                 string `gorm:"size:128;not null"`
	ProjectID              string `gorm:"size:128;not null;default:'';index:idx_agent_binding_object,priority:3"`
	UnitID                 string `gorm:"size:128;not null;default:''"`
	ShotID                 string `gorm:"size:128;not null;default:''"`
	ObjectID               string `gorm:"size:256;not null;default:'';index:idx_agent_binding_object,priority:4"`
	ObjectVersion          string `gorm:"size:128;not null;default:'';index:idx_agent_binding_object,priority:5"`
	InputDigest            string `gorm:"size:128;not null"`
	ApprovalID             string `gorm:"size:200;not null;default:''"`
	NativeJobID            string `gorm:"size:128;not null;default:'';index:idx_agent_binding_job,priority:3"`
	TaskID                 string `gorm:"size:80;not null;default:''"`
	OrderID                string `gorm:"size:80;not null;default:''"`
	ReceiptRef             string `gorm:"size:256;not null;default:''"`
	PayloadJSON            string `gorm:"type:text;not null"`
	PlanRevision           int
	Generation             int   `gorm:"not null;index:idx_agent_binding_step,priority:4"`
	AuthorizedMicrocredits int64 `gorm:"not null;default:0"`
	Revision               int64 `gorm:"not null;default:1"`
	CreatedAt              time.Time
	UpdatedAt              time.Time
}
