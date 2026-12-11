package app

import (
	"strings"

	"yingce/backend/internal/protocol"
)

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
	if channelID != "" {
		item, err := s.repo.ChannelModelByKey(channelID, providerChannelModelKey(input.Config))
		if err != nil || item.Capability != "audio" {
			return BadAuthRequest("当前系统渠道音频模型未配置或已停用")
		}
		release, err := selectModelRelease(registry, string(item.Protocol), item.ProtocolRelease)
		if err != nil {
			return err
		}
		registry = release.Registry
		input.Config.InterfaceType = string(item.Protocol)
		input.Config.Model = firstNonEmpty(item.ProviderModelKey, item.ModelKey)
	}
	adapter, ok := registry.Resolve(input.Config.InterfaceType)
	if !ok || adapter.Metadata().Audio == nil {
		if strings.TrimSpace(input.Prompt) == "" {
			return BadAuthRequest("请填写提示词")
		}
		refs := map[string]any{"referenceImages": make([]any, len(input.ReferenceImages)), "referenceVideos": make([]any, len(input.ReferenceVideos)), "referenceAudios": make([]any, len(input.ReferenceAudios))}
		return validateCloudAgentMediaReferences("audio", refs, input.Config.AudioMode, nil)
	}
	request := protocolRequestFromInput(input)
	// Admission sees resource keys before worker hydration supplies URLs.
	request.Images = make([]protocol.MediaReference, len(input.ReferenceImages))
	request.Videos = make([]protocol.MediaReference, len(input.ReferenceVideos))
	request.Audios = make([]protocol.MediaReference, len(input.ReferenceAudios))
	_, err := protocol.ApplyAudioParameters(request, adapter.Metadata().ID, adapter.Metadata().Audio)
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
