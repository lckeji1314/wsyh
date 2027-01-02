package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func cloudAgentVisionFixture(t *testing.T) (*Service, *gorm.DB, []byte) {
	t.Helper()
	s, db, _ := agentMediaFixture(t)
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test")
	capability.Text.References.MaxImages = 2
	capability.Text.References.MaxImageBytes = 1024 * 1024
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
		t.Fatal(err)
	}
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.RGBA{R: 255, A: 255})
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, img); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(s.dataDir, "resources"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"ref-one", "ref-two"} {
		if err := os.WriteFile(filepath.Join(s.dataDir, "resources", id+".png"), encoded.Bytes(), 0600); err != nil {
			t.Fatal(err)
		}
		if err := db.Model(&model.Resource{}).Where("id = ?", id).Updates(map[string]any{"provider": "local", "object_key": id + ".png", "size": encoded.Len()}).Error; err != nil {
			t.Fatal(err)
		}
	}
	return s, db, encoded.Bytes()
}

func cloudAgentVisionInput(t *testing.T, s *Service, nodes ...string) canvasGenerationInput {
	t.Helper()
	state := cloudAgentRuntime{Request: agentTestRequest()}
	state.Request.VisionEnabled = true
	var inspections []cloudAgentImageInspection
	for _, node := range nodes {
		call := cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-"+node, map[string]any{"nodeId": node})
		result, err := s.prepareCloudAgentImageInspection("user", "agent-canvas", &state, call)
		if err != nil {
			t.Fatal(err)
		}
		inspections = append(inspections, result.(cloudAgentImageInspection))
	}
	canonical := canonicalAgentRequest{ToolChoice: "auto", Messages: []map[string]any{{"role": "user", "content": cloudAgentImageContentParts(inspections...)}}}
	refs, err := s.cloudAgentImageReferences("user", state.Request, &canonical)
	if err != nil {
		t.Fatal(err)
	}
	limits, err := s.cloudAgentVisionReferences(state.Request)
	if err != nil {
		t.Fatal(err)
	}
	return canvasGenerationInput{Mode: "text", Prompt: "描述图片", ReferenceImages: refs, AgentRequests: &agentToolRequests{Canonical: &canonical}, Config: providerConfig{Model: "text-test", InterfaceType: string(model.ChannelInterfaceChatCompletion), APIKey: "test-only", CapabilityConfig: &ModelCapabilityConfig{Text: &TextCapabilityConfig{References: limits}}}}
}

func TestCloudAgentVisionBatchIncludesPurposeAndCountsEveryImage(t *testing.T) {
	s, _, _ := cloudAgentVisionFixture(t)
	state := cloudAgentRuntime{Request: agentTestRequest()}
	state.Request.VisionEnabled = true
	call := cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-batch", map[string]any{
		"nodeIds": []string{"cat", "hero"}, "purpose": "Compare the collar and lighting details",
	})
	result, err := s.prepareCloudAgentImageInspection("user", "agent-canvas", &state, call)
	if err != nil {
		t.Fatal(err)
	}
	batch, ok := result.(cloudAgentImageInspectionBatch)
	if !ok || len(batch.Inspections) != 2 {
		t.Fatalf("expected a two-image batch, got %#v", result)
	}
	if batch.Receipt["purpose"] != "Compare the collar and lighting details" {
		t.Fatalf("batch receipt lost purpose: %+v", batch.Receipt)
	}
	parts := cloudAgentImageContentParts(batch.Inspections...)
	message := map[string]any{"role": "user", "content": parts}
	if got := cloudAgentMessageImagePartCount(message); got != 2 {
		t.Fatalf("expected both images in one message, got %d", got)
	}
	if nodes := cloudAgentImageMessageNodeIDs(message); len(nodes) != 2 || nodes[0] != "cat" || nodes[1] != "hero" {
		t.Fatalf("image message lost node order: %v", nodes)
	}
	for _, value := range parts {
		part, _ := value.(map[string]any)
		if stringField(part, "type") == "text" && !strings.Contains(stringField(part, "text"), "Compare the collar and lighting details") {
			t.Fatalf("image-purpose pairing is missing: %+v", part)
		}
	}
	for _, inspection := range batch.Inspections {
		state.markCanvasImageInspection(stringValue(inspection.Receipt["nodeId"]), true)
	}
	if state.ImageInspectCalls != 2 {
		t.Fatalf("batch must charge the per-run budget by image count, got %d", state.ImageInspectCalls)
	}

	state.ImageInspectCalls = cloudAgentMaxImageInspectionCallsPerRun - 1
	if _, err := s.prepareCloudAgentImageInspection("user", "agent-canvas", &state, call); !errors.Is(err, errCloudAgentImageInspectionBudget) {
		t.Fatalf("batch exceeding the remaining image budget was accepted: %v", err)
	}
}

func TestCloudAgentImageConsumptionRequiresVisibleAssistantText(t *testing.T) {
	for _, scenario := range []struct {
		name            string
		result          string
		wantImage       bool
		wantVisibleText string
	}{
		{name: "visible text", result: `{"text":"已观察到 image-a 的项圈是红色。"}`, wantVisibleText: "已观察到 image-a 的项圈是红色。"},
		{name: "tool only", result: `{"toolCalls":[{"id":"read-1","type":"function","function":{"name":"canvas_get_state","arguments":"{}"}}]}`, wantImage: true},
		{name: "reasoning only", result: `{"reasoning":"分析了图像，但没有可见正文。"}`, wantImage: true},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			s, db, _ := cloudAgentVisionFixture(t)
			req := agentTestRequest()
			req.VisionEnabled = true
			req.IdempotencyKey = "vision-consumption-" + strings.ReplaceAll(scenario.name, " ", "-")
			root, err := s.CreateCloudAgentRun("user", req, "")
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
			inspection := cloudAgentPairingInspection("image-a", "resource:ref-one")
			inspection.Purpose = "检查项圈颜色"
			inspection.Receipt["purpose"] = inspection.Purpose
			state.Canonical.Messages = append(state.Canonical.Messages, map[string]any{"role": "user", "content": cloudAgentImageContentParts(inspection)})
			if err := s.repo.MutateCloudAgent("user", run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
				return cloudAgentSave(current, &state)
			}); err != nil {
				t.Fatal(err)
			}
			var task model.Task
			if err := db.First(&task, "id = ?", root.ID).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.Task{}).Where("id = ?", root.ID).Updates(map[string]any{
				"status": model.TaskStatusSucceeded, "result_json": scenario.result,
				"input_json": publicTaskInputJSON(task.InputJSON),
			}).Error; err != nil {
				t.Fatal(err)
			}
			if err := s.advanceCloudAgentByID("user", root.ID); err != nil {
				t.Fatal(err)
			}
			stored, err := s.repo.CloudAgent("user", root.ID)
			if err != nil {
				t.Fatal(err)
			}
			state, err = cloudAgentDecode(stored)
			if err != nil {
				t.Fatal(err)
			}
			imageCount := 0
			for _, message := range state.Canonical.Messages {
				imageCount += cloudAgentMessageImagePartCount(message)
				if scenario.wantVisibleText != "" && stringField(message, "content") == scenario.wantVisibleText {
					scenario.wantVisibleText = ""
				}
			}
			if (imageCount > 0) != scenario.wantImage {
				t.Fatalf("unexpected image count after %s: %d", scenario.name, imageCount)
			}
			if scenario.wantVisibleText != "" {
				t.Fatal("assistant visible conclusion was not retained")
			}
		})
	}
}

func TestCloudAgentVisionWorkerSendsPixelsWithoutPublicURL(t *testing.T) {
	for _, publicURL := range []string{"", "https://bucket.example.invalid"} {
		t.Run("public-url-"+publicURL, func(t *testing.T) {
			t.Setenv("CANVAS_PUBLIC_BASE_URL", publicURL)
			t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
			s, _, pixels := cloudAgentVisionFixture(t)
			input := cloudAgentVisionInput(t, s, "cat")
			received := make(chan string, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body struct {
					Messages []map[string]any `json:"messages"`
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
					w.WriteHeader(400)
					return
				}
				var imageURL string
				for _, message := range body.Messages {
					parts, _ := message["content"].([]any)
					for _, value := range parts {
						part, _ := value.(map[string]any)
						if image, ok := part["image_url"].(map[string]any); ok {
							imageURL = stringField(image, "url")
						}
					}
				}
				received <- imageURL
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"mock accepted pixels","tool_calls":[]}}]}`))
			}))
			defer server.Close()
			input.Config.BaseURL = server.URL
			stream := false
			input.TextOptions.Stream = &stream
			raw, err := json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(raw), "base64,") || strings.Contains(string(raw), "signature=") {
				t.Fatal("persistable task contains pixel bytes or signed URL")
			}
			result, err := s.processCanvasGenerationTask(context.Background(), "user", "agent-canvas", "canvas_text", "", string(raw))
			if err != nil {
				t.Fatal(err)
			}
			if result["text"] != "mock accepted pixels" {
				t.Fatalf("unexpected model response: %+v", result)
			}
			select {
			case imageURL := <-received:
				if imageURL != "data:image/png;base64,"+base64.StdEncoding.EncodeToString(pixels) {
					t.Fatal("upstream did not receive exact stored image bytes")
				}
			default:
				t.Fatal("worker did not call mock upstream")
			}
			if input.ReferenceImages[0].DataURL != "" || !strings.Contains(string(raw), "resource:ref-one") {
				t.Fatal("worker mutated persistable resource placeholder")
			}
		})
	}
}

func TestCloudAgentVisionHydrationPreservesProtocolImages(t *testing.T) {
	s, _, pixels := cloudAgentVisionFixture(t)
	input := cloudAgentVisionInput(t, s, "cat", "hero")
	original, _ := json.Marshal(input.AgentRequests)
	if err := s.hydrateGenerationMedia("user", &input, providerMediaHydrationPolicy{preferURL: true}); err != nil {
		t.Fatal(err)
	}
	resolved, err := resolveAgentResourcePlaceholders(input, true)
	if err != nil {
		t.Fatal(err)
	}
	expanded, err := expandCanonicalAgentRequest(resolved.AgentRequests.Canonical, input.Config, true)
	if err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]any{"chat": expanded.ChatCompletion, "responses": expanded.Responses, "claude": expanded.Claude, "gemini": expanded.Gemini} {
		raw, _ := json.Marshal(body)
		if strings.Count(string(raw), base64.StdEncoding.EncodeToString(pixels)) != 2 || strings.Contains(string(raw), "resource:") {
			t.Errorf("%s lost image data or retained unresolved resource", name)
		}
	}
	after, _ := json.Marshal(input.AgentRequests)
	if !bytes.Equal(original, after) {
		t.Fatal("protocol expansion mutated persisted canonical")
	}
}

func TestCloudAgentVisionUsesStoredPixelsInsteadOfSuppliedData(t *testing.T) {
	s, _, pixels := cloudAgentVisionFixture(t)
	input := cloudAgentVisionInput(t, s, "cat")
	input.ReferenceImages[0].DataURL = "data:image/png;base64,bm90IHRoZSBzdG9yZWQgaW1hZ2U="
	if err := s.hydrateGenerationMedia("user", &input, providerMediaHydrationPolicy{}); err != nil {
		t.Fatal(err)
	}
	if input.ReferenceImages[0].DataURL != "data:image/png;base64,"+base64.StdEncoding.EncodeToString(pixels) {
		t.Fatal("supplied data replaced the authorized resource's image bytes")
	}
}

// 对照本次反馈使用的 Chat Completions 渠道在真实 worker 中的两条分支，
// 而不是只验证协议转换 helper：相同资源、模型和端点必须收到相同像素。
func TestCloudAgentVisionMatchesConnectedTextNode(t *testing.T) {
	for _, tc := range []struct {
		protocol, endpoint, imageType, response string
	}{
		{"chat-completion", "/v1/chat/completions", "image_url", `{"choices":[{"message":{"content":"pixels received"}}]}`},
	} {
		t.Run(tc.protocol, func(t *testing.T) {
			t.Setenv("CANVAS_PUBLIC_BASE_URL", "https://bucket.example.invalid")
			t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
			s, _, pixels := cloudAgentVisionFixture(t)
			type capturedRequest struct {
				path string
				body map[string]any
			}
			received := make(chan capturedRequest, 2)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				received <- capturedRequest{r.URL.Path, body}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(tc.response))
			}))
			defer server.Close()
			for _, agent := range []bool{false, true} {
				input := cloudAgentVisionInput(t, s, "cat")
				input.Config.InterfaceType = tc.protocol
				input.Config.BaseURL = server.URL
				stream := false
				input.TextOptions.Stream = &stream
				if !agent {
					input.AgentRequests = nil
				}
				raw, err := json.Marshal(input)
				if err != nil {
					t.Fatal(err)
				}
				result, err := s.processCanvasGenerationTask(context.Background(), "user", "agent-canvas", "canvas_text", "", string(raw))
				if err != nil {
					t.Fatalf("agent=%t: %v", agent, err)
				}
				if result["text"] != "pixels received" {
					t.Fatalf("agent=%t: unexpected mock response", agent)
				}
				select {
				case request := <-received:
					body, err := json.Marshal(request.body)
					if err != nil {
						t.Fatal(err)
					}
					if request.path != tc.endpoint || request.body["model"] != input.Config.Model {
						t.Fatalf("agent=%t: model or endpoint mismatch", agent)
					}
					if strings.Count(string(body), base64.StdEncoding.EncodeToString(pixels)) != 1 ||
						!strings.Contains(string(body), `"type":"`+tc.imageType+`"`) ||
						strings.Contains(string(body), "resource:") || strings.Contains(string(body), "bucket.example.invalid") {
						t.Fatalf("agent=%t: upstream did not receive the same image bytes and protocol image part", agent)
					}
				default:
					t.Fatalf("agent=%t: mock upstream was not called", agent)
				}
			}
		})
	}
}

func TestCloudAgentVisionRejectsInvalidResources(t *testing.T) {
	for _, tc := range []struct {
		name, field string
		value       any
		// modelLimit 非 0 时先把渠道模型的单图上限改成它再构造输入。
		// 超过单图上限的图现在会先压缩再发送，只有大到读不进内存才在归口预检被拒绝。
		modelLimit int64
	}{
		{name: "foreign", field: "user_id", value: "other"},
		{name: "not-ready", field: "status", value: "uploading"},
		{name: "not-image", field: "mime_type", value: "text/plain"},
		{name: "beyond-compression", field: "size", value: textModelImageCompressionMaxInput + 1, modelLimit: 30 << 20},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, db, _ := cloudAgentVisionFixture(t)
			if tc.modelLimit > 0 {
				capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test")
				capability.Text.References.MaxImages = 2
				capability.Text.References.MaxImageBytes = tc.modelLimit
				if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
					t.Fatal(err)
				}
			}
			input := cloudAgentVisionInput(t, s, "cat")
			if err := db.Model(&model.Resource{}).Where("id = ?", "ref-one").Update(tc.field, tc.value).Error; err != nil {
				t.Fatal(err)
			}
			state := cloudAgentRuntime{Request: agentTestRequest()}
			call := cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect", map[string]any{"nodeId": "cat"})
			if _, err := s.prepareCloudAgentImageInspection("user", "agent-canvas", &state, call); err == nil {
				t.Fatal("inspection accepted invalid resource")
			}
			if _, err := s.cloudAgentImageReferences("user", state.Request, input.AgentRequests.Canonical); err == nil {
				t.Fatal("task assembly accepted invalid resource")
			}
			if err := s.hydrateGenerationMedia("user", &input, providerMediaHydrationPolicy{}); err == nil {
				t.Fatal("worker accepted resource changed after admission")
			}
		})
	}
}

func TestCloudAgentVisionLimitsAndUnconfirmedState(t *testing.T) {
	s, db, _ := cloudAgentVisionFixture(t)
	input := cloudAgentVisionInput(t, s, "cat", "hero")
	canonical := input.AgentRequests.Canonical
	original, _ := json.Marshal(canonical)
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test")
	capability.Text.References.MaxImages = 1
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, capability)).Error; err != nil {
		t.Fatal(err)
	}
	copy := *canonical
	refs, err := s.cloudAgentImageReferences("user", agentTestRequest(), &copy)
	if err != nil || len(refs) != 1 || refs[0].StorageKey != "resource:ref-two" {
		t.Fatalf("did not retain newest image within model limit: %+v %v", refs, err)
	}
	after, _ := json.Marshal(canonical)
	if !bytes.Equal(original, after) {
		t.Fatal("limit projection mutated durable canonical")
	}
	state := cloudAgentRuntime{Request: agentTestRequest(), CreativeAnchor: cloudAgentCreativeAnchor{ReferenceAssets: []cloudAgentReferenceAnchor{{NodeID: "cat", VisualIdentity: "inspected", VisualNote: "无法读取图片"}}}}
	state.markCanvasImageAttached("cat")
	asset := state.CreativeAnchor.ReferenceAssets[0]
	if asset.VisualIdentity != "unknown" || !asset.RequiresVisualInspection || asset.VisualNote != "" {
		t.Fatal("attachment was treated as recognition")
	}
	state.PendingImageInspections = []cloudAgentImageInspection{{}}
	call := cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect", map[string]any{"nodeId": "hero"})
	if _, err := s.prepareCloudAgentImageInspection("user", "agent-canvas", &state, call); err == nil {
		t.Fatal("batch exceeded model image limit")
	}
	canvas, err := s.repo.CanvasProjectForUser("user", "agent-canvas")
	if err != nil {
		t.Fatal(err)
	}
	anchor, err := cloudAgentCreativeAnchorForCanvas(s.repo, "user", canvas, "描述实际背景")
	if err != nil {
		t.Fatal(err)
	}
	for _, asset := range anchor.ReferenceAssets {
		if asset.VisualIdentity != "unknown" || asset.VisualNote != "" {
			t.Fatal("inherited unconfirmed observation")
		}
	}
}

func TestCloudAgentVisionAllowsRepeatedInspectionUntilRunBudget(t *testing.T) {
	s, _, _ := cloudAgentVisionFixture(t)
	state := cloudAgentRuntime{Request: agentTestRequest()}
	state.Request.VisionEnabled = true

	firstCall := cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-1", map[string]any{"nodeId": "cat"})
	first, err := s.prepareCloudAgentImageInspection("user", "agent-canvas", &state, firstCall)
	if err != nil {
		t.Fatal(err)
	}
	state.markCanvasImageInspection("cat", strings.TrimSpace(first.(cloudAgentImageInspection).ImageURL) != "")

	secondCall := cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-2", map[string]any{"nodeId": "cat"})
	second, err := s.prepareCloudAgentImageInspection("user", "agent-canvas", &state, secondCall)
	if err != nil {
		t.Fatal(err)
	}
	state.markCanvasImageInspection("cat", strings.TrimSpace(second.(cloudAgentImageInspection).ImageURL) != "")

	refreshCall := cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-refresh", map[string]any{"nodeId": "cat", "refresh": true})
	refreshed, err := s.prepareCloudAgentImageInspection("user", "agent-canvas", &state, refreshCall)
	if err != nil {
		t.Fatal(err)
	}
	inspection := refreshed.(cloudAgentImageInspection)
	if inspection.ImageURL == "" {
		t.Fatal("a requested re-inspection must attach the image again")
	}
	if inspection.Receipt["refreshRequested"] != true || inspection.Receipt["repeat"] != true {
		t.Fatalf("re-inspection receipt is incomplete: %+v", inspection.Receipt)
	}
	state.markCanvasImageInspection("cat", true)
	if got := state.cloudAgentImageInspectionCount("cat"); got != 3 {
		t.Fatalf("expected all successful inspection calls to count, got %d", got)
	}
}

func TestCloudAgentVisionReinspectsSameResourceInSameCanvasRevision(t *testing.T) {
	s, _, _ := cloudAgentVisionFixture(t)
	state := cloudAgentRuntime{Request: agentTestRequest()}
	state.Request.VisionEnabled = true

	firstCall := cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-1", map[string]any{"nodeId": "cat"})
	first, err := s.prepareCloudAgentImageInspection("user", "agent-canvas", &state, firstCall)
	if err != nil {
		t.Fatal(err)
	}
	inspection := first.(cloudAgentImageInspection)
	if inspection.CacheKey == "" {
		t.Fatal("first inspection did not produce a stable cache key")
	}
	state.ImageInspectionReads = map[string]int{inspection.CacheKey: 1}

	refreshCall := cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-refresh", map[string]any{"nodeId": "cat", "refresh": true})
	second, err := s.prepareCloudAgentImageInspection("user", "agent-canvas", &state, refreshCall)
	if err != nil {
		t.Fatalf("repeated visual read should remain available, got: %v", err)
	}
	receipt := second.(cloudAgentImageInspection)
	if receipt.ImageURL == "" || receipt.Receipt["repeat"] != true || receipt.CacheKey != inspection.CacheKey {
		t.Fatalf("repeated visual read did not attach the image with a repeat receipt: %+v", receipt)
	}
}

func TestCloudAgentVisionRepeatReadDoesNotHideReadTools(t *testing.T) {
	s, _, _ := cloudAgentVisionFixture(t)
	req := agentTestRequest()
	req.VisionEnabled = true
	root, err := s.CreateCloudAgentRun("user", req, "")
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
	state.Request.VisionEnabled = true
	firstCall := cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-first", map[string]any{"nodeId": "cat"})
	first, err := s.prepareCloudAgentImageInspection("user", "agent-canvas", &state, firstCall)
	if err != nil {
		t.Fatal(err)
	}
	cacheKey := first.(cloudAgentImageInspection).CacheKey
	state.ImageInspectionReads = map[string]int{cacheKey: 1}
	state.Calls = []cloudAgentCall{cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-repeat", map[string]any{"nodeId": "cat", "refresh": true})}
	state.CallIndex = 0
	if err := s.repo.MutateCloudAgent("user", run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		return cloudAgentSave(current, &state)
	}); err != nil {
		t.Fatal(err)
	}
	run, err = s.repo.CloudAgent("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	state, err = cloudAgentDecode(run)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.advanceCloudAgentTool(run, &state); err != nil {
		t.Fatal(err)
	}
	output, err := s.CloudAgentRun("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	if output.Status != "running" {
		t.Fatalf("repeat visual read terminated the run: %+v", output)
	}
	hasGuard, hasFailure := false, false
	for _, event := range output.Events {
		hasGuard = hasGuard || event.Type == "read_loop_guard"
		hasFailure = hasFailure || event.Type == "run_failed"
	}
	if hasGuard || hasFailure {
		t.Fatalf("repeat visual read unexpectedly triggered a read guard: %+v", output.Events)
	}
	stored, err := s.repo.CloudAgent("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	state, err = cloudAgentDecode(stored)
	if err != nil {
		t.Fatal(err)
	}
	if state.ReadLoopNudge || len(cloudAgentImageMessageIndexes(state.Canonical.Messages)) != 1 {
		t.Fatalf("repeat inspection must preserve tools and attach the requested image: %+v", state)
	}
}

func TestCloudAgentVisionHasPerRunInspectionBudget(t *testing.T) {
	s, _, _ := cloudAgentVisionFixture(t)
	state := cloudAgentRuntime{Request: agentTestRequest(), ImageInspectCalls: cloudAgentMaxImageInspectionCallsPerRun - 1}
	state.Request.VisionEnabled = true
	call := cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-last", map[string]any{"nodeId": "cat", "refresh": true})
	result, err := s.prepareCloudAgentImageInspection("user", "agent-canvas", &state, call)
	if err != nil {
		t.Fatal(err)
	}
	state.markCanvasImageInspection("cat", strings.TrimSpace(result.(cloudAgentImageInspection).ImageURL) != "")
	if got := state.ImageInspectCalls; got != cloudAgentMaxImageInspectionCallsPerRun {
		t.Fatalf("expected budget to be consumed at the boundary, got %d", got)
	}

	blockedCall := cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-blocked", map[string]any{"nodeId": "cat", "refresh": true})
	if _, err := s.prepareCloudAgentImageInspection("user", "agent-canvas", &state, blockedCall); !errors.Is(err, errCloudAgentImageInspectionBudget) {
		t.Fatalf("expected image inspection budget error, got %v", err)
	}
}

func TestCloudAgentVisionBudgetSoftNudgesBeforeAnotherModelStep(t *testing.T) {
	s, _, _ := cloudAgentVisionFixture(t)
	req := agentTestRequest()
	req.VisionEnabled = true
	root, err := s.CreateCloudAgentRun("user", req, "")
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
	state.ImageInspectCalls = cloudAgentMaxImageInspectionCallsPerRun
	state.Calls = []cloudAgentCall{cloudAgentStoryboardCall(t, "canvas_inspect_image", "inspect-blocked", map[string]any{"nodeId": "cat", "refresh": true})}
	state.CallIndex = 0
	if err := s.repo.MutateCloudAgent("user", run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		return cloudAgentSave(current, &state)
	}); err != nil {
		t.Fatal(err)
	}
	run, err = s.repo.CloudAgent("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	state, err = cloudAgentDecode(run)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.advanceCloudAgentTool(run, &state); err != nil {
		t.Fatal(err)
	}
	output, err := s.CloudAgentRun("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	if output.Status != "running" {
		t.Fatalf("inspection budget terminated the run: %+v", output)
	}
	hasGuard, hasFailure := false, false
	for _, event := range output.Events {
		hasGuard = hasGuard || event.Type == "read_loop_guard"
		hasFailure = hasFailure || event.Type == "run_failed"
	}
	if !hasGuard || hasFailure {
		t.Fatalf("inspection budget did not soft-nudge the next model request: %+v", output.Events)
	}
}

// 元数据说 1 字节、实际像素更大，且模型上限小到压缩也到不了：必须按真实字节拒绝，
// 不能只信元数据把这张图当成"已附图"发出去。
func TestCloudAgentVisionRejectsOversizedActualBytes(t *testing.T) {
	s, db, pixels := cloudAgentVisionFixture(t)
	input := cloudAgentVisionInput(t, s, "cat")
	input.Config.CapabilityConfig.Text.References.MaxImageBytes = int64(len(pixels) - 1)
	if err := db.Model(&model.Resource{}).Where("id = ?", "ref-one").Update("size", 1).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.hydrateGenerationMedia("user", &input, providerMediaHydrationPolicy{}); err == nil {
		t.Fatal("worker trusted metadata instead of bounding actual bytes")
	}
}

func TestCloudAgentVisionRejectsMissingFileAndExternalURL(t *testing.T) {
	s, _, _ := cloudAgentVisionFixture(t)
	input := cloudAgentVisionInput(t, s, "cat")
	if err := os.Remove(filepath.Join(s.dataDir, "resources", "ref-one.png")); err != nil {
		t.Fatal(err)
	}
	if err := s.hydrateGenerationMedia("user", &input, providerMediaHydrationPolicy{}); err == nil {
		t.Fatal("missing pixels were treated as a successful inspection")
	}
	for _, url := range []string{"https://example.invalid/image.png", "http://127.0.0.1/private", "data:image/png;base64,YQ==", "resource:private"} {
		canonical := canonicalAgentRequest{Messages: []map[string]any{{"role": "user", "content": []any{map[string]any{"type": "image_url", "image_url": map[string]any{"url": url}}}}}}
		if _, err := s.cloudAgentImageReferences("user", agentTestRequest(), &canonical); err == nil {
			t.Errorf("accepted unapproved image source %q", url)
		}
	}
}

func TestCloudAgentProjectVisionSingleAdmissionAndWorkerReceipt(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("REDIS_URL", "")
	base, db, pixels := cloudAgentVisionFixture(t)
	s := New(base.repo, base.dataDir)
	s.disablePiRuntime = true
	t.Cleanup(func() { _ = s.Close() })
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		bodyJSON, _ := json.Marshal(body)
		if len(creationMaps(body["messages"])) != 1 || body["tools"] != nil || body["stream"] == true || strings.Contains(string(bodyJSON), "用户历史正文") ||
			!bytes.Contains(bodyJSON, []byte("data:image/png;base64,"+base64.StdEncoding.EncodeToString(pixels))) {
			t.Error("worker did not send exactly the authorized image in an isolated request")
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": `{"images":[{"index":1,"observed":true,"observation":"左上角有红色色块","inference":"可能是图标"}]}`}}}})
	}))
	defer server.Close()
	if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": server.URL, "api_key": "test-only"}).Error; err != nil {
		t.Fatal(err)
	}
	s.legacyCloudAgentRootTask = false
	request := agentTestRequest()
	request.Prompt = "用户历史正文"
	run := finishProjectMemoryRun(t, s, request)
	savedState, err := cloudAgentDecode(run)
	if err != nil || !savedState.Request.VisionEnabled {
		t.Fatalf("missing vision permission on saved run: %v", err)
	}
	state := &savedState
	candidate := changeProjectMemory(t, s, AgentMemoryChange{
		RunID: run.ID, Level: "canvas", Action: "propose", IdempotencyKey: "vision-reference",
		SubjectKind: "character", SubjectID: "cat", Facet: "reference", Source: AgentMemorySource{Type: "canvas", ID: "cat"},
	})
	if candidate.Latest == nil || !candidate.Latest.Valid || candidate.Latest.Evidence != "metadata" ||
		candidate.Latest.Source == nil || candidate.Latest.Source.ResourceID != "ref-one" {
		t.Fatalf("unexpected source candidate: %+v", candidate.Latest)
	}
	inspect := AgentMemoryChange{
		RunID: run.ID, Level: "canvas", Action: "inspect", IdempotencyKey: "inspect-reference",
		ID: candidate.ID, ExpectedRevision: candidate.Revision, TargetRevisionID: candidate.Latest.ID, MaxCredits: 1,
	}
	key := creationHash([]string{candidate.ID, creationHash(inspect)})
	origin := projectVisionOrigin{Level: inspect.Level, MemoryID: inspect.ID, RevisionID: inspect.TargetRevisionID, ExpectedRevision: inspect.ExpectedRevision}
	check := func(key, resource string, cap float64) (projectMemoryObservation, error) {
		return s.inspectProjectMemory(t.Context(), run, state, resource, "reference", key, cap, origin)
	}
	if _, err := s.CreateTask("user", CreateTaskRequest{Operation: projectVisionOperation, Type: "canvas_text"}); err == nil {
		t.Fatal("public task creation accepted the private operation")
	}
	for _, cap := range []float64{0, -1, 0.000001} {
		if _, err := check(key, "ref-one", cap); err == nil {
			t.Fatalf("accepted insufficient authorization %v", cap)
		}
	}
	state.Request.Budget.MaxCredits = 0.000001
	if _, err := check(key, "ref-one", 1); err == nil {
		t.Fatal("ignored parent credit ceiling")
	}
	state.Request.Budget.MaxCredits = 1
	if _, err := check(key, "private", 1); err == nil {
		t.Fatal("accepted another user's image")
	}
	pending, err := s.ChangeAgentProjectMemory(t.Context(), "user", inspect)
	if err != nil || pending == nil || pending.Status != "pending" || pending.TaskID == "" || pending.Item != nil {
		t.Fatalf("memory inspection should await its worker: %+v %v", pending, err)
	}
	first, err := check(key, "ref-one", 1)
	if err != nil || first.Status != "pending" || first.TaskID != pending.TaskID || first.Proof != "" {
		t.Fatalf("unexpected pending state %+v, %v", first, err)
	}
	if replay, err := check(key, "ref-one", 1); err != nil || replay != first {
		t.Fatalf("pending request was not reused: %+v %v", replay, err)
	}
	if _, err := check(key, "ref-two", 1); err == nil {
		t.Fatal("same key was allowed to inspect another asset")
	}
	if _, err := check(strings.Repeat("2", 64), "ref-one", 1); err == nil {
		t.Fatal("different key started another inspection in the same run")
	}
	if err := s.ProcessNextTask(); err != nil {
		t.Fatal(err)
	}
	task, err := s.repo.TaskForUser("user", first.TaskID)
	if err != nil || task.Status != model.TaskStatusSucceeded || task.AuthorizedChargeMicrocredits != 100 {
		t.Fatalf("worker or billing failure: %v task=%+v", err, task)
	}
	if strings.Contains(task.InputJSON+task.ResultJSON, "base64,") {
		t.Fatal("persisted inline image bytes")
	}
	got, err := check(key, "ref-one", 1)
	digest := sha256.Sum256(pixels)
	if err != nil || got.Status != "observed" || got.Value != "左上角有红色色块" || got.Inference != "可能是图标" || !strings.Contains(got.Proof, hex.EncodeToString(digest[:])) || len(got.Proof) > 1800 {
		t.Fatalf("unexpected observation: %+v %v", got, err)
	}
	if replay, err := check(key, "ref-one", 1); err != nil || replay != got || calls.Load() != 1 {
		t.Fatalf("repeat caused another call: %+v %v", replay, err)
	}
	// A second tab created a candidate after dispatch. The earlier observation
	// still belongs to its source revision and must not trigger a second call.
	newer := changeProjectMemory(t, s, AgentMemoryChange{
		RunID: run.ID, Level: "canvas", Action: "propose", ID: candidate.ID,
		SubjectKind: candidate.SubjectKind, SubjectID: candidate.SubjectID, Facet: candidate.Facet,
		Value: "另一版轮廓候选", ExpectedRevision: candidate.Revision, IdempotencyKey: "parallel-proposal",
	})
	stale := inspect
	stale.MaxCredits = 2
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "user", stale); err == nil {
		t.Fatal("changed budget was allowed to claim the old result")
	}
	result, err := s.ChangeAgentProjectMemory(t.Context(), "user", inspect)
	if err != nil || result == nil || result.Status != "observed" || result.TaskID != first.TaskID || result.Item == nil ||
		result.Item.Revision != newer.Revision+1 || result.Item.Confirmed != nil || result.Item.Latest == nil || calls.Load() != 1 {
		t.Fatalf("inspection did not save exactly one unconfirmed candidate: %+v %v", result, err)
	}
	observed := result.Item.Latest
	if !observed.Valid || observed.Evidence != "observed" || observed.Value != got.Value || observed.Inference != got.Inference ||
		observed.Source == nil || *observed.Source != *candidate.Latest.Source {
		t.Fatalf("saved observation lost its source or mixed in an inference: %+v", observed)
	}
	var row model.AgentProjectMemoryRevision
	var evidence projectMemoryEvidence
	if err := db.First(&row, "id = ?", observed.ID).Error; err != nil || json.Unmarshal([]byte(row.EvidenceJSON), &evidence) != nil ||
		evidence.TaskID != got.TaskID || evidence.Proof != got.Proof {
		t.Fatalf("stored receipt differs from the worker result: %v", err)
	}
	adopted := changeProjectMemory(t, s, AgentMemoryChange{
		RunID: run.ID, Level: "canvas", Action: "confirm", IdempotencyKey: "confirm-observation",
		ID: candidate.ID, ExpectedRevision: result.Item.Revision, TargetRevisionID: observed.ID,
	})
	if adopted.Confirmed == nil || !adopted.Confirmed.Valid || adopted.Confirmed.ID != observed.ID || adopted.Confirmed.Value != got.Value {
		t.Fatalf("adoption lost the inspected evidence: %+v", adopted)
	}
	replay, err := s.ChangeAgentProjectMemory(t.Context(), "user", inspect)
	if err != nil || replay == nil || replay.Status != "observed" || replay.TaskID != first.TaskID || replay.Item == nil ||
		replay.Item.Revision != adopted.Revision || replay.Item.ConfirmedRevisionID != observed.ID || calls.Load() != 1 {
		t.Fatalf("idempotent replay changed the adopted observation: %+v %v", replay, err)
	}
	var count int64
	if err := db.Model(&model.BillingOrder{}).Where("task_id = ?", first.TaskID).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("expected one billing order, got %d %v", count, err)
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "ref-one").Update("ETag", "different").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := check(key, "ref-one", 1); err == nil {
		t.Fatal("reused a receipt for an obsolete asset")
	}
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "user", inspect); err == nil {
		t.Fatal("an obsolete observation was returned as valid on replay")
	}
	items, err := s.ListAgentProjectMemories("user", run.ID, "canvas")
	if err != nil || len(items) != 1 || items[0].State != "invalid" || items[0].Confirmed == nil || items[0].Confirmed.Valid || items[0].Confirmed.Value != "" {
		t.Fatalf("changed image retained active observations: %+v %v", items, err)
	}
}

func TestCloudAgentProjectVisionRequiresProtocolPixels(t *testing.T) {
	s, _, pixels := cloudAgentVisionFixture(t)
	input := cloudAgentVisionInput(t, s, "cat")
	input.Config.Model = "vision-test"
	if err := s.hydrateGenerationMedia("user", &input, providerMediaHydrationPolicy{}); err != nil {
		t.Fatal(err)
	}
	resolved, err := resolveAgentResourcePlaceholders(input, true)
	if err != nil {
		t.Fatal(err)
	}
	wire, err := expandCanonicalAgentRequest(resolved.AgentRequests.Canonical, input.Config, true)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(pixels)
	for name, body := range map[string]map[string]any{"chat": wire.ChatCompletion, "responses": wire.Responses, "claude": wire.Claude, "gemini": wire.Gemini} {
		delivery, err := prepareProjectVisionDelivery(input, body)
		if err != nil || len(delivery.SHA256) != 1 || delivery.SHA256[0] != hex.EncodeToString(digest[:]) {
			t.Fatalf("%s delivery %+v %v", name, delivery, err)
		}
	}
	for _, content := range []any{
		[]any{map[string]any{"type": "text", "text": input.ReferenceImages[0].DataURL}},
		[]any{map[string]any{"type": "image_url", "image_url": map[string]any{"url": "resource:ref-one"}}},
		[]any{map[string]any{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64,YQ=="}}},
	} {
		body := map[string]any{"messages": []any{map[string]any{"role": "user", "content": content}}}
		if _, err := prepareProjectVisionDelivery(input, body); err == nil {
			t.Fatal("accepted text, placeholder, or unrelated image as proof")
		}
	}
}

func TestCloudAgentProjectVisionKeyframesAndStrictEvidence(t *testing.T) {
	a := &RemakeMediaAnalysis{DurationMs: 1000, Shots: []RemakeMediaShot{
		{First: RemakeMediaFrame{"a", 0}, Middle: RemakeMediaFrame{"b", 400}, Last: RemakeMediaFrame{"c", 900}, Samples: []RemakeMediaFrame{{"d", 510}, {"a", 800}}},
	}}
	frames := selectProjectVisionFrames(a, 3)
	if len(frames) != 3 || frames[0].ResourceID != "a" || frames[1].TimeMs != 510 || frames[2].ResourceID != "c" || selectProjectVisionFrames(a, 1)[0].ResourceID != "d" {
		t.Fatalf("wrong keyframes %+v", frames)
	}
	frames = selectProjectVisionFrames(a, 2)
	proof := projectVisionDelivery{Model: "vision", Sources: creationHash([]string{"resource:a", "resource:c"}), SHA256: []string{strings.Repeat("a", 64), strings.Repeat("b", 64)}}
	result := func(text string, delivery projectVisionDelivery) (projectMemoryObservation, error) {
		raw, _ := json.Marshal(map[string]any{"text": text, "projectVisionDelivery": delivery})
		return readProjectVisionResult(&model.Task{ID: "vision-test", Status: model.TaskStatusSucceeded, ResultJSON: string(raw)}, frames)
	}
	valid := `{"images":[{"index":1,"observed":true,"observation":"正面"},{"index":2,"observed":true,"observation":"背面"}]}`
	for _, value := range []string{"", `{"images":[]}`, strings.Replace(valid, "true", "false", 1), strings.Replace(valid, "2", "1", 1), valid + valid, strings.Replace(valid, "正面", "", 1)} {
		if _, err := result(value, proof); err == nil {
			t.Fatalf("invalid result accepted %s", value)
		}
	}
	if _, err := result(valid, projectVisionDelivery{}); err == nil {
		t.Fatal("text alone was accepted as observation")
	}
	swapped := proof
	swapped.Sources = creationHash([]string{"resource:c", "resource:a"})
	if _, err := result(valid, swapped); err == nil {
		t.Fatal("accepted a receipt for a different image order")
	}
	if got, err := result(valid, proof); err != nil || !strings.Contains(got.Proof, `"timeMs":900`) || !strings.Contains(got.Value, "背面") {
		t.Fatalf("missing frame evidence %+v %v", got, err)
	}
}

func TestCloudAgentProjectVisionTargetBoundsAndCoverage(t *testing.T) {
	video := &RemakeMediaAnalysis{DurationMs: 1200, Shots: []RemakeMediaShot{
		{Index: 1, StartMs: 0, EndMs: 600, First: RemakeMediaFrame{"opening", 0}, Middle: RemakeMediaFrame{"same", 300}, Last: RemakeMediaFrame{"part", 580}},
		{Index: 2, StartMs: 600, EndMs: 1200, First: RemakeMediaFrame{"same", 600}, Middle: RemakeMediaFrame{"near", 900}, Last: RemakeMediaFrame{"end", 1180}},
	}}
	for _, target := range []AgentVisionTarget{{}, {ShotIndex: 3}, {ShotIndex: 1, StartMS: 50, EndMS: 80}, {StartMS: -1, EndMS: 200}, {StartMS: 80, EndMS: 80}, {StartMS: 0, EndMS: 1201}} {
		if _, err := projectVisionRange(video, &target); err == nil {
			t.Fatalf("invalid target accepted: %+v", target)
		}
	}
	target := &AgentVisionTarget{ShotIndex: 2}
	window, err := projectVisionRange(video, target)
	if err != nil || window.StartMS != 600 || window.EndMS != 1200 {
		t.Fatalf("invalid shot: %+v %v", window, err)
	}
	frames := selectProjectVisionWindow(video, 100, window)
	if len(frames) != 3 || frames[0].TimeMs != 600 || frames[0].ResourceID != "same" || frames[2].TimeMs != 1180 {
		t.Fatalf("bad shot-local selection: %+v", frames)
	}
	segment := AgentVisionRange{600, 900}
	if got := selectProjectVisionWindow(video, 3, segment); len(got) != 1 || got[0].TimeMs != 600 {
		t.Fatalf("right boundary incorrectly included: %+v", got)
	}
	coverage := (projectVisionBinding{Target: target, DurationMS: video.DurationMs, Window: &window, Frames: frames}).coverage()
	if coverage == nil || len(coverage.SampledTimesMS) != 3 || len(coverage.UnverifiedRanges) != 4 ||
		coverage.UnverifiedRanges[0] != (AgentVisionRange{0, 600}) || coverage.UnverifiedRanges[1] != (AgentVisionRange{601, 900}) || coverage.UnverifiedRanges[3] != (AgentVisionRange{1181, 1200}) {
		t.Fatalf("unsampled time was reported as observed: %+v", coverage)
	}
}

func TestCloudAgentProjectVisionVideoFrameWorker(t *testing.T) {
	requireFFmpegTools(t)
	python := "python3"
	if runtime.GOOS == "windows" {
		python = "python"
	}
	if _, err := exec.LookPath(python); err != nil {
		t.Skip("Python is required for shot detection")
	}
	tempDir := t.TempDir()
	for _, name := range []string{"TMP", "TEMP", "TMPDIR"} {
		t.Setenv(name, tempDir)
	}
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("REDIS_URL", "")
	base, db, _ := cloudAgentVisionFixture(t)
	s := New(base.repo, base.dataDir)
	s.disablePiRuntime = true
	s.backgroundWorkers().Start()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := s.StopWorker(ctx); err != nil {
			t.Error(err)
		}
		_ = s.Close()
	})
	video := seedLocalVideoResource(t, s, "user", 320, 240, nil)
	var calls, sent atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var request map[string]any
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		var images []map[string]any
		for _, message := range creationMaps(request["messages"]) {
			for _, part := range creationMaps(message["content"]) {
				if part["type"] != "image_url" {
					continue
				}
				value := stringField(protocolBodyObject(part["image_url"]), "url")
				mime, data, err := decodeProviderDataURL(value)
				if err != nil || mime != "image/jpeg" {
					t.Error("did not receive inline JPEG keyframe")
					continue
				}
				frame, _, err := image.Decode(bytes.NewReader(data))
				if err != nil || frame.Bounds().Dx() != 320 || frame.Bounds().Dy() != 240 {
					t.Error("invalid video frame dimensions")
					continue
				}
				red, green, blue, _ := frame.At(150, 100).RGBA()
				if red < 60000 || green > 3000 || blue > 3000 {
					t.Error("keyframe is not the color of the original video")
				}
				images = append(images, map[string]any{"index": len(images) + 1, "observed": true, "observation": "画面为红色"})
			}
		}
		sent.Store(int32(len(images)))
		payload, _ := json.Marshal(map[string]any{"images": images})
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": string(payload)}}}})
	}))
	defer server.Close()
	if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": server.URL, "api_key": "test-only"}).Error; err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	doc, err := json.Marshal(map[string]any{"nodes": []any{map[string]any{
		"id": "clip", "type": "video", "title": "已保存视频", "width": 320, "position": map[string]any{"x": 0, "y": 0},
		"metadata": map[string]any{"status": "success", "storageKey": "resource:" + video.ID},
	}}, "connections": []any{}})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", "agent-canvas").Update("payload_json", string(doc)).Error; err != nil {
		t.Fatal(err)
	}
	s.legacyCloudAgentRootTask = false
	run := finishProjectMemoryRun(t, s, agentTestRequest())
	candidate := changeProjectMemory(t, s, AgentMemoryChange{
		RunID: run.ID, Level: "canvas", Action: "propose", IdempotencyKey: "clip-reference",
		SubjectKind: "shot", SubjectID: "clip", Facet: "reference", Source: AgentMemorySource{Type: "canvas", ID: "clip"},
	})
	if candidate.Latest == nil || candidate.Latest.Source == nil || candidate.Latest.Source.ResourceID != video.ID {
		t.Fatalf("video has no authorized source: %+v", candidate)
	}
	inspect := func() (*AgentMemoryChangeResult, error) {
		return s.ChangeAgentProjectMemory(ctx, "user", AgentMemoryChange{
			RunID: run.ID, Level: "canvas", Action: "inspect", IdempotencyKey: "inspect-clip",
			ID: candidate.ID, ExpectedRevision: candidate.Revision, TargetRevisionID: candidate.Latest.ID, MaxCredits: 1,
		})
	}
	pending, err := inspect()
	if err != nil || pending == nil || pending.Status != "pending" || pending.TaskID != "" {
		t.Fatalf("the first step should only start extraction: %+v %v", pending, err)
	}
	for pending.TaskID == "" {
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(150 * time.Millisecond):
		}
		pending, err = inspect()
		if err != nil || pending == nil || pending.Status != "pending" {
			t.Fatalf("frame extraction failed: %+v %v", pending, err)
		}
	}
	frames, running, err := s.projectVisionFrames(ctx, "user", video.ID, 2)
	if err != nil || running || len(frames) < 1 || len(frames) > 2 || calls.Load() != 0 {
		t.Fatalf("invalid selection before dispatch: %+v %v", frames, err)
	}
	if err := s.ProcessNextTask(); err != nil {
		t.Fatal(err)
	}
	got, err := inspect()
	if err != nil || got == nil || got.Status != "observed" || got.TaskID != pending.TaskID || calls.Load() != 1 ||
		int(sent.Load()) != len(frames) || got.Item == nil || got.Item.Latest == nil || !got.Item.Latest.Valid || !strings.Contains(got.Item.Latest.Value, "毫秒画面") {
		t.Fatalf("video evidence not linked to the supplied pixels: %+v %v", got, err)
	}
	var row model.AgentProjectMemoryRevision
	var evidence projectMemoryEvidence
	if err := db.First(&row, "id = ?", got.Item.Latest.ID).Error; err != nil || json.Unmarshal([]byte(row.EvidenceJSON), &evidence) != nil ||
		evidence.TaskID != pending.TaskID || !strings.Contains(evidence.Proof, `"timeMs"`) {
		t.Fatalf("video keyframe proof missing: %v", err)
	}
	if err := s.validateProjectVisionFrames("other", video.ID, frames); err == nil {
		t.Fatal("keyframe proof was accepted by another user")
	}
	frames[0].TimeMs++
	if err := s.validateProjectVisionFrames("user", video.ID, frames); err == nil {
		t.Fatal("accepted a changed frame timestamp")
	}
	frames[0].TimeMs--
	frames[0].Signature = ""
	if err := s.validateProjectVisionFrames("user", video.ID, frames); err == nil {
		t.Fatal("accepted an unversioned keyframe")
	}
	if got.Coverage == nil || len(got.Coverage.SampledTimesMS) != len(frames) || got.Item.Latest.Coverage == nil {
		t.Fatalf("missing video coverage: %+v", got.Coverage)
	}
	targetReq := AgentMemoryChange{RunID: run.ID, Level: "canvas", Action: "inspect", ID: candidate.ID,
		TargetRevisionID: candidate.Latest.ID, MaxCredits: 1, ExpectedRevision: got.Item.Revision,
		IdempotencyKey: "check-shot", Target: &AgentVisionTarget{ShotIndex: 1}}
	change := func(req AgentMemoryChange) *AgentMemoryChangeResult {
		t.Helper()
		res, err := s.ChangeAgentProjectMemory(t.Context(), "user", req)
		if err != nil || res == nil {
			t.Fatalf("target inspection failed: %v", err)
		}
		return res
	}
	first := change(targetReq)
	if first.Status != "pending" || first.TaskID == "" || first.TaskID == pending.TaskID || change(targetReq).TaskID != first.TaskID {
		t.Fatalf("unstable targeted task: %+v", first)
	}
	other := targetReq
	other.IdempotencyKey = "check-window"
	other.Target = &AgentVisionTarget{StartMS: 200, EndMS: 230, AnomalyID: "jump"}
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "user", other); err == nil {
		t.Fatal("second task dispatched concurrently")
	}
	if err := s.ProcessNextTask(); err != nil {
		t.Fatal(err)
	}
	// Worker completed, but the first observation has not been committed yet.
	// Reusing the operation key with a new range must not buy another call.
	mismatch := other
	mismatch.IdempotencyKey = targetReq.IdempotencyKey
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "user", mismatch); err == nil {
		t.Fatal("same idempotency key authorized a different time range")
	}
	adopted := changeProjectMemory(t, s, AgentMemoryChange{RunID: run.ID, Level: "canvas", Action: "confirm", ID: candidate.ID, ExpectedRevision: got.Item.Revision, TargetRevisionID: got.Item.Latest.ID, IdempotencyKey: "adopt-in-other-tab"})
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "user", other); err == nil {
		t.Fatal("an old revision was allowed to start an unrelated targeted task")
	}
	if _, err := s.repo.TaskForUser("user", projVisionTaskSlots("user", run.ID)[2]); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("stale request claimed the remaining slot: %v", err)
	}
	shot := change(targetReq)
	if shot.Item == nil || shot.Item.ConfirmedRevisionID != adopted.ConfirmedRevisionID || shot.Item.Revision != adopted.Revision+1 {
		t.Fatalf("late observation changed the formal choice: %+v", shot.Item)
	}
	if shot.Status != "observed" || shot.Coverage == nil || shot.Coverage.ShotIndex != 1 || shot.Item == nil || change(targetReq).TaskID != first.TaskID || calls.Load() != 2 {
		t.Fatalf("shot evidence or replay: %+v", shot)
	}
	other.ExpectedRevision = shot.Item.Revision
	second := change(other)
	if second.Status != "pending" || second.TaskID == "" || second.TaskID == first.TaskID {
		t.Fatalf("missing followup admission: %+v", second)
	}
	if err := s.ProcessNextTask(); err != nil {
		t.Fatal(err)
	}
	interval := change(other)
	if interval.Status != "observed" || interval.Item == nil || interval.Coverage == nil || interval.Coverage.AnomalyID != "jump" ||
		len(interval.Coverage.SampledTimesMS) != 1 || interval.Coverage.SampledTimesMS[0] != 200 || len(interval.Coverage.UnverifiedRanges) != 2 ||
		interval.Coverage.UnverifiedRanges[1].StartMS != 201 || calls.Load() != 3 {
		t.Fatalf("interval evidence: %+v", interval.Coverage)
	}
	other.ExpectedRevision = interval.Item.Revision
	other.IdempotencyKey = "over-limit"
	other.Target = &AgentVisionTarget{StartMS: 500, EndMS: 560}
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "user", other); err == nil {
		t.Fatal("third targeted call admitted")
	}
	orders, err := s.repo.BillingOrdersByTaskIDs("user", projVisionTaskSlots("user", run.ID))
	if err != nil || len(orders) != 3 {
		t.Fatalf("expected one default and two targeted orders: %d %v", len(orders), err)
	}
	changeProjectMemory(t, s, AgentMemoryChange{RunID: run.ID, Level: "canvas", Action: "delete", ID: candidate.ID, ExpectedRevision: interval.Item.Revision, IdempotencyKey: "erase-all"})
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "user", targetReq); err == nil || calls.Load() != 3 {
		t.Fatal("stale observation survived erasure or triggered additional work")
	}
}

func TestCloudAgentProjectVisionRejectsRevokedDispatch(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("REDIS_URL", "")
	for _, action := range []string{"delete", "undo", "disable", "move", "replace"} {
		t.Run(action, func(t *testing.T) {
			base, db, _ := cloudAgentVisionFixture(t)
			s := New(base.repo, base.dataDir)
			s.disablePiRuntime = true
			s.legacyCloudAgentRootTask = false
			t.Cleanup(func() { _ = s.Close() })
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.WriteHeader(http.StatusBadRequest)
			}))
			defer server.Close()
			if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": server.URL, "api_key": "test-only"}).Error; err != nil {
				t.Fatal(err)
			}
			run := finishProjectMemoryRun(t, s, agentTestRequest())
			item := changeProjectMemory(t, s, AgentMemoryChange{
				RunID: run.ID, Level: "canvas", Action: "propose", IdempotencyKey: "vision-source",
				SubjectKind: "character", SubjectID: "cat", Facet: "reference", Source: AgentMemorySource{Type: "canvas", ID: "cat"},
			})
			if item.Latest == nil || !item.Latest.Valid {
				t.Fatal("missing canvas source")
			}
			source := item.Latest.ID
			if action == "undo" {
				item = changeProjectMemory(t, s, AgentMemoryChange{
					RunID: run.ID, Level: "canvas", Action: "confirm", ID: item.ID, ExpectedRevision: item.Revision,
					TargetRevisionID: source, IdempotencyKey: "vision-adopt",
				})
			}
			req := AgentMemoryChange{
				RunID: run.ID, Level: "canvas", Action: "inspect", ID: item.ID, ExpectedRevision: item.Revision,
				TargetRevisionID: source, IdempotencyKey: "vision-authorize", MaxCredits: 1,
			}
			pending, err := s.ChangeAgentProjectMemory(t.Context(), "user", req)
			if err != nil || pending == nil || pending.Status != "pending" || pending.TaskID == "" {
				t.Fatalf("failed to enqueue inspection: %+v %v", pending, err)
			}
			queued, err := s.repo.TaskForUser("user", pending.TaskID)
			if err != nil || s.checkProjectVisionDispatch(queued) != nil {
				t.Fatalf("expected a valid authorization before revocation: %v", err)
			}
			switch action {
			case "delete", "undo":
				_, err = s.ChangeAgentProjectMemory(t.Context(), "user", AgentMemoryChange{
					RunID: run.ID, Level: "canvas", Action: action, ID: item.ID, ExpectedRevision: item.Revision, IdempotencyKey: "revoke-vision",
				})
			case "disable":
				_, err = s.UpdateAgentMemoryDocumentSettings("user", AgentMemoryDocSettingsRequest{Mode: "off"})
			case "move":
				project := model.Project{ID: "moved", Name: "另一个项目", UserID: "user", Status: model.ProjectStatusActive}
				if err := db.Create(&project).Error; err != nil {
					t.Fatal(err)
				}
				err = db.Model(&model.CanvasProject{}).Where("id = ?", run.CanvasID).Update("project_id", project.ID).Error
			case "replace":
				err = db.Model(&model.Resource{}).Where("id = ?", "ref-one").Update("ETag", "new-version").Error
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := s.ProcessNextTask(); err == nil {
				t.Fatal("revoked request was accepted")
			}
			task, order, err := s.repo.TaskWithBillingForUser("user", pending.TaskID)
			if err != nil || calls.Load() != 0 || task == nil || task.Status != model.TaskStatusFailed || task.Stage != "视觉核验授权不可用" ||
				order == nil || order.Status != model.BillingStatusRefunded || order.RefundedAmountMicrocredits != 100 {
				t.Fatalf("revoked request not stopped and refunded: calls=%d task=%+v order=%+v err=%v", calls.Load(), task, order, err)
			}
		})
	}
}
