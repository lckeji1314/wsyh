package repository

import (
	"errors"
	"strings"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type AdminSkillUpdateFilter struct {
	Status   string
	Source   string
	SkillID  string
	Page     int
	PageSize int
}

func (r *Repository) SkillHasVersionContent(skillID, hash string) (bool, error) {
	var count int64
	err := r.db.Model(&model.SkillVersion{}).Where("skill_id = ? AND content_hash = ?", skillID, hash).Count(&count).Error
	return count > 0, err
}

func (r *Repository) SkillVersionHistory(skillID string, page, pageSize int) ([]model.SkillVersion, int64, error) {
	query := r.db.Model(&model.SkillVersion{}).Where("skill_id = ?", skillID)
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var rows []model.SkillVersion
	err := query.Order("created_at DESC, id DESC").Offset((page - 1) * pageSize).Limit(pageSize).Find(&rows).Error
	return rows, total, err
}

// 调用方已在回滚事务中更新并锁住技能。正在应用的候选由其审核者完成，回滚应返回冲突。
func (r *Repository) RetireSkillUpdateCandidates(skillID string) ([]model.SkillUpdateCandidate, bool, error) {
	return r.retireSkillUpdateCandidates(skillID, []string{model.SkillUpdateSourceGitHub, model.SkillUpdateSourceBuiltin})
}

func (r *Repository) RetireEcommerceSkillUpdateCandidates(skillID string) ([]model.SkillUpdateCandidate, bool, error) {
	return r.retireSkillUpdateCandidates(skillID, []string{model.SkillUpdateSourceEcommerceCurated, model.SkillUpdateSourceEcommerceInstalled})
}

func (r *Repository) retireSkillUpdateCandidates(skillID string, sources []string) ([]model.SkillUpdateCandidate, bool, error) {
	var rows []model.SkillUpdateCandidate
	if err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).
		Where("skill_id = ? AND source IN ? AND status IN ?", skillID, sources,
			[]string{model.SkillUpdateCandidatePending, model.SkillUpdateCandidateApplying}).
		Find(&rows).Error; err != nil {
		return nil, false, err
	}
	if len(rows) == 0 {
		return nil, true, nil
	}
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		if row.Status == model.SkillUpdateCandidateApplying {
			return nil, false, nil
		}
		ids = append(ids, row.ID)
	}
	result := r.db.Model(&model.SkillUpdateCandidate{}).Where("id IN ? AND status = ?", ids, model.SkillUpdateCandidatePending).
		Update("status", model.SkillUpdateCandidateSuperseded)
	if result.Error != nil || result.RowsAffected != int64(len(rows)) {
		return nil, false, result.Error
	}
	if err := r.db.Model(&model.AdminNotification{}).Where("target_type = ? AND target_id IN ? AND status = ?", "skill_update", ids, model.AdminNotificationStatusUnread).
		Update("status", model.AdminNotificationStatusRead).Error; err != nil {
		return nil, false, err
	}
	return rows, true, nil
}

// PendingSkillUpdateCandidates 返回某个技能在指定来源下的待审核候选，用于去重和覆盖旧候选。
func (r *Repository) PendingSkillUpdateCandidates(skillID, source string) ([]model.SkillUpdateCandidate, error) {
	var rows []model.SkillUpdateCandidate
	err := r.db.Where("skill_id = ? AND source = ? AND status IN ?", skillID, source, []string{model.SkillUpdateCandidatePending, model.SkillUpdateCandidateApplying}).
		Order("detected_at desc").Find(&rows).Error
	return rows, err
}

func (r *Repository) HasPendingSkillPackageUpdate(skill *model.Skill) (bool, error) {
	var matches int64
	err := r.db.Model(&model.SkillUpdateCandidate{}).
		Where("skill_id = ? AND source IN ? AND status IN ?", skill.ID,
			[]string{model.SkillUpdateSourceGitHub, model.SkillUpdateSourceBuiltin},
			[]string{model.SkillUpdateCandidatePending, model.SkillUpdateCandidateApplying}).
		Where("current_version_id = ? AND current_content_hash = ?", skill.CurrentVersionID, skill.ContentHash).
		Count(&matches).Error
	return matches != 0, err
}

// 精选包可由发行版或 GitHub 同时发现。两条路径指向同一线上包时共用内容审核结论。
func (r *Repository) HasSkillUpdateCandidate(skillID, source, versionID, currentHash, candidateHash string) (bool, error) {
	sources := []string{source}
	if source == model.SkillUpdateSourceGitHub || source == model.SkillUpdateSourceBuiltin {
		sources = []string{model.SkillUpdateSourceGitHub, model.SkillUpdateSourceBuiltin}
	}
	var matches int64
	err := r.db.Model(&model.SkillUpdateCandidate{}).
		Where("skill_id = ? AND source IN ? AND status IN ?", skillID, sources,
			[]string{model.SkillUpdateCandidatePending, model.SkillUpdateCandidateApplying, model.SkillUpdateCandidateRejected}).
		Where("current_version_id = ? AND current_content_hash = ? AND candidate_content_hash = ?", versionID, currentHash, candidateHash).
		Count(&matches).Error
	return matches > 0, err
}

// UpsertSkillUpdateCandidate 在锁定的线上版本下复核基线，避免下载期间的回滚被过期候选覆盖。
func (r *Repository) UpsertSkillUpdateCandidate(candidate *model.SkillUpdateCandidate) ([]model.SkillUpdateCandidate, bool, error) {
	if candidate.Source != model.SkillUpdateSourceGitHub && candidate.Source != model.SkillUpdateSourceBuiltin {
		return nil, false, errors.New("通用技能更新来源无效")
	}
	return r.upsertSkillUpdateCandidate(candidate, "", "")
}

// 电商方法按系统设置中的完整快照比较，锁顺序与审核和回滚保持一致。
func (r *Repository) UpsertEcommerceSkillUpdateCandidate(candidate *model.SkillUpdateCandidate, settingKey, expectedValueJSON string) ([]model.SkillUpdateCandidate, bool, error) {
	if (candidate.Source != model.SkillUpdateSourceEcommerceCurated && candidate.Source != model.SkillUpdateSourceEcommerceInstalled) ||
		settingKey == "" || expectedValueJSON == "" {
		return nil, false, errors.New("电商技能更新缺少有效的在线快照")
	}
	return r.upsertSkillUpdateCandidate(candidate, settingKey, expectedValueJSON)
}

func (r *Repository) upsertSkillUpdateCandidate(candidate *model.SkillUpdateCandidate, settingKey, expectedValueJSON string) (superseded []model.SkillUpdateCandidate, created bool, err error) {
	now := time.Now().UTC()
	if candidate.DetectedAt.IsZero() {
		candidate.DetectedAt = now
	}
	if candidate.CreatedAt.IsZero() {
		candidate.CreatedAt = now
	}
	candidate.UpdatedAt = now
	err = r.db.Transaction(func(tx *gorm.DB) error {
		if settingKey != "" {
			var setting model.SystemSetting
			if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Select("value_json").
				Where("key = ?", settingKey).Take(&setting).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return nil
				}
				return err
			}
			if setting.ValueJSON != expectedValueJSON {
				return nil
			}
		} else {
			var skill model.Skill
			if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Select("current_version_id", "content_hash").
				First(&skill, "id = ?", candidate.SkillID).Error; err != nil {
				return err
			}
			if skill.CurrentVersionID != candidate.CurrentVersionID || skill.ContentHash != candidate.CurrentContentHash {
				return nil
			}
		}
		known, err := New(tx).HasSkillUpdateCandidate(candidate.SkillID, candidate.Source, candidate.CurrentVersionID, candidate.CurrentContentHash, candidate.CandidateContentHash)
		if err != nil || known {
			return err
		}
		var pending []model.SkillUpdateCandidate
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("skill_id = ? AND source = ? AND status = ?", candidate.SkillID, candidate.Source, model.SkillUpdateCandidatePending).
			Order("detected_at desc").Find(&pending).Error; err != nil {
			return err
		}
		if len(pending) > 0 {
			ids := make([]string, 0, len(pending))
			for _, existing := range pending {
				ids = append(ids, existing.ID)
			}
			if err := tx.Model(&model.SkillUpdateCandidate{}).Where("id IN ? AND status = ?", ids, model.SkillUpdateCandidatePending).
				Updates(map[string]any{"status": model.SkillUpdateCandidateSuperseded, "updated_at": now}).Error; err != nil {
				return err
			}
			if err := tx.Model(&model.AdminNotification{}).Where("target_type = ? AND target_id IN ? AND status = ?", "skill_update", ids, model.AdminNotificationStatusUnread).
				Update("status", model.AdminNotificationStatusRead).Error; err != nil {
				return err
			}
			superseded = pending
		}
		if err := tx.Create(candidate).Error; err != nil {
			return err
		}
		created = true
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	return superseded, created, nil
}

func (r *Repository) SkillUpdateCandidate(id string) (*model.SkillUpdateCandidate, error) {
	var row model.SkillUpdateCandidate
	if err := r.db.First(&row, "id = ?", id).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) AdminSkillUpdateCandidates(filter AdminSkillUpdateFilter) ([]model.SkillUpdateCandidate, int64, error) {
	query := r.db.Model(&model.SkillUpdateCandidate{})
	if filter.Status != "" {
		query = query.Where("status = ?", filter.Status)
	}
	if filter.Source != "" {
		query = query.Where("source = ?", filter.Source)
	}
	if filter.SkillID != "" {
		query = query.Where("skill_id = ?", filter.SkillID)
	}
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	limit := filter.PageSize
	if limit <= 0 {
		limit = 20
	}
	offset := 0
	if filter.Page > 1 {
		offset = (filter.Page - 1) * limit
	}
	var rows []model.SkillUpdateCandidate
	order := "CASE status WHEN '" + model.SkillUpdateCandidatePending + "' THEN 0 WHEN '" + model.SkillUpdateCandidateApplying + "' THEN 1 ELSE 2 END, detected_at desc"
	if err := query.Order(order).Limit(limit).Offset(offset).Find(&rows).Error; err != nil {
		return nil, 0, err
	}
	return rows, total, nil
}

// ClaimSkillUpdateCandidate 把候选从 pending 原子切换为 applying，保证同一候选只有一个管理员在审核应用。
func (r *Repository) ClaimSkillUpdateCandidate(id, actorID string, now time.Time) (bool, error) {
	result := r.db.Model(&model.SkillUpdateCandidate{}).
		Where("id = ? AND status = ?", id, model.SkillUpdateCandidatePending).
		Updates(map[string]any{"status": model.SkillUpdateCandidateApplying, "reviewed_by": actorID, "updated_at": now})
	return result.RowsAffected == 1, result.Error
}

func (r *Repository) ReleaseSkillUpdateCandidateClaim(id string, now time.Time) error {
	return r.db.Model(&model.SkillUpdateCandidate{}).
		Where("id = ? AND status = ?", id, model.SkillUpdateCandidateApplying).
		Updates(map[string]any{"status": model.SkillUpdateCandidatePending, "updated_at": now}).Error
}

// RevertStaleSkillUpdateClaims 释放长时间停留在 applying 的候选，避免进程中断后候选永久卡住。
func (r *Repository) RevertStaleSkillUpdateClaims(cutoff time.Time) error {
	return r.db.Model(&model.SkillUpdateCandidate{}).
		Where("status = ? AND updated_at < ?", model.SkillUpdateCandidateApplying, cutoff).
		Updates(map[string]any{"status": model.SkillUpdateCandidatePending}).Error
}

func (r *Repository) MarkSkillUpdateCandidateApplied(id, actorID, note, appliedVersionID string, now time.Time) (bool, error) {
	result := r.db.Model(&model.SkillUpdateCandidate{}).
		Where("id = ? AND status = ?", id, model.SkillUpdateCandidateApplying).
		Updates(map[string]any{
			"status": model.SkillUpdateCandidateApplied, "reviewed_by": actorID, "reviewed_at": now, "review_note": note,
			"applied_version_id": appliedVersionID, "updated_at": now,
		})
	return result.RowsAffected == 1, result.Error
}

func (r *Repository) MarkSkillUpdateCandidateRejected(id, actorID, note string, now time.Time) (bool, error) {
	result := r.db.Model(&model.SkillUpdateCandidate{}).
		Where("id = ? AND status = ?", id, model.SkillUpdateCandidatePending).
		Updates(map[string]any{"status": model.SkillUpdateCandidateRejected, "reviewed_by": actorID, "reviewed_at": now, "review_note": note, "updated_at": now})
	return result.RowsAffected == 1, result.Error
}

// CreateAdminNotificationIfAbsent 按 DedupeKey 去重写入后台提醒；已存在（含并发写入冲突）时返回 false。
func (r *Repository) CreateAdminNotificationIfAbsent(row *model.AdminNotification) (bool, error) {
	var count int64
	if err := r.db.Model(&model.AdminNotification{}).Where("dedupe_key = ?", row.DedupeKey).Count(&count).Error; err != nil {
		return false, err
	}
	if count > 0 {
		return false, nil
	}
	if err := r.db.Create(row).Error; err != nil {
		var again int64
		if retryErr := r.db.Model(&model.AdminNotification{}).Where("dedupe_key = ?", row.DedupeKey).Count(&again).Error; retryErr == nil && again > 0 {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

func (r *Repository) AdminNotification(id string) (*model.AdminNotification, error) {
	var row model.AdminNotification
	if err := r.db.First(&row, "id = ?", id).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

type AdminNotificationFilter struct {
	Status   string
	Kind     string
	Page     int
	PageSize int
}

func (r *Repository) AdminNotifications(filter AdminNotificationFilter) ([]model.AdminNotification, int64, error) {
	query := r.db.Model(&model.AdminNotification{})
	if filter.Status != "" {
		query = query.Where("status = ?", filter.Status)
	}
	if filter.Kind != "" {
		query = query.Where("kind = ?", filter.Kind)
	}
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	limit := filter.PageSize
	if limit <= 0 {
		limit = 20
	}
	offset := 0
	if filter.Page > 1 {
		offset = (filter.Page - 1) * limit
	}
	var rows []model.AdminNotification
	if err := query.Order("created_at desc").Limit(limit).Offset(offset).Find(&rows).Error; err != nil {
		return nil, 0, err
	}
	return rows, total, nil
}

func (r *Repository) AdminNotificationUnreadCount() (int64, error) {
	var count int64
	err := r.db.Model(&model.AdminNotification{}).Where("status = ?", model.AdminNotificationStatusUnread).Count(&count).Error
	return count, err
}

func (r *Repository) MarkAdminNotificationRead(id string, now time.Time) (bool, error) {
	result := r.db.Model(&model.AdminNotification{}).Where("id = ?", id).Updates(map[string]any{"status": model.AdminNotificationStatusRead, "updated_at": now})
	return result.RowsAffected == 1, result.Error
}

func (r *Repository) MarkAllAdminNotificationsRead(now time.Time) (int64, error) {
	result := r.db.Model(&model.AdminNotification{}).Where("status = ?", model.AdminNotificationStatusUnread).Updates(map[string]any{"status": model.AdminNotificationStatusRead, "updated_at": now})
	return result.RowsAffected, result.Error
}

// MarkAdminNotificationsReadByTarget 在候选被审核后把对应提醒标为已读。
func (r *Repository) MarkAdminNotificationsReadByTarget(targetType, targetID string, now time.Time) error {
	if strings.TrimSpace(targetType) == "" || strings.TrimSpace(targetID) == "" {
		return nil
	}
	return r.db.Model(&model.AdminNotification{}).
		Where("target_type = ? AND target_id = ? AND status = ?", targetType, targetID, model.AdminNotificationStatusUnread).
		Updates(map[string]any{"status": model.AdminNotificationStatusRead, "updated_at": now}).Error
}

func (r *Repository) MarkAdminNotificationPushed(id string, at time.Time) error {
	return r.db.Model(&model.AdminNotification{}).Where("id = ?", id).Updates(map[string]any{"pushed_at": at, "push_error": "", "updated_at": at}).Error
}

func (r *Repository) MarkAdminNotificationPushFailed(id, reason string, at time.Time) error {
	return r.db.Model(&model.AdminNotification{}).Where("id = ?", id).Updates(map[string]any{"push_error": reason, "updated_at": at}).Error
}

// UpsertSkillScriptApproval 按 (skill_id, version_id, path, sha256) 写入或更新脚本审核结论。
// 同一脚本摘要重复审核时保留原记录 ID，只刷新结论、审核人和备注。
func (r *Repository) UpsertSkillScriptApproval(row *model.SkillScriptApproval) error {
	now := time.Now().UTC()
	if row.CreatedAt.IsZero() {
		row.CreatedAt = now
	}
	row.UpdatedAt = now
	return r.db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "skill_id"}, {Name: "version_id"}, {Name: "path"}, {Name: "sha256"}},
		DoUpdates: clause.AssignmentColumns([]string{"manifest_sha256", "title", "type", "adapter", "status", "reviewed_by", "reviewed_at", "review_note", "updated_at"}),
	}).Create(row).Error
}

func (r *Repository) SkillScriptApproval(skillID, versionID, path, sha256 string) (*model.SkillScriptApproval, error) {
	var row model.SkillScriptApproval
	err := r.db.Where("skill_id = ? AND version_id = ? AND path = ? AND sha256 = ?", skillID, versionID, path, sha256).First(&row).Error
	if err != nil {
		return nil, err
	}
	return &row, nil
}

// SkillScriptApprovalsByVersions 返回一组冻结版本的全部审核记录，供后台列表与执行器清单匹配。
func (r *Repository) SkillScriptApprovalsByVersions(versionIDs []string) ([]model.SkillScriptApproval, error) {
	if len(versionIDs) == 0 {
		return nil, nil
	}
	var rows []model.SkillScriptApproval
	err := r.db.Where("version_id IN ?", versionIDs).Find(&rows).Error
	return rows, err
}

// ClaimBusinessScriptRun 同一业务作业的同一检查轮次只能领取一次，包括执行结果未知的情况。
func (r *Repository) ClaimBusinessScriptRun(row *model.SkillScriptRun) (bool, error) {
	if row == nil || row.ID == "" || row.ApprovalID == "" || row.RunID == "" || row.UserID == "" {
		return false, errors.New("业务脚本缺少运行标识")
	}
	result := r.db.Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "approval_id"}}, DoNothing: true,
	}).Create(row)
	return result.RowsAffected == 1, result.Error
}

// UpsertSkillScriptRun 按 approval_id 写入或更新一次脚本运行的生命周期元数据。
func (r *Repository) UpsertSkillScriptRun(row *model.SkillScriptRun) error {
	now := time.Now().UTC()
	if row.CreatedAt.IsZero() {
		row.CreatedAt = now
	}
	row.UpdatedAt = now
	return r.db.Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "approval_id"}},
		DoUpdates: clause.AssignmentColumns([]string{
			"skill_id", "version_id", "path", "sha256", "adapter", "status", "error_code", "output_status",
			"issue_count", "output_bytes", "duration_ms", "started_at", "finished_at", "updated_at",
		}),
	}).Create(row).Error
}

func (r *Repository) SkillScriptRunByApproval(approvalID string) (*model.SkillScriptRun, error) {
	var row model.SkillScriptRun
	if err := r.db.Where("approval_id = ?", approvalID).First(&row).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, gorm.ErrRecordNotFound
		}
		return nil, err
	}
	return &row, nil
}

type AdminSkillScriptRunFilter struct {
	Status   string
	SkillID  string
	Page     int
	PageSize int
}

func (r *Repository) AdminSkillScriptRuns(filter AdminSkillScriptRunFilter) ([]model.SkillScriptRun, int64, error) {
	query := r.db.Model(&model.SkillScriptRun{})
	if filter.Status != "" {
		query = query.Where("status = ?", filter.Status)
	}
	if filter.SkillID != "" {
		query = query.Where("skill_id = ?", filter.SkillID)
	}
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	limit := filter.PageSize
	if limit <= 0 {
		limit = 20
	}
	offset := 0
	if filter.Page > 1 {
		offset = (filter.Page - 1) * limit
	}
	var rows []model.SkillScriptRun
	if err := query.Order("created_at desc, id desc").Limit(limit).Offset(offset).Find(&rows).Error; err != nil {
		return nil, 0, err
	}
	return rows, total, nil
}
