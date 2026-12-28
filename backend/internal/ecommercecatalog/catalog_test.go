package ecommercecatalog

import (
	"slices"
	"strings"
	"testing"
)

func TestCompleteHierarchyHasBilingualPathsAndAnApplicableMethod(t *testing.T) {
	meta := Metadata()
	all := All()
	if meta.Version != "2026-08" || meta.Nodes != 14606 || len(all) != meta.Nodes || meta.Roots != 26 || meta.Leaves != 11942 || meta.Level2 != 218 {
		t.Fatalf("incomplete catalog: %+v", meta)
	}
	roots, leaves := 0, 0
	for _, node := range all {
		if node.Name == "" || node.NameEn == "" || node.Path == "" || node.PathEn == "" {
			t.Fatal("translation/path missing", node.ID)
		}
		if node.ParentID == "" {
			roots++
		} else if p, ok := Lookup(node.ParentID); !ok || p.Depth+1 != node.Depth || p.RootID != node.RootID {
			t.Fatal("broken ancestry", node.ID)
		}
		if node.Children == 0 {
			leaves++
		}
		m := Method(node)
		if m.Playbook.ID == "" || m.Playbook.Scene == "" || m.Playbook.Focus == "" || m.Playbook.Typography == "" || m.Playbook.Story == "" {
			t.Fatal("unrouted category", node.ID)
		}
	}
	if roots != meta.Roots || leaves != meta.Leaves || len(LevelTwo()) != meta.Level2 {
		t.Fatal("hierarchy counts drifted", roots, leaves)
	}
}

func TestStableTaxonomyKeepsBilingualCategoryAttributes(t *testing.T) {
	ids := map[string]bool{}
	labels := map[Attribute]bool{}
	withAttributes, links := 0, 0
	for _, node := range All() {
		if len(node.Attributes) != 0 {
			withAttributes++
		}
		links += len(node.Attributes)
		for _, field := range node.Attributes {
			if field.ID == "" || field.Name == "" || field.NameEn == "" {
				t.Fatal("incomplete attribute", node.ID, field)
			}
			ids[field.ID] = true
			labels[field] = true
		}
	}
	if withAttributes != 14454 || links != 93007 || len(ids) != 8195 || len(labels) != 8500 {
		t.Fatal("attribute coverage drifted", withAttributes, links, len(ids), len(labels))
	}
	// Shopify extends base fields with category-specific names under the same ID.
	n, ok := Lookup("ap-2-3-2")
	if !ok || !slices.Contains(n.Attributes, Attribute{"50", "配件尺寸", "Accessory size"}) ||
		!slices.Contains(n.Attributes, Attribute{"50", "狗尿布尺寸", "Dog diaper size"}) {
		t.Fatal("extended attribute lost", n.Attributes)
	}
	n.Attributes[0] = Attribute{}
	rows, total := Browse("", n.ID, 1, 1)
	if total != 1 || len(rows) != 1 || len(rows[0].Node.Attributes) == 0 || rows[0].Node.Attributes[0].ID == "" {
		t.Fatal("lookup changed the shared category index")
	}
	if _, ok := Lookup("gc-1"); ok {
		t.Fatal("withdrawn category still present")
	}
}

func TestProductMatchingDistinguishesIndustriesAndSubcategories(t *testing.T) {
	for _, tc := range []struct{ name, root, group string }{
		{"白色智能马桶", "ha", "bathroom"}, {"玻璃精华液", "hb", "beauty"}, {"清透洗面奶", "hb", "beauty"},
		{"智能家电", "hg", "appliance"}, {"智能扫地机器人", "hg", "appliance"},
		{"便携榨汁机", "hg", "appliance"}, {"实验室搅拌机", "bi", "industrial"}, {"混凝土搅拌机", "bi", "industrial"}, {"面包", "fb", "food"}, {"宠物牙刷", "ap", "pet"}, {"牙刷", "hb", "health"}, {"轮胎", "vp", "automotive"}, {"软件", "so", "software"}, {"汽车维修服务", "se", "service"}, {"办公文具", "os", "office"}, {"连衣裙", "aa", "apparel"},
	} {
		m := Resolve(tc.name)
		if m.Node.RootID != tc.root || m.Group != tc.group {
			t.Errorf("%s routed to %s/%s (%s)", tc.name, m.Node.RootID, m.Group, m.Node.Path)
		}
	}
	for alias, id := range aliases {
		if _, ok := Lookup(id); !ok {
			t.Errorf("alias %s points at missing %s", alias, id)
		}
	}
	unknown := Resolve("unmatched-xyz-000")
	if unknown.Confidence != "unclassified" {
		t.Fatal("unknown product forced into a category", unknown)
	}
}

func TestLocalProductTermsUseStableIDsAndKeepTheirSubjects(t *testing.T) {
	for _, tc := range []struct{ term, id, official string }{
		{"保温杯", "hg-11-3-10", "保温瓶"},
		{"Insulated Cups", "hg-11-3-10", "保温瓶"},
		{"全自动猫砂盆", "ap-2-2-4-3", "猫砂盆"},
		{"入耳式耳机清洁笔", "el-2-1-2-6", "耳机清洁套装"},
		{"空调出风口手机支架", "el-4-8-4-9", "手机车载支架"},
		{"开环礼品卡", "gc", "礼品卡"},
		{"闭环礼品卡", "gc", "礼品卡"},
	} {
		m := Resolve(tc.term)
		if m.Confidence != "local_term" || m.Node.ID != tc.id || m.Node.Name != tc.official || m.Subject() != tc.term {
			t.Errorf("%q resolved to %q (%s, %s), subject %q", tc.term, m.Node.Name, m.Node.ID, m.Confidence, m.Subject())
		}
		if !strings.Contains(Context(m), tc.term) {
			t.Errorf("planning lost the original product term %q", tc.term)
		}
	}
	if m := ResolveProduct("家居", "保温杯"); m.Node.ID != "hg-11-3-10" || m.Subject() != "保温杯" {
		t.Errorf("could not refine home product: %s %q", m.Node.ID, m.Subject())
	}
}

func TestLocalProductTermsRespectStableNamesAndExplicitScope(t *testing.T) {
	for _, term := range []string{"蛋糕", "Cakes"} {
		if m := Resolve(term); m.Node.ID != "fb-2-1-4-1" || m.Confidence == "local_term" {
			t.Errorf("pet treat displaced official food category for %q: %s", term, m.Node.ID)
		}
	}
	for _, tc := range []struct{ category, name, expected string }{
		{"食品", "蛋糕", "fb-2-1-4-1"},
		{"食品", "保温杯", "fb"},
		{"el-2-2-7-1", "全自动猫砂盆", "el-2-2-7-1"},
	} {
		if m := ResolveProduct(tc.category, tc.name); m.Node.ID != tc.expected {
			t.Errorf("%q / %q resolved to %s, want %s", tc.category, tc.name, m.Node.ID, tc.expected)
		}
	}
	for term, id := range map[string]string{"收纳盒": "hb-3-14-7-5-3", "一字拖": "aa-8-11-2"} {
		if m := Resolve(term); m.Node.ID == id {
			t.Errorf("ambiguous product %q forced into %s", term, m.Node.Path)
		}
	}
}

func TestBrowseLocalTermsUsesStableParentsAndPages(t *testing.T) {
	for _, query := range []string{"保温杯", "INSULATED CUPS"} {
		rows, total := Browse("hg", query, 1, 10)
		if total != 1 || len(rows) != 1 || rows[0].Node.ID != "hg-11-3-10" || rows[0].Node.Name != "保温瓶" {
			t.Fatalf("query %q in home: %d hits, rows=%v", query, total, rows)
		}
		if _, n := Browse("ap", query, 1, 10); n != 0 {
			t.Errorf("query %q leaked into pets", query)
		}
	}
	// Multiple mount styles can share one official category and page slot.
	rows, total := Browse("el", "手机支架", 1, 100)
	if total < 2 || len(rows) != total {
		t.Fatalf("unexpected phone mount results: %d/%d", len(rows), total)
	}
	seen := map[string]bool{}
	for i, row := range rows {
		id := row.Node.ID
		if _, ok := Lookup(id); !ok || seen[id] || row.Node.RootID != "el" {
			t.Fatalf("unstable or duplicate ID %q", id)
		}
		seen[id] = true
		page, n := Browse("el", "手机支架", i+1, 1)
		if n != total || len(page) != 1 || page[0].Node.ID != id {
			t.Fatalf("unstable page %d for %s", i+1, id)
		}
	}
	if !seen["el-4-8-4-9"] {
		t.Error("missing combined car mount entry")
	}
}

func TestLocalTermsStaySeparateFromOfficialNodes(t *testing.T) {
	load()
	destinations := map[string]bool{}
	labels := 0
	for key, list := range localTerms {
		for _, term := range list {
			if key == "" || normalize(term.label) != key {
				t.Fatal("missing bilingual label", term.category)
			}
			if _, ok := byID[term.category]; !ok {
				t.Fatal("unresolved stable category", term.category)
			}
			destinations[term.category] = true
			labels++
		}
	}
	if labels != 2*49686 || len(destinations) != 8019 || len(byID) != 14606 {
		t.Fatal(labels, len(destinations), len(byID))
	}
	for _, product := range []struct{ cat, name, id string }{
		{"宠物用品", "蛋糕", "ap-2-47-5-1"},
		{"数码", "入耳式耳机清洁笔", "el-2-1-2-6"},
		{"", "不锈钢保温杯", "hg-11-3-10"},
		{"", "Insulated Cups", "hg-11-3-10"},
	} {
		m := ResolveProduct(product.cat, product.name)
		if m.Node.ID != product.id || m.Confidence != "local_term" {
			t.Errorf("%s/%s: %s (%s)", product.cat, product.name, m.Node.ID, m.Confidence)
		}
	}
	// Reject the whole ambiguous name, without falling through to an unrelated toy.
	if m := Resolve("厢式载货三轮车"); m.Confidence == "local_term" || m.Node.RootID == "tg" {
		t.Errorf("ambiguous cargo vehicle became %s (%s)", m.Subject(), m.Node.ID)
	}
	if m := ResolveProduct("咖啡豆", "咖啡粉"); m.Subject() != "咖啡豆" {
		t.Errorf("chosen local category replaced with %s", m.Subject())
	}
	if m := Resolve("保温杯盖"); m.Subject() == "保温杯" {
		t.Fatal("accessory treated as the main product")
	}
	if m := ResolveProduct("宠物用品", "蓝牙耳机"); m.Node.ID != "ap-2" {
		t.Fatalf("category overridden by unrelated name: %s", m.Node.ID)
	}
	if rows, n := Browse("", "蛋糕", 1, 10); n < 2 || rows[0].Node.ID != "fb-2-1-4-1" {
		t.Fatal("exact stable match should come first", n)
	}
}
