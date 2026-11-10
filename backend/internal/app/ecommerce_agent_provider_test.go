package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/repository"
)

func TestEcommerceAgentImageEditSendsReferenceAndSupportedSize(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	pixel := image.NewRGBA(image.Rect(0, 0, 1, 1))
	pixel.Set(0, 0, color.RGBA{R: 255, A: 255})
	wantSize := "1024x1536"
	var pngBody bytes.Buffer
	if err := png.Encode(&pngBody, pixel); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if (r.URL.Path != "/images/edits" && r.URL.Path != "/v1/images/edits") || r.Header.Get("Authorization") != "Bearer server-key" {
			t.Errorf("request target/auth: %s %s", r.URL.Path, r.Header.Get("Authorization"))
		}
		if err := r.ParseMultipartForm(2 << 20); err != nil {
			t.Error(err)
			return
		}
		if r.FormValue("size") != wantSize || r.FormValue("model") != "gpt-image-1" || r.FormValue("prompt") != "faithful product" {
			t.Errorf("form fields: %v", r.MultipartForm.Value)
		}
		file, _, err := r.FormFile("image")
		if err != nil {
			t.Error(err)
			return
		}
		defer file.Close()
		var received bytes.Buffer
		_, _ = received.ReadFrom(file)
		if !bytes.Equal(received.Bytes(), pngBody.Bytes()) {
			t.Error("source product pixels were not sent")
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": []map[string]string{{"b64_json": base64.StdEncoding.EncodeToString(pngBody.Bytes())}}})
	}))
	defer server.Close()
	cfg := ecommerceProviderConfig{ImageBaseURL: server.URL, ImageKey: "server-key", ImageModel: "gpt-image-1", ImageTimeout: time.Second}
	got, upstreamURL, err := ecommerceImage(context.Background(), cfg, "test-task", "faithful product", "9:16", "image/png", pngBody.Bytes(), 32000)
	if err != nil || upstreamURL != "" || !bytes.Equal(got, pngBody.Bytes()) {
		t.Fatalf("image result bytes=%d url=%q err=%v", len(got), upstreamURL, err)
	}
	cfg.ImageProvider = &providerConfig{BaseURL: server.URL + "/v1", APIKey: "server-key", APIFormat: "openai", Model: "gpt-image-1"}
	got, upstreamURL, err = ecommerceImage(context.Background(), cfg, "test-task", "faithful product", "9:16", "image/png", pngBody.Bytes(), 32000)
	if err != nil || upstreamURL != "" || !bytes.Equal(got, pngBody.Bytes()) {
		t.Fatalf("existing provider transport: bytes=%d url=%q err=%v", len(got), upstreamURL, err)
	}
	wantSize = "1024x1824"
	cfg.ImageProvider.CapabilityConfig = &ModelCapabilityConfig{Image: &ImageCapabilityConfig{Size: ImageSizeConfig{Presets: []ImageSizePreset{{Tier: "1k", Ratio: "9:16", Size: wantSize, Width: 1024, Height: 1824}}, DefaultTier: "1k"}}}
	got, upstreamURL, err = ecommerceImage(context.Background(), cfg, "test-task", "faithful product", "9:16", "image/png", pngBody.Bytes(), 32000)
	if err != nil || upstreamURL != "" || !bytes.Equal(got, pngBody.Bytes()) {
		t.Fatalf("channel size preset: bytes=%d url=%q err=%v", len(got), upstreamURL, err)
	}
	if _, _, err := ecommerceImage(context.Background(), cfg, "test-task", "faithful product", "16:9", "image/png", pngBody.Bytes(), 32000); err == nil {
		t.Fatal("unsupported channel aspect ratio was sent upstream")
	}
}

func TestEcommerceChatJSONFallsBackWhenPrimaryFails(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	var primaryCalls, fallbackCalls atomic.Int32
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		primaryCalls.Add(1)
		http.Error(w, "upstream down", http.StatusBadGateway)
	}))
	defer primary.Close()
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fallbackCalls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{"content": `{"ok":true}`}}},
		})
	}))
	defer fallback.Close()

	svc := &Service{}
	svc.protocolRegistry()
	cfg := ecommerceProviderConfig{
		TextTimeout:       time.Second,
		TextThinkingLevel: "deep",
		TextProvider: &providerConfig{
			BaseURL: primary.URL, APIKey: "test-key", Model: "primary-model", InterfaceType: "chat-completion",
		},
		TextFallbacks: []ecommerceTextFallback{{
			Provider: providerConfig{
				BaseURL: fallback.URL, APIKey: "test-key", Model: "fallback-model", InterfaceType: "chat-completion",
			},
			ThinkingLevel: "low",
		}},
	}
	var result map[string]any
	if err := svc.ecommerceChatJSON(context.Background(), cfg, "task", "system", "prompt", nil, &result); err != nil {
		t.Fatal(err)
	}
	if primaryCalls.Load() != 1 || fallbackCalls.Load() != 1 {
		t.Fatalf("calls primary=%d fallback=%d", primaryCalls.Load(), fallbackCalls.Load())
	}
	if result["ok"] != true {
		t.Fatalf("fallback result was not returned: %#v", result)
	}
}

func TestEcommerceChatJSONFallsBackWhenPrimaryReturnsInvalidJSON(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	var fallbackCalls atomic.Int32
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{"content": "not json"}}},
		})
	}))
	defer primary.Close()
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fallbackCalls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{"content": `{"ok":true}`}}},
		})
	}))
	defer fallback.Close()

	svc := &Service{}
	svc.protocolRegistry()
	cfg := ecommerceProviderConfig{
		TextTimeout: time.Second,
		TextProvider: &providerConfig{
			BaseURL: primary.URL, APIKey: "test-key", Model: "primary-model", InterfaceType: "chat-completion",
		},
		TextFallbacks: []ecommerceTextFallback{{
			Provider: providerConfig{
				BaseURL: fallback.URL, APIKey: "test-key", Model: "fallback-model", InterfaceType: "chat-completion",
			},
		}},
	}
	var result map[string]any
	if err := svc.ecommerceChatJSON(context.Background(), cfg, "task", "system", "prompt", nil, &result); err != nil {
		t.Fatal(err)
	}
	if fallbackCalls.Load() != 1 || result["ok"] != true {
		t.Fatalf("fallback calls=%d result=%#v", fallbackCalls.Load(), result)
	}
}

func TestEcommerceChatJSONFallsBackWhenPrimaryResultFailsValidation(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	var fallbackCalls atomic.Int32
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{"content": `{"valid":false}`}}},
		})
	}))
	defer primary.Close()
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fallbackCalls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{"content": `{"valid":true}`}}},
		})
	}))
	defer fallback.Close()

	svc := &Service{}
	svc.protocolRegistry()
	cfg := ecommerceProviderConfig{
		TextTimeout: time.Second,
		TextProvider: &providerConfig{
			BaseURL: primary.URL, APIKey: "test-key", Model: "primary-model", InterfaceType: "chat-completion",
		},
		TextFallbacks: []ecommerceTextFallback{{
			Provider: providerConfig{
				BaseURL: fallback.URL, APIKey: "test-key", Model: "fallback-model", InterfaceType: "chat-completion",
			},
		}},
	}
	var result map[string]any
	validate := func(value any) error {
		parsed, _ := value.(*map[string]any)
		if parsed == nil || (*parsed)["valid"] != true {
			return errors.New("模型结果未通过阶段校验")
		}
		return nil
	}
	if err := svc.ecommerceChatJSON(context.Background(), cfg, "task", "system", "prompt", nil, &result, validate); err != nil {
		t.Fatal(err)
	}
	if fallbackCalls.Load() != 1 || result["valid"] != true {
		t.Fatalf("fallback calls=%d result=%#v", fallbackCalls.Load(), result)
	}
}

func TestEcommerceChatJSONDoesNotCallFallbackAfterPrimarySucceeds(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	var fallbackCalls atomic.Int32
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{"content": `{"ok":true}`}}},
		})
	}))
	defer primary.Close()
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fallbackCalls.Add(1)
		http.Error(w, "must not be called", http.StatusInternalServerError)
	}))
	defer fallback.Close()

	svc := &Service{}
	svc.protocolRegistry()
	cfg := ecommerceProviderConfig{
		TextTimeout: time.Second,
		TextProvider: &providerConfig{
			BaseURL: primary.URL, APIKey: "test-key", Model: "primary-model", InterfaceType: "chat-completion",
		},
		TextFallbacks: []ecommerceTextFallback{{
			Provider: providerConfig{
				BaseURL: fallback.URL, APIKey: "test-key", Model: "fallback-model", InterfaceType: "chat-completion",
			},
		}},
	}
	var result map[string]any
	if err := svc.ecommerceChatJSON(context.Background(), cfg, "task", "system", "prompt", nil, &result); err != nil {
		t.Fatal(err)
	}
	if fallbackCalls.Load() != 0 {
		t.Fatalf("fallback was called %d times after a primary success", fallbackCalls.Load())
	}
}

func TestEcommerceChatJSONFallsBackAfterPrimaryTimeout(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	var fallbackCalls atomic.Int32
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(200 * time.Millisecond)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{"content": `{"ok":false}`}}},
		})
	}))
	defer primary.Close()
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fallbackCalls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{"content": `{"ok":true}`}}},
		})
	}))
	defer fallback.Close()

	svc := &Service{}
	svc.protocolRegistry()
	cfg := ecommerceProviderConfig{
		TextTimeout: 50 * time.Millisecond,
		TextProvider: &providerConfig{
			BaseURL: primary.URL, APIKey: "test-key", Model: "primary-model", InterfaceType: "chat-completion",
		},
		TextFallbacks: []ecommerceTextFallback{{
			Provider: providerConfig{
				BaseURL: fallback.URL, APIKey: "test-key", Model: "fallback-model", InterfaceType: "chat-completion",
			},
		}},
	}
	var result map[string]any
	if err := svc.ecommerceChatJSON(context.Background(), cfg, "task", "system", "prompt", nil, &result); err != nil {
		t.Fatal(err)
	}
	if fallbackCalls.Load() != 1 || result["ok"] != true {
		t.Fatalf("fallback calls=%d result=%#v", fallbackCalls.Load(), result)
	}
}

func TestEcommerceChatJSONStopsAfterContextCancellation(t *testing.T) {
	var primaryCalls atomic.Int32
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		primaryCalls.Add(1)
	}))
	defer primary.Close()

	svc := &Service{}
	svc.protocolRegistry()
	cfg := ecommerceProviderConfig{
		TextTimeout: time.Second,
		TextProvider: &providerConfig{
			BaseURL: primary.URL, APIKey: "test-key", Model: "primary-model", InterfaceType: "chat-completion",
		},
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var result map[string]any
	if err := svc.ecommerceChatJSON(ctx, cfg, "task", "system", "prompt", nil, &result); !errors.Is(err, context.Canceled) {
		t.Fatalf("error = %v, want context.Canceled", err)
	}
	if primaryCalls.Load() != 0 {
		t.Fatalf("primary was called %d times after cancellation", primaryCalls.Load())
	}
}

func TestEcommerceChatJSONReturnsErrorWhenAllCandidatesFail(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "upstream down", http.StatusBadGateway)
	}))
	defer primary.Close()
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "upstream down too", http.StatusBadGateway)
	}))
	defer fallback.Close()

	svc := &Service{}
	svc.protocolRegistry()
	cfg := ecommerceProviderConfig{
		TextTimeout: time.Second,
		TextProvider: &providerConfig{
			BaseURL: primary.URL, APIKey: "test-key", Model: "primary-model", InterfaceType: "chat-completion",
		},
		TextFallbacks: []ecommerceTextFallback{{
			Provider: providerConfig{
				BaseURL: fallback.URL, APIKey: "test-key", Model: "fallback-model", InterfaceType: "chat-completion",
			},
		}},
	}
	var result map[string]any
	if err := svc.ecommerceChatJSON(context.Background(), cfg, "task", "system", "prompt", nil, &result); err == nil {
		t.Fatal("all candidates failed but no error was returned")
	}
}

func ecommerceQueueFallbackService(t *testing.T, endpoint string) (*Service, *gorm.DB, []ecommerceStageCandidate) {
	t.Helper()
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("AI_MODE", "disabled")
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + newID() + "?mode=memory&cache=shared"}, &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	svc, db, _, _ := creationTestServiceOnDatabase(t, db)
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	svc.coordinator = platform.NewCoordinatorWithRedis(nil, "ecommerce-fallback-test")
	svc.platform = nil
	features := defaultFeatureAvailability()
	features.EcommerceEnabled = true
	saveAdmissionFeatures(t, svc, features)
	candidates := make([]ecommerceStageCandidate, 0, 2)
	for index, name := range []string{"primary", "backup"} {
		channel := model.ModelChannel{ID: name + "-channel", Scope: model.ChannelScopeSystem, Name: name, Enabled: true, BaseURL: endpoint + "/v1", APIKey: "test-key", APIFormat: "openai"}
		profile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), name)
		profile.Text.References.MaxImages = 4
		item := model.ChannelModel{ID: name + "-model", ChannelID: channel.ID, ModelKey: name, ProviderModelKey: name, Capability: "text", Protocol: model.ChannelInterfaceChatCompletion, Enabled: true, PriceConfigured: true, BillingMode: "fixed_request", UnitPriceMicrocredits: 100, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, profile)}
		tier := model.ChannelModelPriceTier{ID: name + "-tier", ChannelModelID: item.ID, SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, Enabled: true, PriceConfigured: true, CostPricing: model.CreditCostPricing{Configured: true, UnitPriceMicrocredits: int64(10 + index*20)}}
		for _, value := range []any{&channel, &item, &tier} {
			if err := db.Create(value).Error; err != nil {
				t.Fatal(err)
			}
		}
		candidates = append(candidates, ecommerceStageCandidate{Ref: EcommerceAgentModelRef{ChannelModelID: item.ID, ChannelID: channel.ID, ModelKey: name}, ThinkingLevel: "auto"})
	}
	svc.protocolRegistry()
	if _, err := svc.RuntimePolicy(); err != nil {
		t.Fatal(err)
	}
	return svc, db, candidates
}

func ecommerceQueueFallbackTask(t *testing.T, db *gorm.DB, candidates []ecommerceStageCandidate) *model.Task {
	t.Helper()
	input := canvasGenerationInput{
		Mode: "text", Prompt: "识别商品并返回 JSON", Config: providerConfig{ChannelID: "primary-channel", ChannelModelKey: "primary", Model: "primary"},
		Metadata: map[string]any{"source": "ecommerce-agent", "stage": "product-understanding", "ecommerceAgentAdapter": "workbench-v1", "ecommerceDraft": EcommerceDraft{}, "ecommerceModelCandidates": candidates},
	}
	raw, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	task := &model.Task{ID: newID(), UserID: "user", Type: "canvas_text", Status: model.TaskStatusRunning, Model: "primary", ChannelModelID: "primary-model", RouteRun: 1, Attempts: 1, InputJSON: string(raw), BillingOrderID: newID()}
	order := &model.BillingOrder{ID: task.BillingOrderID, TaskID: task.ID, UserID: task.UserID, IdempotencyKey: task.ID, Status: model.BillingStatusRunning, Model: "primary", ChannelID: "primary-channel", ChannelModelID: "primary-model", Capability: "text", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, AmountMicrocredits: 100, ReservedAmountMicrocredits: 100, ChargeLimitSet: true, ChargeLimitMicrocredits: 100}
	for _, value := range []any{task, order} {
		if err := db.Create(value).Error; err != nil {
			t.Fatal(err)
		}
	}
	return task
}

func ecommerceQueueReply(w http.ResponseWriter, text string) {
	_ = json.NewEncoder(w).Encode(map[string]any{"choices": []map[string]any{{"message": map[string]any{"content": text}}}, "usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30}})
}

func TestEcommerceQueueFallbackReservesBudgetAndKeepsOneOrder(t *testing.T) {
	var primaryCalls, backupCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["model"] == "primary" {
			primaryCalls.Add(1)
			<-r.Context().Done()
			return
		}
		backupCalls.Add(1)
		ecommerceQueueReply(w, `{"category":"耳机","visibleDescription":"蓝色头戴耳机"}`)
	}))
	defer server.Close()
	svc, db, candidates := ecommerceQueueFallbackService(t, server.URL)
	task := ecommerceQueueFallbackTask(t, db, candidates)
	orderID, taskID := task.BillingOrderID, task.ID
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	attempt, err := svc.beginTaskRouteAttempt(task)
	if err != nil {
		t.Fatal(err)
	}
	result, err := svc.routeExecutor().execute(ctx, task, attempt)
	if err != nil || result.err != nil || !result.providerSucceeded {
		t.Fatalf("queue fallback result=%+v error=%v", result, err)
	}
	if ctx.Err() != nil || primaryCalls.Load() != 1 || backupCalls.Load() != 1 {
		t.Fatalf("budget/calls ctx=%v primary=%d backup=%d", ctx.Err(), primaryCalls.Load(), backupCalls.Load())
	}
	var stored model.Task
	if err := db.First(&stored, "id = ?", taskID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.Status != model.TaskStatusRunning || stored.BillingOrderID != orderID || stored.ChannelModelID != "backup-model" {
		t.Fatalf("task changed identity or entered a premature terminal state: %+v", stored)
	}
	var order model.BillingOrder
	if err := db.First(&order, "id = ?", orderID).Error; err != nil {
		t.Fatal(err)
	}
	if order.ChannelModelID != "backup-model" || order.AmountMicrocredits != 100 || order.ChargeLimitMicrocredits != 100 || order.CostAttemptsJSON == "" {
		t.Fatalf("execution cost or authorization was lost: %+v", order)
	}
	var count int64
	if err := db.Model(&model.BillingOrder{}).Where("task_id = ?", taskID).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("order count=%d err=%v", count, err)
	}
	attempts, err := svc.repo.RouteAttempts(taskID, 1)
	if err != nil || len(attempts) != 2 || attempts[0].ChannelModelID != "primary-model" || attempts[0].Status != "failed" || attempts[1].ChannelModelID != "backup-model" || attempts[1].Status != "succeeded" {
		t.Fatalf("attempt attribution=%+v err=%v", attempts, err)
	}
}

func TestEcommerceQueueFallbackHandlesPrimaryDisabledAfterAdmission(t *testing.T) {
	var primaryCalls, backupCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["model"] == "primary" {
			primaryCalls.Add(1)
		} else {
			backupCalls.Add(1)
		}
		ecommerceQueueReply(w, `{"category":"耳机","visibleDescription":"蓝色头戴耳机"}`)
	}))
	defer server.Close()
	svc, db, candidates := ecommerceQueueFallbackService(t, server.URL)
	task := ecommerceQueueFallbackTask(t, db, candidates)
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "primary-model").Update("enabled", false).Error; err != nil {
		t.Fatal(err)
	}
	attempt, err := svc.beginTaskRouteAttempt(task)
	if err != nil {
		t.Fatal(err)
	}
	result, err := svc.routeExecutor().execute(context.Background(), task, attempt)
	if err != nil || result.err != nil || !result.providerSucceeded || primaryCalls.Load() != 0 || backupCalls.Load() != 1 {
		t.Fatalf("result=%+v err=%v primary=%d backup=%d", result, err, primaryCalls.Load(), backupCalls.Load())
	}
}

func TestEcommerceQueueFallbackFailureIsNotRetriedByGenericRouter(t *testing.T) {
	var primaryCalls, backupCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["model"] == "primary" {
			primaryCalls.Add(1)
			ecommerceQueueReply(w, `{}`)
			return
		}
		backupCalls.Add(1)
		http.Error(w, "limited", http.StatusTooManyRequests)
	}))
	defer server.Close()
	svc, db, candidates := ecommerceQueueFallbackService(t, server.URL)
	task := ecommerceQueueFallbackTask(t, db, candidates)
	task.LogicalModelID, task.RouteID = "original-logical", "original-route"
	if err := db.Model(task).Updates(map[string]any{"logical_model_id": task.LogicalModelID, "route_id": task.RouteID}).Error; err != nil {
		t.Fatal(err)
	}
	attempt, err := svc.beginTaskRouteAttempt(task)
	if err != nil {
		t.Fatal(err)
	}
	result, err := svc.routeExecutor().execute(context.Background(), task, attempt)
	if err != nil || result.err == nil || result.providerSucceeded || primaryCalls.Load() != 1 || backupCalls.Load() != 1 {
		t.Fatalf("result=%+v err=%v primary=%d backup=%d", result, err, primaryCalls.Load(), backupCalls.Load())
	}
	attempts, err := svc.repo.RouteAttempts(task.ID, task.RouteRun)
	if err != nil || len(attempts) != 2 || attempts[0].ChannelModelID != "primary-model" || attempts[1].ChannelModelID != "backup-model" || attempts[1].FailureCode != "upstream_429" {
		t.Fatalf("failure was attributed to the wrong attempt: %+v err=%v", attempts, err)
	}
	if len(svc.routeHealthBlocked) != 0 {
		t.Fatalf("backup failure blocked the primary route: %#v", svc.routeHealthBlocked)
	}
}

func TestEcommerceFallbackSelectionUsesActualImageCount(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		http.Error(w, "selection must not dispatch", http.StatusInternalServerError)
	}))
	defer server.Close()
	svc, db, _ := ecommerceQueueFallbackService(t, server.URL)
	narrowRow, err := svc.repo.ChannelModel("primary-model")
	if err != nil {
		t.Fatal(err)
	}
	wideRow, err := svc.repo.ChannelModel("backup-model")
	if err != nil {
		t.Fatal(err)
	}
	narrow, wide := *narrowRow, *wideRow
	profile := DefaultModelCapabilityConfigForModel(string(narrow.Protocol), narrow.ModelKey)
	profile.Text.References.MaxImages = 1
	narrow.CapabilityConfigJSON = mustEncodeModelCapabilityConfig(t, profile)
	if err := db.Model(&narrow).Update("capability_config_json", narrow.CapabilityConfigJSON).Error; err != nil {
		t.Fatal(err)
	}
	narrowSpec, err := channelModelCapabilitySpec(narrow, svc.protocolRegistry())
	if err != nil {
		t.Fatal(err)
	}
	wideSpec, err := channelModelCapabilitySpec(wide, svc.protocolRegistry())
	if err != nil {
		t.Fatal(err)
	}
	cached := cachedLogicalModel{Model: model.LogicalModel{ID: "logical-backup", Enabled: true, Capability: "text", PricePolicy: "channel"}, Revision: model.LogicalModelRevision{ID: "revision", LogicalModelID: "logical-backup"}, ProductSpec: wideSpec, Defaults: map[string]any{}, Routes: []cachedLogicalRoute{
		{Route: model.LogicalModelRoute{ID: "narrow-route", Enabled: true, Weight: 1, Priority: 100}, CapabilitySpec: narrowSpec, ChannelModel: narrow},
		{Route: model.LogicalModelRoute{ID: "wide-route", Enabled: true, Weight: 1, Priority: 1}, CapabilitySpec: wideSpec, ChannelModel: wide},
	}}
	svc.routeCatalogTTL = time.Hour
	svc.routeCatalog = &routeCatalogSnapshot{LoadedAt: time.Now(), Models: map[string]cachedLogicalModel{"logical-backup": cached}}
	var pixels bytes.Buffer
	if err := png.Encode(&pixels, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	uri := "data:image/png;base64," + base64.StdEncoding.EncodeToString(pixels.Bytes())
	input := canvasGenerationInput{Mode: "text", Prompt: "Describe all four product views", ReferenceImages: []providerMedia{{DataURL: uri}, {DataURL: uri}, {DataURL: uri}, {DataURL: uri}}}
	selection, err := svc.prepareEcommerceTextCandidate(withProtocolRegistry(context.Background(), svc.protocolRegistry()), "user", input, ecommerceStageCandidate{Ref: EcommerceAgentModelRef{LogicalModelID: "logical-backup"}})
	if err != nil {
		t.Fatal(err)
	}
	if selection.Routed == nil || selection.Routed.Route.ID != "wide-route" || len(selection.Input.ReferenceImages) != 4 {
		t.Fatalf("wrong route for four images: %+v", selection)
	}
	if calls.Load() != 0 {
		t.Fatalf("preparing a candidate sent %d requests", calls.Load())
	}
}

func TestEcommercePlanningBatchesRetryOnlyFailedBatch(t *testing.T) {
	var primaryCalls [3]atomic.Int32
	var backupCalls [3]atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		messages, _ := json.Marshal(body["messages"])
		index := 0
		if strings.Contains(string(messages), "第 3–4 张") {
			index = 1
		} else if strings.Contains(string(messages), "第 5–6 张") {
			index = 2
		}
		if body["model"] == "primary" {
			primaryCalls[index].Add(1)
			if index == 1 {
				http.Error(w, "primary unavailable", http.StatusBadGateway)
				return
			}
		} else {
			backupCalls[index].Add(1)
		}
		text := fmt.Sprintf(`{"productSummary":"耳机","visualStrategy":"保持蓝色","confirmedFacts":[],"uncertainFacts":[],"qualityChecks":[],"images":[{"id":"image-%d","imageType":"detail","prompt":"蓝色耳机正面"},{"id":"image-%d","imageType":"detail","prompt":"蓝色耳机侧面"}]}`, index*2+1, index*2+2)
		ecommerceQueueReply(w, text)
	}))
	defer server.Close()
	svc, db, candidates := ecommerceQueueFallbackService(t, server.URL)
	task := ecommerceQueueFallbackTask(t, db, candidates)
	execution := &ecommerceTextExecution{service: svc, task: *task, selections: map[string]ecommerceTextSelection{}}
	input := canvasGenerationInput{Mode: "text", Prompt: "Write a six-page detail plan", Metadata: map[string]any{"source": "ecommerce-agent", "stage": "planning", "ecommerceModelCandidates": candidates}}
	ctx := withProtocolRegistry(withProviderAnalytics(withTaskExecutionID(context.Background(), task.ID), svc, *task), svc.protocolRegistry())
	result, err := runEcommercePlanningBatches(ctx, input, EcommerceDraft{Count: 6, ImageType: "detail"}, execution.run)
	if err != nil {
		t.Fatal(err)
	}
	var plan model.EcommercePlan
	if err := ecommerceParseJSON(stringValue(result["text"]), &plan); err != nil || len(plan.Images) != 6 {
		t.Fatalf("merged pages=%d err=%v", len(plan.Images), err)
	}
	for i := 0; i < 3; i++ {
		wantBackup := int32(0)
		if i == 1 {
			wantBackup = 1
		}
		if primaryCalls[i].Load() != 1 || backupCalls[i].Load() != wantBackup {
			t.Fatalf("batch %d primary=%d backup=%d", i, primaryCalls[i].Load(), backupCalls[i].Load())
		}
	}
}

func ecommerceDirectFallbackConfig(endpoint string) ecommerceProviderConfig {
	return ecommerceProviderConfig{
		TextTimeout:   time.Second,
		TextProvider:  &providerConfig{BaseURL: endpoint + "/v1", APIKey: "test-key", Model: "primary", InterfaceType: "chat-completion"},
		TextFallbacks: []ecommerceTextFallback{{Provider: providerConfig{BaseURL: endpoint + "/v1", APIKey: "test-key", Model: "backup", InterfaceType: "chat-completion"}}},
	}
}

func TestEcommerceChatJSONReservesBackupBudgetWithinParentDeadline(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	var primaryCalls, backupCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["model"] == "primary" {
			primaryCalls.Add(1)
			<-r.Context().Done()
			return
		}
		backupCalls.Add(1)
		ecommerceQueueReply(w, `{"ok":true}`)
	}))
	defer server.Close()
	svc := &Service{}
	svc.protocolRegistry()
	cfg := ecommerceDirectFallbackConfig(server.URL)
	// Same ratio as a 60-second provider limit within a 25-second style step.
	cfg.TextTimeout = 6 * time.Second
	ctx, cancel := context.WithTimeout(context.Background(), 2500*time.Millisecond)
	defer cancel()
	var result map[string]any
	if err := svc.ecommerceChatJSON(ctx, cfg, "style", "system", "prompt", nil, &result); err != nil {
		t.Fatal(err)
	}
	if ctx.Err() != nil || result["ok"] != true || primaryCalls.Load() != 1 || backupCalls.Load() != 1 {
		t.Fatalf("parent budget/calls ctx=%v result=%v primary=%d backup=%d", ctx.Err(), result, primaryCalls.Load(), backupCalls.Load())
	}
}

func TestEcommerceChatJSONCancellationDuringPrimaryPreventsBackup(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var primaryCalls, backupCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["model"] == "primary" {
			primaryCalls.Add(1)
			cancel()
			http.Error(w, "request canceled", http.StatusBadGateway)
			return
		}
		backupCalls.Add(1)
		ecommerceQueueReply(w, `{"ok":true}`)
	}))
	defer server.Close()
	svc := &Service{}
	svc.protocolRegistry()
	var result map[string]any
	err := svc.ecommerceChatJSON(ctx, ecommerceDirectFallbackConfig(server.URL), "task", "system", "prompt", nil, &result)
	if !errors.Is(err, context.Canceled) || primaryCalls.Load() != 1 || backupCalls.Load() != 0 {
		t.Fatalf("cancel err=%v primary=%d backup=%d", err, primaryCalls.Load(), backupCalls.Load())
	}
}

func TestEcommerceChatJSONFailedValidationDoesNotCommitOutput(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	var backupCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["model"] == "primary" {
			ecommerceQueueReply(w, `{"value":"invalid-primary","accepted":false}`)
			return
		}
		backupCalls.Add(1)
		http.Error(w, "backup unavailable", http.StatusBadGateway)
	}))
	defer server.Close()
	svc := &Service{}
	svc.protocolRegistry()
	type response struct {
		Value    string `json:"value"`
		Accepted bool   `json:"accepted"`
	}
	want := response{Value: "previous-valid-value", Accepted: true}
	result := want
	validate := func(value any) error {
		parsed := value.(*response)
		parsed.Value = "validator-repair"
		if !parsed.Accepted {
			return errors.New("invalid semantic result")
		}
		return nil
	}
	err := svc.ecommerceChatJSON(context.Background(), ecommerceDirectFallbackConfig(server.URL), "task", "system", "prompt", nil, &result, validate)
	if err == nil || backupCalls.Load() != 1 || result != want {
		t.Fatalf("failed attempt committed output: result=%+v want=%+v backup=%d err=%v", result, want, backupCalls.Load(), err)
	}
}

func TestEcommerceQueueFallbackStopsOnUserChannelPermissionFailure(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		ecommerceQueueReply(w, `{"category":"耳机","visibleDescription":"蓝色头戴耳机"}`)
	}))
	defer server.Close()
	svc, db, candidates := ecommerceQueueFallbackService(t, server.URL)
	task := ecommerceQueueFallbackTask(t, db, candidates)
	group := model.UserGroup{ID: "backup-only-group", Code: "backup-only", Name: "Backup only", AllChannels: false, RatioBasisPoints: 10000}
	for _, value := range []any{&group, &model.UserGroupChannel{GroupID: group.ID, ChannelID: "backup-channel"}} {
		if err := db.Create(value).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Model(&model.User{}).Where("id = ?", task.UserID).Update("user_group", group.Code).Error; err != nil {
		t.Fatal(err)
	}
	svc.invalidateUserGroups()
	attempt, err := svc.beginTaskRouteAttempt(task)
	if err != nil {
		t.Fatal(err)
	}
	result, err := svc.routeExecutor().execute(context.Background(), task, attempt)
	if err != nil || result.err == nil || result.providerSucceeded || calls.Load() != 0 {
		t.Fatalf("permission failure used another model: result=%+v err=%v calls=%d", result, err, calls.Load())
	}
	attempts, err := svc.repo.RouteAttempts(task.ID, task.RouteRun)
	if err != nil || len(attempts) != 0 {
		t.Fatalf("permission failure created attempts: %+v err=%v", attempts, err)
	}
}

func TestEcommerceQueueFallbackStopsAfterLeaseLoss(t *testing.T) {
	var db *gorm.DB
	var taskID string
	var primaryCalls, backupCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["model"] == "primary" {
			primaryCalls.Add(1)
			if err := db.Model(&model.Task{}).Where("id = ?", taskID).Updates(map[string]any{"lease_owner": "new-worker", "lease_expires_at": time.Now().Add(time.Minute)}).Error; err != nil {
				t.Error(err)
			}
			http.Error(w, "primary failed after lease changed", http.StatusBadGateway)
			return
		}
		backupCalls.Add(1)
		ecommerceQueueReply(w, `{"category":"耳机","visibleDescription":"蓝色头戴耳机"}`)
	}))
	defer server.Close()
	svc, queueDB, candidates := ecommerceQueueFallbackService(t, server.URL)
	db = queueDB
	task := ecommerceQueueFallbackTask(t, db, candidates)
	taskID = task.ID
	expires := time.Now().Add(time.Minute)
	task.LeaseOwner, task.LeaseExpiresAt = "old-worker", &expires
	if err := db.Model(task).Updates(map[string]any{"lease_owner": task.LeaseOwner, "lease_expires_at": expires}).Error; err != nil {
		t.Fatal(err)
	}
	attempt, err := svc.beginTaskRouteAttempt(task)
	if err != nil {
		t.Fatal(err)
	}
	result, err := svc.routeExecutor().execute(context.Background(), task, attempt)
	if !errors.Is(err, repository.ErrTaskStateConflict) && !errors.Is(result.err, repository.ErrTaskStateConflict) {
		t.Fatalf("lease loss error=%v execution=%v", err, result.err)
	}
	if primaryCalls.Load() != 1 || backupCalls.Load() != 0 {
		t.Fatalf("stale worker dispatched backup: primary=%d backup=%d", primaryCalls.Load(), backupCalls.Load())
	}
	var stored model.Task
	if err := db.First(&stored, "id = ?", task.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.LeaseOwner != "new-worker" || stored.ChannelModelID != "primary-model" || stored.Status != model.TaskStatusRunning {
		t.Fatalf("stale worker overwrote the new lease or task result: %+v", stored)
	}
}

func TestEcommerceQueueFallbackSkipsPrimaryWithoutActivePriceTier(t *testing.T) {
	var primaryCalls, backupCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["model"] == "primary" {
			primaryCalls.Add(1)
		} else {
			backupCalls.Add(1)
		}
		ecommerceQueueReply(w, `{"category":"耳机","visibleDescription":"蓝色头戴耳机"}`)
	}))
	defer server.Close()
	svc, db, candidates := ecommerceQueueFallbackService(t, server.URL)
	task := ecommerceQueueFallbackTask(t, db, candidates)
	if err := db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "primary-tier").Update("enabled", false).Error; err != nil {
		t.Fatal(err)
	}
	var primary model.ChannelModel
	if err := db.First(&primary, "id = ?", "primary-model").Error; err != nil || !primary.PriceConfigured {
		t.Fatalf("fixture must retain model's scalar configured flag: %+v err=%v", primary, err)
	}
	attempt, err := svc.beginTaskRouteAttempt(task)
	if err != nil {
		t.Fatal(err)
	}
	result, err := svc.routeExecutor().execute(context.Background(), task, attempt)
	if err != nil || result.err != nil || !result.providerSucceeded || primaryCalls.Load() != 0 || backupCalls.Load() != 1 {
		t.Fatalf("unpriced model was dispatched: result=%+v err=%v primary=%d backup=%d", result, err, primaryCalls.Load(), backupCalls.Load())
	}
	attempts, err := svc.repo.RouteAttempts(task.ID, task.RouteRun)
	if err != nil || len(attempts) != 1 || attempts[0].ChannelModelID != "backup-model" {
		t.Fatalf("unexpected unpriced attempt: %+v err=%v", attempts, err)
	}
}

func TestEcommerceCandidateImagesUseSeparateModelLimits(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		http.Error(w, "candidate preparation must not dispatch", http.StatusInternalServerError)
	}))
	defer server.Close()
	svc, db, candidates := ecommerceQueueFallbackService(t, server.URL)
	limits := []int64{800 * 1024, 100 * 1024}
	for index, candidate := range candidates {
		profile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), candidate.Ref.ModelKey)
		profile.Text.References.MaxImages = 4
		profile.Text.References.MaxImageBytes = limits[index]
		if err := db.Model(&model.ChannelModel{}).Where("id = ?", candidate.Ref.ChannelModelID).Update("capability_config_json", mustEncodeModelCapabilityConfig(t, profile)).Error; err != nil {
			t.Fatal(err)
		}
	}
	original := textModelTestNoisyPNG(t, 1400, 1000, false)
	if int64(len(original)) <= limits[0] {
		t.Fatal("fixture must exceed both model limits")
	}
	uri := "data:image/png;base64," + base64.StdEncoding.EncodeToString(original)
	input := canvasGenerationInput{Mode: "text", Prompt: "Describe the product", ReferenceImages: []providerMedia{{DataURL: uri, MimeType: "image/png", Bytes: int64(len(original)), Width: 1400, Height: 1000}}}
	var prepared [2]string
	for index, candidate := range candidates {
		selection, err := svc.prepareEcommerceTextCandidate(withProtocolRegistry(context.Background(), svc.protocolRegistry()), "user", input, candidate)
		if err != nil {
			t.Fatal(err)
		}
		prepared[index] = selection.Input.ReferenceImages[0].DataURL
		_, payload, ok := splitCreationDataURL(prepared[index])
		if !ok {
			t.Fatal("candidate image was not an inline image")
		}
		data, err := base64.StdEncoding.DecodeString(payload)
		if err != nil || int64(len(data)) > limits[index] {
			t.Fatalf("candidate %d image bytes=%d limit=%d error=%v", index, len(data), limits[index], err)
		}
	}
	if prepared[0] == prepared[1] || input.ReferenceImages[0].DataURL != uri || input.ReferenceImages[0].Bytes != int64(len(original)) {
		t.Fatal("candidate copies shared compression or mutated the original input")
	}
	if calls.Load() != 0 {
		t.Fatalf("candidate preparation sent %d requests", calls.Load())
	}
}

func TestEcommerceQueueFallbackSkipsMalformedPrimaryChannelSettings(t *testing.T) {
	for _, setting := range []string{"headers", "media-transport"} {
		t.Run(setting, func(t *testing.T) {
			var primaryCalls, backupCalls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				if body["model"] == "primary" {
					primaryCalls.Add(1)
				} else {
					backupCalls.Add(1)
				}
				ecommerceQueueReply(w, `{"category":"耳机","visibleDescription":"蓝色头戴耳机"}`)
			}))
			defer server.Close()
			svc, db, candidates := ecommerceQueueFallbackService(t, server.URL)
			task := ecommerceQueueFallbackTask(t, db, candidates)
			if setting == "headers" {
				if err := db.Model(&model.ModelChannel{}).Where("id = ?", "primary-channel").Update("headers_json", "{invalid").Error; err != nil {
					t.Fatal(err)
				}
			} else if err := svc.repo.SaveSystemSetting(&model.SystemSetting{Key: "channel_media_transport:primary-channel", ValueJSON: "{invalid"}); err != nil {
				t.Fatal(err)
			}
			attempt, err := svc.beginTaskRouteAttempt(task)
			if err != nil {
				t.Fatal(err)
			}
			result, err := svc.routeExecutor().execute(context.Background(), task, attempt)
			if err != nil || result.err != nil || !result.providerSucceeded || primaryCalls.Load() != 0 || backupCalls.Load() != 1 {
				t.Fatalf("malformed channel blocked backup: result=%+v err=%v primary=%d backup=%d", result, err, primaryCalls.Load(), backupCalls.Load())
			}
		})
	}
}

func TestEcommerceQueueFallbackAdaptsInlineImageToBackupTransport(t *testing.T) {
	var primaryCalls, backupCalls atomic.Int32
	var imageReceived atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["model"] == "primary" {
			primaryCalls.Add(1)
		} else {
			backupCalls.Add(1)
			messages, _ := json.Marshal(body["messages"])
			imageReceived.Store(strings.Contains(string(messages), "data:image/png;base64,"))
		}
		ecommerceQueueReply(w, `{"category":"耳机","visibleDescription":"蓝色头戴耳机"}`)
	}))
	defer server.Close()
	svc, db, candidates := ecommerceQueueFallbackService(t, server.URL)
	for _, setting := range []*model.SystemSetting{
		{Key: "channel_media_transport:primary-channel", ValueJSON: `{"image":"url"}`},
		{Key: "channel_media_transport:backup-channel", ValueJSON: `{"image":"base64"}`},
	} {
		if err := svc.repo.SaveSystemSetting(setting); err != nil {
			t.Fatal(err)
		}
	}
	task := ecommerceQueueFallbackTask(t, db, candidates)
	var input canvasGenerationInput
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	var pixels bytes.Buffer
	if err := png.Encode(&pixels, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	input.ReferenceImages = []providerMedia{{DataURL: "data:image/png;base64," + base64.StdEncoding.EncodeToString(pixels.Bytes()), MimeType: "image/png"}}
	raw, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	task.InputJSON = string(raw)
	if err := db.Model(task).Update("input_json", task.InputJSON).Error; err != nil {
		t.Fatal(err)
	}
	attempt, err := svc.beginTaskRouteAttempt(task)
	if err != nil {
		t.Fatal(err)
	}
	result, err := svc.routeExecutor().execute(context.Background(), task, attempt)
	if err != nil || result.err != nil || !result.providerSucceeded || primaryCalls.Load() != 0 || backupCalls.Load() != 1 || !imageReceived.Load() {
		t.Fatalf("backup did not receive its supported image transport: result=%+v err=%v primary=%d backup=%d image=%v", result, err, primaryCalls.Load(), backupCalls.Load(), imageReceived.Load())
	}
}

func TestEcommerceQueueFallbackStopsWhenAPILogCannotBePersisted(t *testing.T) {
	var primaryCalls, backupCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["model"] == "primary" {
			primaryCalls.Add(1)
			http.Error(w, "primary unavailable", http.StatusBadGateway)
			return
		}
		backupCalls.Add(1)
		ecommerceQueueReply(w, `{"category":"耳机","visibleDescription":"蓝色头戴耳机"}`)
	}))
	defer server.Close()
	svc, db, candidates := ecommerceQueueFallbackService(t, server.URL)
	task := ecommerceQueueFallbackTask(t, db, candidates)
	logFailure := errors.New("fixture API log persistence failure")
	const callback = "ecommerce-fallback-test:reject-api-log"
	if err := db.Callback().Create().Before("gorm:create").Register(callback, func(tx *gorm.DB) {
		if tx.Statement.Schema != nil && tx.Statement.Schema.Table == "api_call_logs" {
			_ = tx.AddError(logFailure)
		}
	}); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Callback().Create().Remove(callback) }()
	attempt, err := svc.beginTaskRouteAttempt(task)
	if err != nil {
		t.Fatal(err)
	}
	result, err := svc.routeExecutor().execute(context.Background(), task, attempt)
	if err == nil && result.err == nil {
		t.Fatal("API log persistence failure was reported as success")
	}
	if primaryCalls.Load() != 1 || backupCalls.Load() != 0 {
		t.Fatalf("logging failure dispatched another billable request: primary=%d backup=%d", primaryCalls.Load(), backupCalls.Load())
	}
	attempts, readErr := svc.repo.RouteAttempts(task.ID, task.RouteRun)
	if readErr != nil || len(attempts) != 1 || attempts[0].ChannelModelID != "primary-model" {
		t.Fatalf("logging failure started backup attempt: %+v err=%v", attempts, readErr)
	}
	var order model.BillingOrder
	if err := db.First(&order, "id = ?", task.BillingOrderID).Error; err != nil {
		t.Fatal(err)
	}
	if order.Status != model.BillingStatusUncertain {
		t.Fatalf("logging failure did not preserve billing uncertainty: %s", order.Status)
	}
}
