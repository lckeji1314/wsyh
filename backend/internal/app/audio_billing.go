package app

import (
	"fmt"
	"math"
	"math/big"
	"strings"
	"unicode"
	"unicode/utf8"

	"yingce/backend/internal/model"
)

// Quantity 和 CostQuantity 保存整数计量值，按千字符和按比例分钟仅在计算金额时折算。
var audioInputRates = map[string]struct {
	label   string
	divisor int64
}{
	"per_kchar":             {"按千字符", 1000},
	"per_kchar_han":         {"按千字符（汉字计双倍）", 1000},
	"per_input_second":      {"按输入秒数", 1},
	"per_input_minute":      {"按输入分钟", 60_000},
	"per_input_minute_ceil": {"按输入整分钟（向上取整）", 1},
	"per_declared_minute":   {"按申报分钟", 60_000},
}

func isAudioInputBillingMode(mode string) bool {
	_, ok := audioInputRates[mode]
	return ok
}

func estimatedAudioDuration(capability, mode string) bool {
	return capability == "audio" && (mode == "per_second" || mode == "per_input_second" || mode == "per_input_minute" || mode == "per_input_minute_ceil")
}

func audioInputAmount(mode string, price, quantity, multiplierBPS int64) (int64, error) {
	rate, ok := audioInputRates[mode]
	if !ok || price < 0 || quantity <= 0 || multiplierBPS <= 0 {
		return 0, BadAuthRequest("音频计费参数无效")
	}
	// 先合并数量、单价和倍率再向上取整到微积分，避免逐字或逐毫秒取整放大误差。
	denominator := rate.divisor * 10_000
	total := new(big.Int).Mul(big.NewInt(price), big.NewInt(quantity))
	total.Mul(total, big.NewInt(multiplierBPS))
	total.Add(total, big.NewInt(denominator-1))
	total.Quo(total, big.NewInt(denominator))
	if !total.IsInt64() {
		return 0, BadAuthRequest("音频计费金额超出范围")
	}
	return total.Int64(), nil
}

func (s *Service) audioInputQuantity(mode string, item *model.ChannelModel, intent ModelRequestIntent, estimate tokenBillingEstimate) (int64, error) {
	if item.Capability != "audio" || intent.Capability != "audio" {
		return 0, BadAuthRequest("音频输入计费仅适用于音频模型")
	}
	switch mode {
	case "per_kchar", "per_kchar_han":
		count := func(text string) int64 {
			n := int64(utf8.RuneCountInString(text))
			if mode == "per_kchar_han" {
				for _, r := range text {
					if unicode.Is(unicode.Han, r) {
						n++
					}
				}
			}
			return n
		}
		quantity := count(intent.Prompt)
		spec, err := channelModelCapabilitySpec(*item, s.protocolRegistry())
		if err != nil {
			return 0, err
		}
		if spec.Audio != nil {
			for _, field := range spec.Audio.Parameters {
				if field.Type != "dialogue" || !field.IsEnabled() {
					continue
				}
				lines, _ := intent.AudioParameters[field.Name].([]any)
				for _, line := range lines {
					fields, _ := line.(map[string]any)
					text, _ := fields["text"].(string)
					quantity += count(text)
				}
			}
		}
		if quantity == 0 {
			return 0, BadAuthRequest("按字符计费需要填写正文或台词")
		}
		return quantity, nil
	case "per_declared_minute":
		minutes, ok := numericScalar(intent.AudioParameters["duration_minutes"])
		if !ok || minutes <= 0 || minutes >= float64(math.MaxInt64)/60_000 || math.IsNaN(minutes) {
			return 0, BadAuthRequest("请填写有效的源音频分钟数")
		}
		return int64(math.Round(minutes * 60_000)), nil
	}
	var millis int64
	if estimate.measureAudio != nil {
		var err error
		millis, err = estimate.measureAudio()
		if err != nil {
			return 0, err
		}
	} else {
		// 仅报价使用客户端记录的时长；真实任务的资源由服务端解码。
		for _, ms := range intent.ReferenceAudioDurationsMs {
			millis += ms
		}
	}
	if millis <= 0 {
		return 0, BadAuthRequest("请提供可读取时长的参考音频")
	}
	switch mode {
	case "per_input_second":
		return 1 + (millis-1)/1000, nil
	case "per_input_minute_ceil":
		return 1 + (millis-1)/60_000, nil
	case "per_input_minute":
		return millis, nil
	}
	return 0, BadAuthRequest("不支持的音频计费方式")
}

func (s *Service) measureInputAudioMillis(userID string, raw any) (int64, error) {
	refs, _ := raw.([]any)
	var total int64
	for index, value := range refs {
		media, _ := value.(map[string]any)
		// 与 hydrateProviderMedia 使用同一个资源键，不从用户提供的外链猜测资源归属。
		key, _ := media["storageKey"].(string)
		id, stored := strings.CutPrefix(key, "resource:")
		if !stored || id == "" {
			return 0, BadAuthRequest(fmt.Sprintf("第 %d 段音频尚未保存到资源库，无法核实时长", index+1))
		}
		resource, err := s.resourceForUserOrOfficial(userID, id)
		if err != nil {
			return 0, BadAuthRequest(fmt.Sprintf("第 %d 段输入音频不存在或不可用", index+1))
		}
		_, ms, err := s.measuredAudioResource(userID, resource)
		if err != nil || ms <= 0 || ms > math.MaxInt64-total {
			return 0, BadAuthRequest(fmt.Sprintf("无法核实第 %d 段输入音频的时长，请检查录音后重试", index+1))
		}
		total += ms
	}
	return total, nil
}
