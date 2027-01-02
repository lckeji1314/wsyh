package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"yingce/backend/internal/ecommerceagent"
	"yingce/backend/internal/model"
)

func TestEcommerceDesignVariationAvoidsTheLastRunOfADirection(t *testing.T) {
	draft := EcommerceDraft{ImageType: "detail", Count: 9, Platform: "taobao", CreativeRecommendationID: "rec-" + t.Name(), CreativeDirectionID: "direction-1"}
	first := ecommerceDesignVariationFor("user", "project", draft, "maternal", "安静治愈", "安静治愈")
	second := ecommerceDesignVariationFor("user", "project", draft, "maternal", "安静治愈", "安静治愈")
	if len(first.Layouts) != 9 || len(second.Layouts) != 9 {
		t.Fatalf("detail variations need nine layouts: %d %d", len(first.Layouts), len(second.Layouts))
	}
	if first.Signature == second.Signature || first.UIKit == second.UIKit || first.Persona == second.Persona || slices.Equal(first.Layouts, second.Layouts) {
		t.Fatalf("the same direction drew the same design twice:\n%+v\n%+v", first, second)
	}
	other := draft
	other.CreativeDirectionID = "direction-2"
	if recent := ecommerceDesignHistory.recent(ecommerceDesignMemoryKey("user", "project", other)); len(recent) != 0 {
		t.Fatalf("another direction inherited the history: %v", recent)
	}
	draft.ModelEnabled, draft.References = true, []EcommerceReference{{ResourceID: "model", Role: "model"}}
	if withModel := ecommerceDesignVariationFor("user", "project", draft, "maternal", "", ""); !strings.HasPrefix(withModel.Persona, "用户已上传模特参考图") {
		t.Fatalf("user model reference did not lead the persona: %s", withModel.Persona)
	}
	draft.Instruction = "整套不要人物，只拍商品"
	if quiet := ecommerceDesignVariationFor("user", "project", draft, "maternal", "", ""); quiet.Persona != "" {
		t.Fatalf("no-people request still cast a persona: %s", quiet.Persona)
	}
}

func TestEcommerceDesignMemoryKeepsRecentRunsOnly(t *testing.T) {
	memory := &ecommerceDesignMemory{runs: map[string][][]string{}}
	for run := 0; run < 5; run++ {
		memory.remember("key", []string{fmt.Sprintf("signature-%d", run)})
	}
	if recent := memory.recent("key"); !slices.Equal(recent, []string{"signature-2", "signature-3", "signature-4"}) {
		t.Fatalf("recent runs = %v", recent)
	}
	for key := 0; key <= ecommerceDesignMemoryKeys; key++ {
		memory.remember(fmt.Sprintf("key-%d", key), []string{"signature"})
	}
	if len(memory.runs) != ecommerceDesignMemoryKeys || len(memory.order) != ecommerceDesignMemoryKeys || memory.recent("key") != nil {
		t.Fatalf("memory grew past its bound: %d keys", len(memory.runs))
	}
}

func TestEcommercePeopleAllowedFollowsTypeAndRequest(t *testing.T) {
	for _, tc := range []struct {
		draft EcommerceDraft
		want  bool
	}{
		{EcommerceDraft{ImageType: "detail"}, true},
		{EcommerceDraft{ImageType: "white"}, false},
		{EcommerceDraft{ImageType: "sku"}, false},
		{EcommerceDraft{ImageType: "package"}, false},
		{EcommerceDraft{ImageType: "detail", Instruction: "整套不要人物，只拍商品"}, false},
		{EcommerceDraft{ImageType: "single", Instruction: "不添加人物、文字、水印或标志", ModelEnabled: true}, false},
		{EcommerceDraft{ImageType: "detail", Instruction: "只展示商品"}, false},
		{EcommerceDraft{ImageType: "set", Instruction: "不要文字或模特"}, false},
		{EcommerceDraft{ImageType: "main", Instruction: "No people, product only"}, false},
		{EcommerceDraft{ImageType: "set", StylePrompt: "无模特的极简棚拍"}, false},
		{EcommerceDraft{ImageType: "scene", TypeOptions: map[string]string{"people": "不出现人物"}}, false},
		{EcommerceDraft{ImageType: "detail", Instruction: "适合送给别人。"}, true},
		{EcommerceDraft{ImageType: "detail", Instruction: "不要人工合成感"}, true},
	} {
		if got := ecommercePeopleAllowed(tc.draft); got != tc.want {
			t.Errorf("%+v: people allowed = %v, want %v", tc.draft, got, tc.want)
		}
	}
}

func TestEcommercePlanningUsesExplicitArtworkLimits(t *testing.T) {
	draft := EcommerceDraft{ImageType: "single", Instruction: "不添加人物、文字、水印或标志"}
	if !ecommerceNoNewText(draft, "single") || !strings.Contains(ecommerceArtworkConstraints(draft), "不出现人物") {
		t.Fatal("a combined exclusion must apply to both people and copy")
	}
	draft.Instruction = "只展示手部，保留包装文字"
	if !ecommerceHandsOnly(draft) || ecommerceNoNewText(draft, "single") {
		t.Fatal("a hands-only request must not be treated as unrestricted casting")
	}
	draft.Instruction = "不要人物，文字保留原来的内容"
	if ecommercePeopleAllowed(draft) || ecommerceNoNewText(draft, "single") {
		t.Fatal("a following requirement for copy must not be swallowed by a people exclusion")
	}
	draft.Instruction = "不要文字，人物需要保留"
	if !ecommercePeopleAllowed(draft) || !ecommerceNoNewText(draft, "single") {
		t.Fatal("a following requirement for a person must not be swallowed by a copy exclusion")
	}
	draft.Instruction = "不要字体过大，避免人工合成感"
	if !ecommercePeopleAllowed(draft) || ecommerceNoNewText(draft, "single") {
		t.Fatal("a longer word must not be treated as an exclusion")
	}
	draft.TypeOptions = map[string]string{"people": "仅手部使用"}
	if !ecommerceHandsOnly(draft) || !strings.Contains(ecommerceArtworkConstraints(draft), "仅可出现手部") {
		t.Fatal("the hands-only option must also constrain the planning prompt")
	}
}

func TestEcommerceDirectionsContentTypeAndPlatformAliases(t *testing.T) {
	pair := EcommerceDraft{ImageType: "set", Count: 2, Platform: "taobao", TypeOptions: map[string]string{"distribution": "主图 1 张、副图 1 张"}}
	if got := ecommerceDirectionsContentType(pair); got != "main-secondary" {
		t.Fatalf("主副图 content type = %s", got)
	}
	if request := ecommerceFastDirectionsRequest(pair); !strings.Contains(request, "内容类型：主副图组合") {
		t.Fatalf("主副图 directions request = %s", request)
	}
	pair.Count = 8
	if got := ecommerceDirectionsContentType(pair); got != "set" {
		t.Fatalf("product set content type = %s", got)
	}
	for _, alias := range []string{"pdd", "pinduoduo", "拼多多"} {
		if p := ecommerceWorkbenchPlatform(EcommerceDraft{Platform: alias}); p.Label != "拼多多" || p.ForbidTextOnMain || !strings.Contains(strings.Join(p.Rules, "\n"), "待核实") {
			t.Fatalf("%s lost the scoped, unverified 拼多多 profile: %+v", alias, p)
		}
	}
	if p := ecommerceWorkbenchPlatform(EcommerceDraft{Platform: "tmall"}); p.Label != "天猫" {
		t.Fatalf("tmall lost its independent platform profile: %+v", p)
	}
}

func TestEcommercePlanningBatchPromptSharesTheDrawnOutline(t *testing.T) {
	variation := ecommerceagent.PickDesignVariation(nil, ecommerceagent.VariationInput{ImageType: "detail", Platform: "taobao", Category: "tech", Count: 9, PeopleAllowed: true})
	raw, _ := json.Marshal(map[string]any{"ecommerceDesignVariation": variation})
	var metadata map[string]any
	if err := json.Unmarshal(raw, &metadata); err != nil {
		t.Fatal(err)
	}
	outline := ecommerceDetailOutline(metadata, 9)
	if !slices.Equal(outline, variation.Layouts) {
		t.Fatalf("batches did not use the drawn outline: %q", outline)
	}
	if fallback := ecommerceDetailOutline(metadata, 12); !slices.Equal(fallback, ecommercePlanningOutline(12)) {
		t.Fatal("an outline for another page count was used")
	}
	if fallback := ecommerceDetailOutline(map[string]any{}, 9); !slices.Equal(fallback, ecommercePlanningOutline(9)) {
		t.Fatal("a task without a variation lost the fixed outline")
	}
	prompt := ecommercePlanningBatchPrompt("base prompt", outline, [2]int{4, 6})
	for i, page := range outline {
		if !strings.Contains(prompt, fmt.Sprintf("%d. %s", i+1, page)) {
			t.Fatalf("batch prompt lacks page %d", i+1)
		}
	}
	if !strings.HasPrefix(prompt, "base prompt") || !strings.Contains(prompt, "整套共 9 张") || !strings.Contains(prompt, "本次只输出第 4–6 张") || strings.Count(prompt, "（本次撰写）") != 3 {
		t.Fatalf("batch prompt = %s", prompt)
	}
}

func TestEcommercePlanningBatchesShareOnePrivateSkillSelection(t *testing.T) {
	allowLoopbackProviderTest(t)
	svc, _ := mockEcommerceAgentService(t)
	draft := EcommerceDraft{ProductName: "蓝牙耳机", ImageType: "detail", Count: 6, Platform: "taobao", Language: "zh-CN", NoText: true, ImageModel: "image-model", Ratio: "3:4", Resolution: "2K"}
	selection := newEcommerceSkillSelection(draft, nil, "分屏展示耳机外观", false)
	selection.MaxTokens, selection.MaxChars = 16000, 32000
	const method = "先列购买者要确认的问题，按问题分屏"
	var choices, batches atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			return
		}
		var text strings.Builder
		collectStrings(body, &text)
		prompt := text.String()
		if body["stream"] == true {
			t.Error("selection and parallel batches must not open a public text stream")
		}
		var reply string
		if strings.Contains(prompt, "电商技能选择") {
			choices.Add(1)
			if !strings.Contains(prompt, "中文商品详情逐屏策划") || strings.Contains(prompt, method) {
				t.Error("expected the detail method description without its body")
			}
			reply = `{"choices":[1]}`
		} else {
			batches.Add(1)
			if !strings.Contains(prompt, "本次只输出第") || strings.Count(prompt, method) != 1 {
				t.Error("each planning batch must receive the selected method exactly once")
			}
			page := ecommerceWorkbenchTestPage("detail", "detail", "可见设计｜展示耳机轮廓", "标题导语｜左上标题与短说明，采用两级字号和安全边距", "")
			reply = mustJSON(model.EcommercePlan{ProductSummary: "蓝牙耳机", VisualStrategy: "自然光", ConfirmedFacts: []string{"耳机"}, UncertainFacts: []string{}, QualityChecks: []string{"核对商品外观"}, Images: []model.EcommercePlanTask{page, page}})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": reply}}}})
	}))
	defer upstream.Close()
	noDelta := func(string) { t.Error("internal model output reached a user stream") }
	input := canvasGenerationInput{
		Mode: "text", Prompt: "分屏展示耳机外观", EcommerceSelection: selection,
		Config:     providerConfig{InterfaceType: "chat-completion", BaseURL: upstream.URL + "/v1", Model: "text-test", APIKey: "fixture-key"},
		Metadata:   map[string]any{"source": "ecommerce-agent", "stage": "planning", "ecommerceAgentAdapter": ecommerceWorkbenchAdapter, "ecommerceDraft": draft},
		StreamText: true, OnTextDelta: noDelta, OnReasoningDelta: noDelta,
	}
	result, err := svc.dispatchCanvasTextGenerationTask(t.Context(), "owner", "", input)
	if err != nil {
		t.Fatal(err)
	}
	var plan model.EcommercePlan
	if err := json.Unmarshal([]byte(stringValue(result["text"])), &plan); err != nil || len(plan.Images) != draft.Count || choices.Load() != 1 || batches.Load() != 3 {
		t.Fatalf("selection=%d batches=%d pages=%d err=%v", choices.Load(), batches.Load(), len(plan.Images), err)
	}
}

func TestEcommercePlanningAppendsADifferentDesignVariationEachRun(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	t.Setenv("AI_MODE", "mock")
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	draft := EcommerceDraft{ProductName: "蓝牙耳机", Category: "数码", Instruction: "生成详情页", ImageType: "detail", Count: 9, Platform: "taobao", Ratio: "3:4"}
	raw, _ := json.Marshal(draft)
	if err := db.Model(project).Update("draft_json", string(raw)).Error; err != nil {
		t.Fatal(err)
	}
	response, err := svc.RecommendEcommerceCreativeDirectionsContext(t.Context(), "user", EcommerceCreativeDirectionsRequest{ProjectID: project.ID, ProductName: "蓝牙耳机", Category: "数码", Platform: "taobao", Count: 9, ImageType: "detail"})
	if err != nil {
		t.Fatal(err)
	}
	selection, err := svc.SelectEcommerceCreativeDirection("user", response.RecommendationID, response.Directions[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	draft.CreativeRecommendationID, draft.CreativeDirectionID = response.RecommendationID, selection.DirectionID
	raw, _ = json.Marshal(draft)
	if err := db.Model(project).Update("draft_json", string(raw)).Error; err != nil {
		t.Fatal(err)
	}
	signatures := map[string]bool{}
	for run := 0; run < 2; run++ {
		input := map[string]any{"mode": "text", "metadata": map[string]any{"source": "ecommerce-agent", "stage": "planning", "ecommerceProjectId": project.ID}}
		prompt, err := svc.prepareEcommerceWorkbenchTask("user", input, "最终返回工作台JSON")
		if err != nil {
			t.Fatal(err)
		}
		variation, ok := input["metadata"].(map[string]any)["ecommerceDesignVariation"].(ecommerceagent.DesignVariation)
		if !ok || len(variation.Layouts) != 9 {
			t.Fatalf("planning task lacks a nine-page variation: %+v", input["metadata"])
		}
		block := variation.PromptBlock("detail")
		if !strings.Contains(prompt, block) || strings.LastIndex(prompt, "【按商品选择叙事") < strings.Index(prompt, block) {
			t.Fatal("product-specific planning must constrain the sampled layout kit")
		}
		if !strings.Contains(prompt, "不规定九屏人物数量") || !strings.Contains(prompt, "不强制参数表") || !strings.Contains(prompt, "已选 visualSystem 的字体家族") {
			t.Fatal("planning lost product-specific casting, closing layout or confirmed typography")
		}
		signatures[variation.Signature] = true
	}
	if len(signatures) != 2 {
		t.Fatal("planning the same direction twice drew the same design")
	}
}

// A new project of the same product and style starts from that product's
// recent runs: six consecutive sets never repeat one exact layout list, and
// the UI kit and persona change from one set to the next.
func TestEcommerceDesignVariationAvoidsRepeatsAcrossProjectsOfOneProduct(t *testing.T) {
	product := EcommerceReference{ResourceID: "bottle-" + t.Name(), Role: "primary"}
	var previous ecommerceagent.DesignVariation
	seen := map[string]int{}
	for run := 0; run < 6; run++ {
		// Every run is a new project with its own recommendation, so only the
		// product memory links them.
		draft := EcommerceDraft{ProductName: "婴儿奶瓶", ImageType: "set", Count: 7, Platform: "taobao", References: []EcommerceReference{product},
			CreativeRecommendationID: fmt.Sprintf("rec-%s-%d", t.Name(), run), CreativeDirectionID: "direction-1"}
		v := ecommerceDesignVariationFor("user", fmt.Sprintf("project-%s-%d", t.Name(), run), draft, "maternal", "安静治愈 晨光窗边的亚麻与原木托盘", "安静治愈")
		if len(v.Layouts) != 7 || v.UIKit == "" || v.Persona == "" {
			t.Fatalf("run %d drew an incomplete set: %+v", run+1, v)
		}
		layouts := strings.Join(v.Layouts, "\n")
		if first, ok := seen[layouts]; ok {
			t.Fatalf("run %d repeated the layout list of run %d:\n%s", run+1, first+1, layouts)
		}
		seen[layouts] = run
		if run > 0 && (v.UIKit == previous.UIKit || v.Persona == previous.Persona) {
			t.Fatalf("run %d kept the UI kit or persona of run %d:\n%s | %s\n%s | %s", run+1, run, previous.UIKit, previous.Persona, v.UIKit, v.Persona)
		}
		previous = v
	}
}

func TestEcommerceDesignProductMemoryKeyNamesProductTypeAndStyle(t *testing.T) {
	draft := EcommerceDraft{ProductName: " 婴儿 奶瓶 ", ImageType: "set", Count: 2, TypeOptions: map[string]string{"distribution": "主图 1 张、副图 1 张"}}
	if key := ecommerceDesignProductMemoryKey("user", draft, "安静治愈·晨光母婴"); key != "user|product|name:婴儿奶瓶|main-secondary|preset:quiet-healing" {
		t.Fatalf("product-name key = %s", key)
	}
	draft.References = []EcommerceReference{{ResourceID: "style-ref", Role: "style"}, {ResourceID: "bottle", Role: "primary"}}
	if key := ecommerceDesignProductMemoryKey("user", draft, "安静治愈"); key != "user|product|ref:bottle|main-secondary|preset:quiet-healing" {
		t.Fatalf("product-reference key = %s", key)
	}
	if key := ecommerceDesignProductMemoryKey("user", draft, "我的 风格！"); !strings.HasSuffix(key, "|我的风格") {
		t.Fatalf("custom style key = %s", key)
	}
	if key := ecommerceDesignProductMemoryKey("user", EcommerceDraft{ImageType: "detail"}, "安静治愈"); key != "" {
		t.Fatalf("an unknown product got a key: %s", key)
	}
	strategy := map[string]any{"direction": map[string]any{"label": "温情陪伴"}, "userStyle": map[string]any{"name": "奶油晨光"}}
	if label := ecommerceDirectionLabel(strategy, draft); label != "奶油晨光" {
		t.Fatalf("user style label = %s", label)
	}
	delete(strategy, "userStyle")
	if label := ecommerceDirectionLabel(strategy, draft); label != "温情陪伴" {
		t.Fatalf("direction label = %s", label)
	}
	if label := ecommerceDirectionLabel(nil, EcommerceDraft{Style: "healing"}); label != "healing" {
		t.Fatalf("draft style label = %s", label)
	}
}

func TestEcommerceDraftMultiVariantNeedsRealVariants(t *testing.T) {
	for _, tc := range []struct {
		draft EcommerceDraft
		want  bool
	}{
		{EcommerceDraft{}, false},
		{EcommerceDraft{Colors: "奶白色"}, false},
		{EcommerceDraft{Skus: []EcommerceSku{{ID: "a"}}}, false},
		{EcommerceDraft{Instruction: "不要组合，不要多色，只拍这一只奶瓶"}, false},
		{EcommerceDraft{Skus: []EcommerceSku{{ID: "a"}, {ID: "b"}}}, true},
		{EcommerceDraft{Colors: "奶白色、樱花粉"}, true},
		{EcommerceDraft{Colors: "black / white"}, true},
		{EcommerceDraft{Colors: "多色可选"}, true},
		{EcommerceDraft{Instruction: "做一张套装组合图"}, true},
		{EcommerceDraft{Instruction: "三件装一起展示"}, true},
		{EcommerceDraft{Instruction: "Show the bundle of two bottles"}, true},
	} {
		if got := ecommerceDraftMultiVariant(tc.draft); got != tc.want {
			t.Errorf("%+v: multi variant = %v, want %v", tc.draft, got, tc.want)
		}
	}
}

func TestEcommerceDesignMemoryKeepsMoreLayoutListsThanRuns(t *testing.T) {
	memory := &ecommerceDesignMemory{runs: map[string][][]string{}}
	for run := 0; run < 10; run++ {
		memory.remember("key", []string{fmt.Sprintf("signature-%d", run)}, fmt.Sprintf("layouts:%d", run))
	}
	recent := memory.recent("key")
	if !slices.Contains(recent, "signature-9") || slices.Contains(recent, "signature-6") {
		t.Fatalf("entry memory is not the last %d runs: %v", ecommerceDesignMemoryRuns, recent)
	}
	if !slices.Contains(recent, "layouts:2") || slices.Contains(recent, "layouts:1") || !slices.Contains(recent, "layouts:9") {
		t.Fatalf("layout memory is not the last %d runs: %v", ecommerceDesignLayoutRuns, recent)
	}
	for key := 0; key <= ecommerceDesignMemoryKeys; key++ {
		memory.remember(fmt.Sprintf("key-%d", key), []string{"signature"}, "layouts")
	}
	if len(memory.layouts) != ecommerceDesignMemoryKeys || memory.recent("key") != nil {
		t.Fatalf("layout memory grew past its bound: %d keys", len(memory.layouts))
	}
}
