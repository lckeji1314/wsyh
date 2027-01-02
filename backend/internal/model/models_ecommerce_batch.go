package model

import "time"

// EcommerceBatch 保存一份用户确认的制作清单。用户控制和后台回执共用业务版本，
// 领取与释放租约只改变调度时间，不使用户手里的确认版本失效。
type EcommerceBatch struct {
	ID                 string               `json:"id" gorm:"primaryKey;size:64"`
	UserID             string               `json:"-" gorm:"size:36;not null;uniqueIndex:idx_ecommerce_batch_key,priority:1;index:idx_ecommerce_batch_owner,priority:1"`
	IdempotencyKey     string               `json:"-" gorm:"size:128;not null;uniqueIndex:idx_ecommerce_batch_key,priority:2"`
	InputHash          string               `json:"-" gorm:"size:64;not null"`
	Name               string               `json:"name" gorm:"size:160;not null"`
	Status             string               `json:"status" gorm:"size:32;not null;index:idx_ecommerce_batch_due,priority:1"`
	Version            int64                `json:"version" gorm:"not null;default:1"`
	Concurrency        int                  `json:"concurrency" gorm:"not null"`
	SampleFirst        bool                 `json:"sampleFirst" gorm:"not null"`
	Approved           bool                 `json:"approved" gorm:"not null"`
	AmountMicrocredits int64                `json:"amountMicrocredits" gorm:"not null"`
	UsedMicrocredits   int64                `json:"usedMicrocredits" gorm:"not null"`
	Message            string               `json:"message" gorm:"type:text;not null"`
	LeaseID            string               `json:"-" gorm:"size:128;not null"`
	LeaseUntil         time.Time            `json:"-"`
	NextRunAt          time.Time            `json:"-" gorm:"index:idx_ecommerce_batch_due,priority:2"`
	CreatedAt          time.Time            `json:"createdAt"`
	UpdatedAt          time.Time            `json:"updatedAt" gorm:"index:idx_ecommerce_batch_owner,priority:2"`
	Items              []EcommerceBatchItem `json:"items,omitempty" gorm:"-"`
}

// EcommerceBatchItem 以项目内的策划图位作为交付单元。报价绑定、原始请求和重试历史仅供服务端对账。
type EcommerceBatchItem struct {
	ID                 string    `json:"id" gorm:"primaryKey;size:64"`
	BatchID            string    `json:"batchId" gorm:"size:64;not null;uniqueIndex:idx_ecommerce_batch_slot,priority:1;index:idx_ecommerce_batch_order,priority:1"`
	UserID             string    `json:"-" gorm:"size:36;not null;index:idx_ecommerce_batch_item_owner_project,priority:1;index:idx_ecommerce_batch_item_owner_resource,priority:1"`
	Ordinal            int       `json:"ordinal" gorm:"not null;index:idx_ecommerce_batch_order,priority:2"`
	ProjectID          string    `json:"projectId" gorm:"size:36;not null;uniqueIndex:idx_ecommerce_batch_slot,priority:2;index:idx_ecommerce_batch_item_owner_project,priority:2"`
	Revision           int64     `json:"revision" gorm:"not null"`
	RoundID            string    `json:"roundId" gorm:"size:64;not null"`
	ImageID            string    `json:"imageId" gorm:"size:256;not null;uniqueIndex:idx_ecommerce_batch_slot,priority:3"`
	ProjectName        string    `json:"projectName" gorm:"size:160;not null"`
	ImageName          string    `json:"imageName" gorm:"type:text;not null"`
	SkuID              string    `json:"skuId" gorm:"type:text;not null"`
	SkuName            string    `json:"skuName" gorm:"type:text;not null"`
	Language           string    `json:"language" gorm:"type:text;not null"`
	LayoutMode         string    `json:"layoutMode,omitempty" gorm:"size:64;not null"`
	GroupID            string    `json:"groupId" gorm:"size:64;not null"`
	Status             string    `json:"status" gorm:"size:32;not null"`
	TaskID             string    `json:"taskId" gorm:"size:64;not null;index"`
	ResourceID         string    `json:"resourceId" gorm:"size:64;not null;index:idx_ecommerce_batch_item_owner_resource,priority:2"`
	AmountMicrocredits int64     `json:"amountMicrocredits" gorm:"not null"`
	IsSample           bool      `json:"isSample" gorm:"not null"`
	Message            string    `json:"message" gorm:"type:text;not null"`
	RequestJSON        string    `json:"-" gorm:"type:text;not null"`
	Binding            string    `json:"-" gorm:"type:text;not null"`
	HistoryJSON        string    `json:"-" gorm:"type:text;not null"`
	CreatedAt          time.Time `json:"createdAt"`
	UpdatedAt          time.Time `json:"updatedAt"`
}
