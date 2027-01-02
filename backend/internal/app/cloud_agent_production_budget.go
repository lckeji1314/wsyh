package app

import (
	"encoding/json"
	"errors"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// The binding rows identify a decision and the original orders it covers.
// They never hold a wallet balance or trigger a payment. A refunded order
// does not grant permission to make a replacement purchase.
const productionBudgetDomain = "budget"

type productionBudgetView struct {
	CloudAgentBudgetSummary
	UnissuedMicrocredits  int64 `json:"unissuedMicrocredits"`
	AuthorizationRevision int64 `json:"authorizationRevision"`
	Paused                bool  `json:"paused"`
	Stopped               bool  `json:"stopped"`
}

func (s *Service) productionBudget(userID, productionID string) (*productionBudgetView, error) {
	head, err := s.repo.AgentProduction(userID, productionID, false)
	if err != nil {
		return nil, err
	}
	view := productionBudgetView{AuthorizationRevision: head.AuthorizationRevision, Paused: head.PauseRequested, Stopped: head.StopRequested}
	view.LimitMicrocredits = head.BudgetLimitMicrocredits
	view.Items = []cloudAgentBudgetItem{}
	view.CostKnown = true
	damaged := false
	cursor := ""
	for {
		page, err := s.repo.AgentProductionCharges(userID, productionID, cursor)
		if err != nil {
			return nil, err
		}
		if len(page) == 0 {
			break
		}
		for _, row := range page {
			o := row.BillingOrder
			if row.CursorKey == "" || row.CursorKey == cursor {
				return nil, creationConflict("作品账单游标异常")
			}
			cursor = row.CursorKey
			if o.ID == "" || o.AmountMicrocredits < 0 || o.ChargeLimitMicrocredits < 0 || o.ActualAmountMicrocredits < 0 || o.ReservedAmountMicrocredits < 0 || o.RefundedAmountMicrocredits < 0 || max(o.ActualAmountMicrocredits, o.AmountMicrocredits, o.ReservedAmountMicrocredits) > o.ChargeLimitMicrocredits {
				damaged = true
				view.UnknownCostTasks++
				continue
			}
			task := model.Task{ID: o.TaskID, Type: firstNonEmpty(row.NativeType, "canvas_"+o.Capability), Operation: row.NativeOperation, ApprovalID: row.NativeApproval, AgentRunID: row.NativeRun, BillingOrderID: o.ID}
			o.ChargeLimitSet = true
			totals, review := cloudAgentTaskTotals(task, []model.BillingOrder{o}, nil)
			view.addItem(cloudAgentBudgetCategory(task), totals, review)
		}
		if len(page) < 128 {
			break
		}
	}
	used, err := s.repo.AgentProductionExposure(userID, productionID, "", "")
	if err != nil {
		return nil, err
	}
	if view.AuthorizedMicrocredits > used || used > view.LimitMicrocredits {
		damaged = true
	}
	view.UnissuedMicrocredits = max(int64(0), used-view.AuthorizedMicrocredits)
	view.AuthorizedMicrocredits = used
	view.RemainingMicrocredits = max(int64(0), view.LimitMicrocredits-used)
	if damaged {
		view.RequiresReview = true
		view.CostKnown = false
		view.RemainingMicrocredits = 0
	}
	return &view, nil
}

func checkedProductionRemaining(tx *repository.Repository, head *model.AgentProduction, exceptTaskID string) (int64, error) {
	if head.PauseRequested || head.StopRequested {
		return 0, creationConflict("作品已暂停或停止，未提交新任务")
	}
	used, err := tx.AgentProductionExposure(head.UserID, head.ID, "", exceptTaskID)
	if err != nil {
		return 0, err
	}
	if head.BudgetLimitMicrocredits < 0 || used > head.BudgetLimitMicrocredits {
		return 0, creationConflict("作品授权金额需要核对")
	}
	return head.BudgetLimitMicrocredits - used, nil
}

// Advisory preflight only. Admission rechecks the same cap under the
// production row lock, through the native order and reservation commit.
func (s *Service) checkProductionSpend(userID, productionID string, amount int64) error {
	head, err := s.repo.AgentProduction(userID, productionID, false)
	if err != nil {
		return err
	}
	left, err := checkedProductionRemaining(s.repo, head, "")
	if err != nil {
		return err
	}
	return validateProductionAmount(left, amount)
}

func (s *Service) checkProductionRunSpend(userID, productionID, runID string, state *cloudAgentRuntime, amount int64) error {
	return checkProductionRunAllowance(s.repo, userID, productionID, runID, state, amount)
}

func checkProductionRunAllowance(tx *repository.Repository, userID, productionID, runID string, state *cloudAgentRuntime, amount int64) error {
	if state == nil || state.Request.Production == nil || state.Request.Production.ID != productionID || runID == "" ||
		(state.RuntimeRunID != "" && runID != state.RuntimeRunID) || cloudAgentBudgetLimit(state) <= 0 {
		return creationConflict("无法核对当前轮次的作品授权")
	}
	left, err := cloudAgentBudgetRemaining(tx, userID, runID, state, "")
	if err != nil {
		return err
	}
	if amount < 0 || amount > left {
		return BadAuthRequest("费用超出本轮或整部作品的剩余授权，请核对预算或缩小范围")
	}
	return nil
}

func validateProductionAmount(left, amount int64) error {
	if amount < 0 || amount > left {
		return BadAuthRequest("费用未确认或超过整部作品剩余授权，请核对预算或缩小范围")
	}
	return nil
}

func productionBudgetKey(kind string, parts ...string) string {
	return "budget/" + kind + "/" + creationHash(parts)
}

func productionBudgetEntry(parent *model.AgentProductionBinding, kind, key string, amount int64) model.AgentProductionBinding {
	return model.AgentProductionBinding{
		ID: newID(), UserID: parent.UserID, ProductionID: parent.ProductionID, RunID: parent.RunID, StepID: parent.StepID, Domain: productionBudgetDomain, Action: kind,
		ProjectID: parent.ProjectID, OperationKey: key, ObjectID: parent.ID, InputDigest: parent.InputDigest,
		ApprovalID: parent.ApprovalID, AuthorizedMicrocredits: amount, ReceiptRef: key, PayloadJSON: "{}",
	}
}

func sameProductionGrant(a, b *model.AgentProductionBinding) bool {
	return a.ID == b.ID && a.UserID == b.UserID && a.ProductionID == b.ProductionID && a.RunID == b.RunID && a.StepID == b.StepID &&
		a.Domain == b.Domain && a.Action == b.Action && a.ProjectID == b.ProjectID && a.InputDigest == b.InputDigest && a.OperationKey == b.OperationKey &&
		a.ObjectID == b.ObjectID && a.ObjectVersion == b.ObjectVersion && a.UnitID == b.UnitID && a.ShotID == b.ShotID &&
		a.PlanRevision == b.PlanRevision && a.Generation == b.Generation && a.AuthorizedMicrocredits == b.AuthorizedMicrocredits
}

// Called inside the existing approval transaction. The previously prepared
// quote is immutable. Grant identity is distinct from the native job ID,
// since a native batch can create several orders after the Agent exits.
func reserveProductionAction(tx *repository.Repository, b *model.AgentProductionBinding, states ...*cloudAgentRuntime) error {
	if b == nil || b.ApprovalID == "" || b.Domain == productionBudgetDomain || b.AuthorizedMicrocredits < 0 {
		return BadAuthRequest("缺少作品操作授权")
	}
	head, err := tx.AgentProduction(b.UserID, b.ProductionID, true)
	if err != nil {
		return err
	}
	current, err := tx.AgentProductionBinding(b.UserID, b.OperationKey)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	if current != nil && (!sameProductionGrant(b, current) || current.ApprovalID != "" && current.ApprovalID != b.ApprovalID) {
		return creationConflict("原作品操作、价格或审批已变化")
	}
	key := productionBudgetKey("grant", b.OperationKey)
	grant, err := tx.AgentProductionBinding(b.UserID, key)
	if err == nil {
		if current == nil || grant.ProductionID != b.ProductionID || grant.ObjectID != b.ID || grant.ApprovalID != b.ApprovalID || grant.InputDigest != b.InputDigest || grant.AuthorizedMicrocredits != b.AuthorizedMicrocredits {
			return creationConflict("作品授权记录不一致")
		}
		*b = *current
		return nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	// Replayed grants return above. For a new grant, run and work caps
	// must both fit under the same production lock. The active coordinator
	// passes its already verified state; a runner cannot omit this check.
	if len(states) > 0 {
		if err := checkProductionRunAllowance(tx, b.UserID, b.ProductionID, b.RunID, states[0], b.AuthorizedMicrocredits); err != nil {
			return err
		}
	} else if _, _, runner := repository.CloudAgentRunnerFromContext(tx.RequestContext()); runner {
		return creationConflict("缺少本轮作品预算授权")
	}
	// The current price and inputs were prepared under a specific user
	// authorization. Never turn a revision change into an implicit approval.
	if current != nil {
		var prepared struct {
			AuthorizationRevision int64 `json:"authorizationRevision"`
		}
		if json.Unmarshal([]byte(current.PayloadJSON), &prepared) != nil ||
			max(int64(1), prepared.AuthorizationRevision) != head.AuthorizationRevision ||
			current.NativeJobID != b.NativeJobID || current.PayloadJSON != b.PayloadJSON {
			return creationConflict("作品预算版本或预览已变化，请重新核价并审批")
		}
	}
	left, err := checkedProductionRemaining(tx, head, "")
	if err != nil {
		return err
	}
	if err = validateProductionAmount(left, b.AuthorizedMicrocredits); err != nil {
		return err
	}
	if current == nil {
		if err := tx.CreateAgentProductionBinding(b); err != nil {
			return err
		}
	} else {
		if b.Revision != current.Revision || current.ReceiptRef != "" {
			return creationConflict("作品审批已过期")
		}
		if err := tx.SaveAgentProductionBinding(b, current.Revision); err != nil {
			return err
		}
	}
	entry := productionBudgetEntry(b, "grant", key, b.AuthorizedMicrocredits)
	return tx.CreateAgentProductionBinding(&entry)
}

func jobBudgetKey(domain, nativeID string) string {
	return productionBudgetKey("job", domain, nativeID)
}

func (s *Service) linkProductionJob(a productionAction, nativeJobID string) error {
	tx := s.repo
	if a.State != nil {
		tx = s.runnerRepo(a.State)
	}
	return tx.Transaction(func(repo *repository.Repository) error { return bindProductionJob(repo, a, nativeJobID) })
}

func bindProductionJob(tx *repository.Repository, a productionAction, nativeJobID string) error {
	if a.Mode != "execute" || a.ApprovalID == "" || strings.TrimSpace(nativeJobID) == "" || len(nativeJobID) > 128 || a.Domain == productionBudgetDomain {
		return BadAuthRequest("缺少作品派单身份或批准记录")
	}
	// Match ordinary Agent admission lock order before taking the work lock.
	if err := tx.CheckCloudAgentRunner(a.UserID, a.RunID); err != nil {
		return err
	}
	head, err := tx.AgentProduction(a.UserID, a.ProductionID, true)
	if err != nil {
		return err
	}
	b, err := tx.AgentProductionBinding(a.UserID, a.OperationKey)
	if err != nil {
		return err
	}
	if b.ProductionID != a.ProductionID || b.RunID != a.RunID || b.Domain != a.Domain || b.Action != a.Action || b.StepID != a.StepID || b.ApprovalID != a.ApprovalID ||
		(a.ProjectID != "" && a.ProjectID != b.ProjectID) || (b.NativeJobID != "" && b.NativeJobID != nativeJobID) {
		return creationConflict("原生任务与作品批准的操作不一致")
	}
	if err = verifyProductionJobGrant(tx, b, nativeJobID, true); err != nil {
		return err
	}
	key := jobBudgetKey(a.Domain, nativeJobID)
	prior, err := tx.AgentProductionBinding(a.UserID, key)
	if err == nil {
		if prior.ObjectID != b.ID || prior.ProductionID != a.ProductionID || prior.ApprovalID != a.ApprovalID || prior.InputDigest != b.InputDigest {
			return creationConflict("该原生作业已有其他授权")
		}
		if _, err := checkedProductionRemaining(tx, head, ""); err != nil {
			return err
		}
		return nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	if _, err = checkedProductionRemaining(tx, head, ""); err != nil {
		return err
	}
	entry := productionBudgetEntry(b, "job", key, 0)
	entry.NativeJobID = nativeJobID
	return tx.CreateAgentProductionBinding(&entry)
}

func verifyProductionGrant(tx *repository.Repository, b *model.AgentProductionBinding) error {
	grant, err := tx.AgentProductionBinding(b.UserID, productionBudgetKey("grant", b.OperationKey))
	if err != nil {
		return err
	}
	if grant.Domain != productionBudgetDomain || grant.Action != "grant" || grant.ProductionID != b.ProductionID || grant.ApprovalID == "" || grant.ApprovalID != b.ApprovalID ||
		grant.ObjectID != b.ID || grant.InputDigest != b.InputDigest || grant.AuthorizedMicrocredits != b.AuthorizedMicrocredits {
		return creationConflict("作品任务的批准额度或版本已变化")
	}
	return nil
}

func verifyProductionJobGrant(tx *repository.Repository, b *model.AgentProductionBinding, nativeID string, attach bool) error {
	if err := verifyProductionGrant(tx, b); err != nil {
		return err
	}
	grant, err := tx.AgentProductionBinding(b.UserID, productionBudgetKey("grant", b.OperationKey))
	if err != nil {
		return err
	}
	// Hold the reverse reference as well. A crash between native admission
	// and public receipt persistence must not let one grant start a new job.
	if grant.NativeJobID == nativeID && nativeID != "" {
		return nil
	}
	if !attach || grant.NativeJobID != "" || nativeID == "" {
		return creationConflict("作品已关联其他原生作业，请先核对原任务")
	}
	grant.NativeJobID = nativeID
	return tx.SaveAgentProductionBinding(grant, grant.Revision)
}

// Resolve only the original, approved native job. Lookup is owner-scoped and
// does not infer a relationship from a matching product, project or canvas.
func productionJobApproval(tx *repository.Repository, userID, domain, nativeJobID string) (*model.AgentProductionBinding, error) {
	link, err := tx.AgentProductionJobLink(userID, domain, nativeJobID, jobBudgetKey(domain, nativeJobID))
	if err != nil || link == nil {
		return nil, err
	}
	head, err := tx.AgentProduction(userID, link.ProductionID, true)
	if err != nil {
		return nil, err
	}
	b, err := tx.AgentProductionBindingByID(userID, head.ID, link.ObjectID)
	if err != nil {
		return nil, err
	}
	if b.Domain != domain || b.RunID != link.RunID || b.ApprovalID != link.ApprovalID || b.InputDigest != link.InputDigest ||
		(b.NativeJobID != "" && b.NativeJobID != nativeJobID) {
		return nil, creationConflict("原生作业与作品授权不符")
	}
	if err = verifyProductionJobGrant(tx, b, nativeJobID, false); err != nil {
		return nil, err
	}
	if _, err = checkedProductionRemaining(tx, head, ""); err != nil {
		return nil, err
	}
	return b, nil
}

func (s *Service) bindProductionTask(tx *repository.Repository, task *model.Task, order *model.BillingOrder, domain, nativeJobID string) error {
	return chargeProductionTask(tx, task, order, domain, nativeJobID, false)
}

func bindRequiredProductionTask(tx *repository.Repository, task *model.Task, order *model.BillingOrder, domain, nativeJobID string) error {
	return chargeProductionTask(tx, task, order, domain, nativeJobID, true)
}

func chargeProductionTask(tx *repository.Repository, task *model.Task, order *model.BillingOrder, domain, nativeJobID string, required bool) error {
	if task == nil || task.UserID == "" || task.ID == "" {
		return BadAuthRequest("缺少可核对的任务")
	}
	b, err := productionJobApproval(tx, task.UserID, domain, nativeJobID)
	if err != nil {
		return err
	}
	if b == nil {
		if required {
			return creationConflict("原生作业尚未绑定作品授权")
		}
		return nil
	}
	if order == nil || order.TaskID != task.ID || (task.BillingOrderID != "" && task.BillingOrderID != order.ID) || task.AuthorizedChargeMicrocredits > order.ChargeLimitMicrocredits {
		return creationConflict("作品派单缺少明确报价或订单与任务不一致")
	}
	used, err := tx.AgentProductionExposure(b.UserID, b.ProductionID, b.ID, "")
	if err != nil {
		return err
	}
	return bindProductionOrder(tx, b, "allocation", nativeJobID, order, b.AuthorizedMicrocredits-used)
}

func bindProductionOrder(tx *repository.Repository, b *model.AgentProductionBinding, kind, nativeID string, o *model.BillingOrder, left int64) error {
	if o == nil || o.ID == "" || o.TaskID == "" || o.UserID != b.UserID || o.Status != model.BillingStatusReserved || !o.ChargeLimitSet || o.AmountMicrocredits < 0 ||
		o.ReservedAmountMicrocredits < 0 || o.ChargeLimitMicrocredits < max(o.ReservedAmountMicrocredits, o.AmountMicrocredits) {
		return BadAuthRequest("该渠道未提供可核验的单笔收费上限，不能在作品预算内自动派单")
	}
	key := productionBudgetKey("order", o.TaskID)
	entry := productionBudgetEntry(b, kind, key, o.ChargeLimitMicrocredits)
	entry.TaskID, entry.OrderID, entry.NativeJobID = o.TaskID, o.ID, nativeID
	// Claim the task identity before reserving its wallet order. Lower layers
	// retain their existing idempotency and can roll this binding back too.
	if err := validateProductionAmount(left, entry.AuthorizedMicrocredits); err != nil {
		return err
	}
	return tx.CreateAgentProductionBinding(&entry)
}

func bindProductionAgentOrders(tx *repository.Repository, run *model.CloudAgentExecution, state *cloudAgentRuntime, runRemainder int64, orders ...*model.BillingOrder) error {
	intent := state.Request.Production
	if intent == nil || len(orders) == 0 {
		return nil
	}
	head, err := tx.AgentProduction(run.UserID, intent.ID, true)
	if err != nil {
		return err
	}
	if head.BranchID != state.Request.BranchID {
		return creationConflict("本轮分支没有该作品的消费授权")
	}
	if head.RootRunID != run.ID {
		actual, err := tx.CloudAgentControl(run.UserID, run.ID)
		if err != nil {
			return err
		}
		if firstNonEmpty(actual.ConversationID, actual.ID) != head.ConversationID {
			return creationConflict("本轮对话没有该作品的消费授权")
		}
	}
	left, err := checkedProductionRemaining(tx, head, "")
	if err != nil {
		return err
	}
	// Parent admission has subtracted all Agent orders, including this
	// batch. Under the work lock subtract only native grants from that
	// remainder. An allocation beneath a grant is not a second purchase.
	grants, err := tx.AgentProductionRunGrants(run.UserID, head.ID, run.ID)
	if err != nil {
		return err
	}
	if grants > runRemainder {
		return BadAuthRequest("本轮剩余积分不足，请核对已批准的制作步骤")
	}
	for _, o := range orders {
		if o == nil {
			return BadAuthRequest("作品内的模型任务需要明确计费上限，未提交")
		}
		b := model.AgentProductionBinding{UserID: run.UserID, ProductionID: head.ID, RunID: run.ID, StepID: "agent", InputDigest: creationHash([]string{run.ID, o.TaskID, o.ID})}
		if err := bindProductionOrder(tx, &b, "debit", "", o, left); err != nil {
			return err
		}
		left -= o.ChargeLimitMicrocredits
	}
	return nil
}
