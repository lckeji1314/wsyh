package app

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/protocol"
)

type taskBillingRepositoryStub struct {
	runningCalls      []string
	settleCalls       []string
	restoreCalls      []string
	refundCalls       []string
	uncertainCalls    []string
	order             *model.BillingOrder
	orderErr          error
	hasSuccessfulCall bool
	callErr           error
}

func (r *taskBillingRepositoryStub) MarkBillingRunning(orderID string) error {
	r.runningCalls = append(r.runningCalls, orderID)
	return nil
}

func (r *taskBillingRepositoryStub) SettleBillingOrder(orderID string, providerRequestID string) error {
	r.settleCalls = append(r.settleCalls, orderID+":"+providerRequestID)
	return nil
}

func (r *taskBillingRepositoryStub) RestoreRefundedBillingOrder(orderID string, providerRequestID string) error {
	r.restoreCalls = append(r.restoreCalls, orderID+":"+providerRequestID)
	return nil
}

func (r *taskBillingRepositoryStub) RefundBillingOrder(orderID string, errorText string) error {
	r.refundCalls = append(r.refundCalls, orderID+":"+errorText)
	return nil
}

func (r *taskBillingRepositoryStub) MarkBillingUncertain(orderID string, errorText string) error {
	r.uncertainCalls = append(r.uncertainCalls, orderID+":"+errorText)
	return nil
}

func (r *taskBillingRepositoryStub) BillingOrder(string) (*model.BillingOrder, error) {
	return r.order, r.orderErr
}

func (r *taskBillingRepositoryStub) BillingOrderHasSuccessfulBillableCall(string) (bool, error) {
	return r.hasSuccessfulCall, r.callErr
}

func TestTaskBillingCoordinatorEmptyOrderIsNoOp(t *testing.T) {
	repo := &taskBillingRepositoryStub{}
	billing := newTaskBillingCoordinator(repo)

	if err := billing.MarkBillingRunning(""); err != nil {
		t.Fatalf("MarkBillingRunning() error = %v", err)
	}
	if err := billing.SettleBilling("", "provider-1"); err != nil {
		t.Fatalf("SettleBilling() error = %v", err)
	}
	if err := billing.RestoreRefundedBilling("", "provider-1"); err != nil {
		t.Fatalf("RestoreRefundedBilling() error = %v", err)
	}
	if err := billing.RefundBilling("", "refund"); err != nil {
		t.Fatalf("RefundBilling() error = %v", err)
	}
	if err := billing.MarkBillingUncertain("", "uncertain"); err != nil {
		t.Fatalf("MarkBillingUncertain() error = %v", err)
	}
	if billing.BillingFailureRequiresReview("", errors.New("timeout")) {
		t.Fatal("BillingFailureRequiresReview() = true for empty order")
	}
	if len(repo.runningCalls)+len(repo.settleCalls)+len(repo.restoreCalls)+len(repo.refundCalls)+len(repo.uncertainCalls) != 0 {
		t.Fatalf("empty order should not reach repository: %#v", repo)
	}
}

func TestTaskBillingCoordinatorTruncatesFailureText(t *testing.T) {
	repo := &taskBillingRepositoryStub{}
	billing := newTaskBillingCoordinator(repo)
	reason := strings.Repeat("中", 1001)

	if err := billing.RefundBilling("order-1", reason); err != nil {
		t.Fatalf("RefundBilling() error = %v", err)
	}
	if err := billing.MarkBillingUncertain("order-1", reason); err != nil {
		t.Fatalf("MarkBillingUncertain() error = %v", err)
	}
	if got := repo.refundCalls[0]; !strings.HasSuffix(got, strings.Repeat("中", 1000)+"...") {
		t.Fatalf("refund reason was not truncated with compatibility suffix: %q", got)
	}
	if got := repo.uncertainCalls[0]; !strings.HasSuffix(got, strings.Repeat("中", 1000)+"...") {
		t.Fatalf("uncertain reason was not truncated with compatibility suffix: %q", got)
	}
}

func TestTaskBillingCoordinatorHidesUpstreamAddressInReason(t *testing.T) {
	repo := &taskBillingRepositoryStub{}
	billing := newTaskBillingCoordinator(repo)
	reason := `Post "https://www.kccai.ai/v1/images/generations": http2: server sent GOAWAY and closed the connection`

	if err := billing.RefundBilling("order-1", reason); err != nil {
		t.Fatalf("RefundBilling() error = %v", err)
	}
	if err := billing.MarkBillingUncertain("order-1", reason); err != nil {
		t.Fatalf("MarkBillingUncertain() error = %v", err)
	}
	for name, got := range map[string]string{"refund": repo.refundCalls[0], "uncertain": repo.uncertainCalls[0]} {
		if strings.Contains(got, "kccai.ai") {
			t.Fatalf("%s reason leaked upstream host: %q", name, got)
		}
		if !strings.Contains(got, upstreamAddressLinkPlaceholder) {
			t.Fatalf("%s reason should mark the hidden link: %q", name, got)
		}
	}
}

func TestTaskBillingCoordinatorFailureReviewPolicy(t *testing.T) {
	tests := []struct {
		name string
		stub taskBillingRepositoryStub
		err  error
		want bool
	}{
		{name: "uncertain transport error", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusSettled}}, err: errors.New("upstream timeout"), want: true},
		{name: "order lookup error", stub: taskBillingRepositoryStub{orderErr: errors.New("database unavailable")}, err: errors.New("provider unavailable"), want: true},
		{name: "uncertain order", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusUncertain}}, err: errors.New("provider rejected"), want: true},
		{name: "successful billable call", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusRunning}, hasSuccessfulCall: true}, err: errors.New("provider rejected"), want: true},
		{name: "normal failed call", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusRunning}}, err: errors.New("provider rejected"), want: false},
		{name: "image usage HTTP failure requires review", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusRunning, BillingMode: "image_usage"}}, err: providerHTTPError{StatusCode: 500, Body: "provider rejected"}, want: true},
		{name: "wrapped image usage HTTP failure requires review", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusRunning, BillingMode: "image_usage"}}, err: fmt.Errorf("image generation failed: %w", providerHTTPError{StatusCode: 400, Body: "provider rejected"}), want: true},
		{name: "fixed price HTTP failure releases reservation", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusRunning, BillingMode: "per_call"}}, err: providerHTTPError{StatusCode: 400, Body: "provider rejected"}, want: false},
		{name: "image usage explicit terminal failure releases reservation", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusRunning, BillingMode: "image_usage"}}, err: providerTaskTerminalError{TaskID: "provider-1", Status: protocol.StatusFailed, Message: "reference image missing"}, want: false},
		{name: "billable call lookup error", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusRunning}, callErr: errors.New("database unavailable")}, err: errors.New("provider rejected"), want: true},
		{name: "explicit upstream failure mentioning timeout", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusRunning}}, err: providerTaskTerminalError{TaskID: "provider-1", Status: protocol.StatusFailed, Message: "upstream generation timeout"}, want: false},
		{name: "explicit upstream failure with successful billable call", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusRunning}, hasSuccessfulCall: true}, err: providerTaskTerminalError{TaskID: "provider-1", Status: protocol.StatusFailed, Message: "upstream generation timeout"}, want: true},
		{name: "explicit failure resolves uncertain order", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusUncertain}}, err: providerTaskTerminalError{TaskID: "provider-1", Status: protocol.StatusFailed, Message: "reference image missing"}, want: false},
		{name: "explicit cancellation resolves uncertain order", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusUncertain}}, err: providerTaskTerminalError{TaskID: "provider-1", Status: protocol.StatusCancelled, Message: "cancelled upstream"}, want: false},
		{name: "explicit failure preserves uncertain order with successful call", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusUncertain}, hasSuccessfulCall: true}, err: providerTaskTerminalError{TaskID: "provider-1", Status: protocol.StatusFailed, Message: "reference image missing"}, want: true},
		{name: "failure text alone cannot resolve uncertain order", stub: taskBillingRepositoryStub{order: &model.BillingOrder{Status: model.BillingStatusUncertain}}, err: errors.New("task_failed: reference image missing"), want: true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			billing := newTaskBillingCoordinator(&tt.stub)
			if got := billing.BillingFailureRequiresReview("order-1", tt.err); got != tt.want {
				t.Fatalf("BillingFailureRequiresReview() = %v, want %v", got, tt.want)
			}
		})
	}
}
