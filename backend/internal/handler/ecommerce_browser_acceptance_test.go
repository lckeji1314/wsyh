package handler

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"yingce/backend/internal/auth"
	"yingce/backend/internal/database"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/service"
)

// The only configured model channel is a loopback HTTP server. Every request
// goes through actual task admission, quota reservation, worker and settlement.
type commerceLocalChannel struct {
	checks atomic.Int64
	images atomic.Int64
	plans  atomic.Int64
	photo  []byte
}

func commerceTestPhoto(seed uint8) []byte {
	img := image.NewRGBA(image.Rect(0, 0, 1024, 1024))
	for y := 0; y < 1024; y++ {
		for x := 0; x < 1024; x++ {
			stripe := uint8(x % 150 / 8)
			c := color.RGBA{245, 243, 238, 255}
			if x >= 370 && x < 650 && y >= 139 && y < 253 {
				c = color.RGBA{30, 62, 57, 255}
			}
			if x >= 315 && x < 705 && y >= 227 && y < 835 {
				c = color.RGBA{23 + stripe, 125 + seed, 102, 255}
			}
			if x >= 345 && x < 675 && y >= 405 && y < 643 {
				c = color.RGBA{245, 238, 221, 255}
			}
			if (x-510)*(x-510)+(y-520)*(y-520) < 5600 {
				c = color.RGBA{148 + seed, 85, 52, 255}
			}
			img.SetRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		panic(err)
	}
	return buf.Bytes()
}

func (m *commerceLocalChannel) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "local provider requires POST", 405)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if strings.HasSuffix(r.URL.Path, "/images/generations") || strings.HasSuffix(r.URL.Path, "/images/edits") {
		if _, err := io.Copy(io.Discard, io.LimitReader(r.Body, 32<<20)); err != nil {
			http.Error(w, "read upload", 400)
			return
		}
		m.images.Add(1)
		_ = json.NewEncoder(w).Encode(gin.H{"data": []gin.H{{"b64_json": base64.StdEncoding.EncodeToString(m.photo)}}})
		return
	}
	if !strings.HasSuffix(r.URL.Path, "/chat/completions") {
		http.Error(w, "unexpected local provider operation", 400)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 32<<20))
	if err != nil || !json.Valid(body) {
		http.Error(w, "invalid JSON", 400)
		return
	}
	var answer any
	if bytes.Contains(body, []byte("styleContamination")) && bytes.Contains(body, []byte("occlusion")) {
		count := bytes.Count(body, []byte(`"type":"image_url"`))
		if count < 2 {
			http.Error(w, "missing comparison photos", 400)
			return
		}
		m.checks.Add(1)
		evidence := []gin.H{}
		for i := 1; i <= count; i++ {
			evidence = append(evidence, gin.H{"input": i, "description": "受控素材中心区域", "box": []float64{0.25, 0.2, 0.45, 0.55}})
		}
		checks := []gin.H{}
		for _, code := range strings.Fields("shape color packaging logo brand parts proportion specification quantity styleContamination sku occlusion copy") {
			checks = append(checks, gin.H{"code": code, "description": "本地确定性替身结果", "verdict": "risk", "evidence": evidence})
		}
		answer = gin.H{"summary": "受控验收报告，需人工核对", "verdict": "risk", "checks": checks}
	} else {
		m.plans.Add(1)
		answer = gin.H{"productSummary": "受控商品展示", "confirmedFacts": []string{}, "uncertainFacts": []string{}, "qualityChecks": []string{"核对图像"}, "visualStrategy": "暖色背景，保持包装轮廓", "images": []gin.H{{
			"id": "image-1", "imageType": "detail", "platform": "taobao", "language": "zh-CN", "goal": "展示商品外观", "theme": "日常使用", "composition": "自然光下的正面特写", "mainVisual": "商品原貌与外观细节", "lighting": "自然光", "fidelity": "保留原商品的颜色和结构", "performanceAngle": "可见设计｜外观轮廓清楚展示，保留原图中的包装形态", "informationComponent": "标题导语｜顶部留白放置标题，主体居中并保留安全边距", "prompt": "正面展示商品主图中的实物，保留原本品牌和色彩，商品主体突出，顶部留白", "copy": "看得见的细节", "verifiedClaims": "", "negativePrompt": "避免遮挡", "imageModel": "gpt-image-2", "ratio": "1:1", "resolution": "1K",
		}}}
	}
	text, _ := json.Marshal(answer)
	if bytes.Contains(body, []byte(`"stream":true`)) {
		w.Header().Set("Content-Type", "text/event-stream")
		chunk, _ := json.Marshal(gin.H{"choices": []gin.H{{"index": 0, "delta": gin.H{"content": string(text)}}}})
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", chunk)
		return
	}
	_ = json.NewEncoder(w).Encode(gin.H{"id": "controlled-response", "choices": []gin.H{{"index": 0, "finish_reason": "stop", "message": gin.H{"role": "assistant", "content": string(text)}}}})
}

func TestEcommerceBrowserAcceptance(t *testing.T) {
	// Keep default execution ephemeral. The optional browser listener never binds
	// a non-loopback address or points to an existing database or credentials.
	for _, key := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "TEXT_API_KEY", "IMAGE_API_KEY", "YINGCE_AGENT_URL", "REDIS_URL", "CANVAS_PUBLIC_BASE_URL", "CANVAS_ALLOW_PRIVATE_UPSTREAMS"} {
		t.Setenv(key, "")
	}
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("AI_MODE", "disabled")
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	dir := t.TempDir()
	channel := &commerceLocalChannel{photo: commerceTestPhoto(17)}
	provider := httptest.NewServer(channel)
	defer provider.Close()
	db, err := gorm.Open(sqlite.Open(filepath.Join(dir, "test.db")+"?_journal_mode=WAL&_busy_timeout=5000"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	check(err)
	conn, err := db.DB()
	check(err)
	defer conn.Close()
	conn.SetMaxOpenConns(2)
	check(db.AutoMigrate(database.Models()...))
	insert := func(row any) { t.Helper(); check(db.Create(row).Error) }
	const buyer = "qa-buyer"
	user := &model.User{ID: buyer, Username: buyer, Role: model.UserRoleUser, Status: model.UserStatusActive}
	insert(user)
	insert(&model.CreditAccount{UserID: buyer, AvailableMicrocredits: 100_000_000})
	insert(&model.ModelChannel{ID: "qa-channel", Scope: model.ChannelScopeSystem, Enabled: true, Name: "本地受控测试", BaseURL: provider.URL + "/v1", APIFormat: "openai", APIKey: "test-only", ModelsJSON: "[]"})
	seed := func(key, capability string, protocol model.ChannelInterfaceType, price int64) {
		profile := service.DefaultModelCapabilityConfigForModel(string(protocol), key)
		if capability == "text" {
			profile.Text.References.MaxImages = 12
		}
		raw, err := json.Marshal(profile)
		check(err)
		insert(&model.ChannelModel{ID: key, ChannelID: "qa-channel", ModelKey: key, DisplayName: key, ProviderModelKey: key, Capability: capability, Protocol: protocol, CapabilityConfigJSON: string(raw), BillingMode: "fixed_request", UnitPriceMicrocredits: price, PriceConfigured: true, Enabled: true})
		insert(&model.ChannelModelPriceTier{ID: key + "-tier", ChannelModelID: key, SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: price, PriceConfigured: true, Enabled: true})
	}
	seed("qa-vision", "text", model.ChannelInterfaceChatCompletion, 100_000)
	seed("gpt-image-2", "image", model.ChannelInterfaceOpenAIImage, 200_000)
	insert(&model.SystemSetting{Key: "feature_availability", ValueJSON: `{"ecommerceEnabled":true,"imageWorkbenchEnabled":true,"creditsEnabled":true,"canvasEnabled":true,"assetsEnabled":true,"videoWorkbenchEnabled":true,"ecommerceVideoEnabled":true}`})
	insert(&model.SystemSetting{Key: "ecommerce_agent_orchestration_v1", ValueJSON: `{"version":1,"vision":{"model":{"channelModelId":"qa-vision"}},"marketing":{"model":{"channelModelId":"qa-vision"}},"director":{"reuse":"marketing"}}`})
	sessions := map[string]string{}
	for _, device := range []string{"a", "b"} {
		secret := rand.Text()
		id := "qa-session-" + device
		insert(&model.AuthSession{ID: id, UserID: buyer, TokenHash: auth.HashToken(secret), ExpiresAt: time.Now().Add(time.Hour)})
		sessions[device] = id + "." + secret
	}
	svc := service.New(repository.New(db), dir)
	defer svc.Close()
	previousRuntime := runtimeService
	ConfigureRuntime(svc)
	defer ConfigureRuntime(previousRuntime)
	router := gin.New()
	router.Use(gin.Recovery(), RequestCorrelationMiddleware())
	group := router.Group("/api")
	// Mount only the business paths needed by the browser. No third-party
	// custom relay, administration, proxy, payment or agent runtime routes.
	RegisterAuthRoutes(group, svc)
	RegisterAppearanceRoutes(group, svc)
	RegisterFeatureAvailabilityRoutes(group, svc)
	RegisterUserDataRoutes(group, svc)
	RegisterChunkedUploadRoutes(group, svc)
	RegisterDirectUploadRoutes(group, svc)
	RegisterChannelModelRoutes(group, svc)
	RegisterLogicalModelRoutes(group, svc)
	RegisterModelCatalogRoutes(group, svc)
	RegisterWorkbenchRoutes(group, svc)
	RegisterEcommerceRoutes(group, svc)
	RegisterTaskRoutes(group, svc)
	RegisterCreativeLibraryRoutes(group, svc)
	RegisterAnnouncementRoutes(group, svc)
	RegisterToolRoutes(group, svc)
	RegisterFinanceRoutes(group, svc)
	group.GET("/qa/session", func(c *gin.Context) {
		value := sessions[c.Query("device")]
		if value == "" {
			c.AbortWithStatus(400)
			return
		}
		c.SetCookie(service.SessionCookieName, value, 3600, "/", "", false, true)
		c.JSON(200, gin.H{"code": 0, "data": gin.H{"user": buyer}})
	})
	group.GET("/qa/counts", func(c *gin.Context) {
		c.JSON(200, gin.H{"code": 0, "data": gin.H{"images": channel.images.Load(), "checks": channel.checks.Load(), "plans": channel.plans.Load()}})
	})

	req := func(device, path string, payload any) (int, []byte) {
		raw, _ := json.Marshal(payload)
		r := httptest.NewRequest("POST", "/api/"+path, bytes.NewReader(raw))
		r.Header.Set("Content-Type", "application/json")
		r.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: sessions[device]})
		out := httptest.NewRecorder()
		router.ServeHTTP(out, r)
		return out.Code, out.Body.Bytes()
	}
	post := func(device, path string, body any) map[string]any {
		t.Helper()
		status, raw := req(device, path, body)
		var result struct {
			Code int
			Data map[string]any
			Msg  string
		}
		if err := json.Unmarshal(raw, &result); err != nil || result.Code != 0 || status != 200 || result.Data == nil {
			t.Fatalf("%s: http %d code %d %s %v", path, status, result.Code, result.Msg, err)
		}
		return result.Data
	}
	project, err := svc.CreateEcommerceProject(buyer)
	check(err)
	img := commerceTestPhoto(0)
	ref, err := svc.UploadResourceFile(buyer, "test.png", int64(len(img)), "image", 1024, 1024, 0, bytes.NewReader(img))
	check(err)
	imageTask := post("a", "workbench/tasks", gin.H{
		"ecommerceProjectId": project.ID, "kind": "image", "channelId": "qa-channel", "model": "gpt-image-2", "prompt": "商品主体展示",
		"parameters": gin.H{"size": "1024x1024", "count": 1}, "references": []gin.H{{"kind": "image", "resourceId": ref.ID, "role": "reference"}},
	})
	original, _ := imageTask["id"].(string)
	if original == "" {
		t.Fatal("missing generated image task ID")
	}
	check(svc.ProcessNextTask())
	var source model.Task
	check(db.First(&source, "id = ?", original).Error)
	if source.Status != model.TaskStatusSucceeded || channel.images.Load() != 1 {
		t.Fatalf("image worker: %s, calls %d, %s", source.Status, channel.images.Load(), source.Error)
	}
	draft, _ := json.Marshal(gin.H{"productName": "测试商品", "imageType": "main", "references": []gin.H{{"role": "primary", "resourceId": ref.ID}}})
	plan, _ := json.Marshal(model.EcommercePlan{Images: []model.EcommercePlanTask{{ID: "first", TaskID: source.ID, ImageType: "main", Ratio: "1:1"}}})
	check(db.Model(project).Updates(map[string]any{"draft_json": string(draft), "plan_json": string(plan)}).Error)
	target := gin.H{"imageId": "first", "roundId": project.ActiveRoundID, "taskId": original, "mode": "standard", "outputIndex": 0}
	path := "ecommerce/projects/" + project.ID + "/quality/"
	quoteA := post("a", path+"quote", target)
	quoteB := post("b", path+"quote", target)
	if quoteA["status"] != "quoted" || quoteA["quoteKey"] == nil || quoteA["quoteKey"] != quoteB["quoteKey"] {
		t.Fatalf("quote mismatch: %v %v", quoteA["status"], quoteB["status"])
	}
	target["quoteKey"] = quoteA["quoteKey"]
	var wg sync.WaitGroup
	start := make(chan struct{})
	var status [2]int
	var result [2][]byte
	for i, device := range []string{"a", "b"} {
		wg.Add(1)
		go func() { defer wg.Done(); <-start; status[i], result[i] = req(device, path+"submit", target) }()
	}
	close(start)
	wg.Wait()
	var reviewTask string
	for i, device := range []string{"a", "b"} {
		if status[i] == 409 {
			result[i] = nil
			status[i], result[i] = req(device, path+"status", target)
		}
		var envelope struct {
			Code int
			Msg  string
			Data struct{ TaskID string }
		}
		check(json.Unmarshal(result[i], &envelope))
		if status[i] != 200 || envelope.Code != 0 || envelope.Data.TaskID == "" || (reviewTask != "" && reviewTask != envelope.Data.TaskID) {
			t.Fatalf("device=%s response=%d code=%d reason=%s", device, status[i], envelope.Code, envelope.Msg)
		}
		reviewTask = envelope.Data.TaskID
	}
	check(svc.ProcessNextTask())
	view := post("b", path+"status", target)
	report, _ := view["report"].(map[string]any)
	if view["status"] != "succeeded" || report["verdict"] != "risk" || channel.checks.Load() != 1 {
		var text model.Task
		check(db.First(&text, "id = ?", reviewTask).Error)
		t.Fatalf("review status %v, verdict %v, upstream count %d, error %s", view["status"], report["verdict"], channel.checks.Load(), text.Error)
	}
	if post("a", path+"submit", target)["taskId"] != reviewTask {
		t.Fatal("lost receipt did not resolve to the settled job")
	}
	var orders []model.BillingOrder
	check(db.Where("user_id = ? AND task_id = ?", buyer, reviewTask).Find(&orders).Error)
	if len(orders) != 1 || orders[0].Status != model.BillingStatusSettled || orders[0].AmountMicrocredits != 100_000 {
		t.Fatalf("wrong quality order count or settlement, got %d", len(orders))
	}
	var checks, tasks int64
	check(db.Model(&model.EcommerceQualityReview{}).Where("user_id = ?", buyer).Count(&checks).Error)
	check(db.Model(&model.Task{}).Where("user_id = ? AND type = ?", buyer, "canvas_text").Count(&tasks).Error)
	if checks != 1 || tasks != 1 || channel.checks.Load() != 1 {
		t.Fatalf("duplicate review, tasks=%d records=%d calls=%d", tasks, checks, channel.checks.Load())
	}
	t.Logf("2 sessions, 1 image, %d review, %d task, %d settled order, %d local model call", checks, tasks, len(orders), channel.checks.Load())
	if os.Getenv("WSYH_ECOMMERCE_QA_BROWSER") != "1" {
		return
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:39173")
	check(err)
	// This local test fixture only accepts first-party commerce operations. No
	// generic upstream selection or external content import is permitted.
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if r.Method == http.MethodPost && p == "/api/tasks" {
			raw, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
			var create struct {
				Type  string `json:"type"`
				Input struct {
					Metadata struct{ Source, Stage string } `json:"metadata"`
					Config   struct {
						ChannelID string `json:"channelId"`
						Model     string `json:"model"`
					} `json:"config"`
				} `json:"input"`
			}
			if err != nil || json.Unmarshal(raw, &create) != nil || create.Type != "canvas_text" || create.Input.Metadata.Source != "ecommerce-agent" || create.Input.Metadata.Stage != "planning" || create.Input.Config.ChannelID != "qa-channel" || create.Input.Config.Model != "qa-vision" {
				http.Error(w, "only local commerce planning is accepted", 403)
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(raw))
			router.ServeHTTP(w, r)
			return
		}
		safe := strings.HasPrefix(p, "/api/qa/") || p == "/api/workbench/tasks" || p == "/api/resources" || p == "/api/resources/direct-uploads" || strings.HasPrefix(p, "/api/resources/uploads") || p == "/api/resources/access" || strings.HasPrefix(p, "/api/ecommerce/") || strings.HasPrefix(p, "/api/assets") || strings.HasPrefix(p, "/api/canvas-projects") || strings.HasPrefix(p, "/api/creative-library") || strings.Contains(p, "/quote")
		if r.Method != http.MethodGet && !safe {
			http.Error(w, "outside the offline acceptance contract", 403)
			return
		}
		router.ServeHTTP(w, r)
	})
	server := &http.Server{Handler: h, ReadHeaderTimeout: 10 * time.Second}
	defer server.Close()
	failed := make(chan error, 1)
	go func() { failed <- server.Serve(ln) }()
	tick := time.NewTicker(250 * time.Millisecond)
	defer tick.Stop()
	end := time.After(35 * time.Minute)
	t.Log("QA_LISTEN 127.0.0.1:39173")
	for {
		select {
		case e := <-failed:
			check(e)
			return
		case <-end:
			return
		case <-tick.C:
			if _, err := os.Stat("qa-stop"); err == nil {
				ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
				defer cancel()
				check(server.Shutdown(ctx))
				return
			}
			var n int64
			check(db.Model(&model.Task{}).Where("status = ?", model.TaskStatusQueued).Count(&n).Error)
			if n > 0 {
				if err := svc.ProcessNextTask(); err != nil {
					t.Logf("fixture worker error: %v", err)
				}
			}
		}
	}
}
