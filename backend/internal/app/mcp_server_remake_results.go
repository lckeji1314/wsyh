package app

import (
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"yingce/backend/internal/model"
)

// 保持与网页 reverse-prompt.ts 同一份三段式输出合同。模型只负责描述。
// 指向实体素材的字段不参与反序列化，取证时刻、镜号和图片均取自持久化快照。
type mcpRemakeReverseResult struct {
	Overview *struct {
		Summary     string `json:"摘要"`
		Style       string `json:"视觉基调"`
		Continuity  string `json:"连续性"`
		Copy        string `json:"文案"`
		Hook        string `json:"吸引力分析"`
		Uncertainty string `json:"待核实"`
	} `json:"视频总览"`
	Prompt string `json:"全局Prompt"`
	Shots  []struct {
		Index       json.RawMessage `json:"序号"`
		Title       string          `json:"标题"`
		Facts       string          `json:"结构化描述"`
		Subject     string          `json:"主体"`
		Scene       string          `json:"场景"`
		Props       string          `json:"道具"`
		Light       string          `json:"构图光影"`
		Printed     string          `json:"画内文字"`
		Subtitle    string          `json:"后期字幕"`
		Copy        string          `json:"排版文案"`
		FirstPrompt string          `json:"首帧Prompt"`
		LastPrompt  string          `json:"尾帧Prompt"`
		Uncertainty string          `json:"待核实"`
		Core        *struct {
			Motion    string `json:"摄影机位"`
			Action    string `json:"动作轨迹"`
			Rhythm    string `json:"转场方式"`
			Dialogue  string `json:"台词"`
			Narration string `json:"旁白"`
			Audio     struct {
				Environment string `json:"环境音"`
				Effects     string `json:"拟音"`
				Music       string `json:"BGM"`
			} `json:"音效设计"`
			Prompt string `json:"单镜头Prompt"`
		} `json:"核心参数"`
	} `json:"镜头拆解"`
}

func mcpRemakeCanMerge(draft *mcpRemakeDraft) bool {
	ev := draft.Evidence
	if ev == nil {
		return false
	}
	for _, plan := range []*mcpRemakePlan{&draft.Original, &draft.Plan} {
		if plan.Kind != "video" || len(plan.Shots) != len(ev.Shots) {
			return false
		}
		for i, t := range plan.Shots {
			s := ev.Shots[i]
			if s.StartMs != t.StartMs || s.EndMs != t.EndMs || s.First.ResourceID != t.FirstResourceID || s.Last.ResourceID != t.LastResourceID || s.Middle.ResourceID != t.MiddleResourceID || (t.ID != fmt.Sprintf("shot-%d", s.Index) && t.ID != fmt.Sprintf("cut-%d", s.Index)) {
				return false
			}
		}
	}
	return true
}

func mcpRemakeText(value string) string {
	value = strings.TrimSpace(value)
	if value == "无" || strings.EqualFold(value, "none") {
		return ""
	}
	return value
}

func mcpRemakeJoin(sep string, parts ...string) string {
	var result []string
	for _, item := range parts {
		if v := strings.TrimSpace(item); v != "" {
			result = append(result, v)
		}
	}
	return strings.Join(result, sep)
}

func mcpRemakeWithoutPrinted(value string, printed map[string]bool) string {
	var lines []string
	for _, line := range strings.Split(mcpRemakeText(value), "\n") {
		if !printed[strings.TrimSpace(line)] {
			lines = append(lines, line)
		}
	}
	return strings.TrimSpace(strings.Join(lines, "\n"))
}

var mcpRemakeFactSeparator = regexp.MustCompile(`\]\s*\+\s*\[`)

// 只有全部选中项都因当前证据缺失而无法判断时，才允许保留一个无文字的镜头。
func (b mcpRemakeAnalysisBatch) unavailable(input mcpRemakeShotInput) bool {
	if b.Options.Mode != "custom" || len(b.Options.Modules) == 0 {
		return false
	}
	missing := false
	for _, module := range b.Options.Modules {
		switch module {
		case "关键帧提取":
			continue
		case "运镜分析", "动作分析":
			if input.motion {
				return false
			}
		case "剪辑节奏":
			if input.motion && input.adjacent {
				return false
			}
		case "声音分析":
			if input.audible {
				return false
			}
		case "首尾帧提示词":
			if input.first || input.last {
				return false
			}
		default:
			return false
		}
		missing = true
	}
	return missing
}

func (b mcpRemakeAnalysisBatch) parse(raw string, draft *mcpRemakeDraft) (mcpRemakePlan, error) {
	p := mcpRemakePlan{Kind: draft.Source.Kind}
	body := strings.TrimSpace(raw)
	if strings.HasPrefix(body, "```") {
		body = strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(body, "```"), "```"))
		if len(body) >= 4 && strings.EqualFold(body[:4], "json") {
			body = strings.TrimSpace(body[4:])
		}
	}
	var parsed mcpRemakeReverseResult
	if len(body) > 2<<20 || mcpRecordPrivate(body) || json.Unmarshal([]byte(body), &parsed) != nil || parsed.Overview == nil || len(parsed.Shots) != b.To-b.From+1 {
		return p, BadAuthRequest("分析结果不是完整的分镜 JSON，或镜头数量与原片不一致")
	}
	wants := b.Options.wants
	video, visual := p.Kind == "video", p.Kind != "text"
	var inputs []mcpRemakeShotInput
	if video {
		inputs = b.shotInputs(draft.Evidence)
	}
	printed := map[string]bool{}
	for i, row := range parsed.Shots {
		index := b.From + i
		serial := strings.Trim(string(row.Index), "\"")
		n, err := strconv.ParseUint(serial, 10, 32)
		if err != nil || int(n) != index || row.Core == nil {
			return p, BadAuthRequest(fmt.Sprintf("第 %d 镜的原始镜号或核心参数无效", index))
		}
		t := mcpRemakeShot{ID: p.Kind + "-1", Title: draft.Source.Name, MiddleResourceID: draft.Source.ResourceID}
		if video {
			shot := draft.Evidence.Shots[index-1]
			t = mcpRemakeEvidence(shot)
			input := inputs[i]
			t.AnalysisEvidence = input.evidence
			if !b.Video {
				if draft.Evidence.HasAudio {
					t.AnalysisEvidence += "（未送音频）"
				} else {
					t.AnalysisEvidence += "（原片无音轨）"
				}
				if b.Options.continuity() && (index == b.From && b.From > 1 || index == b.To && b.To < len(draft.Evidence.Shots)) {
					t.Uncertainty = "批次外的镜头未送入本次分析，跨批衔接需核对原片"
				}
				if input.motion && (wants("运镜分析") || wants("动作分析")) {
					t.Uncertainty = mcpRemakeJoin("；", t.Uncertainty, "取样间的完整轨迹与速度待核实")
				}
				if input.motion && wants("剪辑节奏") {
					note := "缺少相邻镜头边界画面，无法确认转场"
					if input.adjacent {
						note = "相邻端帧不足以确认转场类型"
					}
					t.Uncertainty = mcpRemakeJoin("；", t.Uncertainty, note)
				}
			}
			if input.motion {
				if wants("运镜分析") {
					t.Motion = mcpRemakeText(row.Core.Motion)
				}
				if wants("动作分析") {
					t.Action = mcpRemakeText(row.Core.Action)
				}
				if input.adjacent && wants("剪辑节奏") {
					t.Rhythm = mcpRemakeText(row.Core.Rhythm)
				}
			} else {
				t.Uncertainty = mcpRemakeJoin("；", t.Uncertainty, "仅单一画面，无法核实运动过程或转场")
			}
			if wants("首尾帧提示词") {
				if input.first {
					t.FirstPrompt = mcpRemakeText(row.FirstPrompt)
				} else {
					t.Uncertainty = mcpRemakeJoin("；", t.Uncertainty, "未提供首帧")
				}
				if input.last {
					t.LastPrompt = mcpRemakeText(row.LastPrompt)
				} else {
					t.Uncertainty = mcpRemakeJoin("；", t.Uncertainty, "未提供尾帧")
				}
			}
			if b.Video && draft.Evidence.HasAudio && !input.audible && wants("声音分析") {
				t.Uncertainty = mcpRemakeJoin("；", t.Uncertainty, "整镜检测为静音，未据画面补写声音")
			}
			if input.audible && wants("声音分析") {
				for _, track := range [][2]string{{"台词", row.Core.Dialogue}, {"旁白", row.Core.Narration}, {"环境音", row.Core.Audio.Environment}, {"拟音", row.Core.Audio.Effects}, {"背景音乐", row.Core.Audio.Music}} {
					if v := mcpRemakeText(track[1]); v != "" {
						t.Sound = mcpRemakeJoin("；", t.Sound, track[0]+" · "+v)
					}
				}
				if t.Sound == "" {
					t.Uncertainty = mcpRemakeJoin("；", t.Uncertainty, "含音轨，未确认可辨声音")
				}
			}
		} else if visual {
			t.AnalysisEvidence = "图1 · 原始图片"
		} else {
			t.AnalysisEvidence = "仅原文"
		}
		if title := mcpRemakeText(row.Title); title != "" {
			t.Title = title
		}
		t.Facts = mcpRemakeText(row.Facts)
		t.Uncertainty = mcpRemakeJoin("；", t.Uncertainty, mcpRemakeText(row.Uncertainty))
		if wants("提示词反推") {
			t.Prompt = mcpRemakeText(row.Core.Prompt)
		}
		if visual {
			if strings.HasPrefix(t.Facts, "[") && strings.HasSuffix(t.Facts, "]") {
				if parts := mcpRemakeFactSeparator.Split(t.Facts[1:len(t.Facts)-1], 6); len(parts) == 5 {
					if !wants("色彩风格") {
						parts[0] = ""
					}
					if !video || !inputs[i].motion || !wants("运镜分析") {
						parts[2] = ""
					}
					if !video || !inputs[i].motion || !wants("动作分析") {
						parts[3] = ""
					}
					t.Facts = mcpRemakeJoin("；", mcpRemakeText(parts[0]), mcpRemakeText(parts[1]), mcpRemakeText(parts[2]), mcpRemakeText(parts[3]))
				}
			}
			if wants("角色提取") {
				t.Subject = mcpRemakeText(row.Subject)
			}
			if wants("场景提取") {
				t.Scene = mcpRemakeText(row.Scene)
			}
			if wants("道具提取") {
				t.Props = mcpRemakeText(row.Props)
			}
			if wants("构图与光影") {
				t.Light = mcpRemakeText(row.Light)
			}
			if wants("字幕识别") || wants("文案拆解") {
				here := map[string]bool{}
				if v := mcpRemakeText(row.Printed); v != "" {
					t.Facts = mcpRemakeJoin("；", t.Facts, "画内文字 · "+v)
					for _, line := range strings.Split(v, "\n") {
						line = strings.TrimSpace(line)
						printed[line], here[line] = true, true
					}
				}
				copyText := row.Copy
				if video {
					copyText = row.Subtitle
				}
				t.Copy = mcpRemakeWithoutPrinted(copyText, here)
			}
		}
		if !(video && b.unavailable(inputs[i])) && mcpRemakeJoin("", t.Facts, t.Prompt, t.Subject, t.Scene, t.Props, t.Light, t.Motion, t.Action, t.Rhythm, t.Sound, t.Copy, t.FirstPrompt, t.LastPrompt) == "" {
			return p, BadAuthRequest(fmt.Sprintf("第 %d 镜没有可用分析内容", index))
		}
		p.Shots = append(p.Shots, t)
	}
	o := parsed.Overview
	p.Summary = firstNonEmpty(mcpRemakeText(o.Summary), p.Shots[0].Title)
	if visual && wants("色彩风格") {
		p.Style = mcpRemakeText(o.Style)
	}
	if video && b.Options.continuity() {
		p.Continuity = mcpRemakeText(o.Continuity)
	}
	if wants("文案拆解") {
		p.Copy = mcpRemakeWithoutPrinted(o.Copy, printed)
	}
	if wants("爆款结构分析") {
		p.Hook = mcpRemakeText(o.Hook)
	}
	if wants("提示词反推") {
		p.Prompt = mcpRemakeText(parsed.Prompt)
		if p.Prompt == "" {
			for _, t := range p.Shots {
				p.Prompt = mcpRemakeJoin("\n", p.Prompt, t.Prompt)
			}
		}
	}
	p.Uncertainty = mcpRemakeText(o.Uncertainty)
	if !visual {
		p.Uncertainty = mcpRemakeJoin("；", "仅分析原文，未观察画面", p.Uncertainty)
	}
	if video && !b.Video {
		p.Uncertainty = mcpRemakeJoin("；", "仅分析抽样帧，未听取原声，无法确认帧间完整运动", p.Uncertainty)
	}
	if video && b.Video && !draft.Evidence.HasAudio {
		p.Uncertainty = mcpRemakeJoin("；", "原片未检测到音轨", p.Uncertainty)
	}
	return p, nil
}

// 所有批次解析并按批准的连续区间校验通过后才更新原稿。分段处理时保留区间外的编辑。
// data 还含任务回执等外层字段，不能反序列化后整笔覆盖。
func mcpApplyRemakeAnalysis(data map[string]any, results []string, tasks []model.Task) error {
	raw, err := json.Marshal(data["draft"])
	var draft mcpRemakeDraft
	if err != nil || json.Unmarshal(raw, &draft) != nil || data["type"] != "draft" || len(results) == 0 || len(tasks) != len(results) {
		return BadAuthRequest("复刻原稿或分析任务不完整")
	}
	total := 1
	if draft.Source.Kind == "video" {
		if err := validateRemakeVideo(&draft); err != nil {
			return err
		}
		total = len(draft.Evidence.Shots)
	}
	p := mcpRemakePlan{Kind: draft.Source.Kind}
	var first, next int
	var options mcpRemakeAnalysisOptions
	for i, task := range tasks {
		var input struct {
			Meta struct {
				Source string                 `json:"source"`
				Stage  string                 `json:"stage"`
				Index  int                    `json:"batchIndex"`
				Count  int                    `json:"batchCount"`
				Batch  mcpRemakeAnalysisBatch `json:"remakeAnalysis"`
			} `json:"metadata"`
		}
		if json.Unmarshal([]byte(task.InputJSON), &input) != nil || input.Meta.Source != "remake" || input.Meta.Stage != "analysis" || input.Meta.Index != i || input.Meta.Count != len(results) {
			return BadAuthRequest("任务与批准的复刻分析批次不匹配")
		}
		b := input.Meta.Batch
		if b.From < 1 || b.To < b.From || b.To > total || i > 0 && b.From != next {
			return BadAuthRequest("分析任务中的原片区间无效")
		}
		if i == 0 {
			first, options = b.From, b.Options
		}
		next = b.To + 1
		part, err := b.parse(results[i], &draft)
		if err != nil {
			return err
		}
		if len(tasks) > 1 {
			for j := range part.Shots {
				part.Shots[j].AnalysisEvidence = fmt.Sprintf("第 %d 批 · %s", i+1, part.Shots[j].AnalysisEvidence)
			}
		}
		p.Shots = append(p.Shots, part.Shots...)
		dst, src := []*string{&p.Summary, &p.Style, &p.Continuity, &p.Hook, &p.Uncertainty}, []string{part.Summary, part.Style, part.Continuity, part.Hook, part.Uncertainty}
		for j, value := range src {
			if !slices.Contains(strings.Split(*dst[j], "\n"), value) {
				*dst[j] = mcpRemakeJoin("\n", *dst[j], value)
			}
		}
		p.Prompt = mcpRemakeJoin("\n", p.Prompt, part.Prompt)
		p.Copy = mcpRemakeJoin("\n", p.Copy, part.Copy)
	}
	if first == 1 && next == total+1 {
		draft.Original, draft.Plan = p, p
	} else {
		if !mcpRemakeCanMerge(&draft) {
			return BadAuthRequest("原始分镜已变化，无法合并分析结果")
		}
		// 分段重算时保留人工调整过的全局指令，移除尚未分析的初始说明。
		extra := ""
		if draft.Plan.Prompt != draft.Original.Prompt {
			extra = draft.Plan.sharedPrompt()
		}
		for _, plan := range []*mcpRemakePlan{&draft.Original, &draft.Plan} {
			if plan.Summary == fmt.Sprintf("已提取 %d 个镜头的时间范围和关键帧，未调用分析模型。", len(plan.Shots)) {
				plan.Summary = ""
			}
			copy(plan.Shots[first-1:next-1], p.Shots)
			plan.Summary = mcpRemakeJoin("\n", plan.Summary, p.Summary)
			plan.Continuity = mcpRemakeJoin("\n", plan.Continuity, p.Continuity)
			plan.Style = firstNonEmpty(plan.Style, p.Style)
			plan.Hook = firstNonEmpty(plan.Hook, p.Hook)
			plan.Uncertainty = mcpRemakeJoin("\n", plan.Uncertainty, p.Uncertainty)
			var prompts, copyLines []string
			for _, shot := range plan.Shots {
				if shot.Prompt != "" {
					prompts = append(prompts, shot.Prompt)
				}
				if shot.Copy != "" {
					copyLines = append(copyLines, shot.Copy)
				}
			}
			plan.Prompt, plan.Copy = strings.Join(prompts, "\n"), strings.Join(copyLines, "\n")
			if plan == &draft.Plan && extra != "" {
				plan.Prompt = mcpRemakeJoin("\n", extra, plan.Prompt)
			}
		}
	}
	target, ok := data["draft"].(map[string]any)
	if !ok {
		return BadAuthRequest("复刻草稿格式无效")
	}
	// 若合并后超过原生记录限制，按分析结果无效处理，仍可解除待处理标记并在任务中心核对原文。
	candidate := maps.Clone(target)
	candidate["original"], candidate["plan"], candidate["options"] = draft.Original, draft.Plan, options
	updated := maps.Clone(data)
	updated["draft"] = candidate
	body, err := json.Marshal(updated)
	if err != nil {
		return err
	}
	if _, err = creativeResourceIDs(CreativeRecordInput{Kind: "remake", Data: body}); err != nil {
		return err
	}
	data["draft"] = candidate
	return nil
}
