package repository

import (
	"slices"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

// LockCloudAgentBudget serializes admission with checkpoints and other purchases
// on the same run. The caller must keep the transaction open through reservation.
// Updating the column to itself acquires SQLite's writer lock before any totals
// are read, without producing a synthetic SSE revision.
func (r *Repository) LockCloudAgentBudget(userID, runID string) (*model.CloudAgentExecution, error) {
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(runID) == "" {
		return nil, gorm.ErrRecordNotFound
	}
	q := r.db.Model(&model.CloudAgentExecution{}).Where("user_id = ? AND id = ?", userID, runID).UpdateColumn("revision", gorm.Expr("revision"))
	if q.Error != nil {
		return nil, q.Error
	}
	if q.RowsAffected != 1 {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.CloudAgentExecution
	err := r.db.Select("id,user_id,status,revision,memory_scope,canvas_id,cleanup_pending").Where("user_id = ? AND id = ?", userID, runID).Take(&row).Error
	return &row, err
}

// CloudAgentBudgetRecords contains only pricing, usage and relationship fields.
// It deliberately omits model requests, payment credentials and tool results.
type CloudAgentBudgetRecords struct {
	Tasks    []model.Task
	Orders   []model.BillingOrder
	Usage    []model.ApiCallLog
	External []model.MCPToolExecution
}

// A task can have more than one billing order over its lifetime. Fetch each
// order once instead of overwriting earlier charges in a map keyed by task ID.
func (r *Repository) CloudAgentBudgetRecords(userID string, runIDs, checkpointIDs []string, details bool) (CloudAgentBudgetRecords, error) {
	if len(checkpointIDs) > 0 && len(runIDs) > 1 {
		return CloudAgentBudgetRecords{}, gorm.ErrInvalidData
	}
	return r.cloudAgentBudgetRecords(userID, runIDs, checkpointIDs, details)
}

// CloudAgentPageBudgetRecords projects only the executions authorized by the
// caller. A retained order for a pruned task is attributed using that run's
// checkpoint, never the project, time, or another run's list of tasks.
func (r *Repository) CloudAgentPageBudgetRecords(userID string, checkpoints map[string][]string) (map[string]*CloudAgentBudgetRecords, error) {
	if len(checkpoints) > 200 || strings.TrimSpace(userID) == "" {
		return nil, gorm.ErrInvalidData
	}
	byRun := make(map[string]*CloudAgentBudgetRecords, len(checkpoints))
	runs := make([]string, 0, len(checkpoints))
	var historic []string
	owners := map[string]string{}
	for runID, ids := range checkpoints {
		byRun[runID] = &CloudAgentBudgetRecords{}
		runs = append(runs, runID)
		for _, id := range ids {
			if id == "" {
				continue
			}
			if previous, ok := owners[id]; ok {
				if previous != runID {
					owners[id] = ""
				}
				continue
			}
			owners[id] = runID
			historic = append(historic, id)
		}
	}
	rows, err := r.cloudAgentBudgetRecords(userID, runs, historic, true)
	if err != nil {
		return nil, err
	}
	for _, t := range rows.Tasks {
		// The database relation overrides stale checkpoint entries. Fail
		// closed for an ambiguous, unlinked historical task.
		if t.AgentRunID != "" {
			owners[t.ID] = t.AgentRunID
		} else if byRun[t.ID] != nil {
			owners[t.ID] = t.ID
		}
		if dst := byRun[owners[t.ID]]; dst != nil {
			dst.Tasks = append(dst.Tasks, t)
		}
	}
	for _, o := range rows.Orders {
		if dst := byRun[owners[o.TaskID]]; dst != nil {
			dst.Orders = append(dst.Orders, o)
		}
	}
	for _, v := range rows.Usage {
		if dst := byRun[owners[v.TaskID]]; dst != nil {
			dst.Usage = append(dst.Usage, v)
		}
	}
	for _, x := range rows.External {
		if dst := byRun[x.RunID]; dst != nil {
			dst.External = append(dst.External, x)
		}
	}
	return byRun, nil
}

func (r *Repository) cloudAgentBudgetRecords(userID string, runIDs, checkpointIDs []string, details bool) (CloudAgentBudgetRecords, error) {
	var out CloudAgentBudgetRecords
	if strings.TrimSpace(userID) == "" || len(runIDs) > 200 {
		return out, gorm.ErrInvalidData
	}
	runs := map[string]bool{}
	for _, id := range runIDs {
		if strings.TrimSpace(id) == "" {
			return out, gorm.ErrInvalidData
		}
		runs[id] = true
	}
	ids := map[string]bool{}
	linked := func() *gorm.DB {
		return r.db.Model(&model.Task{}).Select("id,user_id,type,operation,agent_run_id,approval_id,generation_id,billing_order_id,status,authorized_charge_microcredits")
	}
	if len(runIDs) > 0 {
		if err := linked().Where("user_id = ? AND (agent_run_id IN ? OR id IN ?)", userID, runIDs, runIDs).Find(&out.Tasks).Error; err != nil {
			return out, err
		}
		for _, t := range out.Tasks {
			ids[t.ID] = true
		}
	}
	// Old checkpoints may predate agent_run_id. Resolve only verified task IDs
	// and never accept a task that is explicitly linked to another run.
	var unlinked []string
	for _, id := range checkpointIDs {
		if id != "" && !ids[id] {
			unlinked = append(unlinked, id)
			ids[id] = true
		}
	}
	for chunk := range slices.Chunk(unlinked, 400) {
		var tasks []model.Task
		if err := linked().Where("user_id = ? AND id IN ?", userID, chunk).Find(&tasks).Error; err != nil {
			return out, err
		}
		for _, t := range tasks {
			if t.AgentRunID != "" && !runs[t.AgentRunID] {
				delete(ids, t.ID)
				continue
			}
			out.Tasks = append(out.Tasks, t)
		}
	}
	// Keep paid receipts for checkpoint tasks even after the task was pruned.
	taskIDs := make([]string, 0, len(ids))
	for id := range ids {
		taskIDs = append(taskIDs, id)
	}
	for chunk := range slices.Chunk(taskIDs, 400) {
		var orders []model.BillingOrder
		if err := r.db.Select("id,user_id,task_id,capability,status,billing_mode,amount_microcredits,charge_limit_set,charge_limit_microcredits,reserved_amount_microcredits,actual_amount_microcredits,refunded_amount_microcredits,usage_available,usage_source,input_tokens,output_tokens,cached_tokens,cache_write_tokens").
			Where("user_id = ? AND task_id IN ?", userID, chunk).Find(&orders).Error; err != nil {
			return out, err
		}
		out.Orders = append(out.Orders, orders...)
		if !details {
			continue
		}
		// A successful non-billable poll can carry the final usage. Limit
		// transfer to the same latest receipt the application would select.
		const fields = "id,task_id,billing_order_id,capability,input_tokens,output_tokens,cached_tokens,cache_write_tokens,usage_available"
		ranked := r.db.Model(&model.ApiCallLog{}).
			Select(fields+", ROW_NUMBER() OVER (PARTITION BY task_id,COALESCE(billing_order_id,'') ORDER BY created_at DESC,id DESC) AS usage_rank").
			Where("user_id = ? AND task_id IN ? AND status = ? AND usage_available = ?", userID, chunk, model.ApiCallStatusSucceeded, true)
		var logs []model.ApiCallLog
		if err := r.db.Table("(?) AS ranked_usage", ranked).Select(fields).Where("usage_rank = 1").Find(&logs).Error; err != nil {
			return out, err
		}
		out.Usage = append(out.Usage, logs...)
	}
	if details && len(runIDs) > 0 {
		if err := r.db.Select("id,run_id,status").Where("user_id = ? AND run_id IN ?", userID, runIDs).Find(&out.External).Error; err != nil {
			return out, err
		}
	}
	return out, nil
}

// CloudAgentPageRecovery is a single request's read-only projection. It is
// never used by admission, manual recovery execution or a worker.
type CloudAgentPageRecovery struct {
	Tasks    map[string]*model.Task
	orders   map[string]*model.BillingOrder
	billed   map[string]bool
	attempts map[string][]model.RouteAttempt
	calls    map[string]model.ApiCallLog
}

func (page *CloudAgentPageRecovery) BillingOrder(id string) (*model.BillingOrder, error) {
	if order := page.orders[id]; order != nil {
		return order, nil
	}
	return nil, gorm.ErrRecordNotFound
}
func (page *CloudAgentPageRecovery) BillingOrderHasSuccessfulBillableCall(id string) (bool, error) {
	return page.billed[id], nil
}
func (page *CloudAgentPageRecovery) RouteAttempts(id string, routeRun int) ([]model.RouteAttempt, error) {
	if t := page.Tasks[id]; t == nil || t.RouteRun != routeRun {
		return nil, gorm.ErrRecordNotFound
	}
	return page.attempts[id], nil
}
func (page *CloudAgentPageRecovery) LatestAPICallForTask(id string) (model.ApiCallLog, error) {
	return page.calls[id], nil
}

// Load the subset needed by the recovery policy, not every model payload.
// Failed tasks may need their original writeback context and unresolved
// provider state. For closed steps the policy tests only presence of drafts,
// results and recovery bytes; a one-character prefix suffices.
func (r *Repository) CloudAgentPageRecovery(userID string, ids, activeIDs []string) (*CloudAgentPageRecovery, error) {
	if strings.TrimSpace(userID) == "" {
		return nil, gorm.ErrInvalidData
	}
	page := &CloudAgentPageRecovery{
		Tasks: make(map[string]*model.Task, len(ids)), orders: map[string]*model.BillingOrder{}, billed: map[string]bool{},
		attempts: map[string][]model.RouteAttempt{}, calls: map[string]model.ApiCallLog{},
	}
	if len(activeIDs) > 200 {
		return nil, gorm.ErrInvalidData
	}
	if len(activeIDs) == 0 {
		activeIDs = []string{""}
	}
	var failed, bills []string
	for chunk := range slices.Chunk(ids, 400) {
		var rows []model.Task
		const fields = "id,user_id,project_id,agent_run_id,approval_id,operation,type,status,cancellation_source,execution_diagnostic_json,provider_request_id,provider_cancel_status,billing_order_id,authorized_charge_microcredits,route_run," +
			"CASE WHEN id IN ? THEN text_draft WHEN status=? THEN substr(text_draft,1,1) ELSE '' END AS text_draft," +
			"CASE WHEN status=? THEN substr(result_json,1,1) ELSE '' END AS result_json," +
			"CASE WHEN status=? THEN substr(media_recovery_json,1,1) ELSE '' END AS media_recovery_json," +
			"CASE WHEN (status=? AND media_recovery_json <> '') OR (status=? AND execution_diagnostic_json <> '') THEN input_json ELSE '' END AS input_json"
		if err := r.db.Select(fields, activeIDs, model.TaskStatusFailed, model.TaskStatusFailed, model.TaskStatusFailed, model.TaskStatusFailed, model.TaskStatusSucceeded).Where("user_id = ? AND id IN ?", userID, chunk).Find(&rows).Error; err != nil {
			return nil, err
		}
		for i := range rows {
			task := &rows[i]
			page.Tasks[task.ID] = task
			if task.Status == model.TaskStatusFailed {
				failed = append(failed, task.ID)
				if task.BillingOrderID != "" {
					bills = append(bills, task.BillingOrderID)
				}
			}
		}
	}
	for chunk := range slices.Chunk(failed, 400) {
		var attempts []model.RouteAttempt
		if err := r.db.Select("task_id,route_run,dispatch_state,provider_request_id").Where("task_id IN ?", chunk).Find(&attempts).Error; err != nil {
			return nil, err
		}
		for _, a := range attempts {
			if t := page.Tasks[a.TaskID]; t != nil && t.RouteRun == a.RouteRun {
				page.attempts[a.TaskID] = append(page.attempts[a.TaskID], a)
			}
		}
		const lastFields = "user_id,task_id,status,status_code,error_code"
		ranked := r.db.Model(&model.ApiCallLog{}).Select(lastFields+", ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY created_at DESC,id DESC) AS receipt_rank").
			Where("task_id IN ? AND request_kind <> ?", chunk, "poll")
		var calls []model.ApiCallLog
		if err := r.db.Table("(?) AS latest_calls", ranked).Select(lastFields).Where("receipt_rank = 1").Find(&calls).Error; err != nil {
			return nil, err
		}
		for _, call := range calls {
			if call.UserID != "" && call.UserID != userID {
				delete(page.Tasks, call.TaskID)
				continue
			}
			page.calls[call.TaskID] = call
		}
	}
	for chunk := range slices.Chunk(bills, 400) {
		var orders []model.BillingOrder
		if err := r.db.Select("id,task_id,user_id,status,provider_request_id").Where("user_id = ? AND id IN ?", userID, chunk).Find(&orders).Error; err != nil {
			return nil, err
		}
		var owned []string
		for i := range orders {
			order := &orders[i]
			if task := page.Tasks[order.TaskID]; task != nil && task.BillingOrderID == order.ID {
				page.orders[order.ID] = order
				owned = append(owned, order.ID)
			}
		}
		if len(owned) == 0 {
			continue
		}
		var charged []string
		if err := r.db.Model(&model.ApiCallLog{}).Distinct("billing_order_id").Where("billing_order_id IN ? AND billable = ? AND status = ?", owned, true, model.ApiCallStatusSucceeded).Pluck("billing_order_id", &charged).Error; err != nil {
			return nil, err
		}
		for _, id := range charged {
			page.billed[id] = true
		}
	}
	return page, nil
}
