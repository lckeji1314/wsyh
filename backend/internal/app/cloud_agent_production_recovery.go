package app

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"gorm.io/gorm"
	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Production control stops new work at the next safe boundary. No new SDK
// reason is needed: a stopped or paused production yields like user input.
const cloudAgentPiProductionPauseText = "作品制作已暂停。本次工具尚未执行，恢复后需重新核对计划和授权。"

func validProductionOwner(head *model.AgentProduction, run *model.CloudAgentExecution, state *cloudAgentRuntime) bool {
	if state == nil || run == nil || run.UserID == "" || run.ID == "" {
		return false
	}
	p := state.Request.Production
	return head != nil && p != nil && head.UserID == run.UserID && head.ID == p.ID &&
		head.ConversationID == firstNonEmpty(run.ConversationID, run.ID) &&
		head.BranchID == state.Request.BranchID && head.ScopeDigest == productionScope(state.Request) &&
		head.Kind == p.Kind
}

// User cancellation and the production dispatch fence share the existing
// execution CAS. A stop already committed by the control API is stronger
// than a pause and must not be downgraded or call back into cancellation.
func pauseCancelledProduction(tx *repository.Repository, run *model.CloudAgentExecution, state *cloudAgentRuntime) error {
	if state.Request.Production == nil || state.Request.Production.ID == "" {
		return nil
	}
	head, err := tx.AgentProduction(run.UserID, state.Request.Production.ID, true)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if !validProductionOwner(head, run, state) {
		return nil
	}
	if err := attachCancelledProductionJob(tx, run, state); err != nil {
		return err
	}
	if head.PauseRequested || head.StopRequested {
		return nil
	}
	head.PauseRequested = true
	return tx.SaveAgentProduction(head, head.ControlRevision)
}

// Cancellation can win the race after a native admission committed its job
// link but before the approval handler advanced the checkpoint. Only attach
// the exact approved operation. A quote or an unconfirmed grant cannot be run.
func attachCancelledProductionJob(tx *repository.Repository, run *model.CloudAgentExecution, state *cloudAgentRuntime) error {
	approval := state.Approval
	if state.ProductionPending != "" || approval == nil || approval.Decision != "approve" ||
		approval.Call.Function.Name != agenttool.ProductionControl || approval.ID == "" ||
		state.Decisions[approval.ID] != "approve" || approval.CallHash != cloudAgentApprovalCallHash(approval.Call) {
		return nil
	}
	var ref struct {
		OperationKey string `json:"operationKey"`
	}
	if decodeCloudAgentJSONObject(approval.Call.Function.Arguments, &ref) != nil || ref.OperationKey == "" {
		return nil
	}
	b, err := tx.AgentProductionBinding(run.UserID, ref.OperationKey)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if b.RunID != run.ID || b.ProductionID != state.Request.Production.ID || b.ApprovalID != approval.ID || b.ReceiptRef != "" {
		return nil
	}
	payload, err := decodeProductionPayload(b)
	if err != nil || payload.Failure != "" || payload.Result.Waiting {
		return nil
	}
	if b.NativeJobID == "" && b.TaskID == "" {
		if err := restoreProductionJob(tx, b); err != nil {
			var invalid *AppError
			if errors.Is(err, gorm.ErrRecordNotFound) || errors.As(err, &invalid) {
				// Unknown acceptance remains subject to manual reconciliation.
				// It must not prevent stopping new dispatches.
				return nil
			}
			return err
		}
	}
	if b.NativeJobID != "" || b.TaskID != "" {
		state.ProductionPending = b.OperationKey
	}
	return nil
}

// Recheck at /model and /tool too. A browser can pause after the runner
// joined the admission queue, or while a previous model step was in flight.
func (s *Service) blockProductionDispatch(ctx context.Context, userID, runID string, state *cloudAgentRuntime) error {
	if state.ProductionPending != "" {
		return cloudAgentPiPause("awaiting_media")
	}
	p := state.Request.Production
	if p == nil {
		return nil
	}
	repo := s.repo.WithContext(ctx)
	head, err := repo.AgentProduction(userID, p.ID, false)
	if err != nil {
		return err
	}
	run, err := repo.CloudAgentControl(userID, runID)
	if err != nil {
		return err
	}
	if !validProductionOwner(head, run, state) {
		return creationConflict("制作范围已变化，请重新核对原作品")
	}
	if head.StopRequested || head.PauseRequested {
		return cloudAgentPiPause("awaiting_user")
	}
	return nil
}

// The existing recovery scanner supplies the polling interval. Do not hold
// a Node slot or sleep with an owned run while waiting on a native job.
func (s *Service) routeProductionBeforeNode(ctx context.Context, run *model.CloudAgentExecution, state *cloudAgentRuntime) (bool, error) {
	p := state.Request.Production
	if p == nil && state.ProductionPending == "" {
		return false, nil
	}
	if p == nil {
		return true, creationConflict("等待中的专业任务缺少原作品")
	}
	repo := s.repo.WithContext(ctx)
	head, err := repo.AgentProduction(run.UserID, p.ID, false)
	if err != nil {
		return true, productionRecoveryError(err)
	}
	if !validProductionOwner(head, run, state) {
		return true, creationConflict("原作品归属或制作范围已变化")
	}
	if state.ProductionPending != "" {
		return true, s.recoverProductionReceipt(ctx, run, state)
	}
	if head.StopRequested {
		return true, productionRecoveryError(s.stopProductionRun(ctx, run, state))
	}
	return head.PauseRequested, nil
}

// A rolled-back checkpoint or unavailable store must leave the original
// attempt intact. The next scan will reread both rows under a new lease.
func productionRecoveryError(err error) error {
	switch {
	case err == nil, errors.Is(err, context.Canceled), errors.Is(err, repository.ErrCloudAgentRunnerLost), errors.Is(err, errCloudAgentCheckpoint):
		return err
	case errors.Is(err, gorm.ErrRecordNotFound):
		return creationConflict("未找到原制作或任务记录，请核对原订单")
	default:
		return errAgentRunnerBusy
	}
}

func (s *Service) stopProductionRun(ctx context.Context, run *model.CloudAgentExecution, state *cloudAgentRuntime) error {
	repo := s.repo.WithContext(ctx)
	if err := repo.ValidateCloudAgentRunner(ctx, run.UserID, run.ID); err != nil {
		return err
	}
	return repo.MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, tx *repository.Repository) error {
		head, err := tx.AgentProduction(run.UserID, state.Request.Production.ID, true)
		if err != nil {
			return err
		}
		if !validProductionOwner(head, current, state) || !head.StopRequested ||
			(current.Status != "running" && current.Status != "queued") {
			return repository.ErrCreationConflict
		}
		current.Status, current.CleanupPending = "cancelled", true
		state.cancelSubagents(current.ID)
		state.event(current.ID, "run_cancelled", map[string]any{
			"source": "production", "text": "已停止后续制作。已提交任务按原记录核对。",
			"recovery": cloudAgentStopRecovery("user_cancelled"),
		})
		cloudAgentDropInterjections(current.ID, "本轮已结束：作品已停止", state)
		return cloudAgentSave(current, state)
	})
}

func restoreProductionAction(run *model.CloudAgentExecution, st *cloudAgentRuntime, b *model.AgentProductionBinding) (productionPayload, error) {
	var p productionPayload
	if st.Request.Production == nil || b == nil || b.UserID != run.UserID || b.RunID != run.ID ||
		b.ProductionID != st.Request.Production.ID || b.OperationKey == "" || b.OperationKey != st.ProductionPending ||
		b.ApprovalID == "" || st.Decisions[b.ApprovalID] != "approve" {
		return productionPayload{}, creationConflict("原专业任务、审批或输入版本不匹配，已阻止重新派发")
	}
	p, err := decodeProductionPayload(b)
	if err != nil || p.Failure != "" {
		return productionPayload{}, creationConflict("该作业缺少完整的制作依据，请核对原作业")
	}
	p.Action.Mode = "read"
	p.Action.State, p.Action.Binding = st, b
	p.Action.UserID, p.Action.RunID, p.Action.ProductionID = b.UserID, b.RunID, b.ProductionID
	p.Action.OperationKey, p.Action.ApprovalID = b.OperationKey, b.ApprovalID
	return p, nil
}

// Never call execute or prepare here, including missing, uncertain or
// expired submissions. Adapters must query the original domain record.
func (s *Service) pollProduction(ctx context.Context, a productionAction) (productionResult, error) {
	switch a.Domain {
	case "ecommerce":
		return s.pollProductionEcommerce(ctx, a)
	case "persona":
		return s.pollProductionPersona(ctx, a)
	case "drama":
		return s.pollProductionDrama(ctx, a)
	case "remake":
		return s.pollProductionRemake(ctx, a)
	case "assets", "quality", "rework":
		return s.pollProductionQuality(ctx, a)
	case "render":
		return s.pollProductionRender(ctx, a)
	default:
		return productionResult{}, creationConflict("此专业任务没有可接管的后台作业")
	}
}

func (s *Service) recoverProductionReceipt(ctx context.Context, run *model.CloudAgentExecution, state *cloudAgentRuntime) error {
	repo := s.repo.WithContext(ctx)
	if err := repo.ValidateCloudAgentRunner(ctx, run.UserID, run.ID); err != nil {
		return productionRecoveryError(err)
	}
	b, err := repo.AgentProductionBinding(run.UserID, state.ProductionPending)
	if err != nil {
		return productionRecoveryError(err)
	}
	state.runnerCtx, state.RuntimeRunID = ctx, run.ID
	payload, err := restoreProductionAction(run, state, b)
	if err != nil {
		return err
	}
	read, end := context.WithTimeout(ctx, 10*time.Second)
	result, pollErr := s.pollProduction(read, payload.Action)
	end()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if pollErr != nil {
		var appErr *AppError
		if !errors.Is(pollErr, gorm.ErrRecordNotFound) &&
			(!errors.As(pollErr, &appErr) || appErr.Status >= 500 || appErr.Status == 429 || appErr.Status == 408) {
			return productionRecoveryError(pollErr)
		}
	} else if result.Pending {
		return nil
	}
	return s.commitProductionReceipt(ctx, run, state, payload, result, pollErr)
}

func checkProductionReceipt(b *model.AgentProductionBinding, result productionResult) error {
	mismatched := func(old, next string) bool { return old != "" && next != "" && old != next }
	if mismatched(b.NativeJobID, result.NativeJobID) || mismatched(b.TaskID, result.TaskID) ||
		mismatched(b.OrderID, result.OrderID) || mismatched(b.ReceiptRef, result.ReceiptRef) {
		return creationConflict("原生作业、任务、订单或成果已变化，请核对原记录")
	}
	if result.Pending || (!result.Waiting && result.ReceiptRef == "") {
		return creationConflict("尚未取得可核验的专业任务回执，请核对原记录")
	}
	return nil
}

func (s *Service) commitProductionReceipt(ctx context.Context, run *model.CloudAgentExecution, state *cloudAgentRuntime, p productionPayload, result productionResult, pollErr error) error {
	b := p.Action.Binding
	if pollErr == nil {
		pollErr = checkProductionReceipt(b, result)
	}
	if pollErr != nil {
		p.Failure = cloudAgentSafeToolError(pollErr)
		result = productionResult{}
	} else {
		b.NativeJobID = firstNonEmpty(b.NativeJobID, result.NativeJobID)
		b.TaskID = firstNonEmpty(b.TaskID, result.TaskID)
		b.OrderID = firstNonEmpty(b.OrderID, result.OrderID)
		b.ReceiptRef = firstNonEmpty(b.ReceiptRef, result.ReceiptRef)
	}
	p.Result = result
	encoded, err := json.Marshal(p)
	if err == nil && len(encoded) > 256<<10 {
		// Preserve the immutable input and exact receipt. Large reports stay
		// in the native domain and are queried there with fresh permissions.
		p.Result.Data = nil
		encoded, err = json.Marshal(p)
	}
	if err != nil {
		return err
	}
	if len(encoded) > 256<<10 {
		return creationConflict("原制作记录超过可恢复的范围，请核对原任务")
	}
	b.PayloadJSON = string(encoded)
	stopped, paused, cancelled := false, false, false
	repo := s.repo.WithContext(ctx)
	if err := repo.ValidateCloudAgentRunner(ctx, run.UserID, run.ID); err != nil {
		return productionRecoveryError(err)
	}
	err = repo.MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, tx *repository.Repository) error {
		cancelled = current.Status == "cancelled" && current.CleanupPending
		if !cancelled && current.Status != "running" && current.Status != "queued" {
			return repository.ErrCreationConflict
		}
		head, err := tx.AgentProduction(run.UserID, b.ProductionID, true)
		if err != nil {
			return err
		}
		if !validProductionOwner(head, current, state) || state.ProductionPending != b.OperationKey {
			return repository.ErrCreationConflict
		}
		stopped, paused = head.StopRequested, head.PauseRequested
		if cancelled {
			if err := tx.SaveCancelledAgentProductionReceipt(b, b.Revision); err != nil {
				return err
			}
			// A late result remains available in the original work. It does
			// not advance a plan or start the next generation after a cancel.
			state.ProductionPending = ""
			state.PiResumePrompt = ""
			state.event(run.ID, "production_receipt", map[string]any{
				"bindingId": b.ID, "receiptRef": b.ReceiptRef, "cancelled": true,
				"failure": p.Failure, "waiting": result.Waiting, "text": "已核对取消前提交的原作业，未继续制作。",
			})
			return cloudAgentSave(current, state)
		}
		if err := tx.SaveAgentProductionBinding(b, b.Revision); err != nil {
			return err
		}
		state.ProductionPending = ""
		state.observeProductionStep(run.ID, p.Action, result, pollErr)
		if !stopped {
			if pollErr == nil {
				if err := reconcileProductionHandoff(tx, current, state, p.Action, result); err != nil {
					return err
				}
			}
			if err := saveProductionWindow(tx, current, state); err != nil {
				return err
			}
		}
		state.recordProductionReceipt(current, b, result, p.Failure)
		return cloudAgentSave(current, state)
	})
	if err != nil {
		return productionRecoveryError(err)
	}
	if !cancelled && (stopped || !paused) && pollErr == nil {
		s.resumeCloudAgentPi(run.UserID, run.ID)
	}
	return nil
}

// Keep large or sensitive native reports out of Pi conversation history.
// A reference here is evidence of an action, never an implicit adoption.
func (state *cloudAgentRuntime) recordProductionReceipt(run *model.CloudAgentExecution, b *model.AgentProductionBinding, result productionResult, failure string) {
	summary := map[string]any{
		"domain": b.Domain, "action": b.Action, "stepId": b.StepID,
		"bindingId": b.ID, "receiptRef": b.ReceiptRef, "waiting": result.Waiting,
		"nativeJobId": b.NativeJobID, "taskId": b.TaskID,
	}
	switch {
	case failure != "":
		summary["text"] = failure
		run.Status, run.FailureMessage, run.CleanupPending = "failed", failure, true
		state.event(run.ID, "run_failed", summary)
		cloudAgentDropInterjections(run.ID, "本轮已结束：原专业任务需要核对", state)
		state.PiResumePrompt = ""
	default:
		raw, _ := json.Marshal(summary)
		text := "原专业任务已有回读记录"
		if result.Waiting {
			text = "原专业任务正在等待用户确认"
		}
		summary["text"] = text
		state.event(run.ID, "production_receipt", summary)
		state.PiResumePrompt = text + "。回执数据：" + string(raw)
	}
}
