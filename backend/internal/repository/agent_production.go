package repository

import (
	"encoding/json"
	"math"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
)

func productionKeysValid(keys ...string) bool {
	for _, key := range keys {
		if key == "" || key != strings.TrimSpace(key) || !utf8.ValidString(key) || strings.ContainsRune(key, 0) {
			return false
		}
	}
	return true
}

func productionPage(q *gorm.DB, before string, limit int) *gorm.DB {
	if before != "" {
		q = q.Where("id < ?", before)
	}
	if limit < 1 {
		limit = 50
	}
	return q.Order("id DESC").Limit(min(limit, 200))
}

func validProduction(p *model.AgentProduction) bool {
	return p != nil && productionKeysValid(p.ID, p.UserID, p.RootRunID, p.ConversationID, p.ScopeDigest, p.Kind) &&
		(p.BranchID == "" || p.BranchID == p.ConversationID) && p.BudgetLimitMicrocredits >= 0 &&
		(p.GoalJSON == "" || json.Valid([]byte(p.GoalJSON))) && (p.WindowJSON == "" || json.Valid([]byte(p.WindowJSON)))
}

// Runner-owned mutations must remain in the original conversation. Ownerless
// control-plane requests are independently authorized by the application.
func (r *Repository) productionRunner(userID, conversationID string) error {
	id, _, held := CloudAgentRunnerFromContext(r.RequestContext())
	if !held {
		return nil
	}
	if err := r.CheckCloudAgentRunner(userID, id); err != nil {
		return err
	}
	run, err := r.CloudAgentControl(userID, id)
	if err != nil {
		return err
	}
	if run.ConversationID == "" {
		run.ConversationID = run.ID
	}
	if run.ConversationID != conversationID || run.CleanupPending || (run.Status != "running" && run.Status != "queued") {
		return ErrCloudAgentRunnerLost
	}
	return nil
}

func insertProductionRow(tx *gorm.DB, row any) error {
	res := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(row)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected != 1 {
		return ErrCreationConflict
	}
	return nil
}

func (r *Repository) CreateAgentProduction(row *model.AgentProduction) error {
	if !validProduction(row) || row.SelectedOutputBindingID != "" {
		return gorm.ErrInvalidData
	}
	next := *row
	next.ControlRevision, next.AuthorizationRevision = 1, 1
	err := r.Transaction(func(tx *Repository) error {
		if err := tx.productionRunner(next.UserID, next.ConversationID); err != nil {
			return err
		}
		return insertProductionRow(tx.db, &next)
	})
	if err == nil {
		*row = next
	}
	return err
}

// Keep the transaction open until native reservations and references commit.
// The no-op UPDATE takes SQLite's writer lock without changing either revision.
func (r *Repository) AgentProduction(userID, id string, lock bool) (*model.AgentProduction, error) {
	if !productionKeysValid(userID, id) {
		return nil, gorm.ErrRecordNotFound
	}
	q := r.db.Where("user_id = ? AND id = ?", userID, id)
	if lock {
		if r.Dialect() == "sqlite" {
			res := r.db.Model(&model.AgentProduction{}).Where("user_id = ? AND id = ?", userID, id).
				UpdateColumn("control_revision", gorm.Expr("control_revision"))
			if res.Error != nil {
				return nil, res.Error
			}
			if res.RowsAffected != 1 {
				return nil, gorm.ErrRecordNotFound
			}
		} else {
			q = q.Clauses(clause.Locking{Strength: "UPDATE"})
		}
	}
	var p model.AgentProduction
	if err := q.Take(&p).Error; err != nil {
		return nil, err
	}
	return &p, nil
}

func (r *Repository) SaveAgentProduction(row *model.AgentProduction, expected int64) error {
	if !validProduction(row) || expected <= 0 || expected == math.MaxInt64 || row.AuthorizationRevision < 1 {
		return gorm.ErrInvalidData
	}
	next := *row
	next.ControlRevision, next.UpdatedAt = expected+1, time.Now().UTC()
	err := r.Transaction(func(tx *Repository) error {
		if err := tx.productionRunner(next.UserID, next.ConversationID); err != nil {
			return err
		}
		old, err := tx.AgentProduction(next.UserID, next.ID, true)
		if err != nil {
			return err
		}
		if productionHistoryCleared(old) || old.ControlRevision != expected || old.ConversationID != next.ConversationID || old.BranchID != next.BranchID ||
			old.RootRunID != next.RootRunID || old.Kind != next.Kind || next.AuthorizationRevision < old.AuthorizationRevision {
			return ErrCreationConflict
		}
		if next.SelectedOutputBindingID != "" && next.SelectedOutputBindingID != old.SelectedOutputBindingID {
			if _, err := tx.AgentProductionBindingByID(next.UserID, next.ID, next.SelectedOutputBindingID); err != nil {
				return err
			}
		}
		// A plan update does not change ControlRevision, so avoid replacing its
		// newer window with a stale value carried by a control request.
		next.WindowJSON = old.WindowJSON
		res := tx.db.Model(&model.AgentProduction{}).Where("id = ? AND user_id = ? AND control_revision = ?", next.ID, next.UserID, expected).
			Select("ScopeDigest", "GoalJSON", "SelectedOutputBindingID", "BudgetLimitMicrocredits",
				"AuthorizationRevision", "ControlRevision", "PauseRequested", "StopRequested", "UpdatedAt").
			Updates(&next)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			return ErrCreationConflict
		}
		return tx.productionRunner(next.UserID, next.ConversationID)
	})
	if err == nil {
		*row = next
	}
	return err
}

// Window updates are serialized with control changes but never renew an
// authorization. A caller holding an old runner lease cannot advance it.
func (r *Repository) SaveAgentProductionWindow(userID, id, conversationID, branchID, windowJSON string) error {
	if !productionKeysValid(userID, id, conversationID) || !json.Valid([]byte(windowJSON)) {
		return gorm.ErrInvalidData
	}
	return r.Transaction(func(tx *Repository) error {
		if err := tx.productionRunner(userID, conversationID); err != nil {
			return err
		}
		header, err := tx.AgentProduction(userID, id, true)
		if err != nil {
			return err
		}
		if header.ConversationID != conversationID || header.BranchID != branchID || header.StopRequested {
			return ErrCreationConflict
		}
		res := tx.db.Model(&model.AgentProduction{}).Where("user_id = ? AND id = ? AND control_revision = ?", userID, id, header.ControlRevision).
			Update("window_json", windowJSON)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			return ErrCreationConflict
		}
		return tx.productionRunner(userID, conversationID)
	})
}

// AgentProductionHeaders projects a single history page without loading the
// active plan window. Callers match by ID, never by untrusted input position.
func (r *Repository) AgentProductionHeaders(userID string, ids []string) ([]model.AgentProduction, error) {
	if !productionKeysValid(userID) || len(ids) < 1 || len(ids) > 200 || !productionKeysValid(ids...) {
		return nil, gorm.ErrInvalidData
	}
	var rows []model.AgentProduction
	err := r.db.Omit("WindowJSON").Where("user_id = ? AND id IN ?", userID, ids).
		Where("NOT (stop_requested = ? AND goal_json = ? AND window_json = ?)", true, "{}", "{}").
		Find(&rows).Error
	return rows, err
}

func (r *Repository) AgentProductions(userID, before string, limit int) ([]model.AgentProduction, error) {
	if !productionKeysValid(userID) {
		return nil, gorm.ErrInvalidData
	}
	var rows []model.AgentProduction
	q := r.db.Where("user_id = ? AND NOT (stop_requested = ? AND goal_json = ? AND window_json = ?)", userID, true, "{}", "{}")
	err := productionPage(q, before, limit).Find(&rows).Error
	return rows, err
}

func validProductionBinding(row *model.AgentProductionBinding) bool {
	return row != nil && productionKeysValid(row.ID, row.UserID, row.ProductionID, row.RunID, row.StepID,
		row.OperationKey, row.Domain, row.Action, row.InputDigest) && row.PlanRevision >= 0 && row.Generation >= 0 &&
		row.AuthorizedMicrocredits >= 0 && (row.PayloadJSON == "" || json.Valid([]byte(row.PayloadJSON)))
}

func (r *Repository) withProductionBinding(row *model.AgentProductionBinding, create bool, write func(*gorm.DB) error) error {
	return r.Transaction(func(tx *Repository) error {
		if runID, _, held := CloudAgentRunnerFromContext(tx.RequestContext()); held {
			if create && row.RunID != runID {
				return ErrCloudAgentRunnerLost
			}
			if err := tx.CheckCloudAgentRunner(row.UserID, runID); err != nil {
				return err
			}
		}
		header, err := tx.AgentProduction(row.UserID, row.ProductionID, true)
		if err != nil {
			return err
		}
		if err := tx.productionRunner(row.UserID, header.ConversationID); err != nil {
			return err
		}
		if productionHistoryCleared(header) || (create && header.StopRequested && row.Domain != "control") {
			return ErrCreationConflict
		}
		if err := write(tx.db); err != nil {
			return err
		}
		return tx.productionRunner(row.UserID, header.ConversationID)
	})
}

func (r *Repository) CreateAgentProductionBinding(row *model.AgentProductionBinding) error {
	if !validProductionBinding(row) {
		return gorm.ErrInvalidData
	}
	next := *row
	next.Revision = 1
	err := r.withProductionBinding(&next, true, func(tx *gorm.DB) error {
		return insertProductionRow(tx, &next)
	})
	if err == nil {
		*row = next
	}
	return err
}

func (r *Repository) AgentProductionBinding(userID, opKey string) (*model.AgentProductionBinding, error) {
	if !productionKeysValid(userID, opKey) {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.AgentProductionBinding
	if err := r.db.Where("user_id = ? AND operation_key = ?", userID, opKey).Take(&row).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) AgentProductionBindingByID(userID, productionID, bindingID string) (*model.AgentProductionBinding, error) {
	if !productionKeysValid(userID, productionID, bindingID) {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.AgentProductionBinding
	err := r.db.Where("user_id = ? AND production_id = ? AND id = ? AND domain NOT IN ?", userID, productionID, bindingID, []string{"budget", "control"}).Take(&row).Error
	if err != nil {
		return nil, err
	}
	return &row, nil
}

// AgentProductionBindingByJob returns the original binding for a native job.
// Later observations cannot transfer a job to another production.
func (r *Repository) AgentProductionBindingByJob(userID, domain, nativeJobID string) (*model.AgentProductionBinding, error) {
	if !productionKeysValid(userID, domain, nativeJobID) || domain == "budget" || domain == "control" {
		return nil, gorm.ErrRecordNotFound
	}
	var row model.AgentProductionBinding
	q := r.db.Where("user_id = ? AND domain = ? AND native_job_id = ?", userID, domain, nativeJobID)
	if err := q.Order("created_at, id").Take(&row).Error; err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) SaveAgentProductionBinding(row *model.AgentProductionBinding, expected int64) error {
	if !validProductionBinding(row) || expected <= 0 || expected == math.MaxInt64 {
		return gorm.ErrInvalidData
	}
	next := *row
	next.Revision, next.UpdatedAt = expected+1, time.Now().UTC()
	err := r.withProductionBinding(&next, false, func(tx *gorm.DB) error {
		// Receipt and native identifiers can be filled in after submission,
		// but never retargeted by a late callback or a reused operation key.
		res := tx.Model(&model.AgentProductionBinding{}).
			Where("user_id = ? AND production_id = ? AND id = ? AND revision = ?", next.UserID, next.ProductionID, next.ID, expected).
			Where("operation_key = ? AND input_digest = ? AND run_id = ? AND step_id = ?", next.OperationKey, next.InputDigest, next.RunID, next.StepID).
			Where("domain = ? AND action = ? AND generation = ? AND plan_revision = ?", next.Domain, next.Action, next.Generation, next.PlanRevision).
			Where("native_job_id IN ('', ?) AND task_id IN ('', ?) AND order_id IN ('', ?) AND receipt_ref IN ('', ?)", next.NativeJobID, next.TaskID, next.OrderID, next.ReceiptRef).
			Select("ProjectID", "UnitID", "ShotID", "ObjectID", "ObjectVersion", "ApprovalID", "NativeJobID", "TaskID", "OrderID",
				"ReceiptRef", "PayloadJSON", "AuthorizedMicrocredits", "Revision", "UpdatedAt").Updates(&next)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			return ErrCreationConflict
		}
		return nil
	})
	if err == nil {
		*row = next
	}
	return err
}

// SaveCancelledAgentProductionReceipt permits only an existing, previously
// approved operation's result under the cancelled run's live cleanup lease.
// It cannot create work, expand an authorization or change a job identity.
func (r *Repository) SaveCancelledAgentProductionReceipt(row *model.AgentProductionBinding, expected int64) error {
	if !validProductionBinding(row) || expected <= 0 || expected == math.MaxInt64 || row.ApprovalID == "" ||
		row.Domain == "control" || row.Domain == "budget" || row.PayloadJSON == "" {
		return gorm.ErrInvalidData
	}
	id, _, bound := CloudAgentRunnerFromContext(r.RequestContext())
	if !bound || id != row.RunID {
		return ErrCloudAgentRunnerLost
	}
	return r.Transaction(func(tx *Repository) error {
		if err := tx.CheckCloudAgentRunner(row.UserID, id); err != nil {
			return err
		}
		run, err := tx.CloudAgentControl(row.UserID, id)
		if err != nil {
			return err
		}
		if run.Status != "cancelled" || !run.CleanupPending {
			return ErrCloudAgentRunnerLost
		}
		head, err := tx.AgentProduction(row.UserID, row.ProductionID, true)
		if err != nil {
			return err
		}
		if run.ConversationID == "" {
			run.ConversationID = run.ID
		}
		if head.ConversationID != run.ConversationID || productionHistoryCleared(head) {
			return ErrCreationConflict
		}
		res := tx.db.Model(&model.AgentProductionBinding{}).
			Where("user_id = ? AND production_id = ? AND run_id = ? AND id = ? AND revision = ?", row.UserID, row.ProductionID, id, row.ID, expected).
			Where("operation_key = ? AND input_digest = ? AND approval_id = ? AND step_id = ?", row.OperationKey, row.InputDigest, row.ApprovalID, row.StepID).
			Where("domain = ? AND action = ? AND generation = ? AND plan_revision = ?", row.Domain, row.Action, row.Generation, row.PlanRevision).
			Where("(native_job_id <> '' OR task_id <> '') AND native_job_id IN ('', ?) AND task_id IN ('', ?) AND order_id IN ('', ?) AND receipt_ref IN ('', ?)", row.NativeJobID, row.TaskID, row.OrderID, row.ReceiptRef).
			Updates(map[string]any{"receipt_ref": row.ReceiptRef, "payload_json": row.PayloadJSON, "revision": expected + 1, "updated_at": time.Now().UTC()})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected != 1 {
			return ErrCreationConflict
		}
		return tx.CheckCloudAgentRunner(row.UserID, id)
	})
}

func (r *Repository) AgentProductionBindings(userID, productionID, before string, limit int) ([]model.AgentProductionBinding, error) {
	if !productionKeysValid(userID, productionID) {
		return nil, gorm.ErrInvalidData
	}
	var rows []model.AgentProductionBinding
	q := r.db.Where("user_id = ? AND production_id = ? AND domain NOT IN ?", userID, productionID, []string{"budget", "control"})
	err := productionPage(q, before, limit).Find(&rows).Error
	return rows, err
}

func productionHistoryCleared(p *model.AgentProduction) bool {
	return p.StopRequested && p.GoalJSON == "{}" && p.WindowJSON == "{}"
}

// The caller owns both the storage and execution locks. Lock the production
// header before checking native work, in the same order as submit and settle.
// Keep order references for reconciliation, never delete the native records.
func (r *Repository) clearAgentProductionHistory(userID, conversationID string) error {
	// Older isolated schemas can have Agent transcripts without productions.
	// A catalog error must not be treated as an empty set of jobs.
	var present bool
	query := "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_productions')"
	if r.Dialect() == "postgres" {
		query = "SELECT to_regclass('agent_productions') IS NOT NULL"
	}
	if err := r.db.Raw(query).Scan(&present).Error; err != nil || !present {
		return err
	}
	conversations := r.db.Model(&model.CloudAgentExecution{}).Select(cloudAgentConversationIdentity).Where("user_id = ?", userID)
	if conversationID != "" {
		conversations = conversations.Where(cloudAgentConversationIdentity+" = ?", conversationID)
	}
	cursor := ""
	for {
		var ids []string
		err := r.db.Model(&model.AgentProduction{}).Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("user_id = ? AND conversation_id IN (?) AND id > ?", userID, conversations, cursor).
			Order("id").Limit(100).Pluck("id", &ids).Error
		if err != nil || len(ids) == 0 {
			return err
		}
		if err := r.clearAgentProductionPage(userID, ids); err != nil {
			return err
		}
		if len(ids) < 100 {
			return nil
		}
		cursor = ids[len(ids)-1]
	}
}

func (r *Repository) clearAgentProductionPage(userID string, ids []string) error {
	var busy bool
	err := r.db.Raw(`SELECT EXISTS (
		SELECT 1 FROM agent_production_bindings b
		WHERE b.user_id = ? AND b.production_id IN ? AND (
			(b.domain NOT IN ('budget','control') AND b.approval_id <> '' AND b.native_job_id <> '' AND b.receipt_ref = '')
			OR (b.task_id <> '' AND EXISTS (SELECT 1 FROM tasks t WHERE t.user_id = b.user_id AND t.id = b.task_id AND t.status IN ('queued','running')))
			OR (b.order_id <> '' AND NOT EXISTS (SELECT 1 FROM billing_orders o WHERE o.user_id = b.user_id AND o.id = b.order_id AND o.status IN ('settled','refunded')))
			OR (b.task_id <> '' AND EXISTS (SELECT 1 FROM billing_orders o WHERE o.user_id = b.user_id AND o.task_id = b.task_id AND o.status IN ('reserved','running','uncertain')))
		))`, userID, ids).Scan(&busy).Error
	if err != nil {
		return err
	}
	if busy {
		return kernel.NewAppError(kernel.CodeConflict, "该作品仍有执行中的任务或待核对订单，请先核对原任务")
	}
	if err := r.db.Model(&model.AgentProductionBinding{}).
		Where("user_id = ? AND production_id IN ? AND domain <> ?", userID, ids, "budget").
		Updates(map[string]any{"payload_json": "{}", "revision": gorm.Expr("revision + 1")}).Error; err != nil {
		return err
	}
	return r.db.Model(&model.AgentProduction{}).Where("user_id = ? AND id IN ?", userID, ids).
		Updates(map[string]any{"goal_json": "{}", "window_json": "{}", "pause_requested": false, "stop_requested": true,
			"control_revision": gorm.Expr("control_revision + 1")}).Error
}
