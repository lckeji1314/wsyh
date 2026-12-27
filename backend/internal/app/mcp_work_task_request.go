package app

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/canvas/contract"
	"yingce/backend/internal/model"
)

// 每次构造新的字段，数字人和复刻可各自收窄工具接受的规格。
func mcpCreativeModelFields() map[string]any {
	return map[string]any{"selection": mcpModelSelectionSchema(), "options": mcpObject(mcpCreativeOptionFields())}
}

func mcpCreativeOptionFields() map[string]any {
	text := func(maxLength int) map[string]any {
		return map[string]any{"type": "string", "minLength": 1, "maxLength": maxLength}
	}
	return map[string]any{
		"size": text(100), "quality": text(100), "imageResolution": text(100),
		"transparentBackground": map[string]any{"type": "boolean"},
		"durationSeconds":       map[string]any{"type": "integer", "minimum": 1, "maximum": 3600},
		"resolution":            text(100), "generateAudio": map[string]any{"type": "boolean"},
		"promptOptimization": map[string]any{"type": "boolean"}, "watermark": map[string]any{"type": "boolean"},
		"firstResourceId": text(36), "lastResourceId": text(36),
		"audioMode":  map[string]any{"type": "string", "enum": []string{"tts"}},
		"audioVoice": text(256), "voiceProfileId": text(36),
		"audioSpeed":  map[string]any{"type": "number", "minimum": 0.25, "maximum": 4},
		"audioFormat": text(40), "audioLanguage": text(100), "audioDialect": text(100), "audioInstructions": text(2000),
		"thinkingLevel": map[string]any{"type": "string", "enum": []string{"auto", "deep", "off", "minimal", "low", "medium", "high", "max"}},
	}
}

type mcpCreativeOptions struct {
	contract.Options
	FirstResourceID string `json:"firstResourceId"`
	LastResourceID  string `json:"lastResourceId"`
	VoiceProfileID  string `json:"voiceProfileId"`
	ThinkingLevel   string `json:"thinkingLevel"`
}

// 部分选项取自网页保存的制作记录，不能只依赖工具入口的 JSON Schema。
func parseMCPCreativeOptions(args map[string]any, mode string) (mcpCreativeOptions, error) {
	var options mcpCreativeOptions
	raw, exists := args["options"]
	fields, ok := raw.(map[string]any)
	if exists && (!ok || fields == nil) {
		return options, BadAuthRequest("options 必须为对象")
	}
	allowed := mcpCreativeOptionFields()
	values := maps.Clone(fields)
	for key, value := range fields {
		if allowed[key] == nil || value == nil || mode == "text" && key != "thinkingLevel" {
			return options, BadAuthRequest("当前任务不接受此模型选项")
		}
		if v, ok := value.(string); ok {
			limit := intValue(allowed[key].(map[string]any)["maxLength"])
			if strings.TrimSpace(v) == "" || strings.TrimSpace(v) != v || strings.Contains(v, "://") || mcpRecordPrivate(v) || limit > 0 && utf8.RuneCountInString(v) > limit {
				return options, BadAuthRequest("请检查模型选项长度并移除链接、凭据和首尾空白")
			}
		}
	}
	if speed, ok := fields["audioSpeed"]; ok {
		v, valid := numericScalar(speed)
		if _, isString := speed.(string); isString || !valid || !(v >= 0.25 && v <= 4) {
			return options, BadAuthRequest("语速超出支持范围")
		}
		values["audioSpeed"] = providerConfigOptionValue(v)
	}
	if exists {
		b, err := json.Marshal(values)
		if err != nil || json.Unmarshal(b, &options) != nil {
			return options, BadAuthRequest("请检查模型选项类型")
		}
	}
	if mode == "text" {
		return options, ValidateThinkingLevelRequest(options.ThinkingLevel)
	}
	if options.ThinkingLevel != "" || mode != "audio" && options.VoiceProfileID != "" || mode != "video" && (options.FirstResourceID != "" || options.LastResourceID != "") {
		return options, BadAuthRequest("模型选项与当前任务类型不符")
	}
	if options.LastResourceID != "" && (options.FirstResourceID == "" || options.FirstResourceID == options.LastResourceID) {
		return options, BadAuthRequest("使用尾帧时须指定不同的首帧图片")
	}
	if seconds := options.DurationSeconds; seconds != nil && (*seconds < 1 || *seconds > 3600 || *seconds != float64(int(*seconds))) {
		return options, BadAuthRequest("视频时长必须为有效的整数秒数")
	}
	if mode == "audio" {
		if options.AudioMode != nil && *options.AudioMode != "tts" {
			return options, BadAuthRequest("配音只支持文字朗读")
		}
		if options.AudioVoice != nil && (options.VoiceProfileID != "" || strings.HasPrefix(*options.AudioVoice, "profile:")) {
			return options, BadAuthRequest("请使用 audioVoice 指定系统音色，或仅用 voiceProfileId 指定本人音色档案")
		}
		options.AudioMode = ptr("tts")
	}
	return options, nil
}

// 按当前分组读取所选模型。逻辑模型按公开规格分段，具体渠道仍由 CreateTask 按实际输入和音色选择。
func (s *Service) mcpCreativeModel(userID string, args map[string]any, mode string) (string, *ModelCapabilityConfig, error) {
	key, channelID, logicalID, err := mcpParseModelSelection(args)
	if err != nil {
		return "", nil, err
	}
	return s.mcpCreativeSelectedModel(userID, mode, key, channelID, logicalID)
}

func (s *Service) mcpCreativeSelectedModel(userID, mode, key, channelID, logicalID string) (string, *ModelCapabilityConfig, error) {
	if strings.TrimSpace(userID) == "" {
		return "", nil, Unauthorized("请先登录")
	}
	access, err := s.userGroupAccess(userID)
	if err != nil {
		return "", nil, err
	}
	if logicalID != "" {
		if err = s.RequireFeature(FeatureFrontendModels); err != nil {
			return "", nil, err
		}
		snapshot, err := s.routeCatalogSnapshot()
		if err != nil {
			return "", nil, err
		}
		item, ok := snapshot.Models[logicalID]
		if !ok || item.ProductSpec.Capability != mode {
			return "", nil, InvalidModelSelection("所选逻辑模型不可用或能力不匹配")
		}
		policy, err := s.creditPolicy()
		if err != nil {
			return "", nil, err
		}
		item, visible, err := s.groupLogicalModel(policy, access, item)
		if err != nil {
			return "", nil, err
		}
		if !visible || !hasHealthyCachedRoute(s, item.Routes) || !logicalModelCapabilityCovered(item.ProductSpec, availableCachedRouteSpecs(item.Routes)) {
			return "", nil, InvalidModelSelection("所选逻辑模型当前不可用")
		}
		profile, err := s.mcpCreativeLogicalProfile(item)
		return logicalID, profile, err
	}
	_, item, err := s.loadSystemChannelSelectionModel(access, map[string]any{"channelId": channelID, "model": key})
	if err != nil {
		return "", nil, err
	}
	if item.ModelKey != key || item.Capability != mode || mode == "audio" && !mcpCreativeSpeechProtocol(item.Protocol) {
		return "", nil, InvalidModelSelection("请从模型目录选择与任务匹配的可用模型，配音须使用文字朗读模型")
	}
	profile, err := normalizedChannelModelCapability(item, s.protocolRegistry())
	if err != nil {
		return "", nil, err
	}
	// 旧版朗读协议没有声明式参数，其他模式需要对应的能力合同。
	if profile == nil && mode == "audio" {
		profile = &ModelCapabilityConfig{Version: 1}
	}
	if profile == nil || mode == "video" && profile.Video == nil || mode == "image" && profile.Image == nil || mode == "text" && profile.Text == nil {
		return "", nil, InvalidModelSelection("所选模型未声明本次任务所需的能力")
	}
	if profile.Video != nil && profile.Video.Processing != nil {
		return "", nil, InvalidModelSelection("请选择视频生成模型")
	}
	return channelID + "::" + key, profile, nil
}

func mcpCreativeSpeechProtocol(protocol model.ChannelInterfaceType) bool {
	switch protocol {
	case model.ChannelInterfaceOpenAIAudio, model.ChannelInterfaceMiniMaxSpeech, model.ChannelInterfaceDoubaoStreamingTTS, model.ChannelInterfaceEvoLinkQwenAudioTTS:
		return true
	}
	return false
}

func (s *Service) mcpCreativeLogicalProfile(item cachedLogicalModel) (*ModelCapabilityConfig, error) {
	spec := item.ProductSpec
	profile := &ModelCapabilityConfig{Version: 1}
	switch spec.Capability {
	case "text":
		r := TextReferenceConfig{MaxImages: spec.Inputs["image"].Max, MaxVideos: spec.Inputs["video"].Max}
		maxOutput := 0
		// 逻辑规格不含文件大小。按可用线路中较严的限制分批，避免报价与派发选择不同线路时超限。
		for _, route := range item.Routes {
			if !route.Route.Enabled || route.Route.Weight <= 0 {
				continue
			}
			config, err := normalizedChannelModelCapability(&route.ChannelModel, s.protocolRegistry())
			if err != nil {
				return nil, err
			}
			if config == nil || config.Text == nil {
				continue
			}
			if maxOutput == 0 || config.Text.MaxOutputTokens < maxOutput {
				maxOutput = config.Text.MaxOutputTokens
			}
			limits := config.Text.References
			if limits.MaxImages > 0 && limits.MaxImageBytes > 0 && (r.MaxImageBytes == 0 || limits.MaxImageBytes < r.MaxImageBytes) {
				r.MaxImageBytes = limits.MaxImageBytes
			}
			if limits.MaxVideos > 0 && limits.MaxVideoBytes > 0 && (r.MaxVideoBytes == 0 || limits.MaxVideoBytes < r.MaxVideoBytes) {
				r.MaxVideoBytes = limits.MaxVideoBytes
			}
			if limits.PromptMaxChars > 0 && (r.PromptMaxChars == 0 || limits.PromptMaxChars < r.PromptMaxChars) {
				r.PromptMaxChars = limits.PromptMaxChars
			}
		}
		profile.Text = &TextCapabilityConfig{References: r, MaxOutputTokens: maxOutput}
	case "image":
		profile.Image = &ImageCapabilityConfig{References: ImageReferenceConfig{MaxImages: spec.Inputs["image"].Max}, Parameters: spec.ImageParameters}
	case "video":
		v := &VideoCapabilityConfig{Operations: spec.Operations, Ratios: stringSlice(spec.Options["size"].Values), Resolutions: stringSlice(spec.Options["vquality"].Values)}
		v.References = VideoReferenceConfig{MinImages: spec.Inputs["image"].Min, MaxImages: spec.Inputs["image"].Max, MaxVideos: spec.Inputs["video"].Max, MaxAudios: spec.Inputs["audio"].Max}
		c, enabled := spec.Options["videoGenerateAudio"]
		v.GenerateAudio.Supported = enabled && matchOptionConstraint("videoGenerateAudio", c, true)
		duration, supported := spec.Options["videoSeconds"]
		v.DurationSupported = &supported
		if supported {
			if len(duration.Values) > 0 {
				v.Duration.Selection = "enum"
				for _, value := range duration.Values {
					if n, ok := numericScalar(value); ok && n == float64(int(n)) {
						v.Duration.Values = append(v.Duration.Values, int(n))
					}
				}
				if len(v.Duration.Values) > 0 {
					v.Duration.Default = v.Duration.Values[0]
				}
			} else if duration.Min != nil && duration.Max != nil {
				step := 1
				if duration.Step != nil {
					step = int(*duration.Step)
				}
				v.Duration = VideoDurationConfig{Selection: "range", Min: int(*duration.Min), Max: int(*duration.Max), Step: step, Default: int(*duration.Min)}
			}
			if n, ok := numericScalar(item.Defaults["videoSeconds"]); ok {
				v.Duration.Default = int(n)
			}
			if err := validateVideoDuration(v.Duration); err != nil {
				return nil, err
			}
		}
		profile.Video = v
	case "audio":
		for _, route := range item.Routes {
			if route.Route.Enabled && route.Route.Weight > 0 && !mcpCreativeSpeechProtocol(route.ChannelModel.Protocol) {
				return nil, InvalidModelSelection("配音请选择文字朗读模型")
			}
		}
		profile.Audio = spec.Audio
	}
	return profile, nil
}

// 素材按本人 ID 批量读取，按请求次序组装。不得采用调用方提供的地址、大小或时长。
func (s *Service) mcpCreativeReferences(ctx context.Context, userID, mode string, ids []string, options mcpCreativeOptions, profile *ModelCapabilityConfig) (map[string]any, error) {
	// 校验合同中图片、视频和音频各自最多 100 份，先限制批量查询规模。
	if len(ids) > 300 {
		return nil, BadAuthRequest("参考素材数量超限")
	}
	if mode == "audio" && len(ids) > 0 {
		return nil, BadAuthRequest("文字朗读不使用参考素材")
	}
	// 不同时间点的静帧可能按内容去重为同一个素材，视觉分析仍需保留各个图号。
	seen := map[string]bool{}
	for _, id := range ids {
		if !mcpModelIdentifier(id, 36) || strings.ContainsAny(id, " /?#:") || (mode != "text" && seen[id]) {
			return nil, BadAuthRequest("参考素材编号无效或重复")
		}
		seen[id] = true
	}
	rows, err := s.repo.WithContext(ctx).ResourcesForUserIDs(userID, ids)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]model.Resource, len(rows))
	for _, row := range rows {
		byID[row.ID] = row
	}
	for _, id := range []string{options.FirstResourceID, options.LastResourceID} {
		if id != "" && byID[id].Kind != "image" {
			return nil, BadAuthRequest("首尾帧必须来自本次引用的图片")
		}
	}
	refs := map[string]any{}
	for _, id := range ids {
		row, found := byID[id]
		adapter, known := cloudAgentReferenceAdapters[row.Kind]
		if !found || row.Status != model.ResourceStatusReady || !known || !strings.HasPrefix(strings.ToLower(row.MimeType), adapter.MIMEMajor+"/") {
			return nil, BadAuthRequest("参考素材不存在、尚未就绪或不属于当前账号")
		}
		if mode == "image" && row.Kind != "image" || mode == "text" && row.Kind == "audio" {
			return nil, BadAuthRequest("当前任务不支持该类参考素材")
		}
		list, _ := refs[adapter.PayloadField].([]any)
		if mode == "text" {
			limits := profile.Text.References
			count, size := limits.MaxImages, limits.MaxImageBytes
			if row.Kind == "video" {
				count, size = limits.MaxVideos, limits.MaxVideoBytes
			}
			if len(list) >= count || size > 0 && row.Size > size {
				return nil, BadAuthRequest("参考素材数量或大小超出当前文字模型的识别限制")
			}
		}
		ref := map[string]any{
			"id": id, "name": fmt.Sprintf("%s-%d", row.Kind, len(list)+1), "storageKey": "resource:" + id,
			"type": row.MimeType, "mimeType": row.MimeType, "bytes": row.Size, "width": row.Width, "height": row.Height, "durationMs": row.DurationMs,
		}
		if id == options.FirstResourceID {
			ref["role"] = "first_frame"
		}
		if id == options.LastResourceID {
			ref["role"] = "last_frame"
		}
		refs[adapter.PayloadField] = append(list, ref)
	}
	if options.FirstResourceID != "" && lenAnySlice(refs["referenceVideos"]) > 0 {
		return nil, BadAuthRequest("指定首尾帧时不能同时使用参考视频")
	}
	return refs, nil
}

// 只生成可重新核价的公开请求。实际路由、协议、计价和音色所属渠道在试算和建单时均由 CreateTask 复核。
func (s *Service) makeMCPCreativeTask(ctx context.Context, userID string, args map[string]any, mode, prompt string, resourceIDs []string) (CreateTaskRequest, error) {
	var req CreateTaskRequest
	if err := ctx.Err(); err != nil {
		return req, err
	}
	switch mode {
	case "text", "image", "video", "audio":
	default:
		return req, BadAuthRequest("不支持的创作任务类型")
	}
	prompt = strings.TrimSpace(prompt)
	if prompt == "" || mcpRecordPrivate(prompt) || strings.Contains(prompt, "://") {
		return req, BadAuthRequest("请输入创作内容并移除链接、凭据或内嵌媒体")
	}
	options, err := parseMCPCreativeOptions(args, mode)
	if err != nil {
		return req, err
	}
	key, channelID, logicalID, err := mcpParseModelSelection(args)
	if err != nil {
		return req, err
	}
	_, profile, err := s.mcpCreativeSelectedModel(userID, mode, key, channelID, logicalID)
	if err != nil {
		return req, err
	}
	input, err := s.mcpCreativeReferences(ctx, userID, mode, resourceIDs, options, profile)
	if err != nil {
		return req, err
	}
	metadata := map[string]any{}
	operation := mode
	switch mode {
	case "text":
		if err := validateModelPromptLength("文本", prompt, profile.Text.References.PromptMaxChars); err != nil {
			return req, err
		}
		text := map[string]any{"stream": true}
		if options.ThinkingLevel != "" {
			text["thinkingLevel"] = options.ThinkingLevel
		}
		input["textOptions"] = text
	case "image":
		if err := validateModelPromptLength("图片", prompt, profile.Image.References.PromptMaxChars); err != nil {
			return req, err
		}
		selected := cloudAgentMediaArgs{Mode: mode, ChannelID: channelID, ChannelModelKey: key, LogicalModelID: logicalID}
		if err := s.normalizeCloudAgentImageOptions(&selected, input, true); err != nil {
			return req, err
		}
		options.Count = selected.imageCount
	case "video":
		v := profile.Video
		if options.FirstResourceID != "" {
			operation = "image_to_video"
			metadata["videoStartFrameNodeId"] = options.FirstResourceID
			if options.LastResourceID != "" {
				metadata["videoEndFrameNodeId"] = options.LastResourceID
			}
		} else {
			operation = cloudAgentVideoOperation(v.Operations, v.DefaultOperation, lenAnySlice(input["referenceImages"]), lenAnySlice(input["referenceVideos"]), lenAnySlice(input["referenceAudios"]))
		}
		if operation == "" || len(v.Operations) > 0 && !containsCapabilityString(v.Operations, operation) {
			return req, ModelCapabilityNotSupported("所选视频模型不支持当前参考素材或首尾帧方式")
		}
		metadata["videoEditOperation"] = operation
	case "audio":
		if options.VoiceProfileID != "" {
			voice, err := s.ownedVoice(userID, options.VoiceProfileID)
			if err != nil {
				return req, err
			}
			if channelID != "" && voice.ChannelID != channelID {
				return req, InvalidModelSelection("所选音色不属于当前渠道")
			}
		}
	}
	if mode != "text" {
		spec := contract.GenerationSpec{Version: contract.GenerationVersion, Mode: mode, Prompt: prompt, Options: options.Options, TextInputMode: "prompt-only"}
		if err := spec.Validate(); err != nil {
			return req, BadAuthRequest(err.Error())
		}
	}
	config := options.TaskConfig()
	if channelID != "" {
		config["channelId"], config["model"], config["channelModelKey"] = channelID, key, key
	}
	if options.VoiceProfileID != "" {
		config["voiceProfileId"] = options.VoiceProfileID
	}
	input["mode"], input["prompt"], input["config"], input["metadata"] = mode, prompt, config, metadata
	req = CreateTaskRequest{Type: "canvas_" + mode, Operation: operation, Prompt: prompt, Model: key, LogicalModelID: logicalID, Input: input}
	return req, nil
}
