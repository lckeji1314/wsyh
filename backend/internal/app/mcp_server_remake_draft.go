package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"regexp"
	"slices"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

// 对应 web/src/lib/remake/types.ts 与 production.ts。使用原生草稿和制作行，
// 模型原文、供应商协议、临时链接都不属于这些快照。
type mcpRemakeData struct {
	Type            string             `json:"type"`
	Draft           mcpRemakeDraft     `json:"draft"`
	Settings        *mcpRemakeSettings `json:"settings,omitempty"`
	Rows            []mcpRemakeRow     `json:"rows,omitempty"`
	PendingAnalysis *struct {
		Version int64 `json:"version"`
	} `json:"pendingAnalysis,omitempty"`
}

type mcpRemakeDraft struct {
	Source       mcpRemakeSource      `json:"source"`
	Evidence     *RemakeMediaAnalysis `json:"evidence,omitempty"`
	Original     mcpRemakePlan        `json:"original"`
	Plan         mcpRemakePlan        `json:"plan"`
	Options      map[string]any       `json:"options,omitempty"`
	Persona      map[string]any       `json:"persona,omitempty"`
	Replacements map[string]string    `json:"replacements,omitempty"`
}

type mcpRemakeSource struct {
	Kind       string `json:"kind"`
	Name       string `json:"name"`
	ResourceID string `json:"resourceId,omitempty"`
	Text       string `json:"text,omitempty"`
}

type mcpRemakePlan struct {
	Kind        string          `json:"kind"`
	Summary     string          `json:"summary"`
	Prompt      string          `json:"prompt"`
	Shots       []mcpRemakeShot `json:"shots"`
	Style       string          `json:"style,omitempty"`
	Continuity  string          `json:"continuity,omitempty"`
	Copy        string          `json:"copy,omitempty"`
	Hook        string          `json:"hook,omitempty"`
	Uncertainty string          `json:"uncertainty,omitempty"`
}

type mcpRemakeShot struct {
	EditedFrames     *RemakeMediaShot `json:"editedFrames,omitempty"`
	ID               string           `json:"id"`
	StartMs          int64            `json:"startMs"`
	EndMs            int64            `json:"endMs"`
	DurationMs       *int64           `json:"durationMs,omitempty"`
	Title            string           `json:"title"`
	Prompt           string           `json:"prompt"`
	Facts            string           `json:"facts,omitempty"`
	AnalysisEvidence string           `json:"analysisEvidence,omitempty"`
	Uncertainty      string           `json:"uncertainty,omitempty"`
	Motion           string           `json:"motion,omitempty"`
	Action           string           `json:"action,omitempty"`
	Subject          string           `json:"subject,omitempty"`
	Scene            string           `json:"scene,omitempty"`
	Props            string           `json:"props,omitempty"`
	Light            string           `json:"light,omitempty"`
	Sound            string           `json:"sound,omitempty"`
	Copy             string           `json:"copy,omitempty"`
	Rhythm           string           `json:"rhythm,omitempty"`
	FirstPrompt      string           `json:"firstPrompt,omitempty"`
	LastPrompt       string           `json:"lastPrompt,omitempty"`
	FirstResourceID  string           `json:"firstResourceId,omitempty"`
	MiddleResourceID string           `json:"middleResourceId,omitempty"`
	LastResourceID   string           `json:"lastResourceId,omitempty"`
}

func (p *mcpRemakePlan) valid() bool {
	if (p.Kind != "image" && p.Kind != "video" && p.Kind != "text") || p.Shots == nil {
		return false
	}
	seen := map[string]bool{}
	for _, shot := range p.Shots {
		if shot.ID == "" || seen[shot.ID] || shot.StartMs < 0 || shot.EndMs < shot.StartMs || shot.EndMs > 9007199254740991 || shot.duration() < 0 || shot.duration() > 9007199254740991 {
			return false
		}
		seen[shot.ID] = true
	}
	return true
}

func (s mcpRemakeShot) duration() int64 {
	if s.DurationMs != nil {
		return *s.DurationMs
	}
	return s.EndMs - s.StartMs
}

// 原片证据、时间、ID 和待核实项不能被改编或模板替换污染。
func (p *mcpRemakePlan) editable() []*string {
	fields := []*string{&p.Prompt, &p.Summary, &p.Style, &p.Continuity, &p.Hook, &p.Copy}
	for i := range p.Shots {
		t := &p.Shots[i]
		fields = append(fields, &t.Title, &t.Prompt, &t.Motion, &t.Action, &t.Subject, &t.Scene, &t.Props, &t.Light, &t.Sound, &t.Rhythm, &t.Copy, &t.FirstPrompt, &t.LastPrompt)
	}
	return fields
}

func (s *Service) remakeResource(ctx context.Context, userID, id, kind string) (*model.Resource, error) {
	if id == "" || userID == "" || len(id) > 36 {
		return nil, BadAuthRequest("缺少有效的素材编号")
	}
	row, err := s.repo.WithContext(ctx).ResourceForUser(userID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, NotFound("参考素材不存在或无权使用")
	}
	if err != nil {
		return nil, err
	}
	if row.Kind != kind || row.Status != model.ResourceStatusReady {
		return nil, BadAuthRequest("参考素材类型不匹配或尚未就绪")
	}
	return row, nil
}

func (s *Service) startRemakeDraft(ctx context.Context, userID string, args map[string]any) (*mcpRemakeData, error) {
	source := mcpRemakeSource{Kind: stringValue(args["kind"]), Name: stringValue(args["name"]), ResourceID: stringValue(args["resourceId"]), Text: stringValue(args["text"])}
	mediaID := stringValue(args["mediaId"])
	plan := mcpRemakePlan{Kind: source.Kind, Summary: source.Name, Shots: []mcpRemakeShot{}}
	draft := mcpRemakeDraft{Source: source}
	switch source.Kind {
	case "text":
		if source.Text == "" || source.ResourceID != "" || mediaID != "" {
			return nil, BadAuthRequest("文案草稿只接受非空原文")
		}
	case "image":
		if source.Text != "" || mediaID != "" {
			return nil, BadAuthRequest("图片草稿只接受原始图片")
		}
		if _, err := s.remakeResource(ctx, userID, source.ResourceID, "image"); err != nil {
			return nil, err
		}
	case "video":
		if source.Text != "" || source.ResourceID == "" || mediaID == "" {
			return nil, BadAuthRequest("请同时指定原视频和拆镜任务")
		}
		state, err := s.RemakeMediaStatus(userID, mediaID, false)
		if err != nil {
			return nil, err
		}
		if state.Status != "completed" || state.Result == nil || state.Result.ResourceID != source.ResourceID {
			return nil, BadAuthRequest("拆镜尚未完成或参考视频已变化")
		}
		draft.Evidence = state.Result
		for _, shot := range state.Result.Shots {
			item := mcpRemakeEvidence(shot)
			item.ID = fmt.Sprintf("cut-%d", shot.Index)
			plan.Shots = append(plan.Shots, item)
		}
		plan.Summary = fmt.Sprintf("已提取 %d 个镜头的时间范围和关键帧，未调用分析模型。", len(plan.Shots))
	default:
		return nil, BadAuthRequest("请选择文案、图片或视频")
	}
	draft.Original, draft.Plan = plan, plan
	return &mcpRemakeData{Type: "draft", Draft: draft}, nil
}

func mcpRemakeEvidence(shot RemakeMediaShot) mcpRemakeShot {
	return mcpRemakeShot{ID: fmt.Sprintf("shot-%d", shot.Index), Title: fmt.Sprintf("镜头 %02d", shot.Index), StartMs: shot.StartMs, EndMs: shot.EndMs,
		FirstResourceID: shot.First.ResourceID, MiddleResourceID: shot.Middle.ResourceID, LastResourceID: shot.Last.ResourceID}
}

var mcpRemakeSlot = regexp.MustCompile(`\{\{([\p{L}_-][\p{L}\p{N}_-]{0,63})\}\}`)

func (s *Service) readRemakeTemplate(ctx context.Context, userID string, args map[string]any) (*mcpRemakeTemplate, error) {
	version := int64(mcpInt(args, "version"))
	row, err := s.mcpReadCreativeRecord(ctx, userID, "template", stringValue(args["templateId"]), version)
	if err != nil {
		return nil, err
	}
	var t struct {
		Kind string        `json:"kind"`
		Plan mcpRemakePlan `json:"plan"`
	}
	if version < 1 || row.Version != version || json.Unmarshal(row.Data, &t) != nil || !t.Plan.valid() || t.Kind != t.Plan.Kind {
		return nil, BadAuthRequest("请核对复刻模板及其版本")
	}
	template := &mcpRemakeTemplate{ref: mcpRemakeTemplateRef{ID: row.ID, Version: row.Version}, name: row.Name, plan: t.Plan.reusable(), slots: map[string]bool{}}
	for _, text := range template.plan.editable() {
		for _, match := range mcpRemakeSlot.FindAllStringSubmatch(*text, -1) {
			template.slots[match[1]] = true
		}
	}
	if len(template.slots) == 0 {
		return nil, BadAuthRequest("复刻模板没有可用变量")
	}
	return template, nil
}

func (t *mcpRemakeTemplate) filled(values map[string]any, productSlot string) (mcpRemakePlan, error) {
	p := t.plan
	p.Shots = slices.Clone(t.plan.Shots)
	pairs := map[string]string{}
	for key := range t.slots {
		if key == productSlot {
			continue
		}
		value := stringValue(values[key])
		if value == "" || strings.Contains(value, "{{") || strings.Contains(value, "}}") {
			return p, BadAuthRequest("请补全模板字段 " + key)
		}
		pairs["{{"+key+"}}"] = value
	}
	if len(pairs) != len(values) {
		return p, BadAuthRequest("请按模板实际变量填写内容")
	}
	if productSlot != "" {
		pairs["{{"+productSlot+"}}"] = "{{商品}}"
	}
	err := p.replace(pairs)
	return p, err
}

func (s *Service) applyRemakeTemplate(ctx context.Context, userID string, args map[string]any) (*mcpRemakeData, error) {
	t, err := s.readRemakeTemplate(ctx, userID, args)
	if err != nil {
		return nil, err
	}
	values, _ := args["values"].(map[string]any)
	p, err := t.filled(values, "")
	if err != nil {
		return nil, err
	}
	draft := mcpRemakeDraft{Source: mcpRemakeSource{Kind: p.Kind, Name: t.name}, Original: p, Plan: p}
	if _, err = s.remakeReplacements(ctx, userID, &draft, args); err != nil {
		return nil, err
	}
	return &mcpRemakeData{Type: "draft", Draft: draft}, nil
}

var mcpRemakeFields = []struct {
	key, label string
	image      bool
}{
	{"subject", "主体", true}, {"product", "商品", true}, {"scene", "场景", true}, {"style", "风格", true}, {"composition", "构图", false}, {"copy", "文案", false},
}

func (s *Service) remakeReplacements(ctx context.Context, userID string, draft *mcpRemakeDraft, args map[string]any) (map[string]any, error) {
	refs, _ := args["replacements"].(map[string]any)
	if len(refs) == 0 {
		return nil, nil
	}
	if draft.Plan.Kind == "text" {
		return nil, BadAuthRequest("文案复刻只接受文字替换")
	}
	if draft.Replacements == nil {
		draft.Replacements = map[string]string{}
	}
	for field, value := range refs {
		if field == "subjectResourceId" && draft.Persona != nil {
			return nil, BadAuthRequest("请勿同时使用数字人和主体参考图")
		}
		id := stringValue(value)
		if _, err := s.remakeResource(ctx, userID, id, "image"); err != nil {
			return nil, err
		}
		draft.Replacements[field] = id
	}
	return refs, nil
}

// 一次匹配，避免 A→B、B→C 导致级联替换。限制展开字节数，避免重复变量放大输入。
func (p *mcpRemakePlan) replace(pairs map[string]string) error {
	if len(pairs) == 0 {
		return nil
	}
	keys := slices.SortedFunc(maps.Keys(pairs), func(a, b string) int { return len(b) - len(a) })
	var args []string
	for _, key := range keys {
		args = append(args, key, pairs[key])
	}
	replacer := strings.NewReplacer(args...)
	remaining := 2 << 20
	for _, text := range p.editable() {
		var out mcpRemakeBuffer
		out.remaining = remaining
		if _, err := replacer.WriteString(&out, *text); err != nil {
			return err
		}
		remaining = out.remaining
		*text = out.buf.String()
	}
	return nil
}

type mcpRemakeBuffer struct {
	buf       strings.Builder
	remaining int
}

func (b *mcpRemakeBuffer) Write(data []byte) (int, error) { return b.WriteString(string(data)) }
func (b *mcpRemakeBuffer) WriteString(value string) (int, error) {
	if len(value) > b.remaining {
		return 0, BadAuthRequest("展开后超过 2 MB，请缩短替换内容")
	}
	b.remaining -= len(value)
	return b.buf.WriteString(value)
}

func mcpRemakeDirective(prompt, label, value string) string {
	prefix := "【" + label + "】"
	lines := strings.Split(prompt, "\n")
	lines = slices.DeleteFunc(lines, func(line string) bool { return strings.HasPrefix(line, prefix) })
	return strings.TrimSpace(strings.Join(append(lines, prefix+strings.ReplaceAll(value, "\n", " ")), "\n"))
}

// 改写整段文案时同步替换提示和音轨描述中已嵌入的旧句，不能把旧台词继续发给模型。
func remakeReplaceCopy(text *string, previous, replacement string) error {
	previous = mcpRemakeText(previous)
	if previous == "" || previous == "未知" || previous == "未提供" || previous == "未识别" {
		return nil
	}
	if growth := len(replacement) - len(previous); growth > 0 && strings.Count(*text, previous) > (2<<20-len(*text))/growth {
		return BadAuthRequest("替换后的文案过长，请缩短内容")
	}
	*text = strings.ReplaceAll(*text, previous, replacement)
	return nil
}

func (s *Service) adaptRemakeDraft(ctx context.Context, userID string, draft *mcpRemakeDraft, args map[string]any) error {
	refs, err := s.remakeReplacements(ctx, userID, draft, args)
	if err != nil {
		return err
	}
	changes, _ := args["changes"].(map[string]any)
	continuity := stringValue(args["continuity"])
	seconds, _ := args["seconds"].(float64)
	if len(changes)+len(refs) == 0 && continuity == "" && seconds == 0 {
		return BadAuthRequest("请指定改编要求")
	}
	p := &draft.Plan
	pairs := map[string]string{}
	targets := map[string]string{}
	for _, field := range mcpRemakeFields {
		change, _ := changes[field.key].(map[string]any)
		ref := refs[field.key+"ResourceId"] != nil
		if change == nil && !ref {
			continue
		}
		from, to := stringValue(change["from"]), stringValue(change["to"])
		if to == "" && ref {
			to = field.label + "参考图中的" + field.label
		}
		if to == "" {
			return BadAuthRequest("请填写新的" + field.label)
		}
		if from != "" {
			if !slices.ContainsFunc(p.editable(), func(t *string) bool { return strings.Contains(*t, from) }) {
				return BadAuthRequest("未找到原" + field.label + "，请核对方案")
			}
			if old, found := pairs[from]; found && old != to {
				return BadAuthRequest("同一原词不能替换为两种内容")
			}
			pairs[from] = to
		}
		pairs["{{"+field.label+"}}"] = to
		if from == "" || ref {
			targets[field.key] = to
		}
	}
	if err = p.replace(pairs); err != nil {
		return err
	}
	if targets["style"] != "" {
		p.Style = targets["style"]
	}
	if continuity != "" {
		p.Continuity = continuity
	}
	if draft.Persona != nil && targets["scene"] != "" {
		draft.Persona["lockBackground"] = false
		draft.Persona["background"] = ""
	}
	copyLines := strings.Split(targets["copy"], "\n")
	byShot := p.Kind == "video" && len(p.Shots) > 1 && targets["copy"] != ""
	if byShot && len(copyLines) != len(p.Shots) {
		return BadAuthRequest("请逐镜填写一行文案，无台词的镜头写无")
	}
	// 对同一约束按标签更新，重复改编不会累加旧指令。
	enhance := func(prompt, copyText string) string {
		for _, field := range mcpRemakeFields {
			if value := targets[field.key]; value != "" && field.key != "copy" {
				switch field.key {
				case "product":
					value += "。保持已提供的包装、比例和文字，不添加未经证实的卖点"
				case "style":
					value += "。仅改变画面质感与色彩，保留主体身份"
				}
				prompt = mcpRemakeDirective(prompt, "改编"+field.label, "以此设定为准，"+value)
			}
		}
		if copyText != "" {
			prompt = mcpRemakeDirective(prompt, "改编文案", copyText)
		}
		if continuity != "" {
			prompt = mcpRemakeDirective(prompt, "连续性", continuity)
		}
		return prompt
	}
	if value := targets["copy"]; value != "" {
		if err = remakeReplaceCopy(&p.Prompt, p.Copy, value); err != nil {
			return err
		}
		p.Copy = value
	}
	p.Prompt = enhance(p.Prompt, targets["copy"])
	var total int64
	budget := 2 << 20
	for i := range p.Shots {
		t := &p.Shots[i]
		text := targets["copy"]
		if byShot {
			text = strings.TrimSpace(copyLines[i])
			if text == "" {
				return BadAuthRequest("逐镜文案不能留空")
			}
		}
		if text != "" {
			if err = remakeReplaceCopy(&t.Prompt, t.Copy, text); err != nil {
				return err
			}
			if err = remakeReplaceCopy(&t.Sound, t.Copy, text); err != nil {
				return err
			}
			t.Copy = text
		}
		if v := targets["subject"]; v != "" {
			t.Subject = v
		}
		if v := targets["scene"]; v != "" {
			t.Scene = v
		}
		t.Prompt = enhance(t.Prompt, text)
		if t.FirstPrompt != "" {
			t.FirstPrompt = enhance(t.FirstPrompt, "")
		}
		if t.LastPrompt != "" {
			t.LastPrompt = enhance(t.LastPrompt, "")
		}
		budget -= len(t.Prompt) + len(t.FirstPrompt) + len(t.LastPrompt) + len(t.Subject) + len(t.Scene) + len(t.Copy) + len(t.Sound)
		if budget < 0 || t.duration() > 9007199254740991-total {
			return BadAuthRequest("改编后内容或时长超出范围")
		}
		total += t.duration()
	}
	if seconds > 0 {
		target := int64(math.Round(seconds * 1000))
		if p.Kind != "video" || target < int64(max(1, len(p.Shots))) {
			return BadAuthRequest("请核对视频目标时长")
		}
		var elapsed, previous int64
		for i, t := range p.Shots {
			elapsed += t.duration()
			share := float64(i+1) / float64(len(p.Shots))
			if total > 0 {
				share = float64(elapsed) / float64(total)
			}
			end := min(target-int64(len(p.Shots)-1-i), max(previous+1, int64(math.Round(float64(target)*share))))
			duration := end - previous
			p.Shots[i].DurationMs = &duration
			previous = end
		}
		p.Prompt = mcpRemakeDirective(p.Prompt, "目标时长", fmt.Sprintf("%g 秒，保持原有镜头顺序与节奏比例", seconds))
	}
	return nil
}

func (source mcpRemakePlan) reusable() mcpRemakePlan {
	// 与网页 reusableTemplate 一致，仅复用镜头语言，不携带案例中的人物和素材。
	p := mcpRemakePlan{Kind: source.Kind, Summary: source.Summary, Prompt: source.Prompt, Style: source.Style, Continuity: source.Continuity, Shots: []mcpRemakeShot{}}
	for i, part := range source.Shots {
		shot := mcpRemakeShot{ID: fmt.Sprintf("part-%d", i+1), Title: part.Title, Prompt: part.Prompt, Motion: part.Motion, Action: part.Action, Light: part.Light, Rhythm: part.Rhythm}
		if d := part.duration(); source.Kind == "video" && (d > 0 || part.DurationMs != nil) {
			shot.DurationMs = &d
		}
		p.Shots = append(p.Shots, shot)
	}
	return p
}
