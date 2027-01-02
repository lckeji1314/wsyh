package app

import (
	"errors"
	"fmt"
	"slices"
	"strings"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/skills"
)

// 目录和任务记录只保存文件来源。依赖包即使也有 SKILL.md，选章时仍能按包和原版本定位。
type dramaSkillSource struct {
	SkillID   string `json:"skillId"`
	VersionID string `json:"versionId"`
	Path      string `json:"path"`
	SHA256    string `json:"sha256,omitempty"`
}

func (source dramaSkillSource) key(root string) string {
	if source.SkillID == root {
		return source.Path
	}
	// 双斜线不会出现在已规范化的包内路径中，此标识只用于目录，不能作为实际读取路径。
	return source.SkillID + "//" + source.Path
}

type dramaWritingSkill struct {
	production.WritingSkill
	sources  []dramaSkillSource
	sections []int
	warnings []string
}

func (skill *dramaWritingSkill) record(input map[string]any, mode string) {
	if skill == nil || len(skill.sources) == 0 {
		return
	}
	meta, ok := input["metadata"].(map[string]any)
	if !ok {
		return
	}
	var ids []string
	var versions []map[string]string
	for _, file := range skill.sources {
		if !slices.Contains(ids, file.SkillID) {
			ids = append(ids, file.SkillID)
			versions = append(versions, map[string]string{"skillId": file.SkillID, "versionId": file.VersionID})
		}
	}
	meta["skillIds"], meta["skillVersions"], meta["skillFiles"] = ids, versions, skill.sources
	if len(skill.sections) != 0 {
		mode = "sections"
		meta["skillSections"] = skill.sections
	}
	if len(skill.warnings) > 0 {
		meta["skillWarnings"] = skill.warnings
	}
	meta["skillReadMode"] = mode
}

// 恢复时复核依赖授权。版本只从已保存的工序快照取得，模型仅能返回章节序号。
func (r *dramaRun) restoreSkillSections(reading *dramaSkillReading, ids []int) (*dramaWritingSkill, error) {
	domain, userID := r.s.skillDomain(), r.project.UserID
	root := strings.TrimSpace(reading.Ref.SkillID)
	files, err := domain.OpenWritingSkill(userID, root, reading.VersionID)
	if err != nil {
		return nil, fmt.Errorf("选章后的技能版本不可用，请重新执行此步骤：%w", err)
	}
	readers := map[string]*skills.WritingSkillReader{root: files}
	paths := make(map[string]dramaSkillSource, len(reading.Sources))
	var dependencies []string
	for _, source := range reading.Sources {
		key := source.key(root)
		if _, exists := paths[key]; exists || source.VersionID == "" || source.SkillID == "" {
			return nil, errors.New("技能章节文件索引无效，请重新执行此步骤")
		}
		paths[key] = source
		if source.SkillID != root && !slices.Contains(dependencies, source.SkillID) {
			dependencies = append(dependencies, source.SkillID)
		}
	}
	if len(dependencies) > 0 {
		catalog, err := r.s.repo.AgentSkillCatalogRowsByIDs(userID, dependencies)
		if err != nil {
			return nil, err
		}
		if len(catalog) != len(dependencies) {
			return nil, errors.New("依赖技能已不可用，请重新执行此步骤")
		}
		for _, entry := range catalog {
			if entry.PurchaseRequired {
				return nil, kernel.SkillPurchaseRequired()
			}
			if entry.Status != model.SkillStatusEnabled || (!entry.Added && entry.OwnerID != userID) || skills.NormalizeSkillAgentMode(entry.AgentMode) != model.UserSkillAgentModeAuto {
				return nil, errors.New("依赖技能已不允许自动引用，请重新执行此步骤")
			}
		}
	}

	selected := &dramaWritingSkill{
		WritingSkill: production.WritingSkill{Name: reading.Ref.SkillName, Path: reading.Ref.Path, VersionID: reading.VersionID},
		warnings:     reading.Warnings,
	}
	content, err := readDramaSkillSections(reading.Index, ids, func(key string) (string, error) {
		source, ok := paths[key]
		if len(reading.Sources) == 0 {
			// 历史单包选章任务只保存了根版本和目录。
			source = dramaSkillSource{SkillID: root, VersionID: files.VersionID, Path: key}
		} else if !ok {
			return "", errors.New("所选章节不属于已索引的技能文件")
		}
		reader := readers[source.SkillID]
		if reader == nil {
			dep, err := domain.OpenWritingSkill(userID, source.SkillID, source.VersionID)
			if err != nil {
				return "", err
			}
			readers[source.SkillID], reader = dep, dep
		}
		if reader.VersionID != source.VersionID {
			return "", errors.New("技能章节版本不一致，请重新执行此步骤")
		}
		selected.sources = append(selected.sources, source)
		return reader.ReadText(source.Path)
	})
	if err != nil {
		return nil, fmt.Errorf("读取所选技能章节失败：%w", err)
	}
	selected.Content = content
	slices.Sort(ids)
	selected.sections = slices.Compact(ids)
	return selected, nil
}
