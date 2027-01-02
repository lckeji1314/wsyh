package repository

import (
	"errors"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

// These are authorization references, not wallet entries. A grant covers all
// its native orders. Only grants and standalone Agent orders reduce the cap.
func (r *Repository) AgentProductionExposure(userID, productionID, grantID, exceptTaskID string) (int64, error) {
	if !productionKeysValid(userID, productionID) {
		return 0, gorm.ErrInvalidData
	}
	q := r.db.Model(&model.AgentProductionBinding{}).Where("user_id = ? AND production_id = ? AND domain = ?", userID, productionID, "budget")
	if grantID != "" {
		q = q.Where("action = ? AND object_id = ?", "allocation", grantID)
	} else {
		q = q.Where("action IN ?", []string{"grant", "debit"})
		if exceptTaskID != "" {
			// Dispatch may exclude its own order only. Old attempts stay committed.
			q = q.Where("NOT (task_id = ? AND order_id IN (?))", exceptTaskID, r.db.Model(&model.Task{}).Select("billing_order_id").Where("id = ? AND user_id = ?", exceptTaskID, userID))
		}
	}
	var result struct {
		Used     int64
		Smallest int64
	}
	if err := q.Select("COALESCE(SUM(authorized_microcredits),0) AS used, COALESCE(MIN(authorized_microcredits),0) AS smallest").Scan(&result).Error; err != nil {
		return 0, err
	}
	if result.Used < 0 || result.Smallest < 0 {
		return 0, gorm.ErrInvalidData
	}
	return result.Used, nil
}

// Ordinary Agent orders already appear in CloudAgentBudgetRecords. Only
// grants are added to those run totals, never the orders beneath a grant.
func (r *Repository) AgentProductionRunGrants(userID, productionID, runID string) (int64, error) {
	if !productionKeysValid(userID, productionID, runID) {
		return 0, gorm.ErrInvalidData
	}
	var result struct {
		Used     int64
		Smallest int64
	}
	err := r.db.Model(&model.AgentProductionBinding{}).
		Where("user_id = ? AND production_id = ? AND run_id = ? AND domain = ? AND action = ?", userID, productionID, runID, "budget", "grant").
		Select("COALESCE(SUM(authorized_microcredits),0) AS used, COALESCE(MIN(authorized_microcredits),0) AS smallest").Scan(&result).Error
	if err != nil {
		return 0, err
	}
	if result.Used < 0 || result.Smallest < 0 {
		return 0, gorm.ErrInvalidData
	}
	return result.Used, nil
}

// A prepared quote cannot be activated via a native screen while an Agent
// approval is still missing. Manual jobs have neither reference.
func (r *Repository) AgentProductionJobLink(userID, domain, nativeID, jobKey string) (*model.AgentProductionBinding, error) {
	if !productionKeysValid(userID, domain, nativeID, jobKey) {
		return nil, gorm.ErrInvalidData
	}
	var link model.AgentProductionBinding
	err := r.db.Where("user_id = ? AND (operation_key = ? OR (domain = ? AND native_job_id = ?))", userID, jobKey, domain, nativeID).
		Order("CASE WHEN domain = 'budget' THEN 0 ELSE 1 END").Take(&link).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	// Some standalone SQLite components use only their native schema. Never
	// treat a broken, partially migrated production schema as unbound.
	if err != nil && r.Dialect() == "sqlite" && strings.Contains(err.Error(), "no such table: agent_production_bindings") && !r.db.Migrator().HasTable(&model.AgentProduction{}) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if link.Domain != "budget" || link.Action != "job" || link.OperationKey != jobKey || link.NativeJobID != nativeID {
		return nil, ErrCreationConflict
	}
	return &link, nil
}

// A production may have many episodes and thousands of orders. Keep only a
// page of receipt fields in memory. Missing tasks are legal after archival;
// an order that no longer matches the exact owner and task is not proof of
// spend and must remain visible as an anomaly.
type AgentProductionCharge struct {
	model.BillingOrder
	CursorKey       string
	NativeType      string
	NativeOperation string
	NativeApproval  string
	NativeRun       string
}

func (r *Repository) AgentProductionCharges(userID, productionID, cursor string) ([]AgentProductionCharge, error) {
	if !productionKeysValid(userID, productionID) {
		return nil, gorm.ErrInvalidData
	}
	var rows []AgentProductionCharge
	q := r.db.Table("agent_production_bindings AS b").
		Joins("LEFT JOIN billing_orders AS o ON o.id = b.order_id AND o.task_id = b.task_id AND o.user_id = b.user_id").
		Joins("LEFT JOIN tasks AS t ON t.id = b.task_id AND t.user_id = b.user_id").
		Where("b.user_id = ? AND b.production_id = ? AND b.domain = ? AND b.action IN ?", userID, productionID, "budget", []string{"debit", "allocation"})
	if cursor != "" {
		q = q.Where("b.id > ?", cursor)
	}
	err := q.Select("b.id AS cursor_key,b.authorized_microcredits AS charge_limit_microcredits," +
		"t.type AS native_type,t.operation AS native_operation,t.approval_id AS native_approval,t.agent_run_id AS native_run," +
		"o.id,o.task_id,o.status,o.capability,o.amount_microcredits,o.actual_amount_microcredits,o.reserved_amount_microcredits,o.refunded_amount_microcredits," +
		"o.usage_available,o.usage_source,o.input_tokens,o.output_tokens,o.cached_tokens,o.cache_write_tokens").
		Order("b.id ASC").Limit(128).Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	// A poll may contain the only provider usage receipt. Do not infer it
	// from estimates or a preceding purchase for the same task.
	missing := make(map[string]*model.BillingOrder)
	var ids []string
	for i := range rows {
		o := &rows[i].BillingOrder
		if o.ID != "" && (!o.UsageAvailable || o.UsageSource != "provider") {
			missing[o.ID] = o
			ids = append(ids, o.ID)
		}
	}
	if len(ids) == 0 {
		return rows, nil
	}
	const fields = "task_id,billing_order_id,input_tokens,output_tokens,cached_tokens,cache_write_tokens"
	latest := r.db.Model(&model.ApiCallLog{}).Select(fields+", ROW_NUMBER() OVER (PARTITION BY billing_order_id ORDER BY created_at DESC,id DESC) AS usage_rank").
		Where("user_id = ? AND billing_order_id IN ? AND status = ? AND usage_available = ?", userID, ids, model.ApiCallStatusSucceeded, true)
	var logs []model.ApiCallLog
	if err := r.db.Table("(?) AS usage_rows", latest).Select(fields).Where("usage_rank = 1").Find(&logs).Error; err != nil {
		return nil, err
	}
	for _, log := range logs {
		if o := missing[log.BillingOrderID]; o != nil && o.TaskID == log.TaskID {
			o.UsageAvailable, o.UsageSource = true, "provider"
			o.InputTokens, o.OutputTokens, o.CachedTokens, o.CacheWriteTokens = log.InputTokens, log.OutputTokens, log.CachedTokens, log.CacheWriteTokens
		}
	}
	return rows, nil
}
