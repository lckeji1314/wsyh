package app

import (
	"errors"
	"strings"

	"yingce/backend/internal/model"
)

// taskBillingCoordinator 只负责任务生命周期中的计费状态迁移和核对策略。
//
// 兑换码、充值和管理员人工核对仍属于 finance service；这里收敛的是任务
// 从排队、上游调用到终态这一条链路，避免 worker、provider 和终态协调器
// 各自决定如何退款或进入待核对。
type taskBillingCoordinator struct {
	repo taskBillingRepository
}

type taskBillingRepository interface {
	MarkBillingRunning(orderID string) error
	SettleBillingOrder(orderID string, providerRequestID string) error
	RestoreRefundedBillingOrder(orderID string, providerRequestID string) error
	RefundBillingOrder(orderID string, errorText string) error
	MarkBillingUncertain(orderID string, errorText string) error
	BillingOrder(orderID string) (*model.BillingOrder, error)
	BillingOrderHasSuccessfulBillableCall(orderID string) (bool, error)
}

func newTaskBillingCoordinator(repo taskBillingRepository) *taskBillingCoordinator {
	return &taskBillingCoordinator{repo: repo}
}

func (c *taskBillingCoordinator) MarkBillingRunning(orderID string) error {
	if orderID == "" {
		return nil
	}
	return c.repo.MarkBillingRunning(orderID)
}

func (c *taskBillingCoordinator) SettleBilling(orderID string, providerRequestID string) error {
	if orderID == "" {
		return nil
	}
	return c.repo.SettleBillingOrder(orderID, providerRequestID)
}

func (c *taskBillingCoordinator) BillingOrder(orderID string) (*model.BillingOrder, error) {
	if orderID == "" {
		return nil, nil
	}
	return c.repo.BillingOrder(orderID)
}

func (c *taskBillingCoordinator) SettleBillingWithAudioDuration(orderID string, providerRequestID string, durationMs int64) error {
	if orderID == "" {
		return nil
	}
	if repo, ok := c.repo.(interface {
		SettleBillingOrderWithAudioDuration(string, string, int64) error
	}); ok {
		return repo.SettleBillingOrderWithAudioDuration(orderID, providerRequestID, durationMs)
	}
	return c.repo.SettleBillingOrder(orderID, providerRequestID)
}

func (c *taskBillingCoordinator) RestoreRefundedBilling(orderID string, providerRequestID string) error {
	if orderID == "" {
		return nil
	}
	return c.repo.RestoreRefundedBillingOrder(orderID, providerRequestID)
}

func (c *taskBillingCoordinator) RefundBilling(orderID string, errorText string) error {
	if orderID == "" {
		return nil
	}
	return c.repo.RefundBillingOrder(orderID, truncateRunes(redactUpstreamAddress(errorText), 1000))
}

func (c *taskBillingCoordinator) MarkBillingUncertain(orderID string, errorText string) error {
	if orderID == "" {
		return nil
	}
	return c.repo.MarkBillingUncertain(orderID, truncateRunes(redactUpstreamAddress(errorText), 1000))
}

func (c *taskBillingCoordinator) BillingFailureRequiresReview(orderID string, err error) bool {
	if orderID == "" {
		return false
	}
	// 上游已明确返回失败终态时，原因里的 timeout、524 等字样是上游自述，不代表本地连接中断；
	// 是否仍有成功的计费调用照常由下面的订单和调用日志检查决定。
	var terminal providerTaskTerminalError
	terminalFailure := errors.As(err, &terminal)
	if !terminalFailure && billingFailureUncertain(err) {
		return true
	}
	order, orderErr := c.repo.BillingOrder(orderID)
	if orderErr != nil || order == nil || (order.Status == model.BillingStatusUncertain && !terminalFailure) {
		return true
	}
	if order.BillingMode == "image_usage" {
		var upstream providerHTTPError
		if errors.As(err, &upstream) {
			return true
		}
	}
	hasSuccessfulCall, logErr := c.repo.BillingOrderHasSuccessfulBillableCall(orderID)
	return logErr != nil || hasSuccessfulCall
}

func billingFailureUncertain(err error) bool {
	if err == nil {
		return false
	}
	// HTTP 成功后内容校验失败仍可能产生供应商费用，不能因日志标为失败而直接退款。
	var textResponse providerTextResponseError
	if errors.As(err, &textResponse) || isRouteDispatchUncertain(err) {
		return true
	}
	message := strings.ToLower(err.Error())
	for _, marker := range []string{"524", "timeout", "超时", "deadline exceeded", "context canceled", "connection reset", "unexpected eof", "broken pipe"} {
		if strings.Contains(message, marker) {
			return true
		}
	}
	return false
}
