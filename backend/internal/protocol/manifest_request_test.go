package protocol

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAudioContractParametersAndStructuredOutputs(t *testing.T) {
	raw := []byte(`{"apiVersion":"yingce.plugin/v2","id":"audio-test","version":"1.0.0","name":"Audio","contributes":{"providers":[{"id":"audio-test","label":"Audio","capabilities":["audio"],"scopes":["canvas"],"audio":{"output":"mixed","promptRequired":false,"references":{"maxAudios":1},"parameters":[{"name":"enabled","label":"Enable","type":"boolean","default":true},{"name":"seed","label":"Seed","type":"integer","min":0},{"name":"dialogue","label":"Dialogue","type":"dialogue","min":1,"max":2,"required":true}]},"create":{"method":"POST","path":"/audio","body":{"options":{"$ref":"request.providerOptions.audio-test"},"source":{"$ref":"request.audios.0.metadata.job_id"}}},"response":{"status":{"$ref":"response.status"},"text":{"$ref":"response.text"},"audios":{"$ref":"response.data"},"metadata":{"$ref":"response.metadata"}}}]}}`)
	adapters, err := LoadInstalledProviders(raw, nil)
	if err != nil {
		t.Fatal(err)
	}
	request := GenerationRequest{Capability: CapabilityAudio, Model: "test", Audios: []MediaReference{{URL: "https://example.com/input.mp3", Metadata: map[string]any{"job_id": "source"}}}, ProviderOptions: map[string]map[string]any{"audio-test": {"enabled": false, "seed": 0, "dialogue": []any{map[string]any{"text": "Hello", "voice": "Nova"}}}}}
	spec, err := adapters[0].BuildCreate(context.Background(), RequestContext{Request: request})
	if err != nil {
		t.Fatal(err)
	}
	body := spec.Body.(map[string]any)
	options := body["options"].(map[string]any)
	if options["enabled"] != false || manifestInt(options["seed"]) != 0 || body["source"] != "source" {
		t.Fatalf("body = %#v", body)
	}
	parsed, err := adapters[0].ParseCreate(context.Background(), []byte(`{"status":"completed","text":"answer","data":[{"url":"https://example.com/one.mp3","metadata":{"job_id":"song","audio_id":"one"}},{"url":"https://example.com/two.mp3","metadata":{"job_id":"song","audio_id":"two"}}],"metadata":{"conversation_id":"session"}}`))
	if err != nil || parsed.Result == nil || parsed.Result.Output != "mixed" || len(parsed.Result.Audios) != 2 || parsed.Result.Audios[1].Metadata["audio_id"] != "two" || parsed.Result.Metadata["conversation_id"] != "session" {
		t.Fatalf("parsed=%#v error=%v", parsed, err)
	}
	request.ProviderOptions["audio-test"]["dialogue"] = []any{map[string]any{"text": "Hello"}}
	if _, err := adapters[0].BuildCreate(context.Background(), RequestContext{Request: request}); err == nil {
		t.Fatal("missing dialogue voice accepted")
	}
}

func TestAudioContractEmptyTranscriptionAndData(t *testing.T) {
	for _, output := range []string{"text", "data", "file"} {
		adapter := manifestAdapter{manifest: Manifest{Metadata: Metadata{Audio: &AudioCapabilityConfig{Output: output}}, Response: ManifestResponse{Status: map[string]any{"$ref": "response.status"}, Text: map[string]any{"$ref": "response.text"}, Data: map[string]any{"$ref": "response.record"}, Files: map[string]any{"$ref": "response.files"}}}}
		parsed, err := adapter.ParseCreate(context.Background(), []byte(`{"status":"completed","text":"","record":{"voice_id":"voice_1"},"files":[{"url":"https://example.com/music.mid","name":"music.mid","mimeType":"audio/midi"}]}`))
		if err != nil || parsed.Result == nil || !parsed.Result.TextPresent || len(parsed.Result.Files) != 1 || parsed.Result.Data.(map[string]any)["voice_id"] != "voice_1" {
			t.Fatalf("output=%s parsed=%#v error=%v", output, parsed, err)
		}
	}
}

func TestAudioContractPendingResultsRemainPending(t *testing.T) {
	adapter := manifestAdapter{manifest: Manifest{Metadata: Metadata{Audio: &AudioCapabilityConfig{Output: "text"}}, Response: ManifestResponse{Status: map[string]any{"$ref": "response.status"}, Text: map[string]any{"$map": map[string]any{"from": map[string]any{"$ref": "response.data"}, "as": "item", "in": map[string]any{"$ref": "item.text"}}}, Data: map[string]any{"items": map[string]any{"$ref": "response.data"}, "metadata": map[string]any{"$ref": "response.metadata"}}}}}
	parsed, err := adapter.ParseCreate(context.Background(), []byte(`{"id":"task","status":"queued","data":[]}`))
	if err != nil || parsed.Status != StatusPending || parsed.Result != nil {
		t.Fatalf("empty pending: %#v error=%v", parsed, err)
	}
	parsed, err = adapter.ParseCreate(context.Background(), []byte(`{"id":"task","status":"queued","data":[{"text":"partial"}]}`))
	if err != nil || parsed.Status != StatusPending {
		t.Fatalf("partial pending: %#v error=%v", parsed, err)
	}
	parsed, err = adapter.ParseCreate(context.Background(), []byte(`{"id":"task","status":"completed","data":[{"text":""}]}`))
	if err != nil || parsed.Status != StatusSucceeded || parsed.Result == nil || !parsed.Result.TextPresent {
		t.Fatalf("silent completed: %#v error=%v", parsed, err)
	}
}

// Anthropic Messages 等协议拒绝 OpenAI image_url 内容块（HTTP 422 unknown variant）。
// 声明式插件宿主在 InterfaceType 为 claude-api 时必须把参考图组 type=image + source 块。
func TestManifestRequestClaudeWireImageBlocks(t *testing.T) {
	request := GenerationRequest{
		Capability:    CapabilityText,
		Model:         "deepseek-flash",
		Prompt:        "describe the product",
		InterfaceType: TextWireClaude,
		Images: []MediaReference{
			{DataURL: "data:image/png;base64,QUJD", Kind: "image"},
			{URL: "https://example.com/p.jpg", Kind: "image"},
		},
	}
	values := manifestRequestValues(request)
	messages, _ := values["messages"].([]any)
	if len(messages) == 0 {
		t.Fatal("no messages built")
	}
	last, _ := messages[len(messages)-1].(map[string]any)
	content, _ := last["content"].([]any)
	if len(content) != 3 {
		t.Fatalf("content blocks = %d, want 3 (text + 2 images)", len(content))
	}
	first, _ := content[1].(map[string]any)
	if first["type"] != "image" {
		t.Fatalf("first image block type = %v, want image", first["type"])
	}
	source, _ := first["source"].(map[string]any)
	if source["type"] != "base64" || source["media_type"] != "image/png" || source["data"] != "QUJD" {
		t.Fatalf("base64 source = %#v", source)
	}
	second, _ := content[2].(map[string]any)
	if second["type"] != "image" {
		t.Fatalf("second image block type = %v, want image", second["type"])
	}
	source2, _ := second["source"].(map[string]any)
	if source2["type"] != "url" || source2["url"] != "https://example.com/p.jpg" {
		t.Fatalf("url source = %#v", source2)
	}
	encoded, _ := json.Marshal(content)
	if strings.Contains(string(encoded), "image_url") {
		t.Fatalf("claude wire content must not contain image_url: %s", encoded)
	}
}

// 非 Claude 线保持 OpenAI image_url 内容块不变。
func TestManifestRequestOpenAIWireImageBlocks(t *testing.T) {
	request := GenerationRequest{
		Capability:    CapabilityText,
		Model:         "gpt-4o",
		Prompt:        "describe",
		InterfaceType: TextWireChatCompletion,
		Images:        []MediaReference{{DataURL: "data:image/png;base64,QUJD", Kind: "image"}},
	}
	values := manifestRequestValues(request)
	messages, _ := values["messages"].([]any)
	last, _ := messages[len(messages)-1].(map[string]any)
	content, _ := last["content"].([]any)
	image, _ := content[1].(map[string]any)
	if image["type"] != "image_url" {
		t.Fatalf("openai wire image block type = %v, want image_url", image["type"])
	}
}

func TestAnthropicWireForBaseURL(t *testing.T) {
	cases := map[string]bool{
		"https://api.anthropic.com":                true,
		"https://api.deepseek.com/anthropic":       true,
		"https://gateway.example.com/anthropic/v1": true,
		"https://gateway.example.com/claude":       true,
		"https://api.openai.com/v1":                false,
		"https://api.deepseek.com/v1":              false,
		"https://openai.example.com/openai":        false,
		"":                                         false,
	}
	for url, want := range cases {
		if got := AnthropicWireForBaseURL(url); got != want {
			t.Errorf("AnthropicWireForBaseURL(%q) = %v, want %v", url, got, want)
		}
	}
}

// 接口 id 缺失但 BaseURL/端点形态是 Anthropic 时，也组 image 块（渠道 api_format 标错的兼容）。
func TestManifestRequestClaudeWireByBaseURLFallback(t *testing.T) {
	request := GenerationRequest{
		Capability: CapabilityText,
		Model:      "some-model",
		Prompt:     "describe",
		BaseURL:    "https://api.deepseek.com/anthropic",
		Images:     []MediaReference{{DataURL: "data:image/png;base64,QUJD", Kind: "image"}},
	}
	values := manifestRequestValues(request)
	messages, _ := values["messages"].([]any)
	last, _ := messages[len(messages)-1].(map[string]any)
	content, _ := last["content"].([]any)
	image, _ := content[1].(map[string]any)
	if image["type"] != "image" {
		t.Fatalf("fallback claude wire image block type = %v, want image", image["type"])
	}
}

func tripoProtocolAdapter(t *testing.T, relay bool) Adapter {
	t.Helper()
	if !relay {
		return officialPackageAdapter(t, "tripo-official.yingce-plugin", "tripo-official")
	}
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "plugin-packages", "cangyuan-tripo3d.protocol.json"))
	if err != nil {
		t.Fatal(err)
	}
	adapter, err := LoadInstalledPlugin(data, nil)
	if err != nil {
		t.Fatal(err)
	}
	return adapter
}

func TestTripoGenerationProtocolRequests(t *testing.T) {
	for _, relay := range []bool{false, true} {
		adapter := tripoProtocolAdapter(t, relay)
		id := adapter.Metadata().ID
		models := []string{"v3.1-20260211", "P1-20260311", "P2-20260801"}
		if relay {
			models = []string{"tripo3d-v3.1", "tripo3d-p1", "tripo3d-p2", "tp1-tripo3d-v3.1", "tp1-tripo3d-p1", "tp1-tripo3d-p2"}
		}
		for _, model := range models {
			for _, operation := range []string{"text_to_model", "image_to_model", "multiview_to_model"} {
				for _, texture := range []bool{false, true} {
					t.Run(model+"/"+operation+"/texture="+map[bool]string{true: "true", false: "false"}[texture], func(t *testing.T) {
						request := GenerationRequest{Capability: CapabilityModel, Model: model, Operation: operation, Prompt: "wooden boat", ProviderOptions: map[string]map[string]any{id: {"texture": texture, "face_limit": 5000, "pbr": true, "texture_quality": "detailed", "delight": true}}}
						if operation != "text_to_model" {
							request.Prompt = ""
							request.Images = []MediaReference{{URL: "https://example.com/front.png", Kind: "image", Role: "front"}}
						}
						if operation == "multiview_to_model" {
							request.Images = append(request.Images, MediaReference{URL: "https://example.com/back.png", Kind: "image", Role: "back"})
						}
						post, err := adapter.BuildCreate(t.Context(), RequestContext{Request: request})
						if err != nil {
							t.Fatal(err)
						}
						body := manifestTestBody(t, post)
						path := "/generation/" + strings.ReplaceAll(operation, "_", "-")
						if relay {
							path = "/v1/3d/generations"
							if body["mode"] != strings.ReplaceAll(strings.ReplaceAll(operation, "_", "-"), "model", "3d") {
								t.Fatalf("mode=%v", body["mode"])
							}
						}
						if post.Method != "POST" || post.Path != path || post.Auth.Type != "bearer" || body["model"] != model || body["texture"] != texture {
							t.Fatalf("invalid create request: %#v body=%#v", post, body)
						}
						if operation == "text_to_model" && body["prompt"] != "wooden boat" || operation != "text_to_model" && body["prompt"] != nil {
							t.Fatalf("unexpected prompt mapping: %#v", body)
						}
						if operation == "image_to_model" {
							key := "input"
							if relay {
								key = "image_url"
							}
							if body[key] != "https://example.com/front.png" {
								t.Fatalf("single image mapping: %#v", body)
							}
						}
						if operation == "multiview_to_model" {
							encoded, _ := json.Marshal(body["inputs"])
							if string(encoded) != `[{"front":"https://example.com/front.png"},{"back":"https://example.com/back.png"}]` {
								t.Fatalf("multiview mapping: %s", encoded)
							}
						}
						if !texture {
							if body["texture_quality"] != nil || body["delight"] != nil || (strings.HasPrefix(model, "tp1-") && body["pbr"] != nil) || (!strings.HasPrefix(model, "tp1-") && body["pbr"] != false) {
								t.Fatalf("untextured model contains incompatible fields: %#v", body)
							}
						}
						poll, err := adapter.BuildPoll(t.Context(), PollContext{Model: model, TaskID: "example-task", Request: request})
						if err != nil || poll.Method != "GET" || !strings.HasSuffix(poll.Path, "/example-task") {
							t.Fatalf("poll=%#v err=%v", poll, err)
						}
					})
				}
			}
		}
	}
}

func TestTripoGenerationProtocolValidation(t *testing.T) {
	for _, tc := range []struct {
		name, model  string
		relay, valid bool
		options      map[string]any
	}{
		{"p1 minimum", "P1-20260311", false, true, map[string]any{"face_limit": 50}},
		{"p1 below minimum", "P1-20260311", false, false, map[string]any{"face_limit": 49}},
		{"p2 maximum", "P2-20260801", false, true, map[string]any{"face_limit": 50000}},
		{"p2 excessive", "P2-20260801", false, false, map[string]any{"face_limit": 50001}},
		{"h standard excessive", "v3.1-20260211", false, false, map[string]any{"face_limit": 1500001}},
		{"h detailed maximum", "v3.1-20260211", false, true, map[string]any{"face_limit": 2000000, "geometry_quality": "detailed"}},
		{"low poly excessive", "v3.1-20260211", false, false, map[string]any{"face_limit": 20001, "smart_low_poly": true}},
		{"quad rejected", "P2-20260801", false, false, map[string]any{"quad": true}},
		{"meshopt rejected", "v3.1-20260211", false, false, map[string]any{"compress": "geometry"}},
		{"split rejected", "v3.1-20260211", false, false, map[string]any{"generate_parts": true}},
		{"fractional faces", "P1-20260311", false, false, map[string]any{"face_limit": 500.5}},
		{"string texture", "P1-20260311", false, false, map[string]any{"texture": "false"}},
		{"tp1 minimum", "tp1-tripo3d-p1", true, true, map[string]any{"face_limit": 500}},
		{"tp1 below minimum", "tp1-tripo3d-p1", true, false, map[string]any{"face_limit": 499}},
		{"tp1 h standard excessive", "tp1-tripo3d-v3.1", true, false, map[string]any{"face_limit": 1000001}},
		{"tp1 fast rejected", "tp1-tripo3d-v3.1", true, false, map[string]any{"texture_quality": "fast"}},
		{"tp1 seed rejected", "tp1-tripo3d-p1", true, false, map[string]any{"model_seed": 0}},
		{"tp1 p negative rejected", "tp1-tripo3d-p1", true, false, map[string]any{"negative_prompt": "blur"}},
		{"tp1 p2 symmetry", "tp1-tripo3d-p2", true, true, map[string]any{"symmetry": true}},
		{"ordinary p2 symmetry rejected", "tripo3d-p2", true, false, map[string]any{"symmetry": true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			adapter := tripoProtocolAdapter(t, tc.relay)
			_, err := adapter.BuildCreate(t.Context(), RequestContext{Request: GenerationRequest{Capability: CapabilityModel, Model: tc.model, Operation: "text_to_model", Prompt: "boat", ProviderOptions: map[string]map[string]any{adapter.Metadata().ID: tc.options}}})
			if (err == nil) != tc.valid {
				t.Fatalf("valid=%v err=%v", tc.valid, err)
			}
		})
	}
	for _, relay := range []bool{false, true} {
		adapter := tripoProtocolAdapter(t, relay)
		model := "P1-20260311"
		if relay {
			model = "tripo3d-p1"
		}
		for _, images := range [][]MediaReference{
			{{URL: "https://example.com/back.png", Role: "back"}, {URL: "https://example.com/left.png", Role: "left"}},
			{{URL: "https://example.com/front.png", Role: "front"}, {URL: "https://example.com/front2.png", Role: "front"}},
			{{URL: "http://127.0.0.1/front.png", Role: "front"}, {URL: "https://example.com/back.png", Role: "back"}},
		} {
			_, err := adapter.BuildCreate(t.Context(), RequestContext{Request: GenerationRequest{Capability: CapabilityModel, Model: model, Operation: "multiview_to_model", Images: images}})
			if err == nil {
				t.Fatal("accepted invalid multiview input")
			}
		}
	}
}

func TestTripoGenerationProtocolReceipts(t *testing.T) {
	for _, relay := range []bool{false, true} {
		adapter := tripoProtocolAdapter(t, relay)
		created := `{"code":0,"data":{"task_id":"example-task"}}`
		if relay {
			created = `{"id":"example-task","status":"queued"}`
		}
		result, err := adapter.ParseCreate(t.Context(), []byte(created))
		if err != nil || result.TaskID != "example-task" || result.Status != StatusPending || result.Result != nil {
			t.Fatalf("create=%#v err=%v", result, err)
		}
		for _, tc := range []struct {
			name, official, relay string
			status                Status
			model                 bool
		}{
			{"success", `{"code":0,"data":{"status":"success","output":{"model_url":"https://example.com/model.glb","rendered_image_url":"https://example.com/preview.png"}}}`, `{"id":"example-task","status":"completed","data":[{"url":"https://example.com/model.glb"},{"url":"https://example.com/preview.png"}]}`, StatusSucceeded, true},
			{"preview pending", `{"code":0,"data":{"status":"running","output":{"rendered_image_url":"https://example.com/preview.png"}}}`, `{"status":"in_progress","data":[{"url":"https://example.com/preview.png"}]}`, StatusProcessing, false},
			{"missing model", `{"code":0,"data":{"status":"success","output":{"rendered_image_url":"https://example.com/preview.png"}}}`, `{"status":"completed","data":[]}`, StatusFailed, false},
			{"failure", `{"code":0,"data":{"status":"failed","error_code":2010,"error_message":"generation failed"}}`, `{"status":"failed","error":{"code":"generation_failed","message":"generation failed"}}`, StatusFailed, false},
			{"business failure", `{"code":2010,"message":"Insufficient balance"}`, `{"error":{"code":"insufficient_quota","message":"Insufficient balance"}}`, StatusFailed, false},
			{"private model", `{"code":0,"data":{"status":"success","output":{"model_url":"http://127.0.0.1/model.glb"}}}`, `{"status":"completed","data":[{"url":"http://127.0.0.1/model.glb"}]}`, StatusFailed, false},
			{"unknown state", `{"code":0,"data":{"status":"unknown"}}`, `{"status":"unknown"}`, StatusProcessing, false},
		} {
			t.Run(adapter.Metadata().ID+"/"+tc.name, func(t *testing.T) {
				body := tc.official
				if relay {
					body = tc.relay
				}
				result, err := adapter.ParsePoll(t.Context(), PollContext{TaskID: "example-task"}, []byte(body))
				if err != nil || result.TaskID != "example-task" || result.Status != tc.status {
					t.Fatalf("poll=%#v err=%v", result, err)
				}
				if tc.model {
					if result.Result == nil || len(result.Result.Models) != 1 || result.Result.Models[0].FileName != "model.glb" || result.Result.Models[0].MIMEType != "model/gltf-binary" || !result.Result.Models[0].Ephemeral || len(result.Result.Images) != 1 {
						t.Fatalf("result=%#v", result.Result)
					}
				} else if result.Result != nil && len(result.Result.Models) != 0 {
					t.Fatalf("non-success exposed a model: %#v", result.Result)
				}
			})
		}
	}
}
