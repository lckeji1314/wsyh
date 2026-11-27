package model

import "time"

const (
	CreationTemplateTargetWorkbench = "workbench"
	CreationTemplateTargetCreate    = "create"
	CreationTemplateTargetCanvas    = "canvas"
	CreationTemplateTargetEcommerce = "ecommerce"

	CreationTemplateOwnerOfficial = "official"
	CreationTemplateOwnerUser     = "user"

	CreationTemplateVisibilityPublic   = "public"
	CreationTemplateVisibilityUnlisted = "unlisted"
	CreationTemplateVisibilityPrivate  = "private"

	CreationTemplateStatusDraft     = "draft"
	CreationTemplateStatusPending   = "pending"
	CreationTemplateStatusPublished = "published"
	CreationTemplateStatusRejected  = "rejected"
	CreationTemplateStatusArchived  = "archived"
)

// CreationTemplate is a public recipe that opens one of the product surfaces.
// Workbench and canvas templates reference an existing source; create and
// ecommerce templates carry only the defaults needed to prefill their page.
type CreationTemplate struct {
	ID               string     `json:"id" gorm:"primaryKey;size:36"`
	Title            string     `json:"title" gorm:"size:80;not null"`
	Description      string     `json:"description" gorm:"size:200"`
	CoverResourceID  string     `json:"coverResourceId" gorm:"size:36"`
	CoverURL         string     `json:"coverUrl" gorm:"size:1024"`
	Area             string     `json:"area" gorm:"size:24;index"`
	LaunchTarget     string     `json:"launchTarget" gorm:"size:24;index"`
	WorkbenchToolID  string     `json:"workbenchToolId" gorm:"size:36;index"`
	CanvasShareToken string     `json:"canvasShareToken" gorm:"size:128"`
	ConfigJSON       string     `json:"configJson" gorm:"type:text"`
	OwnerType        string     `json:"ownerType" gorm:"size:16;index"`
	OwnerUserID      string     `json:"ownerUserId" gorm:"size:36;index"`
	Visibility       string     `json:"visibility" gorm:"size:16;index"`
	Status           string     `json:"status" gorm:"size:16;index"`
	HomepageVisible  bool       `json:"homepageVisible" gorm:"index:idx_creation_templates_homepage,priority:1"`
	HomepageOrder    int        `json:"homepageOrder" gorm:"not null;default:0;index:idx_creation_templates_homepage,priority:2"`
	SortOrder        int        `json:"sortOrder" gorm:"not null;default:0;index"`
	Enabled          bool       `json:"enabled" gorm:"index"`
	ReviewNote       string     `json:"reviewNote" gorm:"size:500"`
	ReviewedBy       string     `json:"reviewedBy" gorm:"size:36"`
	ReviewedAt       *time.Time `json:"reviewedAt"`
	Version          int        `json:"version" gorm:"not null;default:1"`
	CreatedBy        string     `json:"createdBy" gorm:"size:36;index"`
	UpdatedBy        string     `json:"updatedBy" gorm:"size:36;index"`
	CreatedAt        time.Time  `json:"createdAt"`
	UpdatedAt        time.Time  `json:"updatedAt"`
}
