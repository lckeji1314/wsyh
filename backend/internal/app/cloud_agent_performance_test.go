package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"yingce/backend/internal/agentcontext"
	"yingce/backend/internal/database"
	"yingce/backend/internal/model"
)

// Opt in with WSYH_AGENT_PERF_SAMPLES=5 and optionally WSYH_AGENT_PERF_WORKFLOWS=1.
// Keep this fixture portable to the frozen pre-optimization source tree. The
// platform setup (schema, protocol loading, fixture population) is excluded.
// No output contains conversation text, credentials, task IDs or SQL values.
func TestCloudAgentPerformance(t *testing.T) {
	count := func(key string) int {
		raw := os.Getenv(key)
		if raw == "" {
			return 0
		}
		n, err := strconv.Atoi(raw)
		if err != nil || n < 0 || n > 10000 {
			t.Fatalf("invalid %s", key)
		}
		return n
	}
	samples, workflows := count("WSYH_AGENT_PERF_SAMPLES"), count("WSYH_AGENT_PERF_WORKFLOWS")
	if samples+workflows == 0 {
		t.Skip("opt-in isolated Agent performance samples")
	}
	t.Setenv("REDIS_URL", "")
	t.Setenv("YINGCE_AGENT_URL", "")
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	if samples > 0 {
		t.Run("History", func(t *testing.T) { performanceHistory(t, samples) })
		t.Run("Canvas", func(t *testing.T) { performanceCanvas(t, samples) })
		t.Run("Memory", func(t *testing.T) { performanceMemory(t, samples) })
	}
	if workflows > 0 {
		for _, kind := range []string{"Compaction", "Vision", "Approval", "ParallelChildren"} {
			t.Run(kind, func(t *testing.T) {
				var rows []agentPerfSample
				for i := range workflows {
					if !t.Run(strconv.Itoa(i), func(t *testing.T) {
						rows = append(rows, performanceWorkflow(t, kind))
					}) {
						return
					}
				}
				reportAgentPerf(t, kind, rows)
			})
		}
	}
}

// Count ORM statements, including Exec/Raw. Never call the SQL formatting
// closure, which would include parameter values and distort JSON measurements.
type agentPerfSQL struct {
	logger.Interface
	n atomic.Int64
}

func (l *agentPerfSQL) Trace(context.Context, time.Time, func() (string, int64), error) { l.n.Add(1) }

func performanceDatabase(t *testing.T, db *gorm.DB) *agentPerfSQL {
	t.Helper()
	if db.Dialector.Name() != "sqlite" {
		t.Fatal("performance fixtures require a private SQLite database")
	}
	if err := database.ConfigurePool(db); err != nil {
		t.Fatal(err)
	}
	l := &agentPerfSQL{Interface: db.Logger}
	db.Config.Logger = l
	return l
}

type agentPerfSample struct {
	WallUS                 int64
	SQL                    int64
	OutputBytes            int
	JSONLStoredBytes       int
	EstimatedContentTokens int
	LocalRequests          int
	RequestBodyBytes       int64
	LocalHandlerUS         int64
	UsageKnown             bool
	InputTokens            int64
	OutputTokens           int64
	SettledMicrocredits    int64
}

func (l *agentPerfSQL) start() func(*agentPerfSample) {
	initial, start := l.n.Load(), time.Now()
	return func(v *agentPerfSample) { v.WallUS = time.Since(start).Microseconds(); v.SQL = l.n.Load() - initial }
}

func reportAgentPerf(t *testing.T, name string, rows []agentPerfSample) {
	t.Helper()
	durations := make([]int64, 0, len(rows))
	var queries int64
	for _, x := range rows {
		durations = append(durations, x.WallUS)
		queries += x.SQL
	}
	slices.Sort(durations)
	n := len(durations)
	if n == 0 || queries == 0 {
		t.Fatal("no completed SQL observations")
	}
	pct := func(p, minSamples int) any {
		if n < minSamples {
			return nil
		}
		return durations[(p*n-1)/100]
	}
	summary := map[string]any{"case": name, "n": n, "median_us": pct(50, 1), "p95_us": pct(95, 200), "p99_us": pct(99, 1000), "max_us": durations[n-1], "mean_sql": float64(queries) / float64(n)}
	raw, err := json.Marshal(summary)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("AGENT_PERF %s", raw)
	for _, x := range rows {
		details, _ := json.Marshal(x)
		t.Logf("AGENT_SAMPLE %s %s", name, details)
	}
}

func performanceRead(t *testing.T, meter *agentPerfSQL, name string, n int, read func() agentPerfSample) {
	t.Helper()
	rows := make([]agentPerfSample, 0, n)
	for range n {
		stop := meter.start()
		v := read()
		stop(&v)
		rows = append(rows, v)
	}
	reportAgentPerf(t, name, rows)
}

func perfJSON(t *testing.T, x any) string {
	t.Helper()
	body, err := json.Marshal(x)
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}

func performanceHistory(t *testing.T, n int) {
	s, db, _, _ := creationTestService(t)
	meter := performanceDatabase(t, db)
	req := agentTestRequest()
	canvas := &model.CanvasProject{ID: req.CanvasID, UserID: "user", PayloadJSON: `{"nodes":[]}`}
	if err := db.Create(canvas).Error; err != nil {
		t.Fatal(err)
	}
	req.MemoryScope = cloudAgentMemoryScope(req, canvas)
	profile := cloudAgentProfileSnapshot{Revision: agentProfileRevision(nil), Hash: agentProfileHash("")}
	_, policy, err := compileCloudAgentPolicies(req, defaultCanvasAppearance().AgentName, "", profile)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	var snapshot strings.Builder
	snapshot.WriteString(`{"type":"session","version":3,"id":"018f801c-83f1-78ed-a65a-595814340e2d","timestamp":"2026-01-01T00:00:00Z","cwd":"."}` + "\n")
	var parent any
	// Synthetic history only. Build actual v2 journals/transcripts and load
	// them through the same public service and Pi validation as an existing run.
	for _, length := range []int{50, 100, 200} {
		err := db.Transaction(func(tx *gorm.DB) error {
			for i := len(ids); i < length; i++ {
				req.IdempotencyKey = fmt.Sprintf("history-%d", i)
				req.Prompt = fmt.Sprintf("第 %d 镜，核对人物表情和手部连续性 🎬", i+1)
				id := cloudAgentID("user", req.IdempotencyKey)
				ids = append(ids, id)
				prev := ""
				if i > 0 {
					prev = ids[i-1]
				}
				ts := time.Unix(1767225600+int64(i), 0).UTC()
				reply := fmt.Sprintf("镜头 %d，%s", i+1, strings.Repeat("演员转身，画面保持冷色调。", 8))
				initial := cloudAgentState{Version: 1, Request: req, ParentID: prev, Policy: policy, Profile: profile, Fingerprint: cloudAgentFingerprint(req, prev)}
				task := model.Task{ID: id, UserID: "user", ProjectID: req.CanvasID, Prompt: req.Prompt, Type: "canvas_text", Operation: cloudAgentOperation, Status: model.TaskStatusTextReplay, AgentExecutionReady: true, InputJSON: perfJSON(t, map[string]any{"cloudAgent": initial}), CreatedAt: ts, UpdatedAt: ts}
				if err := tx.Create(&task).Error; err != nil {
					return err
				}
				run := model.CloudAgentExecution{ID: id, UserID: "user", ConversationID: ids[0], ParentID: prev, MemoryScope: req.MemoryScope, Status: "completed", Revision: 1, CreatedAt: ts, UpdatedAt: ts}
				state := cloudAgentRuntime{Request: req, Policy: policy, Profile: profile, ParentID: prev, Fingerprint: initial.Fingerprint, TaskIDs: []string{id}, Decisions: map[string]string{}}
				for j, role := range []string{"user", "assistant"} {
					content := []string{req.Prompt, reply}[j]
					state.Canonical.Messages = append(state.Canonical.Messages, map[string]any{"role": role, "content": content})
					entryID := fmt.Sprintf("%08x", 2*i+j+1)
					message := map[string]any{"role": role, "timestamp": ts.UnixMilli(), "content": []any{map[string]any{"type": "text", "text": content}}}
					if role == "assistant" {
						message["stopReason"] = "stop"
						message["provider"] = "yingce"
						message["model"] = "text-test"
						message["api"] = "openai-completions"
					}
					snapshot.WriteString(perfJSON(t, map[string]any{"type": "message", "timestamp": ts, "id": entryID, "parentId": parent, "message": message}) + "\n")
					parent = entryID
				}
				state.event(id, "assistant_message", map[string]any{"messageId": "final", "text": reply})
				state.event(id, "run_completed", map[string]any{"text": "Agent 已完成"})
				if err := cloudAgentSave(&run, &state); err != nil {
					return err
				}
				if err := tx.Create(&run).Error; err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		last := ids[length-1]
		if err := s.repo.SaveCloudAgentPiSession(&model.CloudAgentPiSession{RunID: last, UserID: "user", SessionJSONL: snapshot.String(), UpdatedAt: time.Now()}, 0); err != nil {
			t.Fatal(err)
		}
		performanceRead(t, meter, fmt.Sprintf("History%d", length), n, func() agentPerfSample {
			cursor, index, bytes := "", 0, 0
			for {
				page, err := s.CloudAgentConversationRuns("user", ids[0], cursor, 50)
				if err != nil || page == nil || len(page.Items) == 0 {
					t.Fatalf("history page: %v", err)
				}
				bytes += len(perfJSON(t, page))
				for _, row := range page.Items {
					if index >= length || row.ID != ids[index] || row.Status != "completed" || len(row.Events) != 2 {
						t.Fatalf("incorrect history at %d", index)
					}
					index++
				}
				if page.NextCursor == "" {
					break
				}
				cursor = page.NextCursor
			}
			if index != length {
				t.Fatalf("history count %d", index)
			}
			return agentPerfSample{OutputBytes: bytes}
		})
		performanceRead(t, meter, fmt.Sprintf("RestoreJSONL%d", length), n, func() agentPerfSample {
			body, err := s.cloudAgentParentPiSession("user", last, "completed")
			if err != nil || body != snapshot.String() {
				t.Fatalf("lost original JSONL or UTF-8 at %d turns: %v", length, err)
			}
			return agentPerfSample{JSONLStoredBytes: len(body)}
		})
	}
}

func performanceCanvas(t *testing.T, n int) {
	s, db, _, _ := creationTestService(t)
	meter := performanceDatabase(t, db)
	req := agentTestRequest()
	for _, count := range []int{100, 500, 1000} {
		nodes := make([]map[string]any, 0, count)
		for i := range count {
			nodes = append(nodes, map[string]any{"id": fmt.Sprintf("n-%d", i), "type": "text", "title": fmt.Sprintf("镜头%d", i), "position": map[string]int{"x": i % 25 * 330, "y": i / 25 * 255}, "width": 300, "height": 200, "metadata": map[string]any{"content": strings.Repeat("画面标题。", 20)}})
		}
		req.CanvasID = fmt.Sprintf("canvas-%d", count)
		req.FocusNodeIDs = []string{fmt.Sprintf("n-%d", count-1)}
		canvas := model.CanvasProject{ID: req.CanvasID, UserID: "user", Revision: 1, PayloadJSON: perfJSON(t, map[string]any{"nodes": nodes, "connections": []any{}})}
		if err := db.Create(&canvas).Error; err != nil {
			t.Fatal(err)
		}
		performanceRead(t, meter, fmt.Sprintf("Canvas%d", count), n, func() agentPerfSample {
			source, err := s.cloudAgentCanvasForRun("user", req)
			if err != nil {
				t.Fatal(err)
			}
			catalog, err := buildCloudAgentCanvasCatalog(s.repo, source, req, false)
			if err != nil || !strings.Contains(catalog, req.FocusNodeIDs[0]) {
				t.Fatalf("lost selection on %d nodes: %v", count, err)
			}
			return agentPerfSample{OutputBytes: len(catalog), EstimatedContentTokens: cloudAgentEstimatedTokens([]byte(catalog))}
		})
	}
}

func performanceMemory(t *testing.T, n int) {
	s, db, _ := agentMediaFixture(t)
	meter := performanceDatabase(t, db)
	s.legacyCloudAgentRootTask = false
	root := finishProjectMemoryRun(t, s, agentTestRequest())
	for i := range 32 {
		id := fmt.Sprintf("actor-%02d", i)
		m := changeProjectMemory(t, s, AgentMemoryChange{RunID: root.ID, Level: "canvas", Action: "propose", IdempotencyKey: "create-" + id, SubjectKind: "character", SubjectID: id, Facet: "hair", Value: fmt.Sprintf("黑色短发造型%d", i), Source: AgentMemorySource{Type: "manual"}})
		changeProjectMemory(t, s, AgentMemoryChange{RunID: root.ID, Level: "canvas", ID: m.ID, Action: "confirm", IdempotencyKey: "use-" + id, ExpectedRevision: m.Revision, TargetRevisionID: m.Latest.ID})
	}
	state, err := cloudAgentDecode(root)
	if err != nil {
		t.Fatal(err)
	}
	state.Request.Prompt = "核对当前角色的发型"
	state.Request.FocusNodeIDs = []string{"actor-00"}
	performanceRead(t, meter, "Memory32", n, func() agentPerfSample {
		canonical := canonicalAgentRequest{Messages: []map[string]any{{"role": "user", "content": state.Request.Prompt}}}
		if err := s.attachAgentProjectMemories(root, &state, &canonical); err != nil {
			t.Fatal(err)
		}
		text := cloudAgentContextSourceContent(canonical.Messages, cloudAgentProjectMemorySource)
		if !strings.Contains(text, "actor-00") || strings.Contains(text, "actor-31") {
			t.Fatal("wrong memory scope or target")
		}
		return agentPerfSample{OutputBytes: len(text), EstimatedContentTokens: cloudAgentEstimatedTokens([]byte(text))}
	})
}

// The loopback endpoint supplies deterministic responses only. Calls go through
// real task admission, dispatch, protocol conversion, wallet and persistence.
type agentPerfVendor struct {
	kind         string
	writeArgs    string
	image        string
	checkpoint   string
	calls        atomic.Int64
	children     atomic.Int64
	childBarrier chan struct{}
	requestBytes atomic.Int64
	mu           sync.Mutex
	intervals    [][2]time.Time
}

func (v *agentPerfVendor) serve(t *testing.T, w http.ResponseWriter, r *http.Request) {
	// Exclude admission barriers from simulated service time.
	start := time.Now()
	raw, err := io.ReadAll(io.LimitReader(r.Body, 8<<20))
	r.Body.Close()
	if err != nil || !json.Valid(raw) {
		t.Error("invalid local model input")
		w.WriteHeader(400)
		return
	}
	v.requestBytes.Add(int64(len(raw)))
	i := v.calls.Add(1)
	msg := map[string]any{"content": "已核对"}
	tool := func(name, args string) {
		msg["content"] = ""
		msg["tool_calls"] = []any{map[string]any{"id": "work", "type": "function", "function": map[string]any{"name": name, "arguments": args}}}
	}
	switch v.kind {
	case "Compaction":
		msg["content"] = v.checkpoint
	case "Vision":
		if !strings.Contains(string(raw), v.image) {
			t.Error("real pixels not sent")
			w.WriteHeader(400)
			return
		}
		msg["content"] = `{"images":[{"index":1,"observed":true,"observation":"左上角有红色色块"}]}`
	case "Approval":
		if i == 1 {
			tool("canvas_apply_ops", v.writeArgs)
		} else if i != 2 || !strings.Contains(string(raw), "agent-note") {
			t.Error("missing resumed canvas receipt or duplicate request")
		}
	case "ParallelChildren":
		switch {
		case i == 1:
			tool("plan_update", delegatedAnalysisPlan)
		case strings.Contains(string(raw), "delegated_plan_step"):
			if v.children.Add(1) == 2 {
				close(v.childBarrier)
			}
			select {
			case <-v.childBarrier:
			case <-r.Context().Done():
				return
			case <-time.After(20 * time.Second):
				t.Error("two children did not overlap")
				w.WriteHeader(400)
				return
			}
			start = time.Now()
			msg["content"] = "分工分析完成"
		default:
			if !strings.Contains(string(raw), "subagent_results") {
				t.Error("parent did not receive child results")
			}
		}
	}
	w.Header().Set("Content-Type", "application/json")
	// Synthetic provider-reported usage is distinct from estimated input size.
	if err := json.NewEncoder(w).Encode(map[string]any{
		"choices": []any{map[string]any{"message": msg}},
		"usage":   map[string]int{"prompt_tokens": 128, "completion_tokens": 16, "total_tokens": 144},
	}); err != nil {
		t.Error(err)
	}
	v.mu.Lock()
	v.intervals = append(v.intervals, [2]time.Time{start, time.Now()})
	v.mu.Unlock()
}

func (v *agentPerfVendor) usage(start time.Time) (int64, int64, int) {
	v.mu.Lock()
	defer v.mu.Unlock()
	slices.SortFunc(v.intervals, func(a, b [2]time.Time) int { return a[0].Compare(b[0]) })
	var d time.Duration
	calls := 0
	end := start
	for _, span := range v.intervals {
		if span[0].Before(start) {
			continue
		}
		calls++
		if span[1].After(end) {
			if span[0].After(end) {
				end = span[0]
			}
			d += span[1].Sub(end)
			end = span[1]
		}
	}
	return v.requestBytes.Load(), d.Microseconds(), calls
}

// Probe the single status column on a separate silent observer. Its polling is
// outside ORM statement counts and adds at most a 20ms nominal observation lag.
func performanceStatus(t *testing.T, ctx context.Context, db *gorm.DB, runID, want string) {
	t.Helper()
	observer := db.Session(&gorm.Session{Logger: logger.Discard}).WithContext(ctx)
	timer := time.NewTicker(20 * time.Millisecond)
	defer timer.Stop()
	for {
		var run model.CloudAgentExecution
		if err := observer.Select("status").Where("id = ? AND user_id = ?", runID, "user").Take(&run).Error; err != nil {
			t.Fatal(err)
		}
		if run.Status == want {
			return
		}
		if cloudAgentRunTerminal(run.Status) {
			t.Fatalf("terminal status %s, expected %s", run.Status, want)
		}
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-timer.C:
		}
	}
}

func performanceWorkflow(t *testing.T, kind string) agentPerfSample {
	t.Helper()
	base, db, pixels := cloudAgentVisionFixture(t)
	meter := performanceDatabase(t, db)
	vendor := &agentPerfVendor{kind: kind, childBarrier: make(chan struct{}), image: "data:image/png;base64," + base64.StdEncoding.EncodeToString(pixels)}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { vendor.serve(t, w, r) }))
	t.Cleanup(server.Close)
	if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": server.URL, "api_key": "test-only", "concurrency_limit": 2}).Error; err != nil {
		t.Fatal(err)
	}
	s := New(base.repo, base.dataDir)
	s.disablePiRuntime = kind == "Compaction" || kind == "Vision"
	s.legacyCloudAgentRootTask = false
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := s.StopWorker(ctx); err != nil {
			t.Error(err)
		}
		if err := s.Close(); err != nil {
			t.Error(err)
		}
	})
	req := agentTestRequest()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
	defer cancel()
	var id string
	var operation func()
	expected := 1
	switch kind {
	case "Compaction":
		cap := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test")
		cap.Text.ContextWindowTokens = 16000
		cap.Text.MaxOutputTokens = 2000
		if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, cap)).Error; err != nil {
			t.Fatal(err)
		}
		root, err := s.CreateCloudAgentRun("user", req, "")
		if err != nil {
			t.Fatal(err)
		}
		id = root.ID
		run, state := decodeCloudAgentCompactionState(t, s, id)
		budget := s.cloudAgentContextBudgetForRequest(req)
		for i := range 100 {
			state.Canonical.Messages = append(state.Canonical.Messages, map[string]any{"role": "assistant", "content": "已记录光影"}, map[string]any{"role": "user", "content": fmt.Sprintf("第%d镜%s", i, strings.Repeat("核对光影条件及连续性。", 10))})
		}
		tokens, err := cloudAgentRequestEstimatedTokens(&state.Canonical)
		if err != nil || tokens < budget.CompactAtTokens {
			t.Fatalf("insufficient compaction input %d/%d: %v", tokens, budget.CompactAtTokens, err)
		}
		run = saveCloudAgentCompactionState(t, s, run, &state)
		vendor.checkpoint = perfJSON(t, agentcontext.Checkpoint{Version: agentcontext.Version, HistorySummary: "镜头光影连续性", CurrentWork: "核对光影", NextStep: "复查"})
		operation = func() {
			ok, err := s.cloudAgentRequestCompaction(run, &state, budget, tokens)
			if err != nil || !ok {
				t.Fatalf("compaction not started: %v", err)
			}
			run, _ = decodeCloudAgentCompactionState(t, s, id)
			if err := s.advanceCloudAgent(run); err != nil {
				t.Fatal(err)
			}
			_, next := decodeCloudAgentCompactionState(t, s, id)
			if next.ActiveTaskID == "" {
				t.Fatal("no compaction task")
			}
			if _, err := s.waitCloudAgentTask(ctx, next.ActiveTaskID); err != nil {
				t.Fatal(err)
			}
			run, _ = decodeCloudAgentCompactionState(t, s, id)
			if err := s.advanceCloudAgent(run); err != nil {
				t.Fatal(err)
			}
			_, saved := decodeCloudAgentCompactionState(t, s, id)
			if saved.ContextCheckpoint == nil || saved.ContextCheckpoint.HistorySummary != "镜头光影连续性" || saved.ContextCompactionCount != 1 {
				t.Fatal("expected model checkpoint was not stored")
			}
		}
	case "Vision":
		run := finishProjectMemoryRun(t, s, req)
		id = run.ID
		m := changeProjectMemory(t, s, AgentMemoryChange{RunID: id, Level: "canvas", Action: "propose", IdempotencyKey: "source", SubjectKind: "character", SubjectID: "cat", Facet: "reference", Source: AgentMemorySource{Type: "canvas", ID: "cat"}})
		inspect := AgentMemoryChange{RunID: id, Level: "canvas", Action: "inspect", ID: m.ID, ExpectedRevision: m.Revision, TargetRevisionID: m.Latest.ID, MaxCredits: 1, IdempotencyKey: "view"}
		operation = func() {
			pending, err := s.ChangeAgentProjectMemory(ctx, "user", inspect)
			if err != nil || pending.TaskID == "" {
				t.Fatalf("vision not enqueued: %v", err)
			}
			if _, err = s.waitCloudAgentTask(ctx, pending.TaskID); err != nil {
				t.Fatal(err)
			}
			out, err := s.ChangeAgentProjectMemory(ctx, "user", inspect)
			if err != nil || out.Status != "observed" || out.Item == nil || out.Item.Latest.Evidence != "observed" {
				t.Fatalf("visual evidence not stored: %v", err)
			}
		}
	case "Approval", "ParallelChildren":
		if _, err := agentRuntimeDirForTest(); err != nil {
			t.Fatal(err)
		}
		req.PermissionMode = "request_approval"
		if kind == "Approval" {
			canvas, err := s.cloudAgentCanvasForRun("user", req)
			if err != nil {
				t.Fatal(err)
			}
			doc, err := creationDocument(canvas.PayloadJSON)
			if err != nil {
				t.Fatal(err)
			}
			vendor.writeArgs = perfJSON(t, map[string]any{"snapshotHash": cloudAgentCanvasHash(doc), "ops": []any{map[string]any{"type": "add_node", "id": "agent-note", "nodeType": "text", "title": "Agent note", "content": "已核验", "x": 24, "y": 48}}})
		} else {
			req.PermissionMode = "read_only"
			expected = 3
		}
	}
	worker, ok := s.backgroundWorkers().Start()
	if !ok {
		t.Fatal("task worker failed to start")
	}
	s.taskWorker().start(worker)
	if operation == nil {
		root, err := s.CreateCloudAgentRun("user", req, "")
		if err != nil {
			t.Fatal(err)
		}
		id = root.ID
		performanceStatus(t, ctx, db, id, "waiting_approval")
		waiting, err := s.CloudAgentRun("user", id)
		if err != nil || waiting.Approval == nil || vendor.calls.Load() != 1 {
			t.Fatalf("missing approval: %v", err)
		}
		vendor.requestBytes.Store(0)
		operation = func() {
			if err := s.DecideCloudAgentApproval("user", id, waiting.Approval.ID, "approve", "确认"); err != nil {
				t.Fatal(err)
			}
			performanceStatus(t, ctx, db, id, "completed")
			if kind == "ParallelChildren" && vendor.children.Load() != 2 {
				t.Fatal("expected exactly two overlapping children")
			}
		}
	}
	var x agentPerfSample
	start := time.Now()
	stop := meter.start()
	operation()
	stop(&x)
	x.RequestBodyBytes, x.LocalHandlerUS, x.LocalRequests = vendor.usage(start)
	if x.LocalRequests != expected {
		t.Fatalf("got %d local requests after start, expected %d", x.LocalRequests, expected)
	}
	view, err := s.CloudAgentRun("user", id)
	if err != nil || view.BudgetSummary == nil {
		t.Fatalf("missing receipts: %v", err)
	}
	x.OutputBytes = len(perfJSON(t, view))
	if kind == "Approval" || kind == "ParallelChildren" {
		session, err := s.repo.CloudAgentPiSession("user", id)
		if err != nil || session.SessionJSONL == "" {
			t.Fatalf("missing session: %v", err)
		}
		x.JSONLStoredBytes = len(session.SessionJSONL)
	}
	// Whole-turn usage includes the approval proposal. These controlled
	// counters are for contract checks, not provider quality estimates.
	b := view.BudgetSummary
	x.InputTokens, x.OutputTokens, x.UsageKnown, x.SettledMicrocredits = b.InputTokens, b.OutputTokens, b.UsageKnown, b.SettledMicrocredits
	if b.SettledMicrocredits != vendor.calls.Load()*100 {
		t.Fatalf("orders, model calls disagree: %d vs %d", b.SettledMicrocredits, vendor.calls.Load())
	}
	return x
}
