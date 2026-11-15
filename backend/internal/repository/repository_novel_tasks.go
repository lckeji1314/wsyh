package repository

import (
	"database/sql"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

type NovelTaskCursor struct {
	CreatedAt time.Time
	ID        string
}

type NovelTaskSummary struct {
	TotalTasks           int64 `json:"totalTasks"`
	SettledTasks         int64 `json:"settledTasks"`
	PendingBillingTasks  int64 `json:"pendingBillingTasks"`
	RefundedTasks        int64 `json:"refundedTasks"`
	UncertainTasks       int64 `json:"uncertainTasks"`
	UnbilledTasks        int64 `json:"unbilledTasks"`
	ChargedMicrocredits  int64 `json:"chargedMicrocredits"`
	HeldMicrocredits     int64 `json:"heldMicrocredits"`
	RefundedMicrocredits int64 `json:"refundedMicrocredits"`
}

type NovelTaskPage struct {
	Tasks   []model.Task
	Orders  map[string]model.BillingOrder
	Summary NovelTaskSummary
	HasMore bool
}

// Each task contributes its currently associated order once. Matching both
// owners and task IDs prevents stale retry orders or foreign links from joining.
const novelTaskBillingJoin = "LEFT JOIN billing_orders ON billing_orders.id = tasks.billing_order_id AND billing_orders.user_id = tasks.user_id AND billing_orders.task_id = tasks.id"

func (r *Repository) NovelTasksPage(userID, projectID string, limit int, cursor *NovelTaskCursor) (*NovelTaskPage, error) {
	result := &NovelTaskPage{Tasks: []model.Task{}, Orders: map[string]model.BillingOrder{}}
	err := r.db.Transaction(func(tx *gorm.DB) error {
		projectTasks := func() *gorm.DB {
			return tx.Table("tasks").Joins(novelTaskBillingJoin).Where("tasks.user_id = ? AND tasks.project_id = ?", userID, projectID)
		}
		if err := projectTasks().Select(`
			COUNT(*) AS total_tasks,
			COALESCE(SUM(CASE WHEN billing_orders.status = 'settled' THEN 1 ELSE 0 END), 0) AS settled_tasks,
			COALESCE(SUM(CASE WHEN billing_orders.status IN ('reserved', 'running') THEN 1 ELSE 0 END), 0) AS pending_billing_tasks,
			COALESCE(SUM(CASE WHEN billing_orders.status = 'refunded' THEN 1 ELSE 0 END), 0) AS refunded_tasks,
			COALESCE(SUM(CASE WHEN billing_orders.status = 'uncertain' THEN 1 ELSE 0 END), 0) AS uncertain_tasks,
			COALESCE(SUM(CASE WHEN billing_orders.id IS NULL THEN 1 ELSE 0 END), 0) AS unbilled_tasks,
			COALESCE(SUM(CASE WHEN billing_orders.status = 'settled' THEN billing_orders.actual_amount_microcredits ELSE 0 END), 0) AS charged_microcredits,
			COALESCE(SUM(CASE WHEN billing_orders.status IN ('reserved', 'running', 'uncertain') THEN billing_orders.amount_microcredits ELSE 0 END), 0) AS held_microcredits,
			COALESCE(SUM(billing_orders.refunded_amount_microcredits), 0) AS refunded_microcredits
		`).Scan(&result.Summary).Error; err != nil {
			return err
		}

		query := tx.Model(&model.Task{}).
			Select("id", "user_id", "project_id", "type", "status", "stage", "progress", "operation", "model", "provider_cancel_status", "attempts", "started_at", "completed_at", "created_at", "updated_at", "billing_order_id").
			Where("user_id = ? AND project_id = ?", userID, projectID)
		if cursor != nil {
			query = query.Where("created_at < ? OR (created_at = ? AND id < ?)", cursor.CreatedAt, cursor.CreatedAt, cursor.ID)
		}
		if err := query.Order("created_at DESC, id DESC").Limit(limit + 1).Find(&result.Tasks).Error; err != nil {
			return err
		}
		if len(result.Tasks) > limit {
			result.HasMore = true
			result.Tasks = result.Tasks[:limit]
		}
		if len(result.Tasks) == 0 {
			return nil
		}
		ids := make([]string, len(result.Tasks))
		for i, task := range result.Tasks {
			ids[i] = task.ID
		}
		var orders []model.BillingOrder
		if err := projectTasks().
			Select("billing_orders.id", "billing_orders.task_id", "billing_orders.amount_microcredits", "billing_orders.actual_amount_microcredits", "billing_orders.refunded_amount_microcredits", "billing_orders.status").
			Where("tasks.id IN ? AND billing_orders.id IS NOT NULL", ids).Scan(&orders).Error; err != nil {
			return err
		}
		for _, order := range orders {
			result.Orders[order.TaskID] = order
		}
		return nil
	}, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	return result, err
}
