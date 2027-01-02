package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/skills"
	"yingce/backend/internal/skillsandbox"

	"gorm.io/gorm"
)

// 后台技能脚本审核与运行审计：
// 执行暂停期间仅供读取声明和历史记录，禁止审核、导出和预检。
// 运行审计只记录元数据（状态、错误码、输出状态、问题数、耗时），不保存输入输出原文。

const (
	skillScriptStatusPending = "pending"
	// 与执行器策略文件上限保持一致：策略读取 256KiB，允许列表最多 256 条。
	skillScriptPolicyMaxBytes   = 256 << 10
	skillScriptPolicyMaxEntries = 256
	skillScriptProbeTimeout     = 5 * time.Second
)

var skillScriptImageDigest = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)

// skillScriptRunErrorCode 把运行错误归类为稳定的审计错误码，不保存错误原文。
func skillScriptRunErrorCode(err error) string {
	if err == nil {
		return ""
	}
	switch {
	case errors.Is(err, context.Canceled):
		return "CANCELED"
	case errors.Is(err, context.DeadlineExceeded):
		return "TIMEOUT"
	case errors.Is(err, skillsandbox.ErrUnavailable):
		return "SANDBOX_UNAVAILABLE"
	case errors.Is(err, skillsandbox.ErrDenied):
		return "POLICY_DENIED"
	}
	var appErr *AppError
	if errors.As(err, &appErr) {
		switch appErr.Status {
		case http.StatusBadRequest:
			return "INVALID_REQUEST"
		case http.StatusUnauthorized:
			return "UNAUTHORIZED"
		case http.StatusForbidden:
			return "FORBIDDEN"
		case http.StatusNotFound:
			return "NOT_FOUND"
		case http.StatusConflict:
			return "CONFLICT"
		case http.StatusTooManyRequests:
			return "RATE_LIMITED"
		case http.StatusBadGateway:
			return "EXECUTION_FAILED"
		case http.StatusServiceUnavailable:
			return "UNAVAILABLE"
		case http.StatusGatewayTimeout:
			return "TIMEOUT"
		}
	}
	return "FAILED"
}

func skillScriptRunAuditWarn(message string, err error) {
	slog.Warn(message, "error_type", skillScriptRunErrorCode(err))
}

// recordSkillScriptPreflightDenied 记录预检阶段即被拒绝的脚本申请（未生成审批卡）。
func (s *Service) recordSkillScriptPreflightDenied(run *model.CloudAgentExecution, approvalID string, call cloudAgentCall, cause error) {
	if s == nil || s.repo == nil || run == nil || approvalID == "" {
		return
	}
	now := time.Now().UTC()
	row := &model.SkillScriptRun{
		ID: newID(), UserID: run.UserID, RunID: run.ID, ApprovalID: approvalID,
		Status: model.SkillScriptRunPreflightDenied, ErrorCode: skillScriptRunErrorCode(cause),
		FinishedAt: &now, CreatedAt: now,
	}
	if args, err := parseSkillScript(call); err == nil {
		row.SkillID = args.SkillID
	}
	if err := s.repo.UpsertSkillScriptRun(row); err != nil {
		skillScriptRunAuditWarn("技能脚本预检审计写入失败", err)
	}
}

// recordSkillScriptClaimed 在审批通过并占用本次授权后记录开始执行。
func (s *Service) recordSkillScriptClaimed(run *model.CloudAgentExecution, approval *cloudAgentApproval) {
	if s == nil || s.repo == nil || run == nil || approval == nil || approval.ID == "" || approval.Preview.SkillScript == nil {
		return
	}
	card := approval.Preview.SkillScript
	now := time.Now().UTC()
	row := &model.SkillScriptRun{
		ID: newID(), UserID: run.UserID, RunID: run.ID, ApprovalID: approval.ID,
		SkillID: card.SkillID, VersionID: card.VersionID, Path: card.Path, SHA256: card.SHA256, Adapter: card.Adapter,
		Status: model.SkillScriptRunClaimed, StartedAt: &now, CreatedAt: now,
	}
	if err := s.repo.UpsertSkillScriptRun(row); err != nil {
		skillScriptRunAuditWarn("技能脚本开始审计写入失败", err)
	}
}

// recordSkillScriptRejected 在用户拒绝审批卡后记录拒绝结果，不保存拒绝理由原文。
func (s *Service) recordSkillScriptRejected(run *model.CloudAgentExecution, approvalID string, card skillScriptCard) {
	if s == nil || s.repo == nil || run == nil || approvalID == "" {
		return
	}
	now := time.Now().UTC()
	row := &model.SkillScriptRun{
		ID: newID(), UserID: run.UserID, RunID: run.ID, ApprovalID: approvalID,
		SkillID: card.SkillID, VersionID: card.VersionID, Path: card.Path, SHA256: card.SHA256, Adapter: card.Adapter,
		Status: model.SkillScriptRunRejected, FinishedAt: &now, CreatedAt: now,
	}
	if err := s.repo.UpsertSkillScriptRun(row); err != nil {
		skillScriptRunAuditWarn("技能脚本拒绝审计写入失败", err)
	}
}

// recordSkillScriptFinished 在运行结果提交后写入结束状态；已记录成功的结果不会被重复调用回退为失败。
func (s *Service) recordSkillScriptFinished(run *model.CloudAgentExecution, approval *cloudAgentApproval, output json.RawMessage, runErr error) {
	if s == nil || s.repo == nil || run == nil || approval == nil || approval.ID == "" || approval.Preview.SkillScript == nil {
		return
	}
	card := approval.Preview.SkillScript
	existing, err := s.repo.SkillScriptRunByApproval(approval.ID)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		skillScriptRunAuditWarn("技能脚本运行审计读取失败", err)
		return
	}
	if existing != nil && existing.Status == model.SkillScriptRunCompleted && runErr != nil {
		return
	}
	now := time.Now().UTC()
	row := &model.SkillScriptRun{
		ID: newID(), UserID: run.UserID, RunID: run.ID, ApprovalID: approval.ID,
		SkillID: card.SkillID, VersionID: card.VersionID, Path: card.Path, SHA256: card.SHA256, Adapter: card.Adapter,
		FinishedAt: &now, CreatedAt: now,
	}
	if existing != nil {
		row.StartedAt = existing.StartedAt
		if existing.StartedAt != nil {
			if elapsed := now.Sub(*existing.StartedAt).Milliseconds(); elapsed > 0 {
				row.DurationMs = elapsed
			}
		}
	}
	if runErr != nil {
		row.Status = model.SkillScriptRunFailed
		row.ErrorCode = skillScriptRunErrorCode(runErr)
	} else if parsed, ok := skillScriptEnvelopeOutput(approval, output); ok {
		row.Status = model.SkillScriptRunCompleted
		row.OutputBytes = len(output)
		row.OutputStatus = parsed.Status
		row.IssueCount = len(parsed.Issues)
		if parsed.Status == "error" {
			row.Status = model.SkillScriptRunFailed
			row.ErrorCode = parsed.Error.Code
		}
	} else {
		row.Status = model.SkillScriptRunFailed
		row.ErrorCode = "INVALID_OUTPUT"
	}
	if err := s.repo.UpsertSkillScriptRun(row); err != nil {
		skillScriptRunAuditWarn("技能脚本运行审计写入失败", err)
	}
}

type AdminSkillScriptListRequest struct {
	Status   string `json:"status"`
	Keyword  string `json:"keyword"`
	SkillID  string `json:"skillId"`
	Page     int    `json:"page"`
	PageSize int    `json:"pageSize"`
}

type AdminSkillScriptItem struct {
	Source           string     `json:"source"`
	SkillID          string     `json:"skillId"`
	SkillName        string     `json:"skillName"`
	SkillEnabled     bool       `json:"skillEnabled"`
	VersionID        string     `json:"versionId"`
	VersionLabel     string     `json:"versionLabel"`
	ManifestSHA256   string     `json:"manifestSha256"`
	Path             string     `json:"path"`
	Title            string     `json:"title"`
	Type             string     `json:"type"`
	Stages           []string   `json:"stages"`
	When             string     `json:"when,omitempty"`
	Requires         []string   `json:"requires"`
	ReadPackageFiles []string   `json:"readPackageFiles"`
	Adapter          string     `json:"adapter,omitempty"`
	SHA256           string     `json:"sha256"`
	Size             int64      `json:"size"`
	Available        bool       `json:"available"`
	SandboxReady     bool       `json:"sandboxReady"`
	Executable       bool       `json:"executable"`
	Status           string     `json:"status"`
	ReviewedBy       string     `json:"reviewedBy,omitempty"`
	ReviewedAt       *time.Time `json:"reviewedAt,omitempty"`
	ReviewNote       string     `json:"reviewNote,omitempty"`
}

type AdminSkillScriptList struct {
	Items          []AdminSkillScriptItem `json:"items"`
	Total          int64                  `json:"total"`
	Page           int                    `json:"page"`
	PageSize       int                    `json:"pageSize"`
	PendingCount   int64                  `json:"pendingCount"`
	ApprovedCount  int64                  `json:"approvedCount"`
	RejectedCount  int64                  `json:"rejectedCount"`
	SandboxEnabled bool                   `json:"sandboxEnabled"`
	FeatureEnabled bool                   `json:"featureEnabled"`
}

type AdminSkillScriptReviewRequest struct {
	SkillID   string `json:"skillId"`
	VersionID string `json:"versionId"`
	Path      string `json:"path"`
	SHA256    string `json:"sha256"`
	Decision  string `json:"decision"`
	Note      string `json:"note"`
}

type adminSkillScriptKey struct {
	skillID, versionID, path, sha256, manifestSHA256 string
}

func indexSkillScriptApprovals(approvals []model.SkillScriptApproval) map[adminSkillScriptKey]model.SkillScriptApproval {
	byKey := make(map[adminSkillScriptKey]model.SkillScriptApproval, len(approvals))
	for _, a := range approvals {
		if skillScriptHash.MatchString(a.ManifestSHA256) {
			byKey[adminSkillScriptKey{a.SkillID, a.VersionID, a.Path, a.SHA256, a.ManifestSHA256}] = a
		}
	}
	return byKey
}

func adminSkillScriptMatches(item AdminSkillScriptItem, keyword string) bool {
	for _, value := range []string{item.SkillName, item.SkillID, item.Path, item.Title, item.Type} {
		if strings.Contains(strings.ToLower(value), keyword) {
			return true
		}
	}
	return false
}

type adminScriptPackage struct {
	source  string
	name    string
	enabled bool
	pkg     *skills.SkillScriptPackage
}

// 审核列表和执行器清单读取同一组在线包，电商专用脚本不需要复制到用户技能库。
func (s *Service) adminScriptPackages(skillFilter string, enabledOnly bool) ([]adminScriptPackage, map[adminSkillScriptKey]model.SkillScriptApproval, error) {
	rows, _, err := s.repo.AdminSkills(repository.AdminSkillListFilter{Limit: -1})
	if err != nil {
		return nil, nil, err
	}
	var refs []adminScriptPackage
	var versions []string
	for _, row := range rows {
		enabled := row.Status == model.SkillStatusEnabled
		if (enabledOnly && !enabled) || (skillFilter != "" && row.ID != skillFilter) {
			continue
		}
		pkg, err := s.skillDomain().SkillScriptPackageForVersion(row.ID, row.CurrentVersionID)
		if err != nil || pkg == nil {
			continue
		}
		refs = append(refs, adminScriptPackage{source: "library", name: row.Name, enabled: enabled, pkg: pkg})
		versions = append(versions, pkg.VersionID)
	}
	items, err := s.ecommerceInstalledSkills()
	if err != nil {
		return nil, nil, err
	}
	for _, row := range items {
		if row.ScriptManifest == nil || (skillFilter != "" && row.ID != skillFilter) {
			continue
		}
		ref, err := s.adminEcommerceScriptPackage(row.ID, ecommerceScriptVersion(row), enabledOnly)
		if err != nil || ref.pkg == nil {
			continue
		}
		refs = append(refs, ref)
		versions = append(versions, ref.pkg.VersionID)
	}
	approvals, err := s.repo.SkillScriptApprovalsByVersions(versions)
	if err != nil {
		return nil, nil, err
	}
	return refs, indexSkillScriptApprovals(approvals), nil
}

func (s *Service) adminEcommerceScriptPackage(id, version string, enabledOnly bool) (adminScriptPackage, error) {
	ctx := context.Background()
	item, enabled, err := s.ecommerceScriptRecord(ctx, id)
	if err != nil {
		return adminScriptPackage{}, err
	}
	if enabledOnly && !enabled {
		return adminScriptPackage{}, nil
	}
	if ecommerceScriptVersion(item) != version {
		return adminScriptPackage{}, creationConflict("电商技能已更新，请刷新后重新审核")
	}
	pkg, _, err := s.ecommerceScriptPackage(ctx, item)
	if err != nil {
		return adminScriptPackage{}, err
	}
	return adminScriptPackage{source: "ecommerce", name: item.Name, enabled: enabled, pkg: pkg}, nil
}

func (s *Service) adminScriptPackageForReview(id, version string) (adminScriptPackage, error) {
	if strings.HasPrefix(version, ecommerceScriptVersionPrefix) {
		return s.adminEcommerceScriptPackage(id, version, false)
	}
	skill, err := s.repo.SkillAnyStatus(id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return adminScriptPackage{}, NotFound("技能不存在或已删除")
	}
	if err != nil {
		return adminScriptPackage{}, err
	}
	if skill.CurrentVersionID != version {
		return adminScriptPackage{}, creationConflict("技能版本已变化，请刷新后重新审核")
	}
	pkg, err := s.skillDomain().SkillScriptPackageForVersion(skill.ID, version)
	if err != nil {
		return adminScriptPackage{}, err
	}
	return adminScriptPackage{source: "library", name: skill.Name, enabled: skill.Status == model.SkillStatusEnabled, pkg: pkg}, nil
}

func (ref adminScriptPackage) item(entry skills.SkillScriptPackageEntry, approval model.SkillScriptApproval) AdminSkillScriptItem {
	d := entry.Declaration
	item := AdminSkillScriptItem{
		Source: ref.source, SkillID: ref.pkg.SkillID, SkillName: ref.name, SkillEnabled: ref.enabled,
		VersionID: ref.pkg.VersionID, VersionLabel: ref.pkg.VersionLabel, ManifestSHA256: ref.pkg.ManifestSHA256,
		Path: d.Path, Title: d.Title, Type: d.Type, Stages: append([]string{}, d.Stages...), When: d.When,
		Requires: append([]string{}, d.Requires...), ReadPackageFiles: append([]string{}, d.ReadPackageFiles...),
		Adapter: d.Adapter, SHA256: entry.SHA256, Size: entry.Size, Available: entry.Available,
		SandboxReady: d.SandboxReady(), Status: skillScriptStatusPending,
	}
	if approval.Status != "" && approval.ManifestSHA256 == ref.pkg.ManifestSHA256 {
		item.Status, item.ReviewedBy, item.ReviewNote = approval.Status, approval.ReviewedBy, approval.ReviewNote
		if !approval.ReviewedAt.IsZero() {
			item.ReviewedAt = &approval.ReviewedAt
		}
	}
	item.Executable = skillsandbox.Enabled() && item.Status == model.SkillScriptApprovalApproved && item.SandboxReady && item.Available && item.SkillEnabled
	return item
}

// AdminSkillScriptList 列出全部技能当前版本清单声明的脚本及审核状态。
// 审核记录按技能、版本、路径和脚本摘要匹配；版本切换或脚本内容变化后自动回到待审核。
func (s *Service) AdminSkillScriptList(actor *model.User, req AdminSkillScriptListRequest) (*AdminSkillScriptList, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	page, pageSize := normalizeAdminPage(req.Page, req.PageSize)
	statusFilter := strings.TrimSpace(req.Status)
	switch statusFilter {
	case "", skillScriptStatusPending, model.SkillScriptApprovalApproved, model.SkillScriptApprovalRejected:
	default:
		return nil, BadAuthRequest("不支持的脚本审核状态筛选")
	}
	skillFilter := strings.TrimSpace(req.SkillID)
	if skillFilter != "" && (len(skillFilter) > 128 || !skillScriptID.MatchString(skillFilter)) {
		return nil, BadAuthRequest("技能筛选参数无效")
	}
	keyword := strings.ToLower(truncateRunes(strings.TrimSpace(req.Keyword), 100))
	refs, byKey, err := s.adminScriptPackages(skillFilter, false)
	if err != nil {
		return nil, err
	}
	all := make([]AdminSkillScriptItem, 0, len(refs))
	for _, ref := range refs {
		for _, entry := range ref.pkg.Entries {
			key := adminSkillScriptKey{ref.pkg.SkillID, ref.pkg.VersionID, entry.Declaration.Path, entry.SHA256, ref.pkg.ManifestSHA256}
			item := ref.item(entry, byKey[key])
			if keyword != "" && !adminSkillScriptMatches(item, keyword) {
				continue
			}
			all = append(all, item)
		}
	}
	result := &AdminSkillScriptList{
		Page: page, PageSize: pageSize,
		SandboxEnabled: skillsandbox.Enabled(), FeatureEnabled: s.skillScriptFeatureEnabled(),
	}
	filtered := make([]AdminSkillScriptItem, 0, len(all))
	for _, item := range all {
		switch item.Status {
		case skillScriptStatusPending:
			result.PendingCount++
		case model.SkillScriptApprovalApproved:
			result.ApprovedCount++
		case model.SkillScriptApprovalRejected:
			result.RejectedCount++
		}
		if statusFilter != "" && item.Status != statusFilter {
			continue
		}
		filtered = append(filtered, item)
	}
	result.Total = int64(len(filtered))
	start := (page - 1) * pageSize
	if start >= len(filtered) {
		result.Items = []AdminSkillScriptItem{}
		return result, nil
	}
	end := min(start+pageSize, len(filtered))
	result.Items = filtered[start:end]
	return result, nil
}

// AdminSkillScriptReview 批准或拒绝某个冻结版本内的单个脚本。审核结论绑定脚本摘要，
// 只能针对技能当前版本与清单中仍然可用的脚本；批准后需导出并部署新的执行器清单才会生效。
func (s *Service) AdminSkillScriptReview(actor *model.User, req AdminSkillScriptReviewRequest) (*AdminSkillScriptItem, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	if !skillsandbox.Enabled() {
		return nil, Forbidden("技能脚本执行已暂停")
	}
	req.SkillID = strings.TrimSpace(req.SkillID)
	req.VersionID = strings.TrimSpace(req.VersionID)
	req.Path = strings.TrimSpace(req.Path)
	req.SHA256 = strings.TrimSpace(req.SHA256)
	if len(req.SkillID) > 128 || len(req.VersionID) > 160 || !skillScriptID.MatchString(req.SkillID) || !skillScriptID.MatchString(req.VersionID) ||
		len(req.Path) > 512 || !skillScriptPath.MatchString(req.Path) || !fs.ValidPath(req.Path) || strings.ContainsAny(req.Path, "\x00\r\n\\:") ||
		!strings.HasPrefix(req.Path, "scripts/") || strings.HasPrefix(req.Path, "scripts/tests/") || !strings.HasSuffix(req.Path, ".py") ||
		!skillScriptHash.MatchString(req.SHA256) {
		return nil, BadAuthRequest("脚本审核参数无效")
	}
	if req.Decision != "approve" && req.Decision != "reject" {
		return nil, BadAuthRequest("审核决定只能是批准或拒绝")
	}
	note := truncateRunes(strings.TrimSpace(req.Note), 500)
	if !skillScriptPlainText(note) {
		return nil, BadAuthRequest("审核备注包含不支持的控制字符")
	}
	ref, err := s.adminScriptPackageForReview(req.SkillID, req.VersionID)
	if err != nil {
		return nil, err
	}
	pkg := ref.pkg
	if pkg == nil {
		return nil, NotFound("该技能当前版本没有可执行脚本清单")
	}
	var entry *skills.SkillScriptPackageEntry
	for index := range pkg.Entries {
		if pkg.Entries[index].Declaration.Path == req.Path {
			entry = &pkg.Entries[index]
			break
		}
	}
	if entry == nil {
		return nil, NotFound("脚本不在当前版本的清单中")
	}
	if entry.SHA256 == "" {
		return nil, BadAuthRequest("脚本文件缺失，无法审核")
	}
	if entry.SHA256 != req.SHA256 {
		return nil, NewAppError(http.StatusConflict, "脚本内容已变化，请刷新后重新审核")
	}
	if !entry.Available && req.Decision == "approve" {
		if ref.source == "ecommerce" {
			return nil, BadAuthRequest("电商技能手册未引用此脚本，或清单未声明适用的电商工序")
		}
		return nil, BadAuthRequest("该脚本文件不可用，无法审核")
	}
	status := model.SkillScriptApprovalApproved
	action, summary := "skill.script.approve", "批准技能脚本执行："+ref.name
	if req.Decision == "reject" {
		status = model.SkillScriptApprovalRejected
		action, summary = "skill.script.reject", "拒绝技能脚本执行："+ref.name
	} else if !entry.Declaration.SandboxReady() {
		return nil, BadAuthRequest("该脚本依赖的运行环境不在隔离沙箱内，不能批准在隔离沙箱执行")
	}
	now := time.Now().UTC()
	if err := s.repo.UpsertSkillScriptApproval(&model.SkillScriptApproval{
		ID: newID(), SkillID: pkg.SkillID, VersionID: pkg.VersionID, Path: entry.Declaration.Path, SHA256: entry.SHA256,
		ManifestSHA256: pkg.ManifestSHA256, Title: entry.Declaration.Title, Type: entry.Declaration.Type, Adapter: entry.Declaration.Adapter,
		Status: status, ReviewedBy: actor.ID, ReviewedAt: now, ReviewNote: note,
	}); err != nil {
		return nil, err
	}
	_ = s.appendAdminAudit(actor, action, "skill_script", pkg.SkillID+":"+pkg.VersionID+":"+entry.Declaration.Path, summary, map[string]any{
		"skillId": pkg.SkillID, "source": ref.source, "versionId": pkg.VersionID, "path": entry.Declaration.Path, "sha256": entry.SHA256,
		"manifestSha256": pkg.ManifestSHA256, "title": entry.Declaration.Title, "type": entry.Declaration.Type,
		"adapter": entry.Declaration.Adapter, "sandboxReady": entry.Declaration.SandboxReady(), "note": note,
	})
	approval, err := s.repo.SkillScriptApproval(pkg.SkillID, pkg.VersionID, entry.Declaration.Path, entry.SHA256)
	if err != nil {
		return nil, err
	}
	item := ref.item(*entry, *approval)
	return &item, nil
}

type skillScriptAllowEntry struct {
	SkillID    string `json:"skillId"`
	VersionID  string `json:"versionId"`
	Path       string `json:"path"`
	SHA256     string `json:"sha256"`
	scriptType string
}

type skillScriptExecutorDocument struct {
	Image string                  `json:"image"`
	Allow []skillScriptAllowEntry `json:"allow"`
}

type AdminSkillScriptExecutorManifest struct {
	Image        string    `json:"image"`
	ManifestJSON string    `json:"manifestJson"`
	Digest       string    `json:"digest"`
	AllowCount   int       `json:"allowCount"`
	GeneratedAt  time.Time `json:"generatedAt"`
}

// skillScriptExecutorManifest 生成执行器策略文件内容与摘要。清单只包含启用技能当前版本中
// 已批准、可在隔离沙箱执行且文件仍然有效的脚本；执行器按文件原始字节的 SHA-256 识别清单版本。
func (s *Service) skillScriptExecutorManifest(image string) (string, string, []skillScriptAllowEntry, error) {
	packages, byKey, err := s.adminScriptPackages("", true)
	if err != nil {
		return "", "", nil, err
	}
	allow := make([]skillScriptAllowEntry, 0, len(byKey))
	for _, ref := range packages {
		pkg := ref.pkg
		for _, entry := range pkg.Entries {
			key := adminSkillScriptKey{pkg.SkillID, pkg.VersionID, entry.Declaration.Path, entry.SHA256, pkg.ManifestSHA256}
			if !entry.Available || !entry.Declaration.SandboxReady() || byKey[key].Status != model.SkillScriptApprovalApproved {
				continue
			}
			allow = append(allow, skillScriptAllowEntry{SkillID: pkg.SkillID, VersionID: pkg.VersionID, Path: entry.Declaration.Path, SHA256: entry.SHA256, scriptType: entry.Declaration.Type})
		}
	}
	if len(allow) == 0 {
		return "", "", nil, NewAppError(http.StatusConflict, "没有已批准且仍然有效的脚本，无法生成执行器清单")
	}
	if len(allow) > skillScriptPolicyMaxEntries {
		return "", "", nil, NewAppError(http.StatusConflict, "已批准脚本超过执行器清单上限（256 条）")
	}
	slices.SortFunc(allow, func(a, b skillScriptAllowEntry) int {
		if order := strings.Compare(a.SkillID, b.SkillID); order != 0 {
			return order
		}
		if order := strings.Compare(a.VersionID, b.VersionID); order != 0 {
			return order
		}
		return strings.Compare(a.Path, b.Path)
	})
	body, err := json.MarshalIndent(skillScriptExecutorDocument{Image: image, Allow: allow}, "", "  ")
	if err != nil {
		return "", "", nil, err
	}
	body = append(body, '\n')
	if len(body) > skillScriptPolicyMaxBytes {
		return "", "", nil, NewAppError(http.StatusConflict, "执行器清单超过大小上限，请减少同时批准的脚本")
	}
	sum := sha256.Sum256(body)
	return string(body), hex.EncodeToString(sum[:]), allow, nil
}

// AdminSkillScriptExecutorManifest 导出执行器策略文件。管理员把清单内容写入执行器的
// /etc/yingce/skill-sandbox.json 并重启执行器后生效；摘要用于和同步探测结果比对。
func (s *Service) AdminSkillScriptExecutorManifest(actor *model.User, image string) (*AdminSkillScriptExecutorManifest, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	if !skillsandbox.Enabled() {
		return nil, Forbidden("技能脚本执行已暂停")
	}
	image = strings.TrimSpace(image)
	if !skillScriptImageDigest.MatchString(image) {
		return nil, BadAuthRequest("执行器镜像必须使用 sha256 摘要固定，格式为 sha256:<64位十六进制>")
	}
	body, digest, allow, err := s.skillScriptExecutorManifest(image)
	if err != nil {
		return nil, err
	}
	return &AdminSkillScriptExecutorManifest{Image: image, ManifestJSON: body, Digest: digest, AllowCount: len(allow), GeneratedAt: time.Now().UTC()}, nil
}

type AdminSkillScriptSyncCheckRequest struct {
	Image string `json:"image"`
}

type AdminSkillScriptSyncCheckResult struct {
	Synced         bool   `json:"synced"`
	SandboxEnabled bool   `json:"sandboxEnabled"`
	FeatureEnabled bool   `json:"featureEnabled"`
	ExpectedDigest string `json:"expectedDigest"`
	WorkerDigest   string `json:"workerDigest,omitempty"`
	AllowCount     int    `json:"allowCount"`
	Message        string `json:"message"`
}

// AdminSkillScriptSyncCheck 通过执行器 check 操作读取其当前加载的策略摘要，与后台应生成的清单摘要比对。
// 探测请求只携带已批准脚本的只读预检，不执行脚本；执行器未加载当前批准项时返回未同步及原因。
func (s *Service) AdminSkillScriptSyncCheck(ctx context.Context, actor *model.User, image string) (*AdminSkillScriptSyncCheckResult, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	if !skillsandbox.Enabled() {
		return nil, Forbidden("技能脚本执行已暂停")
	}
	image = strings.TrimSpace(image)
	if !skillScriptImageDigest.MatchString(image) {
		return nil, BadAuthRequest("执行器镜像必须使用 sha256 摘要固定，格式为 sha256:<64位十六进制>")
	}
	_, expected, allow, err := s.skillScriptExecutorManifest(image)
	if err != nil {
		return nil, err
	}
	result := &AdminSkillScriptSyncCheckResult{
		ExpectedDigest: expected, AllowCount: len(allow),
		SandboxEnabled: skillsandbox.Enabled(), FeatureEnabled: s.skillScriptFeatureEnabled(),
	}
	if !result.SandboxEnabled {
		result.Message = "当前后端未启用技能隔离执行器连接，无法探测执行器清单"
		return result, nil
	}
	domain := s.skillDomain()
	probed := 0
	workerDigest := ""
	for _, item := range allow {
		var source *skills.SkillScriptSource
		var sourceErr error
		if strings.HasPrefix(item.VersionID, ecommerceScriptVersionPrefix) {
			source, _, sourceErr = s.ecommerceScriptSource(ctx, item.SkillID, item.VersionID, item.scriptType)
		} else {
			source, sourceErr = domain.SkillScriptSourceForVersion(item.SkillID, item.VersionID, item.Path)
		}
		if sourceErr != nil || source == nil || source.VersionID != item.VersionID || source.SHA256 != item.SHA256 || source.Declaration.Path != item.Path {
			continue
		}
		resources := make([]skillsandbox.Resource, 0, len(source.Resources))
		for _, resource := range source.Resources {
			resources = append(resources, skillsandbox.Resource{Path: resource.Path, SHA256: resource.SHA256, Content: resource.Content})
		}
		input, err := json.Marshal(skillsandbox.EnvelopeInput{
			SchemaVersion: skillsandbox.ProtocolVersion, Type: source.Declaration.Type,
			RequestID: "policy-check", Params: json.RawMessage(`{}`),
		})
		if err != nil {
			return nil, err
		}
		req := skillsandbox.Request{
			SkillID: item.SkillID, VersionID: item.VersionID, Path: item.Path, SHA256: item.SHA256,
			Source: source.Source, Input: input, Resources: resources, Adapter: source.Declaration.Adapter,
		}
		probeCtx, cancel := context.WithTimeout(ctx, skillScriptProbeTimeout)
		digest, checkErr := skillsandbox.Check(probeCtx, req)
		cancel()
		probed++
		if checkErr == nil && skillScriptHash.MatchString(digest) {
			workerDigest = digest
			break
		}
		if errors.Is(checkErr, skillsandbox.ErrUnavailable) {
			result.Message = "无法连接技能隔离执行器，请检查执行器服务状态"
			return result, nil
		}
	}
	if workerDigest == "" {
		if probed == 0 {
			result.Message = "无法读取已批准脚本内容，请检查技能包文件"
		} else {
			result.Message = "执行器尚未加载当前批准项，请更新执行器清单并重启执行器"
		}
		return result, nil
	}
	result.WorkerDigest = workerDigest
	if workerDigest == expected {
		result.Synced = true
		result.Message = "执行器清单已同步"
	} else {
		result.Message = "执行器清单与后台批准项不一致，请重新部署执行器清单并重启执行器"
	}
	return result, nil
}

type AdminSkillScriptRunListRequest struct {
	Status   string `json:"status"`
	SkillID  string `json:"skillId"`
	Page     int    `json:"page"`
	PageSize int    `json:"pageSize"`
}

type AdminSkillScriptRunItem struct {
	ID           string     `json:"id"`
	UserID       string     `json:"userId"`
	RunID        string     `json:"runId"`
	ApprovalID   string     `json:"approvalId"`
	SkillID      string     `json:"skillId"`
	VersionID    string     `json:"versionId,omitempty"`
	Path         string     `json:"path,omitempty"`
	SHA256       string     `json:"sha256,omitempty"`
	Adapter      string     `json:"adapter,omitempty"`
	Status       string     `json:"status"`
	ErrorCode    string     `json:"errorCode,omitempty"`
	OutputStatus string     `json:"outputStatus,omitempty"`
	IssueCount   int        `json:"issueCount"`
	OutputBytes  int        `json:"outputBytes"`
	DurationMs   int64      `json:"durationMs"`
	StartedAt    *time.Time `json:"startedAt,omitempty"`
	FinishedAt   *time.Time `json:"finishedAt,omitempty"`
	CreatedAt    time.Time  `json:"createdAt"`
}

type AdminSkillScriptRunList struct {
	Items    []AdminSkillScriptRunItem `json:"items"`
	Total    int64                     `json:"total"`
	Page     int                       `json:"page"`
	PageSize int                       `json:"pageSize"`
}

// AdminSkillScriptRuns 列出技能脚本运行审计元数据，按时间倒序分页。
func (s *Service) AdminSkillScriptRuns(actor *model.User, req AdminSkillScriptRunListRequest) (*AdminSkillScriptRunList, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	page, pageSize := normalizeAdminPage(req.Page, req.PageSize)
	status := strings.TrimSpace(req.Status)
	switch status {
	case "", model.SkillScriptRunPreflightDenied, model.SkillScriptRunRejected, model.SkillScriptRunClaimed, model.SkillScriptRunCompleted, model.SkillScriptRunFailed:
	default:
		return nil, BadAuthRequest("不支持的运行状态筛选")
	}
	skillID := strings.TrimSpace(req.SkillID)
	if skillID != "" && (len(skillID) > 128 || !skillScriptID.MatchString(skillID)) {
		return nil, BadAuthRequest("技能筛选参数无效")
	}
	rows, total, err := s.repo.AdminSkillScriptRuns(repository.AdminSkillScriptRunFilter{Status: status, SkillID: skillID, Page: page, PageSize: pageSize})
	if err != nil {
		return nil, err
	}
	items := make([]AdminSkillScriptRunItem, 0, len(rows))
	for _, row := range rows {
		items = append(items, AdminSkillScriptRunItem{
			ID: row.ID, UserID: row.UserID, RunID: row.RunID, ApprovalID: row.ApprovalID, SkillID: row.SkillID,
			VersionID: row.VersionID, Path: row.Path, SHA256: row.SHA256, Adapter: row.Adapter, Status: row.Status,
			ErrorCode: row.ErrorCode, OutputStatus: row.OutputStatus, IssueCount: row.IssueCount, OutputBytes: row.OutputBytes,
			DurationMs: row.DurationMs, StartedAt: row.StartedAt, FinishedAt: row.FinishedAt, CreatedAt: row.CreatedAt,
		})
	}
	return &AdminSkillScriptRunList{Items: items, Total: total, Page: page, PageSize: pageSize}, nil
}
