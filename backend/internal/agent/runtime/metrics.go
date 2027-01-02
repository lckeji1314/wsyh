package runtime

import (
	"context"
	"encoding/json"
	"sync/atomic"
	"testing"
	"time"
)

// RunMetrics records durations and byte counts only. A warm process's Directory
// and Spawn values are preparation costs, not additional critical-path latency.
type RunMetrics struct {
	Queue, Bridge, Marshal, Directory, Spawn, Duration, Cleanup time.Duration
	ReadyWait                                                   time.Duration
	Warm                                                        bool
	RequestBytes                                                int
	Node                                                        json.RawMessage
}

type metricsKey struct{}
type metricsObserver func(string, RunMetrics)

var testObserver atomic.Pointer[metricsObserver]

// WithMetrics observes a single dispatch, including queue refusal and cleanup.
func WithMetrics(ctx context.Context, fn func(RunMetrics)) context.Context {
	return context.WithValue(ctx, metricsKey{}, fn)
}

// SetMetricsObserverForTest lets an isolated end-to-end test correlate the
// dispatch with its HTTP submission without adding a production metrics sink.
func SetMetricsObserverForTest(fn func(string, RunMetrics)) func() {
	if !testing.Testing() || !runtimeFlag("YINGCE_AGENT_METRICS") || fn == nil {
		return func() {}
	}
	observe := metricsObserver(fn)
	prev := testObserver.Swap(&observe)
	return func() { testObserver.CompareAndSwap(&observe, prev) }
}

// FinishMetrics is shared by the embedded and remote dispatch paths.
func FinishMetrics(ctx context.Context, id string, started time.Time, m *RunMetrics) {
	m.Duration = time.Since(started)
	if fn, ok := ctx.Value(metricsKey{}).(func(RunMetrics)); ok && fn != nil {
		fn(*m)
	}
	if observe := testObserver.Load(); observe != nil {
		(*observe)(id, *m)
	}
}
