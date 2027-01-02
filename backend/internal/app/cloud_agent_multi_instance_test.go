package app

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// This opt-in suite never uses DATABASE_URL, REDIS_URL, an existing Agent or
// any real model. The parent owns every process handle and its loopback relays.
type p2FaultConfig struct {
	PG, Redis, Agent, Token, Role string
}
type p2FaultCommand struct{ Action, ID, Approval, Key string }
type p2FaultReply struct{ ID, Failure string }

func p2FaultOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func p2FaultURL(t *testing.T, raw, scheme string) *url.URL {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != scheme || u.Hostname() != "127.0.0.1" || u.Port() == "" || u.Fragment != "" {
		t.Fatal("fault fixture requires explicit, isolated loopback endpoints")
	}
	if scheme == "postgres" && (u.Path != "/wsyh_p2_fault" || u.User == nil || u.Query().Get("sslmode") != "disable") ||
		scheme == "redis" && (u.Path != "/0" || u.User == nil) {
		t.Fatal("unexpected fault fixture database")
	}
	for _, k := range strings.Split(u.RawQuery, "&") {
		if k == "" || (scheme == "postgres" && k == "sslmode=disable") {
			continue
		}
		if scheme == "postgres" && strings.HasPrefix(k, "search_path=p2_") && !strings.ContainsAny(k, "%, /") {
			continue
		}
		t.Fatal("unexpected fault fixture URL option")
	}
	return u
}

func p2FaultDB(t *testing.T, raw string) *gorm.DB {
	t.Helper()
	p2FaultURL(t, raw, "postgres")
	db, err := gorm.Open(postgres.Open(raw), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal("cannot open disposable fault database")
	}
	pool, err := db.DB()
	p2FaultOK(t, err)
	pool.SetMaxOpenConns(4)
	pool.SetMaxIdleConns(2)
	t.Cleanup(func() { _ = pool.Close() })
	return db
}

// The service process has a private control pipe. There is no fault-injection
// route on an application listener, and no remote command ever takes a PID.
func TestCloudAgentP2Process(t *testing.T) {
	if os.Getenv("WSYH_P2_FAULT_CHILD") != "1" {
		return
	}
	dec := json.NewDecoder(os.Stdin)
	var cfg p2FaultConfig
	p2FaultOK(t, dec.Decode(&cfg))
	pg := p2FaultURL(t, cfg.PG, "postgres")
	if !strings.HasPrefix(pg.Query().Get("search_path"), "p2_") {
		t.Fatal("private schema required")
	}
	p2FaultURL(t, cfg.Redis, "redis")
	p2FaultURL(t, cfg.Agent, "http")
	t.Setenv("REDIS_URL", cfg.Redis)
	t.Setenv("YINGCE_AGENT_URL", cfg.Agent)
	t.Setenv("YINGCE_AGENT_TOKEN", cfg.Token)
	t.Setenv("YINGCE_AGENT_BRIDGE_HOST", "127.0.0.1")
	t.Setenv("YINGCE_AGENT_BRIDGE_LISTEN", "127.0.0.1:0")
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	db := p2FaultDB(t, cfg.PG)
	s := New(repository.New(db), channelTestDataDir(t))
	if s.runtimeErr != nil || s.pluginRuntimeErr != nil || !s.coordinator.HasRedis() {
		t.Fatal("real fixture services required")
	}
	defer s.Close()
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = s.StopWorker(ctx)
	}()
	if cfg.Role == "worker" {
		ctx, started := s.backgroundWorkers().Start()
		if !started {
			t.Fatal("worker unavailable")
		}
		s.taskWorker().startDispatcher(ctx)
	}
	var watched <-chan struct{}
	var unwatch func()
	var revision int64
	defer func() {
		if unwatch != nil {
			unwatch()
		}
	}()
	fmt.Println("P2 ready")
	for {
		var cmd p2FaultCommand
		if err := dec.Decode(&cmd); err != nil {
			return
		}
		var err error
		reply := p2FaultReply{}
		switch cmd.Action {
		case "run":
			// Both clients derive the same valid idempotency key within this
			// fixture, independent of any stale slot left by a previous run.
			key := pg.Query().Get("search_path") + "-" + cmd.Key
			req := unboundAgentTestRequest(key)
			req.Prompt = cmd.Key
			if cmd.Key == "delegate" {
				req = agentTestRequest()
				req.IdempotencyKey = key
				req.Prompt = "delegate"
				req.Budget.MaxSteps = 4
			}
			var run *CloudAgentRun
			run, err = s.CreateCloudAgentRun("user", req, "")
			if run != nil {
				reply.ID = run.ID
			}
		case "approve":
			err = s.DecideCloudAgentApproval("user", cmd.ID, cmd.Approval, "approve", "本地验收")
		case "cancel":
			err = s.CancelCloudAgent(t.Context(), "user", cmd.ID)
		case "cross-user":
			_, err = s.CloudAgentRun("peer", cmd.ID)
			var blocked *AppError
			if errors.As(err, &blocked) && (blocked.Status == 403 || blocked.Status == 404) {
				err = nil
				reply.ID = "blocked"
			}
		case "scan":
			s.recoverCloudAgentPiRunners()
		case "start":
			s.StartAgentWorkers()
		case "watch":
			var root *CloudAgentRun
			root, err = s.CloudAgentRun("user", cmd.ID)
			if err == nil {
				if unwatch != nil {
					unwatch()
				}
				revision = root.Revision
				watched, unwatch = s.WatchCloudAgentRun("user", cmd.ID)
			}
		case "observe":
			// Wakeups can be coalesced, or describe an older commit that was
			// already seen in the initial read. Require a newer persisted row.
			deadline := time.NewTimer(20 * time.Second)
		observe:
			for {
				select {
				case <-watched:
					var root *CloudAgentRun
					root, err = s.CloudAgentRunIfChanged("user", cmd.ID, revision)
					if err != nil || (root != nil && root.Revision > revision) {
						break observe
					}
				case <-deadline.C:
					err = errors.New("no wakeup with a new revision")
					break observe
				}
			}
			deadline.Stop()
		case "pg":
			_, err = s.repo.TaskForUser("user", cmd.ID)
		case "redis":
			var acquired bool
			var release func()
			release, acquired, err = s.coordinator.Acquire(t.Context(), "fault-check", 1, time.Minute)
			if err == nil && acquired {
				release()
			} else if err == nil {
				err = errors.New("busy")
			}
		case "rollback":
			reply.ID = "transaction-start"
			err = db.Transaction(func(tx *gorm.DB) error {
				reply.ID = "transaction-begun"
				write := tx.Model(&model.CreditAccount{}).Where("user_id = ?", "user").UpdateColumn("available_microcredits", 0)
				if write.Error != nil || write.RowsAffected != 1 {
					if write.Error != nil {
						reply.ID = fmt.Sprintf("write-error %T", write.Error)
					} else {
						reply.ID = fmt.Sprintf("updated %d rows", write.RowsAffected)
					}
					return errors.New("test wallet missing")
				}
				reply.ID = "rollback-at-commit"
				return errors.New("injected rollback")
			})
		default:
			t.Fatal("unknown control message")
		}
		if err != nil {
			reply.Failure = fmt.Sprintf("%T", err)
			var appErr *AppError
			if errors.As(err, &appErr) {
				reply.Failure += fmt.Sprintf(" status=%d reason=%s", appErr.Status, appErr.Reason)
			}
		}
		raw, _ := json.Marshal(reply)
		fmt.Printf("P2 %s\n", raw)
	}
}

// Closing both sides drops established connections as well as new dial attempts.
// The actual PostgreSQL and Redis instances are never stopped by this test.
type p2FaultRelay struct {
	mu       sync.Mutex
	listener net.Listener
	target   string
	active   map[net.Conn]struct{}
	offline  bool
}

func p2Relay(t *testing.T, target *url.URL) (*p2FaultRelay, string) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	p2FaultOK(t, err)
	p := &p2FaultRelay{listener: ln, target: target.Host, active: map[net.Conn]struct{}{}}
	go func() {
		for {
			src, err := ln.Accept()
			if err != nil {
				return
			}
			go p.forward(src)
		}
	}()
	t.Cleanup(func() { _ = ln.Close(); p.cut(true) })
	proxy := *target
	proxy.Host = ln.Addr().String()
	return p, proxy.String()
}

func (p *p2FaultRelay) cut(offline bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.offline = offline
	if offline {
		for c := range p.active {
			_ = c.Close()
		}
	}
}

func (p *p2FaultRelay) forward(src net.Conn) {
	defer src.Close()
	p.mu.Lock()
	offline := p.offline
	p.mu.Unlock()
	if offline {
		return
	}
	dst, err := net.DialTimeout("tcp4", p.target, 3*time.Second)
	if err != nil {
		return
	}
	defer dst.Close()
	p.mu.Lock()
	if p.offline {
		p.mu.Unlock()
		return
	}
	p.active[src] = struct{}{}
	p.active[dst] = struct{}{}
	p.mu.Unlock()
	defer func() { p.mu.Lock(); delete(p.active, src); delete(p.active, dst); p.mu.Unlock() }()
	go func() { _, _ = io.Copy(dst, src); _ = dst.Close() }()
	_, _ = io.Copy(src, dst)
}

// Monitor only the genuine Pi children spawned by this exact, disposable
// service. SIGKILL uses that ChildProcess handle, never an external PID.
const p2NodeControl = `
import cp from "node:child_process";
import {syncBuiltinESMExports} from "node:module";
import {dirname, join} from "node:path";
import {pathToFileURL} from "node:url";
import {createInterface} from "node:readline";
const children=new Set(), spawn=cp.spawn;
cp.spawn=function(binary, args, options) {
 const child=spawn(binary,args,options);
 const runtime=process.env.YINGCE_AGENT_RUNTIME;
 if (binary===process.execPath && options.env?.YINGCE_AGENT_RUN_DIR &&
   (args.includes(runtime)||args.includes(join(dirname(runtime),"agent-bootstrap.mjs")))) {
  children.add(child);
  child.once("exit",()=>children.delete(child));
 }
 return child;
};
syncBuiltinESMExports();
const {createAgentServer}=await import(pathToFileURL(process.env.WSYH_P2_FAULT_SERVICE));
const svc=await createAgentServer({prewarm:false,adaptive:false});
await new Promise((ok,fail)=>svc.server.once("error",fail).listen(Number(process.env.PORT),"127.0.0.1",ok));
console.log("P2 "+svc.server.address().port);
for await(const line of createInterface({input:process.stdin})){
 if(line==="kill" && children.size===1) {
  const [active]=children;
  console.log("P2 "+(active.kill("SIGKILL")?"killed":"lost"));
 }else {console.log("P2 no-active-child")}
}
await svc.close();
`

type p2Child struct {
	cmd    *exec.Cmd
	in     io.WriteCloser
	lines  chan string
	exited chan struct{}
	once   sync.Once
}

func p2Launch(t *testing.T, dir string, cmd *exec.Cmd, env ...string) *p2Child {
	t.Helper()
	for _, name := range []string{"PATH", "SystemRoot", "SystemDrive", "ComSpec", "PATHEXT", "WINDIR", "CANVAS_OFFICIAL_PLUGIN_DIR", "CANVAS_PI_RUNTIME_DIR"} {
		if value := os.Getenv(name); value != "" {
			cmd.Env = append(cmd.Env, name+"="+value)
		}
	}
	cmd.Dir = dir
	cmd.Env = append(cmd.Env, "HOME="+dir, "USERPROFILE="+dir, "TMP="+dir, "TEMP="+dir, "TMPDIR="+dir, "GOMAXPROCS=2", "PI_OFFLINE=1", "AI_MODE=disabled")
	cmd.Env = append(cmd.Env, env...)
	in, err := cmd.StdinPipe()
	p2FaultOK(t, err)
	stdout, err := cmd.StdoutPipe()
	p2FaultOK(t, err)
	p := &p2Child{cmd: cmd, in: in, lines: make(chan string, 4), exited: make(chan struct{})}
	p2FaultOK(t, hideCommandWindow(cmd).Start())
	t.Cleanup(func() { p.stop(false) })
	go func() {
		defer close(p.exited)
		defer close(p.lines)
		scan := bufio.NewScanner(stdout)
		scan.Buffer(make([]byte, 4096), 4<<20)
		for scan.Scan() {
			if line, ok := strings.CutPrefix(scan.Text(), "P2 "); ok {
				p.lines <- line
			}
		}
		_ = cmd.Wait()
	}()
	return p
}

func (p *p2Child) stop(crash bool) {
	p.once.Do(func() {
		if crash {
			_ = p.cmd.Process.Kill()
		}
		_ = p.in.Close()
		select {
		case <-p.exited:
		case <-time.After(18 * time.Second):
			_ = p.cmd.Process.Kill()
			<-p.exited
		}
	})
}

func (p *p2Child) read() (string, error) {
	select {
	case s, ok := <-p.lines:
		if !ok {
			return "", errors.New("fault process exited")
		}
		return s, nil
	case <-time.After(100 * time.Second):
		return "", errors.New("fault control timed out")
	}
}

func (p *p2Child) ask(command p2FaultCommand) p2FaultReply {
	if err := json.NewEncoder(p.in).Encode(command); err != nil {
		return p2FaultReply{Failure: "pipe write"}
	}
	line, err := p.read()
	var out p2FaultReply
	if err != nil || json.Unmarshal([]byte(line), &out) != nil {
		return p2FaultReply{Failure: "pipe read"}
	}
	return out
}

func (p *p2Child) call(t *testing.T, cmd p2FaultCommand) string {
	t.Helper()
	out := p.ask(cmd)
	if out.Failure != "" {
		t.Fatalf("%s failed: %s", cmd.Action, out.Failure)
	}
	return out.ID
}

func p2Agent(t *testing.T, dir, token, port string) (*p2Child, string) {
	t.Helper()
	script := os.Getenv("WSYH_P2_FAULT_SERVICE")
	runtime := filepath.Join(os.Getenv("CANVAS_PI_RUNTIME_DIR"), "agent-runtime.mjs")
	for _, path := range []string{script, runtime} {
		if !filepath.IsAbs(path) {
			t.Fatal("isolated absolute Agent path required")
		}
		if st, err := os.Stat(path); err != nil || !st.Mode().IsRegular() {
			t.Fatal("missing Agent source")
		}
	}
	p := p2Launch(t, dir, exec.Command("node", "--input-type=module", "-e", p2NodeControl),
		"PORT="+port, "WSYH_P2_FAULT_SERVICE="+script, "YINGCE_AGENT_RUNTIME="+runtime, "YINGCE_AGENT_TOKEN="+token, "YINGCE_AGENT_TEMP_DIR="+filepath.Join(dir, "runs"),
		"MAX_CONCURRENT_SESSIONS=2", "YINGCE_AGENT_SESSION_CAP=2", "YINGCE_AGENT_ORPHAN_TTL_SECONDS=1")
	line, err := p.read()
	p2FaultOK(t, err)
	endpoint := "http://127.0.0.1:" + line
	p2FaultURL(t, endpoint, "http")
	return p, endpoint
}

func p2Backend(t *testing.T, cfg p2FaultConfig) *p2Child {
	t.Helper()
	exe, err := os.Executable()
	p2FaultOK(t, err)
	p := p2Launch(t, t.TempDir(), exec.Command(exe, "-test.run=^TestCloudAgentP2Process$", "-test.timeout=30m"), "WSYH_P2_FAULT_CHILD=1")
	p2FaultOK(t, json.NewEncoder(p.in).Encode(cfg))
	line, err := p.read()
	if err != nil || line != "ready" {
		t.Fatalf("backend %s did not start: %v", cfg.Role, err)
	}
	return p
}

// Server-observed requests are counted independently of task and order rows.
// Blocking a reply leaves an exact submission boundary for the supervising test.
type p2FaultModel struct {
	mu       sync.Mutex
	calls    int
	scenario string
	hold     chan struct{}
	roles    map[string]int
}

func (m *p2FaultModel) begin(scenario string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.scenario = scenario
	m.calls = 0
	m.roles = map[string]int{}
	m.hold = make(chan struct{})
}
func (m *p2FaultModel) count() int { m.mu.Lock(); defer m.mu.Unlock(); return m.calls }
func (m *p2FaultModel) resume() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.hold != nil {
		close(m.hold)
		m.hold = nil
	}
}
func (m *p2FaultModel) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var input struct{ Messages []map[string]any }
	if json.NewDecoder(r.Body).Decode(&input) != nil {
		http.Error(w, "bad body", 400)
		return
	}
	raw, _ := json.Marshal(input.Messages)
	messages := string(raw)
	m.mu.Lock()
	m.calls++
	action, n, hold := m.scenario, m.calls, m.hold
	role := "parent"
	if strings.Contains(messages, "delegated_plan_step") {
		role = "planner"
		if strings.Contains(messages, "整理构图约束") {
			role = "visual"
		}
	}
	m.roles[role]++
	m.mu.Unlock()
	result := map[string]any{"content": role + " 完成"}
	switch {
	case action == "receipt":
		// Backend B must subscribe before the response is lost. Only A
		// owns this run, so B cannot be awoken by its own write.
		if hold != nil {
			select {
			case <-hold:
			case <-r.Context().Done():
				return
			}
		}
		// The provider accepted the operation, then closed before returning a body.
		conn, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			_ = conn.Close()
		}
		return
	case action == "delegate" && n == 1:
		result = map[string]any{"content": "", "tool_calls": []any{map[string]any{"id": "delegate", "type": "function", "function": map[string]any{"name": "plan_update", "arguments": delegatedAnalysisPlan}}}}
	case hold != nil && (action != "delegate" || role != "parent"):
		select {
		case <-hold:
		case <-r.Context().Done():
			return
		}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": result}}})
}

// Shared PostgreSQL and Redis, separate OS processes for two Go API services,
// two independent Pi services and a killable dispatcher. No production listener.
type p2FaultCluster struct {
	db                *gorm.DB
	repo              *repository.Repository
	model             *p2FaultModel
	a, b              *p2Child
	cfgA, cfgB        p2FaultConfig
	node              *p2Child
	nodeDir, nodePort string
	pg, redis, remote *p2FaultRelay
}

func p2FaultWait(t *testing.T, label string, f func() bool) {
	t.Helper()
	until := time.Now().Add(180 * time.Second)
	for !f() {
		if time.Now().After(until) {
			t.Fatalf("timeout waiting for %s", label)
		}
		select {
		case <-t.Context().Done():
			t.Fatal(t.Context().Err())
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func (f *p2FaultCluster) wait(t *testing.T, id, status string) (*model.CloudAgentExecution, cloudAgentRuntime) {
	t.Helper()
	var run *model.CloudAgentExecution
	var state cloudAgentRuntime
	p2FaultWait(t, status, func() bool {
		var err error
		run, err = f.repo.CloudAgent("user", id)
		p2FaultOK(t, err)
		state, err = cloudAgentDecode(run)
		p2FaultOK(t, err)
		if cloudAgentRunTerminal(run.Status) && run.CleanupPending {
			f.b.call(t, p2FaultCommand{Action: "scan"})
			return false
		}
		if cloudAgentRunTerminal(run.Status) && !run.CleanupPending {
			if status != "terminal" && status != run.Status {
				t.Fatalf("run %s ended as %s instead of %s (%s)", id, run.Status, status, run.FailureMessage)
			}
			return true
		}
		return status != "terminal" && run.Status == status && !run.CleanupPending
	})
	return run, state
}

func (f *p2FaultCluster) evidence(t *testing.T, id string, expected int, allSettled bool) []model.Task {
	t.Helper()
	var tasks []model.Task
	p2FaultOK(t, f.db.Where("user_id = ? AND agent_run_id = ? AND id <> ?", "user", id, id).Order("created_at").Find(&tasks).Error)
	if n := f.model.count(); n != expected || len(tasks) != expected {
		t.Fatalf("run %s has %d accepted requests / %d tasks, expected %d", id, n, len(tasks), expected)
	}
	for _, task := range tasks {
		var orders []model.BillingOrder
		p2FaultOK(t, f.db.Where("task_id = ?", task.ID).Find(&orders).Error)
		if len(orders) != 1 || orders[0].ID != task.BillingOrderID || orders[0].UserID != "user" || orders[0].AmountMicrocredits != 100 {
			t.Fatalf("bad order count or binding for %s", task.ID)
		}
		if allSettled && (task.Status != model.TaskStatusSucceeded || orders[0].Status != model.BillingStatusSettled || orders[0].ActualAmountMicrocredits != 100) {
			t.Fatalf("unsettled result for %s task=%s billing=%s", task.ID, task.Status, orders[0].Status)
		}
	}
	return tasks
}

func p2NewFaultCluster(t *testing.T, pg, redisURL *url.URL) *p2FaultCluster {
	t.Helper()
	t.Setenv("REDIS_URL", "")
	t.Setenv("YINGCE_AGENT_URL", "")
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	base := p2FaultDB(t, pg.String())
	schema := "p2_" + strings.ToLower(rand.Text())
	p2FaultOK(t, base.Exec("CREATE SCHEMA "+schema).Error)
	t.Cleanup(func() {
		if err := base.Exec("DROP SCHEMA " + schema + " CASCADE").Error; err != nil {
			t.Error(err)
		}
	})
	q := pg.Query()
	q.Set("search_path", schema)
	pg.RawQuery = q.Encode()
	modelServer := &p2FaultModel{}
	up := httptest.NewServer(modelServer)
	t.Cleanup(up.Close)
	db := p2FaultDB(t, pg.String())
	helper, db, _, _ := creationTestServiceOnDatabase(t, db)
	p2FaultOK(t, db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"api_key": "fixture", "base_url": up.URL, "concurrency_limit": 3}).Error)
	p2FaultOK(t, db.Create(&model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: "{\"nodes\":[]}"}).Error)
	p2FaultOK(t, db.Create(&model.User{ID: "peer", Username: "peer", Role: model.UserRoleUser, Status: model.UserStatusActive}).Error)
	f := &p2FaultCluster{db: db, repo: helper.repo, model: modelServer, nodeDir: t.TempDir()}
	var endpoint string
	f.cfgA.Token, f.cfgB.Token = rand.Text()+rand.Text(), rand.Text()+rand.Text()
	f.node, endpoint = p2Agent(t, f.nodeDir, f.cfgA.Token, "0")
	nodeURL := p2FaultURL(t, endpoint, "http")
	f.nodePort = nodeURL.Port()
	f.remote, f.cfgA.Agent = p2Relay(t, nodeURL)
	_, f.cfgB.Agent = p2Agent(t, t.TempDir(), f.cfgB.Token, "0")
	f.pg, f.cfgA.PG = p2Relay(t, pg)
	f.redis, f.cfgA.Redis = p2Relay(t, redisURL)
	f.cfgB.PG, f.cfgB.Redis = f.cfgA.PG, f.cfgA.Redis
	f.a = p2Backend(t, f.cfgA)
	f.b = p2Backend(t, f.cfgB)
	t.Cleanup(modelServer.resume)
	return f
}

func (f *p2FaultCluster) worker(t *testing.T) *p2Child {
	cfg := f.cfgB
	cfg.Role = "worker"
	return p2Backend(t, cfg)
}

func (f *p2FaultCluster) awaitCalls(t *testing.T, id string, n int) {
	t.Helper()
	p2FaultWait(t, fmt.Sprintf("%d model requests", n), func() bool {
		if f.model.count() >= n {
			return true
		}
		row, err := f.repo.CloudAgent("user", id)
		p2FaultOK(t, err)
		if cloudAgentRunTerminal(row.Status) && f.model.count() < n {
			t.Fatalf("run %s ended as %s before expected downstream call %d: %s", id, row.Status, n, row.FailureMessage)
		}
		return false
	})
}

func (f *p2FaultCluster) requireRemote(t *testing.T, name string) {
	t.Helper()
	id := f.a.call(t, p2FaultCommand{Action: "run", Key: name})
	f.awaitCalls(t, id, 1)
	switch name {
	case "node-crash":
		_, err := fmt.Fprintln(f.node.in, "kill")
		p2FaultOK(t, err)
		line, err := f.node.read()
		if err != nil || line != "killed" {
			t.Fatalf("no unique owned runtime to stop: %s", line)
		}
	case "disconnect":
		f.remote.cut(true)
	case "receipt":
		f.b.call(t, p2FaultCommand{Action: "watch", ID: id})
	}
	f.model.resume()
	// No worker-only child runs the API recovery scan. A disconnected Pi
	// may leave an already accepted model step ready for another owner.
	// Drive the production scan on the other API, using its own Agent.
	if name == "receipt" {
		f.b.call(t, p2FaultCommand{Action: "observe", ID: id})
		f.wait(t, id, "failed")
	} else {
		f.resume(t, id)
	}
	if name == "disconnect" {
		f.remote.cut(false)
	}
	tasks := f.evidence(t, id, 1, name != "receipt")
	if name == "receipt" {
		attempts, err := f.repo.RouteAttempts(tasks[0].ID, tasks[0].RouteRun)
		p2FaultOK(t, err)
		if tasks[0].Status != model.TaskStatusFailed || len(attempts) != 1 || attempts[0].DispatchState != "submission_unknown" {
			t.Fatal("lost response did not retain the original unconfirmed dispatch")
		}
		d := taskExecutionDiagnostic(&tasks[0])
		if d == nil || d.SubmissionOutcome != "unknown" || d.RetryClass != "reconcile_submission" {
			t.Fatal("lost response did not require reconciliation")
		}
		p2FaultWait(t, "lost receipt billing decision", func() bool {
			order, err := f.repo.BillingOrder(tasks[0].BillingOrderID)
			p2FaultOK(t, err)
			if order.Status == model.BillingStatusRunning || order.Status == model.BillingStatusReserved {
				return false
			}
			if order.Status != model.BillingStatusUncertain || order.ActualAmountMicrocredits != 0 || order.RefundedAmountMicrocredits != 0 {
				t.Fatalf("lost receipt billing status=%s charged=%d refunded=%d", order.Status, order.ActualAmountMicrocredits, order.RefundedAmountMicrocredits)
			}
			return true
		})
		t.Log("backend B observed backend A's commit; lost receipt retained for review")
	}
	if f.b.call(t, p2FaultCommand{Action: "cross-user", ID: id}) != "blocked" {
		t.Fatal("peer received another user's run")
	}
	t.Logf("%s: one original task/order, no replay or embedded fallback", name)
}

func (f *p2FaultCluster) checkCoordination(t *testing.T, id string) {
	t.Helper()
	for _, item := range []struct {
		name string
		link *p2FaultRelay
	}{{"redis", f.redis}, {"pg", f.pg}} {
		cmd := p2FaultCommand{Action: item.name, ID: id}
		f.a.call(t, cmd)
		item.link.cut(true)
		rejected := f.b.ask(cmd)
		item.link.cut(false)
		if rejected.Failure == "" || strings.HasPrefix(rejected.Failure, "pipe") {
			t.Fatalf("%s outage did not block operation", item.name)
		}
		// Fault injection closes all established sockets, including idle
		// ones. Verify *both* clients can acquire a fresh connection before
		// injecting a distinct rollback. Only these read probes are retried.
		for _, client := range []*p2Child{f.a, f.b} {
			p2FaultWait(t, item.name+" reconnected", func() bool {
				probe := client.ask(cmd)
				if strings.HasPrefix(probe.Failure, "pipe") {
					t.Fatal(probe.Failure)
				}
				return probe.Failure == ""
			})
		}
		t.Logf("%s unavailable during fault, both clients recovered", item.name)
	}
	var balance model.CreditAccount
	p2FaultOK(t, f.db.Where("user_id = ?", "user").First(&balance).Error)
	result := f.a.ask(p2FaultCommand{Action: "rollback"})
	if result.ID != "rollback-at-commit" || result.Failure == "" || strings.HasPrefix(result.Failure, "pipe") {
		t.Fatalf("transaction did not reach the injected rollback: stage=%s err=%s", result.ID, result.Failure)
	}
	var after model.CreditAccount
	p2FaultOK(t, f.db.Where("user_id = ?", "user").First(&after).Error)
	if after.AvailableMicrocredits != balance.AvailableMicrocredits || after.ReservedMicrocredits != balance.ReservedMicrocredits || after.AvailableMicrocredits == 0 {
		t.Fatal("partial wallet update committed")
	}
	t.Log("Redis and PostgreSQL disconnected, reconnected; transaction rolled back")
}

func (f *p2FaultCluster) resume(t *testing.T, id string) {
	t.Helper()
	// The missing controller cannot release its Redis or PG leases. Allow a
	// genuine lease expiry; never shorten a timeout or edit the lease in SQL.
	next := time.Time{}
	p2FaultWait(t, "new coordinator takeover", func() bool {
		row, err := f.repo.CloudAgent("user", id)
		p2FaultOK(t, err)
		if cloudAgentRunTerminal(row.Status) {
			return true
		}
		if time.Now().After(next) {
			f.b.call(t, p2FaultCommand{Action: "scan"})
			next = time.Now().Add(3 * time.Second)
		}
		return false
	})
	f.wait(t, id, "completed")
}

func (f *p2FaultCluster) afterReservation(t *testing.T) *p2Child {
	t.Helper()
	f.model.begin("after-reservation")
	id := f.a.call(t, p2FaultCommand{Action: "run", Key: "after-reservation"})
	var task model.Task
	p2FaultWait(t, "committed reservation", func() bool {
		if err := f.db.Where("agent_run_id = ? AND status = ?", id, model.TaskStatusQueued).Take(&task).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return false
			}
			t.Fatal(err)
		}
		order, err := f.repo.BillingOrder(task.BillingOrderID)
		p2FaultOK(t, err)
		return order.Status == model.BillingStatusReserved
	})
	if f.model.count() != 0 {
		t.Fatal("provider called before worker admission")
	}
	f.a.stop(true)
	f.model.resume()
	worker := f.worker(t)
	f.resume(t, id)
	tasks := f.evidence(t, id, 1, true)
	if tasks[0].ID != task.ID || tasks[0].BillingOrderID != task.BillingOrderID {
		t.Fatal("takeover purchased a new task")
	}
	t.Log("Go crash after committed reservation: original result and order retained")
	f.a = p2Backend(t, f.cfgA)
	t.Run("storage-faults", func(t *testing.T) { f.checkCoordination(t, id) })
	return worker
}

func (f *p2FaultCluster) dualChildren(t *testing.T) {
	t.Helper()
	f.model.begin("delegate")
	id := f.a.call(t, p2FaultCommand{Action: "run", Key: "delegate"})
	_, state := f.wait(t, id, "waiting_approval")
	if state.Approval == nil || len(state.Subagents) != 0 || f.model.count() != 1 {
		t.Fatal("delegation started before approval")
	}
	approval := p2FaultCommand{Action: "approve", ID: id, Approval: state.Approval.ID}
	f.a.call(t, approval)
	f.awaitCalls(t, id, 3)
	// Replay the same confirmation through the other backend before takeover.
	f.b.call(t, approval)
	row, err := f.repo.CloudAgent("user", id)
	p2FaultOK(t, err)
	saved, err := cloudAgentDecode(row)
	p2FaultOK(t, err)
	if len(saved.Subagents) != 2 || saved.Step != 3 || len(saved.TaskIDs) != 4 {
		t.Fatal("duplicate approval changed the delegation")
	}
	for _, c := range saved.Subagents {
		task, order, err := f.repo.TaskWithBillingForUser("user", c.TaskID)
		p2FaultOK(t, err)
		if task.Status != model.TaskStatusRunning || order == nil || task.ApprovalID != approval.Approval || order.AmountMicrocredits != c.ReservedMicrocredits {
			t.Fatal("child did not retain its approved order")
		}
	}
	// Hard process exit while both workers still hold their original requests.
	f.a.stop(true)
	f.model.resume()
	f.resume(t, id)
	_, after := f.wait(t, id, "completed")
	if len(after.Subagents) != 2 || after.Step != 4 || after.hasSubagentWork() {
		t.Fatal("invalid resumed child batch")
	}
	for i, c := range after.Subagents {
		if c.TaskID != saved.Subagents[i].TaskID || c.Status != "succeeded" {
			t.Fatalf("child was lost or replaced: %s", c.ID)
		}
	}
	f.evidence(t, id, 4, true)
	f.model.mu.Lock()
	valid := f.model.roles["planner"] == 1 && f.model.roles["visual"] == 1 && f.model.roles["parent"] == 2
	f.model.mu.Unlock()
	if !valid {
		t.Fatal("repeated child analysis or parent summary")
	}
	t.Log("two approved children survived coordinator exit; 4 calls, 4 original orders, 400 microcredits")
}

func (f *p2FaultCluster) workerCrash(t *testing.T, w *p2Child) {
	t.Helper()
	f.model.begin("worker-crash")
	id := f.a.call(t, p2FaultCommand{Action: "run", Key: "worker-crash"})
	f.awaitCalls(t, id, 1)
	task := f.evidence(t, id, 1, false)[0]
	if task.Status != model.TaskStatusRunning || task.LeaseOwner == "" || task.LeaseExpiresAt == nil {
		t.Fatal("no active lease")
	}
	attempts, err := f.repo.RouteAttempts(task.ID, task.RouteRun)
	p2FaultOK(t, err)
	if len(attempts) != 1 || attempts[0].DispatchState != "submission_unknown" {
		t.Fatal("wrong dispatch boundary")
	}
	w.stop(true)
	f.model.resume()
	f.a.call(t, p2FaultCommand{Action: "start"})
	f.b.call(t, p2FaultCommand{Action: "start"})
	// The production worker lease expires naturally. Two dispatchers compete
	// to claim the same task. Neither is allowed to resubmit it upstream.
	p2FaultWait(t, "reclaimed task pending reconciliation", func() bool {
		latest, o, err := f.repo.TaskWithBillingForUser("user", task.ID)
		p2FaultOK(t, err)
		if o == nil || o.ID != task.BillingOrderID || latest.Attempts > task.Attempts+1 || f.model.count() != 1 {
			t.Fatal("duplicate task takeover")
		}
		if latest.Status != model.TaskStatusFailed || o.Status != model.BillingStatusUncertain {
			return false
		}
		d := taskExecutionDiagnostic(latest)
		if latest.Attempts != task.Attempts+1 || latest.LeaseOwner != "" || latest.LeaseExpiresAt != nil || d == nil ||
			d.SubmissionOutcome != "unknown" || d.RetryClass != "reconcile_submission" || o.ActualAmountMicrocredits != 0 || o.RefundedAmountMicrocredits != 0 {
			t.Fatal("unconfirmed result not fenced")
		}
		return true
	})
	if err := f.repo.RenewTaskLease(task.ID, task.LeaseOwner, 45*time.Second); !errors.Is(err, repository.ErrTaskLeaseLost) {
		t.Fatal("old worker renewed after takeover")
	}
	if err := f.repo.UpdateTaskProgressForLease(task.ID, task.LeaseOwner, "late", 95); !errors.Is(err, repository.ErrTaskStateConflict) {
		t.Fatalf("late write not denied: %v", err)
	}
	f.wait(t, id, "failed")
	f.evidence(t, id, 1, false)
	t.Log("killed Worker after acceptance; two dispatchers, one new claim, late owner fenced, original order uncertain")
}

func (f *p2FaultCluster) dualClient(t *testing.T) {
	t.Helper()
	f.model.begin("two-tabs")
	cmd := p2FaultCommand{Action: "run", Key: "two-tabs"}
	arrived := make(chan p2FaultReply, 2)
	for _, p := range []*p2Child{f.a, f.b} {
		go func() { arrived <- p.ask(cmd) }()
	}
	first, second := <-arrived, <-arrived
	if first.ID == "" || first.ID != second.ID || first.Failure != "" || second.Failure != "" {
		t.Fatalf("different tab receipts: %+v %+v", first, second)
	}
	f.awaitCalls(t, first.ID, 1)
	f.b.call(t, p2FaultCommand{Action: "watch", ID: first.ID})
	f.model.resume()
	f.b.call(t, p2FaultCommand{Action: "observe", ID: first.ID})
	f.wait(t, first.ID, "completed")
	f.evidence(t, first.ID, 1, true)
	f.model.begin("cancel-race")
	id := f.a.call(t, p2FaultCommand{Action: "run", Key: "cancel-race"})
	f.awaitCalls(t, id, 1)
	cancel := p2FaultCommand{Action: "cancel", ID: id}
	go func() { arrived <- f.b.ask(cancel) }()
	f.model.resume()
	if result := <-arrived; result.Failure != "" {
		t.Fatalf("cancellation failed: %v", result)
	}
	f.a.call(t, cancel)
	run, st := f.wait(t, id, "terminal")
	if run.Status != "cancelled" && run.Status != "completed" {
		t.Fatalf("cancellation race ended in %s", run.Status)
	}
	count := 0
	for _, e := range st.Events {
		if e.Type == "run_cancelled" {
			count++
		}
	}
	if run.Status == "cancelled" && count != 1 || run.Status == "completed" && count != 0 {
		t.Fatalf("cancellation events = %d", count)
	}
	f.evidence(t, id, 1, false)
	t.Log("two devices returned same run, second instance observed revision, cancel/complete used one order")
}

func TestCloudAgentP2FaultMatrix(t *testing.T) {
	pg, redisURL := os.Getenv("WSYH_P2_FAULT_PG"), os.Getenv("WSYH_P2_FAULT_REDIS")
	if pg == "" || redisURL == "" {
		t.Skip("requires isolated WSYH_P2_FAULT_PG and WSYH_P2_FAULT_REDIS")
	}
	f := p2NewFaultCluster(t, p2FaultURL(t, pg, "postgres"), p2FaultURL(t, redisURL, "redis"))
	worker := f.afterReservation(t)
	for _, name := range []string{"node-crash", "disconnect", "receipt"} {
		t.Run(name, func(t *testing.T) {
			f.model.begin(name)
			defer f.model.resume()
			defer f.remote.cut(false)
			f.requireRemote(t, name)
		})
		if name == "disconnect" {
			f.node.stop(false)
			f.node, _ = p2Agent(t, f.nodeDir, f.cfgA.Token, f.nodePort)
		}
	}
	t.Run("children", func(t *testing.T) {
		defer f.model.resume()
		f.dualChildren(t)
	})
	f.a.stop(false)
	f.a = p2Backend(t, f.cfgA)
	t.Run("worker", func(t *testing.T) {
		defer f.model.resume()
		f.workerCrash(t, worker)
	})
	t.Run("tabs", func(t *testing.T) {
		defer f.model.resume()
		f.dualClient(t)
	})
	t.Run("ledger", f.verifyLedger)
}

// Reconcile all scenarios again after the final takeover. A duplicate charge
// arriving late must fail even if the original test had already finished.
func (f *p2FaultCluster) verifyLedger(t *testing.T) {
	t.Helper()
	p2FaultWait(t, "all orders durable", func() bool {
		var orders []model.BillingOrder
		p2FaultOK(t, f.db.Find(&orders).Error)
		if len(orders) != 11 {
			t.Fatalf("expected one order for each of 11 distinct operations, got %d", len(orders))
		}
		var spent, held int64
		for _, order := range orders {
			if order.UserID != "user" {
				t.Fatal("a foreign user was charged")
			}
			switch order.Status {
			case model.BillingStatusReserved, model.BillingStatusRunning:
				return false
			case model.BillingStatusSettled:
				spent += order.ActualAmountMicrocredits
			case model.BillingStatusRefunded:
				if order.RefundedAmountMicrocredits != order.AmountMicrocredits {
					t.Fatal("partial refund of fixed quote")
				}
			case model.BillingStatusUncertain:
				held += order.AmountMicrocredits
			default:
				t.Fatalf("unexpected order state: %s", order.Status)
			}
			var n int64
			p2FaultOK(t, f.db.Model(&model.CreditLedgerEntry{}).Where("billing_order_id = ? AND type = ?", order.ID, model.CreditLedgerConsume).Count(&n).Error)
			if n > 1 || (n == 1) != (order.Status == model.BillingStatusSettled) {
				t.Fatalf("unexpected settlement count %d for %s", n, order.Status)
			}
		}
		var account model.CreditAccount
		p2FaultOK(t, f.db.Where("user_id = ?", "user").First(&account).Error)
		if account.AvailableMicrocredits != 10000-spent-held || account.ReservedMicrocredits != held {
			t.Fatalf("wallet mismatch: spent=%d held=%d available=%d", spent, held, account.AvailableMicrocredits)
		}
		t.Logf("orders=%d settled=%d held-for-review=%d duplicate-settlements=0", len(orders), spent, held)
		return true
	})
}

func TestCloudAgentP2MediaRestart(t *testing.T) {
	checkFaultMedia(t)
}

// Crash boundary: provider output, resource and settlement are durable, but
// the original waiter never wrote to the canvas. Recovery gets no new model.
func checkFaultMedia(t *testing.T) {
	t.Setenv("REDIS_URL", "")
	t.Setenv("YINGCE_AGENT_URL", "")
	for _, mode := range []string{"image", "video", "locked-image"} {
		t.Run(mode, func(t *testing.T) {
			fixture := agentPixelImageFixture
			if mode == "video" {
				requireFFmpegTools(t)
				fixture = agentMediaFixture
			}
			s, db, args := fixture(t)
			s.closeApprovedCloudAgentMediaWaiters()
			run, _ := agentMediaRun(t, s, args, "request_approval")
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			check(s.advanceCloudAgentByID("user", run.ID))
			approveAgentMediaDraft(t, s, run.ID)
			run, state := agentInterjectionState(t, s, run.ID)
			task, err := s.repo.TaskForUser("user", state.MediaTaskID)
			check(err)
			if task.Status != model.TaskStatusQueued || task.AgentRunID != run.ID || task.BillingOrderID == "" {
				t.Fatal("missing original approved media order")
			}
			const key = "resource:fault-output"
			if mode == "video" {
				path := s.resourceObjectPath("user/fault-output.mp4")
				check(os.MkdirAll(filepath.Dir(path), 0700))
				cmd := hideCommandWindow(exec.CommandContext(t.Context(), "ffmpeg", "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "color=red:s=90x160:d=12:r=5", "-threads", "1", "-pix_fmt", "yuv420p", path))
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("video fixture: %v %s", err, out)
				}
				info, err := os.Stat(path)
				check(err)
				check(db.Create(&model.Resource{ID: "fault-output", UserID: "user", Kind: "video", Provider: "local", Status: model.ResourceStatusReady, ObjectKey: "user/fault-output.mp4", MimeType: "video/mp4", Size: info.Size()}).Error)
				task.ResultJSON = `{"mode":"video","video":{"storageKey":"resource:fault-output"}}`
			} else {
				textModelTestResource(t, s, db, "fault-output", textModelTestNoisyPNG(t, 1424, 800, false))
				check(db.Model(&model.Resource{}).Where("id = ?", "fault-output").Updates(map[string]any{"width": 1424, "height": 800}).Error)
				task.ResultJSON = `{"mode":"image","images":[{"storageKey":"resource:fault-output"}]}`
			}
			check(s.repo.MarkBillingRunning(task.BillingOrderID))
			task.Status = model.TaskStatusSucceeded
			check(s.repo.SaveTaskCompletion(task, model.TaskStatusQueued, nil))
			check(s.repo.SettleBillingOrder(task.BillingOrderID, "local-media"))
			count := func() [2]int64 {
				t.Helper()
				var n [2]int64
				check(db.Model(&model.Task{}).Where("user_id = ?", "user").Count(&n[0]).Error)
				check(db.Model(&model.BillingOrder{}).Where("user_id = ?", "user").Count(&n[1]).Error)
				return n
			}
			before := count()
			original, err := s.repo.BillingOrder(task.BillingOrderID)
			check(err)
			if original.Status != model.BillingStatusSettled || original.ActualAmountMicrocredits <= 0 {
				t.Fatal("missing settled order before recovery")
			}
			project, err := s.repo.CanvasProjectForUser("user", run.CanvasID)
			check(err)
			doc, err := creationDocument(project.PayloadJSON)
			check(err)
			meta := cloudAgentLayoutNodesByID(doc)[args.NodeID]["metadata"].(map[string]any)
			if meta["taskId"] != task.ID || meta["storageKey"] == key {
				t.Fatal("waiter did not stop before writeback")
			}
			if mode == "locked-image" {
				meta["locked"], meta["storageKey"], meta["status"] = true, "resource:ref-one", "success"
				raw, err := json.Marshal(doc)
				check(err)
				check(db.Model(project).Updates(map[string]any{"payload_json": string(raw), "revision": project.Revision + 1}).Error)
			}
			fresh := New(s.repo, s.dataDir)
			defer fresh.Close()
			fresh.disablePiRuntime = true
			check(fresh.settleCloudAgentMedia("user", run.ID))
			latest, after := agentInterjectionState(t, fresh, run.ID)
			if after.MediaTaskID != "" || after.Delivery == nil || len(after.Delivery.Items) != 1 || after.Delivery.Items[0].TaskID != task.ID {
				t.Fatalf("incomplete recovery: %+v", after.Delivery)
			}
			check(fresh.settleCloudAgentMedia("user", run.ID))
			replayed, _ := agentInterjectionState(t, fresh, run.ID)
			retained, order, err := fresh.repo.TaskWithBillingForUser("user", task.ID)
			check(err)
			if latest.Revision != replayed.Revision || before != count() || retained.ResultJSON != task.ResultJSON || order == nil || order.ID != original.ID || order.Status != original.Status || order.ActualAmountMicrocredits != original.ActualAmountMicrocredits {
				t.Fatal("replay changed the task, receipt or settlement")
			}
			stored, err := fresh.repo.CanvasProjectForUser("user", run.CanvasID)
			check(err)
			doc, err = creationDocument(stored.PayloadJSON)
			check(err)
			meta = cloudAgentLayoutNodesByID(doc)[args.NodeID]["metadata"].(map[string]any)
			if mode == "locked-image" {
				if meta["locked"] != true || meta["storageKey"] != "resource:ref-one" || after.Delivery.Status == "verified" {
					t.Fatal("recovery replaced the user's chosen image")
				}
			} else if after.Delivery.Status != "verified" || meta["storageKey"] != key || meta["status"] != "success" || meta["taskId"] != task.ID {
				t.Fatalf("original asset not restored: %+v", after.Delivery)
			}
		})
	}
}
