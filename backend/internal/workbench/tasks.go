package workbench

import (
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"strings"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
)

type TaskInput struct {
	EcommerceProjectRevision int64           `json:"ecommerceProjectRevision,omitempty"`
	EcommerceRoundID         string          `json:"ecommerceRoundId,omitempty"`
	EcommerceProjectID       string          `json:"ecommerceProjectId,omitempty"`
	Kind                     string          `json:"kind"`
	ToolID                   string          `json:"toolId"`
	PresetID                 string          `json:"presetId,omitempty"`
	ToolVersion              int             `json:"toolVersion,omitempty"`
	PresetVersion            int             `json:"presetVersion,omitempty"`
	TemplateMode             string          `json:"templateMode,omitempty"`
	TemplateValues           map[string]any  `json:"templateValues,omitempty"`
	Workbench                *TaskWorkbench  `json:"workbench,omitempty"`
	Prompt                   string          `json:"prompt"`
	Model                    string          `json:"model,omitempty"`
	LogicalModelID           string          `json:"logicalModelId,omitempty"`
	ChannelID                string          `json:"channelId,omitempty"`
	ModelChoice              *ModelChoice    `json:"modelChoice,omitempty"`
	Parameters               map[string]any  `json:"parameters,omitempty"`
	References               []TaskReference `json:"references,omitempty"`
	Batch                    *TaskBatch      `json:"batch,omitempty"`
}

// TaskBatch 关联同一次提交拆出的多个任务（例如一次生成 3 条视频），
// 只用于页面分组展示，不参与调度、准入和计费；每个任务仍各自校验与扣费。
type TaskBatch struct {
	ID    string `json:"id"`
	Index int    `json:"index"`
	Count int    `json:"count"`
}

// MaxTaskBatchCount 与单任务 count 上限一致，避免一次提交拆出过多任务。
const MaxTaskBatchCount = 20

// ValidTaskBatch 供写入和读模型共用：分组 ID 只允许 8-64 位字母、数字、- 和 _。
func ValidTaskBatch(id string, index, count int) bool {
	if len(id) < 8 || len(id) > 64 || count < 1 || count > MaxTaskBatchCount || index < 0 || index >= count {
		return false
	}
	for _, char := range id {
		if !(char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z' || char >= '0' && char <= '9' || char == '-' || char == '_') {
			return false
		}
	}
	return true
}

type TaskWorkbench struct {
	Kind     string `json:"kind"`
	ToolID   string `json:"toolId"`
	PresetID string `json:"presetId,omitempty"`
}

type ModelChoice struct {
	LogicalModelID string `json:"logicalModelId,omitempty"`
	UserChannelID  string `json:"userChannelId,omitempty"`
	ModelName      string `json:"modelName,omitempty"`
}

type TaskReference struct {
	ResourceID string `json:"resourceId"`
	Kind       string `json:"kind"`
	Role       string `json:"role,omitempty"`
	SlotKey    string `json:"slotKey,omitempty"`
	durationMs int64
}

type TaskResolution struct {
	TaskType       string
	Operation      string
	Input          map[string]any
	Parameters     map[string]any
	Prompt         string
	Model          string
	LogicalModelID string
	ChannelID      string
	Tool           *model.WorkbenchTool
	Preset         *model.WorkbenchPreset
}

func (s *Service) ResolveTask(userID string, req TaskInput) (*TaskResolution, error) {
	resolved, err := s.ResolveInput(userID, req)
	if err != nil {
		return nil, err
	}
	modelName, logicalModelID, channelID, providerConfig, err := resolveModelInput(req)
	if err != nil {
		return nil, err
	}
	if len(providerConfig) == 0 || containsSensitiveURL(providerConfig) {
		return nil, kernel.BadAuthRequest("必须提供有效的系统模型选择")
	}
	resolved.Input["config"] = providerConfig
	resolved.Model, resolved.LogicalModelID, resolved.ChannelID = modelName, logicalModelID, channelID
	return resolved, nil
}

// ResolveInput validates and compiles workbench input before either task entry selects a model.
func (s *Service) ResolveInput(userID string, req TaskInput) (*TaskResolution, error) {
	toolID := strings.TrimSpace(req.ToolID)
	presetID := strings.TrimSpace(req.PresetID)
	if req.Workbench != nil && (req.Workbench.Kind != req.Kind || strings.TrimSpace(req.Workbench.ToolID) != toolID || (strings.TrimSpace(req.Workbench.PresetID) != "" && strings.TrimSpace(req.Workbench.PresetID) != presetID)) {
		return nil, kernel.BadAuthRequest("工作台任务范围字段不一致")
	}
	if !validKind(req.Kind) {
		return nil, kernel.BadAuthRequest("工作台类型无效")
	}
	if strings.TrimSpace(req.EcommerceProjectID) != "" && req.Kind != KindImage && req.Kind != KindVideo {
		return nil, kernel.BadAuthRequest("电商项目仅支持图片和商品视频创作")
	}
	if toolID == "" && presetID != "" {
		return nil, kernel.BadAuthRequest("使用提示词预设前必须选择创作工具")
	}
	var tool *model.WorkbenchTool
	var preset *model.WorkbenchPreset
	toolConfig := catalogConfig{}
	if toolID != "" {
		var err error
		tool, preset, err = s.repo.WorkbenchToolAndPreset(toolID, presetID, true)
		if err != nil {
			return nil, kernel.BadAuthRequest("工具或预设未开放")
		}
		if tool.Kind != req.Kind {
			return nil, kernel.BadAuthRequest("所选工具与工作台类型不匹配")
		}
		toolConfig, err = parseCatalogConfig(tool.CapabilityJSON, tool.GuideJSON)
		if err != nil {
			return nil, kernel.BadAuthRequest("工具能力配置无效")
		}
		if toolConfig.ExecutionMode != "direct" {
			return nil, kernel.BadAuthRequest("该工具需要创建多步骤创作流程")
		}
		surface := "workbench"
		if strings.TrimSpace(req.EcommerceProjectID) != "" {
			surface = "ecommerce_video"
		}
		if !ToolSupportsSurface(toolConfig.Surfaces, surface) {
			return nil, kernel.BadAuthRequest("所选工具不适用于当前创作入口")
		}
	}
	fields, err := presetFields(preset)
	if err != nil {
		return nil, err
	}
	if preset != nil {
		if err := validatePresetForTool(tool, preset); err != nil {
			return nil, err
		}
	}
	if req.ToolVersion < 0 || req.PresetVersion < 0 || req.ToolVersion != 0 && tool == nil || req.PresetVersion != 0 && preset == nil {
		return nil, kernel.BadAuthRequest("模板版本参数无效")
	}
	if len(fields) > 0 && (req.ToolVersion == 0 || req.PresetVersion == 0) || tool != nil && req.ToolVersion != 0 && req.ToolVersion != tool.Version || preset != nil && req.PresetVersion != 0 && req.PresetVersion != preset.Version {
		return nil, kernel.NewAppError(409, "工具或模板已更新，请重新选择当前模板后提交")
	}
	mode := req.TemplateMode
	if mode == "" {
		mode = "free"
		if len(fields) > 0 {
			mode = "template"
		}
	}
	if mode != "free" && mode != "template" {
		return nil, kernel.BadAuthRequest("模板填写模式无效")
	}
	if mode == "template" && len(fields) == 0 {
		return nil, kernel.BadAuthRequest("所选预设未配置模板字段，请切换自由编辑模式")
	}
	if len(req.References) > 20 {
		return nil, kernel.BadAuthRequest("参考素材数量超出限制")
	}
	parameters, err := normalizeTaskParameters(req.Kind, req.Parameters)
	if err != nil {
		return nil, err
	}
	var batch map[string]any
	if req.Batch != nil {
		batchID := strings.TrimSpace(req.Batch.ID)
		if !ValidTaskBatch(batchID, req.Batch.Index, req.Batch.Count) {
			return nil, kernel.BadAuthRequest("批量生成分组字段无效")
		}
		batch = map[string]any{"id": batchID, "index": req.Batch.Index, "count": req.Batch.Count}
	}
	refs := make([]TaskReference, 0, len(req.References))
	frameRoles := map[string]bool{}
	for _, ref := range req.References {
		if strings.TrimSpace(ref.ResourceID) == "" || !validReferenceKind(ref.Kind) {
			return nil, kernel.BadAuthRequest("参考素材无效")
		}
		role := strings.TrimSpace(ref.Role)
		for _, slot := range toolConfig.InputContract.Slots {
			if slot.Key == strings.TrimSpace(ref.SlotKey) && slot.Role != "" {
				if role != "" && role != slot.Role {
					return nil, kernel.BadAuthRequest("参考素材角色与输入槽位不匹配")
				}
				role = slot.Role
			}
		}
		if !validReferenceRole(req.Kind, ref.Kind, role) {
			return nil, kernel.BadAuthRequest("参考素材角色无效")
		}
		if role != "" && role != "reference" {
			if frameRoles[role] {
				return nil, kernel.BadAuthRequest("首尾帧或模型视角各只能指定一个素材")
			}
			frameRoles[role] = true
		}
		resource, err := s.repo.ResourceForUser(userID, strings.TrimSpace(ref.ResourceID))
		if err != nil || resource.Status != model.ResourceStatusReady || resource.Kind != ref.Kind {
			return nil, kernel.BadAuthRequest("参考素材不存在、未就绪或类型不匹配")
		}
		refs = append(refs, TaskReference{ResourceID: resource.ID, Kind: resource.Kind, Role: role, SlotKey: strings.TrimSpace(ref.SlotKey), durationMs: resource.DurationMs})
	}
	if tool != nil {
		capability := map[string]any{}
		if err := json.Unmarshal([]byte(tool.CapabilityJSON), &capability); err != nil {
			return nil, errors.New("工具能力配置无效")
		}
		if err := validateTaskCapabilities(tool.Kind, capability, refs); err != nil {
			return nil, err
		}
	}
	if req.Kind == KindModel {
		switch parameters["modelOperation"] {
		case "text_to_model":
			if len(refs) != 0 {
				return nil, kernel.BadAuthRequest("文字建模不接受参考图片")
			}
		case "image_to_model":
			if len(refs) != 1 {
				return nil, kernel.BadAuthRequest("单图建模需要一张参考图片")
			}
		case "multiview_to_model":
			if len(refs) < 2 || len(refs) > 4 || !frameRoles["front"] {
				return nil, kernel.BadAuthRequest("多视图建模需要正面及至少另一个方向的二至四张图片")
			}
			for _, ref := range refs {
				if ref.Role == "" || ref.Role == "reference" {
					return nil, kernel.BadAuthRequest("多视图建模需要为每张图片指定视角")
				}
			}
		}
	}
	prompt, values, err := compileTemplate(preset, fields, mode, req.TemplateValues, refs, req.Prompt)
	if err != nil {
		return nil, err
	}
	promptRequired := tool != nil && toolRequiresPrompt(tool) || tool == nil && req.Kind != KindAudio && !(req.Kind == KindModel && parameters["modelOperation"] != "text_to_model")
	if prompt == "" && promptRequired {
		return nil, kernel.BadAuthRequest("当前工具需要填写提示词")
	}
	if len(prompt) > 256000 {
		return nil, kernel.BadAuthRequest("模板生成的提示词过长")
	}
	metadata := map[string]any{"source": "workbench", "workbenchKind": req.Kind}
	operation := "image"
	if req.Kind == KindVideo {
		operation = videoOperation(refs)
		// Provider adapters read the same operation and frame identities as admission.
		metadata["videoEditOperation"] = operation
		for _, ref := range refs {
			if ref.Role == "first_frame" {
				metadata["videoStartFrameNodeId"] = ref.ResourceID
			} else if ref.Role == "last_frame" {
				metadata["videoEndFrameNodeId"] = ref.ResourceID
			}
		}
	}
	if req.Kind == KindAudio {
		operation = "audio"
	}
	if req.Kind == KindModel {
		operation, _ = parameters["modelOperation"].(string)
	}
	requiredOperation := operation
	if req.Kind == KindAudio {
		requiredOperation, _ = parameters["audioMode"].(string)
	}
	if required := toolConfig.CapabilityRequirements.Operation; required != "" && required != requiredOperation {
		return nil, kernel.BadAuthRequest("所选生成操作不符合工具要求")
	}
	workbenchSnapshot := map[string]any{"kind": req.Kind, "parameters": parameters, "templateMode": mode, "templateFields": fields, "templateValues": values, "renderedPrompt": prompt}
	snapshotReferences := make([]map[string]any, 0, len(refs))
	for _, ref := range refs {
		reference := map[string]any{"resourceId": ref.ResourceID, "kind": ref.Kind}
		if ref.Role != "" {
			reference["role"] = ref.Role
		}
		if ref.SlotKey != "" {
			reference["slotKey"] = ref.SlotKey
		}
		snapshotReferences = append(snapshotReferences, reference)
	}
	workbenchSnapshot["references"] = snapshotReferences
	if preset != nil {
		workbenchSnapshot["templatePrompt"] = preset.PromptTemplate
	}
	if batch != nil {
		workbenchSnapshot["batch"] = batch
	}
	if tool != nil {
		metadata["workbenchToolId"], metadata["workbenchToolName"], metadata["workbenchToolVersion"] = tool.ID, tool.Name, tool.Version
		workbenchSnapshot["toolId"], workbenchSnapshot["toolName"], workbenchSnapshot["toolVersion"] = tool.ID, tool.Name, tool.Version
	}
	metadata["workbench"] = workbenchSnapshot
	input := map[string]any{"mode": req.Kind, "prompt": prompt, "metadata": metadata}
	if req.Kind == KindModel {
		input["operation"] = operation
	}
	if len(refs) > 0 {
		imageRefs, videoRefs, audioRefs := []map[string]any{}, []map[string]any{}, []map[string]any{}
		for _, ref := range refs {
			value := map[string]any{"id": ref.ResourceID, "resourceId": ref.ResourceID, "storageKey": "resource:" + ref.ResourceID}
			if ref.Role != "" {
				value["role"] = ref.Role
			}
			if ref.SlotKey != "" {
				value["slotKey"] = ref.SlotKey
			}
			if ref.Kind != "image" && ref.durationMs > 0 {
				value["durationMs"] = ref.durationMs
			}
			switch ref.Kind {
			case "image":
				imageRefs = append(imageRefs, value)
			case "video":
				videoRefs = append(videoRefs, value)
			case "audio":
				audioRefs = append(audioRefs, value)
			}
		}
		if len(imageRefs) > 0 {
			input["referenceImages"] = imageRefs
		}
		if len(videoRefs) > 0 {
			input["referenceVideos"] = videoRefs
		}
		if len(audioRefs) > 0 {
			input["referenceAudios"] = audioRefs
		}
	}
	if preset != nil {
		meta := input["metadata"].(map[string]any)
		meta["workbenchPresetId"], meta["workbenchPresetVersion"], meta["workbenchPresetName"] = preset.ID, preset.Version, preset.Name
		meta["workbenchPresetPrompt"] = preset.PromptTemplate
		workbenchSnapshot := meta["workbench"].(map[string]any)
		workbenchSnapshot["presetId"], workbenchSnapshot["presetName"], workbenchSnapshot["presetVersion"] = preset.ID, preset.Name, preset.Version
		workbenchSnapshot["presetPrompt"] = preset.PromptTemplate
		workbenchSnapshot["templatePrompt"] = preset.PromptTemplate
	}
	return &TaskResolution{TaskType: "canvas_" + req.Kind, Operation: operation, Input: input, Parameters: parameters, Prompt: prompt, Tool: tool, Preset: preset}, nil
}

func videoOperation(refs []TaskReference) string {
	hasFrame, hasAudio := false, false
	for _, ref := range refs {
		switch ref.Kind {
		case "video":
			return "reference_to_video"
		case "image":
			if ref.Role != "first_frame" && ref.Role != "last_frame" {
				return "reference_to_video"
			}
			hasFrame = true
		case "audio":
			hasAudio = true
		}
	}
	if hasFrame {
		return "image_to_video"
	}
	if hasAudio {
		return "audio_to_video"
	}
	return "text_to_video"
}

func normalizeTaskParameters(kind string, params map[string]any) (map[string]any, error) {
	allowed := map[string]map[string]bool{
		KindImage: {"size": true, "quality": true, "imageResolution": true, "count": true},
		KindVideo: {"seconds": true, "ratio": true, "resolution": true, "generateAudio": true, "watermark": true},
		KindAudio: {"audioMode": true, "audioParameters": true, "audioVoice": true, "audioFormat": true, "audioSpeed": true, "audioInstructions": true, "audioLanguage": true, "audioDialect": true, "audioEmotionControlMethod": true, "audioEmotionRandom": true, "audioEmotionHappy": true, "audioEmotionAngry": true, "audioEmotionSad": true, "audioEmotionAfraid": true, "audioEmotionDisgusted": true, "audioEmotionMelancholic": true, "audioEmotionSurprised": true, "audioEmotionCalm": true},
		KindModel: {"modelOperation": true, "modelParameters": true},
	}[kind]
	if allowed == nil {
		return nil, kernel.BadAuthRequest("工作台类型无效")
	}
	normalized := make(map[string]any, len(params))
	for key, value := range params {
		if !allowed[key] {
			return nil, kernel.BadAuthRequest("生成参数包含不支持字段: " + key)
		}
		switch key {
		case "audioParameters", "modelParameters":
			object, ok := value.(map[string]any)
			encoded, err := json.Marshal(object)
			if !ok || err != nil || len(encoded) > 128000 || containsSensitiveURL(object) {
				return nil, kernel.BadAuthRequest("生成参数对象无效: " + key)
			}
			normalized[key] = object
		case "audioMode", "audioVoice", "audioFormat", "audioSpeed", "audioInstructions", "audioLanguage", "audioDialect", "modelOperation", "audioEmotionControlMethod", "audioEmotionRandom", "audioEmotionHappy", "audioEmotionAngry", "audioEmotionSad", "audioEmotionAfraid", "audioEmotionDisgusted", "audioEmotionMelancholic", "audioEmotionSurprised", "audioEmotionCalm":
			text, ok := value.(string)
			if !ok || len(text) > 12000 {
				return nil, kernel.BadAuthRequest("生成参数格式无效: " + key)
			}
			normalized[key] = strings.TrimSpace(text)
		case "size", "quality", "imageResolution", "ratio", "resolution":
			text, ok := value.(string)
			text = strings.TrimSpace(text)
			if !ok || len(text) > 64 || strings.Contains(text, "://") || strings.HasPrefix(strings.ToLower(text), "data:") {
				return nil, kernel.BadAuthRequest("生成参数格式无效: " + key)
			}
			if text != "" {
				normalized[key] = text
			}
		case "count", "seconds":
			number, ok := taskParameterInteger(value)
			max := 20
			if key == "seconds" {
				max = 3600
			}
			if !ok || number < 1 || number > max {
				return nil, kernel.BadAuthRequest("生成参数数值无效: " + key)
			}
			normalized[key] = number
		case "generateAudio", "watermark":
			flag, ok := value.(bool)
			if !ok {
				return nil, kernel.BadAuthRequest("生成参数格式无效: " + key)
			}
			normalized[key] = flag
		}
	}
	if kind == KindModel {
		switch normalized["modelOperation"] {
		case "text_to_model", "image_to_model", "multiview_to_model":
		default:
			return nil, kernel.BadAuthRequest("请选择有效的 3D 生成方式")
		}
	}
	return normalized, nil
}

func ToolSupportsSurface(surfaces []string, surface string) bool {
	if len(surfaces) == 0 {
		return surface == "workbench"
	}
	for _, allowed := range surfaces {
		if allowed == surface {
			return true
		}
	}
	return false
}

func taskParameterInteger(value any) (int, bool) {
	switch number := value.(type) {
	case int:
		return number, true
	case int64:
		return int(number), int64(int(number)) == number
	case float64:
		if math.IsNaN(number) || math.IsInf(number, 0) || math.Trunc(number) != number {
			return 0, false
		}
		return int(number), float64(int(number)) == number
	case json.Number:
		parsed, err := strconv.Atoi(number.String())
		return parsed, err == nil
	default:
		return 0, false
	}
}

func validReferenceRole(kind, referenceKind, role string) bool {
	if role == "" || role == "reference" {
		return kind == KindVideo || kind == KindAudio || referenceKind == "image"
	}
	if kind == KindModel && referenceKind == "image" {
		return role == "front" || role == "left" || role == "back" || role == "right"
	}
	return kind == KindVideo && referenceKind == "image" && (role == "first_frame" || role == "last_frame")
}

func resolveModelInput(req TaskInput) (string, string, string, map[string]any, error) {
	modelName := strings.TrimSpace(req.Model)
	logicalModelID := strings.TrimSpace(req.LogicalModelID)
	channelID := strings.TrimSpace(req.ChannelID)
	if req.ModelChoice != nil {
		choice := req.ModelChoice
		if choice.UserChannelID != "" {
			return "", "", "", nil, kernel.BadAuthRequest("工作台暂不接受浏览器自定义渠道选择")
		}
		if value := strings.TrimSpace(choice.LogicalModelID); value != "" {
			if logicalModelID != "" && logicalModelID != value {
				return "", "", "", nil, kernel.BadAuthRequest("模型选择字段不一致")
			}
			logicalModelID = value
		}
		if value := strings.TrimSpace(choice.ModelName); value != "" {
			if modelName != "" && modelName != value {
				return "", "", "", nil, kernel.BadAuthRequest("模型名称字段不一致")
			}
			modelName = value
		}
	}
	if modelName == "" {
		return "", "", "", nil, kernel.BadAuthRequest("必须选择一个模型")
	}
	// 创作页的系统目录模型多数只有渠道 ID + 模型名，没有 logicalModelId。
	// 两者都空才拒绝；渠道是否为系统渠道由后续 admission 再校验。
	if logicalModelID == "" && channelID == "" {
		return "", "", "", nil, kernel.BadAuthRequest("工作台任务必须选择系统模型目录中的模型")
	}
	config := map[string]any{"mode": req.Kind, "model": modelName}
	if channelID != "" {
		config["channelId"] = channelID
	}
	return modelName, logicalModelID, channelID, config, nil
}

func validReferenceKind(kind string) bool {
	return kind == "image" || kind == "video" || kind == "audio"
}

func containsSensitiveURL(value any) bool {
	switch item := value.(type) {
	case map[string]any:
		for key, child := range item {
			lower := strings.ToLower(key)
			if lower == "api_key" || lower == "apikey" || lower == "authorization" || lower == "headers" || lower == "baseurl" || lower == "base_url" || lower == "url" {
				return true
			}
			if containsSensitiveURL(child) {
				return true
			}
		}
	case []any:
		for _, child := range item {
			if containsSensitiveURL(child) {
				return true
			}
		}
	}
	return false
}

func validateTaskCapabilities(kind string, capability map[string]any, refs []TaskReference) error {
	allowedRefs, _ := capability["referenceKinds"].([]any)
	allowedSet := map[string]bool{}
	for _, value := range allowedRefs {
		if text, ok := value.(string); ok {
			allowedSet[text] = true
		}
	}
	var contract InputContract
	if raw, ok := capability["inputContract"]; ok {
		encoded, _ := json.Marshal(raw)
		_ = json.Unmarshal(encoded, &contract)
	}
	slots := map[string]ReferenceSlot{}
	for _, slot := range contract.Slots {
		slots[slot.Key] = slot
	}
	counts := map[string]int{}
	for _, ref := range refs {
		if len(allowedSet) > 0 && !allowedSet[ref.Kind] {
			return kernel.BadAuthRequest("当前工具不支持该类型参考素材")
		}
		if kind == KindImage && ref.Kind != "image" {
			return kernel.BadAuthRequest("生图任务只允许使用图片参考素材")
		}
		if kind == KindVideo && ref.Kind != "image" && ref.Kind != "video" && ref.Kind != "audio" {
			return kernel.BadAuthRequest("视频任务参考素材类型无效")
		}
		if len(contract.Slots) == 0 {
			continue
		}
		slotKey := strings.TrimSpace(ref.SlotKey)
		slot, ok := slots[slotKey]
		if !ok {
			return kernel.BadAuthRequest("参考素材未指定有效的输入槽位")
		}
		mediaAllowed := false
		for _, mediaType := range slot.MediaTypes {
			if mediaType == ref.Kind {
				mediaAllowed = true
				break
			}
		}
		if !mediaAllowed {
			return kernel.BadAuthRequest("参考素材类型与输入槽位不匹配")
		}
		if slot.Role != "" && slot.Role != ref.Role {
			return kernel.BadAuthRequest("参考素材角色与输入槽位不匹配")
		}
		counts[slotKey]++
		if counts[slotKey] > slot.MaxCount {
			return kernel.BadAuthRequest("输入槽位的参考素材数量超出上限")
		}
	}
	for _, slot := range contract.Slots {
		if counts[slot.Key] < slot.MinCount || (slot.Required && counts[slot.Key] == 0) {
			return kernel.BadAuthRequest("请补齐必需的输入素材：" + slot.Name)
		}
	}
	return nil
}

func toolRequiresPrompt(tool *model.WorkbenchTool) bool {
	if tool == nil {
		return true
	}
	config, err := parseCatalogConfig(tool.CapabilityJSON, tool.GuideJSON)
	return err != nil || config.InputContract.PromptRequired || config.InputContract.MinTextReferences > 0
}
