package skills

import (
	"iter"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// 按需产出词和原文中的字节位置。中文用相邻双字，英文文件名中的连字符和下划线充当分隔符。
// 不将整份手册转为 []rune 或词表，避免一行超长文本占用额外的大块内存。
func skillContextWords(text string) iter.Seq2[int, string] {
	return func(yield func(int, string) bool) {
		start, han := -1, -1
		for i, r := range text {
			chinese := r >= utf8.RuneSelf && unicode.Is(unicode.Han, r)
			if !chinese && (unicode.IsLetter(r) || unicode.IsDigit(r)) {
				if start < 0 {
					start = i
				}
				han = -1
				continue
			}
			if start >= 0 && i-start >= 2 && i-start <= 64 && !yield(start, strings.ToLower(text[start:i])) {
				return
			}
			start = -1
			if chinese {
				if han >= 0 && !yield(han, text[han:i+utf8.RuneLen(r)]) {
					return
				}
				han = i
			} else {
				han = -1
			}
		}
		if start >= 0 && len(text)-start >= 2 && len(text)-start <= 64 {
			yield(start, strings.ToLower(text[start:]))
		}
	}
}

func skillContextTerms(query string) map[string]struct{} {
	terms := make(map[string]struct{})
	for _, word := range skillContextWords(query) {
		terms[word] = struct{}{}
		if len(terms) >= 128 {
			break
		}
	}
	return terms
}

// 同一个词只计一次，避免重复出现的通用词挤掉命中多个要点的章节。
func skillContextRelevance(terms map[string]struct{}, text string) int {
	if len(terms) == 0 {
		return 0
	}
	seen := make(map[string]bool)
	score := 0
	for _, word := range skillContextWords(text) {
		if _, ok := terms[word]; ok && !seen[word] {
			score += min(utf8.RuneCountInString(word), 10)
			seen[word] = true
			if len(seen) == len(terms) {
				break
			}
		}
	}
	return score
}

// 从开头或末尾取指定预算，返回原字符串上的 UTF-8 边界。
func skillExcerptCut(s string, budget int, byBytes, tail bool) int {
	if byBytes {
		at := min(len(s), budget)
		if tail {
			at = len(s) - at
		}
		for at < len(s) && !utf8.RuneStart(s[at]) {
			if tail {
				at++
			} else {
				at--
			}
		}
		return at
	}
	if tail {
		for budget > 0 && len(s) > 0 {
			_, width := utf8.DecodeLastRuneInString(s)
			s = s[:len(s)-width]
			budget--
		}
		return len(s)
	}
	for i := range s {
		if budget == 0 {
			return i
		}
		budget--
	}
	return len(s)
}

func skillContextExcerpt(body string, budget int, byBytes bool, terms map[string]struct{}) string {
	if budget <= 0 || !utf8.ValidString(body) {
		return ""
	}
	if len(body) <= budget || !byBytes && utf8.RuneCountInString(body) <= budget {
		return body
	}
	const gap = "\n[…]\n"
	cost := utf8.RuneCountInString(gap)
	if byBytes {
		cost = len(gap)
	}
	if budget < 4*cost {
		cost = 1
		if byBytes {
			cost = len("…")
		}
		if budget < cost {
			return "."
		}
		return body[:skillExcerptCut(body, budget-cost, byBytes, false)] + "…"
	}

	// 保留入口和结尾，把中间的空间留给任务相关的段落。仅保留得分最高的少量片段。
	tail := budget / 8
	end := skillExcerptCut(body, tail, byBytes, true)
	limit := min(6, 1+budget/1024)
	width := (budget - budget/4 - tail - (limit+1)*cost) / limit
	type span struct{ start, end, score int }
	var picks []span
	if len(terms) != 0 {
		cursor := skillExcerptCut(body, budget/4, byBytes, false)
		for at, word := range skillContextWords(body) {
			if at >= end {
				break
			}
			if at+len(word) <= cursor {
				continue
			}
			if _, ok := terms[word]; !ok {
				continue
			}
			at = max(at, cursor)
			left := cursor + skillExcerptCut(body[cursor:at], min(80, width/5), byBytes, true)
			if pos := strings.LastIndexByte(body[left:at], '\n'); pos >= 0 {
				left += pos + 1
			}
			cursor = left + skillExcerptCut(body[left:end], width, byBytes, false)
			part := span{left, cursor, skillContextRelevance(terms, body[left:cursor])}
			if len(picks) < limit || part.score > picks[limit-1].score {
				picks = append(picks, part)
				slices.SortStableFunc(picks, func(a, b span) int { return b.score - a.score })
				picks = picks[:min(limit, len(picks))]
			}
		}
	}
	slices.SortFunc(picks, func(a, b span) int { return a.start - b.start })
	head := budget - tail - len(picks)*width - (len(picks)+1)*cost
	at := skillExcerptCut(body, head, byBytes, false)
	var out strings.Builder
	out.WriteString(body[:at])
	for _, part := range append(picks, span{start: end, end: len(body)}) {
		if part.start > at {
			out.WriteString(gap)
			at = part.start
		}
		if part.end > at {
			out.WriteString(body[at:part.end])
			at = part.end
		}
	}
	return out.String()
}

// ExcerptForTask 按任务选择 Markdown 章节。预算以字符计，原文能放下时不改动。
// 全文只保留少量候选切片，标题命中优先于正文里反复提及的同一词。
func ExcerptForTask(body, query string, maxChars int) string {
	if maxChars <= 0 || !utf8.ValidString(body) {
		return ""
	}
	if len(body) <= maxChars || utf8.RuneCountInString(body) <= maxChars {
		return body
	}
	terms := skillContextTerms(query)
	if len(terms) == 0 || maxChars < 12 {
		return skillContextExcerpt(body, maxChars, false, terms)
	}

	type section struct {
		start, score int
		text         string
	}
	limit := min(6, 1+maxChars/256)
	picks := make([]section, 0, limit+1)
	start, offset := -1, 0
	var title, fence string
	consider := func(end int) {
		if start < 0 {
			return
		}
		text := body[start:end]
		score := 2*skillContextRelevance(terms, title) + skillContextRelevance(terms, text)
		if score == 0 || len(picks) == limit && score <= picks[limit-1].score {
			return
		}
		picks = append(picks, section{start, score, text})
		slices.SortStableFunc(picks, func(a, b section) int { return b.score - a.score })
		picks = picks[:min(limit, len(picks))]
	}
	for line := range strings.Lines(body) {
		at := offset
		offset += len(line)
		s := strings.TrimLeft(line, " ")
		if len(s) == 0 || len(line)-len(s) > 3 {
			continue
		}
		// 代码示例中的 # 注释不参与分章，关闭围栏至少与起始围栏等长。
		if fence != "" {
			if strings.HasPrefix(s, fence) && strings.TrimSpace(strings.TrimLeft(s, fence[:1])) == "" {
				fence = ""
			}
			continue
		}
		if strings.HasPrefix(s, "```") || strings.HasPrefix(s, "~~~") {
			fence = s[:len(s)-len(strings.TrimLeft(s, s[:1]))]
			continue
		}
		rest := strings.TrimLeft(s, "#")
		if depth := len(s) - len(rest); depth == 0 || depth > 6 || len(rest) == 0 || rest[0] != ' ' && rest[0] != '\t' {
			continue
		}
		consider(at)
		start, title = at, strings.TrimSpace(rest)
	}
	consider(offset)
	if len(picks) == 0 {
		return skillContextExcerpt(body, maxChars, false, terms)
	}

	// 先留出入口段落，按得分从高到低放入章节，再按原文顺序拼接。
	const gap = "\n[…]\n"
	head := skillExcerptCut(body, min(256, maxChars/5), false, false)
	left := maxChars - utf8.RuneCountInString(body[:head])
	for i, part := range picks {
		if i > 0 && left < 24 {
			picks = picks[:i]
			break
		}
		if part.start < head {
			left += utf8.RuneCountInString(body[part.start:head])
			head = part.start
		}
		if head > 0 || i > 0 {
			left -= utf8.RuneCountInString(gap)
		}
		picks[i].text = skillContextExcerpt(part.text, left, false, terms)
		left -= utf8.RuneCountInString(picks[i].text)
	}
	slices.SortFunc(picks, func(a, b section) int { return a.start - b.start })
	var out strings.Builder
	out.WriteString(body[:head])
	for _, part := range picks {
		if out.Len() != 0 {
			out.WriteString(gap)
		}
		out.WriteString(part.text)
	}
	// A heading alone may score highly even when all content is nested.
	// Keep the body context when the best matching heading has no own text.
	if utf8.RuneCountInString(strings.TrimSpace(out.String())) < min(32, maxChars) {
		return skillContextExcerpt(body, maxChars, false, terms)
	}
	return out.String()
}
