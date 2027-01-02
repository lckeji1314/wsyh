package runtime

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

func runtimeFlag(name string) bool {
	value := strings.ToLower(strings.TrimSpace(os.Getenv(name)))
	return value == "1" || value == "true"
}

// The target is an upper bound on unassigned processes. The same spelling
// is accepted by the independent Node service. A typo must not opt into two.
func configuredWarmTarget(dir string) int {
	if !runtimeFlag("YINGCE_AGENT_PREWARM") || dir == "" {
		return 0
	}
	if info, err := os.Stat(filepath.Join(dir, "agent-bootstrap.mjs")); err != nil || !info.Mode().IsRegular() {
		return 0
	}
	switch strings.TrimSpace(os.Getenv("YINGCE_AGENT_PREWARM_TARGET")) {
	case "", "1":
		return 1
	case "2":
		return 2
	default:
		return 0
	}
}

type runtimeChild struct {
	cmd      *exec.Cmd
	sdkFiles runtimeFiles
	stdin    io.WriteCloser
	dir      *runDirectory
	ready    chan struct{}
	done     chan struct{}
	err      error
	metrics  RunMetrics
}

type runtimeFiles struct {
	dir    string
	size   [7]int64
	mtime  [7]int64
	bundle bool
}

// A one-entry memo is enough for the one installed runtime. Node also
// validates each cached module against its own source and engine.
var cacheVersion struct {
	sync.Mutex
	files runtimeFiles
	key   string
}

func compileCacheVersion(dir string) string {
	names := []string{"package-lock.json", "agent-runtime.mjs", "agent-bootstrap.mjs"}
	files := runtimeFiles{dir: dir, bundle: runtimeFlag("YINGCE_AGENT_SDK_BUNDLE")}
	if files.bundle {
		names = append(names, "agent-sdk.bundle.mjs", "agent-sdk.bundle.json")
	}
	for i, name := range names {
		info, err := os.Lstat(filepath.Join(dir, name))
		if err != nil || !info.Mode().IsRegular() {
			return ""
		}
		files.size[i] = info.Size()
		files.mtime[i] = info.ModTime().UnixNano()
	}
	cacheVersion.Lock()
	defer cacheVersion.Unlock()
	if cacheVersion.files == files {
		return cacheVersion.key
	}
	h := sha256.New()
	fmt.Fprintf(h, "%s/%s/%s\x00", runtime.GOOS, runtime.GOARCH, dir)
	for i, name := range names {
		f, err := os.Open(filepath.Join(dir, name))
		if err != nil {
			return ""
		}
		fmt.Fprintf(h, "%s:%d\x00", name, files.size[i])
		n, err := io.Copy(h, f)
		_ = f.Close()
		if err != nil || n != files.size[i] {
			return ""
		}
	}
	cacheVersion.files = files
	cacheVersion.key = hex.EncodeToString(h.Sum(nil)[:16])
	return cacheVersion.key
}

// Only the installed static dependency tree is eligible for V8 compilation
// caching. Node partitions caches by engine version as well. Invalid roots or
// a missing package lock disable caching, never weaken the run's private ACL.
func compileCache(dir, root string) string {
	if !runtimeFlag("YINGCE_AGENT_COMPILE_CACHE") {
		return ""
	}
	version := compileCacheVersion(dir)
	if version == "" {
		return ""
	}
	path := filepath.Join(root, "compile-cache-"+version)
	if ensureRunRoot(path) != nil {
		return ""
	}
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || !privateRunPath(path, info) {
		return ""
	}
	return path
}

func nodeEnv(dir, path string, warm bool) []string {
	env := []string{"PATH=" + os.Getenv("PATH"), "NODE_ENV=production", "PI_OFFLINE=1",
		"YINGCE_AGENT_RUN_DIR=" + path, "HOME=" + path, "TMPDIR=" + path}
	if runtime.GOOS == "windows" {
		env = append(env, "YINGCE_AGENT_WINDOWS_PARENT="+strconv.Itoa(os.Getpid()), "USERPROFILE="+path, "TEMP="+path, "TMP="+path)
	}
	if warm {
		env = append(env, "YINGCE_AGENT_PREWARM=1")
	}
	if runtimeFlag("YINGCE_AGENT_METRICS") {
		env = append(env, "YINGCE_AGENT_METRICS=1")
	}
	if runtimeFlag("YINGCE_AGENT_SDK_BUNDLE") {
		env = append(env, "YINGCE_AGENT_SDK_BUNDLE=1")
	}
	if os.Getenv("YINGCE_AGENT_MODEL_RUNTIME") == "memory" {
		env = append(env, "YINGCE_AGENT_MODEL_RUNTIME=memory")
	}
	if cache := compileCache(dir, filepath.Dir(path)); cache != "" {
		env = append(env, "NODE_COMPILE_CACHE="+cache)
	}
	return env
}

// A child has exactly one owner, one private directory and one stdin payload.
// It is never returned to the ready set, including after a failed handoff.
func startRuntimeChild(dir string, warm bool) (*runtimeChild, error) {
	script := filepath.Join(dir, "agent-runtime.mjs")
	entry := filepath.Join(dir, "agent-bootstrap.mjs")
	if info, err := os.Stat(entry); err == nil && info.Mode().IsRegular() {
		script = entry
	} else if warm {
		return nil, errors.New("Agent bootstrap unavailable")
	}
	started := time.Now()
	d, err := createRunDirectory()
	if err != nil {
		return nil, fmt.Errorf("create Agent runtime directory: %w", err)
	}
	c := &runtimeChild{dir: d, ready: make(chan struct{}), done: make(chan struct{})}
	if runtimeFlag("YINGCE_AGENT_SDK_BUNDLE") {
		c.sdkFiles, _ = inspectSDKFiles(dir)
	}
	c.metrics.Directory = time.Since(started)
	c.metrics.Warm = warm
	started = time.Now()
	cmd := exec.Command("node", "--max-old-space-size="+nodeMemoryMB(), script)
	cmd.Dir = dir
	cmd.Env = nodeEnv(dir, d.path, warm)
	cmd.Stderr = os.Stderr
	cmd.WaitDelay = 5 * time.Second
	c.cmd = cmd
	c.stdin, err = cmd.StdinPipe()
	if err != nil {
		d.cleanup()
		return nil, fmt.Errorf("open Agent runtime input: %w", err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		_ = c.stdin.Close()
		d.cleanup()
		return nil, fmt.Errorf("open Agent runtime output: %w", err)
	}
	if err = cmd.Start(); err != nil {
		_ = out.Close()
		_ = c.stdin.Close()
		d.cleanup()
		return nil, fmt.Errorf("start Agent runtime: %w", err)
	}
	if err = d.childStarted(cmd.Process.Pid); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		d.cleanup()
		return nil, fmt.Errorf("record Agent runtime owner: %w", err)
	}
	c.metrics.Spawn = time.Since(started)
	go c.observe(out)
	return c, nil
}

func (c *runtimeChild) readOutput(out io.Reader) error {
	if !c.metrics.Warm {
		return readOutput(out, &c.metrics, c.observeBundle)
	}
	started := time.Now()
	reader := bufio.NewReaderSize(out, 8192)
	line, err := reader.ReadSlice('\n')
	if err != nil {
		return fmt.Errorf("Agent warm startup: %w", err)
	}
	var ready struct {
		Event          string
		Version, PID   int
		SDKBundleState string `json:"sdkBundleState"`
	}
	if json.Unmarshal(line, &ready) != nil {
		return errors.New("invalid Agent warm handshake")
	}
	if ready.Event == "runtime_error" && ready.SDKBundleState == "invalid" {
		c.observeBundle("invalid")
	}
	if ready.Event != "ready" || ready.Version != 1 || ready.PID != c.cmd.Process.Pid {
		return errors.New("invalid Agent warm handshake")
	}
	c.observeBundle(ready.SDKBundleState)
	c.metrics.ReadyWait = time.Since(started)
	close(c.ready)
	return readOutput(reader, &c.metrics, c.observeBundle)
}

func (c *runtimeChild) observe(out io.Reader) {
	defer close(c.done)
	// Drain before Wait. The child may have sent an error followed by more output.
	lineErr := c.readOutput(out)
	if lineErr != nil {
		_ = c.cmd.Process.Kill()
	}
	waitErr := c.cmd.Wait()
	switch {
	case errors.Is(lineErr, io.ErrUnexpectedEOF) && waitErr != nil:
		c.err = errors.Join(lineErr, waitErr)
	case lineErr != nil:
		c.err = lineErr
	case waitErr != nil:
		c.err = fmt.Errorf("agent runtime exited: %w", waitErr)
	}
	started := time.Now()
	c.dir.cleanup()
	c.metrics.Cleanup = time.Since(started)
}

func (c *runtimeChild) kill() {
	select {
	case <-c.done:
		return
	default:
		_ = c.cmd.Process.Kill()
	}
}

func (c *runtimeChild) abort() {
	c.kill()
	<-c.done
}

func (c *runtimeChild) execute(ctx context.Context, payload []byte, m *RunMetrics) error {
	if err := ctx.Err(); err != nil {
		c.abort()
		return err
	}
	stop := context.AfterFunc(ctx, c.kill)
	defer stop()
	_, err := io.Copy(c.stdin, bytes.NewReader(payload))
	inputErr := errors.Join(err, c.stdin.Close())
	<-c.done
	m.Spawn, m.Directory, m.Warm = c.metrics.Spawn, c.metrics.Directory, c.metrics.Warm
	m.ReadyWait, m.Node, m.Cleanup = c.metrics.ReadyWait, c.metrics.Node, c.metrics.Cleanup
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if c.err != nil {
		return c.err
	}
	if inputErr != nil {
		return fmt.Errorf("write Agent runtime input: %w", inputErr)
	}
	return nil
}

type warmManager struct {
	dormant    bool
	signal     chan struct{}
	wg         sync.WaitGroup
	dir        string
	target     int
	idle       time.Duration
	retryAfter time.Time
	failures   int
}

type warmSlot struct {
	child     *runtimeChild
	assigned  chan struct{}
	stopping  bool
	ready     bool
	startedAt time.Time
}

// MaintainWarmProcesses is run once by the server's worker context. All
// preparation is opt-in and disabled on unknown host pressure. On shutdown,
// assigned children follow their own run contexts, idle children are joined.
func MaintainWarmProcesses(ctx context.Context) {
	dir, _ := RuntimeDir()
	target := configuredWarmTarget(dir)
	adaptive := runtimeFlag("YINGCE_AGENT_ADAPTIVE_ADMISSION")
	if target == 0 && !adaptive {
		return
	}
	g := processGate
	m := &warmManager{signal: make(chan struct{}, 1), idle: time.Duration(boundedRuntimeEnvInt("YINGCE_AGENT_PREWARM_IDLE_SECONDS", 90, 180)) * time.Second}
	if target > 0 {
		m.dir, m.target = dir, target
	}
	g.mu.Lock()
	if g.manager != nil {
		g.mu.Unlock()
		return
	}
	g.manager = m
	g.mu.Unlock()
	defer g.shutdown(m)
	timer := time.NewTicker(time.Second)
	defer timer.Stop()
	var pressure pressureTracker
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			pressure.observe(g)
		case <-m.signal:
		}
		g.mu.Lock()
		if adaptive {
			g.pressure = pressure.adjustment(g.limit)
			g.trimWarmLocked()
			g.dispatchLocked()
		}
		g.maintainLocked(ctx, m, pressure.available)
		g.mu.Unlock()
	}
}

func (g *agentProcessGate) shutdown(m *warmManager) {
	g.mu.Lock()
	for _, s := range g.warm {
		g.stopSlotLocked(s)
	}
	g.mu.Unlock()
	m.wg.Wait()
	g.mu.Lock()
	g.manager = nil
	g.pressure = 0
	g.dispatchLocked()
	g.mu.Unlock()
}

func (g *agentProcessGate) notifyWarmLocked() {
	if g.manager != nil {
		select {
		case g.manager.signal <- struct{}{}:
		default:
		}
	}
}

func (g *agentProcessGate) maintainLocked(ctx context.Context, m *warmManager, available bool) {
	now := time.Now()
	for _, s := range g.warm {
		if s.ready && now.Sub(s.startedAt) > m.idle && g.active == 0 && g.waiting == 0 {
			// Do not continuously pay for cold starts on an idle server.
			m.dormant = true
		}
		if !available || (s.ready && now.Sub(s.startedAt) > m.idle) {
			g.stopSlotLocked(s)
		}
	}
	if m.dormant || !available || m.target <= len(g.warm) || ctx.Err() != nil || g.waiting > 0 || g.active+len(g.warm) >= g.effectiveLimit() || now.Before(m.retryAfter) {
		return
	}
	for _, s := range g.warm {
		if !s.ready {
			return
		}
	}
	slot := &warmSlot{assigned: make(chan struct{}), startedAt: now}
	g.warm = append(g.warm, slot)
	m.wg.Add(1)
	go g.launch(ctx, m, slot)
}

func (g *agentProcessGate) launch(ctx context.Context, m *warmManager, s *warmSlot) {
	defer m.wg.Done()
	c, err := startRuntimeChild(m.dir, true)
	g.mu.Lock()
	if err != nil {
		g.discardSlotLocked(m, s, true)
		g.mu.Unlock()
		return
	}
	s.child = c
	if s.stopping || ctx.Err() != nil {
		g.stopSlotLocked(s)
	}
	g.mu.Unlock()
	// A stalled speculative child must not monopolize a single deployment
	// slot through the entire normal queue window. This timer never applies
	// to an assigned run or retries a request after dispatch.
	queueSeconds := boundedRuntimeEnvInt("YINGCE_AGENT_QUEUE_TIMEOUT_SECONDS", 60, 600)
	startup := time.NewTimer(min(30*time.Second, time.Duration(queueSeconds)*time.Second/2))
	defer startup.Stop()
	select {
	case <-c.ready:
		g.mu.Lock()
		if !s.stopping && ctx.Err() == nil {
			s.ready = true
			s.startedAt = time.Now()
			g.dispatchLocked()
		}
		g.mu.Unlock()
	case <-ctx.Done():
	case <-startup.C:
	case <-c.done:
	}
	select {
	case <-s.assigned:
		return
	default:
	}
	if s.ready {
		select {
		case <-s.assigned:
			return
		case <-c.done:
		case <-ctx.Done():
		}
	}
	g.mu.Lock()
	if slices.Index(g.warm, s) >= 0 {
		failed := !s.stopping && ctx.Err() == nil
		g.stopSlotLocked(s)
		g.mu.Unlock()
		<-c.done
		g.mu.Lock()
		g.discardSlotLocked(m, s, failed)
	}
	g.mu.Unlock()
}

func (g *agentProcessGate) discardSlotLocked(m *warmManager, s *warmSlot, failed bool) {
	i := slices.Index(g.warm, s)
	if i < 0 {
		return
	}
	g.warm = append(g.warm[:i], g.warm[i+1:]...)
	if failed {
		m.failures = min(m.failures+1, 6)
		m.retryAfter = time.Now().Add(time.Second << m.failures)
	}
	g.dispatchLocked()
}

func (g *agentProcessGate) stopSlotLocked(s *warmSlot) {
	s.stopping = true
	if s.child != nil {
		s.child.kill()
	}
}
func (g *agentProcessGate) trimWarmLocked() {
	excess := g.active + len(g.warm) - g.effectiveLimit()
	for _, s := range g.warm {
		if excess <= 0 {
			break
		}
		g.stopSlotLocked(s)
		excess--
	}
}
func (g *agentProcessGate) retireUnusableLocked(dir string) {
	if g.manager == nil || (dir != "" && dir == g.manager.dir) {
		return
	}
	for _, s := range g.warm {
		if !s.stopping {
			g.stopSlotLocked(s)
			return
		}
	}
}

func (g *agentProcessGate) takeReadyLocked(dir string) *runtimeChild {
	if g.manager == nil || dir == "" || dir != g.manager.dir {
		return nil
	}
	for i, s := range g.warm {
		if s.stopping || !s.ready {
			continue
		}
		select {
		case <-s.child.done:
			continue
		default:
		}
		g.warm = append(g.warm[:i], g.warm[i+1:]...)
		close(s.assigned)
		g.manager.failures = 0
		g.notifyWarmLocked()
		return s.child
	}
	return nil
}
