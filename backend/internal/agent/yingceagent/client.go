package yingceagent

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	agentruntime "yingce/backend/internal/agent/runtime"
)

type Status struct {
	OK                bool   `json:"ok"`
	Active            int    `json:"active"`
	Limit             int    `json:"limit"`
	SessionCap        int    `json:"sessionCap"`
	Queued            int    `json:"queued"`
	EffectiveLimit    int    `json:"effectiveLimit"`
	UnderPressure     bool   `json:"underPressure"`
	WarmReady         int    `json:"warmReady"`
	WarmStarting      int    `json:"warmStarting"`
	WarmAssigned      int    `json:"warmAssigned"`
	WarmEvicted       int    `json:"warmEvicted"`
	SDKBundleState    string `json:"sdkBundleState"`
	WarmTarget        int    `json:"warmTarget"`
	AdaptiveAdmission bool   `json:"adaptiveAdmission"`
}

func Inspect(ctx context.Context, endpoint string) (Status, error) {
	endpoint = strings.TrimRight(strings.TrimSpace(endpoint), "/")
	if endpoint == "" {
		return Status{}, fmt.Errorf("YINGCE_AGENT_URL is empty")
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint+"/healthz", nil)
	if err != nil {
		return Status{}, err
	}
	response, err := remoteClient.Do(request)
	if err != nil {
		return Status{}, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return Status{}, fmt.Errorf("yingce-agent health returned HTTP %d", response.StatusCode)
	}
	var status Status
	if err := json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&status); err != nil {
		return Status{}, err
	}
	// Preserve an absent field for older services and never forward arbitrary
	// diagnostic strings (including any local paths) to the management UI.
	switch status.SDKBundleState {
	case "", "disabled", "missing", "incomplete", "invalid", "ready", "unknown":
	default:
		status.SDKBundleState = "unknown"
	}
	if status.WarmTarget < 0 || status.WarmTarget > 2 {
		status.WarmTarget = 0
	}
	return status, nil
}

func SetLimit(ctx context.Context, endpoint, serviceToken string, limit int) error {
	endpoint = strings.TrimRight(strings.TrimSpace(endpoint), "/")
	serviceToken = strings.TrimSpace(serviceToken)
	if endpoint == "" {
		return fmt.Errorf("YINGCE_AGENT_URL is empty")
	}
	if len(serviceToken) < 32 {
		return fmt.Errorf("YINGCE_AGENT_TOKEN must contain at least 32 characters")
	}
	payload, err := json.Marshal(map[string]int{"maxSessions": limit})
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPut, endpoint+"/v1/limit", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+serviceToken)
	request.Header.Set("Content-Type", "application/json")
	response, err := remoteClient.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		detail, _ := io.ReadAll(io.LimitReader(response.Body, 1024))
		return fmt.Errorf("yingce-agent limit returned HTTP %d: %s", response.StatusCode, strings.TrimSpace(string(detail)))
	}
	return nil
}

// TryReserveSession borrows one immediately available remote slot for a
// parallel child. An older or unreachable service leaves the caller on the
// parent's existing slot; no embedded process is started as a fallback.
func TryReserveSession(ctx context.Context, endpoint, token string) (func(), bool) {
	endpoint = strings.TrimRight(strings.TrimSpace(endpoint), "/")
	token = strings.TrimSpace(token)
	if endpoint == "" || len(token) < 32 || ctx.Err() != nil {
		return nil, false
	}
	leaseCtx, cancel := context.WithCancel(ctx)
	request, err := http.NewRequestWithContext(leaseCtx, http.MethodPost, endpoint+"/v1/session-slot", nil)
	if err != nil {
		cancel()
		return nil, false
	}
	request.Header.Set("Authorization", "Bearer "+token)
	// Time out admission only. A request timeout would silently return a
	// borrowed seat during longer child model calls.
	timer := time.AfterFunc(3*time.Second, cancel)
	client := http.Client{Transport: remoteClient.Transport, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	response, err := client.Do(request)
	inTime := timer.Stop()
	if err != nil {
		cancel()
		return nil, false
	}
	release := sync.OnceFunc(func() {
		cancel()
		_ = response.Body.Close()
	})
	if !inTime || leaseCtx.Err() != nil || response.StatusCode != http.StatusOK ||
		response.Header.Get("X-Yingce-Session-Slot") != "1" || response.ContentLength >= 0 {
		release()
		return nil, false
	}
	return release, true
}

// bridgeListenAddr 跨容器 Compose 中 Agent 需回调本机桥，默认不能绑回环；提供 YINGCE_AGENT_BRIDGE_LISTEN
// 供单宿主/内网部署显式收窄绑定网卡（例如 "10.0.0.5:0" 或 "127.0.0.1:0"）。
func bridgeListenAddr() string {
	if configured := strings.TrimSpace(os.Getenv("YINGCE_AGENT_BRIDGE_LISTEN")); configured != "" {
		return configured
	}
	return "0.0.0.0:0"
}

// Run executes one Agent session on the independent yingce-agent service.
// The Go process keeps the bridge, billing, and tool execution. A configured
// remote endpoint never falls back to an embedded Node process: doing so can
// run the same step twice.
func Run(ctx context.Context, endpoint, serviceToken, bridgeHost string, request agentruntime.ProcessRequest, bridge agentruntime.Bridge) error {
	metrics := &agentruntime.RunMetrics{}
	defer agentruntime.FinishMetrics(ctx, request.RunID, time.Now(), metrics)
	if err := ctx.Err(); err != nil {
		return err
	}
	deadline := agentruntime.QueueDeadline(ctx)
	if !deadline.After(time.Now()) {
		return &agentruntime.AdmissionError{Reason: "queue_timeout"}
	}
	endpoint = strings.TrimRight(strings.TrimSpace(endpoint), "/")
	serviceToken = strings.TrimSpace(serviceToken)
	if endpoint == "" {
		return fmt.Errorf("YINGCE_AGENT_URL is empty")
	}
	if len(serviceToken) < 32 {
		return fmt.Errorf("YINGCE_AGENT_TOKEN must contain at least 32 characters")
	}
	started := time.Now()
	server, err := agentruntime.StartBridge(bridgeListenAddr(), bridgeHost, bridge)
	metrics.Bridge = time.Since(started)
	if err != nil {
		return err
	}
	defer server.Close()
	request.BridgeURL = server.URL
	request.BridgeToken = server.Token
	started = time.Now()
	payload, err := json.Marshal(request)
	metrics.Marshal = time.Since(started)
	metrics.RequestBytes = len(payload)
	if err != nil {
		return fmt.Errorf("encode remote Agent request: %w", err)
	}
	if len(payload) > 32<<20 {
		return fmt.Errorf("agent runtime request exceeds 32 MiB")
	}
	if !deadline.After(time.Now()) {
		return &agentruntime.AdmissionError{Reason: "queue_timeout"}
	}
	httpRequest, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint+"/v1/runs", bytes.NewReader(payload))
	if err != nil {
		return fmt.Errorf("create remote Agent request: %w", err)
	}
	httpRequest.Header.Set("Authorization", "Bearer "+serviceToken)
	httpRequest.Header.Set("Content-Type", "application/json")
	if request.UserID != "" {
		httpRequest.Header.Set("X-Yingce-Agent-Principal", fmt.Sprintf("%x", sha256.Sum256([]byte(request.UserID))))
	}
	httpRequest.Header.Set("X-Yingce-Agent-Queue-Deadline", strconv.FormatInt(deadline.UnixMilli(), 10))
	if agentruntime.RecoveryAdmission(ctx) {
		httpRequest.Header.Set("X-Yingce-Agent-Recovery", "1")
	}
	response, err := remoteClient.Do(httpRequest)
	if err != nil {
		return fmt.Errorf("call yingce-agent: %w", err)
	}
	defer response.Body.Close()
	metrics.Queue = headerDuration(response.Header, "Queue")
	metrics.Directory = headerDuration(response.Header, "Directory")
	metrics.Spawn = headerDuration(response.Header, "Spawn")
	metrics.Warm = response.Header.Get("X-Yingce-Agent-Warm") == "1"
	if response.StatusCode != http.StatusOK {
		detail, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
		return admissionFailure(response.StatusCode, response.Header.Get("Retry-After"), detail)
	}
	return agentruntime.ReadOutputMetrics(response.Body, metrics)
}

func headerDuration(header http.Header, stage string) time.Duration {
	ms, err := strconv.ParseFloat(header.Get("X-Yingce-Agent-"+stage+"-Ms"), 64)
	if err == nil && ms >= 0 && ms <= 600000 {
		return time.Duration(ms * float64(time.Millisecond))
	}
	return 0
}

func admissionFailure(status int, retry string, body []byte) error {
	var packet struct {
		Reason string `json:"reason"`
	}
	if (status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable) && json.Unmarshal(body, &packet) == nil {
		rejection := &agentruntime.AdmissionError{Reason: packet.Reason}
		if _, ok := agentruntime.AdmissionReason(rejection); ok {
			if seconds, err := strconv.Atoi(retry); err == nil && seconds > 0 && seconds <= 600 {
				rejection.RetryAfter = time.Duration(seconds) * time.Second
			}
			return rejection
		}
	}
	// Never classify a proxy-generated 503 or a broken stream as definitely unsent.
	return fmt.Errorf("yingce-agent returned HTTP %d", status)
}

var remoteClient = &http.Client{
	// Both callbacks and session leases are pinned to the authenticated service.
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	Transport: &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		ForceAttemptHTTP2: true,
		IdleConnTimeout:   90 * time.Second,
	},
}
