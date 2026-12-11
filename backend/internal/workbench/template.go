package workbench

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
)

var templateFieldKey = regexp.MustCompile(`^[\p{L}_-][\p{L}\p{N}_-]*$`)
var templateToken = regexp.MustCompile(`\{\{([^{}]+)\}\}`)

type TemplateOption struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

type TemplateField struct {
	Key          string           `json:"key"`
	Label        string           `json:"label"`
	Type         string           `json:"type"`
	Required     bool             `json:"required,omitempty"`
	DefaultValue any              `json:"defaultValue,omitempty"`
	Options      []TemplateOption `json:"options,omitempty"`
	Help         string           `json:"help,omitempty"`
	Min          *float64         `json:"min,omitempty"`
	Max          *float64         `json:"max,omitempty"`
	MaxLength    *int             `json:"maxLength,omitempty"`
	SlotKey      string           `json:"slotKey,omitempty"`
	Prefix       string           `json:"prefix,omitempty"`
	Suffix       string           `json:"suffix,omitempty"`
	TrueText     string           `json:"trueText,omitempty"`
	FalseText    string           `json:"falseText,omitempty"`
}

func normalizeTemplateFields(fields []TemplateField, content string) ([]TemplateField, error) {
	if len(fields) > 30 {
		return nil, kernel.BadAuthRequest("每条预设最多配置 30 个模板字段")
	}
	result := append([]TemplateField{}, fields...)
	byKey := map[string]TemplateField{}
	for index := range result {
		field := &result[index]
		field.Key, field.Label, field.Type, field.SlotKey = strings.TrimSpace(field.Key), strings.TrimSpace(field.Label), strings.TrimSpace(field.Type), strings.TrimSpace(field.SlotKey)
		if !templateFieldKey.MatchString(field.Key) || utf8.RuneCountInString(field.Key) > 64 || field.Label == "" || utf8.RuneCountInString(field.Label) > 120 {
			return nil, kernel.BadAuthRequest("模板字段标识或名称无效")
		}
		if _, exists := byKey[field.Key]; exists {
			return nil, kernel.BadAuthRequest("模板字段标识重复：" + field.Key)
		}
		for _, text := range []string{field.Help, field.Prefix, field.Suffix, field.TrueText, field.FalseText} {
			if utf8.RuneCountInString(text) > 500 {
				return nil, kernel.BadAuthRequest("模板字段说明或输出文本不能超过 500 字")
			}
		}
		switch field.Type {
		case "text", "textarea", "select", "multiselect", "number", "boolean", "media":
		default:
			return nil, kernel.BadAuthRequest("模板字段类型无效：" + field.Key)
		}
		if field.MaxLength != nil && (*field.MaxLength < 1 || *field.MaxLength > 12000 || field.Type != "text" && field.Type != "textarea") {
			return nil, kernel.BadAuthRequest("模板文本长度限制无效：" + field.Key)
		}
		if field.Min != nil && (field.Type != "number" || math.IsNaN(*field.Min) || math.IsInf(*field.Min, 0)) || field.Max != nil && (field.Type != "number" || math.IsNaN(*field.Max) || math.IsInf(*field.Max, 0)) || field.Min != nil && field.Max != nil && *field.Min > *field.Max {
			return nil, kernel.BadAuthRequest("模板数值范围无效：" + field.Key)
		}
		if field.Type == "media" {
			if field.SlotKey == "" || field.DefaultValue != nil {
				return nil, kernel.BadAuthRequest("素材字段必须绑定输入槽位且不能设置默认值：" + field.Key)
			}
		} else if field.SlotKey != "" {
			return nil, kernel.BadAuthRequest("只有素材字段可以绑定输入槽位：" + field.Key)
		}
		if len(field.Options) > 50 || (field.Type == "select" || field.Type == "multiselect") && len(field.Options) == 0 || field.Type != "select" && field.Type != "multiselect" && len(field.Options) > 0 {
			return nil, kernel.BadAuthRequest("模板选项必须为 1—50 项，且只能用于选择字段：" + field.Key)
		}
		options := map[string]bool{}
		for optionIndex := range field.Options {
			option := &field.Options[optionIndex]
			option.Label, option.Value = strings.TrimSpace(option.Label), strings.TrimSpace(option.Value)
			if option.Label == "" || option.Value == "" || utf8.RuneCountInString(option.Label) > 120 || utf8.RuneCountInString(option.Value) > 500 || options[option.Value] {
				return nil, kernel.BadAuthRequest("模板选项名称、值或唯一性无效：" + field.Key)
			}
			options[option.Value] = true
		}
		if field.DefaultValue != nil {
			_, value, err := templateScalarValue(*field, field.DefaultValue)
			if err != nil {
				return nil, err
			}
			field.DefaultValue = value
		}
		byKey[field.Key] = *field
	}
	// Presets without fields remain ordinary editable prompt text.
	if len(result) == 0 {
		return result, nil
	}
	used := map[string]bool{}
	for _, match := range templateToken.FindAllStringSubmatch(content, -1) {
		if _, exists := byKey[match[1]]; !exists {
			return nil, kernel.BadAuthRequest("模板包含未声明的占位符：" + match[0])
		}
		used[match[1]] = true
	}
	remaining := templateToken.ReplaceAllString(content, "")
	if strings.Contains(remaining, "{{") || strings.Contains(remaining, "}}") {
		return nil, kernel.BadAuthRequest("模板占位符格式无效，请使用 {{字段标识}}")
	}
	for _, field := range result {
		if !used[field.Key] {
			return nil, kernel.BadAuthRequest("模板没有使用字段：" + field.Key)
		}
	}
	return result, nil
}

func presetFields(preset *model.WorkbenchPreset) ([]TemplateField, error) {
	if preset == nil || strings.TrimSpace(preset.FieldsJSON) == "" {
		return []TemplateField{}, nil
	}
	var fields []TemplateField
	if err := json.Unmarshal([]byte(preset.FieldsJSON), &fields); err != nil {
		return nil, kernel.BadAuthRequest("预设模板字段配置无效")
	}
	return normalizeTemplateFields(fields, preset.PromptTemplate)
}

func validatePresetForTool(tool *model.WorkbenchTool, preset *model.WorkbenchPreset) error {
	fields, err := presetFields(preset)
	if err != nil {
		return err
	}
	config, err := parseCatalogConfig(tool.CapabilityJSON, tool.GuideJSON)
	if err != nil {
		return err
	}
	slots := map[string]bool{}
	for _, slot := range config.InputContract.Slots {
		slots[slot.Key] = true
	}
	for _, field := range fields {
		if field.Type == "media" && !slots[field.SlotKey] {
			return kernel.BadAuthRequest("模板素材字段绑定了不存在的槽位：" + field.Label)
		}
	}
	return nil
}

func templateScalarValue(field TemplateField, value any) (string, any, error) {
	invalid := func() (string, any, error) {
		return "", nil, kernel.BadAuthRequest("模板字段值无效：" + field.Label)
	}
	if value == nil {
		return "", nil, nil
	}
	if text, ok := value.(string); ok && strings.TrimSpace(text) == "" && (field.Type == "number" || field.Type == "boolean") {
		return "", "", nil
	}
	switch field.Type {
	case "text", "textarea", "select":
		text, ok := value.(string)
		if !ok {
			return invalid()
		}
		text = strings.TrimSpace(text)
		limit := 12000
		if field.MaxLength != nil {
			limit = *field.MaxLength
		}
		if utf8.RuneCountInString(text) > limit {
			return invalid()
		}
		if field.Type == "select" && text != "" && !templateOptionExists(field.Options, text) {
			return invalid()
		}
		return text, text, nil
	case "multiselect":
		var selected []string
		switch values := value.(type) {
		case []string:
			selected = values
		case []any:
			for _, item := range values {
				text, ok := item.(string)
				if !ok {
					return invalid()
				}
				selected = append(selected, text)
			}
		default:
			return invalid()
		}
		if len(selected) > 50 {
			return invalid()
		}
		seen := map[string]bool{}
		for _, text := range selected {
			if seen[text] || !templateOptionExists(field.Options, text) {
				return invalid()
			}
			seen[text] = true
		}
		return strings.Join(selected, "、"), append([]string{}, selected...), nil
	case "number":
		var number float64
		switch parsed := value.(type) {
		case float64:
			number = parsed
		case int:
			number = float64(parsed)
		case int64:
			number = float64(parsed)
		case json.Number:
			var err error
			number, err = parsed.Float64()
			if err != nil {
				return invalid()
			}
		default:
			return invalid()
		}
		if math.IsNaN(number) || math.IsInf(number, 0) || field.Min != nil && number < *field.Min || field.Max != nil && number > *field.Max {
			return invalid()
		}
		return strconv.FormatFloat(number, 'f', -1, 64), number, nil
	case "boolean":
		flag, ok := value.(bool)
		if !ok {
			return invalid()
		}
		text := field.FalseText
		if flag {
			text = field.TrueText
		}
		if text == "" {
			text = map[bool]string{true: "是", false: "否"}[flag]
		}
		return text, flag, nil
	default:
		return invalid()
	}
}

func templateOptionExists(options []TemplateOption, value string) bool {
	for _, option := range options {
		if option.Value == value {
			return true
		}
	}
	return false
}

func compileTemplate(preset *model.WorkbenchPreset, fields []TemplateField, mode string, values map[string]any, refs []TaskReference, prompt string) (string, map[string]any, error) {
	known := map[string]TemplateField{}
	for _, field := range fields {
		known[field.Key] = field
	}
	for key := range values {
		field, exists := known[key]
		if !exists || field.Type == "media" {
			return "", nil, kernel.BadAuthRequest("模板填写值包含未声明字段或素材字段：" + key)
		}
	}
	media := map[string][]string{}
	counts := map[string]int{}
	for _, ref := range refs {
		counts[ref.Kind]++
		label := map[string]string{"image": "图片", "video": "视频", "audio": "音频"}[ref.Kind]
		media[ref.SlotKey] = append(media[ref.SlotKey], fmt.Sprintf("@%s%d", label, counts[ref.Kind]))
	}
	normalized := map[string]any{}
	rendered := map[string]string{}
	for _, field := range fields {
		text := ""
		if field.Type == "media" {
			text = strings.Join(media[field.SlotKey], "、")
		} else {
			value, exists := values[field.Key]
			if !exists && mode == "template" {
				value = field.DefaultValue
			}
			var checked any
			var err error
			text, checked, err = templateScalarValue(field, value)
			if err != nil {
				return "", nil, err
			}
			if checked != nil {
				normalized[field.Key] = checked
			}
		}
		if mode == "template" && field.Required && text == "" {
			return "", nil, kernel.BadAuthRequest("请填写模板必填项：" + field.Label)
		}
		if text != "" {
			text = field.Prefix + text + field.Suffix
		}
		rendered[field.Key] = text
	}
	if mode == "free" {
		return strings.TrimSpace(prompt), normalized, nil
	}
	if preset == nil || len(fields) == 0 {
		return "", nil, kernel.BadAuthRequest("所选预设未配置模板字段")
	}
	// Replace only tokens in the original template; user values are never parsed again.
	result := templateToken.ReplaceAllStringFunc(preset.PromptTemplate, func(token string) string {
		return rendered[token[2:len(token)-2]]
	})
	return strings.TrimSpace(result), normalized, nil
}
