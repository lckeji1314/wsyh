package model

import "time"

// 技能更新候选状态。自动检查只负责发现并暂存候选包，管理员审核通过后才切换在线版本。
const (
	SkillUpdateCandidatePending    = "pending"
	SkillUpdateCandidateApplying   = "applying"
	SkillUpdateCandidateApplied    = "applied"
	SkillUpdateCandidateRejected   = "rejected"
	SkillUpdateCandidateSuperseded = "superseded"
)

// 技能更新候选来源。电商内置清单与电商已安装技能存放在系统设置里，没有 skills 表行，用 SkillID 指向对应条目 ID。
const (
	SkillUpdateSourceGitHub             = "github"
	SkillUpdateSourceBuiltin            = "builtin"
	SkillUpdateSourceEcommerceCurated   = "ecommerce_curated"
	SkillUpdateSourceEcommerceInstalled = "ecommerce_installed"
)

// SkillUpdateCandidate 记录自动检查发现、等待管理员审核的技能更新。
// 暂存包放在数据目录下 PackageKey 指向的位置（相对数据目录），审核前不会改动任何在线版本。
type SkillUpdateCandidate struct {
	ID                    string     `json:"id" gorm:"primaryKey;size:36"`
	SkillID               string     `json:"skillId" gorm:"index;size:64"`
	SkillName             string     `json:"skillName" gorm:"size:120"`
	Source                string     `json:"source" gorm:"index;size:32"`
	CurrentVersionID      string     `json:"currentVersionId" gorm:"size:64"`
	CurrentContentHash    string     `json:"currentContentHash" gorm:"size:80"`
	CandidateVersionID    string     `json:"candidateVersionId" gorm:"size:64"`
	CandidateVersionLabel string     `json:"candidateVersionLabel" gorm:"size:120"`
	CandidateContentHash  string     `json:"candidateContentHash" gorm:"size:80"`
	CandidateCommit       string     `json:"candidateCommit" gorm:"size:80"`
	PackageKey            string     `json:"packageKey" gorm:"size:255"`
	FileCount             int        `json:"fileCount"`
	TotalBytes            int64      `json:"totalBytes"`
	SummaryJSON           string     `json:"summaryJson" gorm:"type:text"`
	PayloadJSON           string     `json:"payloadJson" gorm:"type:text"`
	Status                string     `json:"status" gorm:"index;size:20"`
	DetectedAt            time.Time  `json:"detectedAt" gorm:"index"`
	ReviewedBy            string     `json:"reviewedBy" gorm:"size:36"`
	ReviewedAt            *time.Time `json:"reviewedAt,omitempty"`
	ReviewNote            string     `json:"reviewNote" gorm:"size:500"`
	AppliedVersionID      string     `json:"appliedVersionId" gorm:"size:64"`
	CreatedAt             time.Time  `json:"createdAt"`
	UpdatedAt             time.Time  `json:"updatedAt"`
}

const (
	AdminNotificationStatusUnread = "unread"
	AdminNotificationStatusRead   = "read"
)

// AdminNotification 是后台管理员收件箱里的提醒，DedupeKey 唯一，避免同一事件重复提醒和重复推送。
type AdminNotification struct {
	ID         string     `json:"id" gorm:"primaryKey;size:36"`
	Kind       string     `json:"kind" gorm:"index;size:40"`
	DedupeKey  string     `json:"dedupeKey" gorm:"uniqueIndex;size:191"`
	Title      string     `json:"title" gorm:"size:200"`
	Body       string     `json:"body" gorm:"size:1000"`
	TargetType string     `json:"targetType" gorm:"size:40"`
	TargetID   string     `json:"targetId" gorm:"size:160"`
	Link       string     `json:"link" gorm:"size:300"`
	Status     string     `json:"status" gorm:"index;size:20"`
	PushedAt   *time.Time `json:"pushedAt,omitempty"`
	PushError  string     `json:"pushError" gorm:"size:300"`
	CreatedAt  time.Time  `json:"createdAt" gorm:"index"`
	UpdatedAt  time.Time  `json:"updatedAt"`
}

// 技能脚本审核结论。没有审核记录的脚本按 pending 处理，由清单和文件摘要实时推导。
const (
	SkillScriptApprovalApproved = "approved"
	SkillScriptApprovalRejected = "rejected"
)

// SkillScriptApproval 记录管理员对某个冻结版本内单个脚本的审核结论。
// 唯一键绑定技能、版本、脚本路径和文件摘要：版本切换或脚本内容变化后旧结论不再匹配，
// 需要重新审核。执行器清单只导出当前仍然有效的批准项。
type SkillScriptApproval struct {
	ID             string    `json:"id" gorm:"primaryKey;size:36"`
	SkillID        string    `json:"skillId" gorm:"uniqueIndex:idx_skill_script_approval_target,priority:1;size:64"`
	VersionID      string    `json:"versionId" gorm:"uniqueIndex:idx_skill_script_approval_target,priority:2;size:64"`
	Path           string    `json:"path" gorm:"uniqueIndex:idx_skill_script_approval_target,priority:3;size:255"`
	SHA256         string    `json:"sha256" gorm:"uniqueIndex:idx_skill_script_approval_target,priority:4;size:64"`
	ManifestSHA256 string    `json:"manifestSha256" gorm:"size:64"`
	Title          string    `json:"title" gorm:"size:120"`
	Type           string    `json:"type" gorm:"size:48"`
	Adapter        string    `json:"adapter" gorm:"size:40"`
	Status         string    `json:"status" gorm:"index;size:20"`
	ReviewedBy     string    `json:"reviewedBy" gorm:"size:36"`
	ReviewedAt     time.Time `json:"reviewedAt" gorm:"index"`
	ReviewNote     string    `json:"reviewNote" gorm:"size:500"`
	CreatedAt      time.Time `json:"createdAt"`
	UpdatedAt      time.Time `json:"updatedAt"`
}

// 技能脚本运行状态。只记录元数据用于后台审计与统计，不保存输入输出原文。
const (
	SkillScriptRunPreflightDenied = "preflight_denied"
	SkillScriptRunRejected        = "rejected"
	SkillScriptRunClaimed         = "claimed"
	SkillScriptRunCompleted       = "completed"
	SkillScriptRunFailed          = "failed"
)

// SkillScriptRun 是一次技能脚本审批与执行的生命周期元数据，按 ApprovalID 唯一。
// 审批拒绝、预检拒绝、开始执行和结束各更新一次，便于后台核对异常与统计耗时。
type SkillScriptRun struct {
	ID           string     `json:"id" gorm:"primaryKey;size:36"`
	UserID       string     `json:"userId" gorm:"index;size:36"`
	RunID        string     `json:"runId" gorm:"index;size:160"`
	ApprovalID   string     `json:"approvalId" gorm:"uniqueIndex;size:200"`
	SkillID      string     `json:"skillId" gorm:"index;size:64"`
	VersionID    string     `json:"versionId" gorm:"size:64"`
	Path         string     `json:"path" gorm:"size:255"`
	SHA256       string     `json:"sha256" gorm:"size:64"`
	Adapter      string     `json:"adapter" gorm:"size:40"`
	Status       string     `json:"status" gorm:"index;size:24"`
	ErrorCode    string     `json:"errorCode" gorm:"size:64"`
	OutputStatus string     `json:"outputStatus" gorm:"size:16"`
	IssueCount   int        `json:"issueCount"`
	OutputBytes  int        `json:"outputBytes"`
	DurationMs   int64      `json:"durationMs"`
	StartedAt    *time.Time `json:"startedAt,omitempty"`
	FinishedAt   *time.Time `json:"finishedAt,omitempty"`
	CreatedAt    time.Time  `json:"createdAt" gorm:"index"`
	UpdatedAt    time.Time  `json:"updatedAt"`
}
