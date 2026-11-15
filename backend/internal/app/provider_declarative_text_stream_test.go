package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestDeclarativeTextStreaming(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	for _, wire := range []struct {
		id, path, event, response string
	}{
		{"chat-completion", "/v1/chat/completions", "data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\ndata: [DONE]\n\n", `{"choices":[{"message":{"content":"hello"}}]}`},
		{"openai-response", "/v1/responses", "event: response.output_text.delta\ndata: {\"delta\":\"hello\"}\n\nevent: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{}}\n\n", `{"output_text":"hello"}`},
		{"claude-api", "/v1/messages", "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"hello\"}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n", `{"content":[{"type":"text","text":"hello"}]}`},
	} {
		for _, scenario := range []string{"stream", "json_fallback", "stream_disabled", "http_524", "cancel"} {
			t.Run(wire.id+"/"+scenario, func(t *testing.T) {
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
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
					if stream != (scenario != "stream_disabled") {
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
					if scenario == "json_fallback" || scenario == "stream_disabled" {
						w.Header().Set("Content-Type", "application/json")
						fmt.Fprint(w, wire.response)
						return
					}
					w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
					fmt.Fprint(w, wire.event)
					w.(http.Flusher).Flush()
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
					Mode: "text", Prompt: "hello", StreamText: scenario != "stream_disabled",
					Config: providerConfig{BaseURL: server.URL, APIKey: "test-key", Model: "test-model", InterfaceType: wire.id},
					OnTextDelta: func(delta string) {
						deltas.WriteString(delta)
						deltaReceived <- struct{}{}
						if scenario == "cancel" {
							cancel()
						}
					},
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
