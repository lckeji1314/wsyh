package protocol

import (
	"fmt"
	"strings"
)

// AudioCapabilityConfig describes inputs and delivered output independently of
// the upstream endpoint name. Provider fields remain in providerOptions.
type AudioCapabilityConfig struct {
	RequiredOptions      []string                        `json:"requiredOptions,omitempty"`
	InstructionsMaxChars int                             `json:"instructionsMaxChars,omitempty"`
	LyricsMaxChars       int                             `json:"lyricsMaxChars,omitempty"`
	Operations           []string                        `json:"operations,omitempty"`
	DefaultOperation     string                          `json:"defaultOperation,omitempty"`
	PromptMaxChars       int                             `json:"promptMaxChars,omitempty"`
	PromptLengthUnit     string                          `json:"promptLengthUnit,omitempty"`
	Inputs               map[string]InputConstraint      `json:"inputs,omitempty"`
	Options              map[string]OptionConstraint     `json:"options,omitempty"`
	Defaults             map[string]any                  `json:"defaults,omitempty"`
	Output               string                          `json:"output"`
	PromptRequired       *bool                           `json:"promptRequired,omitempty"`
	References           AudioReferenceConfig            `json:"references"`
	ReferenceByModel     map[string]AudioReferenceConfig `json:"referenceByModel,omitempty"`
	Parameters           []AudioParameter                `json:"parameters,omitempty"`
}

type InputConstraint struct {
	Min int `json:"min"`
	Max int `json:"max"`
}

type OptionConstraint struct {
	Values []any    `json:"values,omitempty"`
	Min    *float64 `json:"min,omitempty"`
	Max    *float64 `json:"max,omitempty"`
	Step   *float64 `json:"step,omitempty"`
}

type AudioReferenceConfig struct {
	MinAudios int `json:"minAudios,omitempty"`
	MaxAudios int `json:"maxAudios,omitempty"`
	MaxImages int `json:"maxImages,omitempty"`
	MaxVideos int `json:"maxVideos,omitempty"`
}

type AudioParameter struct {
	ImageParameter
	Advanced    bool              `json:"advanced,omitempty"`
	Multiline   bool              `json:"multiline,omitempty"`
	ValueLabels map[string]string `json:"valueLabels,omitempty"`
}

func (a *AudioCapabilityConfig) RequiresPrompt() bool {
	return a == nil || a.PromptRequired == nil || *a.PromptRequired
}

func (a *AudioCapabilityConfig) ForModel(model string) *AudioCapabilityConfig {
	if a == nil {
		return nil
	}
	resolved := *a
	resolved.References = a.referencesForModel(model)
	resolved.ReferenceByModel = nil
	resolved.Parameters = make([]AudioParameter, 0, len(a.Parameters))
	for _, p := range a.Parameters {
		if p.AppliesTo(model) && p.IsEnabled() {
			p.Models = nil
			resolved.Parameters = append(resolved.Parameters, p)
		}
	}
	return &resolved
}

func (a *AudioCapabilityConfig) referencesForModel(model string) AudioReferenceConfig {
	if limits, ok := a.ReferenceByModel[strings.TrimPrefix(strings.TrimSpace(model), "models/")]; ok {
		return limits
	}
	return a.References
}

func ValidateAudioCapability(a *AudioCapabilityConfig) error {
	if a == nil {
		return nil
	}
	switch a.Output {
	case "audio", "text", "mixed", "data", "file":
	default:
		return fmt.Errorf("unsupported audio output %q", a.Output)
	}
	if !a.References.valid() {
		return fmt.Errorf("invalid audio reference limits")
	}
	for model, limits := range a.ReferenceByModel {
		if strings.TrimSpace(model) == "" || !limits.valid() {
			return fmt.Errorf("invalid audio reference limits for %q", model)
		}
	}
	seen := map[string]bool{}
	for _, p := range a.Parameters {
		if p.Name == "hasReferenceVideo" {
			return fmt.Errorf("参考视频条件由实际素材确定，不能声明为音频参数")
		}
		if seen[p.Name] {
			return fmt.Errorf("duplicate audio parameter %q", p.Name)
		}
		seen[p.Name] = true
		definition := p.ImageParameter
		definition.Binding = ""
		if p.Type == "json" || p.Type == "dialogue" {
			definition.Type, definition.Default, definition.Values = "string", nil, nil
		}
		if err := ValidateImageParameters([]ImageParameter{definition}); err != nil {
			return err
		}
		if p.Default != nil && !p.Accepts(p.Default) {
			return fmt.Errorf("audio parameter %s has an invalid default", p.Name)
		}
	}
	return nil
}

func (r AudioReferenceConfig) valid() bool {
	return r.MinAudios >= 0 && r.MinAudios <= r.MaxAudios && r.MaxAudios <= 32 && r.MaxImages >= 0 && r.MaxImages <= 32 && r.MaxVideos >= 0 && r.MaxVideos <= 32
}

func (p AudioParameter) Accepts(value any) bool {
	if value == nil {
		return !p.Required
	}
	if p.Type == "json" {
		switch value.(type) {
		case map[string]any, []any:
			return true
		default:
			return false
		}
	}
	if p.Type != "dialogue" {
		return p.ImageParameter.Accepts(value)
	}
	items, ok := value.([]any)
	if !ok || p.Min != nil && float64(len(items)) < *p.Min || p.Max != nil && float64(len(items)) > *p.Max {
		return false
	}
	for _, item := range items {
		line, ok := item.(map[string]any)
		text, _ := line["text"].(string)
		voice, _ := line["voice"].(string)
		if !ok || strings.TrimSpace(text) == "" || strings.TrimSpace(voice) == "" {
			return false
		}
	}
	return true
}

func ApplyAudioParameters(request GenerationRequest, id string, a *AudioCapabilityConfig) (GenerationRequest, error) {
	if a == nil || request.Capability != CapabilityAudio && request.Capability != "" {
		return request, nil
	}
	request.Capability = CapabilityAudio
	if request.AudioProfile != nil {
		a = request.AudioProfile
	}
	if a.RequiresPrompt() && strings.TrimSpace(request.Prompt) == "" {
		return request, fmt.Errorf("请填写提示词")
	}
	r := a.referencesForModel(request.Model)
	if len(request.Audios) < r.MinAudios || len(request.Audios) > r.MaxAudios || len(request.Images) > r.MaxImages || len(request.Videos) > r.MaxVideos {
		return request, fmt.Errorf("当前音频操作支持 %d–%d 段音频、最多 %d 张图片和 %d 段视频", r.MinAudios, r.MaxAudios, r.MaxImages, r.MaxVideos)
	}
	options := map[string]any{}
	for key, value := range request.ProviderOptions[id] {
		options[key] = value
	}
	for _, p := range a.Parameters {
		if !p.AppliesTo(request.Model) || !p.IsEnabled() {
			delete(options, p.Name)
			continue
		}
		value, supplied := options[p.Name]
		if !supplied && p.Default != nil {
			value, supplied = p.Default, true
			options[p.Name] = value
		}
		if !supplied && !p.Required {
			continue
		}
		if !p.Accepts(value) || p.Required && p.Type == "string" && strings.TrimSpace(manifestString(value)) == "" {
			return request, fmt.Errorf("请检查%s", p.Label)
		}
	}
	if request.ProviderOptions == nil {
		request.ProviderOptions = map[string]map[string]any{}
	}
	request.ProviderOptions[id] = options
	return request, nil
}
