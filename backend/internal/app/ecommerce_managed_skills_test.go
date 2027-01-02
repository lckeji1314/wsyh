package app

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"yingce/backend/internal/ecommerceskills"
	"yingce/backend/internal/model"
	"yingce/backend/internal/skills"
)

// Resolve numbers from the actual shortlist so ranking changes cannot silently
// make a test choose a different method.
func chooseEcommerceTestMethods(t *testing.T, svc *Service, draft EcommerceDraft, names ...string) string {
	t.Helper()
	const request = "突出可见的商品细节"
	asked := 0
	block, _ := svc.selectEcommerceAgentMethods(t.Context(), draft, request, func(_ context.Context, prompt string) (string, error) {
		asked++
		brief, catalog, ok := strings.Cut(prompt, "\n【候选】\n")
		if !ok || !strings.Contains(brief, draft.ProductName) || !strings.Contains(brief, request) {
			t.Fatal("selector did not receive product and user request")
		}
		var options []struct {
			Number      int    `json:"number"`
			Name        string `json:"name"`
			Description string `json:"description"`
		}
		if err := json.Unmarshal([]byte(catalog), &options); err != nil {
			t.Fatal(err)
		}
		numbers := map[string]int{}
		for i, option := range options {
			if option.Number != i+1 || option.Name == "" || option.Description == "" {
				t.Fatalf("incomplete selector option %d", i)
			}
			numbers[option.Name] = option.Number
		}
		choices := make([]int, 0, len(names))
		for _, name := range names {
			if numbers[name] == 0 {
				t.Fatalf("missing candidate %q", name)
			}
			choices = append(choices, numbers[name])
		}
		reply, err := json.Marshal(map[string][]int{"choices": choices})
		return string(reply), err
	})
	if asked != 1 {
		t.Fatalf("selector calls = %d, want 1", asked)
	}
	return block
}

func TestEcommerceManagedSkillChoiceCanBeEmpty(t *testing.T) {
	svc, _ := knowledgeTestService(t)
	draft := EcommerceDraft{ProductName: "榨汁机", Category: "家电", Platform: "taobao", ImageType: "detail", Count: 3}
	const detail = "中文商品详情逐屏策划"
	const selling = "商品卖点主图与信息图"
	block := chooseEcommerceTestMethods(t, svc, draft, selling, detail)
	first, second := strings.Index(block, "按购买问题选一个主卖点"), strings.Index(block, "先列购买者要确认的问题")
	if first < 0 || second <= first {
		t.Fatal("selected methods did not reach the planner in the requested order")
	}
	if got := chooseEcommerceTestMethods(t, svc, draft, selling); !strings.Contains(got, "按购买问题选一个主卖点") || strings.Contains(got, "先列购买者要确认的问题") {
		t.Fatal("an unselected candidate reached the planner")
	}
	if got := chooseEcommerceTestMethods(t, svc, draft); got != "" {
		t.Fatal("empty selection unexpectedly fell back to ranked candidates")
	}
	for _, tc := range []struct {
		reply string
		err   error
	}{
		{`{"choices":[1,999]}`, nil},
		{`{"choices":[0]}`, nil},
		{`{"choices":["1"]}`, nil},
		{"invalid", nil},
		{`{"choices":[1]}`, errors.New("model unavailable")},
	} {
		got, _ := svc.selectEcommerceAgentMethods(t.Context(), draft, "突出功能", func(_ context.Context, prompt string) (string, error) {
			if strings.Contains(prompt, "先列购买者要确认的问题") || strings.Contains(prompt, "按购买问题选一个主卖点") {
				t.Fatal("method body escaped into the selection request")
			}
			return tc.reply, tc.err
		})
		if got != "" {
			t.Fatalf("invalid selector reply %q (%v) applied a method", tc.reply, tc.err)
		}
	}
}

func TestEcommerceChecksFollowSelectedDocumentAndStage(t *testing.T) {
	method := ecommerceskills.ManagedSkill{ID: "installed-1", Origin: "user-installed", Instructions: "只在标题有规格时运行 scripts/spec.py；普通主图无需检查。"}
	check := skills.SkillScriptDeclaration{Path: "scripts/spec.py", Type: "spec_check", Title: "规格检查", Stages: []string{"ecommerce_plan"}, When: "标题含规格"}
	missing := check
	missing.Path, missing.Type = "scripts/other.py", "other"
	external := check
	external.Requires = []string{"node"}
	options := []ecommerceMethodOption{{Number: 1}, {Number: 2}}
	candidates := []ecommerceskills.ManagedSkill{method, {ID: "installed-2"}}
	if got := ecommerceMethodChecks(method, "ecommerce_video", "v1", []skills.SkillScriptDeclaration{check}, 0); len(got) > 0 {
		t.Fatal("image-only check offered for video")
	}
	options[0].Checks = ecommerceMethodChecks(method, "ecommerce_plan", "v1", []skills.SkillScriptDeclaration{missing, external, check}, 0)
	if len(options[0].Checks) != 1 || !strings.Contains(options[0].Checks[0].Guide, "标题有规格") {
		t.Fatalf("expected only the documented applicable check: %v", options[0].Checks)
	}
	encoded, err := json.Marshal(options)
	if err != nil || strings.Contains(string(encoded), "spec.py") || strings.Contains(string(encoded), "scripts/") || strings.Contains(string(encoded), "installed-1") {
		t.Fatalf("internal references sent to selection model: %s", encoded)
	}
	got, err := parseEcommerceSkillChoice(`{"choices":[1],"decisions":[1]}`, candidates, options)
	if err != nil || len(got.scripts) != 1 || got.scripts[0].VersionID != "v1" || got.scripts[0].SkillID != method.ID || !got.scripts[0].Ecommerce || got.scripts[0].ScriptType != check.Type {
		t.Fatalf("approved check did not bind its frozen method: %v %v", got, err)
	}
	for _, raw := range []string{`{"choices":[1]}`, `{"choices":[1],"decisions":[]}`, `{"choices":[]}`} {
		if got, err := parseEcommerceSkillChoice(raw, candidates, options); err != nil || len(got.scripts) != 0 {
			t.Fatalf("check executed implicitly: %s", raw)
		}
	}
	for _, raw := range []string{`{"choices":[2],"decisions":[1]}`, `{"choices":[1],"decisions":[1,1]}`, `{"choices":[1],"decisions":[2]}`, `{"choices":[1],"decisions":[1,2,3]}`, `{"choices":[1],"decisions":["1"]}`, `{"choices":[1],"decisions":[1],"decisions":[]}`, `{"choices":[1],"scriptId":"scripts/spec.py"}`} {
		if _, err := parseEcommerceSkillChoice(raw, candidates, options); err == nil {
			t.Fatalf("accepted a check outside the selected methods: %s", raw)
		}
	}
}

func TestEcommerceManagedSkillSwitchPersistsAndControlsPromptAndKnowledge(t *testing.T) {
	svc, _ := knowledgeTestService(t)
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	user := &model.User{ID: "user", Role: model.UserRoleUser, Status: model.UserStatusActive}
	if _, err := svc.EcommerceManagedSkills(user); err == nil {
		t.Fatal("non-admin listed management catalog")
	}
	const detail = "ecom-taobao-detail-long-image"
	if err := svc.SetEcommerceManagedSkillEnabled(user, detail, false); err == nil {
		t.Fatal("non-admin changed policy")
	}
	items, err := svc.EcommerceManagedSkills(admin)
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != len(ecommerceskills.ManagedCatalog()) {
		t.Fatal(len(items))
	}
	for _, item := range items {
		if !item.Enabled || item.AutoUpdate == item.Offline || item.SourceRef == "" || item.SourceSubdir == "" || item.LastCheckedAt != "" {
			t.Fatalf("new GitHub skill not ready offline: %s", item.ID)
		}
	}
	if _, err := svc.EnsureBuiltinEcommerceKnowledge(); err != nil {
		t.Fatal(err)
	}
	draft := EcommerceDraft{ProductName: "榨汁机", Category: "家电", Platform: "taobao", ImageType: "detail", Count: 9, ReferenceMode: "detail"}
	for _, entry := range ecommerceManagedSkillKnowledge() {
		if ecommerceKnowledgeSkillEnabled(entry, nil, ecommerceDraftKnowledgeRequest(draft)) {
			t.Fatalf("method %s bypassed selection through the knowledge base", entry.ID)
		}
	}
	match := ecommerceSkillMatch(draft, nil, "", false)
	candidates, err := svc.ecommerceCandidates(match)
	if err != nil {
		t.Fatal(err)
	}
	var selected []ecommerceskills.ManagedSkill
	for _, item := range candidates {
		if item.ID == detail {
			selected = append(selected, item)
		}
	}
	calls, block := ecommerceskills.RenderSelected(selected, nil)
	if len(calls) != 1 || calls[0].ID != detail || !strings.Contains(block, "跨屏沿用字体") {
		t.Fatal("missing enabled product method")
	}
	history := map[string]any{"ecommerceManagedSkills": calls}
	image := &model.EcommercePlanTask{ImageType: draft.ImageType}
	before := ecommerceManagedImageRules(history, draft, image)
	if !strings.Contains(before, "跨屏沿用字体") || strings.Contains(before, calls[0].Name) {
		t.Fatal("missing image execution rule or exposed method name")
	}
	if err := svc.SetEcommerceManagedSkillEnabled(admin, detail, false); err != nil {
		t.Fatal(err)
	}
	policy, err := svc.ecommerceManagedSkillPolicy()
	if err != nil {
		t.Fatal(err)
	}
	if policy[detail] {
		t.Fatal("switch not persisted")
	}
	candidates, err = svc.ecommerceCandidates(match)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range candidates {
		if item.ID == detail {
			t.Fatal("disabled skill offered to the selector")
		}
	}
	for _, entry := range ecommerceManagedSkillKnowledge() {
		if strings.Contains(entry.ID, detail) && ecommerceKnowledgeSkillEnabled(entry, policy, ecommerceDraftKnowledgeRequest(draft)) {
			t.Fatal("disabled skill leaked through knowledge")
		}
	}
	items, err = svc.EcommerceManagedSkills(admin)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		if item.ID == detail && item.Enabled {
			t.Fatal("management refresh reset switch")
		}
	}
	if err := svc.SetEcommerceManagedSkillEnabled(admin, "ecom-missing", true); err == nil {
		t.Fatal("unknown skill accepted")
	}
	if len(ecommerceManagedSkillKnowledge()) != len(ecommerceskills.ManagedCatalog())*3 {
		t.Fatal("knowledge bundle incomplete")
	}
	if before != ecommerceManagedImageRules(history, draft, image) {
		t.Fatal("changing selection altered an admitted task snapshot")
	}
	retired := model.EcommerceKnowledgeEntry{KnowledgeDomain: "KB15", ContentJSON: `{"skillId":"ecom-fruit-preparation"}`}
	if ecommerceKnowledgeSkillEnabled(retired, policy, ecommerceDraftKnowledgeRequest(draft)) {
		t.Fatal("retired database knowledge was selected for a new task")
	}
}

func TestEcommerceOfflineMethodsRespectIndividualImages(t *testing.T) {
	draft := EcommerceDraft{
		ProductName: "玻璃瓶装汽水", ImageType: "set", Count: 7, Platform: "amazon", NoText: true,
		ProductionGroups: []EcommerceProductionGroup{
			{ID: "main", Count: 1, Ratio: "1:1"},
			{ID: "set", Count: 3, Ratio: "1:1"},
			{ID: "detail", Count: 3, Ratio: "3:4", Instruction: "倾倒与口味包装"},
		},
	}
	slots, err := draft.productionSlots()
	if err != nil {
		t.Fatal(err)
	}
	match := ecommerceSkillMatch(draft, nil, "", false)
	var methods []ecommerceskills.ManagedSkill
	for _, m := range ecommerceskills.Candidates(match, nil, ecommerceskills.ManagedCatalog()) {
		if m.Offline || m.ID == "ecom-multi-angle-set" {
			methods = append(methods, m)
		}
	}
	if len(methods) != 4 {
		t.Fatalf("expected drink, packaging, reflection and set methods, got %d", len(methods))
	}
	calls, _ := ecommerceskills.RenderSelected(methods, nil)
	input := canvasGenerationInput{Metadata: map[string]any{"ecommerceManagedSkills": calls}}
	for index, tc := range []struct {
		kind, goal, want string
	}{
		{"main", "平台主图", ""},
		{"white", "白底包装", ""},
		{"size", "瓶身规格", ""},
		{"secondary", "背面外观", "全套保持商品朝向"},
		{"detail", "饮品倾倒", "液柱起点"},
		{"detail", "口味包装", "同系列标志"},
		{"detail", "退换政策", ""},
	} {
		image := ecommerceWorkbenchTestPage(tc.goal, tc.kind, "可见设计｜观察瓶身比例", "标题导语｜标题占据上方留白并与商品轮廓分离", "")
		if _, err := validateEcommercePlanImage(input, draft, model.EcommercePlan{}, &image, index, slots); err != nil {
			t.Fatal(err)
		}
		for _, marker := range []string{"液柱起点", "同系列标志", "镜面只反射", "全套保持商品朝向"} {
			want := marker == tc.want || marker == "镜面只反射" && tc.kind != "size"
			if strings.Contains(image.Prompt, marker) != want {
				t.Errorf("page %q, rule %q, expected %t", tc.goal, marker, want)
			}
		}
	}
	video := ecommerceVideoMethods(methods, nil)
	if !strings.Contains(video, "液位上升") || strings.Contains(video, "同系列标志") || strings.Contains(video, "液柱起点") {
		t.Fatal("video mixed in still-image instructions", video)
	}
}

func TestEcommerceOfflineIntentAndListing(t *testing.T) {
	draft := EcommerceDraft{ProductName: "咖啡", Platform: "amazon", ImageType: "single", TypeOptions: map[string]string{"purpose": "主图"}}
	match := ecommerceSkillMatch(draft, nil, "", false)
	match.HasImages = true
	if match.ImageType != "white" {
		t.Fatal("listing constraints missing")
	}
	for _, m := range ecommerceskills.Candidates(match, nil, ecommerceskills.ManagedCatalog()) {
		if !m.PureProduct {
			t.Fatal(m.ID)
		}
	}
	draft.ImageType, draft.Count = "set", 1
	draft.ProductionGroups = []EcommerceProductionGroup{{ID: "detail", Count: 1, Ratio: "3:4", Instruction: strings.Repeat("茶", 180) + "微缩制茶过程"}}
	match = ecommerceSkillMatch(draft, nil, "", false)
	for _, m := range ecommerceskills.Candidates(match, nil, ecommerceskills.ManagedCatalog()) {
		if m.ID == "ecom-process-diorama" {
			return
		}
	}
	t.Fatal("explicit creative request lost in a long group instruction")
}
