package yingceagent

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	agentruntime "yingce/backend/internal/agent/runtime"
)

func TestInspectOptimizationState(t *testing.T) {
	for _, tc := range []struct {
		body, state string
		target      int
		adaptive    bool
	}{
		{`{"ok":true,"limit":8}`, "", 0, false},
		{`{"ok":true,"sdkBundleState":"ready","warmTarget":1,"adaptiveAdmission":true}`, "ready", 1, true},
		{`{"ok":true,"sdkBundleState":"missing","warmTarget":2}`, "missing", 2, false},
		{`{"ok":true,"sdkBundleState":"unexpected/path","warmTarget":8}`, "unknown", 0, false},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/healthz" {
				t.Errorf("unexpected path: %s", r.URL.Path)
			}
			_, _ = io.WriteString(w, tc.body)
		}))
		status, err := Inspect(t.Context(), srv.URL)
		srv.Close()
		if err != nil || !status.OK || status.SDKBundleState != tc.state || status.WarmTarget != tc.target || status.AdaptiveAdmission != tc.adaptive {
			t.Fatalf("status %+v, error %v", status, err)
		}
	}
}

func TestRemoteRunCallsBridgeAndRejectsBadToken(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node is not installed")
	}
	_, source, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("locate test file")
	}
	serverPath := filepath.Clean(filepath.Join(filepath.Dir(source), "../../../../yingce-agent/server.mjs"))
	runtimePath := filepath.Join(t.TempDir(), "agent-runtime.mjs")
	script := `
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const request = JSON.parse(raw);
const response = await fetch(new URL("/tool", request.bridgeURL), {
  method: "POST",
  headers: { "content-type": "application/json", authorization: "Bearer " + request.bridgeToken },
  body: JSON.stringify({ name: "lookup" }),
});
if (!response.ok) {
  process.stdout.write(JSON.stringify({ event: "runtime_error", message: "bridge " + response.status }) + "\n");
  process.exitCode = 1;
} else {
  process.stdout.write(JSON.stringify({ event: "settled" }) + "\n");
}
`
	if err := os.WriteFile(runtimePath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	token := strings.Repeat("ab", 16)
	cmd := exec.Command("node", serverPath)
	cmd.Env = append(os.Environ(),
		"YINGCE_AGENT_TOKEN="+token,
		"YINGCE_AGENT_RUNTIME="+runtimePath,
		"PORT=0",
		"MAX_CONCURRENT_SESSIONS=2",
		"YINGCE_AGENT_TEMP_DIR="+filepath.Join(t.TempDir(), "runs"),
	)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	})
	reader := bufio.NewReader(stdout)
	line, err := reader.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(line, "YINGCE_AGENT_READY ") {
		t.Fatalf("server did not report its port: %q", line)
	}
	endpoint := "http://127.0.0.1:" + strings.TrimSpace(strings.TrimPrefix(line, "YINGCE_AGENT_READY "))

	health, err := http.Get(endpoint + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	defer health.Body.Close()
	if health.StatusCode != http.StatusOK {
		t.Fatalf("health status %d", health.StatusCode)
	}

	unauthorized, err := http.Post(endpoint+"/v1/runs", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	defer unauthorized.Body.Close()
	if unauthorized.StatusCode != http.StatusUnauthorized {
		t.Fatalf("missing token status %d", unauthorized.StatusCode)
	}

	called := false
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	err = Run(ctx, endpoint, token, "127.0.0.1", agentruntime.ProcessRequest{
		Model: map[string]any{"id": "m"},
	}, agentruntime.Bridge{
		Model: func(context.Context, map[string]json.RawMessage) (any, error) {
			return map[string]any{"ok": true}, nil
		},
		Tool: func(context.Context, map[string]json.RawMessage) (any, error) {
			called = true
			return map[string]any{"content": "ok"}, nil
		},
		Event: func(context.Context, map[string]json.RawMessage) (any, error) {
			return map[string]any{"ok": true}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !called {
		t.Fatal("remote runtime did not call the Go tool bridge")
	}
	// A delegated slot uses the same live service gate and cannot queue
	// behind an already running parent. Release must remain idempotent.
	if err := SetLimit(ctx, endpoint, token, 1); err != nil {
		t.Fatal(err)
	}
	if lease, ok := TryReserveSession(ctx, endpoint, strings.Repeat("z", 32)); ok {
		lease()
		t.Fatal("wrong token acquired a session")
	}
	var release func()
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
		if lease, ok := TryReserveSession(ctx, endpoint, token); ok {
			release = lease
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if release == nil {
		t.Fatal("remote service did not grant its idle session")
	}
	defer release()
	if lease, ok := TryReserveSession(ctx, endpoint, token); ok {
		lease()
		t.Fatal("remote service exceeded its limit")
	}
	if status, err := Inspect(ctx, endpoint); err != nil || status.Active != 1 || status.Queued != 0 {
		t.Fatalf("lease usage %+v, err=%v", status, err)
	}
	release()
	release()
	for deadline := time.Now().Add(3 * time.Second); ; {
		current, err := Inspect(ctx, endpoint)
		if err != nil {
			t.Fatal(err)
		}
		if current.Active == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("slot did not return to service after release")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := SetLimit(ctx, endpoint, token, 16); err != nil {
		t.Fatal(err)
	}
	status, err := Inspect(ctx, endpoint)
	if err != nil {
		t.Fatal(err)
	}
	if status.Limit != 16 {
		t.Fatalf("limit = %d, want 16", status.Limit)
	}
}

func TestRemoteAdmissionHeadersMetricsAndDeadlines(t *testing.T) {
	t.Setenv("YINGCE_AGENT_BRIDGE_LISTEN", "127.0.0.1:0")
	token := strings.Repeat("s", 32)
	deadline := time.Now().Add(5 * time.Second)
	req := agentruntime.ProcessRequest{UserID: "isolated-principal", RunID: "once"}
	handler := func(context.Context, map[string]json.RawMessage) (any, error) { return nil, nil }
	bridge := agentruntime.Bridge{Model: handler, Tool: handler, Event: handler}
	for _, tc := range []struct {
		name   string
		status int
		body   string
		reason string
	}{
		{"normal", 200, `{"event":"settled","metrics":{"sdkMs":12}}`, ""},
		{"full", 429, `{"reason":"queue_full"}`, "queue_full"},
		{"timeout", 503, `{"reason":"queue_timeout"}`, "queue_timeout"},
		{"disconnect", 200, `{"event":"progress"}`, ""},
		{"unverified", 503, `{"error":"unknown"}`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("X-Yingce-Agent-Queue-Deadline") != fmt.Sprint(deadline.UnixMilli()) ||
					r.Header.Get("X-Yingce-Agent-Recovery") != "1" ||
					r.Header.Get("X-Yingce-Agent-Principal") != fmt.Sprintf("%x", sha256.Sum256([]byte(req.UserID))) {
					t.Error("missing authenticated dispatch headers")
				}
				w.Header().Set("X-Yingce-Agent-Queue-Ms", "2.5")
				w.Header().Set("X-Yingce-Agent-Directory-Ms", "0.25")
				w.Header().Set("X-Yingce-Agent-Spawn-Ms", "60")
				w.Header().Set("X-Yingce-Agent-Warm", "1")
				w.Header().Set("Retry-After", "2")
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			var stats agentruntime.RunMetrics
			ctx := agentruntime.WithAdmission(t.Context(), deadline, true)
			ctx = agentruntime.WithMetrics(ctx, func(m agentruntime.RunMetrics) { stats = m })
			err := Run(ctx, srv.URL, token, "127.0.0.1", req, bridge)
			if stats.Queue != 2500*time.Microsecond || stats.Directory != 250*time.Microsecond || stats.Spawn != 60*time.Millisecond || !stats.Warm || stats.RequestBytes == 0 {
				t.Fatalf("invalid measurements: %+v", stats)
			}
			if (err == nil) != (tc.name == "normal") {
				t.Fatalf("result: %v", err)
			}
			if tc.name == "normal" && string(stats.Node) != `{"sdkMs":12}` {
				t.Fatalf("metrics: %s", stats.Node)
			}
			reason, safe := agentruntime.AdmissionReason(err)
			if reason != tc.reason || safe != (tc.reason != "") {
				t.Fatalf("unsafe classification: %v", err)
			}
			if safe {
				var refusal *agentruntime.AdmissionError
				if !errors.As(err, &refusal) || refusal.RetryAfter != 2*time.Second {
					t.Fatal("retry interval lost")
				}
			}
			if tc.name == "disconnect" && (!errors.Is(err, io.ErrUnexpectedEOF) || !agentruntime.Interrupted(err)) {
				t.Fatal("disconnect was not recognized")
			}
		})
	}
}

func TestTryReserveSessionRejectsOldServiceAndCancelledAdmission(t *testing.T) {
	token := strings.Repeat("t", 32)
	old := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer old.Close()
	if release, ok := TryReserveSession(t.Context(), old.URL, token); ok {
		release()
		t.Fatal("old endpoint returned unrelated 200")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if release, ok := TryReserveSession(ctx, old.URL, token); ok {
		release()
		t.Fatal("cancelled request received a slot")
	}
}
