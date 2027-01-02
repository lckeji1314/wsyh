package repository

import (
	"encoding/json"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/assets"
	"yingce/backend/internal/model"
)

func (r *Repository) CreateVideoSeries(row *model.VideoSeries) error {
	if row == nil || row.ID == "" || row.UserID == "" || row.Source == "" {
		return gorm.ErrInvalidData
	}
	next := *row
	// SQLite 用文本比较时间，报价过期边界和调度时间统一以 UTC 写入。
	now := r.db.NowFunc().UTC()
	if next.CreatedAt.IsZero() {
		next.CreatedAt = now
	}
	if next.UpdatedAt.IsZero() {
		next.UpdatedAt = now
	}
	next.CreatedAt = next.CreatedAt.UTC()
	next.UpdatedAt = next.UpdatedAt.UTC()
	next.LeaseUntil = next.LeaseUntil.UTC()
	err := r.Transaction(func(tx *Repository) error {
		if err := tx.db.Create(&next).Error; err != nil {
			return err
		}
		return tx.syncVideoSeriesResources(&next)
	})
	if err == nil {
		*row = next
	}
	return err
}

// VideoSeriesForUpdate 在派生报价的事务内锁定来源版本。SQLite 由事务串行化写入，
// PostgreSQL 下撤回操作需要等读取者完成，锁内仍须由调用方复核使用权。
func (r *Repository) VideoSeriesForUpdate(userID, id string, version int64) (*model.VideoSeries, error) {
	var source model.VideoSeries
	err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).
		Where("user_id = ? AND id = ? AND version = ?", userID, id, version).Take(&source).Error
	return &source, err
}

// VideoSeriesAttemptLogs 只读取判定重试需要的回执字段，不加载媒体内容和原始请求。
// 轮询终态已合并到 create 根记录，存在多个请求或交付记录时交由调用方保守处理。
func (r *Repository) VideoSeriesAttemptLogs(userID, taskID string) ([]model.ApiCallLog, error) {
	var logs []model.ApiCallLog
	err := r.db.Select("billing_order_id, channel_id, request_kind, method, status, status_code, error_code, provider_request_id, provider_status, poll_count").
		Where("user_id = ? AND task_id = ? AND capability = ? AND source = ?", userID, taskID, "video", "backend-task").
		Where("request_kind <> ?", "upload").Limit(2).Find(&logs).Error
	return logs, err
}

// 重算首份报价时在同一事务换发新的确认号，旧窗口无法继续提交旧报价。
func (r *Repository) ReplaceVideoSeriesQuote(userID, id string, next *model.VideoSeries) error {
	if next == nil || next.UserID != userID || next.Status != "quoted" || next.Version != 1 || next.ID == id {
		return gorm.ErrInvalidData
	}
	return r.Transaction(func(tx *Repository) error {
		result := tx.db.Where("id=? AND user_id=? AND status=? AND version=1", id, userID, "quoted").Delete(&model.VideoSeries{})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return gorm.ErrRecordNotFound
		}
		if err := tx.db.Where("series_id = ?", id).Delete(&model.VideoSeriesResource{}).Error; err != nil {
			return err
		}
		return tx.CreateVideoSeries(next)
	})
}

func (r *Repository) VideoSeries(userID, id string) (*model.VideoSeries, error) {
	var row model.VideoSeries
	err := r.db.Where("user_id = ? AND id = ?", userID, id).Take(&row).Error
	return &row, err
}

func (r *Repository) ListVideoSeries(userID, source, projectID string, limit, offset int) ([]model.VideoSeries, error) {
	rows := []model.VideoSeries{}
	if limit <= 0 {
		return rows, nil
	}
	// 数字人的空项目也是确定的作用域，不能省略项目条件。
	err := r.db.Where("user_id = ? AND source = ? AND project_id = ?", userID, source, projectID).
		Order("created_at DESC, id DESC").Offset(offset).Limit(limit).Find(&rows).Error
	return rows, err
}

func (r *Repository) DueVideoSeries(now time.Time, limit int) ([]model.VideoSeries, error) {
	rows := []model.VideoSeries{}
	if limit <= 0 {
		return rows, nil
	}
	// 释放租约后仍可指定最早调度时间。实际认领由 ClaimVideoSeries 复查版本和到期时间。
	err := r.db.Where("status IN ? AND (lease_until IS NULL OR lease_until <= ?)", []string{"running", "cancelling"}, now.UTC()).
		Order("lease_until, updated_at, id").Limit(limit).Find(&rows).Error
	return rows, err
}

// ExpireVideoSeriesQuotes 仅清理从未提交的旧报价。并发提交可能抢先变更版本，
// 删除时复查所有条件，引用清理只认实际删除并返回的批次 ID。
func (r *Repository) ExpireVideoSeriesQuotes(before time.Time) error {
	if before.IsZero() {
		return gorm.ErrInvalidData
	}
	before = before.UTC()
	return r.Transaction(func(tx *Repository) error {
		const expired = "version = 1 AND status = 'quoted' AND updated_at < ?"
		candidates := tx.db.Model(&model.VideoSeries{}).Select("id").Where(expired, before).
			Order("updated_at, id").Limit(100)
		if tx.Dialect() == "postgres" {
			candidates = candidates.Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"})
		}
		var removed []model.VideoSeries
		result := tx.db.Clauses(clause.Returning{Columns: []clause.Column{{Name: "id"}}}).
			Where("id IN (?)", candidates).Where(expired, before).Delete(&removed)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != int64(len(removed)) {
			return gorm.ErrInvalidData
		}
		if len(removed) == 0 {
			return nil
		}
		ids := make([]string, 0, len(removed))
		for _, row := range removed {
			ids = append(ids, row.ID)
		}
		return tx.db.Delete(&model.VideoSeriesResource{}, "series_id IN ?", ids).Error
	})
}

// ClaimVideoSeries 和 ReleaseVideoSeries 只更新调度信息，不产生业务版本或重算引用。
func (r *Repository) ClaimVideoSeries(row *model.VideoSeries, leaseID string, now, until time.Time) (bool, error) {
	if row == nil || row.UserID == "" || row.ID == "" || row.Version < 1 || leaseID == "" || now.IsZero() || !until.After(now) {
		return false, gorm.ErrInvalidData
	}
	result := r.db.Model(&model.VideoSeries{}).
		Where("user_id = ? AND id = ? AND version = ? AND status IN ?", row.UserID, row.ID, row.Version, []string{"running", "cancelling"}).
		Where("(lease_until IS NULL OR lease_until <= ?)", now.UTC()).
		UpdateColumns(map[string]any{"lease_id": leaseID, "lease_until": until.UTC()})
	if result.Error != nil || result.RowsAffected == 0 {
		return false, result.Error
	}
	row.LeaseID, row.LeaseUntil = leaseID, until.UTC()
	return true, nil
}

func (r *Repository) ReleaseVideoSeries(row *model.VideoSeries, until time.Time) error {
	if row == nil || row.UserID == "" || row.ID == "" || row.Version < 1 || row.LeaseID == "" {
		return gorm.ErrInvalidData
	}
	// 完成和失败时也要释放。版本或租约已经变化时，不触碰新持有者。
	result := r.db.Model(&model.VideoSeries{}).
		Where("user_id = ? AND id = ? AND version = ? AND lease_id = ?", row.UserID, row.ID, row.Version, row.LeaseID).
		UpdateColumns(map[string]any{"lease_id": "", "lease_until": until.UTC()})
	if result.Error == nil && result.RowsAffected == 1 {
		row.LeaseID, row.LeaseUntil = "", until.UTC()
	}
	return result.Error
}

func (r *Repository) UpdateVideoSeries(row *model.VideoSeries, expectedVersion int64) (bool, error) {
	if row == nil || row.ID == "" || row.UserID == "" || expectedVersion < 1 {
		return false, gorm.ErrInvalidData
	}
	next := *row
	next.Version = expectedVersion + 1
	next.LeaseUntil = next.LeaseUntil.UTC()
	var changed bool
	err := r.Transaction(func(tx *Repository) error {
		next.UpdatedAt = tx.db.NowFunc().UTC()
		query := tx.db.Model(&model.VideoSeries{}).
			Where("user_id = ? AND id = ? AND version = ?", next.UserID, next.ID, expectedVersion)
		// 认领操作不改版本。旧 worker 不能把进度写进已被其他实例接管的同一版本。
		if next.LeaseID != "" {
			query = query.Where("lease_id = ?", next.LeaseID)
		}
		result := query.Updates(map[string]any{
			"status": next.Status, "plan_json": next.PlanJSON, "state_json": next.StateJSON,
			"lease_id": next.LeaseID, "lease_until": next.LeaseUntil,
			"version": next.Version, "updated_at": next.UpdatedAt,
		})
		if result.Error != nil || result.RowsAffected == 0 {
			return result.Error
		}
		changed = true
		return tx.syncVideoSeriesResources(&next)
	})
	if err != nil || !changed {
		return false, err
	}
	*row = next
	return true, nil
}

// 只投影约定的素材字段，提示词、任务编号和错误正文中的字符串不构成引用。
func videoSeriesResourceIDs(row *model.VideoSeries) (map[string]struct{}, error) {
	var plan struct {
		BaseResourceID string `json:"baseResourceId"`
		Narration      *struct {
			ResourceID string `json:"resourceId"`
		} `json:"narration"`
		Parts []struct {
			References []struct {
				ResourceID string `json:"resourceId"`
			} `json:"references"`
		} `json:"parts"`
	}
	var state struct {
		OutputResourceID string `json:"outputResourceId"`
		Parts            []struct {
			ResourceID     string `json:"resourceId"`
			TailResourceID string `json:"tailResourceId"`
		} `json:"parts"`
	}
	if row.PlanJSON != "" {
		if err := json.Unmarshal([]byte(row.PlanJSON), &plan); err != nil {
			return nil, err
		}
	}
	if row.StateJSON != "" {
		if err := json.Unmarshal([]byte(row.StateJSON), &state); err != nil {
			return nil, err
		}
	}
	ids := make(map[string]struct{})
	add := func(id string) {
		if id = strings.TrimSpace(id); id != "" {
			ids[id] = struct{}{}
		}
	}
	add(plan.BaseResourceID)
	if plan.Narration != nil {
		add(plan.Narration.ResourceID)
	}
	add(state.OutputResourceID)
	for _, part := range plan.Parts {
		for _, ref := range part.References {
			add(ref.ResourceID)
		}
	}
	for _, part := range state.Parts {
		add(part.ResourceID)
		add(part.TailResourceID)
	}
	return ids, nil
}

// 调用方已在同一事务内创建或锁定批次。只增删变化的引用，续租不重建索引。
func (r *Repository) syncVideoSeriesResources(row *model.VideoSeries) error {
	pending, err := videoSeriesResourceIDs(row)
	if err != nil {
		return err
	}
	var existing []string
	if err := r.db.Model(&model.VideoSeriesResource{}).Where("series_id = ?", row.ID).Pluck("resource_id", &existing).Error; err != nil {
		return err
	}
	var removed []string
	for _, id := range existing {
		if _, keep := pending[id]; keep {
			delete(pending, id)
		} else {
			removed = append(removed, id)
		}
	}
	if len(removed) > 0 {
		if err := r.db.Delete(&model.VideoSeriesResource{}, "series_id = ? AND resource_id IN ?", row.ID, removed).Error; err != nil {
			return err
		}
	}
	if len(pending) == 0 {
		return nil
	}
	// 新占用和资源删除事务按相同顺序加锁，删除抢先提交时整次写入回滚。
	ids := assets.SortedIDs(pending)
	ready, err := r.CreativeResourcesReady(row.UserID, ids)
	if err != nil {
		return err
	}
	if !ready {
		return gorm.ErrRecordNotFound
	}
	refs := make([]model.VideoSeriesResource, 0, len(ids))
	for _, id := range ids {
		refs = append(refs, model.VideoSeriesResource{SeriesID: row.ID, ResourceID: id})
	}
	return r.db.CreateInBatches(refs, 200).Error
}

// DigitalHumanSeriesForTask 为未保留计划号的旧任务缩小查找范围。
// 文本匹配不是归属凭证，调用方须逐项核实计划中的真实任务 ID。
func (r *Repository) DigitalHumanSeriesForTask(userID, taskID string) ([]model.VideoSeries, error) {
	if userID == "" || taskID == "" {
		return nil, gorm.ErrInvalidData
	}
	var rows []model.VideoSeries
	err := r.db.Where("user_id = ? AND source = ? AND state_json LIKE ?", userID, "digital-human", "%"+taskID+"%").
		Order("created_at ASC, id ASC").Find(&rows).Error
	return rows, err
}

func (r *Repository) videoSeriesResourceReferences(userID string, ids []string) ([]ResourceDirectReference, error) {
	rows, err := r.db.Table("video_series_resources AS ref").
		Select("s.id, ref.resource_id, s.plan_json").
		Joins("JOIN video_series AS s ON s.id = ref.series_id").
		Where("s.user_id = ? AND ref.resource_id IN ?", userID, ids).Rows()
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var refs []ResourceDirectReference
	for rows.Next() {
		ref := ResourceDirectReference{Kind: "长视频"}
		var raw string
		if err := rows.Scan(&ref.ID, &ref.ResourceID, &raw); err != nil {
			return nil, err
		}
		var plan struct {
			Title string `json:"title"`
		}
		// 标题只用于提示，读取失败也保留占用。
		if json.Unmarshal([]byte(raw), &plan) == nil {
			ref.Title = plan.Title
		}
		refs = append(refs, ref)
	}
	return refs, rows.Err()
}
