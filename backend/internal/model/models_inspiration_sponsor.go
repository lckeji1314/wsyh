package model

import "time"

type InspirationSponsor struct {
	ID            string    `json:"id" gorm:"primaryKey;size:36"`
	Title         string    `json:"title" gorm:"size:120;not null"`
	Description   string    `json:"description" gorm:"size:240"`
	SponsorName   string    `json:"sponsorName" gorm:"size:120;not null"`
	CoverURL      string    `json:"coverUrl" gorm:"size:2000;not null"`
	TargetURL     string    `json:"targetUrl" gorm:"size:2000;not null"`
	InspirationID string    `json:"inspirationId,omitempty" gorm:"size:64;index"`
	Position      int       `json:"position" gorm:"not null;default:0"`
	Enabled       bool      `json:"enabled" gorm:"not null;default:false;index:idx_sponsor_delivery,priority:1"`
	Deleted       bool      `json:"-" gorm:"not null;default:false;index:idx_sponsor_delivery,priority:2"`
	StartsAt      time.Time `json:"startsAt" gorm:"not null"`
	EndsAt        time.Time `json:"endsAt" gorm:"not null;index:idx_sponsor_delivery,priority:3"`
	Revision      int64     `json:"revision" gorm:"not null;default:1"`
	CreatedAt     time.Time `json:"createdAt"`
	UpdatedAt     time.Time `json:"updatedAt"`
}
type InspirationSponsorDaily struct {
	SponsorID   string `json:"sponsorId" gorm:"primaryKey;size:36"`
	Day         string `json:"day" gorm:"primaryKey;size:10"`
	Impressions int64  `json:"impressions" gorm:"not null;default:0"`
	Clicks      int64  `json:"clicks" gorm:"not null;default:0"`
}
type InspirationSponsorReceipt struct {
	ID        string    `json:"-" gorm:"primaryKey;size:64"`
	ExpiresAt time.Time `json:"-" gorm:"not null;index"`
}
