package app

import (
	"fmt"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/protocol"
)

// 渠道只能收窄协议能力；类型、展示名称和必填要求始终来自绑定版本。
func configureAudioCapability(audio, settings *protocol.AudioCapabilityConfig) error {
	base, refs := audio.References, settings.References
	if refs.MinAudios < base.MinAudios || refs.MaxAudios > base.MaxAudios || refs.MaxImages > base.MaxImages || refs.MaxVideos > base.MaxVideos {
		return BadAuthRequest("音频模型的素材数量超出协议支持范围")
	}
	audio.References = refs
	fields := make(map[string]*protocol.AudioParameter, len(audio.Parameters))
	for i := range audio.Parameters {
		p := &audio.Parameters[i]
		fields[p.Name] = p
	}
	for _, setting := range settings.Parameters {
		p := fields[setting.Name]
		if p == nil || setting.Type != "" && p.Type != setting.Type {
			return BadAuthRequest("音频参数已变更，请重新选择当前协议支持的参数")
		}
		delete(fields, setting.Name)
		p.Enabled = setting.Enabled
		if !p.IsEnabled() && p.Required {
			return BadAuthRequest("不能关闭必填参数：" + p.Label)
		}
		if setting.Values != nil {
			if len(setting.Values) == 0 && len(p.Values) > 0 || len(setting.Values) > 0 && len(p.Values) == 0 {
				return BadAuthRequest("请检查可选值：" + p.Label)
			}
			values := make([]any, 0, len(setting.Values))
			for _, v := range setting.Values {
				if v == nil || !p.Accepts(v) {
					return BadAuthRequest("可选值超出协议支持范围：" + p.Label)
				}
				values = append(values, p.CanonicalValue(v))
			}
			narrowed := len(values) > 0 && len(values) < len(p.Values)
			p.Values = values
			if narrowed && (p.Default == nil || !p.Accepts(p.Default)) {
				p.Default = values[0]
			}
		}
		if setting.Default != nil {
			if p.Required && p.Type == "boolean" && p.Default == nil {
				return BadAuthRequest("必填确认项不能预设默认值：" + p.Label)
			}
			if !p.Accepts(setting.Default) {
				return BadAuthRequest("默认值超出可选范围：" + p.Label)
			}
			p.Default = p.CanonicalValue(setting.Default)
		}
		p.Pricing = setting.Pricing && p.IsEnabled()
		if p.Pricing && p.Type != "boolean" && len(p.Values) == 0 {
			return BadAuthRequest("仅可按开关或枚举选项定价：" + p.Label)
		}
	}
	// The optional per-channel checks supplement the protocol parameters above.
	if hasAudioRules(settings) {
		audio.RequiredOptions = settings.RequiredOptions
		audio.InstructionsMaxChars, audio.LyricsMaxChars = settings.InstructionsMaxChars, settings.LyricsMaxChars
		audio.PromptMaxChars, audio.PromptLengthUnit = settings.PromptMaxChars, settings.PromptLengthUnit
		audio.Operations, audio.DefaultOperation = settings.Operations, settings.DefaultOperation
		audio.Options, audio.Inputs, audio.Defaults = settings.Options, settings.Inputs, settings.Defaults
	}
	if err := protocol.ValidateAudioCapability(audio); err != nil {
		return BadAuthRequest("音频能力配置无效：" + err.Error())
	}
	return nil
}

// 目录可能只收到部分参数。此处统一计价和请求值，必填项在实际提交时校验。
func resolveAudioParameterValues(audio *protocol.AudioCapabilityConfig, input map[string]any) (map[string]any, error) {
	if audio == nil {
		return input, nil
	}
	values := make(map[string]any, len(input))
	known := 0
	for _, p := range audio.Parameters {
		if !p.IsEnabled() {
			continue
		}
		v, exists := input[p.Name]
		if exists {
			known++
		}
		if v == nil || v == "" {
			v = p.Default
		}
		if v == nil {
			continue
		}
		if !p.Accepts(v) {
			return nil, BadAuthRequest("请检查" + p.Label)
		}
		values[p.Name] = p.CanonicalValue(v)
	}
	if known != len(input) {
		return nil, BadAuthRequest("当前音频模型不支持所选参数，请重新选择")
	}
	return values, nil
}

func audioPriceParameters(audio *protocol.AudioCapabilityConfig) []protocol.ImageParameter {
	if audio == nil {
		return nil
	}
	fields := make([]protocol.ImageParameter, 0, len(audio.Parameters)+1)
	for _, p := range audio.Parameters {
		if p.IsEnabled() && p.Pricing {
			fields = append(fields, p.ImageParameter)
		}
	}
	if audio.References.MaxVideos > 0 {
		fields = append(fields, protocol.ImageParameter{Name: "hasReferenceVideo", Type: "boolean", Label: "是否有参考视频", Pricing: true})
	}
	return fields
}

func audioPriceSelector(parameters []protocol.ImageParameter, intent ModelRequestIntent, defaults bool) map[string]string {
	selector := make(map[string]string, len(parameters))
	for _, p := range parameters {
		if p.Name == "hasReferenceVideo" {
			if count, provided := intent.Inputs["video"]; defaults || provided {
				selector[p.Name] = fmt.Sprint(count > 0)
			}
			continue
		}
		v := intent.AudioParameters[p.Name]
		if defaults && (v == nil || v == "") {
			v = p.Default
		}
		if v != nil {
			selector[p.Name] = fmt.Sprint(p.CanonicalValue(v))
		}
	}
	return selector
}

func audioCapabilityForConfig(config providerConfig) *protocol.AudioCapabilityConfig {
	if config.registry != nil {
		if adapter, ok := config.registry.Resolve(config.InterfaceType); ok {
			return adapter.Metadata().Audio
		}
	}
	return nil
}

func (s *Service) validateAudioTask(input canvasGenerationInput) error {
	registry := s.protocolRegistry()
	channelID := firstNonEmpty(input.Config.ChannelID, systemChannelIDFromBaseURL(input.Config.BaseURL))
	scope, mode := ecommerceAudioContract(input.Metadata)
	if scope != "" {
		if channelID == "" {
			return BadAuthRequest("商品配音和配乐请选择系统模型")
		}
		if input.Config.AudioMode != mode || strings.TrimSpace(input.Prompt) == "" || len(input.ReferenceImages) != 0 || len(input.ReferenceVideos) != 0 || len(input.ReferenceAudios) != 0 {
			return BadAuthRequest("商品配音和配乐仅支持文本输入，请检查生成模式和文案")
		}
	}
	if channelID == "" && input.Config.CapabilityConfig != nil {
		if err := validateAudioTaskCapability(input.Config.CapabilityConfig.Audio, input); err != nil {
			return err
		}
	}
	if channelID != "" {
		item, err := s.repo.ChannelModelByKey(channelID, providerChannelModelKey(input.Config))
		if err != nil || item.Capability != "audio" {
			return BadAuthRequest("当前系统渠道音频模型未配置或已停用")
		}
		speech := item.Protocol == model.ChannelInterfaceOpenAIAudio || item.Protocol == model.ChannelInterfaceMiniMaxSpeech ||
			item.Protocol == model.ChannelInterfaceDoubaoStreamingTTS || item.Protocol == model.ChannelInterfaceEvoLinkQwenAudioTTS
		if scope == "ecommerce-voice" && !speech {
			return BadAuthRequest("商品配音请选择支持文本朗读的系统模型")
		}
		profile, err := normalizedChannelModelCapability(item, registry)
		if err != nil {
			return err
		}
		input.Config.ChannelID = channelID
		input.Config.CapabilityConfig = profile
		input.Config.InterfaceType = string(item.Protocol)
		input.Config.Model = firstNonEmpty(item.ProviderModelKey, item.ModelKey)
		if scope == "ecommerce-music" && (speech || item.Protocol == model.ChannelInterfaceEvoLinkSeedAudio || isWorkflowProviderInterface(string(item.Protocol)) || profile == nil || profile.Audio == nil) {
			return BadAuthRequest("商品配乐请选择支持文本作曲的系统模型")
		}
		if profile != nil && profile.Audio != nil {
			values, err := resolveAudioParameterValues(profile.Audio, input.Config.AudioParameters)
			if err != nil {
				return err
			}
			if scope == "ecommerce-music" {
				if err := validateEcommerceMusic(profile.Audio, values); err != nil {
					return err
				}
			}
			input.Config.AudioParameters = values
			return validateAudioInput(input, profile.Audio)
		}
		// A legacy audio adapter may declare model-level limits without a protocol contract.
		declared, err := DecodeModelCapabilityConfig(item.CapabilityConfigJSON)
		if err != nil {
			return BadAuthRequest("当前音频模型能力配置无效")
		}
		if declared != nil {
			if err := validateAudioTaskCapability(declared.Audio, input); err != nil {
				return err
			}
		}
	}
	adapter, ok := registry.Resolve(input.Config.InterfaceType)
	if !ok || adapter.Metadata().Audio == nil {
		if strings.TrimSpace(input.Prompt) == "" {
			return BadAuthRequest("请填写提示词")
		}
		refs := map[string]any{"referenceImages": make([]any, len(input.ReferenceImages)), "referenceVideos": make([]any, len(input.ReferenceVideos)), "referenceAudios": make([]any, len(input.ReferenceAudios))}
		return validateCloudAgentMediaReferences("audio", refs, input.Config.AudioMode, nil)
	}
	return validateAudioInput(input, adapter.Metadata().Audio)
}

// 只认系统渠道绑定的模型声明。其他音频操作也可能接受提示词并返回音频。
func validateEcommerceMusic(audio *protocol.AudioCapabilityConfig, values map[string]any) error {
	if (audio.Output != "audio" && audio.Output != "mixed") || audio.References.MinAudios > 0 {
		return BadAuthRequest("请选择支持直接按描述作曲的音频模型")
	}
	supported := false
	for _, p := range audio.Parameters {
		if !p.IsEnabled() {
			continue
		}
		switch p.Name {
		case "task_type":
			if p.Type != "string" || (len(p.Values) == 0 && p.Default != "text_to_music") || values[p.Name] != "text_to_music" {
				return BadAuthRequest("商品配乐仅支持按描述作曲")
			}
			supported = true
		case "instrumental":
			if p.Type != "boolean" || values[p.Name] != true {
				return BadAuthRequest("商品配乐请启用纯音乐")
			}
			supported = true
		case "lyrics":
			if p.Required || stringValue(values[p.Name]) != "" {
				return BadAuthRequest("商品配乐不支持歌词")
			}
		}
	}
	if !supported {
		return BadAuthRequest("商品配乐请选择支持文本作曲的系统模型")
	}
	return nil
}

func validateAudioInput(input canvasGenerationInput, audio *protocol.AudioCapabilityConfig) error {
	if err := validateAudioTaskCapability(audio, input); err != nil {
		return err
	}
	request := protocolRequestFromInput(input)
	// Admission sees resource keys before worker hydration supplies URLs.
	request.Images = make([]protocol.MediaReference, len(input.ReferenceImages))
	request.Videos = make([]protocol.MediaReference, len(input.ReferenceVideos))
	request.Audios = make([]protocol.MediaReference, len(input.ReferenceAudios))
	_, err := protocol.ApplyAudioParameters(request, input.Config.InterfaceType, audio)
	if err != nil {
		return BadAuthRequest(err.Error())
	}
	return nil
}

func audioResultDetails(mode string, result *protocol.Result) map[string]any {
	details := map[string]any{"mode": mode}
	if result == nil {
		return details
	}
	if result.Output != "" {
		details["output"] = result.Output
	}
	if result.TextPresent || result.Text != "" || result.Output == "text" {
		details["text"] = result.Text
	}
	if result.Data != nil {
		details["data"] = result.Data
	}
	if len(result.Metadata) > 0 {
		details["metadata"] = result.Metadata
	}
	if len(result.Usage) > 0 {
		details["usage"] = result.Usage
	}
	if strings.TrimSpace(result.Reasoning) != "" {
		details["reasoning"] = result.Reasoning
	}
	return details
}
