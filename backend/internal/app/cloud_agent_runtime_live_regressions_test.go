package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// 这组测试逐条复现线上日志里的失败，使用真实 Node 运行时 + 流式 SSE 模拟上游：
//  1. 首步调用 recall_lessons，工具结果被当成 "null" 交回模型 → 上游空回复。
//  2. 工具表里 12 个 canvas_* 重名 → xAI 返回 400。
//  3. 普通 500 缺少拒收凭据时只核对原单，429 明确拒收且已退款时允许有限重试。
//  4. 推理增量逐 token 流式到达时空格被吃掉。

type liveUpstreamCall struct {
	body map[string]any
}

type liveUpstream struct {
	mu      sync.Mutex
	calls   []liveUpstreamCall
	handler func(call int, body map[string]any, w http.ResponseWriter)
}

func (u *liveUpstream) record(body map[string]any) int {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.calls = append(u.calls, liveUpstreamCall{body: body})
	return len(u.calls)
}

func (u *liveUpstream) snapshot() []liveUpstreamCall {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]liveUpstreamCall(nil), u.calls...)
}

func writeSSE(w http.ResponseWriter, chunks ...map[string]any) {
	w.Header().Set("Content-Type", "text/event-stream")
	for _, chunk := range chunks {
		raw, _ := json.Marshal(chunk)
		_, _ = fmt.Fprintf(w, "data: %s\n\n", raw)
	}
	_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
}

func sseDelta(delta map[string]any) map[string]any {
	return map[string]any{"choices": []any{map[string]any{"index": 0, "delta": delta}}}
}

func startLiveAgentService(t *testing.T, upstream *liveUpstream, permissionMode string) (*Service, string) {
	t.Helper()
	s, id, _ := startLiveAgentServiceWithDB(t, upstream, permissionMode)
	return s, id
}

func startLiveAgentServiceWithDB(t *testing.T, upstream *liveUpstream, permissionMode string) (*Service, string, *gorm.DB) {
	t.Helper()
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node is not installed")
	}
	if _, err := agentRuntimeDirForTest(); err != nil {
		t.Skip(err.Error())
	}
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("REDIS_URL", "")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode upstream body: %v", err)
		}
		upstream.handler(upstream.record(body), body, w)
	}))
	t.Cleanup(server.Close)

	s, db, _, _ := creationTestService(t)
	s = New(s.repo, s.dataDir)
	t.Cleanup(func() { _ = s.Close() })
	if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": server.URL, "api_key": "test-only"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: `{"nodes":[]}`}).Error; err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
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
	if permissionMode != "" {
		req.PermissionMode = permissionMode
	}
	run, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	return s, run.ID, db
}

func waitLiveAgentTerminal(t *testing.T, s *Service, runID string) *model.CloudAgentExecution {
	t.Helper()
	deadline := time.Now().Add(90 * time.Second)
	for time.Now().Before(deadline) {
		execution, err := s.repo.CloudAgent("user", runID)
		if err != nil {
			t.Fatal(err)
		}
		if cloudAgentRunTerminal(execution.Status) {
			return execution
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatal("run did not reach a terminal state")
	return nil
}

func upstreamToolNames(body map[string]any) []string {
	names := []string{}
	tools, _ := body["tools"].([]any)
	for _, value := range tools {
		tool, _ := value.(map[string]any)
		fn, _ := tool["function"].(map[string]any)
		names = append(names, stringField(fn, "name"))
	}
	return names
}

func upstreamToolMessages(body map[string]any) []map[string]any {
	result := []map[string]any{}
	messages, _ := body["messages"].([]any)
	for _, value := range messages {
		message, _ := value.(map[string]any)
		if stringField(message, "role") == "tool" {
			result = append(result, message)
		}
	}
	return result
}

func TestCloudAgentStreamOnlyFirstVisibleTextBypassesBatch(t *testing.T) {
	for _, kind := range []string{"assistant_delta", "reasoning_delta", "task_text"} {
		t.Run(kind, func(t *testing.T) {
			s := &Service{}
			p := newTaskTextStreamPublisher(s, "user", "task")
			if kind != "task_text" {
				p = newCloudAgentStreamPublisher(s, "user", "task", kind)
			}
			commits := make(chan string, 8)
			p.sink = func(delta string) error { commits <- delta; return nil }
			defer p.Close()
			p.Publish(" ")
			if len(commits) > 0 {
				t.Fatal("whitespace counted as a visible token")
			}
			p.Publish("首🎬")
			if kind == "assistant_delta" {
				select {
				case text := <-commits:
					if text != " 首🎬" {
						t.Fatalf("corrupted prefix %q", text)
					}
				default:
					t.Fatal("first visible delta was still waiting for the batch timer")
				}
			}
			p.Publish("段")
			p.Publish("正文")
			if len(commits) != 0 {
				t.Fatal("noninitial or private deltas bypassed batching")
			}
			p.Close()
			want := " 首🎬段正文"
			if kind == "assistant_delta" {
				want = "段正文"
			}
			if len(commits) != 1 || <-commits != want {
				t.Fatal("stream did not flush the remaining batch exactly once")
			}
		})
	}
}

func TestCloudAgentStreamWakeRequiresCommittedOwnerRevision(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	s.initAgentStream()
	defer s.agentStream.close()
	run, st := agentInterjectionState(t, s, root.ID)
	st.ActiveTaskID = "generation"
	st.TaskIDs = append(st.TaskIDs, st.ActiveTaskID)
	st.Step++
	run.Status = "running"
	interjectionSaveState(t, s, db, run, &st)
	run, _ = agentInterjectionState(t, s, root.ID)
	wake, stop := s.WatchCloudAgentRun("user", root.ID)
	defer stop()
	otherUser, stopOther := s.WatchCloudAgentRun("other", root.ID)
	defer stopOther()
	otherRun, stopOtherRun := s.WatchCloudAgentRun("user", root.ID+"other")
	defer stopOtherRun()
	errRollback := errors.New("rollback after savepoint")
	err := s.repo.Transaction(func(tx *repository.Repository) error {
		if err := tx.MutateCloudAgent(run.UserID, run.ID, run.Revision, func(cur *model.CloudAgentExecution, _ *repository.Repository) error {
			cur.Status = "waiting_user"
			return nil
		}); err != nil {
			return err
		}
		if len(wake) != 0 {
			t.Fatal("woke before outer transaction committed")
		}
		return errRollback
	})
	if !errors.Is(err, errRollback) || len(wake) != 0 {
		t.Fatalf("rolled-back change published: %v", err)
	}
	var journalReads, transcriptReads int
	const callback = "test:stream_checkpoint_reads"
	if err := db.Callback().Query().After("gorm:query").Register(callback, func(tx *gorm.DB) {
		switch tx.Statement.Table {
		case "cloud_agent_event_records":
			journalReads++
		case "cloud_agent_message_records":
			transcriptReads++
		}
	}); err != nil {
		t.Fatal(err)
	}
	p := newCloudAgentStreamPublisher(s, "user", st.ActiveTaskID, "assistant_delta")
	defer p.Close()
	p.Publish("首段")
	if err := db.Callback().Query().Remove(callback); err != nil {
		t.Fatal(err)
	}
	if journalReads != 1 || transcriptReads != 1 {
		t.Fatalf("single delta read journal %d times and transcript %d times, want one each", journalReads, transcriptReads)
	}
	if len(wake) != 1 || len(otherUser) != 0 || len(otherRun) != 0 {
		t.Fatal("wake did not target exactly the subscribed account and run")
	}
	<-wake
	current, saved := agentInterjectionState(t, s, root.ID)
	if current.Revision != run.Revision+1 || current.EventCount != run.EventCount+1 ||
		len(saved.Events) == 0 || stringField(saved.Events[len(saved.Events)-1].Payload, "text") != "首段" {
		t.Fatal("notification preceded durable first delta")
	}
	s.agentStream.changed("user", root.ID, current.Revision+1)
	s.agentStream.changed("user", root.ID, current.Revision+2)
	if len(wake) != 1 {
		t.Fatal("slow consumer was not coalesced")
	}
	<-wake
	stop()
	s.agentStream.changed("user", root.ID, current.Revision+3)
	if len(wake) != 0 {
		t.Fatal("detached consumer woke up")
	}
}

func TestCloudAgentLiveRecallLessonsStreamingRoundTrip(t *testing.T) {
	upstream := &liveUpstream{}
	upstream.handler = func(call int, body map[string]any, w http.ResponseWriter) {
		if call == 1 {
			writeSSE(w,
				sseDelta(map[string]any{"role": "assistant"}),
				sseDelta(map[string]any{"reasoning_content": "The"}),
				sseDelta(map[string]any{"reasoning_content": " user"}),
				sseDelta(map[string]any{"reasoning_content": " said hello"}),
				sseDelta(map[string]any{"tool_calls": []any{map[string]any{"index": 0, "id": "call-recall", "type": "function", "function": map[string]any{"name": "recall_lessons", "arguments": ""}}}}),
				sseDelta(map[string]any{"tool_calls": []any{map[string]any{"index": 0, "function": map[string]any{"arguments": `{"topic":"用户称呼偏好"}`}}}}),
			)
			return
		}
		writeSSE(w, sseDelta(map[string]any{"content": "你好，"}), sseDelta(map[string]any{"content": "有什么可以帮你？"}))
	}
	s, runID := startLiveAgentService(t, upstream, "")
	execution := waitLiveAgentTerminal(t, s, runID)
	calls := upstream.snapshot()
	if execution.Status != "completed" {
		t.Fatalf("status=%s failure=%q calls=%d", execution.Status, execution.FailureMessage, len(calls))
	}
	if len(calls) != 2 {
		t.Fatalf("expected 2 upstream calls, got %d", len(calls))
	}
	for i, call := range calls {
		seen := map[string]bool{}
		for _, name := range upstreamToolNames(call.body) {
			if seen[name] {
				t.Fatalf("call %d sent duplicate tool %q", i+1, name)
			}
			seen[name] = true
		}
	}
	results := upstreamToolMessages(calls[1].body)
	if len(results) != 1 {
		t.Fatalf("second call should carry one tool result: %#v", results)
	}
	content := strings.TrimSpace(stringField(results[0], "content"))
	if content == "" || content == "null" {
		t.Fatalf("tool result sent to model is empty: %q", content)
	}
	full, err := s.CloudAgentRun("user", runID)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(full.Events)
	if !strings.Contains(string(raw), "The user said hello") {
		t.Fatalf("reasoning lost its spaces: %s", raw)
	}
	if !strings.Contains(string(raw), "你好，有什么可以帮你？") {
		t.Fatalf("final reply missing: %s", raw)
	}
}

func TestCloudAgentLiveRetriesTransientUpstreamFailure(t *testing.T) {
	for _, tc := range []struct {
		name     string
		code     int
		status   string
		requests int
		dispatch string
	}{
		{"unknown_500", http.StatusInternalServerError, "failed", 1, "submission_unknown"},
		{"refunded_429", http.StatusTooManyRequests, "completed", 3, "rejected_no_job"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstream := &liveUpstream{}
			upstream.handler = func(call int, body map[string]any, w http.ResponseWriter) {
				if call <= 2 {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(tc.code)
					if tc.code == http.StatusTooManyRequests {
						_, _ = w.Write([]byte(`{"error":{"message":"Rate limit","type":"rate_limit_exceeded","code":"rate_limit_exceeded"}}`))
					} else {
						_, _ = w.Write([]byte(`{"error":{"message":"Upstream gateway error","type":"api_error"}}`))
					}
					return
				}
				writeSSE(w, sseDelta(map[string]any{"content": "重试后成功"}))
			}
			s, runID, db := startLiveAgentServiceWithDB(t, upstream, "")
			execution := waitLiveAgentTerminal(t, s, runID)
			if calls := len(upstream.snapshot()); execution.Status != tc.status || calls != tc.requests {
				t.Fatalf("HTTP %d: status=%s failure=%q calls=%d want=%d", tc.code, execution.Status, execution.FailureMessage, calls, tc.requests)
			}
			state, err := cloudAgentDecode(execution)
			if err != nil || len(state.TaskIDs) != tc.requests+1 || state.TaskIDs[0] != runID {
				t.Fatalf("unexpected task history: %v %v", state.TaskIDs, err)
			}
			var count int64
			if err := db.Model(&model.BillingOrder{}).Where("user_id = ?", "user").Count(&count).Error; err != nil || count != int64(tc.requests) {
				t.Fatalf("orders=%d want=%d err=%v", count, tc.requests, err)
			}
			for i, id := range state.TaskIDs[1:] {
				task, err := s.repo.TaskForUser("user", id)
				if err != nil || task.AgentRunID != runID || task.Operation != cloudAgentStepOperation {
					t.Fatalf("wrong task binding: %q %v", id, err)
				}
				attempts, err := s.repo.RouteAttempts(id, task.RouteRun)
				if err != nil || len(attempts) != 1 {
					t.Fatalf("attempts=%d err=%v", len(attempts), err)
				}
				wantDispatch, wantCode, wantBilling := tc.dispatch, tc.code, model.BillingStatusRefunded
				if i == 2 {
					wantDispatch, wantCode, wantBilling = "accepted", http.StatusOK, model.BillingStatusSettled
				}
				if attempts[0].DispatchState != wantDispatch {
					t.Fatalf("HTTP %d dispatch=%q want=%q", wantCode, attempts[0].DispatchState, wantDispatch)
				}
				log, err := s.repo.LatestAPICallForTask(id)
				if err != nil || log.StatusCode != wantCode {
					t.Fatalf("API status=%d want=%d err=%v", log.StatusCode, wantCode, err)
				}
				// The worker records the terminal task and settles the order separately.
				deadline := time.Now().Add(5 * time.Second)
				for {
					order, err := s.repo.BillingOrder(task.BillingOrderID)
					if err != nil || order.TaskID != id || order.UserID != "user" {
						t.Fatalf("order binding: %v", err)
					}
					if order.Status == wantBilling {
						if order.AmountMicrocredits != 100 || (wantBilling == model.BillingStatusRefunded && order.RefundedAmountMicrocredits != 100) {
							t.Fatalf("order=%s amount=%d refunded=%d", order.Status, order.AmountMicrocredits, order.RefundedAmountMicrocredits)
						}
						break
					}
					if time.Now().After(deadline) {
						t.Fatalf("order=%s want=%s", order.Status, wantBilling)
					}
					time.Sleep(20 * time.Millisecond)
				}
				if tc.code == 500 {
					diag := taskExecutionDiagnostic(task)
					policy, err := s.cloudAgentTaskRecovery(task)
					if err != nil || diag == nil || diag.RetryClass != "reconcile_submission" || diag.SubmissionOutcome != "unknown" || policy.Action != "query_original" || policy.Automatic || !strings.Contains(execution.FailureMessage, id) {
						t.Fatalf("unresolved submission bypassed reconciliation: %+v %+v %v", diag, policy, err)
					}
				}
			}
		})
	}
}

func TestCloudAgentLiveDoesNotRetryRejectedRequest(t *testing.T) {
	upstream := &liveUpstream{}
	upstream.handler = func(call int, body map[string]any, w http.ResponseWriter) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":{"message":"bad request","type":"invalid_request_error"}}`))
	}
	s, runID := startLiveAgentService(t, upstream, "")
	execution := waitLiveAgentTerminal(t, s, runID)
	if execution.Status != "failed" {
		t.Fatalf("expected failure, got %s", execution.Status)
	}
	if calls := len(upstream.snapshot()); calls != 1 {
		t.Fatalf("400 must not be retried, got %d upstream calls", calls)
	}
	if strings.Contains(strings.ToLower(execution.FailureMessage), "pi ") {
		t.Fatalf("failure message exposes runtime name: %q", execution.FailureMessage)
	}
}
