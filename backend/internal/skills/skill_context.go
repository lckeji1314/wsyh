package skills

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/kernel"
)

// SkillReadRef 用于识别同一账号、技能及版本，不授予文件权限。
func SkillReadRef(userID, skillID, versionID string) string {
	if userID == "" || skillID == "" || versionID == "" {
		return ""
	}
	digest := sha256.Sum256([]byte(userID + "\x00" + skillID + "\x00" + versionID))
	return base64.RawURLEncoding.EncodeToString(digest[:])
}

type SkillContextRef struct {
	SkillID   string `json:"skillId"`
	VersionID string `json:"versionId,omitempty"`
	ReadRef   string `json:"readRef,omitempty"`
	Path      string `json:"path,omitempty"`
}

type SkillContextRequest struct {
	Profile         string            `json:"profile"`
	Prompt          string            `json:"prompt"`
	Roots           []SkillContextRef `json:"roots"`
	MaxContextChars int               `json:"-"` // 仅供内部工序在预留任务正文后收紧技能预算。
	PublicOnly      bool              `json:"-"`
}

type SkillContextResult struct {
	Entries  []SkillContextEntry `json:"entries"`
	Warnings []string            `json:"warnings"`
}

type SkillContextEntry struct {
	SkillID   string             `json:"skillId"`
	Name      string             `json:"name"`
	VersionID string             `json:"versionId,omitempty"`
	Version   string             `json:"version,omitempty"`
	ReadRef   string             `json:"readRef,omitempty"`
	Files     []SkillContextFile `json:"files"`
}

type SkillContextFile struct {
	Path      string `json:"path"`
	Content   string `json:"content"`
	SHA256    string `json:"sha256,omitempty"`
	Truncated bool   `json:"truncated"`
}

const (
	maxContextRoots       = 8
	maxContextPackages    = 12
	maxContextWarnings    = 32
	contextChars          = 32_000
	maxContextFiles       = 64
	maxContextDepth       = 8
	maxContextHops        = 3
	dependencyUnavailable = "依赖技能未加入、不可用或仅允许手动选择，请核对后单独指定"
)

// HTTP、短剧后台任务及串行创作共享进程内的解压与检索额度。满额时限制等候人数和时间。
var (
	skillContextSlots   = make(chan struct{}, 8)
	skillContextWaiters = make(chan struct{}, 16)
)

func acquireSkillContext(ctx context.Context) error {
	select {
	case skillContextSlots <- struct{}{}:
		return nil
	default:
	}
	select {
	case skillContextWaiters <- struct{}{}:
		defer func() { <-skillContextWaiters }()
	default:
		return kernel.RateLimited("技能读取繁忙，请稍后重试")
	}
	timer := time.NewTimer(1500 * time.Millisecond)
	defer timer.Stop()
	select {
	case skillContextSlots <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return kernel.RateLimited("技能读取繁忙，请稍后重试")
	}
}

type skillContextKey struct{ id, path string }

type skillContextNode struct {
	skillContextKey
	from        *skillContextNode
	depth, hops int
	priority    int // 入口、必读、普通引用、相关补充按此顺序分配空间
}

const (
	contextRelated = iota
	contextLinked
	contextRequired
	contextRoot
)

// 每次准备独立保留版本和读取状态，绝不在账号间复用正文。
type skillContextLoader struct {
	s                   *Service
	userID, profile     string
	publicOnly          bool
	terms               map[string]struct{}
	packages            map[string]*skillContextPackage
	order               []*skillContextPackage
	nodes               map[skillContextKey]*skillContextNode
	queue               []*skillContextNode
	warnings            []string
	files, bytes, edges int
}

func (l *skillContextLoader) warn(msg string) {
	if len(l.warnings) >= maxContextWarnings {
		return
	}
	if l.publicOnly {
		msg, _, _ = strings.Cut(msg, "：")
	}
	msg = kernel.TruncateRunes(msg, 200)
	if !slices.Contains(l.warnings, msg) {
		l.warnings = append(l.warnings, msg)
	}
}

// ResolveSkillContext 只展开文字说明。同包使用相对路径，跨包只接受明确的技能 ID 声明。
func (s *Service) ResolveSkillContext(ctx context.Context, userID string, req SkillContextRequest) (*SkillContextResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := acquireSkillContext(ctx); err != nil {
		return nil, err
	}
	defer func() { <-skillContextSlots }()
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	switch req.Profile {
	case "creation", "canvas", "director", "shortDrama", "chain", "drama", "ecommerce":
	default:
		return nil, kernel.BadAuthRequest("技能使用场景无效")
	}
	if len(req.Roots) == 0 || len(req.Roots) > maxContextRoots {
		return nil, kernel.BadAuthRequest("请选择 1–8 个技能入口")
	}
	if len(req.Prompt) > 128<<10 {
		return nil, kernel.BadAuthRequest("技能检索文本超过 128 KiB")
	}
	l := &skillContextLoader{s: s, userID: userID, profile: req.Profile, publicOnly: req.PublicOnly, terms: skillContextTerms(req.Prompt),
		packages: make(map[string]*skillContextPackage), nodes: make(map[skillContextKey]*skillContextNode), warnings: []string{}}
	defer l.close()
	for _, ref := range req.Roots {
		id := strings.TrimSpace(ref.SkillID)
		if !validContextID(id) {
			return nil, kernel.BadAuthRequest("无效技能 ID")
		}
		pkg, err := l.open(id, true)
		if err != nil {
			return nil, err
		}
		if ref.VersionID != "" && ref.VersionID != pkg.entry.VersionID && ref.VersionID != pkg.current {
			return nil, writingVersionUnavailable()
		}
		if ref.ReadRef != "" && ref.ReadRef != SkillReadRef(userID, id, pkg.entry.VersionID) {
			return nil, writingVersionUnavailable()
		}
		name := strings.TrimSpace(ref.Path)
		if name == "" {
			name = "SKILL.md"
		}
		name, err = normalizeSkillPath(name)
		if err != nil {
			return nil, err
		}
		if !l.readable(name) {
			return nil, kernel.BadAuthRequest("技能写作文件不存在或不可选：" + name)
		}
		l.add(skillContextKey{id, name}, nil, contextRoot)
	}
	if err := l.readQueue(ctx); err != nil {
		return nil, err
	}
	// 短剧和电商使用原包明确指定的手册。普通创作可以按文件名补充相关资料。
	if l.profile != "drama" && l.profile != "ecommerce" && len(l.terms) > 0 && l.files < maxContextFiles {
		l.suggest()
		if err := l.readQueue(ctx); err != nil {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := l.recheck(); err != nil {
		return nil, err
	}
	result := &SkillContextResult{Entries: []SkillContextEntry{}}
	for _, pkg := range l.order {
		if len(pkg.entry.Files) > 0 {
			pkg.entry.ReadRef = SkillReadRef(userID, pkg.entry.SkillID, pkg.entry.VersionID)
			result.Entries = append(result.Entries, pkg.entry)
		}
	}
	if l.profile != "drama" && l.profile != "ecommerce" {
		if err := l.fit(result.Entries, req.MaxContextChars); err != nil {
			return nil, err
		}
	}
	result.Warnings = l.warnings
	return result, ctx.Err()
}

func (l *skillContextLoader) add(key skillContextKey, from *skillContextNode, priority int) {
	// 入口已全部打开。禁止的跨包引用须在去重之前拦下，不能占用手动入口自己的同包路径。
	if from != nil && from.id != key.id {
		if pkg, seen := l.packages[key.id]; seen && (pkg == nil || !pkg.auto) {
			l.warn(dependencyUnavailable)
			return
		}
	}
	if prev := l.nodes[key]; prev != nil {
		for n := from; n != nil; n = n.from {
			if n.skillContextKey == key {
				l.warn("已跳过循环引用：" + key.path)
				break
			}
		}
		prev.priority = max(prev.priority, priority)
		return
	}
	next := &skillContextNode{skillContextKey: key, from: from, priority: priority}
	if from != nil {
		next.depth, next.hops = from.depth+1, from.hops
		if from.id != key.id {
			next.hops++
			next.depth = 0
		}
	}
	l.nodes[key] = next
	l.queue = append(l.queue, next)
}

func (l *skillContextLoader) readQueue(ctx context.Context) error {
	full := l.profile == "drama" || l.profile == "ecommerce"
	// 电商在确定策划模型后按剩余上下文选读，这里只校验解压和引用的资源上限。
	depthLimit, fileLimit, byteLimit := maxContextDepth, maxContextFiles, maxSkillFileBytes
	if l.profile == "drama" {
		depthLimit, fileLimit, byteLimit = maxSkillPackageFiles, maxSkillPackageFiles, maxSkillPackageBytes
	}
	for len(l.queue) > 0 {
		if err := ctx.Err(); err != nil {
			return err
		}
		idx := 0
		if !full {
			for i, n := range l.queue {
				if n.priority > l.queue[idx].priority {
					idx = i
				}
			}
		}
		n := l.queue[idx]
		l.queue = slices.Delete(l.queue, idx, idx+1)
		if n.depth > depthLimit || n.hops > maxContextHops || l.files >= fileLimit {
			if full {
				return kernel.BadAuthRequest("技能引用层级或文件总数超过限制，请精简技能包")
			}
			if l.files >= fileLimit {
				l.warn("已达到技能文件总数上限，其余引用未加载")
				l.queue = nil
				return nil
			}
			l.warn("已达到技能文件或引用深度限制，跳过：" + n.path)
			continue
		}
		pkg, err := l.open(n.id, false)
		if err != nil {
			return err
		}
		if pkg == nil {
			continue
		}
		if n.from != nil && n.from.id != n.id && !pkg.auto {
			l.warn(dependencyUnavailable)
			continue
		}
		file, ok := pkg.files[n.path]
		if !ok || !l.readable(n.path) {
			if n.priority == contextRoot || (full && n.from != nil && n.from.id == n.id) {
				return kernel.BadAuthRequest("技能写作文件不存在或不可选：" + n.path)
			}
			l.warn("技能引用的文本不存在或不可选：" + n.path)
			continue
		}
		if file.Size > int64(byteLimit-l.bytes) {
			if full || n.priority == contextRoot {
				return kernel.BadAuthRequest("技能引用文件总大小超过限制，请缩小范围")
			}
			l.warn("已达到技能读取容量，跳过：" + n.path)
			continue
		}
		l.bytes += int(file.Size)
		l.files++
		content, err := pkg.read(file)
		if err != nil {
			if n.priority == contextRelated {
				l.warn("相关资料不可读，已跳过：" + n.path)
				continue
			}
			return err
		}
		pkg.entry.Files = append(pkg.entry.Files, SkillContextFile{Path: n.path, Content: content, SHA256: file.SHA256})
		if err := l.follow(ctx, n, pkg, content); err != nil {
			return err
		}
	}
	return nil
}

// 按优先级在同一层的文档间均分，短文档用不完的额度回给其它文档。
// 入口和必需正文过长时给各自留出篇幅，再按本次任务节选，输出记录包含截取标记。
func (l *skillContextLoader) fit(entries []SkillContextEntry, maxChars int) error {
	type item struct {
		file         *SkillContextFile
		size, weight int
	}
	var selected []item
	var counts [contextRoot + 1]int
	for _, entry := range entries {
		for i := range entry.Files {
			file := &entry.Files[i]
			priority := l.nodes[skillContextKey{entry.SkillID, file.Path}].priority
			counts[priority]++
			selected = append(selected, item{file, utf8.RuneCountInString(file.Content), priority})
		}
	}
	// 大量参考附件不能挤掉主说明。每类合计至少分得与低优先级附件总量相同的初始权重。
	var shares [contextRoot + 1]int
	weights := 0
	for priority, count := range counts {
		if count != 0 {
			shares[priority] = max(1, (weights+count-1)/count)
			weights += shares[priority] * count
		}
	}
	for i := range selected {
		selected[i].weight = shares[selected[i].weight]
	}
	left := contextChars
	if maxChars > 0 {
		left = min(left, maxChars)
	}
	// 先移除不需要占满配额的小文件，按剩余额度重新计算各文档上限。
	slices.SortStableFunc(selected, func(a, b item) int { return cmp.Compare(int64(a.size)*int64(b.weight), int64(b.size)*int64(a.weight)) })
	for _, it := range selected {
		budget := min(it.size, left*it.weight/weights)
		weights -= it.weight
		if budget < it.size {
			excerpt := skillContextExcerpt(strings.TrimSpace(it.file.Content), budget, false, l.terms)
			if strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(excerpt), "…")) == "" {
				return kernel.BadAuthRequest("可用的技能上下文不足，请减少选择或缩短本次任务内容")
			}
			it.file.Content = excerpt
			it.file.Truncated = true
			l.warn("超出技能正文预算，已按任务节选：" + it.file.Path)
		}
		left -= utf8.RuneCountInString(it.file.Content)
	}
	return nil
}
