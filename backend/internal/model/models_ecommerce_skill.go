package model

import "time"

// SkillSourceRef keeps package provenance; an empty excerpt selects the whole file.
type SkillSourceRef struct {
	Source     string `json:"source"`
	SkillID    string `json:"skillId"`
	SkillName  string `json:"skillName,omitempty"`
	Path       string `json:"path"`
	Excerpt    string `json:"excerpt,omitempty"`
	FileSHA256 string `json:"fileSha256"`
}

// UserEcommerceSkill records installation without copying the managed package.
type UserEcommerceSkill struct {
	UserID               string    `json:"userId" gorm:"primaryKey;size:36"`
	SkillID              string    `json:"skillId" gorm:"primaryKey;size:128"`
	InstalledContentHash string    `json:"installedContentHash" gorm:"size:64"`
	CreatedAt            time.Time `json:"createdAt"`
	UpdatedAt            time.Time `json:"updatedAt"`
}
