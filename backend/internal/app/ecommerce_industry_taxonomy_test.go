package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/ecommercecatalog"
	"yingce/backend/internal/model"
)

func TestIndustryDictionaryInstallsOnceAndPreservesAdministratorChoices(t *testing.T) {
	svc, db := knowledgeTestService(t)
	report, err := svc.EnsureIndustryTaxonomyKnowledge()
	if err != nil {
		t.Fatal(err)
	}
	if report.Shipped != 14606 || report.Inserted != 14606 {
		t.Fatalf("incomplete dictionary %+v", report)
	}
	headphones, err := svc.repo.EcommerceKnowledgeEntryByID("industry-taxonomy-el-2-2-7-1")
	if err != nil {
		t.Fatal(err)
	}
	var content struct {
		Attributes []struct{ ID, Name, NameEn string }
	}
	if err := json.Unmarshal([]byte(headphones.ContentJSON), &content); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, attr := range content.Attributes {
		if attr.Name == "降噪技术" && attr.NameEn == "Noise cancellation technology" && strings.HasSuffix(attr.ID, "5449") {
			found = true
		}
	}
	if !found || len(content.Attributes) != 18 || headphones.Version != "2026-08" {
		t.Fatalf("unexpected headphone attributes for %q: %+v", headphones.Version, content.Attributes)
	}
	if err := svc.repo.ReviewEcommerceKnowledgeEntry("industry-taxonomy-hg-11-7-29", "rejected"); err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.SetEcommerceKnowledgeSourceStatus(industryTaxonomySourceID, "disabled"); err != nil {
		t.Fatal(err)
	}
	again, err := svc.EnsureIndustryTaxonomyKnowledge()
	if err != nil || !again.AlreadyInstalled || again.Inserted != 0 {
		t.Fatalf("repeat initialization %+v %v", again, err)
	}
	var count int64
	if err := db.Model(&model.EcommerceKnowledgeEntry{}).Where("source_id = ?", industryTaxonomySourceID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 14606 {
		t.Fatal(count)
	}
	entry, err := svc.repo.EcommerceKnowledgeEntryByID("industry-taxonomy-hg-11-7-29")
	if err != nil || entry.ReviewStatus != "rejected" {
		t.Fatalf("review lost: %+v %v", entry, err)
	}
	_, total, err := svc.repo.EcommerceKnowledgeEntryPage("Headphones", "approved", 1, 5)
	if err != nil || total == 0 {
		t.Fatalf("English lookup lost after consolidation: %d %v", total, err)
	}
	source, err := svc.repo.EcommerceKnowledgeSource(industryTaxonomySourceID)
	if err != nil || source.Status != "disabled" {
		t.Fatalf("source status lost: %+v %v", source, err)
	}
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	page, err := svc.EcommerceIndustryCategories(admin, "", "", 1, 50)
	if err != nil || page["total"] != 26 {
		t.Fatalf("root browser: %+v %v", page, err)
	}
}

func TestIndustryDictionaryReplacesWithdrawnReleaseAndMergesEnglishIndex(t *testing.T) {
	svc, db := knowledgeTestService(t)
	const oldCommit = "2ea72664167d1aeccbf32104af81c4aad081a40a"
	const stableCommit = "2e9aa2e9b882383952c63d212add13eb80f46cf9"
	const releaseURL = "https://github.com/Shopify/product-taxonomy/releases/tag/v"
	now := time.Now().UTC()
	sources := []model.EcommerceKnowledgeSource{
		{ID: industryTaxonomySourceID, Name: "Shopify 全行业中英文分类字典", URL: releaseURL + "2026-10", Repository: "Shopify/product-taxonomy", Commit: oldCommit, Version: "2026-10", License: "MIT", LicenseText: ecommercecatalog.LicenseText(), Status: "disabled"},
		{ID: "src-shopify-taxonomy", Name: "Shopify Product Taxonomy", URL: "https://github.com/Shopify/product-taxonomy", Repository: "Shopify/product-taxonomy", Commit: stableCommit, Version: "2e9aa2e9b882:visual-v2:ec6d46a6f580", License: "MIT", LicenseText: ecommercecatalog.LicenseText(), Status: "ready"},
	}
	if err := db.Create(&sources).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.SaveSystemSetting(&model.SystemSetting{Key: industryTaxonomyReceiptKey, ValueJSON: `{"commit":"` + oldCommit + `"}`}); err != nil {
		t.Fatal(err)
	}

	// The withdrawn KB18 used a different digest from the editorial domains.
	previous := func(id, root, path, pathEn string) model.EcommerceKnowledgeEntry {
		body, err := json.Marshal(map[string]string{
			"taxonomyId": id, "parentId": root, "rootId": root, "path": path, "pathEn": pathEn,
			"guidance": "官方分类路径：" + path + "；英文：" + pathEn + "。只用于行业、品类和子品类定位，不证明任何具体商品的参数、功能或图片规则。",
		})
		if err != nil {
			t.Fatal(err)
		}
		key := "industry-taxonomy-" + id
		digest := sha256.Sum256(append([]byte(key), body...))
		return model.EcommerceKnowledgeEntry{
			ID: key, SourceID: industryTaxonomySourceID, KnowledgeDomain: "KB18", KnowledgeType: "category_taxonomy",
			Title: path, ContentJSON: string(body), Category: "taxonomy", PlatformsJSON: "[]", LanguagesJSON: "[]", RegionsJSON: "[]", TagsJSON: "[]",
			SourceURL: releaseURL + "2026-10", SourceCommit: oldCommit, License: "MIT", Version: "2026-10", TrustLevel: "official_taxonomy",
			ReviewStatus: "approved", DedupHash: hex.EncodeToString(digest[:]), VerifiedAt: &now,
		}
	}
	beverages := previous("fb-1", "fb", "食品和饮料 > 饮料", "Food & Beverages > Beverages")
	beverages.ReviewStatus = "rejected"
	scoped := previous("fb-2", "fb", "食品和饮料 > 食品", "Food & Beverages > Food Items")
	scoped.ImageTypesJSON = `["detail"]`
	removed := previous("gc-1", "gc", "礼品卡 > 开环礼品卡", "Gift Cards > Open-Loop Gift Cards")
	edited := previous("gc-2", "gc", "礼品卡 > 闭环礼品卡", "Gift Cards > Closed-Loop Gift Cards")
	edited.ContentJSON = `{"guidance":"管理员改写的礼品卡说明"}`
	// This row was shipped separately in the old English snapshot.
	english := model.EcommerceKnowledgeEntry{
		ID: "ek-dd69366c0d06e82765a92de3", SourceID: "src-shopify-taxonomy", Title: "Gift Cards",
		KnowledgeType: "product_knowledge", Category: "taxonomy", PlatformsJSON: "[]", LanguagesJSON: "[]", TagsJSON: "[]",
		ContentJSON: `{"guidance":"Shopify 官方商品分类路径：Gift Cards。该分类仅用于商品归类，不证明具体商品的功能、材质或规格，也不是 Shopify 或其他平台的图片规则。"}`,
		SourceURL:   releaseURL + "2026-08", SourceCommit: stableCommit, License: "MIT", Version: "v2026-08", TrustLevel: "official_taxonomy",
		DedupHash: "4231a78c01c18cba5ce95b47d6187ff2d4fc81b8b5333b712d30841d513dea91", VerifiedAt: &now, ReviewStatus: "approved",
	}
	localEnglish := english
	localEnglish.Title = "Electronics"
	orig := commerceEntry(commerceSourceSpec{Repository: "Shopify/product-taxonomy", Commit: stableCommit}, "categories.en.txt.gz", localEnglish.Title, "product_knowledge", "", "", "Shopify 官方商品分类路径：Electronics。该分类仅用于商品归类，不证明具体商品的功能、材质或规格，也不是 Shopify 或其他平台的图片规则。")
	localEnglish.ID, localEnglish.ContentJSON, localEnglish.DedupHash = orig.ID, orig.ContentJSON, orig.DedupHash
	localEnglish.Category = "editorial"
	// The withdrawn second-level node also had a KB19 entry.
	node := ecommercecatalog.Node{ID: "gc-1", RootID: "gc", ParentID: "gc", Name: "开环礼品卡", Path: removed.Title, PathEn: "Gift Cards > Open-Loop Gift Cards"}
	match := ecommercecatalog.Method(node)
	method, err := json.Marshal(map[string]string{
		"guidance": ecommercecatalog.Context(match), "skillId": "ecom-industry-gc",
		"taxonomyId": "gc-1", "methodScope": "inherited", "methodAncestorId": "gc",
	})
	if err != nil {
		t.Fatal(err)
	}
	branch := model.EcommerceKnowledgeEntry{
		ID: "kb19-industry-gc-1", SourceID: "meiye-kb19", KnowledgeDomain: "KB19", KnowledgeType: "industry_method",
		Title: node.Path + " · 子品类创作路由", ContentJSON: string(method), Category: "digital",
		PlatformsJSON: "[]", LanguagesJSON: "[]", RegionsJSON: "[]", TagsJSON: "[]", ReviewStatus: "approved",
		SourceURL: "builtin://meiyeai/industry-methods/gc-1", Version: "kb19-v1-20261101", License: "MeiYeAI Original", TrustLevel: "first_party",
	}
	branch.DedupHash = ecommerceKnowledgeContentHash(branch)
	if err := db.Create(&[]model.EcommerceKnowledgeEntry{beverages, removed, edited, english, branch, scoped, localEnglish}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.EnsureBundledEcommerceKnowledge(); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.EnsureBuiltinEcommerceKnowledge(); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.EnsureIndustryTaxonomyKnowledge(); err != nil {
		t.Fatal(err)
	}
	if report, err := svc.EnsureIndustryTaxonomyKnowledge(); err != nil || !report.AlreadyInstalled || report.Inserted != 0 {
		t.Fatalf("repeat migration: %+v %v", report, err)
	}
	source, err := svc.repo.EcommerceKnowledgeSource(industryTaxonomySourceID)
	if err != nil || source.Status != "disabled" || source.Commit != stableCommit {
		t.Fatalf("dictionary source after migration: %+v %v", source, err)
	}
	row, err := svc.repo.EcommerceKnowledgeEntryByID(beverages.ID)
	if err != nil || row.Title != "饮食/烟酒 > 饮料/饮品" || !strings.Contains(row.ContentJSON, "Food, Beverages") || row.SourceCommit != stableCommit || row.ReviewStatus != "rejected" {
		t.Fatalf("retained category after migration: %+v %v", row, err)
	}
	if row, err := svc.repo.EcommerceKnowledgeEntryByID(edited.ID); err != nil || row.ContentJSON != edited.ContentJSON {
		t.Fatalf("administrator edit lost: %+v %v", row, err)
	}
	var count int64
	if err := db.Model(&model.EcommerceKnowledgeEntry{}).Where("id IN ?", []string{removed.ID, english.ID, branch.ID}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("retired or duplicate rows left: %d %v", count, err)
	}
	if row, err := svc.repo.EcommerceKnowledgeEntryByID(scoped.ID); err != nil || row.ImageTypesJSON != scoped.ImageTypesJSON || row.ContentJSON != scoped.ContentJSON {
		t.Fatalf("custom scope lost: %v", err)
	}
	if row, err := svc.repo.EcommerceKnowledgeEntryByID(localEnglish.ID); err != nil || row.Category != localEnglish.Category {
		t.Fatalf("edited English row lost: %v", err)
	}
	// One current ID has a manually scoped, older version and is intentionally preserved.
	if count, err := svc.repo.EcommerceKnowledgeSourceEntryCount(industryTaxonomySourceID, stableCommit); err != nil || count != 14605 {
		t.Fatalf("incomplete current index: %d %v", count, err)
	}
}
