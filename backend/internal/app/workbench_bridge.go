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

// 工具目录和新任务共用项目归属及生成开关，历史作品只校验归属。
func (s *Service) requireWorkbenchGeneration(userID, kind, projectID string) error {
	if kind != WorkbenchKindImage && kind != WorkbenchKindVideo {
		return BadAuthRequest("工作台类型无效")
	}
	return s.requireTaskGenerationFeatures(userID, "", "canvas_"+kind, "", kind, map[string]any{"metadata": map[string]any{"ecommerceProjectId": projectID}})
}

func (s *Service) PublicWorkbenchTools(userID, kind, ecommerceProjectID string) ([]WorkbenchToolView, error) {
	if err := s.requireWorkbenchGeneration(userID, kind, ecommerceProjectID); err != nil {
		return nil, err
	}
	return s.workbenchDomain().PublicTools(kind)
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
	if err := s.requireWorkbenchGeneration(userID, req.Kind, projectID); err != nil {
		return nil, err
	}
	if req.EcommerceSampleTaskID != "" {
		if projectID == "" || req.Kind != WorkbenchKindImage {
			return nil, BadAuthRequest("仅商品图片任务可以使用已确认样稿")
		}
		project, err := s.repo.EcommerceProject(userID, projectID)
		if err != nil {
			return nil, NotFound("电商项目不存在")
		}
		var plan model.EcommercePlan
		if json.Unmarshal([]byte(project.PlanJSON), &plan) != nil || plan.Sample == nil || plan.Sample.TaskID != req.EcommerceSampleTaskID {
			return nil, BadAuthRequest("样稿已更换，请重新确认")
		}
		if err := s.validateEcommerceSample(userID, projectID, &plan); err != nil {
			return nil, err
		}
		found := false
		for _, ref := range req.References {
			if ref.Kind == "image" && ref.ResourceID == plan.Sample.ResourceID {
				found = true
				break
			}
		}
		if !found {
			return nil, BadAuthRequest("图片任务未引用已确认的样稿")
		}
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
		if req.EcommerceSampleTaskID != "" {
			resolved.Input["metadata"].(map[string]any)["ecommerceSampleTaskId"] = req.EcommerceSampleTaskID
		}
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
	if kind != WorkbenchKindImage && kind != WorkbenchKindVideo {
		return nil, BadAuthRequest("工作台类型无效")
	}
	projectID := ""
	if len(ecommerceProjectIDs) > 0 {
		projectID = strings.TrimSpace(ecommerceProjectIDs[0])
	}
	if projectID != "" {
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
