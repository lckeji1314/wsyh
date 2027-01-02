package tool

import (
	"reflect"
	"sort"
	"testing"
)

// 迁移前散落在 app 包里的分类表，逐字抄录用于证明注册表推导结果等价。
var (
	legacyWrite      = []string{"canvas_apply_ops", "canvas_arrange_nodes", "generate_media", "image_layer_split", "canvas_create_storyboard", "canvas_edit_storyboard", "canvas_edit_batch_table", "canvas_create_character", "previs_scene_create", "previs_apply_patch", "drama_adopt_canvas_media", "generate_media_batch", "canvas_build_board"}
	legacyCacheable  = []string{"agent_profile_read", "admin_channel_read", "canvas_get_state", "canvas_read_storyboard", "previs_scene_read", "skill_read_file", "model_list", "drama_model_list"}
	legacyReadOnly   = []string{"agent_profile_read", "canvas_get_state", "canvas_read_text", "canvas_read_storyboard", "previs_scene_read", "canvas_read_batch_table", "canvas_list_node_types", "skill_read_file", "skill_search", "skill_market_search", "model_list", "task_get", "drama_get_context", "canvas_preflight"}
	legacyCanvasRev  = []string{"canvas_get_state", "canvas_read_text", "canvas_read_storyboard", "previs_scene_read"}
	legacyOffsetNorm = []string{"skill_read_file", "canvas_get_state", "canvas_read_text", "canvas_read_storyboard", "canvas_read_batch_table"}
	legacyMedia      = []string{"generate_media", "image_layer_split", "generate_media_batch"}
)

func pick(pred func(Policy) bool) []string {
	out := []string{}
	for _, name := range Names() {
		if pred(Of(name)) {
			out = append(out, name)
		}
	}
	return out
}

func sorted(in []string) []string {
	out := append([]string(nil), in...)
	sort.Strings(out)
	return out
}

func TestRegistryMatchesLegacyClassification(t *testing.T) {
	cases := []struct {
		name string
		want []string
		pred func(Policy) bool
	}{
		{"write", append(append([]string{}, legacyWrite...), MCPCallTool, BridgeSubmitJob, BridgeCancelJob, DramaShotUpdate, DramaSettingsUpdate, DramaProjectCreate, DramaEpisodeCreate, DramaChapterUpdate, WorkspaceCanvasCreate, WorkspaceFormAction, AdminChannelUpdate, EcommerceQualityCheck, ProductionControl), Policy.Write},
		{"cacheable", legacyCacheable, func(p Policy) bool { return p.Cacheable }},
		{"readOnly", append(append([]string{}, legacyReadOnly...), MemorySearch, MCPListTools, BridgeListDevices, BridgeListCapabilities, BridgeGetJob, DramaShotRead, DramaStudioRead, DramaModelList, DramaChapterRead, WorkspaceRead, AdminChannelRead, DeliveryVerify, PersonaGetProfile, EcommerceGetProduct, EcommerceGetDelivery, RemakeGetAnalysis, ProductionRead), Policy.ReadOnly},
		{"canvasRevision", legacyCanvasRev, func(p Policy) bool { return p.CacheScope == CacheCanvasRevision }},
		{"offsetDefaults", legacyOffsetNorm, func(p Policy) bool { return len(p.OffsetDefaults) > 0 }},
		{"media", legacyMedia, Policy.Media},
	}
	for _, tc := range cases {
		if got := pick(tc.pred); !reflect.DeepEqual(got, sorted(tc.want)) {
			t.Errorf("%s: got %v want %v", tc.name, got, sorted(tc.want))
		}
	}
}

func TestSkillScriptUnavailableEvenWithLegacyPermission(t *testing.T) {
	if _, known := Get(SkillScript); known {
		t.Fatal("paused script tool must not be registered")
	}
	if !Of(GenerateMedia).ApprovalRequired("auto") || !Of(GenerateMediaBatch).ApprovalRequired("auto") {
		t.Fatal("media generation must still require approval")
	}
	legacy := Policy{Name: SkillScript, Kind: KindWrite, RequiresSkills: true}
	for _, scope := range []Scope{
		{Skills: true, SkillSandbox: true},
		{Skills: true},
		{SkillSandbox: true},
		{Skills: true, SkillSandbox: true, Production: true},
		{Skills: true, SkillSandbox: true, ReadOnly: true},
		{Skills: true, SkillSandbox: true, Canvas: true, Targeted: true},
	} {
		if legacy.Allowed(scope) || Of(SkillScript).Allowed(scope) {
			t.Fatalf("script exposed outside authorized scope: %+v", scope)
		}
	}
}

func TestProfessionalToolPoliciesRequireExplicitSources(t *testing.T) {
	for name, source := range map[string]SourceKind{
		PersonaGetProfile: SourcePersona, EcommerceGetProduct: SourceProduct,
		EcommerceGetDelivery: SourceDelivery, RemakeGetAnalysis: SourceRemake,
	} {
		p := Of(name)
		if p.Allowed(Scope{}) || !p.Allowed(Scope{Sources: source, ReadOnly: true}) ||
			!p.ReadOnly() || p.Cacheable || !p.OutsideTransaction {
			t.Fatalf("wrong source or execution policy for %s", name)
		}
	}
	quality := Of(EcommerceQualityCheck)
	if !quality.Allowed(Scope{Sources: SourceDelivery}) || !quality.ApprovalRequired("auto") ||
		quality.Allowed(Scope{Sources: SourceProduct}) || quality.Allowed(Scope{Sources: SourceDelivery, ReadOnly: true}) {
		t.Fatal("quality check requires a selected output, write permission and explicit approval")
	}
	verify := Of(DeliveryVerify)
	if !verify.Allowed(Scope{ReadOnly: true}) || verify.Cacheable || !verify.ReadOnly() || !verify.OutsideTransaction {
		t.Fatal("delivery verification must read the original result without writing, charging or replaying cached data")
	}
}

func TestTargetedCanvasDoesNotGrantUnrelatedWrites(t *testing.T) {
	scope := Scope{Canvas: true, Targeted: true, Bridge: true, Memory: true, Vision: true,
		Sources: SourceDelivery, Workspace: true, WorkspaceAdmin: true, WorkspacePageContext: true,
		Drama: true, DramaPageContext: true}
	for _, name := range []string{MCPCallTool, MCPListTools, BridgeSubmitJob, AdminChannelUpdate, WorkspaceControl,
		WorkspaceOpen, MemoryUpdate, WorkspaceCanvasCreate, DramaEpisodeCreate, DramaAdoptCanvasMedia,
		EcommerceQualityCheck, CanvasBuildBoard, PrevisApplyPatch, PrevisSceneCreate,
		PrevisSceneRead, DramaGetContext, TaskGet} {
		if Of(name).Allowed(scope) {
			t.Errorf("unrelated operation %s enabled for targeted canvas", name)
		}
	}
	if !Of(CanvasApplyOps).Allowed(scope) || !Of(GenerateMedia).Allowed(scope) {
		t.Fatal("targeted edit lost its guarded canvas or generation tools")
	}
	scope.ReadOnly = true
	for _, name := range Names() {
		p := Of(name)
		if (p.Write() || p.RequiresWriteMode) && p.Allowed(scope) {
			t.Errorf("targeted analysis may not write via %s", name)
		}
	}
	if !Of(CanvasGetState).Allowed(scope) || !Of(CanvasInspectImage).Allowed(scope) || !Of(DeliveryVerify).Allowed(scope) {
		t.Fatal("analysis lost the tools needed to inspect and verify")
	}
}

func TestCacheableToolsAreReadOnly(t *testing.T) {
	for _, name := range Names() {
		p := Of(name)
		if p.Cacheable && !p.ReadOnly() {
			t.Errorf("%s 可缓存但不是只读工具", name)
		}
	}
}

func TestProductionPolicyIsExplicitScopedAndApprovalBound(t *testing.T) {
	for name, kind := range map[string]Kind{
		ProductionRead: KindRead, ProductionPrepare: KindPrepare, ProductionControl: KindWrite,
	} {
		p := Of(name)
		if p.Kind != kind || !p.OutsideTransaction || p.Cacheable || p.Allowed(Scope{Canvas: true, Workspace: true, WorkspaceAdmin: true, Bridge: true}) {
			t.Fatalf("unscoped production access or incorrect policy for %s", name)
		}
		if !p.Allowed(Scope{Production: true}) || !p.Allowed(Scope{Production: true, Canvas: true, Targeted: true}) ||
			p.Allowed(Scope{Production: true, Targeted: true}) {
			t.Fatalf("incorrect production scope for %s", name)
		}
		if p.Allowed(Scope{Production: true, ReadOnly: true}) != (name == ProductionRead) ||
			p.ApprovalRequired("auto") != (name == ProductionControl) ||
			p.ApprovalRequired("request_approval") != (name == ProductionControl) {
			t.Fatalf("permission or approval bypass for %s", name)
		}
	}
}
