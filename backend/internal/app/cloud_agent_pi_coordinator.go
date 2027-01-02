// Agent 协调器：负责启动/恢复 Agent 运行时进程，并通过 /model、/tool、/event
// 三个本地桥接把模型调用、工具执行和事件持久化交回 Go 业务层治理。
//
// 同一协调器的其余部分：
//   - cloud_agent_pi_request.go 组装运行时请求
//   - cloud_agent_pi_model.go   /model 桥：模型调用走平台文本任务
//   - cloud_agent_pi_bridge.go  /tool、/event 桥与消息转换

package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strings"
	"sync/atomic"
	"time"

	"gorm.io/gorm"
	agentruntime "yingce/backend/internal/agent/runtime"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// startCloudAgentPi 是唯一的生产入口
func (s *Service) startCloudAgentPi(userID, runID string) {
	s.startAgentRunner(userID, runID, false)
}

func (s *Service) startAgentRunner(userID, runID string, recovery bool) {
	if s == nil || s.disablePiRuntime || runID == "" || userID == "" {
		return
	}

	s.piRunnerMu.Lock()
	if s.piRunners == nil {
		s.piRunners = make(map[string]context.CancelFunc)
	}
	if s.piRunnersClosed {
		s.piRunnerMu.Unlock()
		return
	}

	// Recovery scans run periodically, and create/idempotency paths may also
	// request a start. A duplicate request must not cancel and restart the live
	// Pi session: both processes would then write the same run checkpoint and
	// session file concurrently.
	if _, exists := s.piRunners[runID]; exists {
		s.piRunnerMu.Unlock()
		return
	}

	base := context.Background()
	ctx, cancel := context.WithCancel(agentruntime.WithAdmission(base, agentruntime.QueueDeadline(base), recovery))
	s.piRunners[runID] = cancel
	s.piRunnerWg.Add(1)
	s.piRunnerMu.Unlock()

	go func() {
		defer func() {
			cancel()
			s.piRunnerMu.Lock()
			delete(s.piRunners, runID)
			_, restart := s.piRunnerRestarts[runID]
			delete(s.piRunnerRestarts, runID)
			s.piRunnerMu.Unlock()
			// 先登记新会话再 Done，关闭流程等待时不会漏掉刚恢复的会话。
			if restart {
				s.startAgentRunner(userID, runID, true)
			}
			s.piRunnerWg.Done()
		}()

		s.runOwnedCloudAgent(ctx, userID, runID)
	}()
}

// resumeCloudAgentPi 用于审批后恢复运行。审批暂停的会话在中止后仍要刷新事件和
// 会话快照，用户很快批准时它可能还没退出；这时不能像普通重复启动那样丢弃，
// 而是登记一次重启，等旧会话退出后用已保存的恢复提示词继续。
func (s *Service) resumeCloudAgentPi(userID, runID string) {
	if s == nil || s.disablePiRuntime || runID == "" {
		return
	}
	s.piRunnerMu.Lock()
	if _, exists := s.piRunners[runID]; exists && !s.piRunnersClosed {
		if s.piRunnerRestarts == nil {
			s.piRunnerRestarts = make(map[string]struct{})
		}
		s.piRunnerRestarts[runID] = struct{}{}
		s.piRunnerMu.Unlock()
		return
	}
	s.piRunnerMu.Unlock()
	s.startAgentRunner(userID, runID, true)
}

// closeCloudAgentPiRunners cancels and joins every Pi session before the
// service's database and other dependencies are closed. Without the join, a
// test or graceful shutdown can close the repository while a child runtime is
// still persisting its final checkpoint.
func (s *Service) closeCloudAgentPiRunners() {
	if s == nil {
		return
	}

	s.piRunnerMu.Lock()
	if !s.piRunnersClosed {
		s.piRunnersClosed = true
	}
	cancels := make([]context.CancelFunc, 0, len(s.piRunners))
	for _, cancel := range s.piRunners {
		cancels = append(cancels, cancel)
	}
	s.piRunnerMu.Unlock()

	for _, cancel := range cancels {
		cancel()
	}
	s.piRunnerWg.Wait()
}

func (s *Service) startApprovedCloudAgentMediaWaiter(userID, runID, mediaTaskID string) {
	if s == nil || runID == "" || mediaTaskID == "" {
		return
	}
	key := runID + ":" + mediaTaskID
	ctx, cancel := context.WithCancel(context.Background())

	s.approvedMediaMu.Lock()
	if s.approvedMediaClosed {
		s.approvedMediaMu.Unlock()
		cancel()
		return
	}
	if s.approvedMediaWaiters == nil {
		s.approvedMediaWaiters = make(map[string]context.CancelFunc)
	}
	if _, exists := s.approvedMediaWaiters[key]; exists {
		s.approvedMediaMu.Unlock()
		cancel()
		return
	}
	s.approvedMediaWaiters[key] = cancel
	s.approvedMediaWg.Add(1)
	s.approvedMediaMu.Unlock()

	go func() {
		defer func() {
			cancel()
			s.approvedMediaMu.Lock()
			delete(s.approvedMediaWaiters, key)
			s.approvedMediaMu.Unlock()
			s.approvedMediaWg.Done()
		}()

		_ = s.runCloudAgentHandoff(ctx, userID, runID, true, func(owner context.Context) error {
			return s.finishApprovedCloudAgentMedia(owner, userID, runID, mediaTaskID)
		})
	}()
}

func (s *Service) closeApprovedCloudAgentMediaWaiters() {
	if s == nil {
		return
	}
	s.approvedMediaMu.Lock()
	s.approvedMediaClosed = true
	cancels := make([]context.CancelFunc, 0, len(s.approvedMediaWaiters))
	for _, cancel := range s.approvedMediaWaiters {
		cancels = append(cancels, cancel)
	}
	s.approvedMediaMu.Unlock()

	for _, cancel := range cancels {
		cancel()
	}
	s.approvedMediaWg.Wait()
}

func (s *Service) failPiRunner(runID, userID string, cause error) {
	s.failPiRunnerContext(context.Background(), runID, userID, cause)
}

func (s *Service) failPiRunnerContext(ctx context.Context, runID, userID string, cause error) {
	if s == nil || s.repo == nil {
		return
	}
	repo := s.repo.WithContext(ctx)
	for attempt := 0; attempt < 4; attempt++ {
		run, err := repo.CloudAgent(userID, runID)
		if err != nil {
			return
		}
		err = repo.MutateCloudAgent(userID, runID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
			if cloudAgentRunTerminal(current.Status) {
				return nil
			}
			state, decodeErr := cloudAgentDecode(current)
			if errors.Is(cause, errAgentQueueExpired) && (decodeErr != nil ||
				(current.Status != "running" && current.Status != "queued") || !agentUnsubmittedRoot(runID, &state)) {
				return nil
			}
			current.Status = "failed"
			current.CleanupPending = true
			current.FailureMessage = cause.Error()
			if decodeErr == nil {
				state.LastError = cause.Error()
				state.cancelSubagents(runID)
				cloudAgentDropInterjections(runID, "本轮已结束："+truncateRunes(cause.Error(), 120), &state)
				payload := map[string]any{"text": cause.Error()}
				if errors.Is(cause, errAgentQueueExpired) {
					payload["reason"] = "queue_timeout"
				}
				if agentModelErrorReason(cause) == agentModelFailureSubmission {
					payload["reason"], payload["taskId"] = string(agentModelFailureSubmission), state.ActiveTaskID
				}
				state.event(runID, "run_failed", payload)
				return cloudAgentSave(current, &state)
			}
			return nil
		})
		if agentStorageCapacityError(err) {
			err = repo.MarkCloudAgentFailed(userID, runID, run.Revision, cause.Error())
		}
		if !errors.Is(err, repository.ErrCreationConflict) {
			if err != nil {
				log.Printf("[Agent] failure checkpoint unavailable run=%s: %v", runID, err)
			}
			return
		}
	}
}

func (s *Service) stopCloudAgentPi(runID string) {
	if s.agentStream != nil && s.coordinator != nil && s.coordinator.HasRedis() {
		s.agentStream.changed(agentCancellationRoom, runID, 1)
	}
	s.piRunnerMu.Lock()
	cancel := s.piRunners[runID]
	s.piRunnerMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (s *Service) recoverCloudAgentPiRunners() {
	if s == nil || s.repo == nil || s.disablePiRuntime || s.IsDraining() {
		return
	}
	s.recoverPendingAgentRoots()
	cursor := ""
	for {
		runs, err := s.repo.ActiveCloudAgentControlsAfter(cursor, 50)
		if err != nil {
			log.Printf("[Agent] recovery scan failed: %v", err)
			return
		}
		for _, run := range runs {
			cursor = run.ID
			s.recoverAgentControl(&run)
		}
		if len(runs) < 50 {
			return
		}
	}
}

// runCloudAgentPiSession 核心会话管理
func (s *Service) runCloudAgentPiSession(ctx context.Context, userID, runID string) error {
	s.RecordAgentStage(runID, "pi_enter")
	defer s.watchAgentCancellation(ctx, userID, runID)()
	deadline := agentruntime.QueueDeadline(ctx)
	if routed, err := s.routeAgentBeforeAdmission(ctx, userID, runID, &deadline); routed || err != nil {
		return err
	}
	ctx = agentruntime.WithAdmission(ctx, deadline, agentruntime.RecoveryAdmission(ctx))
	// The waiter must not retain a transcript, canvas, tool definitions or
	// the native session snapshot. Re-read all mutable state after admission.
	return s.withGlobalAgentSlot(ctx, userID, runID, func(slotCtx context.Context) error {
		return s.runAdmittedCloudAgentPiSession(slotCtx, userID, runID)
	})
}

func (s *Service) routeAgentBeforeAdmission(ctx context.Context, userID, runID string, deadline *time.Time) (bool, error) {
	repo := s.repo.WithContext(ctx)
	control, err := repo.CloudAgentControl(userID, runID)
	if err != nil {
		return false, err
	}
	if control.Status == "waiting_user" || control.Status == "waiting_approval" {
		return true, nil
	}
	if control.Revision == 1 && !agentruntime.RecoveryAdmission(ctx) && control.Status == "running" && control.MediaTaskID == "" && !control.CleanupPending {
		return false, nil
	}
	// Approved calls and batches are recorded inside the checkpoint. Only
	// restored or changed runs need this check before joining the Node queue.
	run, err := repo.CloudAgent(userID, runID)
	if err != nil {
		return false, err
	}
	if cloudAgentRunTerminal(run.Status) {
		return true, s.finishCloudAgentCleanup(ctx, run)
	}
	if run.Status == "waiting_user" || run.Status == "waiting_approval" {
		return true, nil
	}
	st, err := cloudAgentDecode(run)
	if err != nil {
		return false, fmt.Errorf("decode state: %w", err)
	}
	if err = s.RequireSkillAccess(userID); err != nil {
		return false, err
	}
	if st.AutoScriptClaim != nil {
		// 仅接管者会看到未完成的自动领取；不得重放脚本或为此重新提交模型请求。
		const message = "上次技能检查已开始，但结果未确认，本轮已停止，不会重复运行。"
		st.runnerCtx = ctx
		if err := s.failCloudAgent(run, &st, message); err != nil {
			return true, err
		}
		s.recordSkillScriptFinished(run, st.AutoScriptClaim, nil, creationConflict(message))
		return true, nil
	}
	if routed, err := s.routeProductionBeforeNode(ctx, run, &st); routed || err != nil {
		return routed, err
	}
	if agentUnsubmittedRoot(runID, &st) {
		if _, until := lastAgentQueueEvent(&st); !until.IsZero() && until.Before(*deadline) {
			*deadline = until
		}
	}
	return s.routeAgentHandoff(run, &st), nil
}

func (s *Service) routeAgentHandoff(run *model.CloudAgentExecution, st *cloudAgentRuntime) bool {
	switch {
	case cloudAgentApprovedCallPending(run, st, ""):
		s.startCloudAgentApprovalFollowUp(run.UserID, run.ID, st.Approval.ID)
	case st.MediaTaskID != "":
		s.startApprovedCloudAgentMediaWaiter(run.UserID, run.ID, st.MediaTaskID)
	case cloudAgentMediaBatchActive(st):
		s.startCloudAgentMediaBatchRunner(run.UserID, run.ID)
	default:
		return false
	}
	return true
}

func (s *Service) runAdmittedCloudAgentPiSession(ctx context.Context, userID, runID string) error {
	// Terminal cleanup must also work when the runtime/input cannot be decoded.
	run, err := s.repo.WithContext(ctx).CloudAgent(userID, runID)
	if err != nil {
		return fmt.Errorf("load run: %w", err)
	}
	if cloudAgentRunTerminal(run.Status) {
		return s.finishCloudAgentCleanup(ctx, run)
	}
	if run.Status == "waiting_user" || run.Status == "waiting_approval" {
		return nil
	}
	if (run.Status != "running" && run.Status != "queued") || run.CleanupPending {
		return errAgentRunnerBusy
	}

	runtimeState, err := cloudAgentDecode(run)
	if err != nil {
		return fmt.Errorf("decode state: %w", err)
	}

	if err := s.RequireSkillAccess(userID); err != nil {
		return err
	}

	// 已批准的调用还没执行：只能由审批收尾执行一次，执行后它会带着结果恢复运行。
	// 这里开一轮模型会用原始提示词重跑用户请求，并和收尾争写检查点（见
	// cloud_agent_approval_followup.go）。决定请求还在处理时只退出，否则接手收尾。
	// The user may have paused or stopped while the request was queued.
	if routed, err := s.routeProductionBeforeNode(ctx, run, &runtimeState); routed || err != nil {
		return err
	}
	if s.routeAgentHandoff(run, &runtimeState) {
		return nil
	}

	task, state, err := s.cloudAgentTask(userID, runID)
	if err != nil {
		return fmt.Errorf("load task: %w", err)
	}

	// 2. 解析输入
	input := map[string]any{}
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return fmt.Errorf("parse input: %w", err)
	}

	canonical := stateCanonicalFromInput(input)
	if len(canonical.Messages) == 0 {
		return fmt.Errorf("no initial messages")
	}

	// 3. 确定模型
	modelID := firstNonEmpty(state.Request.ChannelModelKey, state.Request.Model)
	if modelID == "" {
		return fmt.Errorf("no model specified")
	}

	// 4. 准备会话文件
	s.RecordAgentStage(runID, "restore_start")
	var sessionRevision int64
	sessionJSONL, _ := input["piSessionJSONL"].(string)
	// ownSession 表示快照是本轮自己落库的，而不是续轮沿用的上一轮会话。
	ownSession := false
	if saved, sessionErr := s.repo.CloudAgentPiSession(userID, runID); sessionErr == nil && saved != nil && saved.SessionJSONL != "" {
		sessionJSONL = saved.SessionJSONL
		ownSession = true
		sessionRevision = saved.Revision
	} else if sessionErr != nil && !errors.Is(sessionErr, gorm.ErrRecordNotFound) {
		return fmt.Errorf("load session: %w", sessionErr)
	}
	s.RecordAgentStage(runID, "restore_end")

	if err := s.RequireSkillAccess(userID); err != nil {
		return err
	}

	// 崩溃恢复：最后答案已写进会话快照、运行却没来得及标记完成。这一回合已经结束，
	// 直接收尾；再启动运行时会对同一提示词再调用一次模型、多扣一次费。
	// 例外：完成闸写下的插话续跑、待办和真实写入催办（completeCloudAgentPiRun）晚于快照里的
	// 最终回答，必须真正跑出去——清空收尾会让已标记送达的插话或催办永远到不了模型。
	pendingStep, err := pendingPiStepReplay(&runtimeState, sessionRevision, sessionJSONL, runtimeState.PiResumePrompt)
	if err != nil {
		return err
	}
	if pendingStep == nil && ownSession && cloudAgentPiTurnSettled(sessionJSONL, &runtimeState) {
		if !cloudAgentPiResumePromptDeliversInterjection(&runtimeState) && !cloudAgentPiResumePromptNudgesPlan(&runtimeState) && !cloudAgentPiRequiredActionPending(&runtimeState) {
			if runtimeState.PiResumePrompt != "" {
				if err := s.saveCloudAgentPiResumePromptContext(ctx, userID, runID, ""); err != nil {
					return err
				}
			}
			return s.completeCloudAgentPiRunContext(ctx, userID, runID)
		}
	}

	// 已提交的步骤仍可接回，新的运行时请求必须使用有效的冻结合同。
	if runtimeState.ActiveTaskID == "" && runtimeState.MediaTaskID == "" && !cloudAgentMediaBatchActive(&runtimeState) && !runtimeState.hasRunningSubagents() {
		if err := cloudAgentPiCheckPolicy(&runtimeState); err != nil {
			return err
		}
	}

	// 5. 构建完整的 Pi 请求（核心重构）
	s.RecordAgentStage(runID, "pi_request_start")
	request, err := s.buildEnhancedPiRequest(ctx, EnhancedPiRequestParams{
		UserID:          userID,
		RunID:           runID,
		CanvasID:        state.Request.CanvasID,
		Prompt:          firstNonEmpty(runtimeState.PiResumePrompt, state.Request.Prompt),
		SystemPrompt:    canonical.SystemPrompt,
		ModelID:         modelID,
		RuntimeState:    &runtimeState,
		Canonical:       &canonical,
		SessionJSONL:    sessionJSONL,
		SessionRevision: sessionRevision,
	})
	if err != nil {
		return fmt.Errorf("build request: %w", err)
	}

	s.RecordAgentStage(runID, "pi_request_end")
	// 6. 如果是恢复会话，使用恢复提示词
	if receipt := cloudAgentPiLatestPageReceipt(runtimeState.Canonical.Messages); receipt != nil {
		request.Prompt = stringField(receipt, "content")
	}
	request.Prompt = pendingStep.restorePrompt(request.Prompt, &runtimeState)

	// 7. 运行 Pi 会话
	var runtimePaused atomic.Bool
	var modelStarted atomic.Bool
	err = func(slotCtx context.Context) error {
		s.RecordAgentStage(runID, "runtime_start")
		defer s.RecordAgentStage(runID, "runtime_exit")
		// The HTTP bridge creates its own request contexts. Only the
		// coordinator can attach the current execution grant.
		callback := func(child context.Context) (context.Context, error) {
			if err := slotCtx.Err(); err != nil {
				return nil, err
			}
			if id, token, ok := repository.CloudAgentRunnerFromContext(slotCtx); ok {
				if id != runID {
					return nil, repository.ErrCloudAgentRunnerLost
				}
				child = repository.WithCloudAgentRunner(child, id, token, slotCtx)
				child = withAgentAdmissionParent(child, slotCtx)
				if err := s.repo.ValidateCloudAgentRunner(child, userID, runID); err != nil {
					return nil, err
				}
			}
			return child, nil
		}
		return runCloudAgentPi(slotCtx, request, cloudAgentPiBridge{
			Model: func(callCtx context.Context, payload map[string]json.RawMessage) (any, error) {
				callCtx, fenceErr := callback(callCtx)
				if fenceErr != nil {
					return nil, fenceErr
				}
				var pending *cloudAgentStepReplay
				if modelStarted.CompareAndSwap(false, true) {
					pending = pendingStep
				}
				callCtx = withPiStepStart(callCtx, request.Prompt, pending)
				result, err := s.cloudAgentPiModel(callCtx, userID, runID, payload)
				var pause cloudAgentPiPause
				if errors.As(err, &pause) {
					runtimePaused.Store(true)
					return map[string]any{"pause": true, "reason": string(pause)}, nil
				}
				return result, err
			},
			Tool: func(callCtx context.Context, payload map[string]json.RawMessage) (any, error) {
				callCtx, fenceErr := callback(callCtx)
				if fenceErr != nil {
					return nil, fenceErr
				}
				result, err := s.cloudAgentPiTool(callCtx, userID, runID, payload)
				if paused, ok := result.(map[string]any); ok && paused["pause"] == true {
					runtimePaused.Store(true)
				}
				return result, err
			},
			Event: func(callCtx context.Context, payload map[string]json.RawMessage) (any, error) {
				callCtx, fenceErr := callback(callCtx)
				if fenceErr != nil {
					return nil, fenceErr
				}
				return s.cloudAgentPiEvent(callCtx, userID, runID, payload)
			},
		})
	}(ctx)
	if err != nil {
		// The runtime can abort a prompt before the in-process pause flag is set
		// (for example when the SDK races into a second model request). The durable
		// run state is authoritative: an approval/user wait owns the next action
		// and must never be converted into a terminal runtime failure.
		paused := runtimePaused.Load() || s.cloudAgentRunPausedForInput(userID, runID)
		if paused {
			log.Printf("[Agent] session error after durable pause ignored run=%s: %v", runID, err)
			return nil
		}
		return err
	}

	// The same durable check covers a clean runtime exit after an asynchronous
	// abort, when the local atomic flag was not observed by this coordinator.
	if runtimePaused.Load() || s.cloudAgentRunPausedForInput(userID, runID) {
		return nil
	}

	// 8. 清理恢复提示词
	if runtimeState.PiResumePrompt != "" {
		if err := s.saveCloudAgentPiResumePromptContext(ctx, userID, runID, ""); err != nil {
			return err
		}
	}

	// 9. 完成运行
	return s.completeCloudAgentPiRunContext(ctx, userID, runID)
}

func (s *Service) cloudAgentRunPausedForInput(userID, runID string) bool {
	if s == nil || s.repo == nil || userID == "" || runID == "" {
		return false
	}
	run, err := s.repo.CloudAgent(userID, runID)
	if err != nil {
		return false
	}
	return run.Status == "waiting_approval" || run.Status == "waiting_user"
}

// cloudAgentPiTurnSettled 判断本轮是否已在会话里完整结束：本轮已有成功的助手回复，
// 没有挂着的任务或审批，且会话最后一条消息是不带工具调用的正常结束回复。
// 只能用于本轮自己落库的快照：运行时的事件按顺序提交，助手回复计数增长之前，
// 含本轮用户提示的快照已经落库，所以最后一条完成回复一定属于本轮。
// 续轮沿用的上一轮会话最后一条也是完成回复，不能据此收尾。
func cloudAgentPiTurnSettled(sessionJSONL string, state *cloudAgentRuntime) bool {
	if sessionJSONL == "" || state == nil || state.PiAssistantResponses == 0 {
		return false
	}
	if state.ProductionPending != "" || state.hasSubagentWork() || state.ActiveTaskID != "" || state.MediaTaskID != "" || state.Approval != nil || cloudAgentMediaBatchActive(state) {
		return false
	}
	lines := strings.Split(strings.TrimRight(sessionJSONL, "\n"), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		var entry struct {
			Type    string `json:"type"`
			Message struct {
				Role       string `json:"role"`
				StopReason string `json:"stopReason"`
				Content    []struct {
					Type string `json:"type"`
				} `json:"content"`
			} `json:"message"`
		}
		if err := json.Unmarshal([]byte(lines[i]), &entry); err != nil {
			return false
		}
		if entry.Type != "message" {
			continue
		}
		if entry.Message.Role != "assistant" || entry.Message.StopReason != "stop" {
			return false
		}
		for _, block := range entry.Message.Content {
			if block.Type == "toolCall" {
				return false
			}
		}
		return true
	}
	return false
}

// completeCloudAgentPiRun 完成运行
func (s *Service) completeCloudAgentPiRun(userID, runID string) error {
	return s.completeCloudAgentPiRunContext(context.Background(), userID, runID)
}

func (s *Service) completeCloudAgentPiRunContext(ctx context.Context, userID, runID string) error {
	for attempt := 0; attempt < 4; attempt++ {
		run, err := s.repo.CloudAgent(userID, runID)
		if err != nil {
			return err
		}

		// 检查终止状态
		if cloudAgentRunTerminal(run.Status) || run.Status == "waiting_approval" || run.Status == "waiting_user" {
			return nil
		}

		state, err := cloudAgentDecode(run)
		if err != nil {
			return err
		}

		// 检查是否有未完成的任务
		if state.ProductionPending != "" || state.hasRunningSubagents() || state.ActiveTaskID != "" || state.MediaTaskID != "" || state.Approval != nil || cloudAgentMediaBatchActive(&state) {
			return nil
		}

		// 验证：必须有真实的助手响应（防止伪装完成）
		if state.PiAssistantResponses == 0 {
			return fmt.Errorf("no assistant response, refusing to mark as completed")
		}

		// 原子更新状态与成功记忆候选。
		resumed := false
		err = s.repo.WithCloudAgentRunnerContext(ctx).MutateCloudAgent(userID, runID, run.Revision, func(current *model.CloudAgentExecution, txRepo *repository.Repository) error {
			if cloudAgentRunTerminal(current.Status) || current.Status == "waiting_approval" || current.Status == "waiting_user" {
				return nil
			}

			// 运行自然结束但队列里还有插话：它们没赶上最后一次 /model 出队，模型是
			// 在看不到它们的情况下给出的回答。预算还开得起下一步时，把插话作为续跑
			// 提示词再走一步（运行时按恢复提示词拉起新会话）；开不起时如实退回。
			// 续跑消耗的仍是本轮剩余预算，不是替用户自动开新一轮。
			if len(state.PendingInterjections) > 0 {
				if limits, limitsErr := s.cloudAgentStepLimits(); limitsErr == nil {
					state.StepLimits = limits
				}
				if !cloudAgentStepBudgetExhausted(&state) {
					state.PiResumePrompt = cloudAgentPiInterjectionResumePrompt(runID, &state)
					resumed = true
					return cloudAgentSave(current, &state)
				}
				cloudAgentDropInterjections(runID, "本轮已达到模型调用上限", &state)
			}

			// 模型只回正文就停下、清单仍有未完成项（例如回复“准备提交生成…”却没发出调用）：
			// 与旧执行循环相同，用 pending_plan 催办一次，由模型执行、更新清单或说明阻塞。
			if next := cloudAgentNextPlanTitle(&state); next != "" && !state.ActionNudged && !cloudAgentStepBudgetExhausted(&state) {
				state.ActionNudged = true
				state.PiResumePrompt = cloudAgentPiPlanNudgePrompt(&state, next)
				resumed = true
				return cloudAgentSave(current, &state)
			}

			if prompt, handled := cloudAgentFinishRequiredAction(current, &state); handled {
				state.PiResumePrompt = prompt
				resumed = prompt != ""
				return cloudAgentSave(current, &state)
			}

			current.Status = "completed"
			state.event(runID, "run_completed", agentDeliveryCompletionPayload(&state))

			return cloudAgentSave(current, &state)
		})

		if !errors.Is(err, repository.ErrCreationConflict) {
			if resumed && err == nil {
				s.resumeCloudAgentPi(userID, runID)
				return nil
			}
			return err
		}
	}

	return repository.ErrCreationConflict
}
