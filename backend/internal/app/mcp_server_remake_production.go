package app

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/prompts"
)

type mcpRemakeSettings struct {
	VideoReference *struct {
		Scope string `json:"scope"`
	} `json:"videoReference,omitempty"`
	Model      string `json:"model"`
	Range      string `json:"range"`
	Mode       string `json:"mode"`
	Ratio      string `json:"ratio,omitempty"`
	Seconds    string `json:"seconds,omitempty"`
	Resolution string `json:"resolution,omitempty"`
	UseMotion  bool   `json:"useMotion,omitempty"`
}

type mcpRemakeRow struct {
	Template           *mcpRemakeTemplateRef `json:"template,omitempty"`
	SourceResourceID   string                `json:"sourceResourceId,omitempty"`
	ID                 string                `json:"id"`
	Title              string                `json:"title"`
	Job                mcpRemakeJob          `json:"job"`
	State              string                `json:"state"`
	ShotID             string                `json:"shotId,omitempty"`
	ExpectedDurationMs int64                 `json:"expectedDurationMs,omitempty"`
	ResourceID         string                `json:"resourceId,omitempty"`
	Text               string                `json:"text,omitempty"`
}

type mcpRemakeJob struct {
	RegionRepair *struct{} `json:"regionRepair,omitempty"`
	Kind         string    `json:"kind"`
	Model        string    `json:"model"`
	Prompt       string    `json:"prompt"`
	Ratio        string    `json:"ratio,omitempty"`
	Resolution   string    `json:"resolution,omitempty"`
	Seconds      string    `json:"seconds,omitempty"`
	Images       []string  `json:"imageResourceIds,omitempty"`
	First        string    `json:"firstResourceId,omitempty"`
	Last         string    `json:"lastResourceId,omitempty"`
	Video        string    `json:"videoResourceId,omitempty"`
	Audio        string    `json:"audioResourceId,omitempty"`
}

func (t *mcpRemakeShot) text() string {
	parts := []string{strings.TrimSpace(t.Prompt)}
	for _, item := range [][2]string{{"主体", t.Subject}, {"场景", t.Scene}, {"道具", t.Props}, {"动作", t.Action}, {"摄影", t.Motion}, {"光影", t.Light}, {"文案", t.Copy}, {"节奏", t.Rhythm}, {"声音", t.Sound}} {
		if item[1] != "" {
			parts = append(parts, item[0]+"："+item[1])
		}
	}
	return mcpRemakeJoin("\n", parts...)
}

var mcpRemakeNumberedLine = regexp.MustCompile(`^第\d+(?:张|镜 · [\d.]+ 秒)\s+`)

// 逐镜制作只带入当前镜头的要求，剔除原全局提示中的逐镜清单、整片时长和整段文案。
func (p *mcpRemakePlan) sharedPrompt() string {
	local := map[string]bool{}
	for _, shot := range p.Shots {
		for _, line := range strings.Split(shot.Prompt, "\n") {
			local[strings.TrimSpace(line)] = true
		}
	}
	var lines []string
	for _, line := range strings.Split(p.Prompt, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "【目标时长】") || strings.HasPrefix(line, "【改编文案】") || local[mcpRemakeNumberedLine.ReplaceAllString(line, "")] {
			continue
		}
		lines = append(lines, line)
	}
	return strings.Join(lines, "\n")
}

func (d *mcpRemakeDraft) personPrompt(useImage bool) string {
	person := d.Persona
	if person == nil {
		return ""
	}
	parts := []string{"角色「" + stringValue(person["name"]) + "」"}
	add := func(label, key string) {
		if v := stringValue(person[key]); v != "" {
			parts = append(parts, label+v)
		}
	}
	add("身份：", "identity")
	add("形象特征：", "appearance")
	lockBackground := person["lockBackground"] != false
	replaceScene := d.Replacements["sceneResourceId"] != ""
	if image := stringValue(person["imageResourceId"]); image != "" {
		outfits, _ := person["outfits"].([]any)
		for _, v := range outfits {
			outfit, _ := v.(map[string]any)
			if outfit["imageResourceId"] == image {
				parts = append(parts, "本次造型："+mcpRemakeJoin("，", stringValue(outfit["name"]), stringValue(outfit["clothing"])))
				break
			}
		}
		if useImage {
			parts = append(parts, prompts.PersonaRules("identity"))
			if lockBackground && !replaceScene {
				parts = append(parts, prompts.PersonaRules("background"))
			}
		}
	}
	if !lockBackground && !replaceScene {
		add("场景：", "background")
	}
	add("动作与表演：", "performance")
	add("摄影：", "camera")
	return strings.Join(parts, "\n")
}

func (d *mcpRemakeDraft) jobReferences(settings *mcpRemakeSettings, t *mcpRemakeShot, job *mcpRemakeJob) (string, error) {
	if settings.Mode == "prompt" {
		return "", nil
	}
	first, last := t, t
	if first == nil && len(d.Plan.Shots) > 0 {
		first, last = &d.Plan.Shots[0], &d.Plan.Shots[len(d.Plan.Shots)-1]
	}
	roles := map[string][]string{}
	add := func(id, role string) {
		if id == "" {
			return
		}
		if _, ok := roles[id]; !ok {
			job.Images = append(job.Images, id)
		}
		roles[id] = append(roles[id], role)
	}
	add(stringValue(d.Persona["imageResourceId"]), "数字人身份和造型")
	add(d.Replacements["subjectResourceId"], "替换主体")
	add(d.Replacements["productResourceId"], "目标商品的外观、比例和包装")
	add(d.Replacements["sceneResourceId"], "目标场景")
	add(d.Replacements["styleResourceId"], "色彩和风格")
	var directions []string
	switch settings.Mode {
	case "source":
		if d.Source.Kind == "video" && job.Kind == "video" && d.Source.ResourceID != "" {
			job.Video = d.Source.ResourceID
			directions = append(directions, "视频1为原片，参考节奏、景别变化与运镜，主体、商品和场景优先采用指定替换素材。")
			if t != nil && t.EndMs > t.StartMs {
				directions = append(directions, fmt.Sprintf("仅参考原片 %d 至 %d 毫秒的内容。", t.StartMs, t.EndMs))
			}
		} else {
			id := ""
			if d.Source.Kind == "image" {
				id = d.Source.ResourceID
			} else if first != nil {
				id = firstNonEmpty(first.MiddleResourceID, first.FirstResourceID)
			}
			if id == "" {
				return "", BadAuthRequest("缺少原始素材，请改用其他参考方式")
			}
			add(id, "原作的构图、空间与光影")
		}
	case "references":
		if settings.UseMotion {
			job.Video = stringValue(d.Persona["motionResourceId"])
			if job.Video == "" {
				return "", BadAuthRequest("未提供已授权的动作参考视频")
			}
			directions = append(directions, "视频1为动作参考，只取姿态和运动节奏，保持指定数字人身份。")
		}
	case "first", "pair":
		if len(job.Images) > 1 || settings.Mode == "pair" && len(job.Images) > 0 {
			return "", BadAuthRequest("请移除冲突参考图或切换多图参考模式")
		}
		if len(job.Images) == 1 {
			job.First = job.Images[0]
			job.Images = nil
		} else if first != nil {
			job.First = first.FirstResourceID
		}
		if job.First == "" && d.Source.Kind == "image" {
			job.First = d.Source.ResourceID
		}
		if job.First == "" {
			return "", BadAuthRequest("缺少视频首帧")
		}
		directions = append(directions, "图1为首帧，保持人物和空间朝向连续。")
		if purposes := roles[job.First]; len(purposes) > 0 {
			directions = append(directions, "图1同时用于"+strings.Join(purposes, "、")+"。")
		}
		if settings.Mode == "pair" {
			if last == nil || last.LastResourceID == "" || last.LastResourceID == job.First {
				return "", BadAuthRequest("首尾帧须为两张不同的图片")
			}
			job.Last = last.LastResourceID
			directions = append(directions, "图2为尾帧，动作自然衔接至该画面。")
		}
	default:
		return "", BadAuthRequest("生成参考方式无效")
	}
	if len(job.Images) == 0 && job.Video == "" && job.First == "" {
		return "", BadAuthRequest("缺少参考素材，可切换为纯提示词生成")
	}
	for i, id := range job.Images {
		directions = append(directions, fmt.Sprintf("图%d用于%s。", i+1, strings.Join(roles[id], "、")))
	}
	return strings.Join(directions, "\n"), nil
}

func (d *mcpRemakeDraft) productionPrompt(t *mcpRemakeShot, shared, person, refs string) (string, int64, error) {
	p := d.Plan
	var parts []string
	var duration int64
	if p.Kind == "text" {
		parts = append(parts, "基于分析和改编要求重写文案，直接输出成稿，不复述分析或编造事实。")
		if d.Source.Text != "" {
			parts = append(parts, "原文素材："+d.Source.Text)
		}
	}
	if t != nil {
		if shared != "" {
			parts = append(parts, "全局要求（只制作当前画面）\n"+shared)
		}
		if t.text() == "" && shared == "" {
			return "", 0, BadAuthRequest("请先分析素材或填写逐镜提示词")
		}
		parts = append(parts, t.text())
		if t.FirstPrompt != "" {
			parts = append(parts, "起始画面："+t.FirstPrompt)
		}
		if t.LastPrompt != "" {
			parts = append(parts, "结束画面："+t.LastPrompt)
		}
		duration = t.duration()
		if p.Kind == "video" && duration > 0 {
			parts = append(parts, fmt.Sprintf("本镜目标时长 %g 秒。", float64(duration)/1000))
		}
	} else {
		detail := firstNonEmpty(p.Prompt, p.Summary)
		parts = append(parts, detail)
		hasContent := p.Prompt != "" || p.Copy != "" || d.Source.Text != ""
		timed := true
		for index, shot := range p.Shots {
			text := shot.text()
			if p.Kind == "video" {
				if shot.FirstPrompt != "" {
					text = mcpRemakeJoin("\n", text, "起始画面："+shot.FirstPrompt)
				}
				if shot.LastPrompt != "" {
					text = mcpRemakeJoin("\n", text, "结束画面："+shot.LastPrompt)
				}
			}
			if text != "" {
				hasContent = true
			}
			if shot.duration() > 9007199254740991-duration {
				return "", 0, BadAuthRequest("分镜时长超出范围")
			}
			duration += shot.duration()
			switch p.Kind {
			case "video":
				label := fmt.Sprintf("镜头 %d", index+1)
				// 按改编后的目标时长累计。中途缺少时长时，后续只标明已知的单镜时长。
				if shot.duration() <= 0 {
					timed = false
				} else if timed {
					label += fmt.Sprintf(" · %g–%g 秒", float64(duration-shot.duration())/1000, float64(duration)/1000)
				} else {
					label += fmt.Sprintf(" · %g 秒", float64(shot.duration())/1000)
				}
				text = mcpRemakeJoin(" · ", label, text)
			case "text":
				text = fmt.Sprintf("第 %d 段（按分段修改优先）\n%s", index+1, text)
			}
			parts = append(parts, text)
		}
		if !hasContent {
			return "", 0, BadAuthRequest("请先分析素材或填写创作提示词")
		}
		// 总览中的新文案和原片字幕可能不同。仅逐镜文字完整覆盖时省去重复项。
		var copyLines []string
		for _, shot := range p.Shots {
			if line := strings.TrimSpace(shot.Copy); line != "" {
				copyLines = append(copyLines, line)
			}
		}
		if strings.TrimSpace(p.Copy) != strings.Join(copyLines, "\n") {
			parts = append(parts, p.Copy)
		}
		if p.Kind == "text" {
			parts = append(parts, p.Hook)
		}
	}
	parts = append(parts, p.Style, p.Continuity, person, refs)
	prompt := mcpRemakeJoin("\n", parts...)
	if strings.Contains(prompt, "{{") || strings.Contains(prompt, "}}") {
		return "", 0, BadAuthRequest("请补全未填写的模板字段")
	}
	return prompt, duration, nil
}

var mcpRemakeHasGuard = regexp.MustCompile(`【(负面|禁止)|(^|\n)(避免|禁止|负面约束)|【连续性】[^\n]*禁止`)

// 按本次实际发送的附件选规则。保留完整的用户要求和素材分工，额外指导只在有余量时加入。
func (j *mcpRemakeJob) withProductionRules(prompt string, profile *ModelCapabilityConfig, reserved int) string {
	var mode, guard string
	limit := 0
	switch j.Kind {
	case "image":
		mode, guard = "renderImage", "imageGuard"
		if profile != nil && profile.Image != nil {
			limit = profile.Image.References.PromptMaxChars
		}
	case "video":
		guard = "videoGuard"
		switch {
		case j.Last != "":
			mode = "videoPair"
		case j.First != "":
			mode = "videoFirst"
		case len(j.Images) > 0 || j.Video != "":
			mode = "videoRefs"
		default:
			mode = "videoText"
		}
		if profile != nil && profile.Video != nil {
			limit = profile.Video.References.PromptMaxChars
		}
	default:
		return prompt
	}
	if len(j.Images) == 0 && j.First == "" {
		for _, field := range mcpRemakeFields {
			if field.image {
				prompt = strings.ReplaceAll(prompt, field.label+"参考图中的"+field.label, field.label)
			}
		}
	}
	keys := []string{mode}
	if !mcpRemakeHasGuard.MatchString(prompt) {
		keys = append(keys, guard)
	}
	for _, key := range keys {
		rule := prompts.RemakeRules(key)
		if rule == "" || strings.Contains(prompt, rule) {
			continue
		}
		if limit > 0 && reserved+utf8.RuneCountInString(prompt)+1+utf8.RuneCountInString(rule) > limit {
			break
		}
		prompt += "\n" + rule
	}
	return prompt
}

// 整片选可容纳完整时间表的最短档，逐镜选最近档。时长目标始终留在清单供质检。
func remakeProductionSeconds(video *VideoCapabilityConfig, wanted int64, explicit string, shot bool) (string, error) {
	if video == nil {
		return "", BadAuthRequest("所选视频模型缺少规格")
	}
	if !videoDurationSupported(video) {
		if explicit != "" {
			return "", BadAuthRequest("当前模型不能指定时长")
		}
		return "", nil
	}
	d := video.Duration
	seconds := d.Default
	if explicit != "" {
		n, err := strconv.Atoi(explicit)
		if err != nil || !videoDurationAllowed(d, n) {
			return "", BadAuthRequest("原时长档位不可用，请重新选择")
		}
		seconds = n
	} else if wanted > 0 {
		seconds = mcpPersonaDriveSeconds(d, wanted)
		if shot {
			// mcpPersonaDriveSeconds 给出上方档位，再与最近下方档位比较。
			lower := 0
			if d.Selection == "enum" {
				for _, n := range d.Values {
					if int64(n)*1000 <= wanted && n > lower {
						lower = n
					}
				}
			} else if d.Step > 0 && wanted >= int64(d.Min)*1000 {
				lower = d.Min + (min(int(wanted/1000), d.Max)-d.Min)/d.Step*d.Step
			}
			if seconds == 0 || lower > 0 && wanted-int64(lower)*1000 <= int64(seconds)*1000-wanted {
				seconds = lower
			}
		}
	}
	if !shot && int64(seconds)*1000 < wanted {
		return "", BadAuthRequest("整片时长超过模型档位，请选择逐镜制作或调整目标时长")
	}
	if seconds < 1 || !videoDurationAllowed(d, seconds) {
		return "", BadAuthRequest("请指定可用的视频时长")
	}
	return strconv.Itoa(seconds), nil
}

func (s *Service) buildRemakeProduction(ctx context.Context, userID string, data *mcpRemakeData, args map[string]any) error {
	d := &data.Draft
	kind := d.Plan.Kind
	settings, profile, err := s.remakeSettings(userID, kind, args)
	if err != nil {
		return err
	}
	budget := 2 << 20
	rows, err := d.productionRows(ctx, settings, profile, &budget, 0)
	if err != nil {
		return err
	}
	// 制作单只保存必要的帧引用，完整证据仍在来源草稿内。
	data.Type, data.Settings, data.Rows = "production", settings, rows
	data.PendingAnalysis, d.Evidence = nil, nil
	return nil
}

func (s *Service) remakeSettings(userID, kind string, args map[string]any) (*mcpRemakeSettings, *ModelCapabilityConfig, error) {
	model, profile, err := s.mcpCreativeModel(userID, args, kind)
	if err != nil {
		return nil, nil, err
	}
	options, _ := args["options"].(map[string]any)
	if _, err = parseMCPCreativeOptions(args, kind); err != nil {
		return nil, nil, err
	}
	settings := &mcpRemakeSettings{Model: model, Range: stringValue(args["range"]), Mode: stringValue(args["mode"]), UseMotion: args["useMotion"] == true,
		Ratio: stringValue(options["size"]), Seconds: stringValue(options["durationSeconds"]), Resolution: stringValue(options["resolution"])}
	if kind == "text" && settings.Mode != "prompt" || kind != "video" && (settings.Mode == "first" || settings.Mode == "pair" || settings.Seconds != "" || settings.Resolution != "") || kind != "image" && options["imageResolution"] != nil || settings.UseMotion && (settings.Mode != "references" || kind != "video") {
		return nil, nil, BadAuthRequest("参考方式或规格与复刻输出类型不符")
	}
	if kind == "image" {
		settings.Resolution = stringValue(options["imageResolution"])
	}
	return settings, profile, nil
}

func (d *mcpRemakeDraft) productionRows(ctx context.Context, settings *mcpRemakeSettings, profile *ModelCapabilityConfig, budget *int, reserved int) ([]mcpRemakeRow, error) {
	model, kind := settings.Model, d.Plan.Kind
	perShot := settings.Range == "shots" && len(d.Plan.Shots) > 0
	count := 1
	shared := ""
	if perShot {
		count = len(d.Plan.Shots)
		shared = d.Plan.sharedPrompt()
	}
	person := d.personPrompt(settings.Mode != "prompt")

	rows := make([]mcpRemakeRow, 0, count)
	for i := 0; i < count; i++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		row := mcpRemakeRow{ID: strconv.Itoa(i + 1), Title: "完整作品", State: "ready", Job: mcpRemakeJob{Kind: kind, Model: model, Ratio: settings.Ratio, Resolution: settings.Resolution}}
		var shot *mcpRemakeShot
		if perShot {
			shot = &d.Plan.Shots[i]
			row.ShotID = shot.ID
			row.Title = firstNonEmpty(shot.Title, "镜头 "+row.ID)
		}
		refs, err := d.jobReferences(settings, shot, &row.Job)
		if err != nil {
			return nil, err
		}
		prompt, duration, err := d.productionPrompt(shot, shared, person, refs)
		if err != nil {
			return nil, err
		}
		prompt = row.Job.withProductionRules(prompt, profile, reserved)
		*budget -= len(prompt) + len(row.Title) + len(model) + 80
		if *budget < 0 {
			return nil, BadAuthRequest("制作清单超过 2 MB，请缩短通用提示词")
		}
		row.Job.Prompt = prompt
		if kind == "video" {
			row.Job.Seconds, err = remakeProductionSeconds(profile.Video, duration, settings.Seconds, perShot)
			if err != nil {
				return nil, err
			}
			row.ExpectedDurationMs = duration
			if duration == 0 {
				explicit, _ := strconv.ParseInt(settings.Seconds, 10, 64)
				row.ExpectedDurationMs = explicit * 1000
			}
		}
		rows = append(rows, row)
	}
	return rows, nil
}

func (j *mcpRemakeJob) requestOptions(profile *ModelCapabilityConfig) (map[string]any, []string, error) {
	options := map[string]any{}
	var ids []string
	if j.Ratio != "" {
		options["size"] = j.Ratio
	}
	if j.Resolution != "" {
		if j.Kind == "image" {
			options["imageResolution"] = j.Resolution
		} else {
			options["resolution"] = j.Resolution
		}
	}
	if j.Seconds != "" {
		n, err := strconv.Atoi(j.Seconds)
		if err != nil || j.Kind != "video" || profile.Video == nil || !videoDurationSupported(profile.Video) || !videoDurationAllowed(profile.Video.Duration, n) {
			return nil, nil, BadAuthRequest("清单的视频时长档位已不可用")
		}
		options["durationSeconds"] = n
	}
	if j.First != "" {
		ids = append(ids, j.First)
		options["firstResourceId"] = j.First
	}
	if j.Last != "" {
		ids = append(ids, j.Last)
		options["lastResourceId"] = j.Last
	}
	ids = append(ids, j.Images...)
	if j.Video != "" {
		ids = append(ids, j.Video)
	}
	if j.Audio != "" {
		ids = append(ids, j.Audio)
	}
	return options, ids, nil
}

func (s *Service) remakeProductionJobs(ctx context.Context, userID string, data *mcpRemakeData, args map[string]any) ([]mcpCreativeJob, error) {
	kind := data.Draft.Plan.Kind
	model, profile, err := s.mcpCreativeModel(userID, args, kind)
	if err != nil {
		return nil, err
	}
	if data.Settings == nil || data.Settings.Model != model {
		return nil, BadAuthRequest("请使用清单保存的模型，换模型请重新建立制作清单")
	}
	for i, row := range data.Rows {
		if row.ID != strconv.Itoa(i+1) || row.Job.Kind != kind || row.Job.Model != model || !slices.Contains([]string{"ready", "pending", "done", "failed"}, row.State) {
			return nil, BadAuthRequest("制作清单与模型或行号不一致")
		}
		if row.State == "pending" {
			return nil, BadAuthRequest("已有制作任务待同步，请先查询进度")
		}
	}
	ids, _ := args["rowIds"].([]any)
	if len(ids) == 0 || len(ids) > mcpBatchLimit {
		return nil, BadAuthRequest("请选择 1 到 20 个制作项目")
	}
	jobs := make([]mcpCreativeJob, 0, len(ids))
	for _, raw := range ids {
		id, err := strconv.Atoi(stringValue(raw))
		if err != nil || id < 1 || id > len(data.Rows) {
			return nil, BadAuthRequest("请选择清单中有效的行号")
		}
		row := data.Rows[id-1]
		job := row.Job
		if row.State == "done" || row.ResourceID != "" || row.Text != "" {
			return nil, BadAuthRequest("所选行已有作品，请只选择未完成的行")
		}
		if job.RegionRepair != nil {
			return nil, BadAuthRequest("局部返修需要核对选区和合成预览，请回到复刻页面提交")
		}
		if ref := data.Settings.VideoReference; ref != nil && ref.Scope == "shot" && data.Settings.Mode == "source" && row.ShotID != "" && (job.Video == "" || job.Video == data.Draft.Source.ResourceID) {
			return nil, BadAuthRequest("请回到复刻页面准备并核对本镜参考片段")
		}
		if strings.TrimSpace(job.Prompt) == "" || strings.Contains(job.Prompt, "{{") || strings.Contains(job.Prompt, "}}") {
			return nil, BadAuthRequest("提示词为空或仍有未填写的模板字段")
		}
		options, refs, err := job.requestOptions(profile)
		if err != nil {
			return nil, err
		}
		if seconds, ok := options["durationSeconds"].(int); ok && row.ShotID == "" && int64(seconds)*1000 < row.ExpectedDurationMs {
			return nil, BadAuthRequest("当前时长档位不足以完成整片")
		}
		requestArgs := map[string]any{"selection": args["selection"], "options": options}
		req, err := s.makeMCPCreativeTask(ctx, userID, requestArgs, kind, job.Prompt, refs)
		if err != nil {
			return nil, mcpBatchItemError(id-1, err)
		}
		images := len(job.Images)
		if job.First != "" {
			images++
		}
		if job.Last != "" {
			images++
		}
		if lenAnySlice(req.Input["referenceImages"]) != images || (lenAnySlice(req.Input["referenceVideos"]) > 0) != (job.Video != "") || (lenAnySlice(req.Input["referenceAudios"]) > 0) != (job.Audio != "") {
			return nil, BadAuthRequest("制作清单引用的素材与图片、视频或音频用途不符")
		}
		meta, _ := req.Input["metadata"].(map[string]any)
		if meta == nil {
			return nil, BadAuthRequest("制作任务缺少必要元数据")
		}
		meta["source"], meta["stage"], meta["rowId"] = "remake", "production", row.ID
		jobs = append(jobs, mcpCreativeJob{Index: id - 1, Label: "第 " + row.ID + " 项 · " + mcpEcommerceText(row.Title), Request: req})
	}
	return jobs, nil
}
