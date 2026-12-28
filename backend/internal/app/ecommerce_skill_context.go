package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/ecommercecatalog"
	"yingce/backend/internal/ecommerceskills"
)

const ecommerceManagedIDPrefix = "managed:"

type EcommerceSkillSource struct {
	SkillID   string `json:"skillId"`
	VersionID string `json:"versionId"`
	Path      string `json:"path"`
	SHA256    string `json:"sha256"`
}

type EcommerceSkillContext struct {
	Prompt     string                 `json:"prompt"`
	Provenance []EcommerceSkillSource `json:"provenance"`
	Warnings   []string               `json:"warnings,omitempty"`
}

func (s *Service) enabledEcommerceSkills() ([]EcommerceManagedSkill, error) {
	skills, err := s.ecommerceAvailableSkills()
	if err != nil {
		return nil, err
	}
	policy, err := s.ecommerceManagedSkillPolicy()
	if err != nil {
		return nil, err
	}
	active := skills[:0]
	for _, skill := range skills {
		if enabled, set := policy[skill.ID]; !set || enabled {
			active = append(active, skill)
		}
	}
	return active, nil
}

func (s *Service) EcommerceSkillPrompt(userID string, ids []string) (string, error) {
	result, err := s.PrepareEcommerceSkills(context.Background(), userID, ids)
	if err != nil {
		return "", err
	}
	return result.Prompt, nil
}

// 保留个人技能的只读正文接口。电商项目的自动策划单独从电商目录匹配。
func (s *Service) PrepareEcommerceSkills(ctx context.Context, userID string, ids []string) (*EcommerceSkillContext, error) {
	out := &EcommerceSkillContext{Provenance: []EcommerceSkillSource{}}
	if len(ids) == 0 {
		return out, nil
	}
	if len(ids) > ecommerceMaxSkills {
		return nil, BadAuthRequest("每轮最多选择 8 个 Skills")
	}
	seen := make(map[string]bool)
	req := SkillContextRequest{Profile: "ecommerce"}
	for _, raw := range ids {
		id := strings.TrimSpace(raw)
		if id == "" || seen[id] {
			return nil, BadAuthRequest("技能 ID 不能为空或重复")
		}
		if strings.HasPrefix(id, ecommerceManagedIDPrefix) {
			return nil, BadAuthRequest("仅支持读取个人技能库中的技能")
		}
		seen[id] = true
		req.Roots = append(req.Roots, SkillContextRef{SkillID: id, Path: "SKILL.md"})
	}
	result, err := s.readSelectedSkills(ctx, userID, req)
	if err != nil {
		return nil, err
	}
	out.Warnings = result.Warnings
	parts := make([]string, 0, len(result.Entries))
	for _, entry := range result.Entries {
		files := make([]string, 0, len(entry.Files))
		for _, file := range entry.Files {
			files = append(files, fmt.Sprintf("文件 %s：\n%s", file.Path, strings.TrimSpace(file.Content)))
			out.Provenance = append(out.Provenance, EcommerceSkillSource{entry.SkillID, entry.VersionID, file.Path, file.SHA256})
		}
		parts = append(parts, fmt.Sprintf("技能 %q（版本 %s）：\n%s", entry.Name, entry.Version, strings.Join(files, "\n\n")))
	}
	out.Prompt = strings.ReplaceAll(strings.Join(parts, "\n\n"), "@[tool:", "&#64;[tool:")
	return out, nil
}

// 跳过包头、代码块、链接和配置，只取可执行的创作约束。仅处理文本，不调用工具或脚本。
func ecommerceVideoMethodExcerpt(body string) string {
	// Only the short generation hint uses this path. Do not retain the rest of a multi-MiB manual.
	const maxHint = 800
	var preferred, other strings.Builder
	var preferredLen, otherLen int
	appendLine := func(dst *strings.Builder, count *int, line string) {
		if *count >= maxHint {
			return
		}
		if *count > 0 {
			dst.WriteByte(' ')
			(*count)++
		}
		for _, r := range line {
			if *count >= maxHint {
				break
			}
			dst.WriteRune(r)
			(*count)++
		}
	}
	var fence string
	first := true
	terms := []string{"动作", "分镜", "镜头", "节奏", "运镜", "台词", "转场", "拍摄", "场景", "声音"}
	for raw := range strings.Lines(body) {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		if fence != "" {
			if strings.HasPrefix(line, fence) {
				fence = ""
			}
			continue
		}
		if strings.HasPrefix(line, "文件 ") && strings.HasSuffix(line, "：") {
			first = true
			continue
		}
		if first && line == "---" {
			fence = "---"
			first = false
			continue
		}
		first = false
		if strings.HasPrefix(line, "```") || strings.HasPrefix(line, "~~~") {
			fence = line[:3]
			continue
		}
		if strings.HasPrefix(line, "#") || strings.HasPrefix(line, "<") || strings.HasPrefix(line, "---") || strings.HasPrefix(line, "name:") || strings.HasPrefix(line, "description:") || mcpRecordPrivate(line) || strings.Contains(line, "@[tool:") || strings.Contains(line, "[[skill:") || strings.Contains(line, "scripts/") {
			continue
		}
		line = strings.TrimSpace(strings.TrimLeft(line, "-*•> "))
		if line == "" {
			continue
		}
		focus := false
		for _, word := range terms {
			if strings.Contains(line, word) {
				focus = true
				break
			}
		}
		if focus {
			appendLine(&preferred, &preferredLen, line)
			if preferredLen == maxHint {
				break
			}
		} else {
			appendLine(&other, &otherLen, line)
		}
	}
	appendLine(&preferred, &preferredLen, other.String())
	return strings.TrimSpace(preferred.String())
}

func commerceVideoGuidance(item ecommerceskills.ManagedSkill) string {
	rule := strings.ReplaceAll(item.ImageRule, "视频示例中的时间仅帮助安排叙事顺序，本次只生成静帧。", "")
	return strings.TrimSpace(item.Method + " " + rule)
}

// 自动脚本只从启用的分镜、视频类方法中匹配，不加载用户个人技能或图片交付合同。
func (s *Service) commerceAutoVideoMethod(userID, projectID, prompt string, metadata map[string]any, plan *ecommerceSkillPlan) (string, error) {
	project, err := s.EcommerceProject(userID, projectID)
	if err != nil {
		return "", err
	}
	var draft EcommerceDraft
	if json.Unmarshal([]byte(project.DraftJSON), &draft) != nil {
		return prompt, nil
	}
	available, err := s.enabledEcommerceSkills()
	if err != nil {
		return "", err
	}
	var pool []ecommerceskills.ManagedSkill
	for _, candidate := range available {
		if strings.Contains(candidate.Name, "分镜") || strings.Contains(candidate.Name, "视频") {
			pool = append(pool, candidate.ManagedSkill)
		}
	}
	match := ecommercecatalog.ResolveProduct(draft.Category, draft.ProductName)
	calls, _ := ecommerceskills.SelectCatalog(ecommerceskills.ManagedInput{
		Category: ecommerceProductCategory(ecommerceDraftKnowledgeRequest(draft)), RootID: match.Node.RootID,
		Text: draft.ProductName + " " + draft.Description + " " + prompt, ImageType: "marketing", Platform: draft.Platform, ReferenceMode: draft.ReferenceMode,
		PeopleAllowed: ecommercePeopleAllowed(draft), HasSpecs: draft.Specifications != "" || draft.Dimensions != "",
	}, nil, pool)
	for _, call := range calls {
		for _, method := range pool {
			if method.ID != call.ID {
				continue
			}
			rule := commerceVideoGuidance(method)
			if rule == "" {
				rule = ecommerceVideoMethodExcerpt(method.Instructions)
			}
			if rule == "" || mcpRecordPrivate(rule) || strings.Contains(rule, "@[tool:") {
				continue
			}
			metadata["ecommerceSkillProvenance"] = []EcommerceSkillSource{{SkillID: ecommerceManagedIDPrefix + method.ID, VersionID: method.Version, Path: "SKILL.md", SHA256: method.ContentHash}}
			return "【商品视频创作方法】仅借鉴镜头和叙事技巧，商品、时长、参考范围与输出格式以本次任务为准。\n" + plan.add(ecommerceGuidanceLimit(rule, 260)) + "\n" + prompt, nil
		}
	}
	return prompt, nil
}

func ecommerceGuidanceLimit(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	runes := []rune(s)
	boundary := n - 1
	for i := boundary - 1; i >= n/2; i-- {
		if strings.ContainsRune("。！？；.!?", runes[i]) {
			return string(runes[:i+1])
		}
	}
	return string(runes[:boundary]) + "…"
}
