package model

import "time"

// Each save replaces the translation draft under a revision check. Task and
// billing records remain authoritative for accepted model calls and charges.
type EcommerceTranslation struct {
	ID         string    `json:"id" gorm:"primaryKey;size:36"`
	UserID     string    `json:"-" gorm:"size:36;not null;uniqueIndex:idx_ecommerce_translation_key,priority:1;index:idx_ecommerce_translation_owner,priority:1"`
	KeyHash    string    `json:"-" gorm:"size:64;not null;uniqueIndex:idx_ecommerce_translation_key,priority:2"`
	InputHash  string    `json:"-" gorm:"size:64;not null"`
	Name       string    `json:"name" gorm:"size:256;not null"`
	Revision   int64     `json:"revision" gorm:"not null"`
	ImagesJSON string    `json:"-" gorm:"type:text;not null"`
	CreatedAt  time.Time `json:"createdAt"`
	UpdatedAt  time.Time `json:"updatedAt" gorm:"index:idx_ecommerce_translation_owner,priority:2"`
}

// These links protect the original images and saved outputs, without scanning
// the potentially large text and translation snapshots on asset deletion.
type EcommerceTranslationResource struct {
	BatchID    string `gorm:"primaryKey;size:36"`
	ResourceID string `gorm:"primaryKey;size:80;index:idx_ecommerce_translation_resource,priority:2"`
	UserID     string `gorm:"size:36;not null;index:idx_ecommerce_translation_resource,priority:1"`
	Version    string `gorm:"size:64;not null"`
}
