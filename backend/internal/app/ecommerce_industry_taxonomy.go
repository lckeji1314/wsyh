package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"yingce/backend/internal/ecommercecatalog"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const industryTaxonomySourceID = "meiye-industry-taxonomy"
const industryTaxonomyReceiptKey = "ecommerce_industry_taxonomy_receipt"

type IndustryTaxonomyReport struct {
	Shipped          int   `json:"shipped"`
	Inserted         int64 `json:"inserted"`
	Updated          int64 `json:"updated"`
	Removed          int64 `json:"removed"`
	Preserved        int64 `json:"preserved"`
	AlreadyInstalled bool  `json:"alreadyInstalled"`
}

const (
	withdrawnTaxonomyCommit = "2ea72664167d1aeccbf32104af81c4aad081a40a"
	legacyEnglishSource     = "src-shopify-taxonomy"
	legacyEnglishCommit     = "2e9aa2e9b882383952c63d212add13eb80f46cf9"
)

// The old KB18 digest covered the original ID and JSON, not the title or origin.
func unchangedWithdrawnCategory(row model.EcommerceKnowledgeEntry) bool {
	if row.SourceCommit != withdrawnTaxonomyCommit || row.Version != "2026-10" || row.SourceURL != "https://github.com/Shopify/product-taxonomy/releases/tag/v2026-10" || row.License != "MIT" || row.TrustLevel != "official_taxonomy" ||
		row.KnowledgeType != "category_taxonomy" || row.KnowledgeDomain != "KB18" || row.Category != "taxonomy" ||
		row.PlatformsJSON != "[]" || row.LanguagesJSON != "[]" || row.RegionsJSON != "[]" || row.TagsJSON != "[]" {
		return false
	}
	var content struct{ TaxonomyID, Path string }
	if json.Unmarshal([]byte(row.ContentJSON), &content) != nil || content.TaxonomyID == "" || row.ID != "industry-taxonomy-"+content.TaxonomyID || row.Title != truncateRunes(content.Path, 240) {
		return false
	}
	sum := sha256.Sum256([]byte(row.ID + row.ContentJSON))
	return row.DedupHash == hex.EncodeToString(sum[:])
}

// A legacy English row is redundant only when its exact path still has
// a bilingual equivalent. Recreate its public source identity before removal.
func duplicateEnglishCategory(row model.EcommerceKnowledgeEntry, paths map[string]bool) bool {
	if !paths[row.Title] || row.SourceCommit != legacyEnglishCommit || row.Version != "v2026-08" || row.SourceURL != "https://github.com/Shopify/product-taxonomy/releases/tag/v2026-08" ||
		row.License != "MIT" || row.TrustLevel != "official_taxonomy" || row.KnowledgeType != "product_knowledge" || row.KnowledgeDomain != "" ||
		row.PlatformsJSON != "[]" || row.LanguagesJSON != "[]" || row.TagsJSON != "[]" || row.RegionsJSON != "" {
		return false
	}
	// Match the former English importer's grouping, including its default.
	root, _, _ := strings.Cut(row.Title, " > ")
	category := map[string]string{"Electronics": "tech", "Health & Beauty": "beauty", "Baby & Toddler": "maternal", "Apparel & Accessories": "apparel", "Furniture": "home", "Home & Garden": "home", "Food, Beverages & Tobacco": "food"}[root]
	if category == "" {
		category = "taxonomy"
	}
	if row.Category != category {
		return false
	}
	spec := commerceSourceSpec{Repository: "Shopify/product-taxonomy", Commit: legacyEnglishCommit}
	original := commerceEntry(spec, "categories.en.txt.gz", row.Title, "product_knowledge", "", "", "Shopify 官方商品分类路径："+row.Title+"。该分类仅用于商品归类，不证明具体商品的功能、材质或规格，也不是 Shopify 或其他平台的图片规则。")
	return row.ID == original.ID && row.DedupHash == original.DedupHash && row.ContentJSON == original.ContentJSON
}

func retiredGiftCardMethod(row model.EcommerceKnowledgeEntry) bool {
	return (row.ID == "kb19-industry-gc-1" || row.ID == "kb19-industry-gc-2") && row.KnowledgeDomain == "KB19" && row.Version == "kb19-v1-20261101" &&
		row.SourceURL == "builtin://meiyeai/industry-methods/"+strings.TrimPrefix(row.ID, "kb19-industry-") &&
		row.License == "MeiYeAI Original" && row.SourceCommit == "" && row.DedupHash == ecommerceKnowledgeContentHash(row)
}

// Lock and compare one bounded batch at a time. Never infer that an unknown
// release, an edited row or a rejected entry can be deleted by ID alone.
func reconcileIndustryRows(tx *repository.Repository, current map[string]model.EcommerceKnowledgeEntry, paths map[string]bool, report *IndustryTaxonomyReport) error {
	for _, source := range []string{industryTaxonomySourceID, legacyEnglishSource, ecommerceBuiltinSourceID("KB19")} {
		ids, err := tx.EcommerceTaxonomyIDs(source)
		if err != nil {
			return err
		}
		slices.Sort(ids)
		for batch := range slices.Chunk(ids, 400) {
			rows, err := tx.EcommerceKnowledgeBatchForUpdate(batch)
			if err != nil {
				return err
			}
			var remove []string
			var update []model.EcommerceKnowledgeEntry
			for _, row := range rows {
				if row.SourceID != source {
					return fmt.Errorf("知识条目来源已变更：%s", row.ID)
				}
				if row.ApplicabilityJSON != "" || row.ExclusionsJSON != "" || row.RelatedCasesJSON != "" || row.RelatedQualityRulesJSON != "" || row.StylesJSON != "" || row.ImageTypesJSON != "" {
					if _, keep := current[row.ID]; keep && source == industryTaxonomySourceID {
						report.Preserved++
					}
					continue
				}
				switch source {
				case industryTaxonomySourceID:
					next, keep := current[row.ID]
					if !unchangedWithdrawnCategory(row) {
						if keep && row.SourceCommit != next.SourceCommit {
							report.Preserved++
						}
						continue
					}
					if keep {
						update = append(update, next)
						continue
					}
				case legacyEnglishSource:
					if !duplicateEnglishCategory(row, paths) {
						continue
					}
				default:
					if !retiredGiftCardMethod(row) {
						continue
					}
				}
				if row.ReviewStatus == "approved" && row.ValidUntil == nil {
					remove = append(remove, row.ID)
				}
			}
			if err := tx.ReplaceLockedEcommerceTaxonomy(update); err != nil {
				return err
			}
			if err := tx.DeleteLockedEcommerceKnowledge(source, remove); err != nil {
				return err
			}
			report.Updated += int64(len(update))
			report.Removed += int64(len(remove))
		}
	}
	return tx.RetireEmptyEcommerceSource(legacyEnglishSource, legacyEnglishCommit)
}

// The receipt is committed only after both the bilingual index and cleanup.
func (s *Service) EnsureIndustryTaxonomyKnowledge() (*IndustryTaxonomyReport, error) {
	meta := ecommercecatalog.Metadata()
	report := &IndustryTaxonomyReport{Shipped: meta.Nodes}
	receipt, _ := json.Marshal(map[string]string{"commit": meta.Commit, "format": "bilingual-attributes-v1"})
	installed := func(repo *repository.Repository) (bool, error) {
		row, err := repo.SystemSettingOptional(industryTaxonomyReceiptKey)
		return row != nil && row.ValueJSON == string(receipt), err
	}
	if ready, err := installed(s.repo); err != nil {
		return nil, err
	} else if ready {
		report.AlreadyInstalled = true
		return report, nil
	}
	now := time.Now().UTC()
	entries := make([]model.EcommerceKnowledgeEntry, 0, meta.Nodes)
	current := make(map[string]model.EcommerceKnowledgeEntry, meta.Nodes)
	paths := make(map[string]bool, meta.Nodes)
	for _, node := range ecommercecatalog.All() {
		guidance := "官方分类路径：" + node.Path + "；英文：" + node.PathEn + "。只用于品类定位。"
		if len(node.Attributes) > 0 {
			fields := make([]string, 0, len(node.Attributes))
			for _, attribute := range node.Attributes {
				fields = append(fields, attribute.Name)
			}
			guidance += "以下是待核对的属性名，不能推断本款具有相关功能或规格，数值和结论仅采用已证实资料：" + strings.Join(fields, "、")
		}
		paths[node.PathEn] = true
		content, _ := json.Marshal(map[string]any{"taxonomyId": node.ID, "parentId": node.ParentID, "rootId": node.RootID, "path": node.Path, "pathEn": node.PathEn, "attributes": node.Attributes, "guidance": guidance})
		node.Path = truncateRunes(node.Path, 240)
		id := "industry-taxonomy-" + node.ID
		sum := sha256.Sum256([]byte(id + string(content)))
		entries = append(entries, model.EcommerceKnowledgeEntry{ID: id, SourceID: industryTaxonomySourceID, KnowledgeDomain: "KB18", KnowledgeType: "category_taxonomy", Title: node.Path, ContentJSON: string(content), Category: "taxonomy", PlatformsJSON: "[]", LanguagesJSON: "[]", RegionsJSON: "[]", TagsJSON: "[]", SourceURL: meta.URL, SourceCommit: meta.Commit, License: "MIT", Version: meta.Version, TrustLevel: "official_taxonomy", ReviewStatus: "approved", DedupHash: hex.EncodeToString(sum[:]), VerifiedAt: &now, CreatedAt: now, UpdatedAt: now})
		current[id] = entries[len(entries)-1]
	}
	if len(current) != meta.Nodes || meta.Nodes == 0 {
		return nil, fmt.Errorf("行业字典与清单不符：%d / %d", len(current), meta.Nodes)
	}
	err := s.repo.Transaction(func(tx *repository.Repository) error {
		if ready, err := installed(tx); err != nil {
			return err
		} else if ready {
			report.AlreadyInstalled = true
			return nil
		}
		source := &model.EcommerceKnowledgeSource{
			ID: industryTaxonomySourceID, Name: "Shopify 全行业中英文分类字典", Status: "ready",
			URL: meta.URL, Repository: "Shopify/product-taxonomy", Commit: meta.Commit, License: meta.License,
			LicenseText: ecommercecatalog.LicenseText(), Version: meta.Version, LastSyncedAt: &now,
		}
		if err := tx.UpsertEcommerceTaxonomySource(source); err != nil {
			return err
		}
		if err := reconcileIndustryRows(tx, current, paths, report); err != nil {
			return err
		}
		inserted, err := tx.InsertEcommerceKnowledgeEntries(entries)
		if err != nil {
			return err
		}
		report.Inserted = inserted
		ids, err := tx.EcommerceTaxonomyIDs(industryTaxonomySourceID)
		if err != nil {
			return err
		}
		for _, id := range ids {
			delete(current, id)
		}
		if len(current) != 0 {
			return fmt.Errorf("行业字典入库校验失败，缺少 %d 个分类", len(current))
		}
		return tx.SaveSystemSetting(&model.SystemSetting{Key: industryTaxonomyReceiptKey, ValueJSON: string(receipt)})
	})
	return report, err
}

func industryBranchKnowledge() []model.EcommerceKnowledgeEntry {
	var entries []model.EcommerceKnowledgeEntry
	for _, node := range ecommercecatalog.LevelTwo() {
		match := ecommercecatalog.Method(node)
		content, _ := json.Marshal(map[string]string{"guidance": ecommercecatalog.Context(match), "skillId": "ecom-industry-" + node.RootID, "taxonomyId": node.ID, "methodScope": match.MethodScope, "methodAncestorId": match.MethodAncestorID})
		entries = append(entries, model.EcommerceKnowledgeEntry{ID: "kb19-industry-" + node.ID, SourceID: "meiye-kb19", KnowledgeDomain: "KB19", KnowledgeType: "industry_method", Title: node.Path + " · 子品类创作路由", ContentJSON: string(content), Category: match.Group, PlatformsJSON: "[]", LanguagesJSON: "[]", RegionsJSON: "[]", TagsJSON: "[]", SourceURL: "builtin://meiyeai/industry-methods/" + node.ID, Version: "kb19-v2-20261228", License: "MeiYeAI Original", TrustLevel: "first_party", ReviewStatus: "approved"})
	}
	return entries
}

func (s *Service) EcommerceIndustryCoverage() (map[string]any, error) {
	meta := ecommercecatalog.Metadata()
	count, err := s.repo.EcommerceKnowledgeSourceEntryCount(industryTaxonomySourceID, meta.Commit)
	if err != nil {
		return nil, err
	}
	return map[string]any{"source": meta, "indexedNodes": count, "industryMethods": len(ecommercecatalog.RootPlaybooks), "specializedAncestors": len(ecommercecatalog.FamilyPlaybooks), "coverageBoundary": "分类目录完整覆盖；创作方法按最近祖先继承，不代表所有叶级品类已逐一生成验收"}, nil
}

func (s *Service) EcommerceIndustryCategories(actor *model.User, parent, query string, page, limit int) (map[string]any, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	if len([]rune(query)) > 128 {
		return nil, BadAuthRequest("分类搜索词过长")
	}
	if parent != "" {
		if _, ok := ecommercecatalog.Lookup(parent); !ok {
			return nil, BadAuthRequest("分类不存在")
		}
	}
	if page < 1 {
		page = 1
	}
	if limit < 1 {
		limit = 50
	}
	if limit > 100 {
		limit = 100
	}
	rows, total := ecommercecatalog.Browse(parent, strings.TrimSpace(query), page, limit)
	coverage, err := s.EcommerceIndustryCoverage()
	if err != nil {
		return nil, err
	}
	return map[string]any{"nodes": rows, "total": total, "page": page, "limit": limit, "lineage": ecommercecatalog.Lineage(parent), "coverage": coverage}, nil
}
