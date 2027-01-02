package app

import (
	"context"
	"errors"

	"gorm.io/gorm"
	mcpintegration "yingce/backend/internal/integrations/mcp"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// CloudAgentRecoveryPolicy describes the next safe operation. It is advisory:
// the server re-reads the original task, receipt and authorization on execution.
type CloudAgentRecoveryPolicy struct {
	Reason    string `json:"reason,omitempty"`
	Action    string `json:"action"`
	Automatic bool   `json:"automatic"`
	TaskID    string `json:"taskId,omitempty"`
}

const (
	recoveryNetwork     = "network_interrupted"
	recoveryTimeout     = "model_timeout"
	recoveryRate        = "model_rate_limited"
	recoveryUnavailable = "model_unavailable"
	recoveryArguments   = "invalid_arguments"
	recoveryTool        = "tool_failed"
	recoveryMissing     = "resource_missing"
	recoveryConflict    = "version_conflict"
	recoveryRejected    = "approval_rejected"
	recoveryCancelled   = "user_cancelled"
	recoveryBalance     = "insufficient_balance"
	recoveryUncertain   = "submission_uncertain"
)

func cloudAgentStopRecovery(reason string) *CloudAgentRecoveryPolicy {
	return &CloudAgentRecoveryPolicy{Reason: reason, Action: "stop"}
}

func cloudAgentPendingModelReceipt(taskID string) error {
	return agentModelFailure(agentModelFailureSubmission, BadAuthRequest("原模型任务的受理状态或费用尚未核实，已停止自动重发。请在任务中心核对任务 "+taskID+" 和原订单。"))
}

func retryAgentInspectionRead(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || isRouteDispatchUncertain(err) {
		return false
	}
	var uncertain *mcpintegration.UncertainExecutionError
	var appErr *AppError
	if errors.As(err, &uncertain) || errors.As(err, &appErr) {
		return false
	}
	switch agentModelErrorReason(err) {
	case agentModelFailureDNS, agentModelFailureReset, agentModelFailureRefused, agentModelFailureEOF, agentModelFailureTimeout:
		return true
	default:
		return false
	}
}

func agentRecoveryReason(code string) string {
	switch code {
	case "model_connection_reset", "model_connection_refused", "model_transport_eof", "upstream_dns_failed", "network_error", recoveryNetwork:
		return recoveryNetwork
	case "model_step_timeout", "model_request_timeout", "upstream_timeout", recoveryTimeout:
		return recoveryTimeout
	case "rate_limit", "too_many_requests", "rate_limit_exceeded", recoveryRate:
		return recoveryRate
	case "model_upstream_transient", "model_not_found", "service_unavailable", "overloaded", "no_available_channel", recoveryUnavailable:
		return recoveryUnavailable
	case "model_truncated_arguments", "schema_error", "invalid_model_output", "invalid_request", recoveryArguments:
		return recoveryArguments
	case "not_found", "resource_not_found", recoveryMissing:
		return recoveryMissing
	case "stale_snapshot", "snapshot_conflict", "state_conflict", "conflict", recoveryConflict:
		return recoveryConflict
	case "approval_denied", recoveryRejected:
		return recoveryRejected
	case "task_cancelled", "cancelled", recoveryCancelled:
		return recoveryCancelled
	case "insufficient_credits", "insufficient_quota", "budget_exceeded", recoveryBalance:
		return recoveryBalance
	case "model_submission_uncertain", "external_result_uncertain", "result_unknown", recoveryUncertain:
		return recoveryUncertain
	default:
		return recoveryTool
	}
}

func cloudAgentRecoveryAction(reason string) string {
	switch reason {
	case recoveryUncertain:
		return "query_original"
	case recoveryBalance:
		return "request_approval"
	case recoveryConflict, recoveryMissing:
		return "recheck"
	case recoveryRejected, recoveryCancelled:
		return "stop"
	default:
		return "prepare_rework"
	}
}

func attachCloudAgentToolRecovery(payload map[string]any, result any, err error) {
	if err == nil || payload == nil {
		return
	}
	fields, _ := result.(map[string]any)
	class := stringField(payload, "errorClass")
	reason := agentRecoveryReason(class)
	var uncertain *mcpintegration.UncertainExecutionError
	var appErr *AppError
	var upstream providerHTTPError
	var admission *cloudAgentMediaAdmissionError
	switch {
	case errors.As(err, &uncertain), isRouteDispatchUncertain(err), reason == recoveryUncertain:
		reason = recoveryUncertain
	case errors.Is(err, repository.ErrInsufficientCredits):
		reason = recoveryBalance
	case errors.Is(err, gorm.ErrRecordNotFound):
		reason = recoveryMissing
	case errors.Is(err, repository.ErrCreationConflict):
		reason = recoveryConflict
	case errors.As(err, &admission) && agentRecoveryReason(admission.Reason) != recoveryTool:
		reason = agentRecoveryReason(admission.Reason)
	case errors.As(err, &upstream):
		reason = agentRecoveryHTTPReason(upstream.StatusCode, agentModelProviderCode(upstream.Body), reason)
	case errors.As(err, &appErr) && appErr != nil:
		if typed := agentRecoveryReason(string(appErr.Reason)); typed != recoveryTool {
			reason = typed
		} else if appErr.Status == 404 {
			reason = recoveryMissing
		} else if appErr.Status == 409 {
			reason = recoveryConflict
		} else if appErr.Status == 402 {
			reason = recoveryBalance
		}
	case errors.Is(err, context.Canceled):
		// A disconnected process has no authority to attribute a stop to
		// the user. Persisted cancellation intent is recorded separately.
		reason = recoveryNetwork
		if source := stringField(fields, "cancellationSource"); source == model.TaskCancellationUserRequest || source == model.TaskCancellationParentCancelled {
			reason = recoveryCancelled
		}
	default:
		if typed := agentRecoveryReason(string(agentModelErrorReason(err))); typed != recoveryTool {
			reason = typed
		}
	}
	policy := CloudAgentRecoveryPolicy{Reason: reason, Action: cloudAgentRecoveryAction(reason), TaskID: stringField(fields, "taskId")}
	if class == cloudAgentToolErrorPermission {
		policy.Action = "stop"
	}
	if reason == recoveryNetwork && errors.Is(err, context.Canceled) {
		policy.Action = "query_original"
	}
	if fields["phase"] == "completion" || fields["taskSubmitted"] == true || fields["submissionOutcome"] == "unknown" {
		policy.Action = "query_original"
		if fields["submissionOutcome"] == "unknown" {
			policy.Reason = recoveryUncertain
		}
		fields["retryable"] = false
	}
	view := map[string]any{"reason": policy.Reason, "action": policy.Action, "automatic": policy.Automatic}
	if policy.TaskID != "" {
		view["taskId"] = policy.TaskID
	}
	payload["recovery"] = view
	if fields != nil {
		fields["recovery"] = view
	}
}

func agentRecoveryHTTPReason(status int, code, fallback string) string {
	switch {
	case status == 429:
		return recoveryRate
	case status == 408 || status == 504:
		return recoveryTimeout
	case status == 402:
		return recoveryBalance
	case status >= 500:
		return recoveryUnavailable
	}
	if reason := agentRecoveryReason(code); reason != recoveryTool {
		return reason
	}
	return fallback
}

// This fast projection uses no external IO and grants no permission to retry.
// Only the decision path below may authorize a new billable model step.
func agentTaskRecoveryView(t *model.Task, diag *model.TaskExecutionDiagnostic) CloudAgentRecoveryPolicy {
	if t == nil {
		return CloudAgentRecoveryPolicy{Reason: recoveryMissing, Action: "query_original"}
	}
	p := CloudAgentRecoveryPolicy{TaskID: t.ID}
	switch t.Status {
	case model.TaskStatusCancelled:
		switch t.CancellationSource {
		case model.TaskCancellationUserRequest, model.TaskCancellationParentCancelled:
			p.Reason, p.Action = recoveryCancelled, "stop"
		case model.TaskCancellationWorkerContext:
			p.Reason, p.Action = recoveryNetwork, "query_original"
		default:
			p.Reason, p.Action = recoveryTool, "stop"
		}
	case model.TaskStatusRunning, model.TaskStatusQueued:
		p.Action, p.Automatic = "reattach", true
	case model.TaskStatusSucceeded:
		p.Action = "recheck"
		if diag != nil && (diag.WritebackOutcome == "failed" || diag.WritebackMessage != "") {
			p.Reason, p.Action = recoveryTool, "restore_result"
		}
	case model.TaskStatusFailed:
		if t.MediaRecoveryJSON != "" {
			p.Reason, p.Action = recoveryTool, "restore_result"
			break
		}
		if diag != nil {
			p.Reason = agentRecoveryReason(diag.Code)
		} else {
			p.Reason = recoveryTool
		}
		p.Action = cloudAgentRecoveryAction(p.Reason)
		if t.ProviderRequestID != "" || diag == nil || diag.TaskSubmitted || diag.SubmissionOutcome != "not_submitted" || diag.RetryClass == "reconcile_submission" {
			p.Action = "query_original"
			if p.Reason == recoveryTool {
				p.Reason = recoveryUncertain
			}
		}
	default:
		p.Reason, p.Action = recoveryUncertain, "query_original"
	}
	return p
}

// A transport symptom describes why the caller stopped waiting, not whether a
// provider accepted the request. A retry needs positive evidence of non-delivery
// and a closed ledger. Missing, incompatible or conflicting records fail closed.
func (s *Service) cloudAgentTaskRecovery(task *model.Task) (CloudAgentRecoveryPolicy, error) {
	return agentTaskRecoveryFrom(task, s.repo)
}

// Only the run detail projection may use a page of receipts. Real recovery
// actions and every retry still pass the live repository.
type agentRecoveryReader interface {
	BillingOrder(string) (*model.BillingOrder, error)
	BillingOrderHasSuccessfulBillableCall(string) (bool, error)
	RouteAttempts(string, int) ([]model.RouteAttempt, error)
	LatestAPICallForTask(string) (model.ApiCallLog, error)
}

func agentTaskRecoveryFrom(task *model.Task, reader agentRecoveryReader) (CloudAgentRecoveryPolicy, error) {
	d := taskExecutionDiagnostic(task)
	p := agentTaskRecoveryView(task, d)
	if task == nil || task.Status != model.TaskStatusFailed || p.Action == "restore_result" || p.Action == "stop" {
		return p, nil
	}
	origin := p.Reason
	p.Action = "query_original"
	p.Reason = recoveryUncertain
	if task.ID == "" || task.UserID == "" || task.ProviderRequestID != "" || task.TextDraft != "" || task.ResultJSON != "" || task.ProviderCancelStatus != "" ||
		(d != nil && (d.TaskSubmitted || d.SubmissionOutcome == "accepted" || d.SubmissionOutcome == "submitted" || d.RetryClass == "recover_result" || agentRecoveryReason(d.Code) == recoveryUncertain)) {
		return p, nil
	}
	if task.BillingOrderID != "" {
		order, err := reader.BillingOrder(task.BillingOrderID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return p, nil
		}
		if err != nil {
			return p, err
		}
		if order == nil || order.TaskID != task.ID || order.UserID != task.UserID || order.Status != model.BillingStatusRefunded || order.ProviderRequestID != "" {
			return p, nil
		}
		success, err := reader.BillingOrderHasSuccessfulBillableCall(order.ID)
		if err != nil || success {
			return p, err
		}
	} else if task.AuthorizedChargeMicrocredits > 0 || cloudAgentModelOperation(task) {
		return p, nil
	}
	attempts, err := reader.RouteAttempts(task.ID, task.RouteRun)
	if err != nil {
		return p, err
	}
	rejected := false
	for _, a := range attempts {
		if a.ProviderRequestID != "" || (a.DispatchState != "not_sent" && a.DispatchState != "rejected_no_job") {
			return p, nil
		}
		rejected = rejected || a.DispatchState == "rejected_no_job"
	}
	if !rejected && (d == nil || d.SubmissionOutcome != "not_submitted" || d.RetryClass == "reconcile_submission") {
		return p, nil
	}
	if d != nil && d.Phase == "preparation" && d.RetryClass == "reconcile_submission" {
		return p, nil
	}
	call, err := reader.LatestAPICallForTask(task.ID)
	if err != nil || call.Status == model.ApiCallStatusSucceeded {
		return p, err
	}
	p.Reason = agentRecoveryHTTPReason(call.StatusCode, call.ErrorCode, origin)
	p.Action = cloudAgentRecoveryAction(p.Reason)
	p.Automatic = cloudAgentModelOperation(task) && (p.Reason == recoveryRate || p.Reason == recoveryNetwork || p.Reason == recoveryTimeout || p.Reason == recoveryUnavailable)
	return p, nil
}

func (s *Service) cloudAgentModelResubmissionSafe(task *model.Task) bool {
	if task == nil || !cloudAgentModelOperation(task) {
		return false
	}
	if task.Status == model.TaskStatusSucceeded {
		if task.BillingOrderID == "" {
			return false
		}
		order, err := s.repo.BillingOrder(task.BillingOrderID)
		return err == nil && order != nil && order.UserID == task.UserID && order.TaskID == task.ID && order.Status == model.BillingStatusSettled
	}
	p, err := s.cloudAgentTaskRecovery(task)
	return err == nil && p.Action == "prepare_rework" && p.Reason != recoveryUncertain
}
