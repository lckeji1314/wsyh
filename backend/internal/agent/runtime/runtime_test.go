package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeRuntime 用一个假的 agent-runtime.mjs 替换真实运行时，只验证 Go 侧的进程与输出处理。
func fakeRuntime(t *testing.T, script string) {
	t.Helper()
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node is not installed")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "agent-runtime.mjs"), []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CANVAS_PI_RUNTIME_DIR", dir)
	t.Setenv("YINGCE_AGENT_TEMP_DIR", filepath.Join(t.TempDir(), "runs"))
}

func TestSetProcessLimitDoesNotStopActiveWork(t *testing.T) {
	t.Cleanup(func() { SetProcessLimit(defaultAgentProcessLimit) })
	release, err := acquireAgentProcess(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	active, limit := SetProcessLimit(1)
	if active != 1 || limit != 1 {
		t.Fatalf("active=%d limit=%d, want active 1 and limit 1", active, limit)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if _, err := acquireAgentProcess(ctx); err == nil {
		t.Fatal("lowered limit still admitted another process")
	}
	release()
	SetProcessLimit(defaultAgentProcessLimit)
}

func TestProcessQueueIsBoundedAndCancellationReleasesWaiter(t *testing.T) {
	t.Setenv("YINGCE_AGENT_MAX_QUEUE", "1")
	SetProcessLimit(1)
	t.Cleanup(func() { SetProcessLimit(defaultAgentProcessLimit) })
	release, err := acquireAgentProcess(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	waited := make(chan error, 1)
	go func() {
		permit, err := acquireAgentProcess(ctx)
		if permit != nil {
			permit()
		}
		waited <- err
	}()
	deadline := time.Now().Add(time.Second)
	for {
		processGate.mu.Lock()
		waiting := processGate.waiting
		processGate.mu.Unlock()
		if waiting == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("first waiter did not enter the queue")
		}
		time.Sleep(time.Millisecond)
	}
	if permit, err := acquireAgentProcess(context.Background()); err == nil || !strings.Contains(err.Error(), "queue is full") {
		if permit != nil {
			permit()
		}
		t.Fatalf("full queue accepted another request: %v", err)
	}
	cancel()
	if err := <-waited; err != context.Canceled {
		t.Fatalf("queued cancellation returned %v", err)
	}
	processGate.mu.Lock()
	waiting := processGate.waiting
	processGate.mu.Unlock()
	if waiting != 0 {
		t.Fatalf("cancelled request leaked a queue slot: %d", waiting)
	}
}

func TestProcessDeploymentCapBoundsConfiguredConcurrency(t *testing.T) {
	t.Setenv("YINGCE_AGENT_SESSION_CAP", "2")
	t.Setenv("CANVAS_AGENT_MAX_PROCESSES", "30")
	gate := newAgentProcessGate()
	if gate.limit != 2 || gate.hardCap != 2 {
		t.Fatalf("deployment cap was ignored: limit=%d cap=%d", gate.limit, gate.hardCap)
	}
}

func noopBridge() Bridge {
	handler := func(context.Context, map[string]json.RawMessage) (any, error) { return map[string]any{"ok": true}, nil }
	return Bridge{Model: handler, Tool: handler, Event: handler}
}

// 回归：Wait 早于读完 stdout 时，大量输出后正常退出会被判成
// "read |0: file already closed"。
func TestRunDrainsStdoutBeforeWait(t *testing.T) {
	fakeRuntime(t, `
const line = JSON.stringify({ event: "progress", pad: "x".repeat(2048) }) + "\n";
for (let i = 0; i < 2000; i++) process.stdout.write(line);
process.stdout.write(JSON.stringify({ event: "settled" }) + "\n");
`)
	for i := 0; i < 5; i++ {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		err := Run(ctx, ProcessRequest{Model: map[string]any{"id": "m"}}, noopBridge())
		cancel()
		if err != nil {
			t.Fatalf("attempt %d: normal exit reported as failure: %v", i, err)
		}
	}
}

// runtime_error 之后仍要读到 EOF，并把该错误作为运行结果返回。
func TestRunReportsRuntimeErrorAfterDrainingOutput(t *testing.T) {
	fakeRuntime(t, `
process.stdout.write(JSON.stringify({ event: "runtime_error", message: "boom" }) + "\n");
const line = JSON.stringify({ event: "progress", pad: "x".repeat(2048) }) + "\n";
for (let i = 0; i < 500; i++) process.stdout.write(line);
process.exitCode = 1;
`)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	err := Run(ctx, ProcessRequest{Model: map[string]any{"id": "m"}}, noopBridge())
	if err == nil || err.Error() != "boom" {
		t.Fatalf("want runtime_error message, got %v", err)
	}
}

func TestRunRequiresSettledBeforeEOF(t *testing.T) {
	for _, script := range []string{
		`for await (const chunk of process.stdin) {}`,
		`console.log('{"event":"progress"}'); process.exitCode = 7;`,
	} {
		fakeRuntime(t, script)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		err := Run(ctx, ProcessRequest{}, noopBridge())
		cancel()
		if !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Fatalf("exit without settled: got %v", err)
		}
	}
}

func TestRemoteInterruptionKeepsBusinessErrorPrecedence(t *testing.T) {
	const lost = `{"event":"runtime_error","message":"Agent process interrupted","reason":"runtime_interrupted"}`
	const denied = `{"event":"bridge_error","message":"approval denied"}`
	if err := ReadOutput(strings.NewReader(lost)); !Interrupted(err) {
		t.Fatalf("missing interruption: %v", err)
	}
	for _, stream := range []string{denied + "\n" + lost, lost + "\n" + denied} {
		if err := ReadOutput(strings.NewReader(stream)); err == nil || Interrupted(err) || err.Error() != "approval denied" {
			t.Fatalf("lost business error: %v", err)
		}
	}
}

// 子进程只能拿到白名单环境变量，拿不到数据库连接等密钥。
func TestRunDoesNotLeakBackendEnvironment(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://secret")
	fakeRuntime(t, `
if (process.env.DATABASE_URL) {
  process.stdout.write(JSON.stringify({ event: "runtime_error", message: "leaked" }) + "\n");
  process.exitCode = 1;
} else {
  process.stdout.write(JSON.stringify({ event: "settled" }) + "\n");
}
`)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := Run(ctx, ProcessRequest{Model: map[string]any{"id": "m"}}, noopBridge()); err != nil {
		if strings.Contains(err.Error(), "leaked") {
			t.Fatal("backend environment leaked into the Agent runtime")
		}
		t.Fatal(err)
	}
}

func TestAdmissionRoundRobinDeadlineAndRecoveryBound(t *testing.T) {
	t.Setenv("YINGCE_AGENT_QUEUE_TIMEOUT_SECONDS", "60")
	g := newAgentProcessGate()
	g.limit = 1
	start := time.Now()
	contextWithPriority := WithAdmission(t.Context(), start.Add(15*time.Second), true)
	ctx := WithAdmission(contextWithPriority, start.Add(25*time.Second), true)
	if !RecoveryAdmission(ctx) || !QueueDeadline(ctx).Equal(start.Add(15*time.Second)) {
		t.Fatal("admission deadline reset")
	}
	if _, err := g.acquire(WithAdmission(t.Context(), start.Add(-time.Second), false), "late", ""); err == nil {
		t.Fatal("expired admission allowed")
	} else if reason, ok := AdmissionReason(err); !ok || reason != "queue_timeout" {
		t.Fatalf("untyped admission error: %v", err)
	}
	for _, who := range []string{"a", "a", "b", "c", "b", "a"} {
		g.queue = append(g.queue, &processWaiter{user: who, queuedAt: start, deadline: start.Add(time.Minute), ctx: t.Context(), done: make(chan struct{})})
	}
	g.waiting = len(g.queue)
	all := append([]*processWaiter(nil), g.queue...)
	g.dispatchLocked()
	for _, index := range []int{0, 2, 3, 1, 4, 5} {
		if all[index].permit == nil {
			t.Fatalf("expected waiter %d from %s to own the only slot", index, all[index].user)
		}
		all[index].permit.release()
		all[index].permit.release()
	}
	if g.active != 0 || g.waiting != 0 || len(g.turns) != 0 {
		t.Fatalf("unreleased gate: %+v", g)
	}
	g.queue = []*processWaiter{
		{user: "normal", queuedAt: start, deadline: start.Add(time.Minute)},
		{user: "recover", recovery: true, queuedAt: start, deadline: start.Add(time.Minute)},
	}
	if g.nextLocked(start) != 1 || g.nextLocked(start.Add(31*time.Second)) != 0 {
		t.Fatal("recovery did not yield to an aged request")
	}
	g.recoveries = 2
	if g.nextLocked(start) != 0 {
		t.Fatal("unbounded recovery priority")
	}
}

func TestPressureTrackerUsesAvailableMemoryAndQuota(t *testing.T) {
	var tracker pressureTracker
	at := time.Now()
	use := uint64(0)
	apply := func(free uint64, busy uint64) {
		at = at.Add(time.Second)
		use += busy
		tracker.update(pressureSample{at: at, total: 4 << 30, available: free, busy: use, cpuQuota: 2}, 8)
	}
	if tracker.available {
		t.Fatal("no observations yet")
	}
	apply(2<<30, 500)
	apply(200<<20, 0)
	apply(200<<20, 0)
	if tracker.available || tracker.adjustment(8) != 1 || tracker.adjustment(1) != 0 {
		t.Fatal("memory pressure failed to shrink admission")
	}
	apply(2<<30, 1950000)
	apply(2<<30, 1950000)
	if tracker.available || tracker.adjustment(8) != 2 {
		t.Fatal("CPU pressure failed to shrink admission")
	}
	for range 3 {
		apply(2<<30, 1000)
	}
	if !tracker.available || tracker.adjustment(8) != 1 {
		t.Fatal("recovery did not converge gradually")
	}
}

func TestOptimizationStatusUsesVerifiedLocalObservations(t *testing.T) {
	dir := t.TempDir()
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("agent-runtime.mjs", "export {}")
	t.Setenv("CANVAS_PI_RUNTIME_DIR", dir)
	t.Setenv("YINGCE_AGENT_PREWARM", "0")
	t.Setenv("YINGCE_AGENT_PREWARM_TARGET", "2")
	t.Setenv("YINGCE_AGENT_ADAPTIVE_ADMISSION", "0")
	t.Setenv("YINGCE_AGENT_SDK_BUNDLE", "0")
	if got := OptimizationStatus(); got != (RuntimeOptimization{SDKBundleState: "disabled"}) {
		t.Fatalf("unexpected defaults: %+v", got)
	}
	t.Setenv("YINGCE_AGENT_PREWARM", "1")
	t.Setenv("YINGCE_AGENT_ADAPTIVE_ADMISSION", "true")
	if OptimizationStatus().WarmTarget != 0 {
		t.Fatal("missing bootstrap must not schedule speculative children")
	}
	write("agent-bootstrap.mjs", "fixture")
	for target, want := range map[string]int{"": 1, " 1 ": 1, " 2 ": 2, "0": 0, "-1": 0, "3": 0, "1.0": 0, "01": 0, "nan": 0} {
		t.Setenv("YINGCE_AGENT_PREWARM_TARGET", target)
		if got := OptimizationStatus(); got.WarmTarget != want || !got.AdaptiveAdmission {
			t.Fatalf("target %q got %+v, expected %d", target, got, want)
		}
	}
	t.Setenv("YINGCE_AGENT_SDK_BUNDLE", "1")
	check := func(want string) {
		t.Helper()
		if got := OptimizationStatus().SDKBundleState; got != want {
			t.Fatalf("expected bundle %q, got %q", want, got)
		}
	}
	check("missing")
	write("agent-sdk.bundle.json", "{}")
	check("incomplete")
	for _, name := range []string{"agent-sdk.bundle.mjs", "agent-sdk.NOTICE.txt", "package.json", "package-lock.json", "agent-bootstrap.mjs"} {
		write(name, "fixture")
	}
	check("unknown")
	const settled = `{"event":"settled","sdkBundleState":"ready"}`
	if err := ReadOutputMetrics(strings.NewReader(settled), nil); err != nil {
		t.Fatal(err)
	}
	check("unknown") // a remote result cannot attest to local files
	child := &runtimeChild{}
	child.sdkFiles, _ = inspectSDKFiles(dir)
	if err := child.readOutput(strings.NewReader(settled)); err != nil {
		t.Fatal(err)
	}
	check("ready")
	write("agent-sdk.NOTICE.txt", "changed after verification")
	check("unknown")
	if err := child.readOutput(strings.NewReader(settled)); err != nil {
		t.Fatal(err)
	}
	check("unknown") // a stale runtime must not validate the replacement
	child.sdkFiles, _ = inspectSDKFiles(dir)
	if err := child.readOutput(strings.NewReader(`{"event":"runtime_error","sdkBundleState":"invalid"}`)); err == nil {
		t.Fatal("bundle validation failure disappeared")
	}
	check("invalid")
}

func TestStaticCompileCacheVersioning(t *testing.T) {
	t.Setenv("YINGCE_AGENT_COMPILE_CACHE", "0")
	t.Setenv("YINGCE_AGENT_SDK_BUNDLE", "0")
	dir, root := t.TempDir(), t.TempDir()
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("agent-runtime.mjs", "export {}")
	write("agent-bootstrap.mjs", "export {}")
	write("package-lock.json", "{}")
	if compileCache(dir, root) != "" {
		t.Fatal("cache enabled by default")
	}
	t.Setenv("YINGCE_AGENT_COMPILE_CACHE", "1")
	first := compileCache(dir, root)
	if first == "" || filepath.Dir(first) != filepath.Clean(root) || first != compileCache(dir, root) {
		t.Fatal("static cache missing or unstable")
	}
	write("package-lock.json", `{"v":2}`)
	second := compileCache(dir, root)
	if second == "" || second == first {
		t.Fatal("package change reused stale cache")
	}
	t.Setenv("YINGCE_AGENT_SDK_BUNDLE", "1")
	if compileCache(dir, root) != "" {
		t.Fatal("incomplete bundle shared source cache")
	}
	write("agent-sdk.bundle.mjs", "export {}")
	write("agent-sdk.bundle.json", "{}")
	bundle := compileCache(dir, root)
	if bundle == "" || bundle == second {
		t.Fatal("bundle shared source cache")
	}
	write("agent-sdk.bundle.mjs", "export const version=2;")
	if current := compileCache(dir, root); current == "" || current == bundle {
		t.Fatal("rebuilt bundle reused stale cache")
	}
}

func TestWarmProcessConsumedOnceAndReaped(t *testing.T) {
	fakeRuntime(t, "throw new Error('unexpected fallback')")
	bootstrap := `
import { readdirSync,writeFileSync } from "node:fs";
import { join } from "node:path";
const root = process.env.YINGCE_AGENT_RUN_DIR;
if (process.env.DATABASE_URL || process.env.YINGCE_AGENT_TOKEN || process.env.TEST_OWNER) throw Error("environment escaped");
if (readdirSync(root).includes("submitted")) throw Error("reuse before bind");
console.log(JSON.stringify({event:"ready",version:1,pid:process.pid}));
process.stdin.setEncoding("utf8");
let body="";
for await (const chunk of process.stdin) body+=chunk;
const req=JSON.parse(body);
if (!req.userId || req.prompt!=="界🎬".repeat(14000)) throw Error("corrupt request");
writeFileSync(join(root,"submitted"),req.userId,{flag:"wx"});
console.log(JSON.stringify({event:"settled",metrics:{pid:process.pid}}));`
	dir := os.Getenv("CANVAS_PI_RUNTIME_DIR")
	if err := os.WriteFile(filepath.Join(dir, "agent-bootstrap.mjs"), []byte(bootstrap), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("YINGCE_AGENT_PREWARM", "1")
	t.Setenv("YINGCE_AGENT_PREWARM_TARGET", "1")
	t.Setenv("YINGCE_AGENT_TOKEN", "must-not-pass")
	t.Setenv("TEST_OWNER", "must-not-pass")
	t.Setenv("YINGCE_AGENT_COMPILE_CACHE", "0")
	_, limit := ProcessUsage()
	defer SetProcessLimit(limit)
	SetProcessLimit(1)
	initial := readPressure
	tick := time.Now()
	readPressure = func() pressureSample {
		tick = tick.Add(time.Second)
		return pressureSample{at: tick, total: 8 << 30, available: 4 << 30, cpuQuota: 2}
	}
	defer func() { readPressure = initial }()
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	done := make(chan struct{})
	go func() { defer close(done); MaintainWarmProcesses(ctx) }()
	defer func() { cancel(); <-done }()
	seen := map[int]bool{}
	waitReady := func() {
		t.Helper()
		for Capacity().WarmReady != 1 {
			if ctx.Err() != nil {
				t.Fatalf("warm process not ready: %+v", Capacity())
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	for _, user := range []string{"one", "two"} {
		waitReady()
		if release, ok := TryReserveSession(); ok {
			release()
			t.Fatal("child bypassed the hard cap")
		}
		var report RunMetrics
		callCtx := WithMetrics(ctx, func(m RunMetrics) { report = m })
		if err := Run(callCtx, ProcessRequest{UserID: user, Prompt: strings.Repeat("界🎬", 14000)}, noopBridge()); err != nil {
			t.Fatal(err)
		}
		var meta struct{ PID int }
		if !report.Warm || report.RequestBytes < 65536 || json.Unmarshal(report.Node, &meta) != nil || meta.PID < 1 || seen[meta.PID] {
			t.Fatalf("incorrect or repeated process: %+v", report)
		}
		seen[meta.PID] = true
	}
	waitReady()
	cancel()
	<-done
	if usage := Capacity(); usage.Active != 0 || usage.Queued != 0 || usage.WarmReady+usage.WarmStarting != 0 {
		t.Fatalf("leaked slots: %+v", usage)
	}
	if entries, err := os.ReadDir(os.Getenv("YINGCE_AGENT_TEMP_DIR")); err != nil || len(entries) != 0 {
		t.Fatalf("leaked directory: %v %v", entries, err)
	}
}

func TestUnboundWarmTimeoutGivesSlotToColdRequest(t *testing.T) {
	fakeRuntime(t, "throw Error('unexpected dispatch')")
	dir := os.Getenv("CANVAS_PI_RUNTIME_DIR")
	if err := os.WriteFile(filepath.Join(dir, "agent-bootstrap.mjs"), []byte("setInterval(()=>{},1000)"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("YINGCE_AGENT_QUEUE_TIMEOUT_SECONDS", "2")
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	g := newAgentProcessGate()
	g.limit = 1
	m := &warmManager{dir: dir, signal: make(chan struct{}, 1)}
	g.manager = m
	slot := &warmSlot{assigned: make(chan struct{})}
	g.warm = []*warmSlot{slot}
	now := time.Now()
	w := &processWaiter{ctx: ctx, runtimeDir: dir, queuedAt: now, deadline: now.Add(7 * time.Second), done: make(chan struct{})}
	g.queue = []*processWaiter{w}
	g.waiting = 1
	g.dispatchLocked()
	if w.permit != nil {
		t.Fatal("pending warmup exceeded the process limit")
	}
	m.wg.Add(1)
	g.launch(ctx, m, slot)
	if slot.child == nil || slot.child.cmd.ProcessState == nil || !slot.stopping || m.failures != 1 || ctx.Err() != nil {
		t.Fatal("stalled child was not reaped with startup backoff")
	}
	if w.permit == nil || w.permit.child != nil || len(g.warm) != 0 || g.waiting != 0 {
		t.Fatal("unsubmitted request did not receive a cold slot")
	}
	w.permit.release()
	if _, err := os.Lstat(slot.child.dir.path); !os.IsNotExist(err) {
		t.Fatalf("stale warm directory: %v", err)
	}
}

func TestTryReserveSessionSharesRootCapacity(t *testing.T) {
	_, original := ProcessUsage()
	t.Cleanup(func() { SetProcessLimit(original) })
	_, limit := SetProcessLimit(2)
	root, err := acquireAgentProcess(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer root()
	release, ok := TryReserveSession()
	if limit == 1 {
		if ok {
			release()
			t.Fatal("reservation exceeded deployment cap")
		}
		return
	}
	if !ok {
		t.Fatal("spare session was not available")
	}
	defer release()
	if extra, ok := TryReserveSession(); ok {
		extra()
		t.Fatal("reservation bypassed limit")
	}
	if active, _ := SetProcessLimit(1); active != 2 {
		t.Fatalf("active=%d, want 2", active)
	}
	release()
	release()
	if active, _ := ProcessUsage(); active != 1 {
		t.Fatal("double release affected the parent")
	}
	if extra, ok := TryReserveSession(); ok {
		extra()
		t.Fatal("reservation after lowering the limit")
	}
	processGate.mu.Lock()
	waiting := processGate.waiting
	processGate.mu.Unlock()
	if waiting != 0 {
		t.Fatal("a child entered the root wait queue")
	}
}
