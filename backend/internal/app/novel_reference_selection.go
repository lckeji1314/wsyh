package app

import (
	"strings"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func novelReferenceUseLabel(mode string) string {
	return map[string]string{"method": "借鉴写法", "style": "学习文风", "rhythm": "借鉴节奏", "structure": "结构对位", "character": "人物功能"}[mode]
}

// This projection is shared by prompting and the transaction snapshot check.
func novelReferenceFieldsForUse(entry *model.NovelReferenceEntry, mode, targetKind string) (map[string]string, error) {
	keys := []string{}
	switch mode {
	case "method", "style":
		if entry.Kind != mode {
			return nil, BadAuthRequest("参考条目与引用用途不匹配")
		}
		for _, field := range novelReferenceSchema(mode).Fields {
			keys = append(keys, field.Key)
		}
	case "rhythm":
		if entry.Kind != "chapter" && entry.Kind != "unit" && entry.Kind != "volume" && entry.Kind != "book" {
			return nil, BadAuthRequest("请选择章卡或结构条目借鉴节奏")
		}
		keys = []string{"rhythm"}
	case "structure":
		expected := map[string]string{"outline": "book", "volume": "volume", "unit": "unit", "chapter": "chapter"}[targetKind]
		if expected == "" || entry.Kind != expected {
			return nil, BadAuthRequest("结构来源必须对应当前总纲、卷、单元或章的层级")
		}
		keys = []string{"structure"}
	case "character":
		if entry.Kind != "characters" {
			return nil, BadAuthRequest("人物功能引用需要已核对的人物功能谱")
		}
		keys = []string{"functions"}
	default:
		return nil, BadAuthRequest("参考引用用途无效")
	}
	fields := map[string]string{}
	for _, key := range keys {
		if strings.TrimSpace(entry.Fields[key]) == "" {
			return nil, novelPlanConflict("所选条目缺少该用途的字段，请补齐并重新核对")
		}
		fields[key] = entry.Fields[key]
	}
	return fields, nil
}

// Saved drafts may retain stale references while the author edits their own text.
// New selections must resolve; confirmation and generation always recheck all refs.
func validateNovelPlanLearningRefs(repo *repository.Repository, projectID, kind string, refs, previous []model.NovelReferenceRef) error {
	if len(refs) > 20 {
		return BadAuthRequest("一次最多引用 20 个参考条目")
	}
	seen := map[string]bool{}
	structures := 0
	for _, ref := range refs {
		key := ref.EntryID + ":" + ref.Mode
		if seen[key] {
			return BadAuthRequest("参考用途重复")
		}
		seen[key] = true
		if ref.Mode == "structure" {
			structures++
		}
		if structures > 1 {
			return BadAuthRequest("当前规划只能选择一个主要结构来源")
		}
		retained := false
		for _, old := range previous {
			if old == ref {
				retained = true
				break
			}
		}
		if retained {
			continue
		}
		if _, _, err := resolveNovelLearningReferences(repo, projectID, kind, []model.NovelReferenceRef{ref}); err != nil {
			return err
		}
	}
	return nil
}
