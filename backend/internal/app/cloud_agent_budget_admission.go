package app

import (
	"math"
	"slices"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// A settlement below the quote, or a refund, changes the wallet. Neither
// creates fresh permission to buy a second generation with the same approval.
func cloudAgentAuthorizedAmount(o model.BillingOrder) int64 {
	amount := max(int64(0), o.AmountMicrocredits, o.ReservedAmountMicrocredits, o.ActualAmountMicrocredits)
	// A cheaper supplier lowers the reservation but preserves the original
	// order cap. Token settlement can still supplement up to that amount.
	// A positive limit is also authoritative on orders predating ChargeLimitSet.
	if o.ChargeLimitSet || o.ChargeLimitMicrocredits > 0 {
		amount = max(amount, o.ChargeLimitMicrocredits)
	}
	return amount
}

func cloudAgentTaskAuthorizedAmount(task model.Task, o model.BillingOrder) int64 {
	amount := cloudAgentAuthorizedAmount(o)
	// The task snapshot belongs to its current order only. Applying it to
	// earlier attempts would charge the same approval against the run twice.
	if task.ID != "" && task.ID == o.TaskID && o.ID != "" && task.BillingOrderID == o.ID {
		amount = max(amount, task.AuthorizedChargeMicrocredits)
	}
	return amount
}

func cloudAgentBudgetLimit(state *cloudAgentRuntime) int64 {
	if state == nil {
		return 0
	}
	cap := state.Request.Budget.MaxCredits
	if cap <= 0 || cap > 1_000_000 || math.IsNaN(cap) {
		return 0
	}
	return int64(math.Floor(cap * float64(CreditScale)))
}

func cloudAgentBudgetRows(repo *repository.Repository, userID, runID string, state *cloudAgentRuntime, details bool) (repository.CloudAgentBudgetRecords, error) {
	var runs []string
	ids := slices.Clone(state.TaskIDs)
	if runID != "" {
		runs = []string{runID}
		// The completed run is immutable. These additional orders can outlive both
		// their task and the visual cache, so also resolve the durable slot IDs.
		ids = append(ids, projVisionTaskSlots(userID, runID)...)
	}
	return repo.CloudAgentBudgetRecords(userID, runs, ids, details)
}

// Reconcile all linked orders, including retried historical tasks, in a
// single indexed projection. At dispatch the worker already owns one order;
// exclude only that current order, never earlier purchases for the same task.
func cloudAgentBudgetExposure(rows repository.CloudAgentBudgetRecords, excludeTaskID string) (int64, error) {
	var total int64
	byTask := make(map[string]model.Task, len(rows.Tasks))
	for _, t := range rows.Tasks {
		byTask[t.ID] = t
	}
	charged := map[string]string{}
	for _, o := range rows.Orders {
		if o.ID == "" || o.TaskID == "" || o.AmountMicrocredits < 0 || o.ActualAmountMicrocredits < 0 || o.ReservedAmountMicrocredits < 0 || o.ChargeLimitMicrocredits < 0 {
			return 0, creationConflict("订单信息不完整，请核对原任务")
		}
		if charged[o.ID] == o.TaskID {
			continue
		}
		if charged[o.ID] != "" {
			return 0, creationConflict("订单与任务关联不一致，请核对原任务")
		}
		charged[o.ID] = o.TaskID
		if excludeTaskID != "" && o.TaskID == excludeTaskID && o.ID == byTask[o.TaskID].BillingOrderID {
			continue
		}
		amount := cloudAgentTaskAuthorizedAmount(byTask[o.TaskID], o)
		if amount > math.MaxInt64-total {
			return 0, creationConflict("订单金额异常，请先核对账单")
		}
		total += amount
	}
	for _, t := range rows.Tasks {
		if (t.BillingOrderID != "" && charged[t.BillingOrderID] != t.ID) || (t.BillingOrderID == "" && t.AuthorizedChargeMicrocredits > 0) {
			return 0, creationConflict("任务的计费回执尚未核实，请先核对原订单")
		}
	}
	return total, nil
}

func cloudAgentBudgetRemaining(repo *repository.Repository, userID, runID string, state *cloudAgentRuntime, excludeTaskID string) (int64, error) {
	if repo == nil || state == nil || userID == "" {
		return 0, BadAuthRequest("缺少预算归属")
	}
	rows, err := cloudAgentBudgetRows(repo, userID, runID, state, false)
	if err != nil {
		return 0, err
	}
	total, err := cloudAgentBudgetExposure(rows, excludeTaskID)
	if err != nil {
		return 0, err
	}
	left := cloudAgentBudgetLimit(state) - total
	if intent := state.Request.Production; intent != nil {
		head, err := repo.AgentProduction(userID, intent.ID, false)
		if err != nil {
			return 0, err
		}
		available, err := checkedProductionRemaining(repo, head, excludeTaskID)
		if err != nil {
			return 0, err
		}
		grants, err := repo.AgentProductionRunGrants(userID, intent.ID, runID)
		if err != nil {
			return 0, err
		}
		left = min(max(int64(0), left)-grants, available)
	}
	return left, nil
}

func (s *Service) cloudAgentDispatchBudget(run *model.CloudAgentExecution, state *cloudAgentRuntime, taskID string) (int64, error) {
	if run == nil || taskID == "" {
		return 0, BadAuthRequest("缺少需要复核的任务")
	}
	return cloudAgentBudgetRemaining(s.repo, run.UserID, run.ID, state, taskID)
}

// The parent execution row is the serialization point shared by child
// batches, media, text, quality reviews and post-run visual requests.
// Reservation is performed by the existing wallet in this same transaction.
func cloudAgentCheckBudgetAdmission(tx *repository.Repository, run *model.CloudAgentExecution, state *cloudAgentRuntime, orders ...*model.BillingOrder) error {
	return cloudAgentCheckBudgetAdmissionFor(tx, run, state, nil, orders...)
}
func cloudAgentCheckBudgetAdmissionFor(tx *repository.Repository, run *model.CloudAgentExecution, state *cloudAgentRuntime, visual *model.Task, orders ...*model.BillingOrder) error {
	if run == nil || state == nil || run.ID == "" || run.UserID == "" || cloudAgentBudgetLimit(state) <= 0 {
		return BadAuthRequest("缺少有效的本轮积分授权")
	}
	locked, err := tx.LockCloudAgentBudget(run.UserID, run.ID)
	if err != nil {
		return err
	}
	if locked.CleanupPending || locked.MemoryScope != run.MemoryScope || locked.CanvasID != run.CanvasID || (visual != nil && locked.Status != "completed") || (visual == nil && cloudAgentRunTerminal(locked.Status)) {
		return creationConflict("当前任务或画布授权已变化，未提交")
	}
	rows, err := cloudAgentBudgetRows(tx, run.UserID, run.ID, state, false)
	if err != nil {
		return err
	}
	if visual != nil {
		if visual.UserID != run.UserID || visual.AgentRunID != run.ID || visual.Operation != projectVisionOperation || !slices.Contains(projVisionTaskSlots(run.UserID, run.ID), visual.ID) {
			return BadAuthRequest("视觉任务与原始授权不匹配")
		}
		for _, t := range rows.Tasks {
			if t.Operation == projectVisionOperation && (t.Status == model.TaskStatusQueued || t.Status == model.TaskStatusRunning || t.ID == visual.ID) {
				return creationConflict("已有视觉核验任务，请核对原任务")
			}
		}
		for _, o := range rows.Orders {
			if slices.Contains(projVisionTaskSlots(run.UserID, run.ID), o.TaskID) && (o.TaskID == visual.ID || o.Status != model.BillingStatusSettled && o.Status != model.BillingStatusRefunded) {
				return creationConflict("视觉核验订单仍需核对，未重复购买")
			}
		}
	}
	used, err := cloudAgentBudgetExposure(rows, "")
	if err != nil {
		return err
	}
	left := cloudAgentBudgetLimit(state) - used
	for _, o := range orders {
		if o == nil {
			continue
		}
		if o.UserID != run.UserID || o.AmountMicrocredits < 0 || o.ChargeLimitMicrocredits < 0 {
			return BadAuthRequest("本轮订单归属或报价不匹配")
		}
		authorized := cloudAgentAuthorizedAmount(*o)
		if authorized > left {
			return BadAuthRequest("本轮剩余积分不足，未提交新任务")
		}
		left -= authorized
	}
	return bindProductionAgentOrders(tx, run, state, left, orders...)
}

func (s *Service) createBudgetedVisualTask(task *model.Task, order *model.BillingOrder, policy RuntimePolicySetting, admission *taskAdmission) error {
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	err := s.repo.Transaction(func(tx *repository.Repository) error {
		if err := cloudAgentCheckBudgetAdmissionFor(tx, admission.AgentBudget, admission.AgentBudgetState, task, order); err != nil {
			return err
		}
		return createTaskWithStorageQuotaRepository(tx, task, order, policy)
	})
	if err == nil {
		delete(s.taskStorageUsageCache, task.UserID)
		s.wakeTaskDispatcher()
	}
	return err
}

// External MCP calls have no trusted platform price contract. Neither a tool
// argument nor a model-generated price can authorize a billable purchase.
func cloudAgentCheckMCPBudget(call cloudAgentCall) error {
	args, err := cloudAgentDecodeMCPCall(call)
	if err != nil {
		return err
	}
	clean := strings.NewReplacer("-", "", "_", "", " ", "", ".", "", "/", "", ":", "")
	normalized := func(raw string) string { return clean.Replace(strings.ToLower(strings.TrimSpace(raw))) }
	financial := func(name string) bool {
		switch normalized(name) {
		case "pay", "payment", "charge", "chargecard", "createpayment", "submitpayment", "chargecustomer", "purchase", "buynow", "buy", "purchasecredits", "placeorder", "submitorder", "checkout", "subscribe", "purchasesubscription", "transferfunds", "sendmoney", "payinvoice", "generationsubmit":
			return true
		}
		return false
	}
	// MCP names may carry a server or tool namespace. A nested payment
	// directive is still a purchase even when the outer tool is generic.
	unpriced := func(name string) bool {
		if financial(name) {
			return true
		}
		name = strings.ReplaceAll(name, "__", ".")
		if index := strings.LastIndexAny(name, ".:/"); index >= 0 {
			return financial(name[index+1:])
		}
		return false
	}
	var paidArguments func(any) bool
	paidArguments = func(raw any) bool {
		switch input := raw.(type) {
		case map[string]any:
			for k, v := range input {
				switch normalized(k) {
				case "action", "operation", "command":
					if op, ok := v.(string); ok && unpriced(op) {
						return true
					}
				case "paid", "billable", "requirespayment", "allowcharge", "autopay", "amountmicrocredits", "paymentamount", "chargeamount", "creditscost":
					if v != nil && v != false && v != float64(0) && v != "" {
						return true
					}
				}
				if paidArguments(v) {
					return true
				}
			}
		case []any:
			for _, value := range input {
				if paidArguments(value) {
					return true
				}
			}
		}
		return false
	}
	if unpriced(args.ToolName) || paidArguments(args.Arguments) {
		return BadAuthRequest("外部 MCP 没有可核验的平台报价与扣费上限，请在原服务核对费用并手动确认")
	}
	return nil
}
