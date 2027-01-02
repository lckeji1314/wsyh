package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// approvalPauseRoot 建立 Pi 模式的运行（root 任务不占活动任务位，模型步走 /model 桥）。
func approvalPauseRoot(t *testing.T) (*Service, *gorm.DB, *CloudAgentRun) {
	t.Helper()
	s, db, _, _ := creationTestService(t)
	s.legacyCloudAgentRootTask = false
	if err := db.Create(&model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: `{"nodes":[]}`}).Error; err != nil {
		t.Fatal(err)
	}
	root, err := s.CreateCloudAgentRun("user", agentTestRequest(), "")
	if err != nil {
		t.Fatal(err)
	}
	return s, db, root
}

// 仅供构造不含模型声明的工具单测读取回执；生产桥接必须核对原始声明。
func cloudAgentToolMessage(state *cloudAgentRuntime, callID string) (string, bool) {
	for index := len(state.Canonical.Messages) - 1; index >= 0; index-- {
		message := state.Canonical.Messages[index]
		if stringField(message, "role") == "tool" && stringField(message, "tool_call_id") == callID {
			return stringField(message, "content"), true
		}
	}
	return "", false
}

// A retried /tool must match the latest declaration, including the original
// arguments. A reused ID in a later model step does not identify the old result.
func TestCloudAgentPiToolReplayMatchesLatestDeclaration(t *testing.T) {
	s, db, root := approvalPauseRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	call := cloudAgentCall{ID: "reused"}
	call.Function.Name, call.Function.Arguments = "canvas_get_state", "{}"
	const receipt = `{"revision":42}`
	run.Status = "running"
	state.Calls, state.CallIndex = []cloudAgentCall{call}, 1
	state.Canonical.Messages = append(state.Canonical.Messages,
		map[string]any{"role": "assistant", "tool_calls": []cloudAgentCall{call}},
		map[string]any{"role": "tool", "tool_call_id": call.ID, "content": receipt},
	)
	approvalPauseSaveState(t, s, db, run, &state)
	otherArgs, otherTool := call, call
	otherArgs.Function.Arguments = `{"depth":1}`
	otherTool.Function.Name = "canvas_list_node_types"
	for _, wrong := range []cloudAgentCall{otherArgs, otherTool} {
		if result, err := s.executeCloudAgentRuntimeTool(t.Context(), "user", root.ID, wrong); err == nil {
			t.Errorf("replayed receipt for another call: %+v", result)
		}
	}
	result, err := s.executeCloudAgentRuntimeTool(t.Context(), "user", root.ID, call)
	if err != nil || result.(map[string]any)["content"] != receipt {
		t.Fatalf("lost committed result: %+v, %v", result, err)
	}
	run, state = agentInterjectionState(t, s, root.ID)
	state.Calls, state.CallIndex = []cloudAgentCall{otherTool}, 0
	state.Canonical.Messages = append(state.Canonical.Messages, map[string]any{"role": "assistant", "tool_calls": state.Calls})
	approvalPauseSaveState(t, s, db, run, &state)
	if _, err := s.executeCloudAgentRuntimeTool(t.Context(), "user", root.ID, call); err == nil {
		t.Error("replayed old result after a newer declaration of the same ID")
	}
	result, err = s.executeCloudAgentRuntimeTool(t.Context(), "user", root.ID, otherTool)
	_, state = agentInterjectionState(t, s, root.ID)
	if err != nil || result.(map[string]any)["content"] == receipt || state.CallIndex != 1 {
		t.Fatalf("new declaration skipped: cursor=%d err=%v", state.CallIndex, err)
	}
}

func TestCloudAgentPiToolCallbacksBoundToModelTask(t *testing.T) {
	s, db, root := approvalPauseRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	call := cloudAgentCall{ID: "same-call"}
	call.Function.Name, call.Function.Arguments = "canvas_get_state", "{}"
	run.Status = "running"
	state.Calls, state.CallIndex = []cloudAgentCall{call}, 0
	state.TaskIDs = append(state.TaskIDs, "step-1", "step-2")
	state.PiModelTaskID = "step-2"
	old := call
	old.ID = "old-call"
	state.Canonical.Messages = append(state.Canonical.Messages,
		map[string]any{"role": "assistant", "tool_calls": []cloudAgentCall{old, call}},
		map[string]any{"role": "tool", "tool_call_id": old.ID, "content": "unrelated"},
		map[string]any{"role": "tool", "tool_call_id": call.ID, "content": "old"},
		map[string]any{"role": "assistant", "tool_calls": state.Calls},
	)
	if result := cloudAgentPiRecordedToolResult(&state, old); result != nil {
		t.Fatal("a current task ID replayed an unrelated older receipt")
	}
	approvalPauseSaveState(t, s, db, run, &state)
	before, _ := agentInterjectionState(t, s, root.ID)
	payload := map[string]json.RawMessage{
		"callId": json.RawMessage(`"same-call"`), "name": json.RawMessage(`"canvas_get_state"`), "arguments": json.RawMessage(`{}`),
	}
	event := map[string]any{"callId": call.ID, "toolName": call.Function.Name, "error": "invalid", "arguments": map[string]any{}}
	for _, task := range []string{"", "step-1"} {
		if task != "" {
			payload["modelTaskId"] = json.RawMessage(`"step-1"`)
			event["modelTaskId"] = task
		}
		if _, err := s.cloudAgentPiTool(t.Context(), "user", root.ID, payload); err == nil {
			t.Fatalf("accepted stale /tool for %q", task)
		}
		if _, err := s.handlePiToolValidationFailure("user", root.ID, event); err == nil {
			t.Fatalf("accepted stale validation for %q", task)
		}
	}
	event["modelTaskId"], event["arguments"] = "step-2", map[string]any{"depth": 1}
	if _, err := s.handlePiToolValidationFailure("user", root.ID, event); err == nil {
		t.Fatal("accepted validation with different arguments")
	}
	after, _ := agentInterjectionState(t, s, root.ID)
	if before.Revision != after.Revision {
		t.Fatal("stale callback changed checkpoint")
	}
	event["arguments"] = map[string]any{}
	for i := 0; i < 2; i++ {
		if _, err := s.handlePiToolValidationFailure("user", root.ID, event); err != nil {
			t.Fatal(err)
		}
	}
	after, state = agentInterjectionState(t, s, root.ID)
	if state.CallIndex != 1 || after.Revision != before.Revision+1 {
		t.Fatal("validation did not advance the cursor exactly once")
	}
	payload["modelTaskId"] = json.RawMessage(`"step-2"`)
	result, err := s.cloudAgentPiTool(t.Context(), "user", root.ID, payload)
	if err != nil || result.(map[string]any)["isError"] != true {
		t.Fatalf("missing current validation receipt: %v, %v", result, err)
	}
}

// A lease transfer leaves the public revision unchanged. A late bridge callback
// cannot be rejected by revision checks alone, including after a CAS retry.
func TestCloudAgentPiRunnerEventFence(t *testing.T) {
	s, db, root := approvalPauseRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	run.Status = "running"
	call := cloudAgentCall{ID: "test-rejected"}
	call.Function.Name, call.Function.Arguments = "canvas_get_state", "{}"
	state.Calls, state.CallIndex = []cloudAgentCall{call}, 0
	state.TaskIDs = append(state.TaskIDs, "step-1")
	state.PiModelTaskID = "step-1"
	state.Canonical.Messages = append(state.Canonical.Messages, map[string]any{"role": "assistant", "tool_calls": state.Calls})
	approvalPauseSaveState(t, s, db, run, &state)
	claim := func(token string) context.Context {
		t.Helper()
		if ok, err := s.repo.ClaimCloudAgentRunner("user", root.ID, token, time.Minute); err != nil || !ok {
			t.Fatalf("runner claim failed: held=%v err=%v", ok, err)
		}
		return repository.WithCloudAgentRunner(t.Context(), root.ID, token)
	}
	stale := claim("first")
	if err := s.repo.ReleaseCloudAgentRunner("user", root.ID, "first"); err != nil {
		t.Fatal(err)
	}
	active := claim("replacement")
	before, _ := agentInterjectionState(t, s, root.ID)
	send := func(ctx context.Context, kind string) error {
		payload := map[string]json.RawMessage{
			"type": json.RawMessage(fmt.Sprintf("%q", kind)), "role": json.RawMessage(`"assistant"`),
			"modelTaskId": json.RawMessage(`"step-1"`), "callId": json.RawMessage(`"test-rejected"`),
			"toolName": json.RawMessage(`"canvas_get_state"`), "arguments": json.RawMessage(`{}`),
			"error": json.RawMessage(`"invalid"`), "delta": json.RawMessage(`"late"`),
		}
		_, err := s.cloudAgentPiEvent(ctx, "user", root.ID, payload)
		return err
	}
	for _, kind := range []string{"message_start", "message_delta", "message_end", "error", "compaction_start", "compaction_end", "tool_validation_failed"} {
		if err := send(stale, kind); !errors.Is(err, repository.ErrCloudAgentRunnerLost) {
			t.Fatalf("%s accepted stale owner: %v", kind, err)
		}
	}
	after, state := agentInterjectionState(t, s, root.ID)
	if after.Revision != before.Revision || after.EventCount != before.EventCount || state.CallIndex != 0 || state.PiAssistantResponses != 0 || state.LastError != "" {
		t.Fatal("late event changed the successor's checkpoint")
	}
	for _, kind := range []string{"message_start", "message_end", "tool_validation_failed", "tool_validation_failed"} {
		if err := send(active, kind); err != nil {
			t.Fatalf("%s rejected successor: %v", kind, err)
		}
	}
	after, state = agentInterjectionState(t, s, root.ID)
	if after.Revision != before.Revision+3 || state.CallIndex != 1 || state.PiAssistantResponses != 1 || state.IsGenerating {
		t.Fatalf("incorrect committed controls: revision=%d call=%d responses=%d", after.Revision, state.CallIndex, state.PiAssistantResponses)
	}
	state.Canonical.Messages = []map[string]any{{"role": "user", "content": "问题"}, {"role": "assistant", "content": "已回复"}}
	state.Calls, state.CallIndex = nil, 0
	approvalPauseSaveState(t, s, db, after, &state)
	before, _ = agentInterjectionState(t, s, root.ID)
	s.settleCloudAgentPiFinalAnswerContext(stale, "user", root.ID)
	after, _ = agentInterjectionState(t, s, root.ID)
	if after.Revision != before.Revision || after.Status != "running" {
		t.Fatal("late owner closed the successor's turn")
	}
	s.settleCloudAgentPiFinalAnswerContext(active, "user", root.ID)
	after, _ = agentInterjectionState(t, s, root.ID)
	if after.Status != "completed" {
		t.Fatal("successor failed to complete the turn")
	}
}

func TestCloudAgentPiRetryYieldsToDurableWaiters(t *testing.T) {
	run := &model.CloudAgentExecution{Status: "waiting_approval"}
	call := cloudAgentCall{ID: "media"}
	call.Function.Name, call.Function.Arguments = "generate_media", `{"size":"1:1"}`
	edited := call
	edited.Function.Arguments = `{"size":"16:9"}`
	state := cloudAgentRuntime{Calls: []cloudAgentCall{edited}, Approval: &cloudAgentApproval{ID: "approved", Call: edited}}
	state.Canonical.Messages = []map[string]any{{"role": "assistant", "tool_calls": []cloudAgentCall{call}}}
	if cloudAgentPiCanStartTool(run, &state) || cloudAgentPiToolPause(run, &state, call)["reason"] != "awaiting_approval" {
		t.Fatal("original callback bypassed edited approval")
	}
	run.Status, state.Approval.Decision, state.MediaTaskID = "running", "approve", "paid"
	if cloudAgentPiCanStartTool(run, &state) || cloudAgentPiToolPause(run, &state, call)["reason"] != "awaiting_media" {
		t.Fatal("original callback bypassed an already submitted task")
	}
	automatic := cloudAgentRuntime{Calls: []cloudAgentCall{call}, MediaTaskID: state.MediaTaskID}
	run.ID, run.UserID = "auto-run", "user"
	s := &Service{approvedMediaClosed: true} // inspect the bridge response without starting a background waiter
	ctx := repository.WithCloudAgentRunner(context.Background(), run.ID, "holder")
	if pause := s.pauseCloudAgentPiTool(ctx, run, &automatic, call); pause["reason"] != "awaiting_media" || pause["approvalId"] != nil {
		t.Fatalf("automatic media should yield without inventing an approval: %v", pause)
	}
	if s.pauseCloudAgentPiTool(ctx, run, &automatic, edited) != nil || s.pauseCloudAgentPiTool(context.Background(), run, &automatic, call) != nil {
		t.Fatal("automatic handoff needs a matching call and runner")
	}
	state.MediaTaskID = ""
	state.MediaBatch = &cloudAgentMediaBatch{ID: "batch", CallID: call.ID, Phase: cloudAgentMediaBatchPhaseRunning}
	if cloudAgentPiCanStartTool(run, &state) || cloudAgentPiToolPause(run, &state, call)["reason"] != "awaiting_media_batch" {
		t.Fatal("original callback bypassed an active batch")
	}
	run.Status = "waiting_user"
	call.Function.Name, call.Function.Arguments = "workspace_open", "{}"
	state = cloudAgentRuntime{Calls: []cloudAgentCall{call}, CallIndex: 1, PendingPageObservation: &cloudAgentPageObservation{CallID: call.ID}}
	state.Canonical.Messages = []map[string]any{
		{"role": "assistant", "tool_calls": state.Calls},
		{"role": "tool", "tool_call_id": call.ID, "content": `{"status":"requested"}`},
	}
	if cloudAgentPiCanStartTool(run, &state) || cloudAgentPiRecordedToolResult(&state, call)["reason"] != "awaiting_browser" {
		t.Fatal("a page request receipt was treated as a browser confirmation")
	}
}

func TestCloudAgentPiLateCallbacksCannotConsumeApprovedCall(t *testing.T) {
	s, runID, approvalID := approvalFollowUpFixture(t)
	key := cloudAgentApprovalFollowUpKey(runID, approvalID)
	if !s.claimCloudAgentApprovalFollowUp(key) {
		t.Fatal("cannot claim approval")
	}
	defer s.releaseCloudAgentApprovalFollowUp(key)
	if err := s.DecideCloudAgentApproval("user", runID, approvalID, "approve", ""); err != nil {
		t.Fatal(err)
	}
	before, state := agentInterjectionState(t, s, runID)
	call := state.Approval.Call
	result, err := s.executeCloudAgentRuntimeTool(t.Context(), "user", runID, call)
	if err != nil || result.(map[string]any)["pause"] != true {
		t.Errorf("late /tool should yield to the approval owner: %+v, %v", result, err)
	}
	if _, err := s.handlePiToolValidationFailure("user", runID, map[string]any{
		"callId": call.ID, "toolName": call.Function.Name, "error": "stale validation",
	}); err == nil {
		t.Error("late validation was accepted for an approved call")
	}
	after, state := agentInterjectionState(t, s, runID)
	if before.Revision != after.Revision || !cloudAgentApprovedCallPending(after, &state, approvalID) {
		t.Fatalf("approval changed after stale callbacks: revision %d -> %d, approval=%+v", before.Revision, after.Revision, state.Approval)
	}
}

func TestCloudAgentPiSessionModelApprovalPause(t *testing.T) {
	for _, tc := range []struct {
		name           string
		invalidPurpose bool
		earlyEOF       bool
	}{
		{name: "approval wait is a pause"},
		{name: "early EOF preserves durable approval", earlyEOF: true},
		{name: "unrelated model error remains a failure", invalidPurpose: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, db, root := approvalPauseRoot(t)
			run, state := agentInterjectionState(t, s, root.ID)
			// A run already waiting before admission must not start Node.
			// Exercise the separate in-flight race by pausing after the
			// runtime received its request but before the bridge callback.
			dispatched := make(chan struct{}, 1)
			staged := make(chan struct{})
			payload := approvalPauseModelPayload(t, []map[string]any{{"role": "user", "content": "继续"}})
			if tc.invalidPurpose {
				payload["purpose"] = json.RawMessage(`"invalid-purpose"`)
			}
			type callbackResult struct {
				status int
				paused bool
				err    error
			}
			callback := make(chan callbackResult, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var request cloudAgentPiProcessRequest
				if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
					callback <- callbackResult{err: err}
					http.Error(w, "invalid fixture request", 500)
					return
				}
				dispatched <- struct{}{}
				select {
				case <-staged:
				case <-r.Context().Done():
					return
				}
				raw, _ := json.Marshal(payload)
				req, _ := http.NewRequestWithContext(r.Context(), "POST", request.BridgeURL+"/model", strings.NewReader(string(raw)))
				req.Header.Set("Authorization", "Bearer "+request.BridgeToken)
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					callback <- callbackResult{err: err}
					http.Error(w, "fixture callback failed", 500)
					return
				}
				defer resp.Body.Close()
				var result map[string]any
				err = json.NewDecoder(resp.Body).Decode(&result)
				callback <- callbackResult{status: resp.StatusCode, paused: result["pause"] == true, err: err}
				w.Header().Set("Content-Type", "application/x-ndjson")
				if resp.StatusCode != 200 {
					_ = json.NewEncoder(w).Encode(map[string]any{"event": "runtime_error", "message": fmt.Sprint(result["error"])})
					return
				}
				if !tc.earlyEOF {
					_, _ = fmt.Fprintln(w, `{"event":"settled"}`)
				}
			}))
			defer server.Close()
			t.Setenv("YINGCE_AGENT_URL", server.URL)
			t.Setenv("YINGCE_AGENT_TOKEN", strings.Repeat("t", 32))
			t.Setenv("YINGCE_AGENT_BRIDGE_HOST", "127.0.0.1")
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			done := make(chan error, 1)
			go func() { done <- s.runCloudAgentPiSession(ctx, "user", root.ID) }()
			select {
			case <-dispatched:
			case err := <-done:
				t.Fatalf("runtime ended before dispatch: %v", err)
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			approvalPauseStage(t, s, db, run, &state)
			before, _ := agentInterjectionState(t, s, root.ID)
			close(staged)
			err := <-done
			select {
			case got := <-callback:
				if got.err != nil {
					t.Fatal(got.err)
				}
				if tc.invalidPurpose {
					// 其他模型错误不能伪装成暂停信号；会话层的错误随后由持久化的审批等待接管。
					if got.status != 422 || got.paused {
						t.Fatalf("real model error was turned into a pause: err=%v callback=%+v", err, got)
					}
				} else if err != nil || got.status != 200 || !got.paused {
					t.Fatalf("approval became a runtime failure: err=%v callback=%+v", err, got)
				}
			default:
				t.Fatalf("runtime callback not reached: %v", err)
			}
			after, stateAfter := agentInterjectionState(t, s, root.ID)
			if after.Status != "waiting_approval" || stateAfter.Approval == nil || stateAfter.Approval.ID != "ap-1" || after.Revision != before.Revision || after.FailureMessage != "" {
				t.Fatalf("pending approval was changed: status=%s revision=%d failure=%q", after.Status, after.Revision, after.FailureMessage)
			}
			var steps int64
			if err := db.Model(&model.Task{}).Where("agent_run_id = ? AND operation = ?", root.ID, cloudAgentStepOperation).Count(&steps).Error; err != nil {
				t.Fatal(err)
			}
			if steps != 0 {
				t.Fatalf("approval wait scheduled %d model tasks", steps)
			}
		})
	}
}

// approvalPauseStage 把运行摆进等待审批状态：挂起的工具调用与审批一一对应
// （检查点校验要求 Approval.Call 与 Calls[CallIndex] 一致）。
func approvalPauseStage(t *testing.T, s *Service, db *gorm.DB, run *model.CloudAgentExecution, state *cloudAgentRuntime) {
	t.Helper()
	call := cloudAgentCall{ID: "call-1"}
	call.Function.Name = "generate_media"
	call.Function.Arguments = "{}"
	run.Status = "waiting_approval"
	state.Calls = []cloudAgentCall{call}
	state.CallIndex = 0
	state.Approval = &cloudAgentApproval{ID: "ap-1", Call: call}
	if state.Decisions == nil {
		state.Decisions = map[string]string{}
	}
	approvalPauseSaveState(t, s, db, run, state)
}

// approvalPauseSaveState 用生产同款 CAS 路径落库改过的运行态（直接 db.Save 会把
// Transcript 关联行追加而不是替换，污染下一次 decode 的 canonical）。
func approvalPauseSaveState(t *testing.T, s *Service, db *gorm.DB, run *model.CloudAgentExecution, state *cloudAgentRuntime) {
	t.Helper()
	if err := s.repo.MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		current.Status = run.Status
		return cloudAgentSave(current, state)
	}); err != nil {
		t.Fatal(err)
	}
}

// approvalPauseModelPayload 组装运行时风格的 /model 请求（conversation）。
func approvalPauseModelPayload(t *testing.T, messages []map[string]any) map[string]json.RawMessage {
	t.Helper()
	encoded, err := json.Marshal(messages)
	if err != nil {
		t.Fatal(err)
	}
	return map[string]json.RawMessage{
		"modelId":       json.RawMessage(`"text-test"`),
		"purpose":       json.RawMessage(`"conversation"`),
		"messages":      encoded,
		"thinkingLevel": json.RawMessage(`"off"`),
	}
}

// 运行时在审批暂停后中止会话是异步的，可能抢在中止生效前再请求一步模型。
// 这一步不能入队：否则多计一次费，返回的新工具调用还会顶掉待审批的调用，
// 让整轮以「approval does not match current call」的检查点校验失败收场。
func TestCloudAgentPiModelStepRefusedWhileAwaitingApproval(t *testing.T) {
	s, db, root := approvalPauseRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	approvalPauseStage(t, s, db, run, &state)
	before, stateBefore := agentInterjectionState(t, s, root.ID)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	messages := []map[string]any{{"role": "user", "content": []any{map[string]any{"type": "text", "text": "继续"}}}}
	_, err := s.cloudAgentPiModel(ctx, "user", root.ID, approvalPauseModelPayload(t, messages))
	if !errors.Is(err, errCloudAgentAwaitingApproval) {
		t.Fatalf("model step during approval wait: err=%v, want errCloudAgentAwaitingApproval", err)
	}

	after, stateAfter := agentInterjectionState(t, s, root.ID)
	if after.Status != "waiting_approval" || stateAfter.Approval == nil || stateAfter.Approval.ID != stateBefore.Approval.ID {
		t.Fatalf("approval was disturbed: status=%s approval=%#v", after.Status, stateAfter.Approval)
	}
	if stateAfter.Step != stateBefore.Step || stateAfter.ActiveTaskID != "" || after.Revision != before.Revision {
		t.Fatalf("a model step was scheduled: step %d→%d activeTask=%q revision %d→%d", stateBefore.Step, stateAfter.Step, stateAfter.ActiveTaskID, before.Revision, after.Revision)
	}
	var steps int64
	if err := db.Model(&model.Task{}).Where("agent_run_id = ? AND operation = ?", root.ID, cloudAgentStepOperation).Count(&steps).Error; err != nil {
		t.Fatal(err)
	}
	if steps != 0 {
		t.Fatalf("%d billable model step task(s) were created while awaiting approval", steps)
	}
}
