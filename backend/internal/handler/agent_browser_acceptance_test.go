package handler

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	agentruntime "yingce/backend/internal/agent/runtime"
	"yingce/backend/internal/auth"
	"yingce/backend/internal/database"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/service"
)

const (
	qaAgentCanvas     = "agent-d-qa"
	qaAgentUser       = "qa-user"
	qaAgentPrompt     = "请把选区中两个文本节点标题改为验收甲和验收乙"
	qaAgentOutside    = "请越界修改未选中节点"
	qaAgentProduction = "请将框选到的两个文本节点归入名为验收镜头的背板，保留位置与内容。"
	qaAgentPrice      = 100_000
)

// Only the model endpoint is controlled. It must read the real tool response
// to learn a snapshot, not compute it from the database or use a stale hash.
type qaAgentChannel struct {
	calls   atomic.Int32
	browser bool
	perf    *qaAgentPerf
}

var qaSnapshotPattern = regexp.MustCompile(`"snapshotHash"\s*:\s*"([0-9a-f]{64})"`)

func (ch *qaAgentChannel) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	var input struct {
		Model    string
		Messages []struct {
			Role    string
			Content json.RawMessage
			CallID  string `json:"tool_call_id"`
		}
	}
	if r.Method != http.MethodPost || !strings.HasSuffix(r.URL.Path, "/chat/completions") ||
		json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&input) != nil || input.Model != "qa-text" {
		http.Error(w, "unexpected QA model request", http.StatusBadRequest)
		return
	}
	n := ch.calls.Add(1)
	if ch.perf != nil {
		id, kind, hasTool := "", "chat", false
		for _, msg := range input.Messages {
			if msg.Role == "user" {
				if m := qaPerfQuery.FindSubmatch(msg.Content); m != nil {
					id, kind, hasTool = string(m[2]), "chat", false
					if string(m[1]) == "TOOL" {
						kind = "tool"
					}
				}
			}
			if msg.Role == "tool" && id != "" && msg.CallID == "qa-list-"+id {
				hasTool = true
			}
		}
		ch.perf.reply(w, r, id, kind, hasTool, started)
		return
	}
	if ch.browser && n == 1 {
		select {
		case <-time.After(3 * time.Second):
		case <-r.Context().Done():
			return
		}
	}
	prompt, snapshot, operationKey := "", "", ""
	planned, committed := false, false
	applied := false
	for _, msg := range input.Messages {
		var txt string
		if json.Unmarshal(msg.Content, &txt) != nil {
			txt = string(msg.Content)
		}
		switch msg.Role {
		case "user":
			for _, needle := range []string{qaAgentProduction, qaAgentPrompt, qaAgentOutside, "请概述这两处修改"} {
				if strings.Contains(txt, needle) {
					prompt, snapshot, applied = needle, "", false
				}
			}
		case "tool":
			switch msg.CallID {
			case "qa-d-plan":
				planned = true
			case "qa-d-prepare":
				var result struct{ OperationKey string }
				if json.Unmarshal([]byte(txt), &result) == nil {
					operationKey = result.OperationKey
				}
			case "qa-d-control":
				var result struct {
					ReceiptRef string
					Data       struct{ Committed bool }
				}
				committed = json.Unmarshal([]byte(txt), &result) == nil && (result.ReceiptRef != "" || result.Data.Committed)
			case "qa-read", "qa-d-inventory":
				if parts := qaSnapshotPattern.FindStringSubmatch(strings.ReplaceAll(txt, `\"`, `"`)); len(parts) == 2 {
					snapshot = parts[1]
				}
			case "qa-apply":
				applied = true
			}
		}
	}
	message := gin.H{"content": "隔离会话已收到"}
	tool := func(id, name string, args gin.H) {
		body, _ := json.Marshal(args)
		message = gin.H{"content": "", "tool_calls": []gin.H{{"id": id, "type": "function", "function": gin.H{"name": name, "arguments": string(body)}}}}
	}
	if prompt == qaAgentProduction {
		// Return the next model action only from the preceding tool output.
		// The browser independently checks the saved document, binding and ledger.
		plan := gin.H{"id": "board", "title": "将两个指定节点编入背板", "status": "doing", "toolName": "production_control", "domain": "canvas", "action": "frame"}
		switch {
		case committed:
			message["content"] = "已收到背板归组回执"
		case operationKey != "" && n == 4:
			tool("qa-d-control", "production_control", gin.H{"operationKey": operationKey})
		case snapshot != "" && planned && n == 3:
			tool("qa-d-prepare", "production_prepare", gin.H{"domain": "canvas", "action": "frame", "stepId": "board", "version": snapshot, "params": gin.H{"nodeIds": []string{"qa-a", "qa-b"}, "title": "验收镜头"}})
		case planned && n == 2:
			tool("qa-d-inventory", "production_read", gin.H{"domain": "canvas", "action": "inventory", "params": gin.H{}})
		case n == 1:
			tool("qa-d-plan", "plan_update", gin.H{"items": []gin.H{plan}, "baseRevision": 0})
		default:
			http.Error(w, "production receipt missing", http.StatusUnprocessableEntity)
			return
		}
	}
	if prompt == qaAgentPrompt || prompt == qaAgentOutside {
		switch {
		case applied:
			if prompt == qaAgentOutside {
				message["content"] = "越界修改已请求，请核对实际工具回执"
			} else {
				message["content"] = "已核对目标文本"
			}
		case snapshot == "":
			tool("qa-read", "canvas_get_state", gin.H{})
		default:
			edit := func(id, title string) gin.H {
				return gin.H{"id": id, "type": "update_node", "patch": gin.H{"title": title}}
			}
			ops := []gin.H{edit("qa-a", "验收甲"), edit("qa-b", "验收乙")}
			if prompt == qaAgentOutside {
				ops = []gin.H{edit("qa-outside", "禁止越界")}
			}
			tool("qa-apply", "canvas_apply_ops", gin.H{"snapshotHash": snapshot, "ops": ops})
		}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(gin.H{"choices": []gin.H{{"message": message}}, "usage": gin.H{"prompt_tokens": 120, "completion_tokens": 24, "total_tokens": 144}})
}

func qaAgentDocument() string {
	text := func(id, title string, x, y int) gin.H {
		return gin.H{"id": id, "type": "text", "title": title, "position": gin.H{"x": x, "y": y}, "width": 200, "height": 150, "metadata": gin.H{"content": title + "的正文"}}
	}
	raw, _ := json.Marshal(gin.H{
		"id": qaAgentCanvas, "title": "助手区域验收", "viewport": gin.H{"x": 0, "y": 0, "zoom": 1},
		"nodes":       []gin.H{text("qa-a", "原始甲", 150, 230), text("qa-b", "原始乙", 470, 230), text("qa-outside", "范围外", 150, 650)},
		"connections": []gin.H{{"id": "qa-edge", "fromNodeId": "qa-a", "toNodeId": "qa-b"}},
	})
	return string(raw)
}

type qaAgentStream struct {
	mu           sync.Mutex
	after        []int
	last         []string
	disconnected atomic.Bool
}

type qaAgentCutWriter struct {
	gin.ResponseWriter
	cancel     context.CancelFunc
	stream     *qaAgentStream
	event, cut bool
}

func (w *qaAgentCutWriter) Write(p []byte) (int, error) {
	if w.cut {
		return len(p), nil
	}
	if bytes.HasPrefix(p, []byte("id: ")) {
		w.event = true
	}
	return w.ResponseWriter.Write(p)
}

func (w *qaAgentCutWriter) Flush() {
	w.ResponseWriter.Flush()
	if w.event && w.stream.disconnected.CompareAndSwap(false, true) {
		w.cut = true
		w.cancel()
	}
}

func (s *qaAgentStream) monitor(c *gin.Context) {
	if strings.HasPrefix(c.Request.URL.Path, "/api/agent/runs/") && strings.HasSuffix(c.Request.URL.Path, "/events") {
		after, _ := strconv.Atoi(c.Query("after"))
		s.mu.Lock()
		s.after = append(s.after, after)
		s.last = append(s.last, c.GetHeader("Last-Event-ID"))
		s.mu.Unlock()
		if !s.disconnected.Load() {
			ctx, cancel := context.WithCancel(c.Request.Context())
			defer cancel()
			c.Request = c.Request.WithContext(ctx)
			c.Writer = &qaAgentCutWriter{ResponseWriter: c.Writer, cancel: cancel, stream: s}
		}
	}
	c.Next()
}

type qaAgentSummary struct {
	Fixture   string            `json:"fixture"`
	Revision  int64             `json:"canvasRevision"`
	Titles    map[string]string `json:"titles"`
	Calls     int32             `json:"modelCalls"`
	Orders    int64             `json:"orders"`
	Charged   int64             `json:"charged"`
	Running   int64             `json:"running"`
	Approvals int               `json:"approvals"`
	RunIDs    []string          `json:"runIds"`
	Parents   map[string]string `json:"parents"`
	Scope     json.RawMessage   `json:"targetScope"`
	After     []int             `json:"sseAfter"`
	Last      []string          `json:"sseLastId"`
}

func qaAgentCounts(db *gorm.DB, ch *qaAgentChannel, stream *qaAgentStream) (qaAgentSummary, error) {
	s := qaAgentSummary{Fixture: qaAgentCanvas, Calls: ch.calls.Load(), Titles: map[string]string{}, RunIDs: []string{}}
	stream.mu.Lock()
	s.After = append([]int{}, stream.after...)
	s.Last = append([]string{}, stream.last...)
	stream.mu.Unlock()
	var canvas model.CanvasProject
	if err := db.Where("user_id = ? AND id = ?", qaAgentUser, qaAgentCanvas).First(&canvas).Error; err != nil {
		return s, err
	}
	s.Revision = canvas.Revision
	var doc struct {
		Nodes []struct{ ID, Title, ParentID string }
	}
	s.Parents = make(map[string]string)
	if err := json.Unmarshal([]byte(canvas.PayloadJSON), &doc); err != nil {
		return s, err
	}
	for _, node := range doc.Nodes {
		s.Titles[node.ID] = node.Title
		if node.ParentID != "" {
			s.Parents[node.ID] = node.ParentID
		}
	}
	var rows []model.CloudAgentExecution
	if err := db.Select("id", "state_json").Where("user_id = ?", qaAgentUser).Order("created_at,id").Find(&rows).Error; err != nil {
		return s, err
	}
	for i, row := range rows {
		s.RunIDs = append(s.RunIDs, row.ID)
		if i == 0 {
			var state struct {
				Request struct{ TargetScope json.RawMessage }
			}
			if err := json.Unmarshal([]byte(row.StateJSON), &state); err != nil {
				return s, err
			}
			s.Scope = state.Request.TargetScope
		}
	}
	var records []model.CloudAgentEventRecord
	if err := db.Select("event_json").Where("user_id = ?", qaAgentUser).Find(&records).Error; err != nil {
		return s, err
	}
	for _, record := range records {
		var event struct {
			Type    string
			Payload struct{ Decision string }
		}
		if err := json.Unmarshal([]byte(record.EventJSON), &event); err != nil {
			return s, err
		}
		if event.Type == "approval_decided" && event.Payload.Decision == "approve" {
			s.Approvals++
		}
	}
	if err := db.Model(&model.Task{}).Where("user_id = ? AND status IN ?", qaAgentUser, []string{"queued", "running"}).Count(&s.Running).Error; err != nil {
		return s, err
	}
	var orders []model.BillingOrder
	if err := db.Where("user_id = ?", qaAgentUser).Find(&orders).Error; err != nil {
		return s, err
	}
	s.Orders = int64(len(orders))
	for _, order := range orders {
		if order.Status == model.BillingStatusSettled {
			s.Charged += order.AmountMicrocredits - order.RefundedAmountMicrocredits
		}
	}
	return s, nil
}

// This observer belongs to one loopback-only, serial browser fixture. Durations
// use the same Go monotonic clock. Nested spans and DB activity are diagnostic
// slices, not additive partitions of browser latency.
type qaPerfSample struct {
	ID            string             `json:"id"`
	Kind          string             `json:"kind"`
	RunID         string             `json:"runId"`
	Timings       map[string]float64 `json:"timings"`
	SQLCount      int                `json:"sqlCount"`
	SQLMs         float64            `json:"sqlMs"`
	Calls         int                `json:"modelCalls"`
	ProviderFirst float64            `json:"providerFirstMs"`
	Provider      float64            `json:"providerMs"`
	Runtime       map[string]float64 `json:"runtime"`
	TokensIn      int64              `json:"tokensIn"`
	TokensOut     int64              `json:"tokensOut"`
	Charged       int64              `json:"chargedMicrocredits"`
	start         time.Time
	turns         map[string]float64
	active        bool
}

type qaAgentPerf struct {
	mu      sync.Mutex
	samples []*qaPerfSample
	active  *qaPerfSample
}

func qaMs(t time.Duration) float64 { return float64(t) / float64(time.Millisecond) }

func (p *qaAgentPerf) start(t time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	row := &qaPerfSample{Timings: map[string]float64{"http_received": 0}, turns: map[string]float64{}, start: t, active: true}
	p.active = row
	p.samples = append(p.samples, row)
}

func (p *qaAgentPerf) mark(id, stage string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	s := p.active
	if s == nil || !s.active {
		return
	}
	if stage == "create_response" || stage == "pi_enter" {
		s.RunID = id
	}
	now := qaMs(time.Since(s.start))
	if _, ok := s.Timings[stage]; !ok {
		s.Timings[stage] = now
	}
	if id != "" && stage == "task_enqueued" {
		s.turns[id] = now
	}
	if stage == "task_claimed" {
		if q, ok := s.turns[id]; ok {
			s.Timings["worker_queue_total_ms"] += max(0, now-q)
		}
	}
	if stage == "sse_terminal" {
		s.active = false
	}
}

func (p *qaAgentPerf) runtime(id string, m agentruntime.RunMetrics) {
	p.mu.Lock()
	defer p.mu.Unlock()
	s := p.active
	if s == nil || s.RunID != "" && s.RunID != id {
		return
	}
	s.RunID = id
	// Runtime metrics include only fixed-key measurements. Never emit the
	// session, HTTP bodies, child environment, tokens or credentials.
	numbers := map[string]float64{
		"gateMs": qaMs(m.Queue), "bridgeMs": qaMs(m.Bridge), "marshalMs": qaMs(m.Marshal),
		"parentDirectoryMs": qaMs(m.Directory), "spawnMs": qaMs(m.Spawn), "cleanupMs": qaMs(m.Cleanup),
		"runtimeMs": qaMs(m.Duration), "readyWaitMs": qaMs(m.ReadyWait), "requestBytes": float64(m.RequestBytes), "warm": 0,
	}
	if m.Warm {
		numbers["warm"] = 1
	}
	var child map[string]any
	if json.Unmarshal(m.Node, &child) == nil {
		for key, value := range child {
			if _, reserved := numbers[key]; reserved || key == "pid" {
				continue
			}
			switch v := value.(type) {
			case float64:
				numbers[key] = v
			case bool:
				numbers[key] = 0
				if v {
					numbers[key] = 1
				}
			}
		}
	}
	s.Runtime = numbers
}

type qaPerfLogger struct {
	logger.Interface
	p *qaAgentPerf
}

func (l qaPerfLogger) Trace(ctx context.Context, begin time.Time, fc func() (string, int64), err error) {
	// Don't call fc here. Materializing SQL and bind arguments for telemetry
	// would distort the benchmark and make its logs sensitive.
	elapsed := time.Since(begin)
	l.p.mu.Lock()
	if s := l.p.active; s != nil && s.active && !begin.Before(s.start) {
		s.SQLCount++
		s.SQLMs += qaMs(elapsed)
	}
	l.p.mu.Unlock()
	l.Interface.Trace(ctx, begin, fc, err)
}

type qaPerfWriter struct {
	gin.ResponseWriter
	p              *qaAgentPerf
	text, terminal bool
}

func (w *qaPerfWriter) Write(b []byte) (int, error) {
	if bytes.Contains(b, []byte("首段-")) {
		w.text = true
	}
	if bytes.Contains(b, []byte("event: run_snapshot")) && bytes.Contains(b, []byte(`"status":"completed"`)) {
		w.terminal = true
	}
	return w.ResponseWriter.Write(b)
}
func (w *qaPerfWriter) Flush() {
	w.ResponseWriter.Flush()
	if w.text {
		w.p.mark("", "sse_flushed")
		w.text = false
	}
	if w.terminal {
		w.p.mark("", "sse_terminal")
		w.terminal = false
	}
}

func (p *qaAgentPerf) track(c *gin.Context) {
	path := c.Request.URL.Path
	if c.Request.Method == http.MethodPost && (path == "/api/agent/runs" || strings.HasPrefix(path, "/api/agent/runs/") && strings.HasSuffix(path, "/messages")) {
		p.start(time.Now())
	}
	if strings.HasPrefix(path, "/api/agent/runs/") && strings.HasSuffix(path, "/events") {
		p.mark("", "sse_open")
		c.Writer = &qaPerfWriter{ResponseWriter: c.Writer, p: p}
	}
	c.Next()
}

func (p *qaAgentPerf) report(db *gorm.DB, c *gin.Context) {
	p.mu.Lock()
	rows := make([]qaPerfSample, 0, len(p.samples))
	for _, s := range p.samples {
		if !s.active && s.Runtime != nil {
			row := *s
			row.Timings = maps.Clone(s.Timings)
			row.Runtime = maps.Clone(s.Runtime)
			rows = append(rows, row)
		}
	}
	p.mu.Unlock()
	for i := range rows {
		row := &rows[i]
		var orders []model.BillingOrder
		tasks := db.Model(&model.Task{}).Select("id").Where("user_id = ? AND agent_run_id = ?", qaAgentUser, row.RunID)
		if err := db.Where("user_id = ? AND task_id IN (?)", qaAgentUser, tasks).Find(&orders).Error; err != nil {
			c.AbortWithStatus(http.StatusInternalServerError)
			return
		}
		for _, o := range orders {
			if o.Status == model.BillingStatusSettled {
				row.Charged += o.ActualAmountMicrocredits
			}
		}
		var calls []model.ApiCallLog
		if err := db.Select("task_id, input_tokens, output_tokens, usage_available").Where("user_id = ? AND task_id IN (?) AND status = ?", qaAgentUser, tasks, model.ApiCallStatusSucceeded).Find(&calls).Error; err != nil {
			c.AbortWithStatus(http.StatusInternalServerError)
			return
		}
		seen := map[string]bool{}
		for _, call := range calls {
			if call.UsageAvailable && !seen[call.TaskID] {
				row.TokensIn += call.InputTokens
				row.TokensOut += call.OutputTokens
				seen[call.TaskID] = true
			}
		}
	}
	c.JSON(http.StatusOK, gin.H{"fixture": qaAgentCanvas, "samples": rows})
}

var qaPerfQuery = regexp.MustCompile(`QA-(PERF|TOOL)-([0-9]{1,6})\b`)

// Generate a deterministic stream with a role-only prelude, 25ms to the
// first publicly visible text and a separate tail. A tool-only step returns
// no answer text and requires a real tool result on its successor.
func (p *qaAgentPerf) reply(w http.ResponseWriter, r *http.Request, id, kind string, hasTool bool, started time.Time) {
	p.mu.Lock()
	s := p.active
	if id == "" || s == nil || !s.active || s.ID != "" && s.ID != id || s.Calls >= 2 || s.Calls > 0 && !hasTool {
		p.mu.Unlock()
		http.Error(w, "unexpected benchmark route", http.StatusBadRequest)
		return
	}
	s.Calls++
	s.ID, s.Kind = id, kind
	if s.Calls == 1 {
		s.Timings["provider_received"] = qaMs(started.Sub(s.start))
	}
	p.mu.Unlock()
	w.Header().Set("Content-Type", "text/event-stream")
	flusher := w.(http.Flusher)
	send := func(delta gin.H, reason string) {
		choice := gin.H{"index": 0, "delta": delta}
		if reason != "" {
			choice["finish_reason"] = reason
		}
		raw, _ := json.Marshal(gin.H{"choices": []gin.H{choice}})
		_, _ = fmt.Fprintf(w, "data: %s\n\n", raw)
		flusher.Flush()
	}
	wait := func(d time.Duration) bool {
		select {
		case <-r.Context().Done():
			return false
		case <-time.After(d):
			return true
		}
	}
	send(gin.H{"role": "assistant"}, "")
	if !wait(25 * time.Millisecond) {
		return
	}
	if kind == "tool" && !hasTool {
		send(gin.H{"tool_calls": []gin.H{{"index": 0, "id": "qa-list-" + id, "type": "function", "function": gin.H{"name": "canvas_list_node_types", "arguments": "{}"}}}}, "tool_calls")
	} else {
		first := time.Now()
		send(gin.H{"content": "首段-" + id}, "")
		p.mu.Lock()
		s.Timings["provider_first"] = qaMs(first.Sub(s.start))
		s.ProviderFirst = qaMs(first.Sub(started))
		p.mu.Unlock()
		if !wait(1050 * time.Millisecond) {
			return
		}
		send(gin.H{"content": "-完成"}, "stop")
	}
	_, _ = fmt.Fprint(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":24,\"total_tokens\":144}}\n\ndata: [DONE]\n\n")
	flusher.Flush()
	ended := time.Now()
	p.mu.Lock()
	s.Provider += qaMs(ended.Sub(started))
	s.Timings["provider_done"] = qaMs(ended.Sub(s.start))
	p.mu.Unlock()
}

func TestAgentBrowserAcceptance(t *testing.T) {
	browser := os.Getenv("WSYH_AGENT_QA_BROWSER") == "1"
	if _, err := exec.LookPath("node"); err != nil && !browser {
		t.Skip("node unavailable")
	}
	if _, err := agentruntime.RuntimeDir(); err != nil && !browser {
		t.Skip(err)
	}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, key := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "TEXT_API_KEY", "IMAGE_API_KEY", "YINGCE_AGENT_URL", "REDIS_URL", "CANVAS_PUBLIC_BASE_URL", "CANVAS_ALLOW_PRIVATE_UPSTREAMS"} {
		t.Setenv(key, "")
	}
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	t.Setenv("PI_OFFLINE", "1")
	t.Setenv("AI_MODE", "disabled")
	dir := t.TempDir()
	t.Setenv("YINGCE_AGENT_TEMP_DIR", filepath.Join(dir, "agent"))
	check(os.WriteFile(filepath.Join(dir, ".settings-key"), []byte("0123456789abcdef0123456789abcdef"), 0600))
	ch := &qaAgentChannel{browser: browser}
	if browser && os.Getenv("WSYH_AGENT_QA_PERF") == "1" {
		t.Setenv("YINGCE_AGENT_METRICS", "1")
		ch.perf = &qaAgentPerf{}
	}
	provider := httptest.NewServer(ch)
	defer provider.Close()
	db, err := database.Open(database.Config{Driver: "sqlite", DSN: filepath.Join(dir, "qa.db") + "?_journal_mode=WAL&_busy_timeout=5000"})
	check(err)
	sqlDB, err := db.DB()
	check(err)
	defer sqlDB.Close()
	check(database.ConfigurePool(db))
	check(database.MigrateSchema(db))
	insert := func(row any) { t.Helper(); check(db.Create(row).Error) }
	insert(&model.User{ID: qaAgentUser, Username: qaAgentUser, Role: model.UserRoleUser, Status: model.UserStatusActive})
	insert(&model.CreditAccount{UserID: qaAgentUser, AvailableMicrocredits: 100_000_000})
	insert(&model.ModelChannel{ID: "qa-channel", Scope: model.ChannelScopeSystem, Enabled: true, Name: "本地受控渠道", BaseURL: provider.URL + "/v1", APIFormat: "openai", APIKey: "test-only", ModelsJSON: "[]"})
	profile := service.DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "qa-text")
	profile.Text.References.MaxImages = 3
	raw, err := json.Marshal(profile)
	check(err)
	insert(&model.ChannelModel{ID: "qa-text", ChannelID: "qa-channel", ModelKey: "qa-text", DisplayName: "qa-text", ProviderModelKey: "qa-text", Capability: "text", Protocol: model.ChannelInterfaceChatCompletion, CapabilityConfigJSON: string(raw), BillingMode: "fixed_request", UnitPriceMicrocredits: qaAgentPrice, PriceConfigured: true, Enabled: true})
	insert(&model.ChannelModelPriceTier{ID: "qa-tier", ChannelModelID: "qa-text", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: qaAgentPrice, PriceConfigured: true, Enabled: true})
	insert(&model.CanvasProject{ID: qaAgentCanvas, Title: "助手区域验收", UserID: qaAgentUser, Revision: 1, PayloadJSON: qaAgentDocument()})
	sessions := map[string]string{}
	for _, device := range []string{"a", "b"} {
		id, secret := "qa-device-"+device, rand.Text()
		insert(&model.AuthSession{ID: id, UserID: qaAgentUser, TokenHash: auth.HashToken(secret), ExpiresAt: time.Now().Add(time.Hour)})
		sessions[device] = id + "." + secret
	}
	activityDB := db
	if ch.perf != nil {
		activityDB = db.Session(&gorm.Session{Logger: qaPerfLogger{db.Logger, ch.perf}})
	}
	svc := service.New(repository.New(activityDB), dir)
	defer svc.Close()
	previous := runtimeService
	ConfigureRuntime(svc)
	defer ConfigureRuntime(previous)
	stream := &qaAgentStream{}
	router := gin.New()
	if ch.perf != nil {
		stream.disconnected.Store(true)
		defer svc.SetAgentStageObserverForTest(ch.perf.mark)()
		defer agentruntime.SetMetricsObserverForTest(ch.perf.runtime)()
		router.Use(ch.perf.track)
	}
	router.Use(gin.Recovery(), RequestCorrelationMiddleware(), stream.monitor)
	api := router.Group("/api")
	RegisterAuthRoutes(api, svc)
	RegisterAppearanceRoutes(api, svc)
	RegisterFeatureAvailabilityRoutes(api, svc)
	RegisterUserDataRoutes(api, svc)
	RegisterCanvasRealtimeRoutes(api, svc)
	RegisterChannelModelRoutes(api, svc)
	RegisterLogicalModelRoutes(api, svc)
	RegisterModelCatalogRoutes(api, svc)
	RegisterSkillRoutes(api, svc)
	RegisterTaskRoutes(api, svc)
	RegisterCreativeLibraryRoutes(api, svc)
	RegisterAnnouncementRoutes(api, svc)
	RegisterToolRoutes(api, svc)
	RegisterFinanceRoutes(api, svc)
	RegisterAgentRoutes(api, svc)
	RegisterAgentMemoryRoutes(api, svc)
	if browser {
		if ch.perf != nil {
			api.GET("/qa/perf", func(c *gin.Context) { ch.perf.report(db, c) })
		}
		RegisterPluginRoutes(api, svc)
		RegisterMCPRoutes(api, svc)
		RegisterMCPServerRoutes(api, svc)
		RegisterSiteTrafficRoutes(api, svc)
		api.GET("/qa/session", func(c *gin.Context) {
			value := sessions[c.Query("device")]
			if value == "" {
				c.AbortWithStatus(http.StatusBadRequest)
				return
			}
			c.SetCookie(service.SessionCookieName, value, 3600, "/", "", false, true)
			c.Redirect(http.StatusFound, "/canvas/"+qaAgentCanvas)
		})
		api.GET("/qa/counts", func(c *gin.Context) {
			row, err := qaAgentCounts(db, ch, stream)
			if err != nil {
				c.AbortWithStatus(http.StatusInternalServerError)
				return
			}
			c.JSON(http.StatusOK, row)
		})
	}
	// No generic relay or public task creation. An external browser can only
	// exercise this seeded account and the one local text channel.
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if strings.HasPrefix(p, "/api/mcp") && p != "/api/mcp-access/trust" {
			http.Error(w, "only MCP trust status is available", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodGet && p != "/api/traffic/events" && !(browser && r.Method == http.MethodPost && strings.HasPrefix(p, "/api/agent/productions/") && strings.HasSuffix(p, "/control")) && p != "/api/agent/runs" && !strings.HasPrefix(p, "/api/agent/runs/") &&
			p != "/api/canvas-projects/"+qaAgentCanvas+"/operations" && p != "/api/canvas-projects/"+qaAgentCanvas+"/edit-lease" {
			http.Error(w, "outside Agent acceptance scope", http.StatusForbidden)
			return
		}
		router.ServeHTTP(w, r)
	})
	if ch.perf != nil {
		svc.StartAgentWorkers()
		defer func() {
			stop, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			if err := svc.StopWorker(stop); err != nil {
				t.Error(err)
			}
		}()
	} else {
		done := make(chan struct{})
		stopped := make(chan struct{})
		defer func() { close(done); <-stopped }()
		go func() {
			defer close(stopped)
			tick := time.NewTicker(55 * time.Millisecond)
			defer tick.Stop()
			for {
				select {
				case <-done:
					return
				case <-tick.C:
					if err := svc.ProcessNextTask(); err != nil {
						t.Errorf("Agent worker: %v", err)
						return
					}
				}
			}
		}()
	}
	if !browser {
		server := httptest.NewServer(h)
		defer server.Close()
		testAgentHTTPRoundTrip(t, server.URL, sessions, func() qaAgentSummary { row, err := qaAgentCounts(db, ch, stream); check(err); return row })
		return
	}
	addr := os.Getenv("WSYH_AGENT_QA_ADDR")
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil || host != "127.0.0.1" {
		t.Fatal("local loopback address required")
	}
	listener, err := net.Listen("tcp4", addr)
	check(err)
	server := http.Server{Handler: h, ReadHeaderTimeout: 10 * time.Second}
	defer server.Close()
	failed := make(chan error, 1)
	go func() { failed <- server.Serve(listener) }()
	t.Logf("QA_LISTEN %s", listener.Addr())
	tick := time.NewTicker(300 * time.Millisecond)
	defer tick.Stop()
	timeout := time.After(35 * time.Minute)
	for {
		select {
		case err := <-failed:
			t.Fatal(err)
		case <-timeout:
			t.Fatal("browser supervisor did not finish")
		case <-tick.C:
			if _, err := os.Stat("agent-qa-stop"); err == nil {
				return
			}
		}
	}
}

type qaAgentResult struct {
	ID, Status string
	Approval   *struct {
		ID string `json:"approvalId"`
	}
	Delivery      *struct{ Status string }
	BudgetSummary *struct{ SettledMicrocredits int64 }
}

func testAgentHTTPRoundTrip(t *testing.T, base string, sessions map[string]string, counts func() qaAgentSummary) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
	defer cancel()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	request := func(path, device string, input any, cursor int) *http.Response {
		t.Helper()
		method := http.MethodGet
		var body io.Reader
		if input != nil {
			method = http.MethodPost
			encoded, err := json.Marshal(input)
			check(err)
			body = bytes.NewReader(encoded)
		}
		req, err := http.NewRequestWithContext(ctx, method, base+"/api/agent/"+path, body)
		check(err)
		req.Header.Set("Content-Type", "application/json")
		if cursor > 0 {
			req.Header.Set("Last-Event-ID", strconv.Itoa(cursor))
		}
		req.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: sessions[device]})
		res, err := http.DefaultClient.Do(req)
		check(err)
		return res
	}
	call := func(path, device string, input any) qaAgentResult {
		t.Helper()
		res := request(path, device, input, 0)
		defer res.Body.Close()
		var out struct {
			Code int
			Msg  string
			Data struct{ Run qaAgentResult }
		}
		check(json.NewDecoder(res.Body).Decode(&out))
		if res.StatusCode != http.StatusOK || out.Code != 0 {
			t.Fatalf("%s: HTTP %d code %d %s", path, res.StatusCode, out.Code, out.Msg)
		}
		return out.Data.Run
	}
	payload := gin.H{
		"canvasId": qaAgentCanvas, "contextScope": []string{"canvas"}, "prompt": qaAgentPrompt,
		"model": "qa-text", "channelId": "qa-channel", "channelModelKey": "qa-text", "permissionMode": "request_approval",
		"budget": gin.H{"maxCredits": 1, "maxSteps": 5}, "idempotencyKey": "qa-scoped-change",
		"targetScope": gin.H{"kind": "nodes", "canvasRevision": 1, "nodeIds": []string{"qa-a", "qa-b"}, "mode": "edit"},
	}
	first := call("runs", "a", payload)
	if first.ID == "" || call("runs", "b", payload).ID != first.ID {
		t.Fatal("second device created duplicate run")
	}
	path := "runs/" + first.ID
	cursor := 0
	consume := func(until string) qaAgentResult {
		t.Helper()
		res := request(path+"/events?after="+strconv.Itoa(cursor), "b", nil, cursor)
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK || !strings.Contains(res.Header.Get("Content-Type"), "text/event-stream") {
			t.Fatal("expected SSE")
		}
		scanner := bufio.NewScanner(res.Body)
		scanner.Buffer(make([]byte, 4096), 4<<20)
		event := ""
		for scanner.Scan() {
			line := scanner.Text()
			if raw, ok := strings.CutPrefix(line, "id: "); ok {
				n, err := strconv.Atoi(raw)
				if err != nil || n != cursor+1 {
					t.Fatalf("event cursor jumped: %d to %s", cursor, raw)
				}
				cursor = n
			}
			if raw, ok := strings.CutPrefix(line, "event: "); ok {
				event = raw
			}
			if raw, ok := strings.CutPrefix(line, "data: "); ok && event == "run_snapshot" {
				var run qaAgentResult
				check(json.Unmarshal([]byte(raw), &run))
				if run.Status == until {
					return run
				}
				if run.Status == "failed" || run.Status == "cancelled" || run.Status == "rejected" {
					t.Fatalf("unexpected Agent status %s", run.Status)
				}
			}
		}
		check(scanner.Err())
		if until != "" {
			t.Fatalf("SSE ended before %s", until)
		}
		return qaAgentResult{}
	}
	consume("")
	if cursor != 1 {
		t.Fatalf("expected interrupted first frame, got %d", cursor)
	}
	waiting := consume("waiting_approval")
	before := counts()
	if waiting.Approval == nil || waiting.Approval.ID == "" || before.Revision != 1 || before.Titles["qa-a"] != "原始甲" || before.Titles["qa-b"] != "原始乙" {
		t.Fatalf("missing approval or premature change: approval=%v revision=%d titles=%v", waiting.Approval != nil, before.Revision, before.Titles)
	}
	decision := path + "/approvals/" + waiting.Approval.ID + "/decision"
	for _, device := range []string{"a", "b"} {
		call(decision, device, gin.H{"decision": "approve"})
	}
	final := consume("completed")
	after := counts()
	if final.Delivery == nil || final.Delivery.Status != "verified" || after.Revision != 2 ||
		after.Titles["qa-a"] != "验收甲" || after.Titles["qa-b"] != "验收乙" || after.Titles["qa-outside"] != "范围外" {
		t.Fatalf("delivery not verified or unexpected canvas: delivery=%+v revision=%d titles=%v", final.Delivery, after.Revision, after.Titles)
	}
	if after.Approvals != 1 || len(after.RunIDs) != 1 || len(after.After) < 2 || after.After[1] != 1 || after.Last[1] != "1" ||
		after.Running != 0 || after.Calls != 3 || after.Orders != 3 || after.Charged != 3*qaAgentPrice || final.BudgetSummary == nil || final.BudgetSummary.SettledMicrocredits != after.Charged {
		t.Fatalf("duplicate or missing progress or charge: counts=%+v budget=%+v", after, final.BudgetSummary)
	}
	t.Logf("one run, cursor %d, two devices, %d approvals, %d model calls, %d orders, %d microcredits", cursor, after.Approvals, after.Calls, after.Orders, after.Charged)
}
