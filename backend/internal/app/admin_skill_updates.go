package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/skills"

	"gorm.io/gorm"
)

// 后台技能更新审核：自动检查只登记候选，管理员审核通过后才切换在线版本，并记录审计事件。
// 后台提醒收件箱承载技能更新提醒，读取不写审计，标记已读只改提醒状态。

const skillUpdateStaleClaimWindow = 10 * time.Minute

type AdminSkillUpdateListRequest struct {
	Status   string `json:"status"`
	Source   string `json:"source"`
	SkillID  string `json:"skillId"`
	Page     int    `json:"page"`
	PageSize int    `json:"pageSize"`
}

type AdminSkillUpdateItem struct {
	ID                    string                     `json:"id"`
	SkillID               string                     `json:"skillId"`
	SkillName             string                     `json:"skillName"`
	Source                string                     `json:"source"`
	SourceLabel           string                     `json:"sourceLabel"`
	CurrentVersionID      string                     `json:"currentVersionId,omitempty"`
	CurrentContentHash    string                     `json:"currentContentHash,omitempty"`
	CandidateVersionID    string                     `json:"candidateVersionId,omitempty"`
	CandidateVersionLabel string                     `json:"candidateVersionLabel"`
	CandidateContentHash  string                     `json:"candidateContentHash"`
	CandidateCommit       string                     `json:"candidateCommit,omitempty"`
	FileCount             int                        `json:"fileCount"`
	TotalBytes            int64                      `json:"totalBytes"`
	Summary               *skills.SkillUpdateSummary `json:"summary,omitempty"`
	Status                string                     `json:"status"`
	DetectedAt            time.Time                  `json:"detectedAt"`
	ReviewedBy            string                     `json:"reviewedBy,omitempty"`
	ReviewedAt            *time.Time                 `json:"reviewedAt,omitempty"`
	ReviewNote            string                     `json:"reviewNote,omitempty"`
	AppliedVersionID      string                     `json:"appliedVersionId,omitempty"`
}

type AdminSkillUpdateList struct {
	Items        []AdminSkillUpdateItem `json:"items"`
	Total        int64                  `json:"total"`
	Page         int                    `json:"page"`
	PageSize     int                    `json:"pageSize"`
	PendingCount int64                  `json:"pendingCount"`
}

type AdminSkillUpdateReviewRequest struct {
	Note string `json:"note"`
}

type AdminSkillCheckRequest struct {
	SkillID string `json:"skillId"`
}

type AdminSkillCheckResult struct {
	SkillID string `json:"skillId"`
	Pending bool   `json:"pending"`
}

type AdminSkillVersionItem struct {
	ID           string    `json:"id"`
	VersionLabel string    `json:"versionLabel"`
	ContentHash  string    `json:"contentHash"`
	FileCount    int       `json:"fileCount"`
	TotalBytes   int64     `json:"totalBytes"`
	SourceCommit string    `json:"sourceCommit,omitempty"`
	CreatedAt    time.Time `json:"createdAt"`
}

type AdminSkillVersionList struct {
	SkillID          string                  `json:"skillId"`
	CurrentVersionID string                  `json:"currentVersionId"`
	Items            []AdminSkillVersionItem `json:"items"`
	Total            int64                   `json:"total"`
	Page             int                     `json:"page"`
	PageSize         int                     `json:"pageSize"`
}

type AdminSkillRollbackRequest struct {
	VersionID        string `json:"versionId"`
	CurrentVersionID string `json:"currentVersionId"`
}

type AdminSkillRollbackResult struct {
	SkillID   string `json:"skillId"`
	VersionID string `json:"versionId"`
}

func (s *Service) AdminCheckSkillUpdates(ctx context.Context, actor *model.User, req AdminSkillCheckRequest) (*AdminSkillCheckResult, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	id := strings.TrimSpace(req.SkillID)
	pending, err := s.skillDomain().CheckSkillUpdates(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	return &AdminSkillCheckResult{SkillID: id, Pending: pending}, nil
}

func (s *Service) AdminSkillVersions(actor *model.User, id string, page, pageSize int) (*AdminSkillVersionList, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	if err := s.skillDomain().RequireAdministrator(actor.ID); err != nil {
		return nil, err
	}
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, kernel.BadAuthRequest("请指定技能")
	}
	skill, err := s.repo.SkillAnyStatus(id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("技能不存在或已删除")
	}
	if err != nil {
		return nil, err
	}
	page, pageSize = normalizeAdminPage(page, pageSize)
	rows, total, err := s.repo.SkillVersionHistory(id, page, pageSize)
	if err != nil {
		return nil, err
	}
	items := make([]AdminSkillVersionItem, 0, len(rows))
	for _, v := range rows {
		items = append(items, AdminSkillVersionItem{
			ID: v.ID, VersionLabel: v.VersionLabel, ContentHash: v.ContentHash, FileCount: v.FileCount,
			TotalBytes: v.TotalBytes, SourceCommit: v.SourceCommit, CreatedAt: v.CreatedAt,
		})
	}
	return &AdminSkillVersionList{SkillID: id, CurrentVersionID: skill.CurrentVersionID, Items: items, Total: total, Page: page, PageSize: pageSize}, nil
}

func (s *Service) AdminRollbackSkillVersion(actor *model.User, id string, req AdminSkillRollbackRequest) (*AdminSkillRollbackResult, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	id = strings.TrimSpace(id)
	current, target := strings.TrimSpace(req.CurrentVersionID), strings.TrimSpace(req.VersionID)
	audit, err := newAdminAuditEvent(actor, "skill.version.rollback", "skill", id, "回滚技能版本", map[string]string{
		"currentVersionId": current, "targetVersionId": target,
	})
	if err != nil {
		return nil, err
	}
	versionID, err := s.skillDomain().RollbackSkillVersion(actor, id, current, target, audit)
	if err != nil {
		return nil, err
	}
	return &AdminSkillRollbackResult{SkillID: id, VersionID: versionID}, nil
}

type AdminNotificationListRequest struct {
	Status   string `json:"status"`
	Kind     string `json:"kind"`
	Page     int    `json:"page"`
	PageSize int    `json:"pageSize"`
}

type AdminNotificationItem struct {
	ID         string     `json:"id"`
	Kind       string     `json:"kind"`
	Title      string     `json:"title"`
	Body       string     `json:"body"`
	TargetType string     `json:"targetType,omitempty"`
	TargetID   string     `json:"targetId,omitempty"`
	Link       string     `json:"link,omitempty"`
	Status     string     `json:"status"`
	PushedAt   *time.Time `json:"pushedAt,omitempty"`
	PushError  string     `json:"pushError,omitempty"`
	CreatedAt  time.Time  `json:"createdAt"`
}

type AdminNotificationList struct {
	Items       []AdminNotificationItem `json:"items"`
	Total       int64                   `json:"total"`
	Page        int                     `json:"page"`
	PageSize    int                     `json:"pageSize"`
	UnreadCount int64                   `json:"unreadCount"`
}

type AdminNotificationReadResult struct {
	ID          string `json:"id,omitempty"`
	Read        bool   `json:"read"`
	UnreadCount int64  `json:"unreadCount"`
}

func adminSkillUpdateItem(row *model.SkillUpdateCandidate) AdminSkillUpdateItem {
	item := AdminSkillUpdateItem{
		ID: row.ID, SkillID: row.SkillID, SkillName: row.SkillName, Source: row.Source, SourceLabel: skills.SkillUpdateSourceLabel(row.Source),
		CurrentVersionID: row.CurrentVersionID, CurrentContentHash: row.CurrentContentHash,
		CandidateVersionID: row.CandidateVersionID, CandidateVersionLabel: row.CandidateVersionLabel,
		CandidateContentHash: row.CandidateContentHash, CandidateCommit: row.CandidateCommit,
		FileCount: row.FileCount, TotalBytes: row.TotalBytes, Status: row.Status, DetectedAt: row.DetectedAt,
		ReviewedBy: row.ReviewedBy, ReviewedAt: row.ReviewedAt, ReviewNote: row.ReviewNote, AppliedVersionID: row.AppliedVersionID,
	}
	if strings.TrimSpace(row.SummaryJSON) != "" {
		var summary skills.SkillUpdateSummary
		if json.Unmarshal([]byte(row.SummaryJSON), &summary) == nil {
			item.Summary = &summary
		}
	}
	return item
}

func (s *Service) AdminSkillUpdateCandidates(actor *model.User, req AdminSkillUpdateListRequest) (*AdminSkillUpdateList, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	page, pageSize := normalizeAdminPage(req.Page, req.PageSize)
	_ = s.repo.RevertStaleSkillUpdateClaims(time.Now().UTC().Add(-skillUpdateStaleClaimWindow))
	rows, total, err := s.repo.AdminSkillUpdateCandidates(repository.AdminSkillUpdateFilter{
		Status: strings.TrimSpace(req.Status), Source: strings.TrimSpace(req.Source), SkillID: strings.TrimSpace(req.SkillID),
		Page: page, PageSize: pageSize,
	})
	if err != nil {
		return nil, err
	}
	_, pending, err := s.repo.AdminSkillUpdateCandidates(repository.AdminSkillUpdateFilter{Status: model.SkillUpdateCandidatePending, Page: 1, PageSize: 1})
	if err != nil {
		return nil, err
	}
	items := make([]AdminSkillUpdateItem, 0, len(rows))
	for index := range rows {
		items = append(items, adminSkillUpdateItem(&rows[index]))
	}
	return &AdminSkillUpdateList{Items: items, Total: total, Page: page, PageSize: pageSize, PendingCount: pending}, nil
}

// AdminApproveSkillUpdate 审核通过候选并切换在线版本；基线变化或暂存包缺失时返回冲突并释放占用。
func (s *Service) AdminApproveSkillUpdate(actor *model.User, id string, req AdminSkillUpdateReviewRequest) (*AdminSkillUpdateItem, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	id = strings.TrimSpace(id)
	candidate, err := s.repo.SkillUpdateCandidate(id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("更新候选不存在")
	}
	if err != nil {
		return nil, err
	}
	switch candidate.Status {
	case model.SkillUpdateCandidatePending:
	case model.SkillUpdateCandidateApplying:
		return nil, kernel.WrapAppError(http.StatusConflict, "该更新正在审核中，请稍后刷新", nil)
	default:
		return nil, kernel.WrapAppError(http.StatusConflict, "该更新已处理，无需重复审核", nil)
	}
	note := truncateRunes(strings.TrimSpace(req.Note), 500)
	claimed, err := s.repo.ClaimSkillUpdateCandidate(id, actor.ID, time.Now().UTC())
	if err != nil {
		return nil, err
	}
	if !claimed {
		return nil, kernel.WrapAppError(http.StatusConflict, "该更新已被其他管理员处理，请刷新后查看", nil)
	}
	appliedVersion := ""
	switch candidate.Source {
	case model.SkillUpdateSourceGitHub, model.SkillUpdateSourceBuiltin:
		updated, applyErr := s.skillDomain().ApplySkillUpdateCandidate(actor, candidate)
		if applyErr == nil {
			appliedVersion = updated.CurrentVersionID
		}
		err = applyErr
	case model.SkillUpdateSourceEcommerceCurated:
		appliedVersion, err = s.applyEcommerceCuratedCandidate(candidate)
	case model.SkillUpdateSourceEcommerceInstalled:
		appliedVersion, err = s.applyEcommerceInstalledCandidate(candidate)
	default:
		err = kernel.BadAuthRequest("该更新候选不支持审核")
	}
	if err != nil {
		_ = s.repo.ReleaseSkillUpdateCandidateClaim(id, time.Now().UTC())
		return nil, err
	}
	now := time.Now().UTC()
	if _, err := s.repo.MarkSkillUpdateCandidateApplied(id, actor.ID, note, appliedVersion, now); err != nil {
		return nil, err
	}
	_ = s.repo.MarkAdminNotificationsReadByTarget("skill_update", id, now)
	_ = s.appendAdminAudit(actor, "skill.update.approve", "skill_update_candidate", id, "审核通过技能更新："+candidate.SkillName, map[string]any{
		"source": candidate.Source, "skillId": candidate.SkillID, "candidateVersion": candidate.CandidateVersionLabel, "appliedVersionId": appliedVersion,
	})
	updated, err := s.repo.SkillUpdateCandidate(id)
	if err != nil {
		return nil, err
	}
	item := adminSkillUpdateItem(updated)
	return &item, nil
}

// AdminRejectSkillUpdate 拒绝候选并清理暂存包，在线版本保持不变。
func (s *Service) AdminRejectSkillUpdate(actor *model.User, id string, req AdminSkillUpdateReviewRequest) (*AdminSkillUpdateItem, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	id = strings.TrimSpace(id)
	candidate, err := s.repo.SkillUpdateCandidate(id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("更新候选不存在")
	}
	if err != nil {
		return nil, err
	}
	note := truncateRunes(strings.TrimSpace(req.Note), 500)
	now := time.Now().UTC()
	rejected, err := s.repo.MarkSkillUpdateCandidateRejected(id, actor.ID, note, now)
	if err != nil {
		return nil, err
	}
	if !rejected {
		return nil, kernel.WrapAppError(http.StatusConflict, "该更新已处理或正在审核中，请刷新后查看", nil)
	}
	s.removeSkillUpdateCandidateFile(candidate)
	_ = s.repo.MarkAdminNotificationsReadByTarget("skill_update", id, now)
	_ = s.appendAdminAudit(actor, "skill.update.reject", "skill_update_candidate", id, "拒绝技能更新："+candidate.SkillName, map[string]any{
		"source": candidate.Source, "skillId": candidate.SkillID, "candidateVersion": candidate.CandidateVersionLabel,
	})
	updated, err := s.repo.SkillUpdateCandidate(id)
	if err != nil {
		return nil, err
	}
	item := adminSkillUpdateItem(updated)
	return &item, nil
}

func (s *Service) removeSkillUpdateCandidateFile(candidate *model.SkillUpdateCandidate) {
	if candidate == nil {
		return
	}
	switch candidate.Source {
	case model.SkillUpdateSourceGitHub, model.SkillUpdateSourceBuiltin:
		s.skillDomain().RemoveStagedSkillUpdateFile(candidate)
	case model.SkillUpdateSourceEcommerceInstalled:
		s.removeStagedEcommerceFile(candidate)
	}
}

func (s *Service) AdminNotifications(actor *model.User, req AdminNotificationListRequest) (*AdminNotificationList, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	page, pageSize := normalizeAdminPage(req.Page, req.PageSize)
	rows, total, err := s.repo.AdminNotifications(repository.AdminNotificationFilter{
		Status: strings.TrimSpace(req.Status), Kind: strings.TrimSpace(req.Kind), Page: page, PageSize: pageSize,
	})
	if err != nil {
		return nil, err
	}
	unread, err := s.repo.AdminNotificationUnreadCount()
	if err != nil {
		return nil, err
	}
	items := make([]AdminNotificationItem, 0, len(rows))
	for _, row := range rows {
		items = append(items, AdminNotificationItem{
			ID: row.ID, Kind: row.Kind, Title: row.Title, Body: row.Body, TargetType: row.TargetType, TargetID: row.TargetID,
			Link: row.Link, Status: row.Status, PushedAt: row.PushedAt, PushError: row.PushError, CreatedAt: row.CreatedAt,
		})
	}
	return &AdminNotificationList{Items: items, Total: total, Page: page, PageSize: pageSize, UnreadCount: unread}, nil
}

func (s *Service) AdminMarkNotificationRead(actor *model.User, id string) (*AdminNotificationReadResult, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, kernel.BadAuthRequest("请指定提醒")
	}
	if _, err := s.repo.AdminNotification(id); errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("提醒不存在")
	} else if err != nil {
		return nil, err
	}
	if _, err := s.repo.MarkAdminNotificationRead(id, time.Now().UTC()); err != nil {
		return nil, err
	}
	unread, err := s.repo.AdminNotificationUnreadCount()
	if err != nil {
		return nil, err
	}
	return &AdminNotificationReadResult{ID: id, Read: true, UnreadCount: unread}, nil
}

func (s *Service) AdminMarkAllNotificationsRead(actor *model.User) (*AdminNotificationReadResult, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	if _, err := s.repo.MarkAllAdminNotificationsRead(time.Now().UTC()); err != nil {
		return nil, err
	}
	return &AdminNotificationReadResult{Read: true, UnreadCount: 0}, nil
}
