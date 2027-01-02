package ecommerceskills

import (
	"fmt"
	"path"
	"strings"
	"testing"
)

func hasManaged(candidates []ManagedSkill, id string) bool {
	for _, skill := range candidates {
		if skill.ID == id {
			return true
		}
	}
	return false
}

func TestManagedCatalogHasDistinctOfflineMethods(t *testing.T) {
	seen := map[string]bool{}
	packages, err := managedFiles.ReadDir("packages")
	if err != nil || len(packages) != 22 || len(ManagedCatalog()) != len(packages) {
		t.Fatalf("catalog and snapshots differ: %d, %d, %v", len(ManagedCatalog()), len(packages), err)
	}
	for _, skill := range ManagedCatalog() {
		source := skill.SourceURL + "/tree/" + skill.SourceRef + "/" + skill.SourceSubdir
		license := "MIT"
		if skill.ID == "ecom-process-diorama" || skill.ID == "ecom-embroidery-detail" {
			license = "Apache-2.0"
		}
		if seen[source] || skill.SourceRef != "main" || path.Dir(skill.SourcePath) != skill.SourceSubdir || len(skill.SourceCommit) != 40 || len(skill.SourceSHA256) != 64 || skill.License != license {
			t.Fatalf("invalid or repeated source: %s", source)
		}
		seen[source] = true
		if len([]rune(skill.Description)) < 38 || !strings.Contains(skill.Instructions, skill.Output) || !skill.Offline && !strings.Contains(skill.Instructions, skill.sections[0]) || strings.Contains(skill.Instructions, "--save") || strings.Contains(skill.Instructions, "Generate · three routes") || strings.Contains(skill.Instructions, "## 生成效果示例") {
			t.Fatalf("unusable method: %s", skill.ID)
		}
	}
}

func TestOfflineCommerceMethodsMatchSubjectIntentAndVideo(t *testing.T) {
	cases := map[string]struct {
		product, intent string
		video           bool
	}{
		"food-motion":            {"手冲咖啡", "", true},
		"packaging-series":       {"三种口味礼盒", "", false},
		"reflective-product":     {"香水玻璃瓶", "", true},
		"tufted-preview":         {"宠物肖像", "定制地毯预览", false},
		"process-diorama":        {"茶叶", "微缩展示制作过程", true},
		"beauty-texture":         {"面霜", "", true},
		"fashion-material-board": {"牛仔外套", "布样对照", false},
		"automotive-motion":      {"汽车轮毂", "", true},
		"eyewear-optics":         {"太阳镜", "", true},
		"sports-action":          {"跑鞋", "", true},
		"brand-merch":            {"马克杯", "品牌周边", false},
		"food-editorial":         {"餐厅甜点", "杂志内页", false},
		"ghost-mannequin":        {"针织衫", "隐形模特", false},
		"pet-interaction":        {"宠物项圈", "", true},
		"embroidery-detail":      {"刺绣布章", "", false},
	}
	for _, skill := range ManagedCatalog() {
		if !skill.Offline {
			continue
		}
		id := strings.TrimPrefix(skill.ID, "ecom-")
		tc, ok := cases[id]
		if !ok {
			t.Fatal(id)
		}
		delete(cases, id)
		catalog := []ManagedSkill{skill}
		match := ManagedInput{Text: tc.product, Intent: tc.intent, ImageType: "detail"}
		if len(Candidates(match, nil, catalog)) != 1 || len(Candidates(match, map[string]bool{skill.ID: false}, catalog)) != 0 {
			t.Errorf("routing or administrator policy failed for %s", id)
		}
		if skill.RequireTerms && len(Candidates(ManagedInput{ImageType: "detail", Text: tc.intent, HasImages: true}, nil, catalog)) != 0 {
			t.Errorf("product data triggered a creative transformation: %s", id)
		}
		for _, marker := range []string{"上游方法节选", "http", "scripts/", "API_KEY", "@[tool:", "npx ", "MCP"} {
			if strings.Contains(skill.Instructions+skill.VideoRule, marker) {
				t.Errorf("external instructions in %s: %s", id, marker)
			}
		}
		match.Video = true
		if (len(Candidates(match, nil, catalog)) == 1) != tc.video || len([]rune(skill.VideoRule)) > 260 {
			t.Errorf("incorrect video guidance for %s", id)
		}
	}
	if len(cases) > 0 {
		t.Fatal("missing offline methods", cases)
	}
}

func TestManagedSkillsRouteByImageTypeAndAdministratorPolicy(t *testing.T) {
	input := ManagedInput{Category: "apparel", ImageType: "detail", Platform: "taobao", PeopleAllowed: true}
	catalog := ManagedCatalog()
	candidates := Candidates(input, nil, catalog)
	_, block := RenderSelected(candidates, nil)
	if !hasManaged(candidates, "ecom-taobao-detail-long-image") || !hasManaged(candidates, "ecom-model-try-on") || !strings.Contains(block, "逐屏") {
		t.Fatal("missing detail or apparel method")
	}
	input.PeopleAllowed = false
	candidates = Candidates(input, map[string]bool{"ecom-taobao-detail-long-image": false}, catalog)
	if hasManaged(candidates, "ecom-taobao-detail-long-image") || hasManaged(candidates, "ecom-model-try-on") {
		t.Fatal("disabled or people method offered")
	}
	candidates = Candidates(ManagedInput{ImageType: "white", Platform: "amazon", NoText: true}, nil, catalog)
	if len(candidates) != 1 || candidates[0].ID != "ecom-amazon-white-background" {
		t.Fatal("unexpected white-image candidates")
	}
	candidates = Candidates(ManagedInput{ImageType: "poster"}, nil, catalog)
	_, block = RenderSelected(candidates, nil)
	if !hasManaged(candidates, "ecom-product-shots-ad-creative") || !strings.Contains(block, "广告静帧") {
		t.Fatal("missing still-image storyboard")
	}
}

func TestCandidatesBoundedStableAndAllowSemanticSelection(t *testing.T) {
	var catalog []ManagedSkill
	for i := 0; i < 40; i++ {
		catalog = append(catalog, ManagedSkill{ID: fmt.Sprintf("item-%d", i), Group: "用户安装", Origin: "user-installed", Terms: []string{"unmatched"}})
	}
	catalog = append(catalog, ManagedSkill{ID: "relevant", Name: "开箱", Description: "Coffee brewing and lighting"})
	input := ManagedInput{Text: "coffee pot"}
	got := Candidates(input, nil, catalog)
	if len(got) != 32 || got[0].ID != "relevant" || got[1].ID != "item-0" || got[31].ID != "item-30" {
		t.Fatal("description match, candidate limit or stable tie order lost")
	}
	if catalog[0].ID != "item-0" {
		t.Fatal("mutated catalogue order")
	}
}

func TestCandidatesRespectExplicitConstraints(t *testing.T) {
	catalog := []ManagedSkill{
		{ID: "specs", NeedsSpecs: true},
		{ID: "copy", NeedsText: true},
		{ID: "layout", Modes: []string{"layout"}},
		{ID: "root", RootIDs: []string{"books"}},
		{ID: "required", RequireTerms: true, Terms: []string{"matte"}},
	}
	input := ManagedInput{NoText: true}
	if got := Candidates(input, nil, catalog); len(got) != 0 {
		t.Fatalf("incompatible candidates: %v", got)
	}
	input.ReferenceRoles, input.Style = []string{"layout"}, "Matte"
	got := Candidates(input, nil, catalog)
	if len(got) != 2 || !hasManaged(got, "required") || !hasManaged(got, "layout") {
		t.Fatal("reference role or required term ignored")
	}
}

func TestVideoCandidatesIncludeUntitledAndTransferableMethods(t *testing.T) {
	catalog := append(ManagedCatalog(),
		ManagedSkill{ID: "other", Name: "商品叙事", Origin: "user-installed"},
		ManagedSkill{ID: "script", Name: "创意方法", Description: "Storyboards and voiceover", Origin: "user-installed"},
		ManagedSkill{ID: "off", Name: "视频脚本", Origin: "user-installed"},
	)
	input := ManagedInput{Video: true, Platform: "amazon", Category: "apparel", PeopleAllowed: true}
	got := Candidates(input, map[string]bool{"off": false}, catalog)
	if len(got) != 3 || !hasManaged(got, "ecom-product-shots-ad-creative") || !hasManaged(got, "script") || got[2].ID != "other" {
		t.Fatal("video shortlist included stills or omitted description-only and general methods")
	}
}

func TestRenderSelectedUsesOnlyApprovedMethodsInOrder(t *testing.T) {
	var rendered []string
	render := func(s string) string {
		rendered = append(rendered, s)
		return "[" + s + "]"
	}
	if calls, block := RenderSelected(nil, render); len(calls) != 0 || block != "" || len(rendered) != 0 {
		t.Fatal("empty decision must not inject instructions")
	}
	selected := []ManagedSkill{
		{ID: "id-b", Name: "name-b", Version: "version-b", ContentHash: "hash-b", SourceURL: "source-b", ImageRule: "rule-b", Instructions: "body-b"},
		{ID: "id-a", Instructions: "body-a", Priority: 100},
	}
	calls, block := RenderSelected(selected, render)
	if len(calls) != 2 || calls[0].ID != "id-b" || calls[0].Name != "name-b" || calls[0].ImageRule != "rule-b" || calls[1].ID != "id-a" {
		t.Fatalf("lost invocation data or order: %v", calls)
	}
	if strings.Join(rendered, ",") != "body-b,body-a" || !strings.HasSuffix(block, "[body-b]\n\n[body-a]") {
		t.Fatal("unexpected task bodies or render order")
	}
	for _, private := range []string{"id-b", "name-b", "version-b", "hash-b", "source-b", "匹配依据"} {
		if strings.Contains(block, private) {
			t.Fatalf("appended internal metadata: %s", private)
		}
	}
}
