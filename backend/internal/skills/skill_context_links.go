package skills

import (
	"context"
	"path"
	"regexp"
	"slices"
	"strings"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
)

// 仅声明语法能跨包，普通 Markdown、反引号和明文目录均在同一版本清单中解析。
var contextReference = regexp.MustCompile("(?i)\\[\\[skill:([^\\]\\r\\n]+)\\]\\]|\\]\\(<?([^\\r\\n)]+)>?\\)|`([^`\\r\\n]+\\.(?:md|markdown|mdx|txt|csv|json|ya?ml|toml))`|(?:^|[\\s(（:：，、])([\\pL\\pN_./-]+/[\\pL\\pN_./-]+\\.(?:md|markdown|mdx|txt|csv|json|ya?ml|toml))\\b")
var contextRequiredWords = regexp.MustCompile(`(?i)必读|必看|必须|务必|先读|先看|先阅读|先读取|需要(?:读取|阅读)|required|must read|always read`)
var contextOptionalWords = regexp.MustCompile(`(?i)可选|仅当|按需|需要时|只在|若|如果|仅在|用到时|optional|only if|if needed|when needed`)
var contextNotGuide = regexp.MustCompile(`(?i)(?:^|/)(?:readme|license|changelog|changes|history|examples?|samples?|logs?|tests?|scripts|assets|更新记录|版本记录|操作日志|使用说明|测试|案例|示例)(?:$|[./_-])`)

func contextLinkPath(from, raw string, files map[string]model.SkillFile) string {
	raw, _, _ = strings.Cut(raw, "#")
	raw, _, _ = strings.Cut(raw, "?")
	raw, _, _ = strings.Cut(raw, ` "`)
	raw = strings.ReplaceAll(strings.Trim(strings.TrimSpace(raw), "<>"), "\\", "/")
	if raw == "" || len(raw) > 4000 || strings.HasPrefix(raw, "/") || strings.Contains(raw, ":") {
		return ""
	}
	local, err := normalizeSkillPath(path.Join(path.Dir(from), raw))
	if err != nil {
		return ""
	}
	if _, ok := files[local]; !ok {
		if root, err := normalizeSkillPath(raw); err == nil {
			if _, ok := files[root]; ok {
				return root
			}
		}
	}
	return local
}

func (l *skillContextLoader) follow(ctx context.Context, n *skillContextNode, pkg *skillContextPackage, body string) error {
	// 自动匹配的文件只提供它自身的资料，不允许沿后续引用扩大读取范围。
	if n.priority == contextRelated {
		return nil
	}
	switch strings.ToLower(path.Ext(n.path)) {
	case ".md", ".mdx", ".markdown", ".txt":
	default:
		return nil // 结构化数据是参考素材，不能再声明依赖。
	}
	full := l.profile == "drama" || l.profile == "ecommerce"
	const edgeLimit = 4096
	for line := range strings.Lines(body) {
		if err := ctx.Err(); err != nil {
			return err
		}
		if len(line) < 4 || !strings.Contains(line, ".") && !strings.Contains(line, "[[") {
			continue
		}
		for _, m := range contextReference.FindAllStringSubmatchIndex(line, edgeLimit-l.edges+1) {
			if l.edges >= edgeLimit {
				if full {
					return kernel.BadAuthRequest("技能引用过多，请缩小范围")
				}
				l.warn("已达到技能引用扫描上限")
				return nil
			}
			l.edges++
			if m[2] >= 0 {
				id, name, hasPath := strings.Cut(line[m[2]:m[3]], "#")
				if !hasPath {
					name = "SKILL.md"
				}
				name, err := normalizeSkillPath(name)
				if !validContextID(id) || err != nil || !l.readable(name) {
					l.warn("技能依赖声明无效，请检查技能 ID 和包内路径")
					continue
				}
				l.add(skillContextKey{id, name}, n, contextRequired)
				continue
			}
			group := 4
			if m[group] < 0 {
				group = 6
			}
			if m[group] < 0 {
				group = 8
			}
			raw := line[m[group]:m[group+1]]
			name := contextLinkPath(n.path, raw, pkg.files)
			if name == "" || !l.readable(name) {
				continue
			}
			hint := line[max(0, m[0]-220):m[0]]
			if at := strings.LastIndexAny(hint, "。；;！!?？"); at >= 0 {
				hint = hint[at:]
			}
			hint = strings.ToValidUTF8(hint, " ")
			conditional := contextOptionalWords.MatchString(hint)
			required := contextRequiredWords.MatchString(hint) && !conditional
			if _, ok := pkg.files[name]; !ok {
				// 反引号也可能只是示例输出文件，只有显式链接和必读声明才是强依赖。
				if full && (group == 4 || required) {
					return kernel.BadAuthRequest("技能引用的文本不存在：" + name)
				}
				if group == 4 || required || strings.Contains(name, "/") {
					l.warn("技能引用的文本不存在：" + name)
				}
				continue
			}
			priority := contextLinked
			if required {
				priority = contextRequired
			} else if !full && conditional && skillContextRelevance(l.terms, hint+" "+name) == 0 {
				continue
			}
			l.add(skillContextKey{n.id, name}, n, priority)
		}
	}
	return nil
}

// 未显式引用的资料只按文件名检索。不为索引遍历全文，也不将整个示例或历史目录送给模型。
func (l *skillContextLoader) suggest() {
	type match struct {
		key   skillContextKey
		score int
	}
	var matches []match
	for _, pkg := range l.order {
		if !pkg.root {
			continue
		}
		for name := range pkg.files {
			key := skillContextKey{pkg.entry.SkillID, name}
			if l.nodes[key] != nil || !l.readable(name) || contextNotGuide.MatchString(name) || strings.EqualFold(path.Base(name), "skill.md") {
				continue
			}
			base := strings.TrimSuffix(path.Base(name), path.Ext(name))
			if score := skillContextRelevance(l.terms, base); score > 0 {
				matches = append(matches, match{key, score})
			}
		}
	}
	slices.SortFunc(matches, func(a, b match) int {
		if a.score != b.score {
			return b.score - a.score
		}
		if a.key.id != b.key.id {
			return strings.Compare(a.key.id, b.key.id)
		}
		return strings.Compare(a.key.path, b.key.path)
	})
	for _, m := range matches[:min(len(matches), maxContextFiles-l.files)] {
		l.add(m.key, nil, contextRelated)
	}
}
