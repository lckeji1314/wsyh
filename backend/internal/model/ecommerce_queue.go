package model

import "time"

// EcommerceQueue stores only a confirmed spending ceiling and durable submission
// progress. Existing task and billing rows remain the source of truth.
type EcommerceQueue struct {
	ID                    string               `json:"id" gorm:"primaryKey;size:36"`
	UserID                string               `json:"-" gorm:"size:36;not null;uniqueIndex:idx_ecommerce_queue_operation,priority:1;index:idx_ecommerce_queue_owner,priority:1"`
	KeyHash               string               `json:"-" gorm:"size:64;not null;uniqueIndex:idx_ecommerce_queue_operation,priority:2"`
	InputHash             string               `json:"-" gorm:"size:64;not null;index"`
	Name                  string               `json:"name" gorm:"size:160;not null"`
	Kind                  string               `json:"kind" gorm:"size:16;not null"`
	Status                string               `json:"status" gorm:"size:32;not null;index:idx_ecommerce_queue_due,priority:1"`
	Message               string               `json:"message" gorm:"type:text;not null"`
	Version               int64                `json:"version" gorm:"not null"`
	MaxChargeMicrocredits int64                `json:"maxChargeMicrocredits" gorm:"not null"`
	UsedMicrocredits      int64                `json:"usedMicrocredits" gorm:"not null"`
	ExpiresAt             time.Time            `json:"expiresAt" gorm:"not null"`
	LeaseID               string               `json:"-" gorm:"size:64;not null"`
	LeaseUntil            time.Time            `json:"-"`
	NextRunAt             time.Time            `json:"-" gorm:"index:idx_ecommerce_queue_due,priority:2"`
	CreatedAt             time.Time            `json:"createdAt"`
	UpdatedAt             time.Time            `json:"updatedAt" gorm:"index:idx_ecommerce_queue_owner,priority:2"`
	Items                 []EcommerceQueueItem `json:"items,omitempty" gorm:"-"`
}

type EcommerceQueueItem struct {
	ID                 string    `json:"id" gorm:"primaryKey;size:36"`
	QueueID            string    `json:"queueId" gorm:"size:36;not null;uniqueIndex:idx_ecommerce_queue_position,priority:1"`
	Ordinal            int       `json:"ordinal" gorm:"not null;uniqueIndex:idx_ecommerce_queue_position,priority:2"`
	UserID             string    `json:"-" gorm:"size:36;not null;uniqueIndex:idx_ecommerce_queue_active,priority:1;index:idx_ecommerce_queue_project,priority:1"`
	ActiveKey          *string   `json:"-" gorm:"size:64;uniqueIndex:idx_ecommerce_queue_active,priority:2"`
	ProjectID          string    `json:"projectId" gorm:"size:36;not null;index:idx_ecommerce_queue_project,priority:2"`
	SourceProjectID    string    `json:"sourceProjectId,omitempty" gorm:"size:36;index"`
	SourceRevision     int64     `json:"sourceRevision,omitempty"`
	Revision           int64     `json:"revision"`
	ProjectName        string    `json:"projectName" gorm:"size:160;not null"`
	TaskID             string    `json:"taskId,omitempty" gorm:"size:36;index"`
	ReviewID           string    `json:"reviewId,omitempty" gorm:"size:36;index"`
	ImageID            string    `json:"imageId,omitempty" gorm:"type:text"`
	RoundID            string    `json:"roundId,omitempty" gorm:"size:64"`
	SourceTaskID       string    `json:"sourceTaskId,omitempty" gorm:"size:36"`
	OutputIndex        int       `json:"outputIndex"`
	DeliverableID      string    `json:"deliverableId,omitempty" gorm:"size:36"`
	Mode               string    `json:"mode,omitempty" gorm:"size:16"`
	Status             string    `json:"status" gorm:"size:32;not null"`
	Message            string    `json:"message" gorm:"type:text;not null"`
	AmountMicrocredits int64     `json:"amountMicrocredits" gorm:"not null"`
	RequestSnapshot    string    `json:"-" gorm:"type:text;not null"`
	CreatedAt          time.Time `json:"createdAt"`
	UpdatedAt          time.Time `json:"updatedAt"`
}
