package app

import (
	"fmt"
	"path"
	"regexp"
	"strings"
)

var skillLinkPattern = regexp.MustCompile("\\]\\(<?([^\\r\\n)]+)>?\\)|`([^`\\r\\n]+\\.(?:md|markdown|txt))`")

func skillTextReferences(from, body string, files map[string]bool) []string {
	var result []string
	for _, match := range skillLinkPattern.FindAllStringSubmatch(body, -1) {
		raw := strings.Trim(strings.TrimSpace(match[1]+match[2]), "<>")
		if strings.Contains(raw, ":") || strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "\\") {
			continue
		}
		raw = strings.SplitN(strings.SplitN(raw, "#", 2)[0], "?", 2)[0]
		raw = strings.Trim(strings.SplitN(raw, " \"", 2)[0], "<>")
		ext := strings.ToLower(path.Ext(raw))
		if ext != ".md" && ext != ".markdown" && ext != ".txt" {
			continue
		}
		resolved := path.Clean(path.Join(path.Dir(from), strings.ReplaceAll(raw, "\\", "/")))
		if resolved == ".." || strings.HasPrefix(resolved, "../") {
			continue
		}
		if match[2] != "" && !files[resolved] {
			continue
		}
		result = append(result, resolved)
	}
	return result
}

// skillContext 读取技能包文本引用，返回合并后的内容
func (s *Service) skillContext(userID, skillID string, entry *SkillPackageFileContent) (string, error) {
	return s.skillContextWithinLimit(userID, skillID, entry, 32000)
}

func (s *Service) skillContextWithinLimit(userID, skillID string, entry *SkillPackageFileContent, maxBytes int) (string, error) {
	if entry.Binary || strings.TrimSpace(entry.Content) == "" {
		return "", BadAuthRequest("技能缺少可读取的 SKILL.md")
	}
	queue := []string{"SKILL.md"}
	listing, err := s.SkillPackageFiles(userID, skillID)
	if err != nil {
		return "", err
	}
	files := make(map[string]bool, len(listing))
	for _, file := range listing {
		files[file.Path] = true
	}
	seen := map[string]bool{"SKILL.md": true}
	parts := []string{}
	total := 0
	for len(queue) > 0 {
		name := queue[0]
		queue = queue[1:]
		file := entry
		if name != "SKILL.md" {
			var err error
			file, err = s.SkillPackageFile(userID, skillID, name)
			if err != nil {
				return "", BadAuthRequest("技能引用的文本无法读取：" + name + "，请检查技能包")
			}
		}
		if file.Binary {
			return "", BadAuthRequest("技能引用必须为文本：" + name)
		}
		body := strings.TrimSpace(file.Content)
		total += len(body)
		if total > maxBytes {
			return "", BadAuthRequest(fmt.Sprintf("技能及引用正文共 %d 字节，超过本次 %d 字节上限；请减少引用或选择更精简的技能，不会截断内容", total, maxBytes))
		}
		parts = append(parts, fmt.Sprintf("文件 %s：\n%s", name, body))
		for _, ref := range skillTextReferences(name, body, files) {
			if seen[ref] {
				continue
			}
			if len(seen) >= 12 {
				return "", BadAuthRequest("技能引用超过 12 个文本文件，请精简")
			}
			seen[ref] = true
			queue = append(queue, ref)
		}
	}
	return strings.Join(parts, "\n\n"), nil
}
