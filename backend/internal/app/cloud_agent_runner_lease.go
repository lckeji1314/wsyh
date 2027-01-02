package app

import (
	"context"
	"errors"
	"log"
	"time"

	"gorm.io/gorm"
	agentruntime "yingce/backend/internal/agent/runtime"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/repository"
)

const (
	agentRunnerTTL           = 30 * time.Second
	agentRunnerRenewInterval = 8 * time.Second
)

var errAgentRunnerBusy = errors.New("Agent 运行已由其他实例接管或正在等待用户")

// One owner per run across Go instances. Redis handles contention; every
// state-changing transaction must also match the database token and expiry.
// A Redis flush must never allow a stale callback to win a later CAS.
func (s *Service) withAgentRunnerLease(ctx context.Context, userID, runID string, fn func(context.Context) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if id, _, bound := repository.CloudAgentRunnerFromContext(ctx); bound {
		if id != runID {
			return repository.ErrCloudAgentRunnerLost
		}
		if err := s.repo.ValidateCloudAgentRunner(ctx, userID, runID); err != nil {
			return err
		}
		return fn(ctx)
	}
	if err := s.requireAgentCoordinator(); err != nil {
		return err
	}
	token := newID()
	var gate *platform.SlotLease
	if s.coordinator != nil && s.coordinator.HasRedis() {
		lease, ok, err := s.coordinator.AcquireLease(ctx, "agent:run:"+runID, 1, agentRunnerTTL)
		if err != nil {
			return err
		}
		if !ok {
			return errAgentRunnerBusy
		}
		gate = lease
		defer gate.Release()
	}
	claim, cancel := context.WithTimeout(ctx, 3*time.Second)
	held, err := s.repo.WithContext(claim).ClaimCloudAgentRunner(userID, runID, token, agentRunnerTTL)
	cancel()
	if err != nil {
		return err
	}
	if !held {
		return errAgentRunnerBusy
	}
	defer func() {
		release, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := s.repo.WithContext(release).ReleaseCloudAgentRunner(userID, runID, token); err != nil {
			log.Printf("[Agent] release deferred to runner expiry run=%s", runID)
		}
	}()
	owned, stop := context.WithCancelCause(repository.WithCloudAgentRunner(ctx, runID, token))
	owned = context.WithValue(owned, agentRunnerCancelKey{}, stop)
	// Never leave an orphan heartbeat racing the next holder's claim.
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(agentRunnerRenewInterval)
		defer ticker.Stop()
		for {
			select {
			case <-owned.Done():
				return
			case <-ticker.C:
				renew, end := context.WithTimeout(owned, 4*time.Second)
				var err error
				if gate != nil {
					err = gate.Renew(renew)
				}
				if err == nil {
					err = s.repo.WithContext(renew).RenewCloudAgentRunner(userID, runID, token, agentRunnerTTL)
				}
				end()
				if err != nil {
					stop(repository.ErrCloudAgentRunnerLost)
					return
				}
			}
		}
	}()
	defer func() { stop(nil); <-done }()
	err = fn(owned)
	if errors.Is(context.Cause(owned), repository.ErrCloudAgentRunnerLost) {
		return repository.ErrCloudAgentRunnerLost
	}
	return err
}

type agentRunnerCancelKey struct{}

// A cancellation has its own wake room. Ordinary stream deltas must not
// trigger an extra database read on the owner. Only the database can confirm
// that this specific user's run was stopped, never the best-effort signal.
const agentCancellationRoom = "internal\x00agent-cancellation"

func (s *Service) watchAgentCancellation(ctx context.Context, userID, runID string) func() {
	stop, ok := ctx.Value(agentRunnerCancelKey{}).(context.CancelCauseFunc)
	if !ok || s.coordinator == nil || !s.coordinator.HasRedis() {
		return func() {}
	}
	wake, unwatch := s.WatchCloudAgentRun(agentCancellationRoom, runID)
	watching, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer unwatch()
		ticker := time.NewTicker(agentRunnerRenewInterval)
		defer ticker.Stop()
		for {
			select {
			case <-watching.Done():
				return
			case <-wake:
			case <-ticker.C:
			}
			read, end := context.WithTimeout(watching, platform.CoordinationTimeout)
			control, err := s.repo.WithContext(read).CloudAgentControl(userID, runID)
			end()
			if err != nil {
				continue
			}
			if _, token, bound := repository.CloudAgentRunnerFromContext(ctx); bound && token != control.RunnerToken {
				stop(repository.ErrCloudAgentRunnerLost)
				return
			}
			if control.Status == "cancelled" {
				stop(context.Canceled)
				return
			}
		}
	}()
	return func() { cancel(); <-done }
}

func withAgentAdmissionParent(ctx, parent context.Context) context.Context {
	if stop, ok := parent.Value(agentRunnerCancelKey{}).(context.CancelCauseFunc); ok {
		return context.WithValue(ctx, agentRunnerCancelKey{}, stop)
	}
	return ctx
}

// A database deployment which requires Redis cannot silently switch to a
// private in-memory coordinator during an outage.
func (s *Service) requireAgentCoordinator() error {
	if s == nil || s.repo == nil {
		return errors.New("Agent 服务未就绪")
	}
	if s.repo.Dialect() == "postgres" && (s.coordinator == nil || !s.coordinator.HasRedis()) {
		return errors.New("Agent 多实例协调服务未就绪")
	}
	return nil
}

// A second tab may approve while the old Pi session is still flushing its
// snapshot. Let it drain. A busy return does not authorize any side effect.
func (s *Service) withAgentRunnerHandoff(ctx context.Context, userID, runID string, fn func(context.Context) error) error {
	end := time.Now().Add(2 * time.Second)
	for delay := 25 * time.Millisecond; ; delay = min(delay*2, 250*time.Millisecond) {
		entered := false
		err := s.withAgentRunnerLease(ctx, userID, runID, func(held context.Context) error {
			entered = true
			return fn(held)
		})
		if entered || !errors.Is(err, errAgentRunnerBusy) || !time.Now().Add(delay).Before(end) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay):
		}
	}
}

// A lost owner must never fail the next runner. Capacity failures are
// pre-dispatch only; keep the durable run recoverable without buying a step.
func (s *Service) agentRunnerFailure(ctx context.Context, userID, runID string, cause error) {
	if cause == nil || ctx.Err() != nil || errors.Is(cause, context.Canceled) || errors.Is(cause, repository.ErrCloudAgentRunnerLost) || errors.Is(cause, errAgentRunnerBusy) {
		return
	}
	if err := s.repo.ValidateCloudAgentRunner(ctx, userID, runID); err != nil {
		return
	}
	if reason, limited := agentruntime.AdmissionReason(cause); limited {
		s.recordAgentQueue(ctx, userID, runID, reason)
		return
	}
	if agentruntime.Interrupted(cause) && s.deferAgentInterruption(ctx, userID, runID) {
		return
	}
	log.Printf("[Agent] session failed run=%s: %v", runID, cause)
	s.failPiRunnerContext(ctx, runID, userID, errors.New(cloudAgentUserFailureMessage(runID, cause)))
}

func (s *Service) runOwnedCloudAgent(ctx context.Context, userID, runID string) {
	err := s.withAgentRunnerLease(ctx, userID, runID, func(owned context.Context) error {
		err := s.runCloudAgentPiSession(owned, userID, runID)
		s.agentRunnerFailure(owned, userID, runID, err)
		return nil
	})
	if err != nil && ctx.Err() == nil && !errors.Is(err, errAgentRunnerBusy) && !errors.Is(err, repository.ErrCloudAgentRunnerLost) {
		log.Printf("[Agent] runner admission deferred run=%s: %v", runID, err)
	}
}

// Transport interruption is never proof of provider refusal. Apart from a
// pristine carrier only the already-linked model step, original child work
// or a durable Pi receipt can be resumed by the next owner.
func (s *Service) deferAgentInterruption(ctx context.Context, userID, runID string) bool {
	repo := s.repo.WithContext(ctx)
	run, err := repo.CloudAgent(userID, runID)
	if err != nil {
		return true
	}
	if run.Status != "running" && run.Status != "queued" || run.CleanupPending {
		return true
	}
	st, err := cloudAgentDecode(run)
	if err != nil {
		return false
	}
	if st.Approval != nil || st.MediaTaskID != "" || cloudAgentMediaBatchActive(&st) {
		return true
	}
	interrupted := 0
	for _, e := range st.Events {
		if e.Type == "agent_queue" && stringField(e.Payload, "reason") == "runtime_interrupted" {
			interrupted++
		}
	}
	permitted := agentUnsubmittedRoot(runID, &st)
	if st.ActiveTaskID != "" {
		task, err := repo.TaskForUser(userID, st.ActiveTaskID)
		if err != nil {
			return !errors.Is(err, gorm.ErrRecordNotFound)
		}
		if task.AgentRunID != runID || task.Operation != cloudAgentStepOperation || task.ApprovalID != "" || task.ProjectID != st.Request.CanvasID {
			return false
		}
		if task.Status == model.TaskStatusFailed {
			// The worker can finish an uncertain dispatch as the runtime
			// disconnects. Preserve its original reconciliation instruction.
			policy, err := agentTaskRecoveryFrom(task, repo)
			if err != nil {
				return true
			}
			if policy.Action == "query_original" {
				s.failPiRunnerContext(ctx, runID, userID, cloudAgentPendingModelReceipt(task.ID))
				return true
			}
		}
		permitted = task.Status == model.TaskStatusRunning || task.Status == model.TaskStatusQueued || task.Status == model.TaskStatusSucceeded
	} else if st.hasRunningSubagents() {
		permitted = validateCloudAgentSubagents(run, &st) == nil
	} else if st.PiStepReplay != nil {
		task, err := repo.TaskForUser(userID, st.PiStepReplay.TaskID)
		if err != nil {
			return !errors.Is(err, gorm.ErrRecordNotFound)
		}
		permitted = task.AgentRunID == runID && task.ProjectID == st.Request.CanvasID && task.Operation == cloudAgentStepOperation && task.Status == model.TaskStatusSucceeded && task.ApprovalID == ""
	} else if !permitted {
		saved, err := repo.CloudAgentPiSession(userID, runID)
		if err != nil {
			return !errors.Is(err, gorm.ErrRecordNotFound)
		}
		permitted = cloudAgentPiTurnSettled(saved.SessionJSONL, &st)
	}
	if !permitted || interrupted >= 2 {
		return false
	}
	// Persist each grant separately. If CAS loses, leave the winning
	// checkpoint alone; a subsequent scan must re-evaluate that state.
	err = repo.MutateCloudAgent(userID, runID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		st.event(runID, "agent_queue", map[string]any{"reason": "runtime_interrupted", "text": "助手连接中断，正在核对原任务和执行回执"})
		return cloudAgentSave(current, &st)
	})
	return err == nil || errors.Is(err, repository.ErrCreationConflict) || errors.Is(err, repository.ErrCloudAgentRunnerLost)
}

// Only selectors are read on periodic scans. Load the payload on demand for
// pending page observations; media and batch work use their own Go waiters.
func (s *Service) recoverAgentControl(row *model.CloudAgentExecution) {
	if row.HistoryCompacted {
		return
	}
	s.piRunnerMu.Lock()
	_, live := s.piRunners[row.ID]
	closed := s.piRunnersClosed
	s.piRunnerMu.Unlock()
	if live || closed {
		return
	}
	switch {
	case row.Status == "waiting_user":
		current, err := s.repo.CloudAgent(row.UserID, row.ID)
		if err != nil || current.Status != "waiting_user" {
			return
		}
		st, err := cloudAgentDecode(current)
		if err == nil && cloudAgentPageObservationExpired(current, &st, time.Now()) {
			if err = s.expireCloudAgentPageObservation(current, &st); err != nil && !errors.Is(err, repository.ErrCreationConflict) {
				log.Printf("[Agent] page observation timeout run=%s: %v", row.ID, err)
			}
		}
	case cloudAgentRunTerminal(row.Status):
		if row.CleanupPending {
			s.startAgentRunner(row.UserID, row.ID, true)
		}
	case row.Status == "waiting_approval":
		return
	case row.MediaTaskID != "":
		s.startApprovedCloudAgentMediaWaiter(row.UserID, row.ID, row.MediaTaskID)
	default:
		s.startAgentRunner(row.UserID, row.ID, true)
	}
}

// Repair the narrow crash window after carrier insertion and before execution
// creation. Do not run the obsolete model scheduler or recreate cleared rows.
func (s *Service) recoverPendingAgentRoots() {
	if !s.agentRootScanMu.TryLock() {
		return
	}
	defer s.agentRootScanMu.Unlock()
	roots, err := s.repo.CloudAgentPendingRootsAfter(s.agentRootScanCursor)
	if err != nil {
		log.Printf("[Agent] root recovery scan failed: %v", err)
		return
	}
	for _, candidate := range roots {
		s.agentRootScanCursor = candidate.ID
		task, initial, err := s.cloudAgentTask(candidate.UserID, candidate.ID)
		if err != nil || task.AgentExecutionReady || cloudAgentTaskTerminal(task.Status) && task.Status != model.TaskStatusTextReplay {
			continue
		}
		if err = s.ensureCloudAgentExecution(task, initial); err != nil {
			if agentStorageCapacityError(err) {
				_ = s.repo.FailCloudAgentReservation(task.UserID, task.ID, "Agent 会话容量不足，未启动")
			}
			log.Printf("[Agent] recover carrier run=%s: %v", task.ID, err)
		}
	}
	if len(roots) < 50 {
		s.agentRootScanCursor = ""
	}
}
