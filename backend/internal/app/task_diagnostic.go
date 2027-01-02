package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
)

// 只消费已写入的成功或失败终态。取消、租约冲突和等待上游回查均不产生问题。
func (s *Service) observeTaskQuality(task *model.Task, submittedInput string) {
	if s == nil || s.repo == nil || task == nil || task.UserID == "" || task.ID == "" || task.CompletedAt == nil ||
		(task.Status != model.TaskStatusFailed && task.Status != model.TaskStatusSucceeded) {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if isEcommerceQualityTask(task) {
		s.observeEcommerceInspection(ctx, task, submittedInput)
		return
	}
	// 常规生成任务只有重试或恢复交付才能再次完成同一任务 ID。
	clean := task.Status == model.TaskStatusSucceeded
	if clean && task.MediaStage != "completed" && (task.RouteRun == 0 || task.RouteRun == 1 && task.LogicalModelID != "") {
		return
	}
	signal := qualitySignal{
		Source: "task", UserID: task.UserID, RefID: task.ID, EvidenceRefID: task.ID,
		EventID:    fmt.Sprintf("%s:%d:%d", task.ID, task.RouteRun, task.CompletedAt.UnixNano()),
		ObservedAt: *task.CompletedAt, Clean: clean,
	}
	switch {
	case task.DramaBillingProjectID != nil && *task.DramaBillingProjectID != "":
		signal.RefType, signal.ProjectID = "drama_task", *task.DramaBillingProjectID
	case task.Type == model.TaskTypeTimelineRender && (task.Operation == dramaRenderOperation || task.Operation == dramaRetakeRenderOperation):
		signal.RefType, signal.ProjectID = "drama_task", task.ProjectID
	default:
		var input struct {
			Metadata struct{ Source, Stage, NodeID, ClientOperationID, EcommerceProjectID string }
		}
		if json.Unmarshal([]byte(submittedInput), &input) != nil {
			return
		}
		meta := input.Metadata
		switch {
		case meta.Source == "remake" && (meta.Stage == "analysis" || meta.ClientOperationID != "" && meta.NodeID == "remake-"+meta.ClientOperationID):
			signal.RefType = "remake_task"
		case task.ProjectID != "" && (meta.Source == "ecommerce-agent" || meta.EcommerceProjectID == task.ProjectID):
			if _, err := s.repo.WithContext(ctx).EcommerceProject(task.UserID, task.ProjectID); err != nil {
				return
			}
			signal.RefType, signal.ProjectID = "ecommerce_task", task.ProjectID
		default:
			return
		}
	}
	if !clean {
		signal.Severity = "error"
		signal.Code, signal.Summary = "execution_failed", "创作任务执行失败，请核对任务诊断与费用。"
		if d := taskExecutionDiagnostic(task); d != nil {
			switch d.Phase {
			case "preparation":
				signal.Code, signal.Summary = "preparation_failed", "创作任务准备失败，请核对任务配置与授权。"
			case "result_persistence":
				signal.Code, signal.Summary = "result_persistence_failed", "创作结果保存失败，请先核对原任务能否恢复。"
			}
		}
	}
	s.observeQuality(ctx, signal)
}

func taskHasAgentOrigin(raw string) bool {
	var input struct {
		Metadata struct {
			Source string `json:"source"`
		} `json:"metadata"`
	}
	return json.Unmarshal([]byte(raw), &input) == nil && input.Metadata.Source == "cloud_agent"
}

func safeTaskDiagnosticMessage(message string) string {
	message = strings.TrimSpace(message)
	if message == "" || !utf8.ValidString(message) || strings.ContainsAny(message, "\r\n\x00") {
		return "任务未完成，请在任务中心查看诊断"
	}
	lower := strings.ToLower(message)
	for _, marker := range []string{"http://", "https://", "file://", "ftp://", "authorization", "cookie", "secret", "token", "api_key", "apikey", "x-api-key", "/var/", "/tmp/", "\\", "stack trace", "traceback", "sql:", "sqlite", "postgres"} {
		if strings.Contains(lower, marker) {
			return "任务未完成，请在任务中心查看诊断"
		}
	}
	return truncateRunes(message, 240)
}

func recordTaskDiagnostic(task *model.Task, phase, code, outcome, retryClass string, cause error) {
	var appErr *AppError
	if errors.As(cause, &appErr) && appErr.Reason != "" {
		code = string(appErr.Reason)
	}
	if cause != nil && cloudAgentModelOperation(task) && (phase == "execution" || phase == "cancellation") {
		code = string(agentModelErrorReason(cause))
	}
	diagnostic := &model.TaskExecutionDiagnostic{
		Code: code, Phase: phase, TaskSubmitted: outcome == "accepted" || outcome == "submitted", SubmissionOutcome: outcome,
		RetryClass: retryClass, SafeMessage: safeTaskDiagnosticMessage(task.Error), DiagnosticID: task.ID,
	}
	var streamErr *agentToolStreamError
	if errors.As(cause, &streamErr) {
		diagnostic.AgentToolStream = &streamErr.diagnostic
	}
	raw, _ := json.Marshal(diagnostic)
	task.ExecutionDiagnosticJSON, task.Diagnostic = string(raw), diagnostic
}

func recordTaskWritebackDiagnostic(task *model.Task, nodeID, outcome, reason string, cause error) {
	if task == nil {
		return
	}
	diagnostic := taskExecutionDiagnostic(task)
	if diagnostic == nil {
		diagnostic = &model.TaskExecutionDiagnostic{
			Code:              "task_terminal",
			Phase:             "completion",
			TaskSubmitted:     true,
			SubmissionOutcome: cloudAgentTaskSubmissionOutcome(task),
			RetryClass:        "none",
			DiagnosticID:      task.ID,
		}
		if task.Status == model.TaskStatusFailed || task.Status == model.TaskStatusCancelled {
			diagnostic.SafeMessage = cloudAgentSafeMediaTaskError(task)
		}
	}
	diagnostic.WritebackOutcome = outcome
	diagnostic.WritebackReason = strings.TrimSpace(reason)
	diagnostic.WritebackNodeID = strings.TrimSpace(nodeID)
	diagnostic.WritebackMessage = ""
	if cause != nil {
		diagnostic.WritebackMessage = safeTaskDiagnosticMessage(cloudAgentSafeToolError(cause))
	}
	raw, _ := json.Marshal(diagnostic)
	task.ExecutionDiagnosticJSON, task.Diagnostic = string(raw), diagnostic
}

// taskExecutionDiagnostic exposes stored execution facts; it never derives a
// failure category from a node's presentation state or the model's explanation.
func taskExecutionDiagnostic(task *model.Task) *model.TaskExecutionDiagnostic {
	if task == nil || task.ExecutionDiagnosticJSON == "" {
		return nil
	}
	var diagnostic model.TaskExecutionDiagnostic
	if json.Unmarshal([]byte(task.ExecutionDiagnosticJSON), &diagnostic) != nil {
		return nil
	}
	// Execution success and writeback failure are separate facts. A successful
	// task has no execution error; writeback errors remain in WritebackMessage.
	if task.Status == model.TaskStatusSucceeded {
		diagnostic.SafeMessage = ""
	} else if diagnostic.SafeMessage != "" || task.Status == model.TaskStatusFailed || task.Status == model.TaskStatusCancelled {
		diagnostic.SafeMessage = safeTaskDiagnosticMessage(diagnostic.SafeMessage)
	}
	return &diagnostic
}

func taskSubmissionOutcome(task *model.Task, notSent bool) string {
	if notSent {
		return "not_submitted"
	}
	if task.ProviderRequestID != "" {
		return "accepted"
	}
	return "unknown"
}
