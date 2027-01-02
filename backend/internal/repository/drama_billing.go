package repository

import (
	"errors"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

// 在费率变化时不会执行 BindDramaJobTask，仍须拒绝并发取消或已被换绑的作业。
func (r *Repository) CheckDramaPriceJob(job *model.DramaJob) error {
	var existing model.DramaJob
	err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Select("id").
		Where("project_id = ? AND id = ? AND status = ? AND COALESCE(task_id, '') = ?", job.ProjectID, job.ID, job.Status, job.TaskID).
		Take(&existing).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return ErrDramaJobChanged
	}
	return err
}

// DramaBillingTotals 按创建时的短剧归属汇总当前订单金额。历史画布任务没有可靠的归属快照，
// 仅这些旧数据保留按当前关联估算的行为，明细显式给出数量。
//   - Charged 是已结算订单的实收（actual_amount_microcredits），已扣除差额退回；
//   - Held 是尚未结算订单（冻结中、处理中、待核对）的冻结额（amount_microcredits）；
//   - 已退回订单两项都不计。
//
// Pipeline 是流水线任务，Canvas 是创作时挂在该作品下的画布任务。
type DramaBillingTotals struct {
	PipelineChargedMicrocredits int64
	PipelineHeldMicrocredits    int64
	CanvasChargedMicrocredits   int64
	CanvasHeldMicrocredits      int64
}

// ChargedMicrocredits 是作品已实际扣费的总额。
func (t DramaBillingTotals) ChargedMicrocredits() int64 {
	return t.PipelineChargedMicrocredits + t.CanvasChargedMicrocredits
}

// HeldMicrocredits 是作品仍冻结、尚未结算的总额。
func (t DramaBillingTotals) HeldMicrocredits() int64 {
	return t.PipelineHeldMicrocredits + t.CanvasHeldMicrocredits
}

const (
	dramaChargedSumSQL = "COALESCE(SUM(CASE WHEN billing_orders.status = ? THEN billing_orders.actual_amount_microcredits ELSE 0 END), 0)"
	dramaHeldSumSQL    = "COALESCE(SUM(CASE WHEN billing_orders.status IN (?, ?) THEN 0 ELSE billing_orders.amount_microcredits END), 0)"
)

type dramaBillingRow struct {
	ProjectID string
	Charged   int64
	Held      int64
}

// 只有未迁移的历史行才查询画布现有归属。新行即使后来删除画布也保留原作品的费用。
const dramaBillingOwner = "COALESCE(tasks.drama_billing_project_id, legacy.project_id, tasks.project_id)"

func (r *Repository) dramaOrders(userID string, projectIDs []string) *gorm.DB {
	return r.db.Table("tasks").
		Joins("LEFT JOIN canvas_projects legacy ON tasks.drama_billing_project_id IS NULL AND legacy.id = tasks.project_id AND legacy.user_id = tasks.user_id").
		Joins("JOIN billing_orders ON billing_orders.id = tasks.billing_order_id AND billing_orders.user_id = tasks.user_id").
		Where("tasks.user_id = ? AND (tasks.drama_billing_project_id IN ? OR (tasks.drama_billing_project_id IS NULL AND COALESCE(legacy.project_id, tasks.project_id) IN ?))", userID, projectIDs, projectIDs)
}

// DramaBillingTotals 一次汇总多部作品的花费（列表页一页一次查询）；只统计当前用户自己的任务与订单。
func (r *Repository) DramaBillingTotals(userID string, projectIDs []string) (map[string]DramaBillingTotals, error) {
	totals := make(map[string]DramaBillingTotals, len(projectIDs))
	if len(projectIDs) == 0 {
		return totals, nil
	}
	selectSums := "AS project_id, " + dramaChargedSumSQL + " AS charged, " + dramaHeldSumSQL + " AS held"
	args := []any{model.BillingStatusSettled, model.BillingStatusSettled, model.BillingStatusRefunded}
	var pipeline []dramaBillingRow
	if err := r.dramaOrders(userID, projectIDs).
		Select("tasks.project_id "+selectSums, args...).
		Where("tasks.project_id = " + dramaBillingOwner).
		Group("tasks.project_id").
		Scan(&pipeline).Error; err != nil {
		return nil, err
	}
	var canvas []dramaBillingRow
	if err := r.dramaOrders(userID, projectIDs).
		Select(dramaBillingOwner+" "+selectSums, args...).
		Where("tasks.project_id <> " + dramaBillingOwner).
		Group(dramaBillingOwner).
		Scan(&canvas).Error; err != nil {
		return nil, err
	}
	for _, row := range pipeline {
		item := totals[row.ProjectID]
		item.PipelineChargedMicrocredits, item.PipelineHeldMicrocredits = row.Charged, row.Held
		totals[row.ProjectID] = item
	}
	for _, row := range canvas {
		item := totals[row.ProjectID]
		item.CanvasChargedMicrocredits, item.CanvasHeldMicrocredits = row.Charged, row.Held
		totals[row.ProjectID] = item
	}
	return totals, nil
}

// 在同一个事务内锁定作品、重读预算与授权，再汇总订单、创建任务。SQLite 不支持 FOR UPDATE。
func (r *Repository) DramaBillingProductionForUpdate(userID, projectID string) (*model.DramaProduction, error) {
	if r.db.Dialector.Name() == "sqlite" {
		if err := r.db.Model(&model.DramaProduction{}).Where("project_id = ? AND user_id = ?", projectID, userID).
			UpdateColumn("revision", gorm.Expr("revision")).Error; err != nil {
			return nil, err
		}
	}
	var row model.DramaProduction
	err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).
		Where("project_id = ? AND user_id = ?", projectID, userID).Take(&row).Error
	if err == nil && row.SampleApproved {
		row.SampleApproved, err = r.DramaSampleBound(&row, false)
	}
	return &row, err
}

type DramaApprovalUsage struct {
	ProjectMicrocredits  int64
	ApprovalMicrocredits int64
	JobTasks             int64
}

// 作品与本轮授权共用一份订单快照。换线后冻结额可能下降，未结算时仍须预留
// 原订单的可扣上限。已结算按实收，已退款的本轮媒体仍可能经人工恢复而补扣，
// 不能把同一笔许可再用于另一张订单。任务的 request_id 记录对应短剧作业。
func (r *Repository) DramaApprovalUsage(userID, projectID, approvalID, jobID string) (DramaApprovalUsage, error) {
	orders := r.dramaOrders(userID, []string{projectID}).
		Select(`tasks.approval_id, tasks.request_id, CASE
			WHEN billing_orders.status = ? THEN billing_orders.actual_amount_microcredits
			WHEN billing_orders.status = ? AND tasks.approval_id <> '' AND tasks.approval_id = ? AND billing_orders.capability IN ('image','video') THEN billing_orders.charge_limit_microcredits
			WHEN billing_orders.status = ? THEN 0
			WHEN billing_orders.charge_limit_set AND billing_orders.charge_limit_microcredits > billing_orders.amount_microcredits THEN billing_orders.charge_limit_microcredits
			ELSE billing_orders.amount_microcredits END AS amount`, model.BillingStatusSettled, model.BillingStatusRefunded, approvalID, model.BillingStatusRefunded)
	var usage DramaApprovalUsage
	err := r.db.Table("(?) AS charges", orders).
		Select(`COALESCE(SUM(amount), 0) AS project_microcredits,
			COALESCE(SUM(CASE WHEN approval_id = ? THEN amount ELSE 0 END), 0) AS approval_microcredits,
			COUNT(CASE WHEN approval_id = ? AND request_id = ? THEN 1 END) AS job_tasks`, approvalID, approvalID, jobID).
		Scan(&usage).Error
	return usage, err
}

type DramaCostRow struct {
	Source                string `json:"source"`
	Capability            string `json:"capability"`
	Model                 string `json:"model"`
	TaskCount             int64  `json:"taskCount"`
	ChargedMicrocredits   int64  `json:"chargedMicrocredits"`
	HeldMicrocredits      int64  `json:"heldMicrocredits"`
	LegacyCanvasCount     int64  `json:"-"`
	CommittedMicrocredits int64  `json:"-"`
}

func (r *Repository) DramaCostRows(userID, projectID string) ([]DramaCostRow, error) {
	rows := []DramaCostRow{}
	source := "CASE WHEN tasks.project_id = " + dramaBillingOwner + " THEN 'pipeline' ELSE 'canvas' END"
	cols := source + " AS source, billing_orders.capability, billing_orders.model, COUNT(*) AS task_count, " +
		dramaChargedSumSQL + " AS charged_microcredits, " + dramaHeldSumSQL + " AS held_microcredits, " +
		"SUM(CASE WHEN legacy.id IS NOT NULL THEN 1 ELSE 0 END) AS legacy_canvas_count, " +
		"SUM(CASE WHEN billing_orders.status = ? THEN billing_orders.actual_amount_microcredits WHEN billing_orders.status = ? THEN 0 " +
		"WHEN billing_orders.charge_limit_set AND billing_orders.charge_limit_microcredits > billing_orders.amount_microcredits THEN billing_orders.charge_limit_microcredits " +
		"ELSE billing_orders.amount_microcredits END) AS committed_microcredits"
	err := r.dramaOrders(userID, []string{projectID}).Select(cols, model.BillingStatusSettled, model.BillingStatusSettled, model.BillingStatusRefunded, model.BillingStatusSettled, model.BillingStatusRefunded).
		Group(source + ", billing_orders.capability, billing_orders.model").Order("source, billing_orders.capability, billing_orders.model").Scan(&rows).Error
	return rows, err
}

// 调用方已锁住作品。费率基线不改变剧本修订或调度游标。
func (r *Repository) SaveDramaPriceSnapshot(userID, projectID, snapshot string) error {
	result := r.db.Model(&model.DramaProduction{}).Where("user_id = ? AND project_id = ?", userID, projectID).
		UpdateColumn("price_snapshot_json", snapshot)
	if result.Error == nil && result.RowsAffected != 1 {
		return ErrDramaJobChanged
	}
	return result.Error
}

func (r *Repository) LockDramaCanvasOwner(userID, canvasID string) (string, error) {
	var row model.CanvasProject
	err := r.db.Clauses(clause.Locking{Strength: "UPDATE"}).Select("id", "project_id").
		Where("user_id = ? AND id = ?", userID, canvasID).Take(&row).Error
	return row.ProjectID, err
}
