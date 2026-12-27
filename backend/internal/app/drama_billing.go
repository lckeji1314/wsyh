package app

import (
	"encoding/json"
	"errors"
	"math"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// 短剧作品花费一律按计费订单当前状态计算（见 repository.DramaBillingTotals）：
// 已结算记实收、已退回记 0、其余状态记冻结额并单独展示为“冻结中”。
// drama_productions.spent_microcredits 只是流水线实收的缓存，展示与预算都不以它为准。

// dramaBillingSettleGrace 是任务进入终态后等待订单结算或退回的时间。正常结算紧跟任务终态；
// 超时仍未落到终态（如结算失败、等待人工核对）时按冻结额记作业花费，不让作业一直挂起。
const dramaBillingSettleGrace = 2 * time.Minute

// dramaOrderSpend 按作品花费口径拆分一张订单：charged 是实收，held 是仍冻结的金额；settled 表示订单已到终态。
func dramaOrderSpend(order model.BillingOrder) (charged int64, held int64, settled bool) {
	switch order.Status {
	case model.BillingStatusSettled:
		return order.ActualAmountMicrocredits, 0, true
	case model.BillingStatusRefunded:
		return 0, 0, true
	}
	return 0, order.AmountMicrocredits, false
}

func (s *Service) dramaBillingTotals(production *model.DramaProduction) (repository.DramaBillingTotals, error) {
	totals, err := s.repo.DramaBillingTotals(production.UserID, []string{production.ProjectID})
	if err != nil {
		return repository.DramaBillingTotals{}, err
	}
	return totals[production.ProjectID], nil
}

// dramaPendingBilling 表示任务已结束但订单还没结算或退回：作业保持运行，下一轮再读。
type dramaPendingBilling struct{ orderID string }

func (e *dramaPendingBilling) Error() string { return "任务计费订单尚未结算：" + e.orderID }

// dramaTaskFinishedAt 是任务进入终态的时间；旧任务没有完成时间时按最后更新时间。
func dramaTaskFinishedAt(task *model.Task) time.Time {
	if task.CompletedAt != nil {
		return *task.CompletedAt
	}
	return task.UpdatedAt
}

var (
	errDramaApprovalBudget  = errors.New("本次派单将超过网站批准的积分额度或作品预算，已暂停制作")
	errDramaApprovalPrice   = errors.New("本次派单缺少可锁定上限的有效报价，已暂停制作")
	errDramaApprovalChanged = errors.New("已审批的作业内容发生变化，已暂停制作，请重新申请")
)

func dramaApprovalStopsDispatch(err error) bool {
	return errors.Is(err, errDramaApprovalBudget) || errors.Is(err, errDramaApprovalPrice) || errors.Is(err, errDramaApprovalChanged)
}

func newDramaApproval(operationID string, cap, budget, committed int64) (*dramaApproval, error) {
	if strings.TrimSpace(operationID) == "" || cap <= 0 || budget < 0 || committed < 0 || cap > math.MaxInt64-committed {
		return nil, BadAuthRequest("短剧审批标识或积分上限无效")
	}
	limit := committed + cap
	if budget > 0 {
		limit = min(limit, budget)
	}
	if limit <= committed {
		return nil, BadAuthRequest("已达到作品预算上限（含冻结和画布精修费用），请先调整预算")
	}
	return &dramaApproval{ID: operationID, StartedAt: time.Now().UTC(), Cap: cap, ProjectLimit: limit}, nil
}

// 在作品锁内重新检查授权。独立核算本轮订单，避免旧单退款后把释放的余额误当作新额度。
// 只允许能够在入队、换线、最终结算三个环节都执行单笔限额的计费方式。
func checkDramaTaskApproval(repo *repository.Repository, job *model.DramaJob, task *model.Task, order *model.BillingOrder) error {
	if task.ProjectID != job.ProjectID || task.UserID == "" || task.ProjectID == "" {
		return repository.ErrDramaJobChanged
	}
	row, err := repo.DramaBillingProductionForUpdate(task.UserID, task.ProjectID)
	if err != nil {
		return err
	}
	stored, err := readStoredDramaSettings(row.SettingsJSON)
	if err != nil {
		return err
	}
	grant := stored.Approval.forJob(row, job)
	if grant == nil {
		if task.ApprovalID != "" || (!job.RunWhilePaused && row.Status != model.DramaStatusRunning) {
			return repository.ErrDramaJobChanged
		}
		return nil
	}
	if grant.ID != task.ApprovalID || row.Status != model.DramaStatusRunning || !grant.allows(job) {
		return repository.ErrDramaJobChanged
	}
	if order == nil || order.ID == "" || order.UserID != task.UserID || order.TaskID != task.ID || order.Status != model.BillingStatusReserved ||
		order.AmountMicrocredits < 0 || order.ReservedAmountMicrocredits != order.AmountMicrocredits || "canvas_"+order.Capability != task.Type {
		return errDramaApprovalPrice
	}
	switch order.BillingMode {
	case "fixed_request", "image_usage", "per_second", "token":
	default:
		return errDramaApprovalPrice
	}
	usage, err := repo.DramaApprovalUsage(task.UserID, task.ProjectID, grant.ID, job.ID)
	if err != nil {
		return err
	}
	if grant.retrying() {
		if job.Status != model.DramaJobQueued || usage.JobTasks > 0 || order.Capability != dramaDispatchPool(job.Kind) {
			return dramaReject(errors.New("网站仅批准每项失败作业重试一次，未授权追加生成"))
		}
		switch job.Kind {
		case model.DramaJobCastImage, model.DramaJobSegmentPrompt, model.DramaJobSegmentVideo, model.DramaJobScript:
			target := grant.RetryJobs[job.ID]
			var payload dramaRevisionPayload
			if json.Unmarshal([]byte(job.PayloadJSON), &payload) != nil || payload.Revision != target.Revision {
				return errDramaApprovalChanged
			}
		}
	}
	limit := grant.ProjectLimit
	if row.BudgetMicrocredits > 0 {
		limit = min(limit, row.BudgetMicrocredits)
	}
	amount := order.AmountMicrocredits
	if usage.ProjectMicrocredits < 0 || usage.ApprovalMicrocredits < 0 || row.BudgetMicrocredits < 0 ||
		amount > limit-usage.ProjectMicrocredits || amount > grant.Cap-usage.ApprovalMicrocredits {
		return errDramaApprovalBudget
	}
	task.RequestID, task.AuthorizedChargeMicrocredits = job.ID, amount
	// 后续步骤属于本轮制作，不能在暂停后沿用更早的网页单项授权。
	job.RunWhilePaused = false
	order.ChargeLimitSet, order.ChargeLimitMicrocredits = true, amount
	return nil
}
