package app

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"strconv"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

var mcpPersonaFormats = map[string]string{
	"act": "自由表演", "speak": "台词视频", "silent": "静默动作", "drive": "音频参考", "image": "形象设计", "audio": "试听与旁白",
}

type mcpPersonaSegment struct {
	Text             string `json:"text"`
	AudioID          string `json:"audioResourceId,omitempty"`
	RequestedSeconds string `json:"requestedSeconds,omitempty"`
	State            string `json:"state"`
}

// 对应数字人工作台的 PerformanceData，任务和操作编号在提交事务中写入。
type mcpPersonaPlan struct {
	Person       mcpPersona          `json:"person"`
	Format       string              `json:"format"`
	Model        string              `json:"model"`
	Ratio        string              `json:"ratio,omitempty"`
	Resolution   string              `json:"resolution,omitempty"`
	Seconds      string              `json:"seconds,omitempty"`
	Direction    string              `json:"direction"`
	UseMotion    bool                `json:"useMotion"`
	AudioConsent bool                `json:"audioConsent,omitempty"`
	Segments     []mcpPersonaSegment `json:"segments"`
	Jobs         []mcpCreativeJob    `json:"-"`
}

func (p *mcpPersonaPlan) mode() string {
	if p.Format == "image" || p.Format == "audio" {
		return p.Format
	}
	return "video"
}

func (p *mcpPersonaPlan) brief(text string) string {
	if p.Format == "audio" {
		return strings.TrimSpace(text)
	}
	person := p.Person
	lines := []string{mcpPersonaJoin("角色「"+person.Name+"」", person.Identity)}
	add := func(label, value string) {
		if value != "" {
			lines = append(lines, label+value)
		}
	}
	add("形象特征：", person.Appearance)
	if person.ImageID != "" {
		for _, outfit := range person.Outfits {
			if outfit.ImageID == person.ImageID {
				add("本次造型：", mcpPersonaJoin(outfit.Name, outfit.Clothing))
				break
			}
		}
		lines = append(lines, "以指定形象参考图锁定身份、体态、服装与配饰。换角度时保持比例和材质，遮挡后保持朝向与持物手。")
		if person.LockBackground {
			lines = append(lines, "沿用该形象参考图的原始背景、机位和照明关系，保持空间结构稳定，避免另造背景。")
		}
	}
	if !person.LockBackground {
		add("场景：", person.Background)
	}
	add("动作与表演：", person.Performance)
	add("摄影：", person.Camera)
	if p.UseMotion {
		lines = append(lines, "参考视频只用于动作、速度和姿态，保留指定人物与造型。")
	}
	switch p.Format {
	case "image":
		lines = append(lines, "单人定妆照，面部清晰，手部自然，服装纹理可辨，保留完整轮廓，无文字和水印。")
	case "silent":
		lines = append(lines, "以肢体和眼神表达，不说话，闭口，无对白和配乐。")
	case "drive":
		lines = append(lines, "使用参考音频的原始内容、停顿和节奏安排发声和表情，尽量保持声画同步，不添加台词。")
	case "speak":
		lines = append(lines, mcpPersonaJoin("自然换气，逐字说出指定台词，不改词，不配乐。", person.Language, person.VoiceInstructions))
		text = "台词：" + text
	}
	add("", p.Direction)
	if p.Format != "drive" {
		add("", text)
	}
	if p.mode() == "video" {
		lines = append(lines, "不生成字幕、标题或画面文字。动作过程连贯，结束自然停稳。")
	}
	return strings.Join(lines, "\n")
}

var mcpPersonaSentence = regexp.MustCompile(`[^。！？!?；;，,]+[。！？!?；;，,]*|[。！？!?；;，,]+`)

// 作者换行始终分段。开启切分时，标点和长度规则与 splitSpokenText 一致。
func (p *mcpPersonaPlan) split(text string, spoken bool) error {
	if spoken && p.Format != "audio" && p.Format != "speak" {
		return BadAuthRequest("只有台词和旁白支持按标点分段")
	}
	limit := 50
	if seconds, err := strconv.Atoi(p.Seconds); p.Format == "speak" && err == nil {
		limit = max(8, min(50, seconds*4))
	}
	push := func(line string) {
		if t := strings.TrimSpace(line); t != "" {
			p.Segments = append(p.Segments, mcpPersonaSegment{Text: t, State: "ready"})
		}
	}
	for line := range strings.SplitSeq(text, "\n") {
		line = strings.TrimSpace(line)
		if !spoken {
			push(line)
			continue
		}
		var chunk []rune
		for _, sentence := range mcpPersonaSentence.FindAllString(line, -1) {
			rest := []rune(sentence)
			if len(chunk)+len(rest) > limit {
				push(string(chunk))
				chunk = nil
			}
			for len(rest) > limit {
				push(string(rest[:limit]))
				rest = rest[limit:]
			}
			chunk = append(chunk, rest...)
			if len(chunk) >= 20 && strings.ContainsRune("。！？!?；;", chunk[len(chunk)-1]) {
				push(string(chunk))
				chunk = nil
			}
		}
		push(string(chunk))
	}
	return nil
}

func (s *Service) mcpPersonaDrive(ctx context.Context, userID string, p *mcpPersonaPlan, video *VideoCapabilityConfig, args map[string]any) error {
	if stringValue(args["text"]) != "" || args["splitSpoken"] == true {
		return BadAuthRequest("音频参考请使用 tracks 指定各段配音")
	}
	if video.References.MaxAudios < 1 {
		return InvalidModelSelection("请选择支持参考音频的视频模型")
	}
	tracks := creationMaps(args["tracks"])
	if len(tracks) == 0 || len(tracks) > mcpBatchLimit {
		return BadAuthRequest("请选择 1 至 20 段配音")
	}
	ids := make([]string, len(tracks))
	for i, track := range tracks {
		ids[i] = stringValue(track["audioResourceId"])
	}
	rows, err := s.repo.WithContext(ctx).ResourcesForUserIDs(userID, ids)
	if err != nil {
		return err
	}
	selected := mcpInt(args, "segmentIndex")
	if selected < 0 || selected >= len(tracks) {
		return BadAuthRequest("试做片段序号超出范围，从 0 开始计数")
	}
	durations := map[string]int64{}
	for _, r := range rows {
		if r.Kind != "audio" || r.Status != model.ResourceStatusReady {
			continue
		}
		ms := r.DurationMs
		if ms <= 0 && (args["segmentIndex"] == nil || r.ID == ids[selected]) {
			info, err := s.probeStoredResourceMedia(ctx, &r)
			if err == nil {
				ms = info.DurationMs
			}
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		durations[r.ID] = ms
	}
	for i, id := range ids {
		ms, ok := durations[id]
		if !ok {
			return BadAuthRequest(fmt.Sprintf("第 %d 段配音不可用，请重新选择", i+1))
		}
		segment := mcpPersonaSegment{AudioID: id, Text: stringValue(tracks[i]["text"]), State: "ready"}
		if args["segmentIndex"] != nil && selected != i {
			p.Segments = append(p.Segments, segment)
			continue
		}
		limit := video.References.MaxTotalAudioDuration
		if limit != nil && *limit > 0 && ms > int64(*limit)*1000 {
			return BadAuthRequest(fmt.Sprintf("第 %d 段配音超过参考音频时长上限，请先拆分", i+1))
		}
		if videoDurationSupported(video) {
			if ms <= 0 {
				return BadAuthRequest(fmt.Sprintf("无法核实第 %d 段音频的时长，请重新上传后核价", i+1))
			}
			seconds := mcpPersonaDriveSeconds(video.Duration, ms)
			if seconds == 0 {
				return BadAuthRequest(fmt.Sprintf("第 %d 段配音超过最长视频档位，请先拆分或更换模型", i+1))
			}
			segment.RequestedSeconds = strconv.Itoa(seconds)
		}
		p.Segments = append(p.Segments, segment)
	}
	return nil
}

func mcpPersonaDriveSeconds(d VideoDurationConfig, ms int64) int {
	if ms <= 0 {
		return 0
	}
	if d.Selection == "enum" {
		seconds := 0
		for _, v := range d.Values {
			if int64(v)*1000 >= ms && (seconds == 0 || v < seconds) {
				seconds = v
			}
		}
		return seconds
	}
	if d.Step <= 0 || ms > int64(d.Max)*1000 {
		return 0
	}
	target := int((ms + 999) / 1000)
	seconds := d.Min + max(0, (target-d.Min+d.Step-1)/d.Step)*d.Step
	if seconds > d.Max {
		return 0
	}
	return seconds
}

func (s *Service) mcpPersonaAudio(ctx context.Context, userID string, p *mcpPersonaPlan, args, options map[string]any) error {
	if p.Direction != "" || len(options) > 0 {
		return BadAuthRequest("朗读仅使用档案中的声线和语速，请移除画面与表演选项")
	}
	view, err := s.mcpPersonaVoices(ctx, userID, args)
	if err != nil {
		return err
	}
	person := &p.Person
	// 只有未选过音色的档案可使用默认预设，过期、丢失或更换渠道都必须重新选择。
	if person.VoiceID != "" {
		// 网页手工输入授权 ID 时可能仍保留之前的系统预设，制作快照只保留实际声线。
		person.PresetVoice = ""
	} else if person.PresetVoice == "" {
		person.PresetVoice = view.DefaultPreset
	}
	if err := view.check(*person); err != nil {
		return err
	}
	p.Model, person.VoiceModel = view.Model, view.Model
	voice := firstNonEmpty(person.VoiceID, person.PresetVoice)
	if id, ok := strings.CutPrefix(voice, "profile:"); ok {
		options["voiceProfileId"] = id
	} else {
		options["audioVoice"] = voice
	}
	speed, err := strconv.ParseFloat(person.Speed, 64)
	if err != nil {
		return BadAuthRequest("语速无效")
	}
	options["audioMode"], options["audioSpeed"], options["audioFormat"] = "tts", speed, "mp3"
	if instructions := strings.TrimSpace(mcpPersonaJoin(person.Language, person.VoiceInstructions)); instructions != "" {
		options["audioInstructions"] = instructions
	}
	return nil
}

func (s *Service) mcpPersonaVisual(userID string, p *mcpPersonaPlan, args, options map[string]any) (*VideoCapabilityConfig, error) {
	webModel, profile, err := s.mcpCreativeModel(userID, args, p.mode())
	if err != nil {
		return nil, err
	}
	p.Model = webModel
	preset, resolution := p.Person.ImageDefaults, "imageResolution"
	if p.mode() == "video" {
		preset, resolution = p.Person.VideoDefaults, "resolution"
	}
	if preset != nil && preset.Model == p.Model {
		if options["size"] == nil && preset.Ratio != "" {
			options["size"] = preset.Ratio
		}
		if options[resolution] == nil && preset.Resolution != "" {
			options[resolution] = preset.Resolution
		}
		if p.mode() == "video" && p.Format != "drive" && options["durationSeconds"] == nil && preset.Seconds != "" {
			seconds, err := strconv.Atoi(preset.Seconds)
			if err != nil {
				return nil, BadAuthRequest("档案中的视频时长无效，请指定 durationSeconds")
			}
			options["durationSeconds"] = seconds
		}
	}
	p.Ratio, p.Resolution = stringValue(options["size"]), stringValue(options[resolution])
	if p.mode() == "image" {
		return nil, nil
	}
	v := profile.Video
	if v == nil || v.Processing != nil {
		return nil, InvalidModelSelection("请选择视频生成模型")
	}
	if p.Format == "drive" && options["durationSeconds"] != nil {
		return nil, BadAuthRequest("音频参考会按各段时长匹配视频档位，请移除 durationSeconds")
	}
	if p.Format != "drive" && videoDurationSupported(v) && options["durationSeconds"] == nil {
		options["durationSeconds"] = v.Duration.Default
	}
	p.Seconds = stringValue(options["durationSeconds"])
	if v.GenerateAudio.Supported {
		options["generateAudio"] = p.Format != "silent"
	}
	if id := p.Person.ImageID; id != "" && !p.UseMotion && containsCapabilityString(v.Operations, "image_to_video") && (p.Format != "drive" || !containsCapabilityString(v.Operations, "reference_to_video")) {
		options["firstResourceId"] = id
	}
	return v, nil
}

func (s *Service) mcpPersonaProduction(ctx context.Context, userID string, args map[string]any) (*mcpPersonaPlan, error) {
	person, err := s.mcpPersonaCurrent(ctx, userID, args)
	if err != nil {
		return nil, err
	}
	if err = s.checkMCPPersona(ctx, userID, person); err != nil {
		return nil, err
	}
	p := &mcpPersonaPlan{Person: person, Format: stringValue(args["format"]), UseMotion: args["useMotion"] == true, Direction: stringValue(args["direction"])}
	if mcpPersonaFormats[p.Format] == "" || mcpRecordPrivate(args) {
		return nil, BadAuthRequest("请核对制作方式并移除外部链接、凭据和内嵌媒体")
	}
	if p.UseMotion && (p.mode() != "video" || person.MotionID == "") {
		return nil, BadAuthRequest("使用动作参考需要视频模式和档案中的动作视频")
	}
	options := map[string]any{}
	if supplied, ok := args["options"].(map[string]any); ok {
		maps.Copy(options, supplied)
	}
	var video *VideoCapabilityConfig
	if p.mode() == "audio" {
		err = s.mcpPersonaAudio(ctx, userID, p, args, options)
	} else {
		video, err = s.mcpPersonaVisual(userID, p, args, options)
	}
	if err != nil {
		return nil, err
	}
	if p.Format == "drive" {
		err = s.mcpPersonaDrive(ctx, userID, p, video, args)
	} else if args["tracks"] != nil {
		return nil, BadAuthRequest("只有音频参考模式接收 tracks")
	} else {
		err = p.split(stringValue(args["text"]), args["splitSpoken"] == true)
	}
	if err != nil {
		return nil, err
	}
	if len(p.Segments) == 0 || len(p.Segments) > mcpBatchLimit {
		return nil, BadAuthRequest("每次请准备 1 至 20 段内容")
	}
	selected := mcpInt(args, "segmentIndex")
	if selected < 0 || selected >= len(p.Segments) {
		return nil, BadAuthRequest("试做片段序号超出范围，从 0 开始计数")
	}
	for index, segment := range p.Segments {
		if args["segmentIndex"] != nil && selected != index {
			continue
		}
		resources := []string{}
		if p.mode() != "audio" && person.ImageID != "" {
			resources = append(resources, person.ImageID)
		}
		if p.UseMotion {
			resources = append(resources, person.MotionID)
		}
		if segment.AudioID != "" {
			resources = append(resources, segment.AudioID)
		}
		item := maps.Clone(options)
		if segment.RequestedSeconds != "" {
			seconds, err := strconv.Atoi(segment.RequestedSeconds)
			if err != nil || seconds < 1 {
				return nil, BadAuthRequest("无法匹配配音时长，请重新选择视频模型")
			}
			item["durationSeconds"] = seconds
		}
		inputs := map[string]any{"selection": args["selection"], "options": item}
		request, err := s.makeMCPCreativeTask(ctx, userID, inputs, p.mode(), p.brief(segment.Text), resources)
		if err != nil {
			return nil, err
		}
		metadata, ok := request.Input["metadata"].(map[string]any)
		if !ok {
			return nil, BadAuthRequest("缺少数字人任务信息")
		}
		// 图、音同时参考时，支持多模态参考的模型按参考模式处理，避免把人物图强制当作首帧。
		if p.Format == "drive" && person.ImageID != "" && containsCapabilityString(video.Operations, "reference_to_video") {
			request.Operation = "reference_to_video"
			metadata["videoEditOperation"] = request.Operation
		}
		metadata["source"], metadata["personaId"], metadata["personaVersion"], metadata["segmentIndex"] = "digital-human", person.ID, person.Version, index
		p.Jobs = append(p.Jobs, mcpCreativeJob{Index: index, Label: fmt.Sprintf("%s · 第 %d 段", mcpPersonaFormats[p.Format], index+1), Request: request})
	}
	return p, nil
}

// 只在网站完成授权并进入执行阶段后组装持久化快照。
func (p *mcpPersonaPlan) record() (CreativeRecordInput, error) {
	p.AudioConsent = p.Format == "drive"
	raw, err := json.Marshal(p)
	if err != nil {
		return CreativeRecordInput{}, err
	}
	return CreativeRecordInput{Kind: "performance", Name: truncateRunes(p.Person.Name, 100) + " · " + mcpPersonaFormats[p.Format], Data: raw}, nil
}

func (s *Service) mcpPersonaPerformance(tx *repository.Repository, userID string, args map[string]any) (CreativeRecordInput, error) {
	input, ok := args["personaPerformance"].(CreativeRecordInput)
	if !ok || input.Kind != "performance" {
		return CreativeRecordInput{}, BadAuthRequest("缺少待提交的数字人作品快照")
	}
	// 与建单共用事务，防止重新核价后档案又被更新或删除。
	row, err := tx.CreativeRecordForUpdate(userID, stringValue(args["personaId"]))
	if err != nil {
		return CreativeRecordInput{}, creationError(err)
	}
	if row.Kind != "persona" || row.Version != int64(mcpInt(args, "version")) {
		return CreativeRecordInput{}, creationConflict("数字人档案已变化，请重新准备")
	}
	return input, nil
}
