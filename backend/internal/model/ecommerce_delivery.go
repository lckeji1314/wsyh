package model

import "time"

const EcommerceBatchQuoteTTL = 15 * time.Minute

// EcommerceDeliverable links a saved layout to the exact source output. Switching
// the adopted version only changes the selection, never a task's original result.
type EcommerceDeliverable struct {
	SelectionID       string    `json:"-" gorm:"size:64;index;not null;default:''"`
	OperationID       string    `json:"operationId,omitempty" gorm:"size:80;index;not null;default:''"`
	RoundID           string    `json:"roundId" gorm:"-"`
	ImageID           string    `json:"imageId" gorm:"-"`
	OutputIndex       int       `json:"outputIndex" gorm:"-"`
	SelectionRevision int64     `json:"selectionRevision" gorm:"-"`
	ID                string    `json:"id" gorm:"primaryKey;size:36"`
	UserID            string    `json:"-" gorm:"size:36;not null;index:idx_ecommerce_delivery_owner,priority:1;index:idx_ecommerce_delivery_asset,priority:1"`
	ProjectID         string    `json:"projectId" gorm:"size:36;not null;index:idx_ecommerce_delivery_owner,priority:2"`
	TaskID            string    `json:"taskId" gorm:"size:64;not null;uniqueIndex:idx_ecommerce_delivery_version,priority:1"`
	SourceResourceID  string    `json:"sourceResourceId" gorm:"size:80;not null;index"`
	ResourceID        string    `json:"resourceId" gorm:"size:80;not null;index"`
	AssetID           string    `json:"assetId" gorm:"size:80;not null;index:idx_ecommerce_delivery_asset,priority:2"`
	LayoutJSON        string    `json:"-" gorm:"type:text;not null"`
	Version           int64     `json:"version" gorm:"not null;uniqueIndex:idx_ecommerce_delivery_version,priority:2"`
	Adopted           bool      `json:"adopted" gorm:"not null"`
	CreatedAt         time.Time `json:"createdAt"`
}

// EcommerceBatchResource protects a reference before the first task is queued.
type EcommerceBatchResource struct {
	BatchID    string `gorm:"primaryKey;size:64"`
	ProjectID  string `gorm:"primaryKey;size:36"`
	ResourceID string `gorm:"primaryKey;size:80;index:idx_ecommerce_batch_resource,priority:2"`
	UserID     string `gorm:"size:36;not null;index:idx_ecommerce_batch_resource,priority:1"`
}

// EcommerceDeliverySelection protects the current choice for a single product
// image instance, including when an earlier task is reused in another round.
type EcommerceDeliverySelection struct {
	ID               string `gorm:"primaryKey;size:64"`
	UserID           string `gorm:"not null;size:36;uniqueIndex:idx_ecommerce_delivery_target,priority:1"`
	ProjectID        string `gorm:"not null;size:36;uniqueIndex:idx_ecommerce_delivery_target,priority:2"`
	RoundID          string `gorm:"not null;size:64;uniqueIndex:idx_ecommerce_delivery_target,priority:3"`
	ImageID          string `gorm:"not null;size:256;uniqueIndex:idx_ecommerce_delivery_target,priority:4"`
	TaskID           string `gorm:"not null;size:64;uniqueIndex:idx_ecommerce_delivery_target,priority:5;index"`
	OutputIndex      int    `gorm:"not null;uniqueIndex:idx_ecommerce_delivery_target,priority:6"`
	SourceResourceID string `gorm:"not null;size:80;uniqueIndex:idx_ecommerce_delivery_target,priority:7"`
	RouteRun         int    `gorm:"not null;uniqueIndex:idx_ecommerce_delivery_target,priority:8"`
	Revision         int64  `gorm:"not null"`
	SelectedID       string `gorm:"not null;size:36"`
	UpdatedAt        time.Time
}
