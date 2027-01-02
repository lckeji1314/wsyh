package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestCloudAgentPiVisionWorkerPreservesImagesWithEmptySystemHistory(t *testing.T) {
	for _, scenario := range []struct {
		name         string
		emptySystems int
	}{
		{"no_empty_messages", 0},
		{"raw_history_same_length", 2},
		{"raw_history_longer", 6},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
			s, _, pixels := cloudAgentVisionFixture(t)
			call := cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-cat", map[string]any{"nodeId": "cat"})
			call.ItemID = "fc-inspect-cat"
			state := cloudAgentPairingState(call)
			state.Request = agentTestRequest()
			state.Request.VisionEnabled = true
			state.Canonical.ToolChoice = "auto"
			state.Canonical.SystemPrompt = "Inspect the requested canvas image."
			state.Canonical.Messages = append([]map[string]any{
				{"role": "system", "content": state.Canonical.SystemPrompt},
				{"role": "user", "content": "Describe the image."},
			}, state.Canonical.Messages...)
			inspection, err := s.prepareCloudAgentImageInspection("user", "agent-canvas", state, call)
			if err != nil {
				t.Fatal(err)
			}
			cloudAgentToolResult("run", state, call, inspection, nil)
			assertPiBatchImages(t, state, 1)
			receipt, _ := cloudAgentToolMessage(state, call.ID)

			projected := make([]map[string]any, 0, scenario.emptySystems+3)
			for index := 0; index < scenario.emptySystems; index++ {
				projected = append(projected, map[string]any{"role": "system", "content": ""})
			}
			projected = append(projected,
				map[string]any{"role": "user", "content": "Describe the image."},
				map[string]any{"role": "assistant", "content": []any{map[string]any{
					"type": "toolCall", "id": call.ID, "itemId": call.ItemID, "name": call.Function.Name, "arguments": map[string]any{"nodeId": "cat"},
				}}},
				map[string]any{"role": "toolResult", "toolCallId": call.ID, "content": []any{map[string]any{"type": "text", "text": receipt}}},
			)
			canonical, err := cloudAgentPiCanonicalForModelRequest(projected, state.Canonical)
			if err != nil {
				t.Fatal(err)
			}
			references, err := s.cloudAgentPiStepImageReferences("user", state.Request, &canonical)
			if err != nil {
				t.Fatal(err)
			}
			limits, err := s.cloudAgentVisionReferences(state.Request)
			if err != nil {
				t.Fatal(err)
			}
			received := make(chan []string, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body struct {
					Input []map[string]any `json:"input"`
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				if r.URL.Path != "/v1/responses" {
					t.Errorf("request path = %q", r.URL.Path)
				}
				var imageURLs []string
				for _, message := range body.Input {
					parts, _ := message["content"].([]any)
					for _, value := range parts {
						part, _ := value.(map[string]any)
						if stringField(part, "type") == "input_image" {
							imageURLs = append(imageURLs, stringField(part, "image_url"))
						}
					}
				}
				received <- imageURLs
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = w.Write([]byte("event: response.output_text.delta\ndata: {\"delta\":\"pixels received\"}\n\nevent: response.completed\ndata: {\"response\":{\"status\":\"completed\",\"output\":[]}}\n\n"))
			}))
			defer server.Close()
			stream := true
			input := canvasGenerationInput{
				Mode: "text", Prompt: "Describe the image.", ReferenceImages: references,
				AgentRequests: &agentToolRequests{Canonical: &canonical},
				TextOptions:   canvasTextOptions{Stream: &stream},
				Config: providerConfig{
					Model: "text-test", InterfaceType: string(model.ChannelInterfaceOpenAIResponse), APIKey: "test-only", BaseURL: server.URL,
					CapabilityConfig: &ModelCapabilityConfig{Text: &TextCapabilityConfig{References: limits}},
				},
			}
			raw, err := json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := s.processCanvasGenerationTask(context.Background(), "user", "agent-canvas", "canvas_text", "", string(raw)); err != nil {
				t.Fatal(err)
			}
			select {
			case imageURLs := <-received:
				if len(imageURLs) != 1 || imageURLs[0] != "data:image/png;base64,"+base64.StdEncoding.EncodeToString(pixels) {
					t.Fatalf("Responses request received %d images; expected the exact stored image bytes", len(imageURLs))
				}
			default:
				t.Fatal("worker did not call the local upstream")
			}
		})
	}
}

func TestCloudAgentPiMixedBatchFlushesImages(t *testing.T) {
	for _, failed := range []bool{false, true} {
		name := "success"
		if failed {
			name = "failed_final_tool"
		}
		t.Run(name, func(t *testing.T) {
			state := cloudAgentPairingState(
				cloudAgentPairingCall("image", "canvas_inspect_image", "{}"),
				cloudAgentPairingCall("state", "canvas_get_state", "{}"),
			)
			cloudAgentToolResult("run", state, state.Calls[0], cloudAgentPairingInspection("image-a", "https://example.test/a"), nil)
			if len(state.PendingImageInspections) != 1 || len(cloudAgentImageMessageIndexes(state.Canonical.Messages)) != 0 {
				t.Fatal("image must remain buffered until all tool results arrive")
			}
			var toolErr error
			if failed {
				toolErr = errors.New("read failed")
			}
			cloudAgentToolResult("run", state, state.Calls[1], map[string]any{"ok": true}, toolErr)
			// Pi does not call advanceCloudAgent's fallback flush.
			assertPiBatchImages(t, state, 1)
			if cloudAgentFlushPendingImages(state) {
				t.Fatal("batch completion must not leave a duplicate image to flush")
			}
		})
	}
}

func assertPiBatchImages(t *testing.T, state *cloudAgentRuntime, count int) {
	t.Helper()
	if len(state.PendingImageInspections) != 0 {
		t.Fatalf("Pi batch left %d images pending", len(state.PendingImageInspections))
	}
	assertCloudAgentToolCallPairing(t, state.Canonical.Messages)
	indexes := cloudAgentImageMessageIndexes(state.Canonical.Messages)
	if len(indexes) != 1 || indexes[0] != len(state.Canonical.Messages)-1 {
		t.Fatalf("expected one trailing image message: %s", cloudAgentDebugMessages(state.Canonical.Messages))
	}
	if got := cloudAgentMessageImagePartCount(state.Canonical.Messages[indexes[0]]); got != count {
		t.Fatalf("image count=%d, want %d", got, count)
	}
}

func TestCloudAgentPiToolBridgeFlushesMixedBatch(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test")
	capability.Text.References.MaxImages = 2
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
		t.Fatal(err)
	}
	root, err := s.CreateCloudAgentRun("user", agentTestRequest(), "")
	if err != nil {
		t.Fatal(err)
	}
	run, err := s.repo.CloudAgent("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	state, err := cloudAgentDecode(run)
	if err != nil {
		t.Fatal(err)
	}
	state.ActiveTaskID = ""
	state.Request.VisionEnabled = true
	state.Calls = []cloudAgentCall{
		cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-cat", map[string]any{"nodeId": "cat"}),
		cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-hero", map[string]any{"nodeId": "hero"}),
		cloudAgentStoryboardCall(t, "canvas_get_state", "read-state", map[string]any{}),
	}
	state.Canonical.Messages = append(state.Canonical.Messages, map[string]any{"role": "assistant", "content": "", "tool_calls": state.Calls})
	if err := s.repo.MutateCloudAgent("user", run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		return cloudAgentSave(current, &state)
	}); err != nil {
		t.Fatal(err)
	}
	for index, call := range state.Calls {
		if _, err := s.executeCloudAgentRuntimeTool(context.Background(), "user", run.ID, call); err != nil {
			t.Fatal(err)
		}
		stored, err := s.repo.CloudAgent("user", run.ID)
		if err != nil {
			t.Fatal(err)
		}
		saved, err := cloudAgentDecode(stored)
		if err != nil {
			t.Fatal(err)
		}
		if index < len(state.Calls)-1 {
			if len(cloudAgentImageMessageIndexes(saved.Canonical.Messages)) != 0 {
				t.Fatal("images interleaved with tool results")
			}
			continue
		}
		assertPiBatchImages(t, &saved, 2)
		// The shorter Pi projection carries text receipts; the model bridge must
		// retain the server's trailing image message.
		parts := make([]any, 0, len(state.Calls))
		for _, item := range state.Calls {
			parts = append(parts, map[string]any{"type": "toolCall", "id": item.ID, "name": item.Function.Name, "arguments": map[string]any{}})
		}
		projected := []map[string]any{{"role": "assistant", "content": parts}}
		for _, item := range state.Calls {
			content, ok := cloudAgentToolMessage(&saved, item.ID)
			if !ok {
				t.Fatalf("missing tool receipt %s", item.ID)
			}
			projected = append(projected, map[string]any{"role": "toolResult", "toolCallId": item.ID, "content": content})
		}
		canonical, err := cloudAgentPiCanonicalForModelRequest(projected, saved.Canonical)
		if err != nil {
			t.Fatal(err)
		}
		saved.Canonical = canonical
		assertPiBatchImages(t, &saved, 2)
	}
}

// 包含 SDK 拒绝、审批或插话时必须退回串行，不能先把后项记入历史。
func TestCloudAgentPiParallelReadEligibility(t *testing.T) {
	req := agentTestRequest()
	run := &model.CloudAgentExecution{ID: "parallel", UserID: "user", CanvasID: req.CanvasID, Status: "running"}
	input := func(first, second string) cloudAgentRuntime {
		calls := []cloudAgentCall{
			cloudAgentStoryboardCall(t, first, "a", map[string]any{}),
			cloudAgentStoryboardCall(t, second, "b", map[string]any{}),
		}
		return cloudAgentRuntime{RuntimeRunID: run.ID, Request: req, Calls: calls, PiModelTaskID: "step", TaskIDs: []string{run.ID, "step"},
			Canonical: canonicalAgentRequest{Tools: cloudAgentTools(req), Messages: []map[string]any{{"role": "assistant", "tool_calls": calls}}}}
	}
	const snapshot, types = "canvas_get_state", "canvas_list_node_types"
	for _, order := range [][2]string{{snapshot, types}, {types, snapshot}} {
		state := input(order[0], order[1])
		if !cloudAgentParallelReadPair(run, &state, state.Calls[0]) {
			t.Fatalf("eligible pair rejected: %v", order)
		}
	}
	for _, name := range []string{snapshot, "plan_update", "ask_user", "memory_update", "memory_search", "mcp_list_tools", "mcp_call_tool", "canvas_apply_ops", "generate_media", "generate_media_batch", "skill_read_file", "task_get", "unknown"} {
		state := input(snapshot, name)
		if cloudAgentParallelReadPair(run, &state, state.Calls[0]) {
			t.Errorf("unsafe pair with %s", name)
		}
	}
	for name, mutate := range map[string]func(*cloudAgentRuntime){
		"no permission": func(s *cloudAgentRuntime) { s.Request.ContextScope = nil },
		"unadvertised":  func(s *cloudAgentRuntime) { s.Canonical.Tools = nil },
		"changed sdk schema": func(s *cloudAgentRuntime) {
			for _, entry := range s.Canonical.Tools {
				fn := entry["function"].(map[string]any)
				if fn["name"] == types {
					fn["parameters"].(map[string]any)["required"] = []any{"nodeId"}
				}
			}
		},
		"non-empty args": func(s *cloudAgentRuntime) { s.Calls[1].Function.Arguments = `{"other":true}` },
		"duplicate id":   func(s *cloudAgentRuntime) { s.Calls[1].ID = "a" },
		"plan bound":     func(s *cloudAgentRuntime) { s.Plan = []cloudAgentPlanItem{{ToolName: types}} },
		"stale plan":     func(s *cloudAgentRuntime) { s.PlanReplanRequired = true },
		"approval":       func(s *cloudAgentRuntime) { s.Approval = &cloudAgentApproval{} },
		"interjection":   func(s *cloudAgentRuntime) { s.PendingInterjections = []cloudAgentInterjection{{ID: "edit"}} },
		"read limit":     func(s *cloudAgentRuntime) { s.ReadToolCalls = cloudAgentMaxReadToolCallsPerRun - 1 },
		"legacy":         func(s *cloudAgentRuntime) { s.PiModelTaskID = "" },
		"already answered": func(s *cloudAgentRuntime) {
			s.Canonical.Messages = append(s.Canonical.Messages, map[string]any{"role": "tool", "tool_call_id": "b", "content": "{}"})
		},
		"different declaration": func(s *cloudAgentRuntime) {
			s.Canonical.Messages[0]["tool_calls"] = []cloudAgentCall{s.Calls[1], s.Calls[0]}
		},
	} {
		t.Run(name, func(t *testing.T) {
			state := input(snapshot, types)
			mutate(&state)
			if cloudAgentParallelReadPair(run, &state, state.Calls[0]) {
				t.Fatal("ineligible pair accepted")
			}
		})
	}
}

func TestCloudAgentPiParallelReadCheckpointAndReplay(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	state.Calls = []cloudAgentCall{
		cloudAgentStoryboardCall(t, "canvas_get_state", "a", map[string]any{}),
		cloudAgentStoryboardCall(t, "canvas_list_node_types", "b", map[string]any{}),
		cloudAgentStoryboardCall(t, "canvas_get_state", "c", map[string]any{}),
		cloudAgentStoryboardCall(t, "canvas_list_node_types", "d", map[string]any{}),
	}
	state.Canonical.Messages = append(state.Canonical.Messages, map[string]any{"role": "assistant", "tool_calls": state.Calls})
	state.PiModelTaskID = "read-step"
	state.TaskIDs = append(state.TaskIDs, state.PiModelTaskID)
	run.Status = "running"
	interjectionSaveState(t, s, db, run, &state)
	run, state = agentInterjectionState(t, s, root.ID)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if handled, err := s.tryCloudAgentParallelReads(ctx, run, &state, state.Calls[0]); handled || !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled read: %v %v", handled, err)
	}
	stale := *run
	stale.Revision--
	if handled, err := s.tryCloudAgentParallelReads(t.Context(), &stale, &state, state.Calls[0]); handled || !errors.Is(err, repository.ErrCreationConflict) {
		t.Fatalf("stale read: %v %v", handled, err)
	}
	if state.CallIndex != 0 || state.ReadToolCalls != 0 {
		t.Fatal("uncommitted read mutated state")
	}
	read := func(i int) map[string]any {
		t.Helper()
		result, err := s.executeCloudAgentRuntimeTool(t.Context(), run.UserID, run.ID, state.Calls[i], state.PiModelTaskID)
		if err != nil {
			t.Fatal(err)
		}
		body := result.(map[string]any)
		if body["isError"] != false || body["content"] == "" {
			t.Fatalf("bad read result: %v", body)
		}
		return body
	}
	read(0)
	first, saved := agentInterjectionState(t, s, root.ID)
	if first.Revision != run.Revision+1 || saved.CallIndex != 2 || saved.ReadToolCalls != 2 || len(saved.ToolReadResults) != 1 {
		t.Fatalf("pair not committed atomically: rev=%d index=%d reads=%d cache=%d", first.Revision, saved.CallIndex, saved.ReadToolCalls, len(saved.ToolReadResults))
	}
	tail := saved.Canonical.Messages[len(saved.Canonical.Messages)-2:]
	if tail[0]["tool_call_id"] != "a" || tail[1]["tool_call_id"] != "b" {
		t.Fatal("wrong receipt order")
	}
	if read(1)["content"] != tail[1]["content"] {
		t.Fatal("second tool did not replay its committed receipt")
	}
	second, _ := agentInterjectionState(t, s, root.ID)
	if second.Revision != first.Revision {
		t.Fatal("replayed call wrote another checkpoint")
	}
	var repeated map[string]any
	if err := json.Unmarshal([]byte(read(2)["content"].(string)), &repeated); err != nil || repeated["cacheReplay"] != true {
		t.Fatal("same-revision snapshot was not reused")
	}
	read(3)
	last, final := agentInterjectionState(t, s, root.ID)
	if last.Revision != first.Revision+1 || final.CallIndex != 4 || final.ReadToolCalls != 3 || len(final.TaskIDs) != len(state.TaskIDs) {
		t.Fatalf("wrong read budget or cursor: index=%d reads=%d", final.CallIndex, final.ReadToolCalls)
	}
	var groups []string
	for _, event := range final.Events {
		if event.Type == "parallel_read_started" || event.Type == "parallel_read_completed" {
			groups = append(groups, stringField(event.Payload, "groupId"))
		}
	}
	if len(groups) != 4 || groups[0] == "" || groups[0] != groups[1] || groups[2] != groups[3] || groups[0] == groups[2] {
		t.Fatalf("wrong group identities %v", groups)
	}
}
