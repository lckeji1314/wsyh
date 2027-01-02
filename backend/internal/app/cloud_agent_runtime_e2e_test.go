package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"gorm.io/gorm"
	agentruntime "yingce/backend/internal/agent/runtime"
	"yingce/backend/internal/model"
	"yingce/backend/internal/prompts"
	"yingce/backend/internal/repository"
)

// 端到端：生产入口 CreateCloudAgentRun → 真实 Node 运行时 → /model 桥接 → 任务 worker →
// 模拟上游（第一步返回工具调用，第二步返回正文）→ /tool 桥接 → 运行完成。
// 任何一层格式或并发问题都会让这里失败，而不是等用户在界面上一个个撞到。
func TestCloudAgentRuntimeCompletesToolRoundTrip(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node is not installed")
	}
	if _, err := agentRuntimeDirForTest(); err != nil {
		t.Skip(err.Error())
	}
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("REDIS_URL", "")

	policy, _, err := prompts.LoadAgentPolicies()
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var bodies []map[string]any
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode upstream body: %v", err)
		}
		mu.Lock()
		bodies = append(bodies, body)
		call := len(bodies)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if call == 1 {
			messages, _ := body["messages"].([]any)
			if len(messages) == 0 {
				t.Error("missing first model message")
			} else if first, _ := messages[0].(map[string]any); first["role"] != "system" || !strings.HasPrefix(stringField(first, "content"), policy.Text) {
				t.Error("first model request did not start with the frozen project Agent policy")
			}
			tool := firstUpstreamToolName(body)
			if tool == "" {
				t.Errorf("first model step exposed no tools: %v", body["tools"])
				_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"没有工具"}}]}`))
				return
			}
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"","tool_calls":[{"id":"call-1","type":"function","function":{"name":"` + tool + `","arguments":"{}"}}]}}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"画布已检查完毕"}}]}`))
	}))
	defer upstream.Close()

	s, db, _, _ := creationTestService(t)
	s = New(s.repo, channelTestDataDir(t))
	t.Cleanup(func() { _ = s.Close() })
	if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": upstream.URL, "api_key": "test-only"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: `{"nodes":[]}`}).Error; err != nil {
		t.Fatal(err)
	}

	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			default:
			}
			_ = s.ProcessNextTask()
			time.Sleep(20 * time.Millisecond)
		}
	}()

	run, err := s.CreateCloudAgentRun("user", agentTestRequest(), "")
	if err != nil {
		t.Fatal(err)
	}

	deadline := time.Now().Add(60 * time.Second)
	var execution *model.CloudAgentExecution
	for time.Now().Before(deadline) {
		execution, err = s.repo.CloudAgent("user", run.ID)
		if err != nil {
			t.Fatal(err)
		}
		if cloudAgentRunTerminal(execution.Status) || execution.Status == "waiting_approval" || execution.Status == "waiting_user" {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if execution.Status != "completed" {
		t.Fatalf("run status=%s failure=%q", execution.Status, execution.FailureMessage)
	}

	mu.Lock()
	calls := len(bodies)
	second := map[string]any{}
	if calls >= 2 {
		second = bodies[1]
	}
	mu.Unlock()
	if calls != 2 {
		t.Fatalf("expected 2 upstream model calls, got %d", calls)
	}
	encoded, _ := json.Marshal(second["messages"])
	if !strings.Contains(string(encoded), `"tool_call_id":"call-1"`) {
		t.Fatalf("second model step lost the tool result: %s", encoded)
	}
	if strings.Contains(string(encoded), "unknown tool") || strings.Contains(string(encoded), `\"error\"`) {
		t.Fatalf("tool call did not succeed: %s", encoded)
	}
	if strings.Contains(string(encoded), "canvas_node_create") {
		t.Fatalf("model saw tools from a second registry: %s", encoded)
	}
	if strings.Contains(strings.ToLower(execution.FailureMessage), "pi") {
		t.Fatalf("failure message exposes runtime name: %q", execution.FailureMessage)
	}

	full, err := s.CloudAgentRun("user", run.ID)
	if err != nil {
		t.Fatal(err)
	}
	rawEvents, _ := json.Marshal(full.Events)
	if !strings.Contains(string(rawEvents), "画布已检查完毕") {
		t.Fatalf("final reply missing from run events: %s", rawEvents)
	}
	if session, err := s.repo.CloudAgentPiSession("user", run.ID); err != nil || session.SessionJSONL == "" {
		t.Fatalf("session snapshot not persisted: %v", err)
	}
}

func firstUpstreamToolName(body map[string]any) string {
	tools, _ := body["tools"].([]any)
	for _, value := range tools {
		tool, _ := value.(map[string]any)
		fn, _ := tool["function"].(map[string]any)
		name := stringField(fn, "name")
		if strings.HasPrefix(name, "canvas_") && name != "canvas_apply_ops" {
			return name
		}
	}
	for _, value := range tools {
		tool, _ := value.(map[string]any)
		fn, _ := tool["function"].(map[string]any)
		if name := stringField(fn, "name"); name != "" {
			return name
		}
	}
	return ""
}

func agentRuntimeDirForTest() (string, error) {
	return agentruntime.RuntimeDir()
}

// 端到端：审批模式下写画布 → 等待审批 → 用户批准 → Go 执行一次写入 → 运行时恢复 → 完成。
func TestCloudAgentRuntimeApprovalWriteRoundTrip(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node is not installed")
	}
	if _, err := agentRuntimeDirForTest(); err != nil {
		t.Skip(err.Error())
	}
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("REDIS_URL", "")

	canvas := model.CanvasProject{ID: "agent-canvas", UserID: "user", Title: "test", PayloadJSON: `{"nodes":[]}`}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		t.Fatal(err)
	}
	writeArgs, _ := json.Marshal(map[string]any{
		"snapshotHash": cloudAgentCanvasHash(doc),
		"ops":          []map[string]any{{"type": "add_node", "id": "agent-note", "nodeType": "text", "title": "Agent note", "content": "由 Agent 写入", "x": 24, "y": 48}},
	})
	writeCall, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"message": map[string]any{
		"content": "", "tool_calls": []any{
			map[string]any{"id": "write-1", "type": "function", "function": map[string]any{"name": "canvas_apply_ops", "arguments": string(writeArgs)}},
			map[string]any{"id": "later-2", "type": "function", "function": map[string]any{"name": "canvas_list_node_types", "arguments": "{}"}},
		},
	}}}})

	var mu sync.Mutex
	calls := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Messages []map[string]any `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		mu.Lock()
		calls++
		call := calls
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if call == 1 {
			_, _ = w.Write(writeCall)
			return
		}
		// Verify the actual model input after the SDK and Go have both reloaded.
		results := map[string]string{}
		for _, message := range body.Messages {
			if message["role"] == "tool" {
				results[stringField(message, "tool_call_id")] = runtimeContentText(message["content"])
			}
		}
		if call != 2 || results["write-1"] == "" || cloudAgentToolResultIsPlaceholder(results["write-1"]) ||
			!strings.Contains(results["later-2"], "approval_deferred") {
			t.Errorf("unexpected resumed step %d or tool receipts: %v", call, results)
		}
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"已写入画布"}}]}`))
	}))
	defer upstream.Close()

	s, db, _, _ := creationTestService(t)
	s = New(s.repo, channelTestDataDir(t))
	t.Cleanup(func() { _ = s.Close() })
	if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": upstream.URL, "api_key": "test-only"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&canvas).Error; err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			default:
			}
			_ = s.ProcessNextTask()
			time.Sleep(20 * time.Millisecond)
		}
	}()

	req := agentTestRequest()
	req.PermissionMode = "request_approval"
	run, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	waiting := waitCloudAgentStatus(t, s, run.ID, "waiting_approval")
	if waiting.Approval == nil {
		t.Fatalf("approval missing: status=%s", waiting.Status)
	}
	if err := s.DecideCloudAgentApproval("user", run.ID, waiting.Approval.ID, "approve", "确认写入"); err != nil {
		t.Fatal(err)
	}
	final := waitCloudAgentStatus(t, s, run.ID, "completed")
	var stored model.CanvasProject
	if err := db.First(&stored, "id = ? AND user_id = ?", canvas.ID, "user").Error; err != nil {
		t.Fatal(err)
	}
	if strings.Count(stored.PayloadJSON, "由 Agent 写入") != 1 {
		t.Fatalf("approved write must be applied exactly once: %s", stored.PayloadJSON)
	}
	raw, _ := json.Marshal(final.Events)
	if !strings.Contains(string(raw), "已写入画布") {
		t.Fatalf("final reply missing after approval: %s", raw)
	}
}

// 真实 Pi 会话先以纯正文收尾，恢复后模型必须只收到一次 required_action。
func TestCloudAgentPiRequiredActionResumesSavedSession(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node is not installed")
	}
	if _, err := agentRuntimeDirForTest(); err != nil {
		t.Skip(err.Error())
	}
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("REDIS_URL", "")
	var mu sync.Mutex
	var prompts []int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Messages []map[string]any }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		mu.Lock()
		n := 0
		for _, message := range body.Messages {
			if message["role"] == "user" {
				n += strings.Count(runtimeContentText(message["content"]), `"kind":"required_action"`)
			}
		}
		prompts = append(prompts, n)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"第一章 正文"}}]}`))
	}))
	defer upstream.Close()
	s, db, _, _ := creationTestService(t)
	s = New(s.repo, channelTestDataDir(t))
	t.Cleanup(func() { _ = s.Close() })
	if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": upstream.URL, "api_key": "test-only"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: `{"nodes":[]}`}).Error; err != nil {
		t.Fatal(err)
	}
	req := agentTestRequest()
	req.PermissionMode, req.Prompt = "request_approval", "把这篇小说写入短剧制作台"
	req.Budget.MaxSteps = 4
	root, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(20 * time.Millisecond):
				_ = s.ProcessNextTask()
			}
		}
	}()
	final := waitCloudAgentStatus(t, s, root.ID, "failed")
	mu.Lock()
	defer mu.Unlock()
	if len(prompts) != 2 || prompts[0] != 0 || prompts[1] != 1 || !strings.Contains(final.FailureMessage, "写入回执") {
		t.Fatalf("催办次数/状态错误: %v %s", prompts, final.FailureMessage)
	}
}

func waitCloudAgentStatus(t *testing.T, s *Service, runID, want string) *CloudAgentRun {
	t.Helper()
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		execution, err := s.repo.CloudAgent("user", runID)
		if err != nil {
			t.Fatal(err)
		}
		if execution.Status == want {
			run, err := s.CloudAgentRun("user", runID)
			if err != nil {
				t.Fatal(err)
			}
			return run
		}
		if cloudAgentRunTerminal(execution.Status) {
			t.Fatalf("run ended as %s (want %s): %q", execution.Status, want, execution.FailureMessage)
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", want)
	return nil
}

const delegatedAnalysisPlan = `{"items":[{"id":"a","title":"规划三个独立镜头","role":"planner","delegate":true,"status":"doing"},{"id":"b","title":"整理构图约束","role":"visual","delegate":true,"status":"doing"}]}`

func TestCloudAgentSubagentExplicitApproval(t *testing.T) {
	for _, mode := range []string{"auto", "read_only", "request_approval"} {
		state := cloudAgentRuntime{Request: agentTestRequest()}
		state.Request.PermissionMode = mode
		call := p1PlanCall(delegatedAnalysisPlan)
		if !cloudAgentPlanRequiresFirstApproval(&state, call) {
			t.Fatal("delegation lacks explicit approval", mode)
		}
		if _, err := cloudAgentApplyPlanUpdate(&state, call); err == nil || state.hasSubagentWork() {
			t.Fatal("unapproved work admitted")
		}
		ordinary := p1PlanCall(`{"items":[{"id":"a","title":"不委派","role":"planner","status":"doing"}]}`)
		if _, err := cloudAgentApplyPlanUpdate(&state, ordinary); err != nil || state.hasSubagentWork() {
			t.Fatal("role alone delegated work")
		}
	}
	for _, bad := range []string{
		strings.Replace(delegatedAnalysisPlan, "planner", "unknown", 1),
		strings.Replace(delegatedAnalysisPlan, "doing", "done", 1),
		strings.Replace(delegatedAnalysisPlan, `"delegate":true`, `"delegate":true,"toolName":"canvas_get_state"`, 1),
		strings.Replace(delegatedAnalysisPlan, `"items":[`, `"items":[{"id":"c","title":"分析","role":"reviewer","delegate":true,"status":"doing"},`, 1),
	} {
		state := cloudAgentRuntime{Request: agentTestRequest()}
		if _, err := applyPlanRevision(&state, p1PlanCall(bad), true); err == nil {
			t.Fatal("unsafe plan admitted", bad)
		}
	}
}

func TestCloudAgentSubagentPiRoundTrip(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node missing")
	}
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("REDIS_URL", "")
	var mu sync.Mutex
	calls := 0
	roles := map[string]int{}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Messages []map[string]any
			Tools    []any
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		raw, _ := json.Marshal(body.Messages)
		mu.Lock()
		calls++
		step := calls
		mu.Unlock()
		message := map[string]any{}
		switch {
		case step == 1:
			message["content"] = ""
			message["tool_calls"] = []any{map[string]any{"id": "delegate", "type": "function", "function": map[string]any{"name": "plan_update", "arguments": delegatedAnalysisPlan}}}
		case strings.Contains(string(raw), "delegated_plan_step"):
			if len(body.Tools) != 0 || strings.Contains(string(raw), "PARENT_PRIVATE") || strings.Contains(string(raw), "approvalId") {
				t.Error("child context exceeded authority")
			}
			role := "planner"
			if strings.Contains(string(raw), "整理构图约束") {
				role = "visual"
			}
			mu.Lock()
			roles[role]++
			mu.Unlock()
			message["content"] = role + " 分析已完成"
		default:
			if !strings.Contains(string(raw), "subagent_results") || !strings.Contains(string(raw), "planner 分析已完成") || !strings.Contains(string(raw), "visual 分析已完成") {
				t.Errorf("parent did not receive both results, step=%d", step)
			}
			message["content"] = "两项分析已汇总"
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": message}}})
	}))
	defer upstream.Close()
	helper, db, _, _ := creationTestService(t)
	s := New(helper.repo, channelTestDataDir(t))
	t.Cleanup(func() { _ = s.Close() })
	if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": upstream.URL, "api_key": "test-only"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: `{"nodes":[]}`}).Error; err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(20 * time.Millisecond):
				_ = s.ProcessNextTask()
			}
		}
	}()
	req := agentTestRequest()
	req.Prompt = "PARENT_PRIVATE 分析两项任务"
	req.Budget.MaxSteps = 4
	root, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	waiting := waitCloudAgentStatus(t, s, root.ID, "waiting_approval")
	if waiting.Approval == nil {
		t.Fatal("missing delegate approval")
	}
	_, state := agentInterjectionState(t, s, root.ID)
	if len(state.Subagents) != 0 || len(state.TaskIDs) != 2 {
		t.Fatal("children submitted before approval")
	}
	approvalID := waiting.Approval.ID
	for range 2 {
		if err := s.DecideCloudAgentApproval("user", root.ID, approvalID, "approve", "确认分析"); err != nil {
			t.Fatal(err)
		}
	}
	waitCloudAgentStatus(t, s, root.ID, "completed")
	_, state = agentInterjectionState(t, s, root.ID)
	mu.Lock()
	defer mu.Unlock()
	if calls != 4 || roles["planner"] != 1 || roles["visual"] != 1 || len(state.Subagents) != 2 || state.Step != 4 || len(state.TaskIDs) != 5 {
		t.Fatalf("calls=%d roles=%v children=%+v steps=%d tasks=%d", calls, roles, state.Subagents, state.Step, len(state.TaskIDs))
	}
	for _, c := range state.Subagents {
		if c.Status != "succeeded" || c.ApprovalID != approvalID || c.ReservedMicrocredits != 100 {
			t.Fatalf("bad reservation or settlement %+v", c)
		}
	}
	orders, err := s.repo.BillingOrdersByTaskIDs("user", state.TaskIDs)
	if err != nil || len(orders) != 4 {
		t.Fatalf("expected 4 test orders, got %d %v", len(orders), err)
	}
	for _, e := range state.Events {
		if e.Type == "assistant_delta" && strings.Contains(stringField(e.Payload, "text"), "分析已完成") {
			t.Fatal("child private text streamed directly")
		}
	}
}

// Recreate the waiter from a durable task list rather than resubmitting children.
func TestCloudAgentSubagentRecoveryAndCancellation(t *testing.T) {
	for _, scenario := range []string{"restart", "cancel", "interjection", "budget", "progress_conflict"} {
		t.Run(scenario, func(t *testing.T) {
			s, db, root := interjectionPiRoot(t)
			run, state := agentInterjectionState(t, s, root.ID)
			state.Decisions = map[string]string{"ok": "approve"}
			call := p1PlanCall(delegatedAnalysisPlan)
			state.Approval = &cloudAgentApproval{Call: call, ID: "ok", Decision: "approve"}
			if _, err := cloudAgentApplyPlanUpdate(&state, call); err != nil {
				t.Fatal(err)
			}
			state.Approval = nil
			state.StepLimits = cloudAgentStepLimits{OutputTokens: 2048}
			if scenario == "budget" {
				state.Request.Budget.MaxSteps = 2
			}
			interjectionSaveState(t, s, db, run, &state)
			run, state = agentInterjectionState(t, s, root.ID)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			done := make(chan error, 1)
			go func() { done <- s.runCloudAgentSubagents(ctx, run, &state) }()
			if scenario == "budget" {
				if err := <-done; err != nil {
					t.Fatal(err)
				}
				_, stored := agentInterjectionState(t, s, root.ID)
				if len(stored.Subagents) > 0 || len(stored.TaskIDs) != 1 || stored.Plan[0].BlockedReason == "" {
					t.Fatal("budget admitted children or failed to explain block")
				}
				return
			}
			deadline := time.Now().Add(30 * time.Second)
			var saved cloudAgentRuntime
			for time.Now().Before(deadline) {
				_, saved = agentInterjectionState(t, s, root.ID)
				if saved.hasRunningSubagents() {
					break
				}
				select {
				case err := <-done:
					t.Fatalf("admission ended too early: %v %+v", err, saved.Plan)
				case <-time.After(20 * time.Millisecond):
				}
			}
			if len(saved.Subagents) != 2 {
				t.Fatalf("missing parallel durable tasks: %+v", saved.Subagents)
			}
			cancel()
			if err := <-done; !errors.Is(err, context.Canceled) {
				t.Fatalf("waiter: %v", err)
			}
			if scenario == "progress_conflict" {
				ids := []string{saved.Subagents[0].TaskID, saved.Subagents[1].TaskID}
				if err := db.Model(&model.Task{}).Where("id IN ?", ids).Update("status", model.TaskStatusRunning).Error; err != nil {
					t.Fatal(err)
				}
				wait, stop := context.WithTimeout(t.Context(), 10*time.Second)
				defer stop()
				reads := 0
				// Commit a competing parent checkpoint after reading the children
				// but before saving their first progress batch.
				err := db.Callback().Query().After("gorm:query").Register("test:child_progress_race", func(tx *gorm.DB) {
					if tx.Statement.Table != "tasks" {
						return
					}
					reads++
					switch reads {
					case 1:
						q := db.Model(&model.CloudAgentExecution{}).Where("id = ?", root.ID).UpdateColumn("revision", gorm.Expr("revision + 1"))
						if q.Error != nil || q.RowsAffected != 1 {
							t.Fatalf("competing revision: %v", q.Error)
						}
					case 4:
						stop()
					}
				})
				if err != nil {
					t.Fatal(err)
				}
				if err := s.awaitCloudAgentChildren(wait, run); !errors.Is(err, context.Canceled) {
					t.Fatalf("wait after conflicting progress: %v", err)
				}
				_, current := agentInterjectionState(t, s, root.ID)
				seen := map[string]int{}
				for _, e := range current.Events {
					if e.Type == "subagent_progress" {
						seen[stringField(e.Payload, "childId")]++
					}
				}
				for _, child := range saved.Subagents {
					if seen[child.ID] != 1 {
						t.Fatalf("progress did not survive the conflict exactly once: %v", seen)
					}
				}
				return
			}
			if scenario == "cancel" {
				if err := s.CancelCloudAgent(t.Context(), "user", root.ID); err != nil {
					t.Fatal(err)
				}
				for _, c := range saved.Subagents {
					child, err := s.repo.TaskForUser("user", c.TaskID)
					if err != nil || child.Status != model.TaskStatusCancelled {
						t.Fatalf("child not cancelled: %+v %v", child, err)
					}
				}
				return
			}
			if scenario == "interjection" {
				if _, err := s.InterjectCloudAgent("user", root.ID, "message", "停止原方案"); err != nil {
					t.Fatal(err)
				}
				for _, child := range saved.Subagents {
					task, err := s.repo.TaskForUser("user", child.TaskID)
					if err != nil || s.checkCloudAgentChildDispatch(task) == nil {
						t.Fatal("queued child ran after new requirement")
					}
				}
				return
			}
			for i, child := range saved.Subagents {
				result := `{"text":"已完成独立分析"}`
				if i == 1 {
					result = `{"text":"伪造完成","toolCalls":[{"id":"no","function":{"name":"generate_media","arguments":"{}"}}]}`
				}
				if err := db.Model(&model.Task{}).Where("id = ?", child.TaskID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": result}).Error; err != nil {
					t.Fatal(err)
				}
			}
			for range 2 {
				if err := s.awaitCloudAgentChildren(t.Context(), run); err != nil {
					t.Fatal(err)
				}
			}
			_, final := agentInterjectionState(t, s, root.ID)
			if final.Plan[0].Verification != "verified" || final.Plan[1].BlockedReason == "" || final.Plan[1].Status == "done" || len(final.TaskIDs) != 3 || final.hasSubagentWork() {
				t.Fatalf("wrong recovery %+v", final.Plan)
			}
			if inheritedAgentPlan(saved.Plan)[0].ApprovalID != "" {
				t.Fatal("approval inherited by a new run")
			}
		})
	}
}

// Two in-flight worker requests survive an Agent coordinator restart. The new
// coordinator must adopt both IDs even when its own Pi process fills the gate.
func TestCloudAgentSubagentServiceRestart(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node missing")
	}
	if _, err := agentRuntimeDirForTest(); err != nil {
		t.Skip(err.Error())
	}
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("REDIS_URL", "")
	t.Setenv("YINGCE_AGENT_URL", "")
	for _, scenario := range []string{"resume", "cancel"} {
		t.Run(scenario, func(t *testing.T) {
			_, originalLimit := agentruntime.ProcessUsage()
			defer agentruntime.SetProcessLimit(originalLimit)
			if active, limit := agentruntime.SetProcessLimit(2); active != 0 || limit != 2 {
				t.Fatalf("two isolated Agent slots required: active=%d limit=%d", active, limit)
			}
			helper, db, root := interjectionPiRoot(t)
			run, state := agentInterjectionState(t, helper, root.ID)
			state.Decisions = map[string]string{"ok": "approve"}
			call := p1PlanCall(delegatedAnalysisPlan)
			state.Approval = &cloudAgentApproval{Call: call, ID: "ok", Decision: "approve"}
			if _, err := cloudAgentApplyPlanUpdate(&state, call); err != nil {
				t.Fatal(err)
			}
			state.Approval = nil
			state.Request.Budget.MaxSteps = 3
			interjectionSaveState(t, helper, db, run, &state)

			var mu sync.Mutex
			calls := map[string]int{}
			arrived := make(chan struct{}, 2)
			hold := make(chan struct{})
			releaseWorkers := sync.OnceFunc(func() { close(hold) })
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body struct{ Messages []map[string]any }
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
					return
				}
				raw, _ := json.Marshal(body.Messages)
				text := string(raw)
				role := "parent"
				if strings.Contains(text, "delegated_plan_step") {
					role = "planner"
					if strings.Contains(text, "整理构图约束") {
						role = "visual"
					}
				} else if !strings.Contains(text, "planner 完成") || !strings.Contains(text, "visual 完成") {
					t.Error("parent missing recovered child results")
				}
				mu.Lock()
				calls[role]++
				mu.Unlock()
				if role != "parent" {
					select {
					case arrived <- struct{}{}:
					case <-hold:
					}
					<-hold
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]string{"content": role + " 完成"}}}})
			}))
			defer upstream.Close()
			if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": upstream.URL, "api_key": "test-only", "concurrency_limit": 2}).Error; err != nil {
				t.Fatal(err)
			}
			dir := channelTestDataDir(t)
			worker := New(helper.repo, dir)
			defer worker.Close()
			var workers sync.WaitGroup
			defer workers.Wait()
			defer releaseWorkers()
			done := make(chan error, 2)
			waitFor := func(label string, ready func(cloudAgentRuntime) bool) {
				t.Helper()
				// A cold Pi process may need to load the SDK while other builds are active.
				deadline := time.Now().Add(2 * time.Minute)
				for time.Now().Before(deadline) {
					current, snapshot := agentInterjectionState(t, helper, root.ID)
					if ready(snapshot) {
						return
					}
					if cloudAgentRunTerminal(current.Status) {
						t.Fatalf("%s: unexpected %s: %s", label, current.Status, current.FailureMessage)
					}
					time.Sleep(25 * time.Millisecond)
				}
				last, checkpoint := agentInterjectionState(t, helper, root.ID)
				t.Fatalf("timeout: %s (status=%s steps=%d children=%d tasks=%d)", label, last.Status, checkpoint.Step, len(checkpoint.Subagents), len(checkpoint.TaskIDs))
			}
			old := New(helper.repo, dir)
			defer old.Close()
			old.startCloudAgentPi("user", root.ID)
			waitFor("two admitted children", func(s cloudAgentRuntime) bool { return len(s.Subagents) == 2 })
			for range 2 {
				workers.Go(func() { done <- worker.ProcessNextTask() })
				select {
				case <-arrived:
				case err := <-done:
					t.Fatalf("worker stopped before reaching upstream: %v", err)
				case <-time.After(20 * time.Second):
					t.Fatal("worker did not reach upstream")
				}
			}
			if err := old.Close(); err != nil {
				t.Fatal(err)
			}
			waitFor("old session shutdown", func(cloudAgentRuntime) bool {
				active, _ := agentruntime.ProcessUsage()
				return active == 0
			})
			run, saved := agentInterjectionState(t, helper, root.ID)
			if saved.Step != 2 || len(saved.TaskIDs) != 3 || len(saved.Subagents) != 2 {
				t.Fatalf("invalid checkpoint: steps=%d tasks=%v children=%d", saved.Step, saved.TaskIDs, len(saved.Subagents))
			}
			orders, err := helper.repo.BillingOrdersByTaskIDs("user", saved.TaskIDs)
			if err != nil || len(orders) != 2 {
				t.Fatalf("child orders=%d err=%v", len(orders), err)
			}
			for _, c := range saved.Subagents {
				task, err := helper.repo.TaskForUser("user", c.TaskID)
				if err != nil || task.Status != model.TaskStatusRunning || c.Status != "running" || c.ReservedMicrocredits != 100 ||
					task.BillingOrderID == "" || task.BillingOrderID != orders[c.TaskID].ID || orders[c.TaskID].AmountMicrocredits != c.ReservedMicrocredits {
					t.Fatalf("invalid active child %s: %v", c.TaskID, err)
				}
			}
			fresh := New(helper.repo, dir)
			defer fresh.Close()
			if left, err := fresh.cloudAgentRemainingBudget(run, &saved); err != nil || left != CreditScale-200 {
				t.Fatalf("remaining budget after children=%d err=%v", left, err)
			}
			agentruntime.SetProcessLimit(1)
			free, ok := agentruntime.TryReserveSession()
			if !ok {
				t.Fatal("unable to fill the process gate")
			}
			defer free()
			fresh.recoverCloudAgentPiRunners()
			fresh.recoverCloudAgentPiRunners()
			free()
			waitFor("recover both children without a spare slot", func(s cloudAgentRuntime) bool {
				seen := map[string]bool{}
				for i := len(saved.Events); i < len(s.Events); i++ {
					if e := s.Events[i]; e.Type == "subagent_progress" {
						seen[stringField(e.Payload, "childId")] = true
					}
				}
				return seen[saved.Subagents[0].ID] && seen[saved.Subagents[1].ID]
			})
			if active, limit := agentruntime.ProcessUsage(); active != 1 || limit != 1 {
				t.Fatalf("unexpected slots %d/%d", active, limit)
			}
			if scenario == "cancel" {
				if err := fresh.CancelCloudAgent(t.Context(), "user", root.ID); err != nil {
					t.Fatal(err)
				}
				for _, child := range saved.Subagents {
					task, err := helper.repo.TaskForUser("user", child.TaskID)
					if err != nil || task.Status != model.TaskStatusCancelled {
						t.Fatalf("cancellation not durable before late reply: %v", err)
					}
					if err := helper.repo.RenewTaskLease(child.TaskID, worker.workerID, 45*time.Second); !errors.Is(err, repository.ErrTaskLeaseLost) {
						t.Fatalf("cancelled task renewed its execution lease: %v", err)
					}
				}
			}
			releaseWorkers()
			for range 2 {
				// Cancellation races the periodic heartbeat. A late worker may
				// observe the already revoked lease before it sees the reply.
				err := <-done
				if err != nil && !(scenario == "cancel" && errors.Is(err, repository.ErrTaskLeaseLost)) {
					t.Fatal(err)
				}
			}
			steps, parentCalls, terminal, childStatus := 2, 0, "cancelled", "cancelled"
			if scenario == "resume" {
				steps, parentCalls, terminal, childStatus = 3, 1, "completed", "succeeded"
				waitFor("parent summary", func(s cloudAgentRuntime) bool { return s.ActiveTaskID != "" })
				if err := worker.ProcessNextTask(); err != nil {
					t.Fatal(err)
				}
			}
			waitCloudAgentStatus(t, fresh, root.ID, terminal)
			fresh.recoverCloudAgentPiRunners()
			if err := fresh.Close(); err != nil {
				t.Fatal(err)
			}
			run, final := agentInterjectionState(t, helper, root.ID)
			if run.Status != terminal || run.CleanupPending || final.Step != steps || len(final.TaskIDs) != steps+1 || len(final.Subagents) != 2 || final.hasSubagentWork() {
				t.Fatalf("unexpected final state: status=%s steps=%d tasks=%v", run.Status, final.Step, final.TaskIDs)
			}
			for i, c := range final.Subagents {
				task, err := helper.repo.TaskForUser("user", c.TaskID)
				if err != nil || c.ID != saved.Subagents[i].ID || c.TaskID != saved.Subagents[i].TaskID || c.Status != childStatus ||
					string(task.Status) != childStatus || task.BillingOrderID != orders[c.TaskID].ID {
					t.Fatalf("lost or replaced child %s: status=%s err=%v", c.TaskID, c.Status, err)
				}
			}
			var count int64
			if err := db.Model(&model.BillingOrder{}).Where("user_id = ?", "user").Count(&count).Error; err != nil || count != int64(steps) {
				t.Fatalf("billing orders=%d want=%d err=%v", count, steps, err)
			}
			var balance model.CreditAccount
			if err := db.Where("user_id = ?", "user").First(&balance).Error; err != nil {
				t.Fatal(err)
			}
			if balance.AvailableMicrocredits < 10000-int64(steps)*100 {
				t.Fatalf("excess deduction: balance=%d", balance.AvailableMicrocredits)
			}
			if scenario == "resume" {
				left, err := helper.cloudAgentRemainingBudget(run, &final)
				if err != nil || left != CreditScale-300 || balance.AvailableMicrocredits != 9700 || balance.ReservedMicrocredits != 0 {
					t.Fatalf("parent budget=%d balance=%d held=%d err=%v", left, balance.AvailableMicrocredits, balance.ReservedMicrocredits, err)
				}
			}
			mu.Lock()
			defer mu.Unlock()
			if calls["parent"] != parentCalls || calls["planner"] != 1 || calls["visual"] != 1 {
				t.Fatalf("unexpected upstream calls: %v", calls)
			}
		})
	}
}
