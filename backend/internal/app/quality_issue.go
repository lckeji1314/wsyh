package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

var qualitySourceLabels = map[string]string{
	"drama": "短剧", "ecommerce": "电商", "remake": "复刻", "task": "创作任务",
}

var qualityStatuses = []string{
	model.QualityIssueOpen, model.QualityIssueAcknowledged, model.QualityIssueFixing,
	model.QualityIssueVerifying, model.QualityIssueResolved, model.QualityIssueDismissed,
}

var qualityID = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,160}$`)

// EventID 是上游检测的稳定标识，同一检测重放时必须沿用原标识和完成时间。
// Clean 只表示该范围已有明确通过的结论，检查缺失或未完成不能视为通过。
type qualitySignal struct {
	Source, UserID, ProjectID, RefType, RefID       string
	Code, Severity, Summary, EventID, EvidenceRefID string
	Clean                                           bool
	ObservedAt                                      time.Time
}

func validQualityID(value string) bool {
	return qualityID.MatchString(value) && !mcpRecordPrivate(value)
}

func validQualityText(value string, limit int) bool {
	if strings.TrimSpace(value) == "" || !utf8.ValidString(value) || utf8.RuneCountInString(value) > limit || mcpRecordPrivate(value) {
		return false
	}
	return strings.IndexFunc(value, func(c rune) bool {
		return unicode.IsControl(c) && c != '\n' && c != '\t' && c != '\r'
	}) < 0
}

func (signal qualitySignal) valid() bool {
	if qualitySourceLabels[signal.Source] == "" || len(signal.UserID) > 36 || !validQualityID(signal.UserID) ||
		(signal.ProjectID != "" && !validQualityID(signal.ProjectID)) ||
		len(signal.RefType) > 64 || !validQualityID(signal.RefType) || !validQualityID(signal.RefID) ||
		(signal.EvidenceRefID != "" && !validQualityID(signal.EvidenceRefID)) ||
		strings.TrimSpace(signal.EventID) == "" || signal.ObservedAt.IsZero() {
		return false
	}
	if signal.Clean && signal.Code == "" {
		return true
	}
	if len(signal.Code) > 64 || !validQualityID(signal.Code) {
		return false
	}
	return signal.Clean || ((signal.Severity == "warning" || signal.Severity == "error") && validQualityText(signal.Summary, 300))
}

// observeQuality 在来源终态落库之后调用；登记和通知失败不改变已交付结果，也不重提付费任务。
func (s *Service) observeQuality(ctx context.Context, signal qualitySignal) {
	if s == nil || s.repo == nil {
		return
	}
	if !signal.valid() {
		slog.Warn("quality signal rejected: invalid metadata")
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	repo := s.repo.WithContext(ctx)
	at := signal.ObservedAt.UTC().Truncate(time.Microsecond)
	row := model.QualityIssue{
		Source: signal.Source, UserID: signal.UserID, ProjectID: signal.ProjectID,
		RefType: signal.RefType, RefID: signal.RefID, Code: signal.Code,
		LastEventHash: creationHash(signal.EventID), LastSeenAt: at,
	}
	if signal.Clean {
		if err := repo.ResolveVerifiedQualityIssues(row, at); err != nil {
			slog.Warn("quality verification failed", "source", signal.Source, "error_type", fmt.Sprintf("%T", err))
		}
		return
	}
	row.ID, row.Status, row.Revision, row.Occurrences = newID(), model.QualityIssueOpen, 1, 1
	row.Fingerprint = creationHash([]string{signal.UserID, signal.ProjectID, signal.RefType, signal.RefID, signal.Code})
	row.Severity, row.SafeSummary = signal.Severity, signal.Summary
	if signal.EvidenceRefID != "" {
		row.EvidenceRefJSON = &model.QualityIssueEvidence{ID: signal.EvidenceRefID}
	}
	row.CreatedAt = time.Now().UTC()
	row.UpdatedAt = row.CreatedAt
	var notify bool
	err := repo.Transaction(func(tx *repository.Repository) error {
		current, created, err := tx.LockOrCreateQualityIssue(&row)
		if err != nil {
			return err
		}
		if created {
			notify = true
			return nil
		}
		if row.LastEventHash == current.LastEventHash || !at.After(current.LastSeenAt) {
			return nil
		}
		switch current.Status {
		case model.QualityIssueVerifying, model.QualityIssueResolved, model.QualityIssueDismissed:
			// 延迟送达的旧检测不可撤销管理员操作或已通过的复核。
			for _, barrier := range []*time.Time{current.VerifyingAt, current.ResolvedAt, current.DismissedAt} {
				if barrier != nil && !at.After(*barrier) {
					return nil
				}
			}
			row.ID, row.CreatedAt = current.ID, current.CreatedAt
			row.Revision, row.Occurrences = current.Revision+1, current.Occurrences+1
			notify = true
		default:
			current.Revision++
			current.Occurrences++
			current.Severity, current.SafeSummary = row.Severity, row.SafeSummary
			current.LastEventHash, current.EvidenceRefJSON = row.LastEventHash, row.EvidenceRefJSON
			current.LastSeenAt, current.UpdatedAt = at, row.UpdatedAt
			row = *current
		}
		return saveQualityIssue(tx, &row)
	})
	if err != nil {
		slog.Warn("quality issue persistence failed", "source", signal.Source, "error_type", fmt.Sprintf("%T", err))
		return
	}
	if notify {
		s.notifyAdmin(ctx, adminNotice{
			Kind: "quality_issue", DedupeKey: fmt.Sprintf("quality:%s:%d", row.ID, row.Revision),
			Title: qualitySourceLabels[row.Source] + "质量问题待处理", Body: row.SafeSummary,
			TargetType: "quality_issue", TargetID: row.ID, Link: "/admin/quality-issues?issueId=" + row.ID,
		})
	}
}

func saveQualityIssue(tx *repository.Repository, issue *model.QualityIssue) error {
	updated, err := tx.ReplaceQualityIssue(issue)
	if err != nil {
		return err
	}
	if !updated {
		return NewAppError(409, "问题单已变化，请刷新后重试")
	}
	return nil
}

type AdminQualityIssueQuery struct {
	Source, Status, Severity, ProjectID, Code string
	Page, PageSize                            int
}

type AdminQualityIssueList struct {
	Items    []model.QualityIssue `json:"items"`
	Total    int64                `json:"total"`
	Page     int                  `json:"page"`
	PageSize int                  `json:"pageSize"`
}

func (req AdminQualityIssueQuery) filter() (repository.QualityIssueFilter, error) {
	f := repository.QualityIssueFilter{
		Source: strings.TrimSpace(req.Source), Status: strings.TrimSpace(req.Status), Severity: strings.TrimSpace(req.Severity),
		ProjectID: strings.TrimSpace(req.ProjectID), Code: strings.TrimSpace(req.Code),
	}
	if (f.Source != "" && qualitySourceLabels[f.Source] == "") ||
		(f.Status != "" && !slices.Contains(qualityStatuses, f.Status)) ||
		(f.Severity != "" && f.Severity != "warning" && f.Severity != "error") ||
		(f.ProjectID != "" && !validQualityID(f.ProjectID)) ||
		(f.Code != "" && (!validQualityID(f.Code) || len(f.Code) > 64)) {
		return f, BadAuthRequest("质量问题筛选条件无效")
	}
	return f, nil
}

func (s *Service) AdminQualityIssues(ctx context.Context, actor *model.User, req AdminQualityIssueQuery) (*AdminQualityIssueList, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	filter, err := req.filter()
	if err != nil {
		return nil, err
	}
	page, pageSize := normalizeAdminPage(req.Page, req.PageSize)
	if page > math.MaxInt/pageSize {
		return nil, BadAuthRequest("页码超出范围")
	}
	items, total, err := s.repo.WithContext(ctx).AdminQualityIssues(filter, (page-1)*pageSize, pageSize)
	if err != nil {
		return nil, err
	}
	return &AdminQualityIssueList{Items: items, Total: total, Page: page, PageSize: pageSize}, nil
}

func (s *Service) AdminQualityIssueSummary(ctx context.Context, actor *model.User, req AdminQualityIssueQuery) (map[string]int64, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	filter, err := req.filter()
	if err != nil {
		return nil, err
	}
	counts, err := s.repo.WithContext(ctx).QualityIssueCounts(filter)
	if err != nil {
		return nil, err
	}
	summary := map[string]int64{"total": 0}
	for _, status := range qualityStatuses {
		summary[status] = counts[status]
		summary["total"] += counts[status]
	}
	return summary, nil
}

func (s *Service) AdminQualityIssue(ctx context.Context, actor *model.User, id string) (*model.QualityIssue, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	if len(id) > 36 || !validQualityID(id) {
		return nil, BadAuthRequest("问题单标识无效")
	}
	issue, err := s.repo.WithContext(ctx).QualityIssue(id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("质量问题不存在")
	}
	return issue, err
}

type AdminQualityIssueAction struct {
	Revision  int64  `json:"revision"`
	FixAction string `json:"fixAction"`
	FixNote   string `json:"fixNote"`
	FixRefID  string `json:"fixRefId"`
}

var qualityTransitions = map[string]struct {
	from []string
	to   string
}{
	"ack":     {[]string{model.QualityIssueOpen}, model.QualityIssueAcknowledged},
	"fix":     {[]string{model.QualityIssueOpen, model.QualityIssueAcknowledged, model.QualityIssueFixing}, model.QualityIssueFixing},
	"verify":  {[]string{model.QualityIssueFixing}, model.QualityIssueVerifying},
	"dismiss": {[]string{model.QualityIssueOpen, model.QualityIssueAcknowledged, model.QualityIssueFixing, model.QualityIssueVerifying}, model.QualityIssueDismissed},
}

func (s *Service) AdminChangeQualityIssue(ctx context.Context, actor *model.User, id, action string, req AdminQualityIssueAction) (*model.QualityIssue, error) {
	issue, err := s.AdminQualityIssue(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(actor.ID) == "" || req.Revision < 1 {
		return nil, BadAuthRequest("管理员或问题单版本无效")
	}
	transition, ok := qualityTransitions[action]
	if !ok {
		return nil, BadAuthRequest("不支持此问题单操作")
	}
	if issue.Revision != req.Revision || !slices.Contains(transition.from, issue.Status) {
		return nil, NewAppError(409, "问题单版本或处理状态已变化，请刷新后重试")
	}
	req.FixNote, req.FixRefID = strings.TrimSpace(req.FixNote), strings.TrimSpace(req.FixRefID)
	if action == "fix" {
		allowed := []string{"prompt_template", "style_profile", "skill_version", "model_route", "retake", "manual"}
		if !slices.Contains(allowed, req.FixAction) || (req.FixRefID != "" && !validQualityID(req.FixRefID)) {
			return nil, BadAuthRequest("修复方式或关联标识无效")
		}
	} else if req.FixAction != "" || req.FixRefID != "" {
		return nil, BadAuthRequest("当前操作不能修改修复方式或关联标识")
	}
	if action == "fix" || action == "dismiss" {
		if !validQualityText(req.FixNote, 500) {
			return nil, BadAuthRequest("请填写 1 至 500 字的处理说明，请勿包含链接或凭据")
		}
	} else if req.FixNote != "" {
		return nil, BadAuthRequest("当前操作不能修改处理说明")
	}

	now := time.Now().UTC().Truncate(time.Microsecond)
	switch action {
	case "ack":
		issue.AcknowledgedAt, issue.AcknowledgedBy = &now, actor.ID
	case "fix":
		issue.FixedAt, issue.FixedBy = &now, actor.ID
		issue.FixAction, issue.FixNote, issue.FixRefID = req.FixAction, req.FixNote, req.FixRefID
	case "verify":
		issue.VerifyingAt, issue.VerifyingBy = &now, actor.ID
	case "dismiss":
		issue.DismissedAt, issue.DismissedBy, issue.FixNote = &now, actor.ID, req.FixNote
	}
	issue.Status, issue.UpdatedAt, issue.Revision = transition.to, now, issue.Revision+1
	audit, err := newAdminAuditEvent(actor, "quality_issue."+action, "quality_issue", issue.ID, "处理质量问题", req)
	if err != nil {
		return nil, err
	}
	err = s.repo.WithContext(ctx).Transaction(func(tx *repository.Repository) error {
		if err := saveQualityIssue(tx, issue); err != nil {
			return err
		}
		if err := tx.MarkAdminNotificationsReadByTarget("quality_issue", issue.ID, now); err != nil {
			return err
		}
		return tx.AppendAdminAudit(audit)
	})
	if err != nil {
		return nil, err
	}
	return issue, nil
}
