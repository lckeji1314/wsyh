package app

import (
	"encoding/json"
	"strings"

	"yingce/backend/internal/ecommercecatalog"
	"yingce/backend/internal/ecommerceskills"
	"yingce/backend/internal/model"
)

func ecommerceManagedSkillKnowledge() []model.EcommerceKnowledgeEntry {
	var entries []model.EcommerceKnowledgeEntry
	for _, skill := range ecommerceskills.ManagedCatalog() {
		category := "general"
		if len(skill.Categories) == 1 {
			category = skill.Categories[0]
		}
		tags, _ := json.Marshal(append(append([]string{}, skill.Terms...), skill.Name, skill.ID))
		platforms, _ := json.Marshal(skill.Platforms)
		for _, part := range []struct{ domain, title, kind, guidance string }{
			{"KB15", "执行方法", "skill_method", skill.Method},
			{"KB16", "图片执行", "prompt_pattern", skill.ImageRule},
			{"KB17", "交付核对", "quality_rule", skill.Review},
		} {
			content, _ := json.Marshal(map[string]string{"guidance": part.guidance, "skillId": skill.ID, "sourceCommit": skill.SourceCommit, "scope": "reviewed creative method; not SKU facts or current platform policy"})
			entries = append(entries, model.EcommerceKnowledgeEntry{ID: strings.ToLower(part.domain) + "-" + skill.ID, SourceID: ecommerceBuiltinSourceID(part.domain), KnowledgeDomain: part.domain, KnowledgeType: part.kind, Title: skill.Name + " · " + part.title, ContentJSON: string(content), Category: category, PlatformsJSON: string(platforms), TagsJSON: string(tags), SourceURL: skill.SourceURL + "/blob/" + skill.SourceCommit + "/" + skill.SourcePath, SourceCommit: skill.SourceCommit, Version: strings.ToLower(part.domain) + "-v2-20261125", License: skill.License, TrustLevel: "first_party", ReviewStatus: "approved"})
		}
	}
	return entries
}

func ecommerceKnowledgeSkillEnabled(entry model.EcommerceKnowledgeEntry, policy map[string]bool, req EcommerceCreativeDirectionsRequest) bool {
	var data struct {
		SkillID string `json:"skillId"`
	}
	if json.Unmarshal([]byte(entry.ContentJSON), &data) != nil || data.SkillID == "" {
		return true
	}
	enabled, exists := policy[data.SkillID]
	if exists && !enabled {
		return false
	}
	if entry.KnowledgeDomain == "KB19" && strings.HasPrefix(data.SkillID, "ecom-industry-") {
		return data.SkillID == "ecom-industry-"+ecommercecatalog.ResolveProduct(req.Category, req.ProductName).Node.RootID
	}
	// KB15–17 是受管技能的知识库副本。只在模型选中后通过技能目录加载，
	// 避免普通知识检索在空选时仍将技能方法、图片约束或验收规则写入策划。
	return false
}
