package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/protocol"
)

func TestDeclarativeResponsesAgentJSON(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	ctx := withProtocolRegistry(context.Background(), loadOfficialFallbackRegistry())
	for _, tc := range []struct {
		name, body, text, reasoning string
		failed, truncated           bool
	}{
		{
			name: "failed_with_partial_text", failed: true,
			body: `{"status":"failed","error":{"code":"server_error","message":"upstream interrupted sk-test-only"},"output":[{"type":"message","content":[{"type":"output_text","text":"partial"}]}]}`,
		},
		{
			name: "error_with_tool", failed: true,
			body: `{"error":"invalid api key sk-test-only","output":[{"type":"function_call","call_id":"call-1","name":"inspect","arguments":"{}"}]}`,
		},
		{
			name: "summary", text: "hello world", reasoning: "first\nsecond",
			body: `{"code":200,"output":[{"type":"reasoning","summary":[{"text":"first"},{"text":"second"}]},{"type":"message","content":[{"type":"output_text","text":"hello"},{"type":"output_text","text":" world"}]}]}`,
		},
		{
			name: "incomplete_text", text: "partial", truncated: true,
			body: `{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[{"type":"message","content":[{"type":"output_text","text":"partial"}]}]}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprint(w, tc.body)
			}))
			defer server.Close()
			result, err := runAgentToolTask(ctx, canvasGenerationInput{
				Mode:          "text",
				Config:        providerConfig{BaseURL: server.URL, APIKey: "test-key", Model: "test-model", InterfaceType: "xindu"},
				AgentRequests: &agentToolRequests{Responses: map[string]any{"input": "hello"}},
			})
			if tc.truncated {
				var payload map[string]any
				if json.Unmarshal([]byte(tc.body), &payload) != nil || protocol.ResponsesOutputText(payload) != tc.text {
					t.Fatal("Responses parser lost the partial text")
				}
				var failure providerTextResponseError
				if result != nil || !errors.As(err, &failure) || failure.code != "text_output_limit" {
					t.Fatalf("truncated output cannot complete an Agent step: %#v, %v", result, err)
				}
				return
			}
			if tc.failed {
				var failure providerPayloadError
				if result != nil || !errors.As(err, &failure) || strings.Contains(err.Error(), "sk-test-only") {
					t.Fatalf("expected a sanitized upstream error, got %#v, %v", result, err)
				}
				return
			}
			if err != nil || result["text"] != tc.text || stringField(result, "reasoning") != tc.reasoning {
				t.Fatalf("result = %#v, err = %v", result, err)
			}
		})
	}
}

func TestDeclarativeTextStreaming(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	for _, wire := range []struct {
		id, path, event, response string
	}{
		{"chat-completion", "/v1/chat/completions", "data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\ndata: [DONE]\n\n", `{"choices":[{"message":{"content":"hello"}}]}`},
		{"openai-response", "/v1/responses", "event: response.output_text.delta\ndata: {\"delta\":\"hello\"}\n\nevent: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{}}\n\n", `{"output_text":"hello"}`},
		{"claude-api", "/v1/messages", "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"hello\"}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n", `{"content":[{"type":"text","text":"hello"}]}`},
	} {
		for _, scenario := range []string{"stream", "json_fallback", "stream_disabled", "stale_stream_option", "http_524", "cancel"} {
			t.Run(wire.id+"/"+scenario, func(t *testing.T) {
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				shouldStream := scenario != "stream_disabled" && scenario != "stale_stream_option"
				var calls atomic.Int32
				deltaReceived := make(chan struct{}, 1)
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					calls.Add(1)
					if r.URL.Path != wire.path {
						t.Errorf("path = %q, want %q", r.URL.Path, wire.path)
					}
					var body map[string]any
					if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
						t.Errorf("decode request: %v", err)
						return
					}
					if body["model"] != "test-model" {
						t.Errorf("plugin model mapping lost: %#v", body)
					}
					stream, _ := body["stream"].(bool)
					if stream != shouldStream {
						t.Errorf("stream = %v for %s", body["stream"], scenario)
					}
					if stream {
						if r.Header.Get("Accept") != "text/event-stream" {
							t.Errorf("Accept = %q", r.Header.Get("Accept"))
						}
						if wire.id == "chat-completion" {
							options, _ := body["stream_options"].(map[string]any)
							if options["include_usage"] != true {
								t.Error("stream usage was not requested")
							}
						}
					}
					if scenario == "http_524" {
						w.WriteHeader(524)
						fmt.Fprint(w, "upstream HTTP 524")
						return
					}
					if scenario == "json_fallback" || !stream {
						w.Header().Set("Content-Type", "application/json")
						fmt.Fprint(w, wire.response)
						return
					}
					w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
					fmt.Fprint(w, wire.event)
					w.(http.Flusher).Flush()
					if !shouldStream {
						return
					}
					// A delta must reach the caller before the upstream response ends.
					select {
					case <-deltaReceived:
					case <-time.After(3 * time.Second):
						t.Error("text was buffered until the response ended")
					}
					if scenario == "cancel" {
						<-r.Context().Done()
					}
				}))
				defer server.Close()
				var deltas strings.Builder
				input := canvasGenerationInput{
					Mode: "text", Prompt: "hello", StreamText: shouldStream,
					Config: providerConfig{BaseURL: server.URL, APIKey: "test-key", Model: "test-model", InterfaceType: wire.id},
					OnTextDelta: func(delta string) {
						deltas.WriteString(delta)
						deltaReceived <- struct{}{}
						if scenario == "cancel" {
							cancel()
						}
					},
				}
				if scenario == "stale_stream_option" {
					input.Metadata = map[string]any{"providerOptions": map[string]any{
						wire.id: map[string]any{"stream": true},
					}}
				}
				result, err := runTextTask(withProtocolRegistry(ctx, loadOfficialFallbackRegistry()), input)
				if calls.Load() != 1 {
					t.Fatalf("upstream calls = %d, want exactly one", calls.Load())
				}
				switch scenario {
				case "http_524":
					var upstream providerHTTPError
					if !errors.As(err, &upstream) || upstream.StatusCode != 524 || !billingFailureUncertain(err) {
						t.Fatalf("524 must remain an uncertain failure: %v", err)
					}
				case "cancel":
					if !errors.Is(err, context.Canceled) {
						t.Fatalf("expected cancellation, got %v", err)
					}
				default:
					if err != nil || result["text"] != "hello" {
						t.Fatalf("result = %#v, err = %v", result, err)
					}
					if scenario == "stream" && deltas.String() != "hello" {
						t.Fatalf("deltas = %q", deltas.String())
					}
				}
			})
		}
	}
}

func TestDeclarativeGeminiTextOutputLimit(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	for _, wire := range []struct{ id, path string }{
		{"gemini-generate-content", "/v1beta/models/test-model:generateContent"},
		{"vertex-gemini", "/v1/projects/test-project/locations/test-location/publishers/google/models/test-model:generateContent"},
	} {
		for _, scenario := range []struct {
			name                  string
			limit, existing, want int
			configured, invalid   bool
		}{
			{name: "no_config", limit: 512, want: 512},
			{name: "add_limit", limit: 512, want: 512, configured: true},
			{name: "clamp_larger_limit", limit: 512, existing: 4096, want: 512, configured: true},
			{name: "preserve_smaller_limit", limit: 512, existing: 256, want: 256, configured: true},
			{name: "no_requested_limit", existing: 4096, want: 4096, configured: true},
			{name: "no_limits"},
			{name: "invalid_config", limit: 512, configured: true, invalid: true},
		} {
			t.Run(wire.id+"/"+scenario.name, func(t *testing.T) {
				var calls atomic.Int32
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					calls.Add(1)
					if r.URL.Path != wire.path {
						t.Errorf("path = %q, want %q", r.URL.Path, wire.path)
					}
					var body map[string]any
					if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
						t.Errorf("decode request: %v", err)
						return
					}
					config, _ := body["generationConfig"].(map[string]any)
					if got := intFromAny(config["maxOutputTokens"]); got != scenario.want {
						t.Errorf("maxOutputTokens = %d, want %d", got, scenario.want)
					}
					if scenario.configured && config["temperature"] != 0.25 {
						t.Errorf("provider generation settings lost: %#v", config)
					}
					if !scenario.configured && scenario.limit == 0 && config != nil {
						t.Errorf("unrequested generation config: %#v", config)
					}
					w.Header().Set("Content-Type", "application/json")
					fmt.Fprint(w, `{"candidates":[{"content":{"role":"model","parts":[{"text":"hello"}]}}]}`)
				}))
				defer server.Close()
				options := map[string]any{"project": "test-project", "location": "test-location"}
				if scenario.configured {
					config := map[string]any{"temperature": 0.25}
					if scenario.existing > 0 {
						config["maxOutputTokens"] = scenario.existing
					}
					options["generationConfig"] = config
					if scenario.invalid {
						options["generationConfig"] = "invalid"
					}
				}
				input := canvasGenerationInput{
					Mode: "text", Prompt: "hello", MaxOutputTokens: scenario.limit,
					Config:   providerConfig{BaseURL: server.URL, APIKey: "test-key", Model: "test-model", InterfaceType: wire.id},
					Metadata: map[string]any{"providerOptions": map[string]any{wire.id: options}},
				}
				result, err := runTextTask(withProtocolRegistry(context.Background(), loadOfficialFallbackRegistry()), input)
				if scenario.invalid {
					if err == nil || calls.Load() != 0 {
						t.Fatalf("invalid config must fail before request: err = %v, calls = %d", err, calls.Load())
					}
					return
				}
				if err != nil || result["text"] != "hello" || calls.Load() != 1 {
					t.Fatalf("result = %#v, err = %v, calls = %d", result, err, calls.Load())
				}
			})
		}
	}
}

func declarativeGeminiTextRegistry(t *testing.T) *protocol.Registry {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "plugin-packages", "google-gemini-generate-content.yingce-plugin"))
	if err != nil {
		t.Fatal(err)
	}
	pkg, err := protocol.ParsePluginPackage(data)
	if err != nil {
		t.Fatal(err)
	}
	var adapters []protocol.Adapter
	for _, raw := range [][]byte{pkg.ManifestRaw, []byte(strings.ReplaceAll(string(pkg.ManifestRaw), "gemini-generate-content", "cangyuan-gemini-native"))} {
		loaded, err := protocol.LoadInstalledProviders(raw, nil)
		if err != nil {
			t.Fatal(err)
		}
		adapters = append(adapters, loaded...)
	}
	registry, err := protocol.NewRegistry(adapters...)
	if err != nil {
		t.Fatal(err)
	}
	return registry
}

func TestDeclarativeGeminiTextStreaming(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	registry := declarativeGeminiTextRegistry(t)
	for _, providerID := range []string{"gemini-generate-content", "cangyuan-gemini-native"} {
		for _, scenario := range []string{"stream", "stream_disabled", "json_fallback"} {
			t.Run(providerID+"/"+scenario, func(t *testing.T) {
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				var calls atomic.Int32
				firstDelta := make(chan struct{}, 1)
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					calls.Add(1)
					wantPath := "/v1beta/models/test-model:streamGenerateContent"
					if scenario == "stream_disabled" {
						wantPath = "/v1beta/models/test-model:generateContent"
					}
					if r.Method != http.MethodPost || r.URL.Path != wantPath {
						t.Errorf("request = %s %s, want POST %s", r.Method, r.URL.Path, wantPath)
					}
					if scenario == "stream_disabled" {
						if r.URL.Query().Has("alt") {
							t.Errorf("non-stream request acquired alt: %s", r.URL.RawQuery)
						}
					} else if !reflect.DeepEqual(r.URL.Query()["alt"], []string{"sse"}) || r.Header.Get("Accept") != "text/event-stream" {
						t.Errorf("stream negotiation = %s, Accept %q", r.URL.RawQuery, r.Header.Get("Accept"))
					}
					if r.Header.Get("x-goog-api-key") != "test-key" || r.Header.Get("Authorization") != "" {
						t.Error("native Gemini authentication changed")
					}
					var body map[string]any
					if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
						t.Error(err)
						return
					}
					for _, field := range []string{"stream", "stream_options", "messages", "max_tokens"} {
						if _, exists := body[field]; exists {
							t.Errorf("unexpected native request field %q", field)
						}
					}
					config, _ := body["generationConfig"].(map[string]any)
					if body["contents"] == nil || config["temperature"] != 0.25 || intFromAny(config["maxOutputTokens"]) != 512 {
						t.Errorf("native request mapping lost: %#v", body)
					}
					if scenario != "stream" {
						w.Header().Set("Content-Type", "application/json")
						fmt.Fprint(w, `{"candidates":[{"content":{"parts":[{"thought":true,"text":"plan"},{"text":"hello"}]},"finishReason":"STOP"}]}`)
						return
					}
					w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
					fmt.Fprint(w, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\" Hello \"},{\"thought\":true,\"text\":\" plan \"}]}}]}\n\n")
					w.(http.Flusher).Flush()
					select {
					case <-firstDelta:
					case <-time.After(3 * time.Second):
						t.Error("Gemini text was buffered until the response ended")
					}
					fmt.Fprint(w, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"world\"},{\"text\":\"\\n\"}]},\"finishReason\":\"STOP\"}]}\n\n")
					fmt.Fprint(w, "data: {\"usageMetadata\":{\"promptTokenCount\":200,\"candidatesTokenCount\":77}}\n\n")
				}))
				defer server.Close()
				var text, reasoning strings.Builder
				input := canvasGenerationInput{
					Mode: "text", Prompt: "hello", StreamText: scenario != "stream_disabled", MaxOutputTokens: 512,
					Config: providerConfig{BaseURL: server.URL, APIKey: "test-key", Model: "test-model", InterfaceType: providerID},
					Metadata: map[string]any{"providerOptions": map[string]any{providerID: map[string]any{
						"generationConfig": map[string]any{"temperature": 0.25},
					}}},
					OnTextDelta: func(delta string) {
						text.WriteString(delta)
						select {
						case firstDelta <- struct{}{}:
						default:
						}
					},
					OnReasoningDelta: func(delta string) { reasoning.WriteString(delta) },
				}
				result, err := runTextTask(withProtocolRegistry(ctx, registry), input)
				if err != nil {
					t.Fatalf("runTextTask: %v", err)
				}
				if calls.Load() != 1 {
					t.Fatalf("upstream calls = %d, want one", calls.Load())
				}
				if scenario == "stream" {
					if result["text"] != " Hello world\n" || text.String() != " Hello world\n" || result["reasoning"] != " plan " || reasoning.String() != " plan " {
						t.Fatalf("result = %#v, text deltas = %q, reasoning deltas = %q", result, text.String(), reasoning.String())
					}
				} else if result["text"] != "hello" || result["reasoning"] != "plan" || text.Len() != 0 || reasoning.Len() != 0 {
					t.Fatalf("JSON response = %#v, deltas = %q / %q", result, text.String(), reasoning.String())
				}
			})
		}
	}
}

func TestDeclarativeGeminiTextStreamErrors(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	registry := declarativeGeminiTextRegistry(t)
	const partial = "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"partial\"}]}}]}\n\n"
	for _, scenario := range []struct {
		name, response, message, code, rawError string
	}{
		{name: "missing_terminal", response: partial, message: "结束标记"},
		{name: "done_without_finish_reason", response: partial + "data: [DONE]\n\n", message: "结束标记"},
		{name: "output_limit", response: partial + "data: {\"candidates\":[{\"finishReason\":\"MAX_TOKENS\"}]}\n\n", code: "text_output_limit"},
		{name: "prompt_blocked", response: "data: {\"promptFeedback\":{\"blockReason\":\"SAFETY\"}}\n\n"},
		{name: "candidate_blocked", response: partial + "data: {\"candidates\":[{\"finishReason\":\"SAFETY\"}]}\n\n"},
		{name: "upstream_error", response: "data: {\"error\":{\"code\":429,\"message\":\"quota rejected\"}}\n\n", message: "模型服务额度不足", rawError: "quota rejected"},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, scenario.response)
			}))
			defer server.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_, err := runTextTask(withProtocolRegistry(ctx, registry), canvasGenerationInput{
				Mode: "text", Prompt: "hello", StreamText: true,
				Config: providerConfig{BaseURL: server.URL, APIKey: "test-key", Model: "test-model", InterfaceType: "gemini-generate-content"},
			})
			if err == nil || calls.Load() != 1 {
				t.Fatalf("invalid stream: err = %v, calls = %d", err, calls.Load())
			}
			if scenario.message != "" && !strings.Contains(err.Error(), scenario.message) {
				t.Fatalf("error = %q, want %q", err, scenario.message)
			}
			if scenario.rawError != "" {
				var upstream providerPayloadError
				if !errors.As(err, &upstream) || upstream.raw != scenario.rawError {
					t.Fatalf("error = %v, want preserved upstream error %q", err, scenario.rawError)
				}
			}
			if scenario.code != "" {
				var responseErr providerTextResponseError
				if !errors.As(err, &responseErr) || responseErr.code != scenario.code {
					t.Fatalf("error = %v, want response code %q", err, scenario.code)
				}
			}
		})
	}
}

func TestDeclarativeGeminiTextStreamRequest(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	registry := declarativeGeminiTextRegistry(t)
	for _, scenario := range []struct {
		name, path, mode   string
		stream, wantStream bool
	}{
		{name: "v1beta", path: "/v1beta/models/test-model:generateContent", mode: "text", stream: true, wantStream: true},
		{name: "v1", path: "/v1/models/test-model:generateContent", mode: "text", stream: true, wantStream: true},
		{name: "disabled", path: "/v1beta/models/test-model:generateContent", mode: "text"},
		{name: "vertex_unchanged", path: "/v1/projects/project/locations/region/publishers/google/models/test-model:generateContent", mode: "text", stream: true},
		{name: "non_text_unchanged", path: "/v1beta/models/test-model:generateContent", mode: "image", stream: true},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			body := map[string]any{
				"contents": []any{map[string]any{"role": "user", "parts": []any{
					map[string]any{"text": "inspect"},
					map[string]any{"inlineData": map[string]any{"mimeType": "image/png", "data": "QUJD"}},
					map[string]any{"fileData": map[string]any{"mimeType": "video/mp4", "fileUri": "https://example.test/video.mp4"}},
				}}},
				"generationConfig": map[string]any{"temperature": 0.25, "maxOutputTokens": float64(128)},
			}
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				wantPath := scenario.path
				wantAlt := []string{"json", "json", "media"}
				if scenario.wantStream {
					wantPath = strings.TrimSuffix(wantPath, ":generateContent") + ":streamGenerateContent"
					wantAlt = []string{"sse"}
				}
				query := r.URL.Query()
				if r.URL.Path != wantPath || !reflect.DeepEqual(query["alt"], wantAlt) || !reflect.DeepEqual(query["trace"], []string{"path", "query"}) || query.Get("extra") != "kept" {
					t.Errorf("request URL = %s, want path %s with alt %v and original query", r.URL.String(), wantPath, wantAlt)
				}
				if r.Header.Get("x-goog-api-key") != "test-key" || r.Header.Get("X-Extra") != "kept" || r.Header.Get("Authorization") != "" {
					t.Error("request headers or authentication changed")
				}
				var gotBody map[string]any
				if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil || !reflect.DeepEqual(gotBody, body) {
					t.Errorf("request body = %#v, err = %v", gotBody, err)
				}
				if scenario.wantStream {
					w.Header().Set("Content-Type", "text/event-stream")
					fmt.Fprint(w, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hello\"}]},\"finishReason\":\"STOP\"}]}\n\n")
					fmt.Fprint(w, "data: {\"usageMetadata\":{\"promptTokenCount\":200,\"candidatesTokenCount\":77,\"cachedContentTokenCount\":3}}\n\n")
				} else {
					w.Header().Set("Content-Type", "application/json")
					fmt.Fprint(w, `{"candidates":[{"content":{"parts":[{"text":"hello"}]},"finishReason":"STOP"}]}`)
				}
			}))
			defer server.Close()
			query := map[string][]string{"alt": {"json", "media"}, "trace": {"query"}, "extra": {"kept"}}
			spec := protocol.RequestSpec{
				Method: http.MethodPost, Path: scenario.path + "?alt=json&trace=path", ContentType: "application/json",
				Headers: map[string]string{"X-Extra": "kept"}, Query: query, Body: body,
				Auth: protocol.ManifestAuth{Type: "google-api-key", Field: "apiKey"},
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			data, result, err := executeProtocolCreateRequest(withProtocolRegistry(ctx, registry), canvasGenerationInput{
				Mode: scenario.mode, StreamText: scenario.stream, MaxOutputTokens: 512,
				Config: providerConfig{BaseURL: server.URL, APIKey: "test-key", Model: "test-model", InterfaceType: "cangyuan-gemini-native"},
			}, spec)
			if err != nil || calls.Load() != 1 {
				t.Fatalf("execute request: err = %v, calls = %d", err, calls.Load())
			}
			if !reflect.DeepEqual(query["alt"], []string{"json", "media"}) {
				t.Fatalf("stream request mutated the reusable query map: %#v", query)
			}
			if !scenario.wantStream {
				if result != nil {
					t.Fatalf("non-stream request returned a stream result: %#v", result)
				}
				return
			}
			if result == nil || result.Text != "hello" {
				t.Fatalf("stream result = %#v", result)
			}
			call := &model.ApiCallLog{Capability: "text"}
			(&Service{}).EnrichAPICallLog(call, data)
			if !call.UsageAvailable || call.InputTokens != 200 || call.OutputTokens != 77 || call.CachedTokens != 3 {
				t.Fatalf("usage-only tail was not preserved: %#v", call)
			}
		})
	}
}
