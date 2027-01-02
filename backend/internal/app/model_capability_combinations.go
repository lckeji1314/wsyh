package app

import (
	"fmt"
	"maps"
	"slices"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"yingce/backend/internal/protocol"
)

// VideoCombination 描述单条视频供货线路同时支持的分辨率、比例、时长、静音和参考素材上限。
// 不同线路的上限不能拼接；数字字段为 0 表示该线路不支持此类参考素材，不代表不限。
type VideoCombination struct {
	Resolutions             []string `json:"resolutions,omitempty"`
	Ratios                  []string `json:"ratios,omitempty"`
	Seconds                 []int    `json:"seconds,omitempty"`
	MaxImages               int      `json:"maxImages"`
	MaxVideos               int      `json:"maxVideos"`
	MaxAudios               int      `json:"maxAudios"`
	MaxTotalReferences      *int     `json:"maxTotalReferences,omitempty"`
	MaxVideoAudioReferences *int     `json:"maxVideoAudioReferences,omitempty"`
	RequiresImage           bool     `json:"requiresImage"`
	AudioRequiresImage      bool     `json:"audioRequiresImage"`
	VideoRequiresImage      bool     `json:"videoRequiresImage"`
	AllowsMute              bool     `json:"allowsMute"`
}

type AudioCapabilityConfig = protocol.AudioCapabilityConfig

const unavailableVideoCombination = "没有供货线路同时支持当前分辨率、比例、时长、声音和参考素材，请调整视频设置或参考素材"

func validateVideoCombinations(rules []VideoCombination) error {
	for _, rule := range rules {
		if min(rule.MaxImages, rule.MaxVideos, rule.MaxAudios) < 0 ||
			(rule.MaxTotalReferences != nil && *rule.MaxTotalReferences < 0) ||
			(rule.MaxVideoAudioReferences != nil && *rule.MaxVideoAudioReferences < 0) ||
			(rule.RequiresImage && rule.MaxImages == 0) {
			return BadAuthRequest("视频供货组合的素材数量限制无效")
		}
		if slices.ContainsFunc(rule.Seconds, func(n int) bool { return n <= 0 }) ||
			slices.ContainsFunc(rule.Resolutions, func(s string) bool { return strings.TrimSpace(s) == "" }) ||
			slices.ContainsFunc(rule.Ratios, func(s string) bool { return strings.TrimSpace(s) == "" }) {
			return BadAuthRequest("视频供货组合的分辨率、比例或时长无效")
		}
	}
	return nil
}

func matchesVideoCombination(rules []VideoCombination, inputs map[string]int, resolution, ratio string, seconds int, mute bool) bool {
	if len(rules) == 0 {
		return true
	}
	images, videos, audios := inputs["image"], inputs["video"], inputs["audio"]
	for _, r := range rules {
		if (mute && !r.AllowsMute) || images > r.MaxImages || videos > r.MaxVideos || audios > r.MaxAudios ||
			(r.MaxTotalReferences != nil && images+videos+audios > *r.MaxTotalReferences) ||
			(r.MaxVideoAudioReferences != nil && videos+audios > *r.MaxVideoAudioReferences) ||
			(images == 0 && (r.RequiresImage || (videos > 0 && r.VideoRequiresImage) || (audios > 0 && r.AudioRequiresImage))) {
			continue
		}
		if (seconds != 0 && len(r.Seconds) > 0 && !slices.Contains(r.Seconds, seconds)) ||
			(ratio != "" && len(r.Ratios) > 0 && !videoRatioAllowed(r.Ratios, ratio)) ||
			(resolution != "" && len(r.Resolutions) > 0 && !slices.ContainsFunc(r.Resolutions, func(value string) bool {
				return capabilityOptionValuesEqual("vquality", value, resolution)
			})) {
			continue
		}
		return true
	}
	return false
}

func matchesVideoIntent(spec CapabilitySpec, intent ModelRequestIntent) bool {
	resolution := firstNonEmpty(optionStringValue(intent.Options["vquality"]), optionStringValue(intent.Options["resolution"]))
	if isAutomaticVideoResolution(resolution) {
		resolution = spec.DefaultVideoResolution
	}
	ratio := firstNonEmpty(optionStringValue(intent.Options["size"]), optionStringValue(intent.Options["aspectRatio"]))
	duration := intent.Options["videoSeconds"]
	if duration == nil {
		duration = intent.Options["duration"]
	}
	seconds, _ := numericScalar(duration)
	mute := normalizedScalar(intent.Options["videoGenerateAudio"]) == "false" && matchOptionConstraint("videoGenerateAudio", spec.Options["videoGenerateAudio"], true)
	return matchesVideoCombination(spec.Combinations, intent.Inputs, resolution, ratio, int(seconds), mute)
}

func optionStringValue(value any) string {
	if text, ok := value.(string); ok {
		return strings.TrimSpace(text)
	}
	return ""
}

func validateAudioCapabilityConfig(value *AudioCapabilityConfig) error {
	if value == nil {
		return nil
	}
	if value.PromptMaxChars < 0 || value.PromptMaxChars > 1_000_000 {
		return BadAuthRequest("音频提示词长度限制必须在 0-1000000 之间")
	}
	if value.PromptLengthUnit != "" && value.PromptLengthUnit != "utf16" {
		return BadAuthRequest("音频提示词长度单位仅支持默认字符数或 utf16")
	}
	if value.InstructionsMaxChars < 0 || value.LyricsMaxChars < 0 {
		return BadAuthRequest("音频演绎指令或歌词长度限制不能小于 0")
	}
	for _, optionName := range value.RequiredOptions {
		if strings.TrimSpace(optionName) == "" {
			return BadAuthRequest("音频必填参数名不能为空")
		}
	}
	return nil
}

func validateAudioOptionRules(spec CapabilitySpec) error {
	if spec.PromptMaxChars < 0 || spec.PromptMaxChars > 1_000_000 {
		return BadAuthRequest("提示词长度限制必须在 0-1000000 之间")
	}
	if spec.PromptLengthUnit != "" && spec.PromptLengthUnit != "utf16" {
		return BadAuthRequest("提示词长度单位仅支持默认字符数或 utf16")
	}
	if spec.InstructionsMaxChars < 0 || spec.LyricsMaxChars < 0 {
		return BadAuthRequest("音频演绎指令或歌词长度限制不能小于 0")
	}
	if spec.Capability != "audio" && (len(spec.RequiredOptions) > 0 || spec.InstructionsMaxChars > 0 || spec.LyricsMaxChars > 0) {
		return BadAuthRequest("音频专属参数限制只能配置在音频能力中")
	}
	return nil
}

func promptLengthByUnit(text, unit string) int {
	if unit == "utf16" {
		return len(utf16.Encode([]rune(text)))
	}
	return utf8.RuneCountInString(text)
}

// 路由和实际提交都要校验音频合同解析后的值。候选线路共用请求，不能改写原选项。
func audioIntentOptions(spec CapabilitySpec, options, parameters map[string]any) map[string]any {
	if len(parameters) == 0 || (len(spec.RequiredOptions) == 0 && len(spec.Options) == 0 && spec.InstructionsMaxChars == 0 && spec.LyricsMaxChars == 0) {
		return options
	}
	out := make(map[string]any, len(options)+len(parameters))
	maps.Copy(out, options)
	for name, value := range parameters {
		if _, declared := spec.Options[name]; declared || slices.Contains(spec.RequiredOptions, name) {
			out[name] = value
		}
	}
	for field, canonical := range map[string]string{"lyrics": "audioLyrics", "instructions": "audioInstructions", "voice": "audioVoice", "speed": "audioSpeed", "response_format": "audioFormat"} {
		if value, supplied := parameters[field]; supplied {
			if _, declared := spec.Options[canonical]; declared || slices.Contains(spec.RequiredOptions, canonical) ||
				(field == "lyrics" && spec.LyricsMaxChars > 0) || (field == "instructions" && spec.InstructionsMaxChars > 0) {
				out[canonical] = value
			}
		}
	}
	return out
}

func audioOptionIssue(spec CapabilitySpec, options map[string]any) string {
	for _, required := range spec.RequiredOptions {
		canonical := canonicalModelOptionName("audio", required)
		value := options[canonical]
		if value == nil {
			value = options[required]
		}
		if value == nil || strings.TrimSpace(fmt.Sprint(value)) == "" {
			return fmt.Sprintf("当前音频模型要求填写参数 %s", capabilityOptionLabel(canonical))
		}
	}
	if spec.InstructionsMaxChars > 0 {
		instructions := firstNonEmpty(optionStringValue(options["audioInstructions"]), optionStringValue(options["instructions"]))
		if utf8.RuneCountInString(instructions) > spec.InstructionsMaxChars {
			return fmt.Sprintf("演绎指令长度不能超过 %d 字符", spec.InstructionsMaxChars)
		}
	}
	if spec.LyricsMaxChars > 0 {
		lyrics := firstNonEmpty(optionStringValue(options["audioLyrics"]), optionStringValue(options["lyrics"]))
		if utf8.RuneCountInString(lyrics) > spec.LyricsMaxChars {
			return fmt.Sprintf("歌词长度不能超过 %d 字符", spec.LyricsMaxChars)
		}
	}
	return ""
}

func hasAudioRules(a *AudioCapabilityConfig) bool {
	return a != nil && (a.PromptMaxChars != 0 || a.PromptLengthUnit != "" || len(a.RequiredOptions) > 0 ||
		a.InstructionsMaxChars != 0 || a.LyricsMaxChars != 0 || len(a.Options) > 0 || len(a.Inputs) > 0 || len(a.Operations) > 0)
}

func validateAudioTaskCapability(profile *AudioCapabilityConfig, input canvasGenerationInput) error {
	if !hasAudioRules(profile) {
		return nil
	}
	if err := validateAudioCapabilityConfig(profile); err != nil {
		return err
	}
	if profile.PromptMaxChars > 0 {
		if length := promptLengthByUnit(input.Prompt, profile.PromptLengthUnit); length > profile.PromptMaxChars {
			if profile.PromptLengthUnit == "utf16" {
				return newModelCapabilityArgumentError("prompt", "unsupported_value", BadAuthRequest(fmt.Sprintf("音频提示词长度为 %d UTF-16 单元，超过模型上限 %d", length, profile.PromptMaxChars)))
			}
			return newModelCapabilityArgumentError("prompt", "unsupported_value", BadAuthRequest(fmt.Sprintf("音频提示词长度为 %d 字符，超过模型上限 %d", length, profile.PromptMaxChars)))
		}
	}
	options := map[string]any{}
	if voice := strings.TrimSpace(input.Config.AudioVoice); voice != "" {
		options["audioVoice"] = voice
	}
	if speed := strings.TrimSpace(input.Config.AudioSpeed); speed != "" {
		options["audioSpeed"] = speed
	}
	if format := strings.TrimSpace(input.Config.AudioFormat); format != "" {
		options["audioFormat"] = format
	}
	if instructions := strings.TrimSpace(input.Config.AudioInstructions); instructions != "" {
		options["audioInstructions"] = instructions
	}
	if lyrics := strings.TrimSpace(metadataString(input.Metadata, "audioLyrics")); lyrics != "" {
		options["audioLyrics"] = lyrics
	}
	spec, err := CapabilitySpecFromModelCapabilityConfig(&ModelCapabilityConfig{Version: 1, Audio: profile}, "audio")
	if err != nil {
		return err
	}
	intent := ModelRequestIntent{Capability: "audio", Prompt: input.Prompt, Options: options, AudioParameters: input.Config.AudioParameters, Inputs: map[string]int{
		"image": len(input.ReferenceImages), "video": len(input.ReferenceVideos), "audio": len(input.ReferenceAudios),
	}}
	if match := MatchCapability(spec, intent); !match.Matched {
		return newModelCapabilityArgumentError("audio", "unsupported_value", BadAuthRequest(strings.Join(match.Reasons, "；")))
	}
	return nil
}
