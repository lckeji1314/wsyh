package app

import (
	"bytes"
	"encoding/json"
	"slices"
	"strconv"
	"testing"
)

// 工具 schema 是每一步都要发出去（并且是前缀缓存的第一段）的固定开销，因此值得钉住体积：
// 普通画布按 auto + canvas + 技能 + 视觉工具构造。专业来源的增量另行计量。
func platformToolSchema(t *testing.T) ([]map[string]any, []byte) {
	t.Helper()
	req := CloudAgentRequest{CanvasID: "test-canvas", PermissionMode: "auto", ContextScope: []string{"canvas"}, SkillsEnabled: true, MemoryMode: "auto", VisionEnabled: true}
	req.Budget.MaxGenerationTasks = 1
	tools := cloudAgentTools(req)
	raw, err := json.Marshal(tools)
	if err != nil {
		t.Fatal(err)
	}
	return tools, raw
}

func TestCloudAgentToolSchemaStaysCompact(t *testing.T) {
	t.Setenv("CANVAS_SKILL_PYTHON_ENABLED", "")
	tools, raw := platformToolSchema(t)
	t.Logf("platform tool schema: %d tools, %d bytes", len(tools), len(raw))

	// 条件必填不是 type 枚举能表达的约束，压缩描述不能删掉协议语义。
	found := false
	foundVision := false
	for _, tool := range tools {
		function, _ := tool["function"].(map[string]any)
		if function["name"] == "canvas_inspect_image" {
			foundVision = true
		}
		if function["name"] != "canvas_apply_ops" {
			continue
		}
		found = true
		parameters, _ := function["parameters"].(map[string]any)
		ops, _ := parameters["properties"].(map[string]any)
		items, _ := ops["ops"].(map[string]any)
		opItem, _ := items["items"].(map[string]any)
		want := []map[string]any{
			{"properties": map[string]any{"type": map[string]any{"const": "add_node"}}, "required": []string{"nodeType"}},
			{"properties": map[string]any{"type": map[string]any{"const": "update_node"}}, "required": []string{"patch"}},
			{"properties": map[string]any{"type": map[string]any{"const": "connect_nodes"}}, "required": []string{"fromNodeId", "toNodeId"}},
		}
		gotJSON, _ := json.Marshal(opItem["oneOf"])
		wantJSON, _ := json.Marshal(want)
		if !bytes.Equal(gotJSON, wantJSON) {
			t.Fatalf("操作类型条件必填约束丢失: %#v", opItem["oneOf"])
		}
		if props, ok := opItem["properties"].(map[string]any); !ok || len(props) == 0 {
			t.Fatal("canvas_apply_ops 的 ops.items 必须保留 properties")
		}
	}
	if !found {
		t.Fatal("canvas_apply_ops 未暴露")
	}
	if !foundVision {
		t.Fatal("启用视觉能力后 canvas_inspect_image 未暴露")
	}

	// 体积预算：
	// 之后能力注册表加入角色卡（图片/视频/音频接受 character 输入）到 28,979 字节；再新增
	// canvas_create_character（角色卡打包创建，设定字段已压成一行描述）后为 25 个工具、29,938
	// 字节；本轮加入 previs_scene_create 与 previs_apply_patch 后为 27 个工具、34,171 字节，
	// 因此显式上调到 35,000；视频生成支持 Agent 设置首尾帧（#696）后为 35,050 字节，
	// 再显式上调到 36,000，保留约2.7%的余量。skill_search 补触发时机与零命中行为
	// 描述后为 36,072 字节；启用视觉工具后为 29 个工具、36,883 字节，预算显式上调到
	// 37,500，保留约1.7%的余量。技能检索改为按需查询且零命中返回空结果；长期记忆改用 memory_update（替换 remember_lesson /
	// recall_lessons）并新增 skill_market_search、skill_recommend 后为 30 个工具、37,277 字节，
	// 预算不变。新增 generate_media_batch、media_batch_control、canvas_build_board、
	// canvas_preflight（描述已压缩，批量参数复用同一份结构）并把 ask_user 放宽到 16 个字段后为
	// 34 个工具、44,091 字节，预算显式上调到 45,000，保留约2%的余量。新增工具或字段时请重新测量并有意识地
	// 调整这个数字，而不是让 schema 悄悄膨胀（它每一步都要发、还在前缀最前面）。本次合并保留
	// 世界引擎扩展与主分支批量工具后为 37 个工具、47,545 字节，预算显式上调到 49,000，保留约3%的余量。
	// 合入 ask_user 推荐项并精简音频、3D 参数说明后为 41 个工具、48,948 字节。
	// 计划依赖、版本和按权限筛选的回执工具绑定共增加 483 字节，41 个工具实测 49,431 字节。
	if len(raw) > 50000 {
		t.Fatalf("平台工具 schema 体积 %d 字节超出预算 50000：请压缩描述或显式调整预算", len(raw))
	}
}

func TestCloudAgentToolSchemaProfessionalBudget(t *testing.T) {
	// One persona and one remake enable both read tools. Each remaining
	// selected output adds an index to all three ecommerce tools.
	sources := []AgentMemorySource{
		{Type: "persona", ID: "actor", Version: "v1"},
		{Type: "remake", ID: "remake", Version: "v2"},
	}
	for i := len(sources); i < maxAgentProfessionalSources; i++ {
		sources = append(sources, AgentMemorySource{
			Type: "ecommerce", ID: "product", VariantID: "slot-" + strconv.Itoa(i), Version: "v" + strconv.Itoa(i),
		})
	}
	canvas := CloudAgentRequest{CanvasID: "test-canvas", PermissionMode: "auto", ContextScope: []string{"canvas"}, SkillsEnabled: true, MemoryMode: "auto", VisionEnabled: true}
	canvas.Budget.MaxGenerationTasks = 1
	full := canvas
	full.WorkspaceAdmin, full.BridgeEnabled, full.DramaLinked = true, true, true
	drama := full
	drama.CanvasID, drama.ContextScope, drama.DramaLinked = "", nil, false
	drama.PageContext = &CloudAgentPageContext{Kind: "drama", ProjectID: "project", View: "script"}
	admin := drama
	admin.PageContext = &CloudAgentPageContext{Kind: "workspace", PageID: "channels"}
	for name, req := range map[string]CloudAgentRequest{"canvas": canvas, "linked_admin_bridge": full, "drama": drama, "admin": admin} {
		t.Run(name, func(t *testing.T) {
			base := cloudAgentTools(req)
			before, err := json.Marshal(base)
			if err != nil {
				t.Fatal(err)
			}
			req.ProfessionalSources = sources
			tools := cloudAgentTools(req)
			after, err := json.Marshal(tools)
			if err != nil {
				t.Fatal(err)
			}
			extra := len(after) - len(before)
			t.Logf("sources=%d tools=%d base=%d total=%d extra=%d", len(sources), len(tools), len(before), len(after), extra)
			if len(tools)-len(base) != 5 || extra <= 0 || extra > 2200 {
				t.Fatalf("professional bindings must add 5 tools within 2200 bytes, got %d tools and %d bytes", len(tools)-len(base), extra)
			}
		})
	}
}

func TestCloudAgentBoundProfessionalTools(t *testing.T) {
	req := CloudAgentRequest{PermissionMode: "auto", ProfessionalSources: []AgentMemorySource{
		{Type: "ecommerce", ID: "secret-record-a", Version: "v1"},
		{Type: "persona", ID: "secret-record-b", Version: "v1"},
		{Type: "remake", ID: "secret-record-c", Version: "v1"},
		{Type: "ecommerce", ID: "secret-record-d", Version: "v1", VariantID: "slot"},
	}}
	want := map[string]string{
		"ecommerce_get_product": "[0,3]", "persona_get_profile": "[1]", "remake_get_analysis": "[2]",
		"ecommerce_get_delivery": "[3]", "ecommerce_quality_check": "[3]",
	}
	for _, tool := range cloudAgentTools(req) {
		fn := tool["function"].(map[string]any)
		name := fn["name"].(string)
		expected, ok := want[name]
		if !ok {
			continue
		}
		params := fn["parameters"].(map[string]any)
		props := params["properties"].(map[string]any)
		index := props["sourceIndex"].(map[string]any)
		raw, err := json.Marshal(index["enum"])
		if err != nil || string(raw) != expected || params["additionalProperties"] != false {
			t.Errorf("%s: source selector %s, want %s", name, raw, expected)
		}
		delete(want, name)
	}
	if len(want) != 0 {
		t.Fatalf("missing professional tools %v", want)
	}
	raw, err := json.Marshal(cloudAgentTools(req))
	if err != nil || bytes.Contains(raw, []byte("secret-record-")) {
		t.Fatal("source identifiers leaked into the shared tool schema")
	}
	req.PermissionMode = "read_only"
	if cloudAgentToolAllowed(req, "ecommerce_quality_check") || !cloudAgentToolAllowed(req, "ecommerce_get_delivery") {
		t.Fatal("read-only mode must allow a delivery query but no paid review")
	}
	req.ProfessionalSources = []AgentMemorySource{{Type: "ecommerce", ID: "unfrozen", VariantID: "slot"}}
	if cloudAgentToolAllowed(req, "ecommerce_get_delivery") || cloudAgentToolAllowed(req, "ecommerce_get_product") {
		t.Fatal("an unverified source must not grant access")
	}
}

func TestCloudAgentTargetedToolProjection(t *testing.T) {
	req := CloudAgentRequest{CanvasID: "canvas", ContextScope: []string{"canvas"}, PermissionMode: "auto", BridgeEnabled: true}
	check := func(kind, mode string, wantOps, wantAdd, wantDelete bool) {
		t.Helper()
		req.TargetScope = nil
		if kind != "" {
			req.TargetScope = &CloudAgentTargetScope{Kind: kind, Mode: mode}
		}
		var found bool
		for _, tool := range cloudAgentTools(req) {
			fn := tool["function"].(map[string]any)
			name := fn["name"].(string)
			if !cloudAgentToolAllowed(req, name) {
				t.Fatalf("advertised a disallowed tool %s", name)
			}
			if name != "canvas_apply_ops" {
				continue
			}
			found = true
			raw, err := json.Marshal(fn["parameters"])
			if err != nil || bytes.Contains(raw, []byte(`"add_node"`)) != wantAdd ||
				bytes.Contains(raw, []byte(`"remove_node"`)) != wantDelete ||
				bytes.Contains(raw, []byte(`"disconnect_nodes"`)) != wantDelete {
				t.Fatalf("incorrect operation schema for %s/%s", kind, mode)
			}
		}
		if found != wantOps || found != cloudAgentToolAllowed(req, "canvas_apply_ops") {
			t.Fatalf("incorrect canvas grant for %s/%s", kind, mode)
		}
	}
	check("nodes", "analyze", false, false, false)
	check("nodes", "edit", true, false, true)
	check("region", "edit", true, true, true)
	// Projection must never mutate the cached registry for a later ordinary turn.
	check("", "", true, true, false)
}

func TestCloudAgentToolSchemaScopesBySurface(t *testing.T) {
	requests := map[string]CloudAgentRequest{
		"platform":  {PermissionMode: "auto"},
		"canvas":    {PermissionMode: "auto", ContextScope: []string{"canvas"}, SkillsEnabled: true, MemoryMode: "auto", VisionEnabled: true},
		"drama":     {PermissionMode: "auto", PageContext: &CloudAgentPageContext{Kind: "drama", ProjectID: "project", View: "script"}},
		"workspace": {PermissionMode: "auto", PageContext: &CloudAgentPageContext{Kind: "workspace", PageID: "home"}},
		"admin":     {PermissionMode: "auto", PageContext: &CloudAgentPageContext{Kind: "workspace", PageID: "channels"}, WorkspaceAdmin: true},
	}
	for name, req := range requests {
		raw, err := json.Marshal(cloudAgentTools(req))
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("%s tool schema: %d tools, %d bytes", name, len(cloudAgentTools(req)), len(raw))
	}
	contains := func(req CloudAgentRequest, name string) bool {
		for _, item := range cloudAgentTools(req) {
			if item["function"].(map[string]any)["name"] == name {
				return true
			}
		}
		return false
	}
	if contains(requests["platform"], "canvas_get_state") || contains(requests["platform"], "drama_chapter_read") {
		t.Fatal("platform scope exposed canvas or drama tools")
	}
	if !contains(requests["canvas"], "canvas_get_state") || contains(requests["canvas"], "drama_chapter_read") || contains(requests["canvas"], "workspace_page_control") {
		t.Fatal("canvas scope exposed the wrong page tools")
	}
	if !contains(requests["drama"], "drama_chapter_read") || contains(requests["drama"], "canvas_get_state") {
		t.Fatal("drama scope exposed the wrong canvas tools")
	}
	if !contains(requests["admin"], "admin_channel_read") || !contains(requests["admin"], "admin_channel_update") {
		t.Fatal("admin scope lost channel tools")
	}
}

func TestCloudAgentToolSchemaSkillExecutionPaused(t *testing.T) {
	t.Setenv("CANVAS_SKILL_PYTHON_ENABLED", "true")
	for _, mode := range []string{"auto", "request_approval", "read_only"} {
		t.Run(mode, func(t *testing.T) {
			req := CloudAgentRequest{PermissionMode: mode, SkillsEnabled: true, SkillSandboxEnabled: true, BridgeEnabled: true}
			raw, err := json.Marshal(cloudAgentTools(req))
			if err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{"skill_script", "shell.exec", "shell.preset"} {
				if bytes.Contains(raw, []byte(name)) || cloudAgentToolAllowed(req, name) {
					t.Errorf("unexpected execution permission: %s", name)
				}
			}
			if !bytes.Contains(raw, []byte("skill_read_file")) || !cloudAgentToolAllowed(req, "skill_read_file") {
				t.Fatal("knowledge unavailable")
			}
		})
	}
}

func TestCloudAgentToolSchemaProductionProjection(t *testing.T) {
	t.Setenv("CANVAS_SKILL_PYTHON_ENABLED", "")
	// Check the wire contract rather than concrete Go types. Request-local
	// projection may emit typed slices for enumerations.
	type property struct {
		Type      string
		Maximum   *int
		MaxLength int
		Enum      []string
	}
	type schema struct {
		AdditionalProperties *bool
		Required             []string
		Properties           map[string]property
	}
	project := func(req CloudAgentRequest) (map[string]schema, []byte) {
		t.Helper()
		tools := cloudAgentTools(req)
		raw, err := json.Marshal(tools)
		if err != nil {
			t.Fatal(err)
		}
		out := make(map[string]schema)
		for _, tool := range tools {
			fn := tool["function"].(map[string]any)
			name := fn["name"].(string)
			if name != "production_read" && name != "production_prepare" && name != "production_control" && name != "plan_update" {
				out[name] = schema{}
				continue
			}
			fields := fn["parameters"].(map[string]any)
			if name == "plan_update" {
				fields = fields["properties"].(map[string]any)["items"].(map[string]any)["items"].(map[string]any)
			}
			payload, err := json.Marshal(fields)
			if err != nil {
				t.Fatal(err)
			}
			var data schema
			if err := json.Unmarshal(payload, &data); err != nil {
				t.Fatal(err)
			}
			out[name] = data
		}
		for _, name := range []string{"production_read", "production_prepare", "production_control"} {
			def, ok := out[name]
			if ok != cloudAgentToolAllowed(req, name) || (ok && (def.AdditionalProperties == nil || *def.AdditionalProperties)) {
				t.Fatalf("%s authorization or strictness changed", name)
			}
		}
		return out, raw
	}
	req := CloudAgentRequest{PermissionMode: "auto", CanvasID: "canvas", ContextScope: []string{"canvas"}, SkillsEnabled: true, VisionEnabled: true, MemoryMode: "auto"}
	baseline, before := project(req)
	if _, ok := baseline["skill_script"]; ok || cloudAgentToolAllowed(req, "skill_script") {
		t.Fatal("disabled sandbox must not advertise or authorize scripts")
	}
	if bytes.Contains(before, []byte("production_control")) || bytes.Contains(before, []byte("production_read")) || bytes.Contains(before, []byte("production_prepare")) {
		t.Fatal("ordinary conversation received production tools")
	}
	req.Production = &AgentProductionIntent{Kind: "ad", Goal: "private-frozen-goal", ProjectID: "private-project"}
	full, raw := project(req)
	if len(full) != len(baseline)+3 || len(raw)-len(before) > 3000 || bytes.Contains(raw, []byte("private-")) {
		t.Fatalf("production projection changed unexpectedly: count=%d extra=%d", len(full), len(raw)-len(before))
	}
	for name, required := range map[string][]string{
		"production_read":    {"domain", "action"},
		"production_prepare": {"domain", "action", "stepId"},
		"production_control": {"operationKey"},
	} {
		if !slices.Equal(full[name].Required, required) {
			t.Fatalf("wrong %s required fields: %v", name, full[name].Required)
		}
	}
	fields := full["production_control"].Properties
	if len(fields) != 1 || fields["operationKey"].MaxLength != 80 {
		t.Fatal("control may only use the prepared key")
	}
	plan := full["plan_update"].Properties
	if !slices.Contains(plan["toolName"].Enum, "production_control") || slices.Contains(plan["toolName"].Enum, "production_prepare") ||
		slices.Contains(plan["toolName"].Enum, "production_read") || plan["optional"].Type != "boolean" || plan["action"].MaxLength != 64 {
		t.Fatal("plan can bind only a controlled production execution")
	}
	for _, name := range []string{"production_read", "production_prepare"} {
		p := full[name].Properties
		if _, ok := p["sourceIndex"]; ok || p["params"].Type != "object" || !slices.Equal(p["domain"].Enum, plan["domain"].Enum) ||
			len(p["domain"].Enum) != 10 {
			t.Fatalf("wrong domains/sources on %s", name)
		}
	}
	req.ProfessionalSources = []AgentMemorySource{{Type: "persona", ID: "p", Version: "v1"}}
	bound, _ := project(req)
	if max := bound["production_read"].Properties["sourceIndex"].Maximum; max == nil || *max != 0 {
		t.Fatal("unbound source index")
	}
	req.TargetScope = &CloudAgentTargetScope{Kind: "region", Mode: "edit"}
	target, _ := project(req)
	for _, name := range []string{"plan_update", "production_read", "production_prepare"} {
		p := target[name].Properties
		if _, ok := p["sourceIndex"]; ok || !slices.Equal(p["domain"].Enum, []string{"canvas"}) {
			t.Fatalf("%s escaped the target", name)
		}
	}
	req.TargetScope.Mode = "analyze"
	readOnly, b := project(req)
	if readOnly["production_read"].Properties == nil || bytes.Contains(b, []byte("production_control")) || bytes.Contains(b, []byte("production_prepare")) {
		t.Fatal("target analysis should only discover and read")
	}
	req.Production = nil
	req.TargetScope = nil
	req.ProfessionalSources = nil
	_, after := project(req)
	if !bytes.Equal(before, after) {
		t.Fatal("shared registry mutated across requests")
	}
}
