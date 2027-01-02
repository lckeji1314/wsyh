package app

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

func TestCloudAgentPiModelAdmissionWhilePaused(t *testing.T) {
	for _, mode := range []string{"awaiting_user", "awaiting_browser", "approved_pending", "old_contract"} {
		t.Run(mode, func(t *testing.T) {
			s, db, root := approvalPauseRoot(t)
			run, state := agentInterjectionState(t, s, root.ID)
			switch mode {
			case "awaiting_user", "awaiting_browser":
				run.Status = "waiting_user"
				if mode == "awaiting_browser" {
					state.PendingPageObservation = &cloudAgentPageObservation{CallID: "page-1", Tool: "workspace_control"}
				}
			case "approved_pending":
				approvalPauseStage(t, s, db, run, &state)
				run, state = agentInterjectionState(t, s, root.ID)
				run.Status = "running"
				state.Approval.Decision = "approve"
			case "old_contract":
				state.Policy.CompilerVersion = "legacy-compiler"
			}
			approvalPauseSaveState(t, s, db, run, &state)
			before, _ := agentInterjectionState(t, s, root.ID)
			if _, err := s.loadCloudAgentPiStepState("user", root.ID, &state); err == nil {
				t.Error("late /model passed the execution guard")
			} else if mode == "approved_pending" && !errors.Is(err, errCloudAgentAwaitingApproval) {
				t.Errorf("approved call should still be paused: %v", err)
			} else if (mode == "awaiting_browser" || mode == "awaiting_user") && !errors.Is(err, cloudAgentPiPause(mode)) {
				t.Errorf("wrong pause reason: got %v, want %s", err, mode)
			}
			payload := approvalPauseModelPayload(t, []map[string]any{{"role": "user", "content": "continue"}})
			payload["contextUsage"] = json.RawMessage(`{"tokens":1000,"contextWindow":8192}`)
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			if _, err := s.cloudAgentPiModel(ctx, "user", root.ID, payload); err == nil || errors.Is(err, context.DeadlineExceeded) {
				t.Errorf("late /model did not stop before scheduling: %v", err)
			}
			after, _ := agentInterjectionState(t, s, root.ID)
			if after.Revision != before.Revision || after.ActiveTaskID != "" {
				t.Fatalf("paused or obsolete run mutated: revision=%d→%d task=%s", before.Revision, after.Revision, after.ActiveTaskID)
			}
		})
	}
}

func TestCloudAgentPiModelDeliversToolBatchIdentity(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	result := interjectionModelStep(t, s, db, "user", root.ID,
		[]map[string]any{{"role": "user", "content": "read"}},
		`{"toolCalls":[{"id":"read-1","function":{"name":"canvas_get_state","arguments":"{}"}}]}`)
	_, state := agentInterjectionState(t, s, root.ID)
	if state.PiModelTaskID == "" || state.PiModelTaskID != result["modelTaskId"] || !cloudAgentContainsString(state.TaskIDs, state.PiModelTaskID) {
		t.Fatalf("missing durable identity for model tool batch: saved=%q delivered=%v", state.PiModelTaskID, result["modelTaskId"])
	}
}

func TestCloudAgentPiReceiptPromptWithoutFirstSnapshot(t *testing.T) {
	const prompt = "已审批并完成，勿重复提交"
	canonical := canonicalAgentRequest{Messages: []map[string]any{
		{"role": "user", "content": "开始"}, canonicalCallMessage("a"),
		{"role": "tool", "tool_call_id": "a", "content": "done"},
	}}
	messages := []map[string]any{{"role": "user", "content": prompt}}
	got, err := cloudAgentPiCanonicalForModelRequest(messages, canonical)
	if err != nil {
		t.Fatal(err)
	}
	cloudAgentPiRestoreReceiptPrompt(&got, messages, "unrelated")
	if len(got.Messages) != 3 {
		t.Fatal("accepted an unrelated resume prompt")
	}
	for range 2 {
		cloudAgentPiRestoreReceiptPrompt(&got, messages, prompt)
	}
	if len(got.Messages) != 4 || got.Messages[3]["content"] != prompt {
		t.Fatal("receipt prompt must be delivered once after a lost snapshot")
	}
}

func TestCloudAgentPiRetainsBrowserReceiptOnResume(t *testing.T) {
	receipt := pageObservationContent(CloudAgentPageObservationRequest{Action: "read", Message: "verified page"})
	existing := canonicalAgentRequest{Messages: []map[string]any{
		{"role": "user", "content": "inspect"},
		{"role": "assistant", "tool_calls": []any{map[string]any{"id": "page", "function": map[string]any{"name": "workspace_control", "arguments": "{}"}}}},
		{"role": "tool", "tool_call_id": "page", "content": "requested"},
		{"role": "user", "content": receipt, cloudAgentContextSourceKey: "browser_page_observation", "pageObservationCallId": "page"},
	}}
	for _, resume := range []string{"inspect", receipt} {
		messages := []map[string]any{
			{"role": "user", "content": "inspect"},
			{"role": "assistant", "content": []any{runtimeToolCallPart("page", "workspace_control")}},
			{"role": "toolResult", "toolCallId": "page", "toolName": "workspace_control", "content": "requested"},
			{"role": "user", "content": resume},
		}
		result, err := cloudAgentPiCanonicalForModelRequest(messages, existing)
		if err != nil {
			t.Fatal(err)
		}
		count := 0
		for _, message := range result.Messages {
			if runtimeContentText(message["content"]) == receipt {
				count++
				if message[cloudAgentContextSourceKey] != "browser_page_observation" || message["pageObservationCallId"] != "page" {
					t.Errorf("lost browser provenance: %+v", message)
				}
			}
		}
		if count != 1 {
			t.Fatalf("browser receipt delivered %d times: %+v", count, result.Messages)
		}
	}
}

func TestCloudAgentPiCompactionSummaryUsesStandardStepWithoutAssistantEvent(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	s.disablePiRuntime = true
	root, err := s.CreateCloudAgentRun("user", agentTestRequest(), "")
	if err != nil {
		t.Fatal(err)
	}
	initialRun, err := s.repo.CloudAgent("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	initialState, err := cloudAgentDecode(initialRun)
	if err != nil {
		t.Fatal(err)
	}

	messages := []map[string]any{
		{"role": "system", "content": []any{map[string]any{"type": "text", "text": cloudAgentCompactionSummarySystemPromptPrefix + " Summarize the conversation."}}},
		{"role": "user", "content": []any{map[string]any{"type": "text", "text": "<conversation>Earlier context</conversation>"}}},
	}
	encodedMessages, err := json.Marshal(messages)
	if err != nil {
		t.Fatal(err)
	}
	payload := map[string]json.RawMessage{
		"messages":      encodedMessages,
		"thinkingLevel": json.RawMessage(`"off"`),
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	type outcome struct {
		result any
		err    error
	}
	done := make(chan outcome, 1)
	go func() {
		result, stepErr := s.cloudAgentPiModel(ctx, "user", root.ID, payload)
		done <- outcome{result: result, err: stepErr}
	}()

	var taskID string
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		stored, readErr := s.repo.CloudAgent("user", root.ID)
		if readErr != nil {
			t.Fatal(readErr)
		}
		state, decodeErr := cloudAgentDecode(stored)
		if decodeErr != nil {
			t.Fatal(decodeErr)
		}
		if state.ActiveTaskID != "" && state.ActiveTaskID != initialState.ActiveTaskID {
			taskID = state.ActiveTaskID
			break
		}
		select {
		case got := <-done:
			t.Fatalf("summary model bridge returned before scheduling: result=%v err=%v", got.result, got.err)
		case <-time.After(25 * time.Millisecond):
		}
	}
	if taskID == "" {
		t.Fatal("summary model step was never scheduled")
	}

	var task model.Task
	if err := db.First(&task, "id = ?", taskID).Error; err != nil {
		t.Fatal(err)
	}
	if task.Operation != cloudAgentStepOperation {
		t.Fatalf("summary operation = %q, want standard %q", task.Operation, cloudAgentStepOperation)
	}
	var input map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		t.Fatalf("decode scheduled model input: %v", err)
	}
	agentRequests, _ := input["agentRequests"].(map[string]any)
	canonical, _ := agentRequests["canonical"].(map[string]any)
	canonicalMessages, _ := canonical["messages"].([]any)
	if len(canonicalMessages) == 0 {
		t.Fatalf("scheduled summary request has no canonical messages: %#v", canonical)
	}
	firstMessage, _ := canonicalMessages[0].(map[string]any)
	if stringField(firstMessage, "role") != "system" || !strings.HasPrefix(stringField(firstMessage, "content"), cloudAgentCompactionSummarySystemPromptPrefix) {
		t.Fatalf("Pi summary system prompt was not preserved: %#v", firstMessage)
	}
	var streaming canvasGenerationInput
	if err := json.Unmarshal([]byte(task.InputJSON), &streaming); err != nil {
		t.Fatal(err)
	}
	closeStream := s.setupCanvasTextStreaming(withTaskExecutionID(ctx, taskID), "user", task.Type, &streaming)
	if streaming.OnTextDelta != nil {
		streaming.OnTextDelta("private summary text")
	}
	if streaming.OnReasoningDelta != nil {
		streaming.OnReasoningDelta("private summary reasoning")
	}
	closeStream()
	if !streaming.StreamText || streaming.OnTextDelta != nil || streaming.OnReasoningDelta != nil {
		t.Error("compaction must keep upstream streaming without publishing chat deltas")
	}

	if err := db.Create(&model.ApiCallLog{
		ID: "pi-summary-usage", UserID: "user", TaskID: taskID, Capability: "text",
		Status: model.ApiCallStatusSucceeded, UsageAvailable: true,
		InputTokens: 12000, OutputTokens: 300, CachedTokens: 8000, CacheWriteTokens: 1000,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", taskID).Updates(map[string]any{
		"status":      model.TaskStatusSucceeded,
		"result_json": `{"text":"internal compaction summary","toolCalls":[]}`,
	}).Error; err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-done:
		if got.err != nil {
			t.Fatalf("summary model bridge failed: %v", got.err)
		}
		result, _ := got.result.(map[string]any)
		if result["text"] != "internal compaction summary" {
			t.Fatalf("Pi did not receive summary: %#v", got.result)
		}
		if want := (map[string]int64{"input": 3000, "output": 300, "cacheRead": 8000, "cacheWrite": 1000, "totalTokens": 12300}); !reflect.DeepEqual(result["usage"], want) {
			t.Fatalf("Pi usage must preserve upstream counts without counting cached input twice: got %#v, want %#v", result["usage"], want)
		}
	case <-ctx.Done():
		t.Fatal("summary model bridge did not return")
	}

	stored, err := s.repo.CloudAgent("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	state, err := cloudAgentDecode(stored)
	if err != nil {
		t.Fatal(err)
	}
	if state.ActiveTaskID != "" {
		t.Fatalf("summary step remained active: %q", state.ActiveTaskID)
	}
	if state.Step != initialState.Step+1 {
		t.Fatalf("summary step = %d, want %d", state.Step, initialState.Step+1)
	}
	if !reflect.DeepEqual(state.Canonical, initialState.Canonical) {
		t.Fatal("internal summary replaced canonical conversation")
	}
	if state.PiAssistantResponses != initialState.PiAssistantResponses {
		t.Fatalf("internal summary changed response count %d → %d", initialState.PiAssistantResponses, state.PiAssistantResponses)
	}
	for _, event := range state.Events {
		if (event.Type == "assistant_delta" || event.Type == "reasoning_delta") && strings.Contains(stringField(event.Payload, "text"), "private summary") {
			t.Errorf("compaction leaked into the durable stream: %s", event.Type)
		}
		if event.Type == "assistant_message" && stringField(event.Payload, "text") == "internal compaction summary" {
			t.Fatal("internal summary was published as assistant message")
		}
	}
}

func TestCloudAgentPiCompactedProjectionPreservesSummaryAndRecentToolResult(t *testing.T) {
	messages := []map[string]any{
		{"role": "compactionSummary", "summary": "Earlier decisions", "tokensBefore": 12000},
		{"role": "assistant", "content": []any{map[string]any{
			"type": "toolCall", "id": "call-recent", "name": "canvas_read", "arguments": map[string]any{"nodeId": "node-1"},
		}}},
		{"role": "toolResult", "toolCallId": "call-recent", "content": []any{map[string]any{"type": "text", "text": "recent tool result"}}},
		{"role": "user", "content": "Continue from the current state."},
	}
	existing := canonicalAgentRequest{
		Tools:          []map[string]interface{}{{"type": "function", "function": map[string]interface{}{"name": "canvas_read"}}},
		SystemPrompt:   "Agent system prompt",
		PromptCacheKey: "cache-key",
		Messages:       make([]map[string]interface{}, 8),
	}

	canonical, err := cloudAgentPiCanonicalForModelRequest(messages, existing)
	if err != nil {
		t.Fatalf("convert compacted projection: %v", err)
	}
	if len(canonical.Messages) != 5 {
		t.Fatalf("compacted projection messages = %d, want 5: %#v", len(canonical.Messages), canonical.Messages)
	}
	if stringField(canonical.Messages[1], "role") != "user" || !strings.Contains(stringField(canonical.Messages[1], "content"), "Earlier decisions") {
		t.Fatalf("compaction summary not converted: %#v", canonical.Messages[1])
	}
	if stringField(canonical.Messages[3], "role") != "tool" || stringField(canonical.Messages[3], "content") != "recent tool result" {
		t.Fatalf("recent tool result not retained: %#v", canonical.Messages[3])
	}
	if canonical.PromptCacheKey != "cache-key" {
		t.Fatalf("lost prompt cache key: %q", canonical.PromptCacheKey)
	}
}

func TestCloudAgentPiCompactionSummarySkipsOrdinaryTranscriptValidation(t *testing.T) {
	messages := []map[string]any{
		{"role": "system", "content": cloudAgentCompactionSummarySystemPromptPrefix},
		{"role": "assistant", "content": []any{map[string]any{
			"type": "toolCall", "id": "unfinished", "name": "canvas_read", "arguments": map[string]any{},
		}}},
		{"role": "user", "content": "Serialized conversation."},
	}
	canonical, err := cloudAgentPiCanonicalForModelRequest(messages, canonicalAgentRequest{
		Tools:        []map[string]interface{}{{"type": "function"}},
		SystemPrompt: "ordinary Agent system prompt",
	})
	if err != nil {
		t.Fatalf("summary request failed validation: %v", err)
	}
	if len(canonical.Tools) != 0 {
		t.Fatalf("summary request included Agent tools: %#v", canonical.Tools)
	}
	if canonical.SystemPrompt != "" || stringField(canonical.Messages[0], "content") != cloudAgentCompactionSummarySystemPromptPrefix {
		t.Fatalf("summary system prompt not isolated: %#v", canonical)
	}
}

func TestCloudAgentPiCanonicalKeepsFrozenPrefixAcrossRuntimeRestarts(t *testing.T) {
	existing := canonicalAgentRequest{
		SystemPrompt: "Frozen platform policy", PromptCacheKey: "stable-user-model-policy",
		Tools: []map[string]any{{"type": "function", "function": map[string]any{"name": "read_feedback"}}},
		Messages: []map[string]any{
			{"role": "system", "content": "Frozen platform policy"},
			{"role": "user", "content": "Earlier request"},
		},
	}
	var before canonicalAgentRequest
	for _, cwd := range []string{"/tmp/agent-runtime-first/work", "/tmp/agent-runtime-resumed/work"} {
		canonical, err := cloudAgentPiCanonicalForModelRequest([]map[string]any{
			{"role": "system", "content": "Frozen platform policy\n<cwd>" + cwd + "</cwd>"},
			{"role": "user", "content": "Earlier request"},
			{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "Earlier answer"}}},
			{"role": "system", "content": "Pi runtime metadata changed: " + cwd},
			{"role": "user", "content": "Continue"},
		}, existing)
		if err != nil {
			t.Fatal(err)
		}
		if len(canonical.Messages) != 4 || stringField(canonical.Messages[0], "content") != existing.SystemPrompt || stringField(canonical.Messages[3], "content") != "Continue" {
			t.Fatalf("provider context must use the server policy and retain the continued conversation: %#v", canonical)
		}
		if canonical.PromptCacheKey != existing.PromptCacheKey || !reflect.DeepEqual(canonical.Tools, existing.Tools) {
			t.Fatal("runtime restart changed the provider cache contract")
		}
		if before.SystemPrompt != "" && !reflect.DeepEqual(before, canonical) {
			t.Fatal("temporary runtime cwd changed the provider context")
		}
		before = canonical
	}
}

func TestCloudAgentPiContextPressureForwardsPiUsage(t *testing.T) {
	s, _, _ := agentMediaFixture(t)
	root, err := s.CreateCloudAgentRun("user", agentTestRequest(), "")
	if err != nil {
		t.Fatal(err)
	}
	tokens, percent := 120_000, 93.75
	if err := s.broadcastCloudAgentPiContextPressure("user", root.ID, &cloudAgentPiContextUsage{
		Tokens:        &tokens,
		ContextWindow: 128_000,
		Percent:       &percent,
	}); err != nil {
		t.Fatal(err)
	}

	stored, err := s.repo.CloudAgent("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	state, err := cloudAgentDecode(stored)
	if err != nil {
		t.Fatal(err)
	}
	if len(state.Events) == 0 || state.Events[len(state.Events)-1].Type != "context_pressure" {
		t.Fatalf("Pi context pressure event missing: %#v", state.Events)
	}
	payload := state.Events[len(state.Events)-1].Payload
	if payload["tokenSource"] != "pi" || payload["estimateMethod"] != "pi-sdk" || payload["readingScope"] != "pi-session" {
		t.Fatalf("unexpected Pi context source metadata: %#v", payload)
	}
	if got := payload["estimatedInputTokens"]; got != float64(tokens) {
		t.Fatalf("estimatedInputTokens = %#v, want %d", got, tokens)
	}
	if got := payload["pressureRatio"]; got != percent/100 {
		t.Fatalf("pressureRatio = %#v, want %v", got, percent/100)
	}
}

func TestCloudAgentTransientModelFailureDoesNotOverridePermanentHTTPStatus(t *testing.T) {
	cases := []struct {
		name string
		call model.ApiCallLog
		want bool
	}{
		{
			name: "http 200 business error is transient",
			call: model.ApiCallLog{Status: model.ApiCallStatusFailed, StatusCode: 200, ErrorCode: "api_error"},
			want: true,
		},
		{
			name: "http 400 business error is permanent",
			call: model.ApiCallLog{Status: model.ApiCallStatusFailed, StatusCode: 400, ErrorCode: "api_error"},
			want: false,
		},
		{
			name: "http 401 authentication error is permanent",
			call: model.ApiCallLog{Status: model.ApiCallStatusFailed, StatusCode: 401, ErrorCode: "authentication"},
			want: false,
		},
		{
			name: "successful call is never transient",
			call: model.ApiCallLog{Status: model.ApiCallStatusSucceeded, StatusCode: 200, ErrorCode: "api_error"},
			want: false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := cloudAgentTransientModelFailure(tc.call); got != tc.want {
				t.Fatalf("cloudAgentTransientModelFailure() = %v, want %v for %#v", got, tc.want, tc.call)
			}
		})
	}
}
