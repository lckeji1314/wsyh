package runtime

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const requestLimit = 32 << 20
const lineLimit = 4 << 20

type Bridge struct {
	Model func(context.Context, map[string]json.RawMessage) (any, error)
	Tool  func(context.Context, map[string]json.RawMessage) (any, error)
	Event func(context.Context, map[string]json.RawMessage) (any, error)
}

type ProcessRequest struct {
	BridgeURL     string           `json:"bridgeURL"`
	BridgeToken   string           `json:"bridgeToken"`
	SessionJSONL  string           `json:"sessionJSONL,omitempty"`
	SessionID     string           `json:"sessionId,omitempty"`
	UserID        string           `json:"userId,omitempty"`
	CanvasID      string           `json:"canvasId,omitempty"`
	RunID         string           `json:"runId,omitempty"`
	Prompt        string           `json:"prompt"`
	SystemPrompt  string           `json:"systemPrompt"`
	EnabledSkills []map[string]any `json:"enabledSkills,omitempty"`
	Profile       map[string]any   `json:"profile,omitempty"`
	Features      map[string]any   `json:"features,omitempty"`
	Tools         []map[string]any `json:"tools"`
	Compaction    map[string]any   `json:"compaction,omitempty"`
	Permissions   map[string]any   `json:"permissions,omitempty"`
	Model         map[string]any   `json:"model"`
}

// BridgeServer is the per-run callback endpoint. The Node runtime calls it for
// model, tool, and event steps. Authorization is the bearer token; binding can
// be loopback for the embedded process or the container network for yingce-agent.
type BridgeServer struct {
	URL   string
	Token string
	Close func()
}

func Run(ctx context.Context, request ProcessRequest, bridge Bridge) error {
	metrics := &RunMetrics{}
	defer FinishMetrics(ctx, request.RunID, time.Now(), metrics)
	if bridge.Model == nil || bridge.Tool == nil || bridge.Event == nil {
		return errors.New("agent bridge handlers are incomplete")
	}
	dir, err := RuntimeDir()
	if err != nil {
		return err
	}
	queued := time.Now()
	permit, err := processGate.acquire(ctx, request.UserID, dir)
	metrics.Queue = time.Since(queued)
	if err != nil {
		return err
	}
	defer permit.release()
	child := permit.child
	if child != nil {
		defer child.abort()
	}
	started := time.Now()
	server, err := StartBridge("127.0.0.1:0", "127.0.0.1", bridge)
	metrics.Bridge = time.Since(started)
	if err != nil {
		return err
	}
	defer server.Close()
	request.BridgeURL, request.BridgeToken = server.URL, server.Token
	started = time.Now()
	payload, err := json.Marshal(request)
	metrics.Marshal = time.Since(started)
	metrics.RequestBytes = len(payload)
	if err != nil {
		return fmt.Errorf("encode Agent runtime request: %w", err)
	}
	if len(payload) > requestLimit {
		return errors.New("agent runtime request exceeds 32 MiB")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if child == nil {
		child, err = startRuntimeChild(dir, false)
		if err != nil {
			return err
		}
	}
	return child.execute(ctx, payload, metrics)
}

func StartBridge(listenAddr, advertiseHost string, bridge Bridge) (*BridgeServer, error) {
	if bridge.Model == nil || bridge.Tool == nil || bridge.Event == nil {
		return nil, errors.New("agent bridge handlers are incomplete")
	}
	advertiseHost = strings.TrimSpace(advertiseHost)
	if advertiseHost == "" || strings.ContainsAny(advertiseHost, `:/\\ `) {
		return nil, errors.New("agent bridge host must be a hostname or IP without a scheme or port")
	}
	tokenBytes := make([]byte, 32)
	if _, err := rand.Read(tokenBytes); err != nil {
		return nil, fmt.Errorf("create Agent bridge credential: %w", err)
	}
	token := hex.EncodeToString(tokenBytes)
	listener, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return nil, fmt.Errorf("listen for Agent bridge: %w", err)
	}
	tcpAddr, ok := listener.Addr().(*net.TCPAddr)
	if !ok || tcpAddr.Port == 0 {
		_ = listener.Close()
		return nil, errors.New("agent bridge did not receive a TCP port")
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /model", func(w http.ResponseWriter, r *http.Request) { BridgeCall(w, r, token, bridge.Model) })
	mux.HandleFunc("POST /tool", func(w http.ResponseWriter, r *http.Request) { BridgeCall(w, r, token, bridge.Tool) })
	mux.HandleFunc("POST /event", func(w http.ResponseWriter, r *http.Request) { BridgeCall(w, r, token, bridge.Event) })
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 2 * time.Minute}
	go func() { _ = server.Serve(listener) }()
	return &BridgeServer{
		URL:   fmt.Sprintf("http://%s:%d", advertiseHost, tcpAddr.Port),
		Token: token,
		Close: func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := server.Shutdown(ctx); err != nil {
				_ = server.Close()
			}
		},
	}, nil
}

func ReadOutput(stdout io.Reader) error {
	return ReadOutputMetrics(stdout, nil)
}

// ReadOutputMetrics drains every line before Wait. A settled event must not
// hide a preceding callback error, nor can progress alone signal success.
func ReadOutputMetrics(stdout io.Reader, metrics *RunMetrics) error {
	return readOutput(stdout, metrics, nil)
}

// Only embedded children can supply observations about the local install.
// A remote run shares the output decoder but reports its own health.
func readOutput(stdout io.Reader, metrics *RunMetrics, bundleReport func(string)) error {
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 64*1024), lineLimit)
	var lastError error
	var settled bool
	var interrupted bool
	for scanner.Scan() {
		var event struct {
			Event          string          `json:"event"`
			Message        string          `json:"message"`
			Reason         string          `json:"reason"`
			Metrics        json.RawMessage `json:"metrics"`
			SDKBundleState string          `json:"sdkBundleState"`
		}
		if err := json.Unmarshal(scanner.Bytes(), &event); err != nil {
			lastError = fmt.Errorf("decode Agent runtime event: %w", err)
			continue
		}
		if bundleReport != nil && (event.Event == "settled" || event.Event == "runtime_error") {
			bundleReport(event.SDKBundleState)
		}
		if event.Event == "runtime_error" && event.Reason == "runtime_interrupted" {
			interrupted = true
			continue
		}
		if event.Event == "runtime_error" || event.Event == "bridge_error" {
			lastError = errors.New(firstNonEmpty(event.Message, "Agent runtime failed"))
		}
		if event.Event == "settled" {
			settled = true
			if metrics != nil && len(event.Metrics) <= 8192 {
				metrics.Node = event.Metrics
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return fmt.Errorf("read Agent runtime output: %w", err)
	}
	if lastError != nil {
		return lastError
	}
	if interrupted {
		return fmt.Errorf("agent process interrupted: %w", io.ErrUnexpectedEOF)
	}
	if !settled {
		return fmt.Errorf("agent runtime closed before settled: %w", io.ErrUnexpectedEOF)
	}
	return nil
}

func BridgeCall(w http.ResponseWriter, r *http.Request, expectedToken string, handler func(context.Context, map[string]json.RawMessage) (any, error)) {
	if r.Header.Get("Authorization") != "Bearer "+expectedToken {
		http.Error(w, `{"error":"unauthorized bridge"}`, http.StatusUnauthorized)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, requestLimit+1))
	if err != nil || len(body) > requestLimit {
		http.Error(w, `{"error":"bridge payload too large or unreadable"}`, http.StatusRequestEntityTooLarge)
		return
	}
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(body, &payload); err != nil {
		http.Error(w, `{"error":"invalid bridge payload"}`, http.StatusBadRequest)
		return
	}
	result, err := handler(r.Context(), payload)
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		w.WriteHeader(http.StatusUnprocessableEntity)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}
	_ = json.NewEncoder(w).Encode(result)
}

type RuntimeOptimization struct {
	SDKBundleState    string
	WarmTarget        int
	AdaptiveAdmission bool
}

// The digest check belongs to the Node child. An administrator only sees a
// positive result after a child has loaded this installation. Changes to the
// artifacts or their build inputs invalidate the last observation. No SDK
// bytes are loaded, and no process is launched, on a status request.
var lastBundleProbe struct {
	sync.Mutex
	files runtimeFiles
	state string
}

func inspectSDKFiles(dir string) (runtimeFiles, string) {
	files := runtimeFiles{dir: dir, bundle: true}
	names := [...]string{"agent-sdk.bundle.json", "agent-sdk.bundle.mjs", "agent-sdk.NOTICE.txt",
		"package.json", "package-lock.json", "agent-runtime.mjs", "agent-bootstrap.mjs"}
	missing := 0
	for i, name := range names {
		// The first three files are optional artifacts. A partial set
		// uses the source entry. A full set requires all four inputs.
		if i == 3 && missing > 0 {
			if missing == 3 {
				return files, "missing"
			}
			return files, "incomplete"
		}
		info, err := os.Lstat(filepath.Join(dir, name))
		if os.IsNotExist(err) && i < 3 {
			missing++
			continue
		}
		if err != nil || !info.Mode().IsRegular() {
			return files, "invalid"
		}
		files.size[i], files.mtime[i] = info.Size(), info.ModTime().UnixNano()
	}
	return files, "unknown"
}

func (c *runtimeChild) observeBundle(state string) {
	if !c.sdkFiles.bundle {
		return
	}
	switch state {
	case "ready", "invalid", "missing", "incomplete", "unknown":
		lastBundleProbe.Lock()
		lastBundleProbe.files, lastBundleProbe.state = c.sdkFiles, state
		lastBundleProbe.Unlock()
	}
}

func OptimizationStatus() RuntimeOptimization {
	dir, err := RuntimeDir()
	status := RuntimeOptimization{
		SDKBundleState:    "disabled",
		WarmTarget:        configuredWarmTarget(dir),
		AdaptiveAdmission: runtimeFlag("YINGCE_AGENT_ADAPTIVE_ADMISSION"),
	}
	if !runtimeFlag("YINGCE_AGENT_SDK_BUNDLE") {
		return status
	}
	if err != nil {
		status.SDKBundleState = "missing"
		return status
	}
	files, state := inspectSDKFiles(dir)
	if state == "unknown" {
		lastBundleProbe.Lock()
		if files == lastBundleProbe.files {
			state = lastBundleProbe.state
		}
		lastBundleProbe.Unlock()
	}
	status.SDKBundleState = state
	return status
}

func RuntimeDir() (string, error) {
	candidates := []string{os.Getenv("CANVAS_PI_RUNTIME_DIR"), "/app/backend/agent-runtime/pi"}
	if _, source, _, ok := runtime.Caller(0); ok {
		candidates = append(candidates, filepath.Clean(filepath.Join(filepath.Dir(source), "../../../agent-runtime/pi")))
	}
	for _, candidate := range candidates {
		if candidate == "" {
			continue
		}
		if info, err := os.Stat(filepath.Join(candidate, "agent-runtime.mjs")); err == nil && !info.IsDir() {
			return candidate, nil
		}
	}
	return "", errors.New("agent runtime files are missing; set CANVAS_PI_RUNTIME_DIR")
}

const (
	defaultAgentProcessLimit = 8
	maxAgentProcessLimit     = 64
)

func boundedRuntimeEnvInt(name string, fallback, maximum int) int {
	parsed, err := strconv.Atoi(strings.TrimSpace(os.Getenv(name)))
	if err != nil || parsed < 1 {
		return fallback
	}
	return min(parsed, maximum)
}

func nodeMemoryMB() string {
	raw := strings.TrimSpace(os.Getenv("YINGCE_AGENT_NODE_MEMORY_MB"))
	if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 128 && parsed <= 8192 {
		return strconv.Itoa(parsed)
	}
	return "512"
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}
