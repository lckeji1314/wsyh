package runtime

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type admissionKey struct{}
type admissionWindow struct {
	deadline time.Time
	recovery bool
}

// WithAdmission carries the original queue deadline across dispatch layers.
// It never imposes a request timeout on an admitted model or tool call.
func WithAdmission(ctx context.Context, deadline time.Time, recovery bool) context.Context {
	if previous, ok := ctx.Value(admissionKey{}).(admissionWindow); ok && !previous.deadline.IsZero() && (deadline.IsZero() || previous.deadline.Before(deadline)) {
		deadline = previous.deadline
	}
	return context.WithValue(ctx, admissionKey{}, admissionWindow{deadline, recovery})
}

func QueueDeadline(ctx context.Context) time.Time {
	timeout := boundedRuntimeEnvInt("YINGCE_AGENT_QUEUE_TIMEOUT_SECONDS", 60, 600)
	upper := time.Now().Add(time.Duration(timeout) * time.Second)
	if w, ok := ctx.Value(admissionKey{}).(admissionWindow); ok && !w.deadline.IsZero() && w.deadline.Before(upper) {
		return w.deadline
	}
	return upper
}

func RecoveryAdmission(ctx context.Context) bool {
	w, _ := ctx.Value(admissionKey{}).(admissionWindow)
	return w.recovery
}

// AdmissionError is used only before dispatch. A transport failure may have
// reached the service, so it must never be converted to this type.
type AdmissionError struct {
	Reason     string
	RetryAfter time.Duration
}

func (e *AdmissionError) Error() string {
	switch e.Reason {
	case "queue_full":
		return "agent process queue is full"
	case "queue_timeout":
		return "agent process queue timeout"
	case "under_pressure":
		return "agent process admission temporarily limited"
	case "service_closing":
		return "agent service is closing"
	}
	return fmt.Sprintf("agent process admission failed: %s", e.Reason)
}
func AdmissionReason(err error) (string, bool) {
	var refusal *AdmissionError
	if errors.As(err, &refusal) {
		switch refusal.Reason {
		case "queue_full", "queue_timeout", "under_pressure", "service_closing":
			return refusal.Reason, true
		}
	}
	return "", false
}

// Interrupted marks transport loss only. It is not evidence that the
// provider did not receive a request. Resumption must reconcile receipts.
func Interrupted(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	var transport net.Error
	return errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF) || errors.As(err, &transport)
}

type processWaiter struct {
	user               string
	runtimeDir         string
	queuedAt, deadline time.Time
	recovery           bool
	done               chan struct{}
	permit             *processPermit
	ctx                context.Context
}

type processPermit struct {
	child   *runtimeChild
	release func()
}

type agentProcessGate struct {
	mu                              sync.Mutex
	limit, hardCap, active, waiting int
	queue                           []*processWaiter
	users                           map[string]int
	round                           uint64
	turns                           map[string]uint64
	recoveries                      int
	pressure                        int
	warm                            []*warmSlot
	manager                         *warmManager
}

var processGate = newAgentProcessGate()

func newAgentProcessGate() *agentProcessGate {
	hardCap := maxAgentProcessLimit
	if raw := strings.TrimSpace(os.Getenv("YINGCE_AGENT_SESSION_CAP")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 1 || parsed > maxAgentProcessLimit {
			slog.Warn("invalid Agent session cap; using conservative default", "cap", defaultAgentProcessLimit)
			hardCap = defaultAgentProcessLimit
		} else {
			hardCap = parsed
		}
	}
	limit := defaultAgentProcessLimit
	if raw := strings.TrimSpace(os.Getenv("CANVAS_AGENT_MAX_PROCESSES")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil {
			limit = clampAgentProcessLimit(parsed)
		}
	}
	return &agentProcessGate{limit: min(limit, hardCap), hardCap: hardCap, users: make(map[string]int), turns: make(map[string]uint64)}
}

func clampAgentProcessLimit(value int) int {
	if value < 1 {
		return defaultAgentProcessLimit
	}
	return min(value, maxAgentProcessLimit)
}

// SetProcessLimit never interrupts an admitted request.
func SetProcessLimit(value int) (active int, limit int) {
	g := processGate
	g.mu.Lock()
	defer g.mu.Unlock()
	g.limit = min(clampAgentProcessLimit(value), g.hardCap)
	g.trimWarmLocked()
	g.dispatchLocked()
	return g.active, g.limit
}
func ProcessUsage() (active int, limit int) {
	g := processGate
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.active, g.limit
}
func ProcessHardCap() int { return processGate.hardCap }

type ProcessCapacity struct {
	Active, Limit, Queued, EffectiveLimit, WarmReady, WarmStarting int
	UnderPressure                                                  bool
}

// Capacity returns only process counts. No per-principal queue data escapes.
func Capacity() ProcessCapacity {
	g := processGate
	g.mu.Lock()
	defer g.mu.Unlock()
	out := ProcessCapacity{Active: g.active, Limit: g.limit, Queued: g.waiting, EffectiveLimit: g.effectiveLimit(), UnderPressure: g.pressure > 0}
	for _, s := range g.warm {
		if s.stopping {
			continue
		}
		if s.ready {
			out.WarmReady++
		} else {
			out.WarmStarting++
		}
	}
	return out
}

func (g *agentProcessGate) effectiveLimit() int {
	return max(1, g.limit-g.pressure)
}

// Extra model tasks cannot consume a root's turn or queue behind their parent.
func TryReserveSession() (release func(), ok bool) {
	g := processGate
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.waiting != 0 || g.active+len(g.warm) >= g.effectiveLimit() {
		return nil, false
	}
	return g.reserveLocked(""), true
}

func (g *agentProcessGate) reserveLocked(user string) func() {
	g.active++
	g.users[user]++
	return sync.OnceFunc(func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.active--
		g.users[user]--
		if g.users[user] == 0 {
			delete(g.users, user)
		}
		g.dispatchLocked()
		g.notifyWarmLocked()
	})
}

func acquireAgentProcess(ctx context.Context) (func(), error) {
	permit, err := processGate.acquire(ctx, "", "")
	if err != nil {
		return nil, err
	}
	return permit.release, nil
}

func (g *agentProcessGate) acquire(ctx context.Context, user, dir string) (*processPermit, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	deadline := QueueDeadline(ctx)
	now := time.Now()
	if !deadline.After(now) {
		return nil, &AdmissionError{Reason: "queue_timeout"}
	}
	w := &processWaiter{user: user, runtimeDir: dir, queuedAt: now, deadline: deadline, recovery: RecoveryAdmission(ctx), done: make(chan struct{}), ctx: ctx}
	g.mu.Lock()
	g.dispatchLocked()
	if g.waiting >= boundedRuntimeEnvInt("YINGCE_AGENT_MAX_QUEUE", 64, 1024) {
		g.mu.Unlock()
		return nil, &AdmissionError{Reason: "queue_full"}
	}
	if g.manager != nil {
		g.manager.dormant = false
	}
	g.queue = append(g.queue, w)
	g.waiting++
	g.dispatchLocked()
	g.mu.Unlock()

	timer := time.NewTimer(time.Until(deadline))
	defer timer.Stop()
	select {
	case <-w.done:
	case <-timer.C:
	case <-ctx.Done():
	}
	g.mu.Lock()
	if i := slices.Index(g.queue, w); i >= 0 {
		g.queue = slices.Delete(g.queue, i, i+1)
		g.waiting--
		g.dispatchLocked()
	}
	permit := w.permit
	g.mu.Unlock()
	if err := ctx.Err(); err != nil {
		if permit != nil {
			if permit.child != nil {
				permit.child.abort()
			}
			permit.release()
		}
		return nil, err
	}
	if permit == nil {
		return nil, &AdmissionError{Reason: "queue_timeout"}
	}
	return permit, nil
}

func (g *agentProcessGate) dispatchLocked() {
	now := time.Now()
	g.queue = slices.DeleteFunc(g.queue, func(w *processWaiter) bool {
		if w.ctx.Err() == nil && w.deadline.After(now) {
			return false
		}
		close(w.done)
		return true
	})
	g.waiting = len(g.queue)
	for g.waiting > 0 && g.active < g.effectiveLimit() {
		i := g.nextLocked(now)
		w := g.queue[i]
		child := g.takeReadyLocked(w.runtimeDir)
		if child == nil && g.active+len(g.warm) >= g.effectiveLimit() {
			g.retireUnusableLocked(w.runtimeDir)
			return
		}
		g.queue = slices.Delete(g.queue, i, i+1)
		g.waiting--
		if w.recovery {
			g.recoveries++
		} else {
			g.recoveries = 0
		}
		g.round++
		g.turns[w.user] = g.round
		w.permit = &processPermit{child: child, release: g.reserveLocked(w.user)}
		close(w.done)
	}
	if g.active == 0 && g.waiting == 0 {
		clear(g.turns)
		g.round = 0
		g.recoveries = 0
	} else if len(g.turns) > 2*(g.waiting+g.active) {
		// Bound scheduler metadata even when a server never becomes idle.
		keep := make(map[string]uint64, g.waiting+g.active)
		for _, w := range g.queue {
			keep[w.user] = g.turns[w.user]
		}
		for user := range g.users {
			keep[user] = g.turns[user]
		}
		g.turns = keep
	}
}

// Compare the oldest waiter per user. At half of a request's original
// remaining window, arrival order supersedes recovery preference and rotation.
func (g *agentProcessGate) nextLocked(now time.Time) int {
	seen := make(map[string]bool)
	best := 0
	for i, w := range g.queue {
		if seen[w.user] {
			continue
		}
		seen[w.user] = true
		if now.Sub(w.queuedAt)*2 >= w.deadline.Sub(w.queuedAt) {
			return i
		}
		prev := g.queue[best]
		if g.users[w.user] != g.users[prev.user] {
			if g.users[w.user] < g.users[prev.user] {
				best = i
			}
			continue
		}
		if w.recovery != prev.recovery {
			if w.recovery == (g.recoveries < 2) {
				best = i
			}
			continue
		}
		if g.turns[w.user] < g.turns[prev.user] {
			best = i
		}
	}
	return best
}
