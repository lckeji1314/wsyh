package repository

import (
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

// DramaBillingTotals 是短剧作品按计费订单汇总的花费，每次读取都按订单当前状态重算，历史数据不需要迁移：
//   - Charged 是已结算订单的实收（actual_amount_microcredits），已扣除差额退回；
//   - Held 是尚未结算订单（冻结中、处理中、待核对）的冻结额（amount_microcredits）；
//   - 已退回订单两项都不计。
//
// Pipeline 是流水线任务（tasks.project_id 为作品 ID），Canvas 是关联画布（canvas_projects.project_id 为作品 ID）上的任务。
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

// DramaBillingTotals 一次汇总多部作品的花费（列表页一页一次查询）；只统计当前用户自己的任务与订单。
func (r *Repository) DramaBillingTotals(userID string, projectIDs []string) (map[string]DramaBillingTotals, error) {
	totals := make(map[string]DramaBillingTotals, len(projectIDs))
	if len(projectIDs) == 0 {
		return totals, nil
	}
	selectSums := "AS project_id, " + dramaChargedSumSQL + " AS charged, " + dramaHeldSumSQL + " AS held"
	args := []any{model.BillingStatusSettled, model.BillingStatusSettled, model.BillingStatusRefunded}
	var pipeline []dramaBillingRow
	if err := r.db.Table("tasks").
		Select("tasks.project_id "+selectSums, args...).
		Joins("JOIN billing_orders ON billing_orders.id = tasks.billing_order_id AND billing_orders.user_id = tasks.user_id").
		Where("tasks.user_id = ? AND tasks.project_id IN ?", userID, projectIDs).
		Group("tasks.project_id").
		Scan(&pipeline).Error; err != nil {
		return nil, err
	}
	var canvas []dramaBillingRow
	if err := r.db.Table("canvas_projects").
		Select("canvas_projects.project_id "+selectSums, args...).
		Joins("JOIN tasks ON tasks.project_id = canvas_projects.id AND tasks.user_id = canvas_projects.user_id").
		Joins("JOIN billing_orders ON billing_orders.id = tasks.billing_order_id AND billing_orders.user_id = tasks.user_id").
		Where("canvas_projects.user_id = ? AND canvas_projects.project_id IN ?", userID, projectIDs).
		Group("canvas_projects.project_id").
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
		Select("user_id", "project_id", "status", "stage", "settings_json", "budget_microcredits", "revision", "updated_at").
		Where("project_id = ? AND user_id = ?", projectID, userID).Take(&row).Error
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
	canvases := r.db.Model(&model.CanvasProject{}).Select("id").Where("user_id = ? AND project_id = ?", userID, projectID)
	orders := r.db.Table("tasks").
		Select(`tasks.approval_id, tasks.request_id, CASE
			WHEN b.status = ? THEN b.actual_amount_microcredits
			WHEN b.status = ? AND tasks.approval_id = ? AND b.capability IN ('image','video') THEN b.charge_limit_microcredits
			WHEN b.status = ? THEN 0
			WHEN b.charge_limit_set AND b.charge_limit_microcredits > b.amount_microcredits THEN b.charge_limit_microcredits
			ELSE b.amount_microcredits END AS amount`, model.BillingStatusSettled, model.BillingStatusRefunded, approvalID, model.BillingStatusRefunded).
		Joins("JOIN billing_orders b ON b.id = tasks.billing_order_id AND b.user_id = tasks.user_id").
		Where("tasks.user_id = ? AND (tasks.project_id = ? OR tasks.project_id IN (?))", userID, projectID, canvases)
	var usage DramaApprovalUsage
	err := r.db.Table("(?) AS charges", orders).
		Select(`COALESCE(SUM(amount), 0) AS project_microcredits,
			COALESCE(SUM(CASE WHEN approval_id = ? THEN amount ELSE 0 END), 0) AS approval_microcredits,
			COUNT(CASE WHEN approval_id = ? AND request_id = ? THEN 1 END) AS job_tasks`, approvalID, approvalID, jobID).
		Scan(&usage).Error
	return usage, err
}
