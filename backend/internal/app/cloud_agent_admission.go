package app

import (
	"context"
	"errors"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
	agentruntime "yingce/backend/internal/agent/runtime"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/repository"
)

// The Go queue holds identities only. No child acquires an additional seat
// while another root is already waiting; the original child can run serially.
type agentAdmission struct {
	mu           sync.Mutex
	queue        []*agentAdmissionWaiter
	users        map[string]int
	active       int
	lastUser     string
	recoveries   int
	blockedUntil time.Time
}
type agentAdmissionWaiter struct {
	user       string
	recovery   bool
	claiming   bool
	entered    time.Time
	yieldUntil time.Time
	wake       chan struct{}
}

// A short-lived ticket represents the head of each process's local queue.
// The shared capacity lease below remains authoritative. Only opaque account
// hashes and random ticket IDs enter this advisory queue, never request data.
const agentTurnQueue = "canvas:{agent-turn}:ready"
const agentTurnLast = "canvas:{agent-turn}:last"

var chooseAgentTurn = redis.NewScript(`
local clock=redis.call('TIME')
local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now)
if ARGV[1]=='' then return redis.call('ZCARD',KEYS[1])==0 and 1 or 0 end
redis.call('ZADD',KEYS[1],now+2500,ARGV[1])
redis.call('PEXPIRE',KEYS[1],3000)
local last=redis.call('GET',KEYS[2])
if last==string.sub(ARGV[1],1,64) then
 for _,token in ipairs(redis.call('ZRANGE',KEYS[1],0,63)) do
  if string.sub(token,1,64)~=last then return 0 end
 end
end
return 1
`)

func (s *Service) tryAgentTurn(ctx context.Context, ticket string) (bool, error) {
	if s.coordinator == nil || !s.coordinator.HasRedis() {
		return true, nil
	}
	check, cancel := context.WithTimeout(ctx, platform.CoordinationTimeout)
	defer cancel()
	ok, err := chooseAgentTurn.Run(check, s.coordinator.Redis(), []string{agentTurnQueue, agentTurnLast}, ticket).Int()
	return ok == 1, err
}

func (s *Service) endAgentTurn(ticket string, admitted bool) {
	if ticket == "" || s.coordinator == nil || !s.coordinator.HasRedis() {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), platform.CoordinationTimeout)
	defer cancel()
	_, _ = s.coordinator.Redis().TxPipelined(ctx, func(p redis.Pipeliner) error {
		p.ZRem(ctx, agentTurnQueue, ticket)
		if admitted {
			// The previous turn must survive a long model or tool call.
			p.Set(ctx, agentTurnLast, ticket[:64], 2*agentRunnerTTL)
		}
		return nil
	})
}

func agentQueueSize() int {
	n, err := strconv.Atoi(strings.TrimSpace(os.Getenv("YINGCE_AGENT_MAX_QUEUE")))
	if err != nil || n < 1 {
		return 64
	}
	return min(n, 1024)
}

func (a *agentAdmission) waiting() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.queue)
}

// Caller holds mu. Preserve FIFO within an account. Allow at most two
// recovery turns before a normal request. Even an aged backlog must yield
// to a different waiting account after its own turn.
func (a *agentAdmission) next(now time.Time) *agentAdmissionWaiter {
	if now.Before(a.blockedUntil) {
		return nil
	}
	var best, previous *agentAdmissionWaiter
	bestRank := int(^uint(0) >> 1)
	seen := make(map[string]bool)
	for _, w := range a.queue {
		if seen[w.user] {
			continue
		}
		seen[w.user] = true
		if w.claiming || now.Before(w.yieldUntil) {
			continue
		}
		if w.user == a.lastUser {
			previous = w
			continue
		}
		if now.Sub(w.entered) >= 5*time.Second {
			return w
		}
		rank := 4 * a.users[w.user]
		if w.recovery == (a.recoveries >= 2) {
			rank++
		}
		if best == nil || rank < bestRank {
			best, bestRank = w, rank
		}
	}
	if best != nil {
		return best
	}
	return previous
}
func (a *agentAdmission) notifyLocked() {
	if w := a.next(time.Now()); w != nil {
		select {
		case w.wake <- struct{}{}:
		default:
		}
	}
}
func (a *agentAdmission) remove(w *agentAdmissionWaiter) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if i := slices.Index(a.queue, w); i >= 0 {
		a.queue = slices.Delete(a.queue, i, i+1)
		a.notifyLocked()
	}
}
func (a *agentAdmission) take(w *agentAdmissionWaiter, limit int) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.active >= limit || a.next(time.Now()) != w {
		return false
	}
	// Keep this ticket in the bounded queue until the shared grant arrives.
	// A rejected Redis claim cannot overflow the queue on re-entry.
	w.claiming = true
	if a.users == nil {
		a.users = map[string]int{}
	}
	a.users[w.user]++
	a.lastUser = w.user
	a.active++
	if w.recovery {
		a.recoveries++
	} else {
		a.recoveries = 0
	}
	if a.active < limit {
		a.notifyLocked()
	}
	return true
}
func (a *agentAdmission) release(user string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.releaseLocked(user)
}
func (a *agentAdmission) releaseLocked(user string) {
	a.active--
	a.users[user]--
	if a.users[user] == 0 {
		delete(a.users, user)
	}
	if a.active == 0 && len(a.queue) == 0 {
		a.lastUser = ""
		a.recoveries = 0
	}
	a.notifyLocked()
}

// A remote capacity miss is not a new arrival. Rejoin the original FIFO
// position without letting another request take this waiter's queue seat.
func (a *agentAdmission) requeue(w *agentAdmissionWaiter, delay time.Duration, yield bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	until := time.Now().Add(min(delay, 200*time.Millisecond))
	if yield {
		w.yieldUntil = until
	} else {
		a.blockedUntil = until
	}
	w.claiming = false
	a.releaseLocked(w.user)
}

func (s *Service) agentSessionLimit() (int, error) {
	policy, err := s.runtimeConcurrencySetting()
	if err != nil {
		return 0, err
	}
	limit := policy.AgentMaxSessions
	if limit <= 0 || limit > platform.MaxRuntimeAgentSessions {
		return 0, errors.New("Agent 运行名额配置无效")
	}
	limit = min(limit, agentruntime.ProcessHardCap())
	if strings.TrimSpace(os.Getenv("YINGCE_AGENT_URL")) == "" {
		limit = min(limit, agentruntime.Capacity().EffectiveLimit)
	}
	return limit, nil
}

// Additional gates protect the aggregate capacity when several independent
// Go or Node services participate. A local development service has no Redis.
func (s *Service) tryGlobalAgentPermit(ctx context.Context, limit int) (func(), bool, error) {
	if err := s.requireAgentCoordinator(); err != nil {
		return nil, false, err
	}
	if s.coordinator == nil || !s.coordinator.HasRedis() {
		return func() {}, true, nil
	}
	slot, ok, err := s.coordinator.AcquireLease(ctx, "agent:sessions", limit, agentRunnerTTL)
	if err != nil || !ok {
		return nil, false, err
	}
	life, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(agentRunnerRenewInterval)
		defer ticker.Stop()
		for {
			select {
			case <-life.Done():
				return
			case <-ticker.C:
				if err := slot.Renew(life); err != nil {
					if stop, ok := ctx.Value(agentRunnerCancelKey{}).(context.CancelCauseFunc); ok && life.Err() == nil {
						stop(repository.ErrCloudAgentRunnerLost)
					}
					return
				}
			}
		}
	}()
	return sync.OnceFunc(func() { cancel(); <-done; slot.Release() }), true, nil
}

func (s *Service) reserveAgentChildSlot(ctx context.Context) (func(), bool) {
	if s.agentAdmission.waiting() != 0 || ctx.Err() != nil {
		return nil, false
	}
	// A direct test invocation outside a Pi callback has no distributed
	// parent. Preserve the existing non-queueing local reservation there.
	if s.coordinator == nil && s.repo != nil && s.repo.Dialect() != "postgres" {
		return reserveExtraChildSlot(ctx)
	}
	limit, err := s.agentSessionLimit()
	if err != nil || limit < 2 {
		return nil, false
	}
	if ok, err := s.tryAgentTurn(ctx, ""); !ok || err != nil {
		return nil, false
	}
	global, ok, err := s.tryGlobalAgentPermit(ctx, limit)
	if err != nil || !ok {
		return nil, false
	}
	release, ok := reserveExtraChildSlot(ctx)
	if !ok {
		global()
		return nil, false
	}
	return sync.OnceFunc(func() { release(); global() }), true
}

func (s *Service) withGlobalAgentSlot(ctx context.Context, userID, runID string, fn func(context.Context) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.RecordAgentStage(runID, "agent_queue_start")
	deadline := agentruntime.QueueDeadline(ctx)
	recovery := agentruntime.RecoveryAdmission(ctx)
	ctx = agentruntime.WithAdmission(ctx, deadline, recovery)
	w := &agentAdmissionWaiter{user: userID, recovery: recovery, entered: time.Now(), wake: make(chan struct{}, 1)}
	a := &s.agentAdmission
	a.mu.Lock()
	if len(a.queue) >= agentQueueSize() {
		a.mu.Unlock()
		return &agentruntime.AdmissionError{Reason: "queue_full"}
	}
	a.queue = append(a.queue, w)
	a.mu.Unlock()
	defer a.remove(w)
	ticket := ""
	if s.coordinator != nil && s.coordinator.HasRedis() {
		ticket = creationHash(userID) + newID()
		defer func() { s.endAgentTurn(ticket, false) }()
	}
	notified := false
	for delay := 50 * time.Millisecond; ; delay = min(delay*2, time.Second) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !time.Now().Before(deadline) {
			return &agentruntime.AdmissionError{Reason: "queue_timeout"}
		}
		limit, err := s.agentSessionLimit()
		if err != nil {
			return &agentruntime.AdmissionError{Reason: "under_pressure"}
		}
		if a.take(w, limit) {
			mayClaim, err := s.tryAgentTurn(ctx, ticket)
			var global func()
			acquired := false
			if err == nil && mayClaim {
				global, acquired, err = s.tryGlobalAgentPermit(ctx, limit)
			}
			if err != nil {
				a.release(userID)
				return &agentruntime.AdmissionError{Reason: "under_pressure"}
			}
			if acquired {
				defer a.release(userID)
				defer global()
				a.remove(w)
				if !time.Now().Before(deadline) {
					return &agentruntime.AdmissionError{Reason: "queue_timeout"}
				}
				s.endAgentTurn(ticket, true)
				ticket = ""
				if notified || recovery {
					s.recordAgentQueue(ctx, userID, runID, "admitted")
				}
				if err := s.validateAgentAdmission(ctx, userID, runID); err != nil {
					return err
				}
				// Fence late HTTP bridge callbacks before releasing this slot.
				// The separately owned runner may still need to persist failure.
				slotCtx, closeSlot := context.WithCancel(ctx)
				defer closeSlot()
				s.RecordAgentStage(runID, "agent_queue_end")
				return fn(slotCtx)
			}
			// Avoid an immediate chain of wakeups across all local waiters
			// while a different instance occupies the last Redis seat.
			a.requeue(w, delay, !mayClaim)
		}
		if !notified && time.Since(w.entered) >= 150*time.Millisecond {
			s.recordAgentQueue(ctx, userID, runID, "waiting_capacity")
			notified = true
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-w.wake:
		case <-time.After(min(delay, time.Until(deadline))):
		}
	}
}

func (s *Service) validateAgentAdmission(ctx context.Context, userID, runID string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if id, _, bound := repository.CloudAgentRunnerFromContext(ctx); bound {
		if id != runID {
			return repository.ErrCloudAgentRunnerLost
		}
		return s.repo.ValidateCloudAgentRunner(ctx, userID, runID)
	}
	return nil
}

var errAgentQueueExpired = errors.New("助手排队已超时，本轮未发起模型或工具调用，请稍后重试")

// Only carriers with no prior work can expire as unsubmitted. A run which
// could own receipts, approvals or a bill must go through reconciliation.
func agentUnsubmittedRoot(runID string, state *cloudAgentRuntime) bool {
	return state.Step == 0 && state.PiAssistantResponses == 0 && state.PiStepReplay == nil &&
		len(state.TaskIDs) == 1 && state.TaskIDs[0] == runID && state.ActiveTaskID == "" &&
		len(state.Calls) == 0 && len(state.Subagents) == 0 && state.Approval == nil &&
		state.MediaTaskID == "" && !cloudAgentMediaBatchActive(state)
}

func lastAgentQueueEvent(state *cloudAgentRuntime) (string, time.Time) {
	for i := len(state.Events) - 1; i >= 0; i-- {
		e := state.Events[i]
		if e.Type == "agent_queue" {
			deadline, _ := time.Parse(time.RFC3339Nano, stringField(e.Payload, "queueUntil"))
			return stringField(e.Payload, "reason"), deadline
		}
	}
	return "", time.Time{}
}

func (s *Service) recordAgentQueue(ctx context.Context, userID, runID, reason string) {
	messages := map[string]string{
		"queue_full":          "助手队列已满，本轮等待重新调度",
		"queue_timeout":       "本次排队已超时，稍后按原任务恢复",
		"service_closing":     "助手服务正在退出，本轮等待恢复",
		"under_pressure":      "当前资源紧张，本轮等待可用名额",
		"runtime_interrupted": "助手连接中断，正在核对原任务和执行回执",
		"waiting_capacity":    "助手运行名额已满，正在排队",
		"admitted":            "已取得运行名额，准备继续",
	}
	message := messages[reason]
	if message == "" || ctx.Err() != nil {
		return
	}
	repo := s.repo.WithContext(ctx)
	run, err := repo.CloudAgent(userID, runID)
	if err != nil || run.Status != "running" && run.Status != "queued" {
		return
	}
	state, err := cloudAgentDecode(run)
	if err != nil {
		return
	}
	unsubmitted := agentUnsubmittedRoot(runID, &state)
	if unsubmitted && reason == "queue_timeout" {
		s.failPiRunnerContext(ctx, runID, userID, errAgentQueueExpired)
		return
	}
	prev, until := lastAgentQueueEvent(&state)
	if reason == prev || reason == "admitted" && prev == "" || reason == "waiting_capacity" && prev != "" && prev != "admitted" {
		return
	}
	payload := map[string]any{"reason": reason, "text": message}
	if unsubmitted {
		// Full queues and resource pressure can transfer to another owner.
		// Carry the first deadline so recovery cannot extend it indefinitely.
		if deadline := agentruntime.QueueDeadline(ctx); until.IsZero() || deadline.Before(until) {
			until = deadline
		}
		payload["queueUntil"] = until.UTC().Format(time.RFC3339Nano)
	}
	_ = repo.MutateCloudAgent(userID, runID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		state.event(runID, "agent_queue", payload)
		return cloudAgentSave(current, &state)
	})
}
