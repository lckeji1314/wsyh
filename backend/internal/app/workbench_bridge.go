package app

import (
	"encoding/json"
	"strings"

	"yingce/backend/internal/assets"
	"yingce/backend/internal/model"
	"yingce/backend/internal/workbench"
)

const (
	WorkbenchKindImage = workbench.KindImage
	WorkbenchKindVideo = workbench.KindVideo
	WorkbenchKindAudio = workbench.KindAudio
	WorkbenchKindModel = workbench.KindModel
)

type (
	WorkbenchToolInput   = workbench.ToolInput
	WorkbenchPresetInput = workbench.PresetInput
	WorkbenchToolView    = workbench.ToolView
	WorkbenchPresetView  = workbench.PresetView
	WorkbenchTaskInput   = workbench.TaskInput
)

type workbenchAdminGate struct{ svc *Service }

func (g workbenchAdminGate) RequireAdmin(user *model.User) error {
	if g.svc == nil {
		return Unauthorized("请先登录")
	}
	return g.svc.RequireAdmin(user)
}
func (g workbenchAdminGate) AppendAudit(actor *model.User, action, targetType, targetID, summary string, metadata any) error {
	if g.svc == nil {
		return Unauthorized("请先登录")
	}
	return g.svc.appendAdminAudit(actor, action, targetType, targetID, summary, metadata)
}

func (g workbenchAdminGate) WorkbenchResourceAccess(resourceID string) (string, error) {
	if g.svc == nil {
		return "", Unauthorized("请先登录")
	}
	resource, err := g.svc.repo.Resource(strings.TrimSpace(resourceID))
	if err != nil {
		return "", NotFound("工具展示资源不存在")
	}
	if resource.Kind != "image" && resource.Kind != "video" && resource.Kind != "audio" || resource.Status != model.ResourceStatusReady {
		return "", BadAuthRequest("工具展示资源不可用")
	}
	access, err := g.svc.resolveResourceAccess(resource, ResourceAccessOptions{Purpose: assets.PurposeDisplay})
	if err != nil {
		return "", err
	}
	return access.URL, nil
}

func (s *Service) workbenchDomain() *workbench.Service {
	if s == nil {
		return workbench.New(nil, nil, nil)
	}
	if s.workbench != nil {
		return s.workbench
	}
	return workbench.New(s.repo, workbenchAdminGate{svc: s}, workbenchAdminGate{svc: s})
}

func (s *Service) EnsureBuiltinWorkbenchCatalog() error {
	return s.workbenchDomain().EnsureBuiltinCatalog()
}

func (s *Service) PublicWorkbenchTools(userID, kind, ecommerceProjectID string) ([]WorkbenchToolView, error) {
	ecommerceProjectID = strings.TrimSpace(ecommerceProjectID)
	if ecommerceProjectID != "" {
		if kind != workbench.KindVideo {
			return nil, BadAuthRequest("电商项目仅用于商品视频目录")
		}
		if _, err := s.repo.EcommerceProject(userID, ecommerceProjectID); err != nil {
			return nil, NotFound("电商项目不存在")
		}
		if err := s.RequireFeature(FeatureEcommerce); err != nil {
			return nil, err
		}
		if err := s.RequireFeature(FeatureEcommerceVideo); err != nil {
			return nil, err
		}
	} else if kind == workbench.KindImage {
		if err := s.RequireFeature(FeatureImageWorkbench); err != nil {
			return nil, err
		}
	} else if kind == workbench.KindVideo {
		if err := s.RequireFeature(FeatureVideoWorkbench); err != nil {
			return nil, err
		}
	} else if kind == workbench.KindAudio {
		if err := s.RequireFeature(FeatureAudioWorkbench); err != nil {
			return nil, err
		}
	} else if kind == workbench.KindModel {
		if err := s.RequireFeature(FeatureModelWorkbench); err != nil {
			return nil, err
		}
	} else {
		return nil, BadAuthRequest("工作台类型无效")
	}
	tools, err := s.workbenchDomain().PublicTools(kind)
	if err != nil {
		return nil, err
	}
	surface := "workbench"
	if ecommerceProjectID != "" {
		surface = "ecommerce_video"
	}
	filtered := make([]WorkbenchToolView, 0, len(tools))
	for _, tool := range tools {
		if workbench.ToolSupportsSurface(tool.Surfaces, surface) {
			filtered = append(filtered, tool)
		}
	}
	return filtered, nil
}

func (s *Service) AdminWorkbenchTools(actor *model.User, kind string) ([]WorkbenchToolView, error) {
	return s.workbenchDomain().AdminTools(actor, kind)
}
func (s *Service) CreateWorkbenchTool(actor *model.User, req WorkbenchToolInput) (*WorkbenchToolView, error) {
	return s.workbenchDomain().CreateTool(actor, req)
}
func (s *Service) UpdateWorkbenchTool(actor *model.User, id string, req WorkbenchToolInput) (*WorkbenchToolView, error) {
	return s.workbenchDomain().UpdateTool(actor, id, req)
}
func (s *Service) SetWorkbenchToolEnabled(actor *model.User, id string, enabled bool) error {
	return s.workbenchDomain().SetToolEnabled(actor, id, enabled)
}
func (s *Service) CreateWorkbenchPreset(actor *model.User, req WorkbenchPresetInput) (*WorkbenchPresetView, error) {
	return s.workbenchDomain().CreatePreset(actor, req)
}
func (s *Service) UpdateWorkbenchPreset(actor *model.User, id string, req WorkbenchPresetInput) (*WorkbenchPresetView, error) {
	return s.workbenchDomain().UpdatePreset(actor, id, req)
}
func (s *Service) SetWorkbenchPresetEnabled(actor *model.User, id string, enabled bool) error {
	return s.workbenchDomain().SetPresetEnabled(actor, id, enabled)
}

func (s *Service) CreateWorkbenchTask(userID string, req WorkbenchTaskInput, traceID, requestID string) (*model.Task, error) {
	projectID := strings.TrimSpace(req.EcommerceProjectID)
	if req.Kind == "video" && projectID != "" {
		if err := s.validateWorkbenchEcommerceRevision(userID, projectID, req.EcommerceProjectRevision, req.EcommerceRoundID); err != nil {
			return nil, err
		}
	}
	if err := s.requireTaskGenerationFeatures(userID, "", "canvas_"+req.Kind, "", req.Kind, map[string]any{"metadata": map[string]any{"ecommerceProjectId": projectID}}); err != nil {
		return nil, err
	}
	if req.Kind != WorkbenchKindImage && req.Kind != WorkbenchKindVideo && req.Kind != WorkbenchKindAudio && req.Kind != WorkbenchKindModel {
		return nil, BadAuthRequest("工作台类型无效")
	}
	resolved, err := s.workbenchDomain().ResolveTask(userID, req)
	if err != nil {
		return nil, err
	}
	providerConfig, err := s.resolveWorkbenchProviderConfig(userID, req.Kind, resolved.Operation, resolved.Model, resolved.LogicalModelID, resolved.ChannelID, resolved.Parameters, resolved.Input)
	if err != nil {
		return nil, err
	}
	resolved.Input["config"] = providerConfig
	if projectID != "" {
		resolved.Input["metadata"].(map[string]any)["ecommerceProjectId"] = projectID
		resolved.Input["metadata"].(map[string]any)["ecommerceProjectRevision"] = req.EcommerceProjectRevision
		resolved.Input["metadata"].(map[string]any)["ecommerceRoundId"] = req.EcommerceRoundID
	}
	modelName, ok := providerConfig["model"].(string)
	if !ok || strings.TrimSpace(modelName) == "" {
		return nil, BadAuthRequest("所选系统模型不可用")
	}
	resolved.Model = modelName
	return s.CreateTask(userID, CreateTaskRequest{ProjectID: projectID, Type: resolved.TaskType, Operation: resolved.Operation, Prompt: resolved.Prompt, Model: resolved.Model, LogicalModelID: resolved.LogicalModelID, Input: resolved.Input, TraceID: traceID, RequestID: requestID, workbenchKind: req.Kind})
}

// The generic tasks endpoint also accepts workbench submissions from configured user channels.
// Compile against the stored preset and actual authorized media, never a client-provided schema.
func (s *Service) prepareWorkbenchTemplateTask(userID, taskType string, input map[string]any, prompt string) (string, error) {
	metadata, _ := input["metadata"].(map[string]any)
	if metadata == nil || metadata["workbench"] == nil {
		if metadata != nil && (stringValue(metadata["workbenchToolId"]) != "" || stringValue(metadata["workbenchPresetId"]) != "") {
			return "", BadAuthRequest("工作台工具任务缺少完整模板快照")
		}
		return prompt, nil
	}
	snapshot, ok := metadata["workbench"].(map[string]any)
	if !ok {
		return "", BadAuthRequest("工作台模板参数必须是对象")
	}
	encoded, err := json.Marshal(snapshot)
	if err != nil {
		return "", BadAuthRequest("工作台模板参数无效")
	}
	var request workbench.TaskInput
	if err := json.Unmarshal(encoded, &request); err != nil {
		return "", BadAuthRequest("工作台模板字段或版本格式无效")
	}
	if taskType != "canvas_"+request.Kind || request.Kind != stringValue(input["mode"]) {
		return "", BadAuthRequest("工作台模板与生成任务类型不匹配")
	}
	if metadata["source"] != "workbench" || stringValue(metadata["workbenchKind"]) != request.Kind {
		return "", BadAuthRequest("工作台模板必须携带一致的来源和功能范围")
	}
	request.Prompt = prompt
	request.EcommerceProjectID = strings.TrimSpace(stringValue(metadata["ecommerceProjectId"]))
	if request.Kind == "video" && request.EcommerceProjectID != "" {
		revision := int64(0)
		if value, exists := metadata["ecommerceProjectRevision"]; exists {
			number, ok := workbenchBatchInteger(value)
			if !ok || number < 0 {
				return "", BadAuthRequest("电商项目版本无效")
			}
			revision = int64(number)
		}
		if err := s.validateWorkbenchEcommerceRevision(userID, request.EcommerceProjectID, revision, stringValue(metadata["ecommerceRoundId"])); err != nil {
			return "", err
		}
	}
	request.References = nil
	for _, media := range []struct{ key, kind string }{{"referenceImages", "image"}, {"referenceVideos", "video"}, {"referenceAudios", "audio"}} {
		value, exists := input[media.key]
		if !exists || value == nil {
			continue
		}
		items, ok := value.([]any)
		if !ok {
			return "", BadAuthRequest("工作台参考素材格式无效")
		}
		for _, item := range items {
			reference, ok := item.(map[string]any)
			if !ok {
				return "", BadAuthRequest("工作台参考素材格式无效")
			}
			resourceID := strings.TrimSpace(stringValue(reference["resourceId"]))
			storageKey := strings.TrimSpace(stringValue(reference["storageKey"]))
			if strings.HasPrefix(storageKey, "resource:") {
				storageID := strings.TrimPrefix(storageKey, "resource:")
				if resourceID != "" && resourceID != storageID {
					return "", BadAuthRequest("工作台参考素材身份不一致")
				}
				resourceID = storageID
			}
			if resourceID == "" {
				return "", BadAuthRequest("工作台素材必须先上传并登记资源")
			}
			request.References = append(request.References, workbench.TaskReference{ResourceID: resourceID, Kind: media.kind, Role: stringValue(reference["role"]), SlotKey: stringValue(reference["slotKey"])})
		}
	}
	resolved, err := s.workbenchDomain().ResolveInput(userID, request)
	if err != nil {
		return "", err
	}
	if request.Kind == WorkbenchKindModel && stringValue(input["operation"]) != resolved.Operation {
		return "", BadAuthRequest("模型生成方式与工具参数不一致")
	}
	// The template snapshot and executable settings must describe the same request.
	if request.Kind == WorkbenchKindAudio || request.Kind == WorkbenchKindModel {
		config, ok := input["config"].(map[string]any)
		if !ok {
			return "", BadAuthRequest("工作台缺少生成配置")
		}
		for _, key := range workbenchMediaParameterKeys(request.Kind) {
			delete(config, key)
		}
		for key, value := range resolved.Parameters {
			config[key] = value
		}
	}
	for _, media := range []struct{ key, kind string }{{"referenceImages", "image"}, {"referenceVideos", "video"}, {"referenceAudios", "audio"}} {
		items, _ := input[media.key].([]any)
		canonical, _ := resolved.Input[media.key].([]map[string]any)
		for index, item := range items {
			if index >= len(canonical) {
				break
			}
			ref := item.(map[string]any)
			for _, key := range []string{"id", "resourceId", "role", "slotKey"} {
				delete(ref, key)
				if value, exists := canonical[index][key]; exists {
					ref[key] = value
				}
			}
		}
	}
	// Keep the already-normalized media payload intact: it can carry provider-relevant
	// dimensions and media metadata. ResolveInput separately verifies each real resource,
	// owner, type, and slot before any generation admission or billing.
	for _, key := range []string{"workbenchToolId", "workbenchToolName", "workbenchToolVersion", "workbenchPresetId", "workbenchPresetName", "workbenchPresetVersion", "workbenchPresetPrompt", "videoStartFrameNodeId", "videoEndFrameNodeId"} {
		delete(metadata, key)
	}
	for key, value := range resolved.Input["metadata"].(map[string]any) {
		metadata[key] = value
	}
	input["prompt"] = resolved.Prompt
	return resolved.Prompt, nil
}

func (s *Service) WorkbenchTasks(userID, kind string, activeOnly bool, limit int, ecommerceProjectIDs ...string) ([]TaskSummary, error) {
	if kind != WorkbenchKindImage && kind != WorkbenchKindVideo && kind != WorkbenchKindAudio && kind != WorkbenchKindModel {
		return nil, BadAuthRequest("工作台类型无效")
	}
	projectID := ""
	if len(ecommerceProjectIDs) > 0 {
		projectID = strings.TrimSpace(ecommerceProjectIDs[0])
	}
	if projectID != "" {
		if kind != WorkbenchKindVideo {
			return nil, BadAuthRequest("电商项目筛选仅用于商品视频")
		}
		if _, err := s.repo.EcommerceProject(userID, projectID); err != nil {
			return nil, NotFound("电商项目不存在")
		}
	}
	return s.TasksWithOptions(userID, TaskListOptions{Limit: limit, ProjectID: projectID, ActiveOnly: activeOnly, WorkbenchKind: kind})
}

func (s *Service) resolveWorkbenchProviderConfig(userID, kind, operation, modelName, logicalModelID, channelID string, parameters map[string]any, input map[string]any) (map[string]any, error) {
	config := map[string]any{"mode": kind}
	if kind == WorkbenchKindImage {
		for _, key := range []string{"size", "quality", "imageResolution", "count"} {
			if value, exists := parameters[key]; exists {
				config[key] = providerConfigOptionValue(value)
			}
		}
	} else if kind == WorkbenchKindVideo {
		for inputKey, configKey := range map[string]string{
			"seconds": "videoSeconds", "ratio": "size", "resolution": "vquality",
			"generateAudio": "videoGenerateAudio", "watermark": "videoWatermark",
			"promptOptimization": "videoPromptOptimization",
		} {
			if value, exists := parameters[inputKey]; exists {
				config[configKey] = providerConfigOptionValue(value)
			}
		}
	} else if kind == WorkbenchKindAudio || kind == WorkbenchKindModel {
		for key, value := range parameters {
			config[key] = value
		}
	} else {
		return nil, BadAuthRequest("工作台类型无效")
	}
	if logicalModelID != "" {
		config["model"] = modelName
		return config, nil
	}
	channelID = strings.TrimSpace(channelID)
	modelName = strings.TrimSpace(modelName)
	if channelID == "" || modelName == "" {
		return nil, BadAuthRequest("所选系统模型不可用")
	}
	config["channelId"] = channelID
	config["model"] = modelName
	input["config"] = config
	// Match CreateTask's JSON shape so reference counts affect admission and pricing.
	normalizedInput, err := normalizeTaskInput(input)
	if err != nil {
		return nil, err
	}
	access, err := s.userGroupAccess(userID)
	if err != nil {
		return nil, err
	}
	resolved, err := s.resolveSystemChannelModelSelection(access, normalizedInput, "canvas_"+kind, operation)
	if err != nil {
		return nil, err
	}
	providerConfig, _ := resolved["config"].(map[string]any)
	if len(providerConfig) == 0 {
		return nil, BadAuthRequest("所选系统模型不可用")
	}
	return providerConfig, nil
}

func workbenchMediaParameterKeys(kind string) []string {
	if kind == WorkbenchKindModel {
		return []string{"modelOperation", "modelParameters"}
	}
	return []string{"audioMode", "audioParameters", "audioVoice", "audioFormat", "audioSpeed", "audioInstructions", "audioLanguage", "audioDialect", "audioEmotionControlMethod", "audioEmotionRandom", "audioEmotionHappy", "audioEmotionAngry", "audioEmotionSad", "audioEmotionAfraid", "audioEmotionDisgusted", "audioEmotionMelancholic", "audioEmotionSurprised", "audioEmotionCalm"}
}

func (s *Service) validateWorkbenchEcommerceRevision(userID, projectID string, revision int64, roundID string) error {
	if revision == 0 && roundID == "" {
		return nil
	}
	project, err := s.repo.EcommerceProject(userID, projectID)
	if err != nil {
		return NotFound("电商项目不存在")
	}
	if revision < 1 || project.Revision != revision || project.ActiveRoundID != roundID {
		return creationConflict("商品项目或轮次已变化，请刷新素材后重新提交")
	}
	return nil
}

// Validate requirements against the resolved model, after system routing and before billing.
func (s *Service) validateWorkbenchTaskModel(input map[string]any) error {
	metadata, _ := input["metadata"].(map[string]any)
	if metadata == nil || metadata["source"] != "workbench" {
		return nil
	}
	toolID := strings.TrimSpace(stringValue(metadata["workbenchToolId"]))
	if toolID == "" {
		return nil
	}
	tool, err := s.repo.WorkbenchTool(toolID)
	if err != nil || !tool.Enabled {
		return BadAuthRequest("所选工具未开放")
	}
	if tool.Kind != stringValue(input["mode"]) || tool.Kind != stringValue(metadata["workbenchKind"]) {
		return BadAuthRequest("所选工具与任务类型不一致")
	}
	var definition struct {
		CapabilityRequirements workbench.CapabilityRequirements `json:"capabilityRequirements"`
		Surfaces               []string                         `json:"surfaces"`
	}
	if err := json.Unmarshal([]byte(tool.CapabilityJSON), &definition); err != nil {
		return BadAuthRequest("工具能力配置无效")
	}
	surface := "workbench"
	if strings.TrimSpace(stringValue(metadata["ecommerceProjectId"])) != "" {
		surface = "ecommerce_video"
	}
	if !workbench.ToolSupportsSurface(definition.Surfaces, surface) {
		return BadAuthRequest("所选工具不适用于当前创作入口")
	}
	requirements := definition.CapabilityRequirements
	if requirements.Operation == "" && requirements.Output == "" && len(requirements.ProtocolIDs) == 0 {
		return nil
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		return BadAuthRequest("工具任务参数无效")
	}
	var task canvasGenerationInput
	if err := json.Unmarshal(encoded, &task); err != nil {
		return BadAuthRequest("工具任务参数无效")
	}
	operation := task.Mode
	switch task.Mode {
	case "model":
		operation = task.Operation
	case "audio":
		operation = task.Config.AudioMode
	case "video":
		operation = task.videoOperation()
	}
	if requirements.Operation != "" && operation != requirements.Operation {
		return BadAuthRequest("当前模型操作不符合工具要求")
	}
	if requirements.Output == "" && len(requirements.ProtocolIDs) == 0 {
		return nil
	}
	registry := s.protocolRegistry()
	channelID := firstNonEmpty(task.Config.ChannelID, systemChannelIDFromBaseURL(task.Config.BaseURL))
	if channelID != "" {
		item, err := s.repo.ChannelModelByKey(channelID, providerChannelModelKey(task.Config))
		if err != nil || item.Capability != task.Mode {
			return BadAuthRequest("工具所需模型不可用")
		}
		release, err := selectModelRelease(registry, string(item.Protocol), item.ProtocolRelease)
		if err != nil {
			return err
		}
		registry = release.Registry
		task.Config.InterfaceType = string(item.Protocol)
	}
	adapter, ok := registry.Resolve(task.Config.InterfaceType)
	if !ok {
		return BadAuthRequest("当前模型输出类型不符合工具要求")
	}
	meta := adapter.Metadata()
	if len(requirements.ProtocolIDs) > 0 {
		allowed := false
		for _, id := range requirements.ProtocolIDs {
			if id == meta.ID {
				allowed = true
				break
			}
		}
		if !allowed {
			return BadAuthRequest("当前模型协议不符合工具要求")
		}
	}
	if requirements.Output == "" {
		return nil
	}
	output := ""
	if meta.Audio != nil {
		output = meta.Audio.Output
	} else {
		for _, category := range meta.Categories {
			if category == "audio" {
				output = "audio"
			}
		}
	}
	if output != requirements.Output {
		return BadAuthRequest("当前模型输出类型不符合工具要求")
	}
	return nil
}
