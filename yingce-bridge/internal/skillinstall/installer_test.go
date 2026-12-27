package skillinstall

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"yingce/bridge/internal/identity"
	"yingce/bridge/internal/localmcp"
)

func TestInstallSkillPackOfflineAndDetect(t *testing.T) {
	home := t.TempDir()
	_ = os.MkdirAll(filepath.Join(home, ".claude"), 0o755)
	_ = os.MkdirAll(filepath.Join(home, ".cursor"), 0o755)

	results, err := InstallSkillPack(context.Background(), nil, home, "all", "https://your-yingce-domain")
	if err != nil {
		t.Fatalf("InstallSkillPack failed: %v", err)
	}
	if len(results) != len(supportedAgents) {
		t.Fatalf("expected %d results, got %d", len(supportedAgents), len(results))
	}

	for _, result := range results {
		for _, file := range result.Files {
			data, err := os.ReadFile(filepath.Join(result.SkillDir, file))
			if err != nil || strings.Contains(string(data), "yingce_") {
				t.Fatalf("check installed skill file %s: %v", file, err)
			}
		}
		body, err := os.ReadFile(filepath.Join(result.SkillDir, "SKILL.md"))
		if err != nil || filepath.Base(result.SkillDir) != "creative-connector" ||
			!strings.Contains(string(body), "name: creative-connector\n") ||
			!strings.Contains(string(body), "创作连接器") || !strings.Contains(string(body), "MCP 接入 → 本地设备") ||
			strings.Contains(string(body), "your-yingce-domain") {
			t.Fatalf("unexpected skill metadata for %s: %v", result.Target, err)
		}
	}

	statuses, err := DetectAgents(home)
	if err != nil {
		t.Fatalf("DetectAgents failed: %v", err)
	}
	foundClaude := false
	for _, st := range statuses {
		if st.ID == "claude" {
			foundClaude = true
			if !st.Detected || !st.SkillInstalled || st.SkillVersion != BundleVersion {
				t.Fatalf("unexpected claude status: %#v", st)
			}
		}
	}
	if !foundClaude {
		t.Fatalf("claude missing from DetectAgents")
	}
}

func TestInstallMCPConfigPreservesExistingEntries(t *testing.T) {
	home := t.TempDir()
	// Pre-populate ~/.cursor/mcp.json with another server.
	cursorDir := filepath.Join(home, ".cursor")
	_ = os.MkdirAll(cursorDir, 0o755)
	_ = os.WriteFile(filepath.Join(cursorDir, "mcp.json"), []byte(`{"mcpServers":{"other":{"command":"other-bin"}}}`), 0o600)

	path, err := InstallMCPConfig(home, "cursor", "/usr/local/bin/yingce-bridge")
	if err != nil {
		t.Fatalf("InstallMCPConfig cursor failed: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	servers := doc["mcpServers"].(map[string]any)
	if _, ok := servers["other"]; !ok {
		t.Fatalf("existing server entry was lost: %s", string(raw))
	}
	if _, ok := servers["local-connector"]; !ok || len(servers) != 2 || !hasMCPConfigured(path, "json") {
		t.Fatalf("local connector entry missing or duplicated: %s", string(raw))
	}

	// Test Codex TOML idempotency.
	codexPath, err := InstallMCPConfig(home, "codex", "/usr/local/bin/yingce-bridge")
	if err != nil {
		t.Fatalf("InstallMCPConfig codex failed: %v", err)
	}
	_, err = InstallMCPConfig(home, "codex", "/opt/bin/yingce-bridge")
	if err != nil {
		t.Fatalf("second InstallMCPConfig codex failed: %v", err)
	}
	tomlBytes, err := os.ReadFile(codexPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(tomlBytes), "[mcp_servers.local-connector]") != 1 || !hasMCPConfigured(codexPath, "toml") || !strings.Contains(string(tomlBytes), "/opt/bin/yingce-bridge") {
		t.Fatalf("unexpected codex config.toml:\n%s", string(tomlBytes))
	}
}

func TestInstallRecognizesExistingConnectorIdentities(t *testing.T) {
	home := t.TempDir()
	oldSkill := filepath.Join(home, ".agents", "skills", "yingce-bridge")
	if err := os.MkdirAll(oldSkill, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(oldSkill, "SKILL.md"), []byte("legacy"), 0o600); err != nil {
		t.Fatal(err)
	}
	results, err := InstallSkillPack(context.Background(), nil, home, "codex", "")
	if err != nil || len(results) != 1 || results[0].SkillDir != oldSkill {
		t.Fatalf("previous skill was not updated: %+v, %v", results, err)
	}
	data, err := os.ReadFile(filepath.Join(oldSkill, "SKILL.md"))
	if err != nil || !strings.Contains(string(data), "name: yingce-bridge\n") || !strings.Contains(string(data), "创作连接器") {
		t.Fatalf("previous skill identity changed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(oldSkill), "creative-connector")); !os.IsNotExist(err) {
		t.Fatal("a duplicate skill directory was created")
	}
	for _, tc := range []struct{ client, initial, expected string }{
		{"cursor", "{\"mcpServers\":{\"yingce\":{\"command\":\"old\"},\"other\":{}}}", "\"yingce\""},
		{"codex", "[mcp_servers.\"yingce\"] # previous client\ncommand = \"old\"\n[mcp_servers.other]\ncommand = \"another\"\n", "[mcp_servers.yingce]"},
	} {
		a, _ := findAgent(tc.client)
		path := filepath.Join(home, a.MCPRelPath)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(tc.initial), 0o600); err != nil {
			t.Fatal(err)
		}
		if !hasMCPConfigured(path, a.MCPFormat) {
			t.Fatalf("missed %s registration", tc.client)
		}
		for range 2 {
			if _, err := InstallMCPConfig(home, tc.client, "/opt/bin/yc"); err != nil {
				t.Fatal(err)
			}
		}
		raw, err := os.ReadFile(path)
		text := string(raw)
		if err != nil || strings.Count(text, tc.expected) != 1 || strings.Contains(text, "local-connector") || !strings.Contains(text, "/opt/bin/yc") || !strings.Contains(text, "other") {
			t.Fatalf("unexpected %s update: %s %v", tc.client, text, err)
		}
	}
}

// Verify the names seen by a newly installed client and the legacy calls
// accepted by the same server. The temporary store has no real credential.
func TestConnectorMCPDiscoveryAndLegacyCalls(t *testing.T) {
	store, err := identity.NewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveBinding(&identity.ServerBinding{DeviceID: "test", ServerOrigin: "http://127.0.0.1:1"}); err != nil {
		t.Fatal(err)
	}
	server, err := localmcp.NewServer(store)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	st, ct := mcp.NewInMemoryTransports()
	ss, err := server.Connect(ctx, st, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ss.Close()
	client := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	session, err := client.Connect(ctx, ct, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	if got := session.InitializeResult().ServerInfo; got.Name != "local-connector" || got.Title != "创作连接器" {
		t.Fatalf("unexpected server info %+v", got)
	}
	var tools []*mcp.Tool
	for tool, err := range session.Tools(ctx, nil) {
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(tool.Name, "connector_") || tool.Title == "" {
			t.Fatalf("unexpected tool in discovery: %s (%s)", tool.Name, tool.Title)
		}
		tools = append(tools, tool)
	}
	if len(tools) != 20 {
		t.Fatalf("got %d tools, want 20 unique registrations", len(tools))
	}

	// Replace only the final business handlers, so no command can contact
	// the network or perform an operation while testing actual SDK dispatch.
	for _, tool := range tools {
		server.AddTool(tool, func(_ context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: req.Params.Name}}}, nil
		})
		for _, id := range []string{tool.Name, "yingce_" + strings.TrimPrefix(tool.Name, "connector_")} {
			result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: id})
			if err != nil || result == nil || result.IsError || len(result.Content) != 1 {
				t.Fatalf("calling %s: result=%+v err=%v", id, result, err)
			}
			if got, ok := result.Content[0].(*mcp.TextContent); !ok || got.Text != tool.Name {
				t.Fatalf("call to %s did not reach %s", id, tool.Name)
			}
		}
	}
}
