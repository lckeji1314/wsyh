package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

// Recovery is owned by the backend worker lifecycle. A closed browser or MCP
// connection cannot abandon a billed task's canvas writeback.
func (s *Service) StartMCPGenerationRecovery() {
	s.runWorkerLoop(func(ctx context.Context) {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			if err := s.recoverMCPGenerations(ctx); err != nil && ctx.Err() == nil {
				slog.Warn("MCP generation recovery deferred", "error_type", mcpRecoveryErrorType(err))
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	})
}

func mcpRecoveryErrorType(err error) string {
	var appErr *AppError
	if errors.As(err, &appErr) {
		return "application_error"
	}
	return "persistence_error"
}

func (s *Service) recoverMCPGenerations(ctx context.Context) error {
	var failures []error
	expired, err := s.repo.ListExpiredMCPOperations(time.Now().UTC(), 100)
	if err != nil {
		return err
	}
	for _, operation := range expired {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := s.expireMCPGeneration(operation.UserID, operation.ID); err != nil {
			failures = append(failures, err)
		}
	}
	operations, err := s.repo.ListSubmittedMCPOperations(100)
	if err != nil {
		return err
	}
	for _, operation := range operations {
		if err := ctx.Err(); err != nil {
			return err
		}
		if operation.ToolName != "generate_media" {
			continue
		}
		if err := s.settleMCPGeneration(operation.UserID, operation.ID); err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}

func (s *Service) expireMCPGeneration(userID, id string) error {
	return s.repo.Transaction(func(repo *repository.Repository) error {
		return invalidateMCPGeneration(repo, userID, id, "quote_expired", "报价已过期，请重新准备并审批")
	})
}

func invalidateMCPTokenApprovals(repo *repository.Repository, userID, tokenID string) error {
	if err := repo.RevokeMCPWork(userID, tokenID); err != nil {
		return err
	}
	ids, err := repo.MCPUnsubmittedGenerationIDs(userID, tokenID)
	if err != nil {
		return err
	}
	for _, id := range ids {
		if err := invalidateMCPGeneration(repo, userID, id, "authorization_changed", "授权已变更，请重新准备并审批"); err != nil {
			return err
		}
	}
	return nil
}

// Called in a transaction. Recheck after locking so a concurrent submission
// keeps both its receipt and the resource leases transferred to the task.
func invalidateMCPGeneration(repo *repository.Repository, userID, id, reason, message string) error {
	row, err := repo.LockMCPOperation(userID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if row.ToolName != "generate_media" || (row.Status != model.MCPOperationPendingApproval && row.Status != model.MCPOperationApproved) || row.TaskIDsJSON != "[]" {
		return nil
	}
	if reason == "quote_expired" && row.ExpiresAt.After(time.Now().UTC()) {
		return nil
	}
	previousStatus := row.Status
	result, err := json.Marshal(map[string]any{"taskSubmitted": false, "reason": reason, "message": message})
	if err != nil {
		return err
	}
	row.Status, row.ResultJSON = model.MCPOperationFailed, string(result)
	if err := repo.ReleaseCloudAgentResourceLeases(userID, "mcp:"+id); err != nil {
		return err
	}
	return repo.UpdateMCPOperation(row, previousStatus)
}

// Persist a definitive failure separately after rolling back admission. Transient
// errors leave the original approval intact and can be retried with the same ID.
func (s *Service) mcpAdmissionFailure(row *model.MCPOperation, err error) error {
	var stale *cloudAgentMediaAdmissionError
	if !errors.As(err, &stale) || stale.Reason != "approval_stale" {
		return err
	}
	if cleanupErr := s.repo.Transaction(func(repo *repository.Repository) error {
		return invalidateMCPGeneration(repo, row.UserID, row.ID, stale.Reason, stale.Error())
	}); cleanupErr != nil {
		return cleanupErr
	}
	return err
}

func (s *Service) settleMCPGeneration(userID, id string) error {
	policy, err := s.RuntimePolicy()
	if err != nil {
		return err
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	return s.repo.Transaction(func(repo *repository.Repository) error {
		row, err := repo.LockMCPOperation(userID, id)
		if err != nil {
			return err
		}
		if row.ToolName != "generate_media" || row.Status != model.MCPOperationSubmitted {
			return nil
		}
		data, err := decodeMCPPreparedGeneration(row)
		if err != nil {
			return err
		}
		var taskIDs []string
		if err := json.Unmarshal([]byte(row.TaskIDsJSON), &taskIDs); err != nil || len(taskIDs) != 1 || taskIDs[0] != data.TaskID {
			return BadAuthRequest("MCP 生成任务回执不一致")
		}
		task, err := repo.TaskForUser(userID, data.TaskID)
		if err != nil {
			return err
		}
		if task.GenerationID != row.ID || task.ProjectID != row.CanvasID || task.AgentRunID != "" {
			return BadAuthRequest("MCP 生成任务归属不一致")
		}
		if task.Status == model.TaskStatusQueued || task.Status == model.TaskStatusRunning {
			// Move live tasks behind other candidates so a long batch cannot
			// starve later completions in the bounded recovery inventory.
			return repo.UpdateMCPOperation(row, model.MCPOperationSubmitted)
		}
		if err := repo.LockCanvasMutation(userID, row.CanvasID); err != nil {
			return err
		}
		nodeID, writeErr := completeCloudAgentMediaNode(repo, userID, row.CanvasID, data.Args.NodeID, task, policy)
		if writeErr != nil {
			var appErr *AppError
			if !errors.Is(writeErr, gorm.ErrRecordNotFound) && !(errors.As(writeErr, &appErr) && (appErr.Status == 400 || appErr.Status == 404 || appErr.Status == 409)) {
				return writeErr
			}
		}
		result := map[string]any{"taskSubmitted": true, "taskId": task.ID, "nodeId": nodeID, "targetNodeId": data.Args.NodeID, "status": task.Status, "writebackStatus": "succeeded"}
		row.Status = model.MCPOperationCompleted
		if task.Status != model.TaskStatusSucceeded {
			row.Status = model.MCPOperationFailed
			result["generationError"] = cloudAgentSafeMediaTaskError(task)
		}
		if writeErr != nil {
			row.Status = model.MCPOperationFailed
			reason := "canvas_writeback_failed"
			var failure *cloudAgentMediaWritebackError
			if errors.As(writeErr, &failure) {
				reason = failure.reason
			}
			result["writebackStatus"], result["writebackReason"], result["writebackError"] = "failed", reason, cloudAgentSafeToolError(writeErr)
			recordTaskWritebackDiagnostic(task, data.Args.NodeID, "failed", reason, writeErr)
		} else {
			recordTaskWritebackDiagnostic(task, data.Args.NodeID, "succeeded", "", nil)
		}
		encoded, err := json.Marshal(result)
		if err != nil {
			return err
		}
		row.ResultJSON = string(encoded)
		if err := repo.UpdateTaskExecutionDiagnostic(userID, task.ID, task.ExecutionDiagnosticJSON); err != nil {
			return err
		}
		if err := repo.ReleaseCloudAgentResourceLeases(userID, "task:"+task.ID); err != nil {
			return err
		}
		return repo.UpdateMCPOperation(row, model.MCPOperationSubmitted)
	})
}
