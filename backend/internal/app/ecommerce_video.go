package app

import (
	"encoding/json"
	"errors"
	"maps"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/workbench"
)

type EcommerceVideoModelSelection struct {
	Model          string `json:"model"`
	LogicalModelID string `json:"logicalModelId,omitempty"`
	ChannelID      string `json:"channelId,omitempty"`
}

type EcommerceVideoRequest struct {
	ProjectID      string                       `json:"projectId"`
	ToolID         string                       `json:"toolId,omitempty"`
	PresetID       string                       `json:"presetId,omitempty"`
	Prompt         string                       `json:"prompt"`
	ModelSelection EcommerceVideoModelSelection `json:"modelSelection"`
	TargetSeconds  int                          `json:"targetSeconds"`
	Parameters     map[string]any               `json:"parameters"`
	References     []workbench.TaskReference    `json:"references"`
	SkillRefs      *[]model.SkillSourceRef      `json:"skillRefs,omitempty"`
}

type EcommerceVideoCreateRequest struct {
	EcommerceVideoRequest
	IdempotencyKey string `json:"idempotencyKey"`
	QuoteSignature string `json:"quoteSignature"`
}

type EcommerceVideoSegment struct {
	Index               int    `json:"index"`
	GenerateSeconds     int    `json:"generateSeconds"`
	KeepSeconds         int    `json:"keepSeconds"`
	Prompt              string `json:"prompt,omitempty"`
	Intent              string `json:"intent,omitempty"`
	TaskID              string `json:"taskId,omitempty"`
	ResourceID          string `json:"resourceId,omitempty"`
	TailFrameResourceID string `json:"tailFrameResourceId,omitempty"`
	DurationMs          int64  `json:"durationMs,omitempty"`
	Microcredits        int64  `json:"microcredits"`
}

type EcommerceVideoQuote struct {
	TargetSeconds     int                     `json:"targetSeconds"`
	SegmentCount      int                     `json:"segmentCount"`
	Segments          []EcommerceVideoSegment `json:"segments"`
	VideoMicrocredits int64                   `json:"videoMicrocredits"`
	TextMicrocredits  int64                   `json:"textMicrocredits"`
	TotalMicrocredits int64                   `json:"totalMicrocredits"`
	Estimated         bool                    `json:"estimated"`
	QuoteSignature    string                  `json:"quoteSignature"`
}

type ecommerceVideoSnapshot struct {
	Request        EcommerceVideoRequest  `json:"request"`
	ToolName       string                 `json:"toolName"`
	ToolCapability string                 `json:"toolCapability"`
	PresetPrompt   string                 `json:"presetPrompt"`
	SkillText      string                 `json:"skillText"`
	Planner        EcommerceAgentModelRef `json:"planner"`
	ThinkingLevel  string                 `json:"thinkingLevel"`
	PromptMaxChars int                    `json:"promptMaxChars"`
	Quote          EcommerceVideoQuote    `json:"quote"`
}

type EcommerceVideoRunView struct {
	model.EcommerceVideoRun
	IdempotencyKey string                       `json:"idempotencyKey"`
	Input          EcommerceVideoRequest        `json:"input"`
	Prompt         string                       `json:"prompt"`
	ToolName       string                       `json:"toolName"`
	ModelSelection EcommerceVideoModelSelection `json:"modelSelection"`
	Segments       []EcommerceVideoSegment      `json:"segments"`
	TaskID         string                       `json:"taskId,omitempty"`
	Result         *TaskSummary                 `json:"result,omitempty"`
	CanRetry       bool                         `json:"canRetry"`
}

func (s *Service) requireEcommerceVideo(userID, projectID string) error {
	for _, feature := range []string{FeatureEcommerce, FeatureEcommerceVideo} {
		if err := s.RequireFeature(feature); err != nil {
			return err
		}
	}
	if projectID != "" {
		if _, err := s.repo.EcommerceProject(userID, projectID); err != nil {
			return NotFound("电商项目不存在")
		}
	}
	return nil
}

func splitEcommerceVideoDuration(seconds int, duration VideoDurationConfig) ([]EcommerceVideoSegment, error) {
	if seconds < 1 || seconds > 60 {
		return nil, BadAuthRequest("商品视频总时长须为 1–60 秒")
	}
	options := dramaDurationOptions(duration)
	_, maximum := options.Bounds()
	if maximum <= 0 {
		return nil, BadAuthRequest("所选视频模型未配置有效的时长上限")
	}
	segments := []EcommerceVideoSegment{}
	for remaining := seconds; remaining > 0; {
		keep := min(remaining, maximum)
		generate := production.SnapVideoSeconds(int64(keep)*1000, options)
		if !videoDurationAllowed(duration, generate) || generate < keep {
			return nil, BadAuthRequest("所选视频模型的时长档位无效")
		}
		segments = append(segments, EcommerceVideoSegment{Index: len(segments) + 1, GenerateSeconds: generate, KeepSeconds: keep})
		remaining -= keep
	}
	return segments, nil
}

func (s *Service) QuoteEcommerceVideo(userID string, req EcommerceVideoRequest) (*EcommerceVideoQuote, error) {
	snapshot, err := s.prepareEcommerceVideo(userID, req)
	if err != nil {
		return nil, err
	}
	return &snapshot.Quote, nil
}

func (s *Service) prepareEcommerceVideo(userID string, req EcommerceVideoRequest) (*ecommerceVideoSnapshot, error) {
	req.ProjectID, req.ToolID, req.PresetID, req.Prompt = strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.ToolID), strings.TrimSpace(req.PresetID), strings.TrimSpace(req.Prompt)
	if err := s.requireEcommerceVideo(userID, req.ProjectID); err != nil {
		return nil, err
	}
	if utf8.RuneCountInString(req.Prompt) > 32000 || len(req.References) > 20 {
		return nil, BadAuthRequest("创作描述或素材数量超过限制")
	}
	params := maps.Clone(req.Parameters)
	delete(params, "seconds")
	resolved, err := s.workbenchDomain().ResolveTask(userID, workbench.TaskInput{Kind: workbench.KindVideo, ToolID: req.ToolID, PresetID: req.PresetID, Prompt: req.Prompt, Model: req.ModelSelection.Model, LogicalModelID: req.ModelSelection.LogicalModelID, ChannelID: req.ModelSelection.ChannelID, Parameters: params, References: req.References})
	if err != nil {
		return nil, err
	}
	req.Parameters = resolved.Parameters
	req.Prompt = resolved.Prompt
	req.ModelSelection = EcommerceVideoModelSelection{Model: resolved.Model, LogicalModelID: resolved.LogicalModelID, ChannelID: resolved.ChannelID}
	if req.ModelSelection.LogicalModelID != "" && req.ModelSelection.ChannelID != "" {
		return nil, InvalidModelSelection("逻辑模型与固定渠道不能同时选择")
	}
	var videoDurations []int64
	for i := range req.References {
		ref := &req.References[i]
		ref.ResourceID, ref.Role, ref.SlotKey = strings.TrimSpace(ref.ResourceID), strings.TrimSpace(ref.Role), strings.TrimSpace(ref.SlotKey)
		if ref.Kind == "video" {
			resource, err := s.repo.ResourceForUser(userID, ref.ResourceID)
			if err != nil || resource.DurationMs <= 0 {
				return nil, BadAuthRequest("参考视频的实际时长尚未就绪")
			}
			videoDurations = append(videoDurations, resource.DurationMs)
		}
	}
	profile, err := s.ecommerceVideoCapability(userID, req.ModelSelection)
	if err != nil {
		return nil, err
	}
	segments, err := splitEcommerceVideoDuration(req.TargetSeconds, profile.Duration)
	if err != nil {
		return nil, err
	}
	if len(segments) > 1 {
		if len(profile.Operations) > 0 && !containsString(profile.Operations, "image_to_video") || profile.References.MaxImages < 1 {
			return nil, BadAuthRequest("所选模型不支持首帧续接，请更换模型或缩短至单段时长")
		}
		images := 1
		for _, ref := range req.References {
			if ref.Kind == "image" && ref.Role != "first_frame" {
				images++
			}
		}
		if images > profile.References.MaxImages {
			return nil, BadAuthRequest("续接首帧与参考图片合计超过模型上限，请减少参考图或更换模型")
		}
	}
	selected := []model.SkillSourceRef{}
	if req.SkillRefs != nil {
		selected = *req.SkillRefs
	} else {
		stored := []string{}
		if resolved.Tool != nil {
			stored = append(stored, resolved.Tool.SkillRefsJSON)
		}
		if resolved.Preset != nil {
			stored = append(stored, resolved.Preset.SkillRefsJSON)
		}
		for _, raw := range stored {
			if strings.TrimSpace(raw) == "" {
				continue
			}
			var refs []model.SkillSourceRef
			if json.Unmarshal([]byte(raw), &refs) != nil {
				return nil, BadAuthRequest("工具技能配置无效")
			}
			selected = workbench.MergeSkillSourceRefs(selected, refs)
		}
	}
	selected, err = workbench.NormalizeSkillSourceRefs(selected)
	if err != nil {
		return nil, err
	}
	skillText, err := s.ResolveSkillSourceRefs(userID, selected)
	if err != nil {
		return nil, err
	}
	req.SkillRefs = &selected
	planner, thinking, err := s.ecommerceVideoPlanningModel()
	if err != nil {
		return nil, err
	}
	snapshot := &ecommerceVideoSnapshot{Request: req, SkillText: skillText, Planner: planner, ThinkingLevel: thinking, PromptMaxChars: profile.References.PromptMaxChars, Quote: EcommerceVideoQuote{TargetSeconds: req.TargetSeconds, SegmentCount: len(segments), Segments: segments}}
	if resolved.Tool != nil {
		snapshot.ToolName, snapshot.ToolCapability = resolved.Tool.Name, resolved.Tool.CapabilityJSON
	}
	if resolved.Preset != nil {
		snapshot.PresetPrompt = resolved.Preset.PromptTemplate
	}
	for i := range segments {
		intent := ecommerceVideoIntent(req, segments[i], i, len(segments))
		intent.ReferenceVideoDurationsMs = videoDurations
		quote, err := s.ecommerceVideoModelQuote(userID, req.ModelSelection, intent)
		if err != nil {
			return nil, err
		}
		snapshot.Quote.Segments[i].Microcredits = quote.AmountMicrocredits
		snapshot.Quote.VideoMicrocredits += quote.AmountMicrocredits
		snapshot.Quote.Estimated = snapshot.Quote.Estimated || quote.Estimated
	}
	plannerTask, order, err := s.prepareEcommerceVideoPlanner(userID, "", snapshot)
	if err != nil {
		return nil, err
	}
	if order != nil {
		snapshot.Quote.TextMicrocredits = order.AmountMicrocredits
		snapshot.Quote.Estimated = snapshot.Quote.Estimated || order.BillingMode == "token"
	}
	var plannerInput map[string]any
	if err := json.Unmarshal([]byte(plannerTask.InputJSON), &plannerInput); err != nil {
		return nil, err
	}
	config, _ := plannerInput["config"].(map[string]any)
	priceSignature, err := s.repo.CreationPriceSignature(plannerTask, stringValue(config["channelId"]), stringValue(config["model"]))
	if err != nil {
		return nil, err
	}
	snapshot.Quote.TotalMicrocredits = snapshot.Quote.TextMicrocredits + snapshot.Quote.VideoMicrocredits
	// Project identity does not change a quote, so an unsaved form can be quoted first.
	signatureRequest := snapshot.Request
	signatureRequest.ProjectID = ""
	snapshot.Quote.QuoteSignature = creationHash([]any{signatureRequest, snapshot.Quote, skillText, planner, thinking, priceSignature, snapshot.ToolCapability, snapshot.PresetPrompt})
	return snapshot, nil
}

func (s *Service) ecommerceVideoCapability(userID string, choice EcommerceVideoModelSelection) (*VideoCapabilityConfig, error) {
	access, err := s.userGroupAccess(userID)
	if err != nil {
		return nil, err
	}
	var cm *model.ChannelModel
	if choice.LogicalModelID != "" {
		route, routeErr := s.ResolveLogicalModel(access, choice.LogicalModelID, ModelRequestIntent{Capability: "video"})
		if routeErr != nil {
			return nil, routeErr
		}
		cm = &route.ChannelModel
	} else {
		if err := access.requireChannel(choice.ChannelID); err != nil {
			return nil, err
		}
		cm, err = s.repo.ChannelModelByKey(choice.ChannelID, choice.Model)
		if err != nil {
			return nil, InvalidModelSelection("所选视频模型不可用")
		}
	}
	profile, err := normalizedChannelModelCapability(cm, s.protocolRegistry())
	if err != nil || profile == nil || profile.Video == nil || profile.Video.Processing != nil {
		return nil, InvalidModelSelection("请选择可生成视频的系统模型")
	}
	return profile.Video, nil
}

func ecommerceVideoIntent(req EcommerceVideoRequest, segment EcommerceVideoSegment, index, count int) ModelRequestIntent {
	inputs := map[string]int{}
	first, last := false, false
	for _, ref := range req.References {
		if ref.Role == "first_frame" && index > 0 || ref.Role == "last_frame" && index < count-1 {
			continue
		}
		inputs[ref.Kind]++
		first = first || ref.Role == "first_frame"
		last = last || ref.Role == "last_frame"
	}
	if index > 0 {
		inputs["image"]++
		first = true
	}
	operation := "text_to_video"
	if inputs["image"] > 0 || inputs["video"] > 0 {
		operation = "reference_to_video"
	} else if inputs["audio"] > 0 {
		operation = "audio_to_video"
	}
	if first || last {
		operation = "image_to_video"
	}
	options := map[string]any{"videoSeconds": segment.GenerateSeconds}
	for key, value := range req.Parameters {
		if name := map[string]string{"ratio": "size", "resolution": "vquality", "generateAudio": "videoGenerateAudio", "watermark": "videoWatermark"}[key]; name != "" {
			options[name] = value
		}
	}
	return ModelRequestIntent{Capability: "video", Operation: operation, Inputs: inputs, Options: options}
}

func (s *Service) ecommerceVideoModelQuote(userID string, choice EcommerceVideoModelSelection, intent ModelRequestIntent) (*LogicalModelQuote, error) {
	if choice.LogicalModelID != "" {
		return s.QuoteLogicalModel(userID, choice.LogicalModelID, intent)
	}
	return s.QuoteChannelModel(userID, ChannelModelQuoteRequest{ChannelID: choice.ChannelID, ModelKey: choice.Model, Intent: intent})
}

func (s *Service) CreateEcommerceVideoRun(userID string, req EcommerceVideoCreateRequest) (*EcommerceVideoRunView, error) {
	key := strings.TrimSpace(req.IdempotencyKey)
	if len(key) < 8 || len(key) > 80 || strings.ContainsAny(key, "\r\n\x00") || strings.TrimSpace(req.ProjectID) == "" {
		return nil, BadAuthRequest("请先保存商品视频项目并提供有效提交标识")
	}
	requestHash := creationHash(req.EcommerceVideoRequest)
	if existing, err := s.repo.EcommerceVideoRunByKey(userID, key); err == nil {
		if existing.RequestHash != requestHash {
			return nil, creationConflict("该提交标识已用于其他创作内容")
		}
		return s.EcommerceVideoRun(userID, existing.ID)
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	snapshot, err := s.prepareEcommerceVideo(userID, req.EcommerceVideoRequest)
	if err != nil {
		return nil, err
	}
	if req.QuoteSignature == "" || req.QuoteSignature != snapshot.Quote.QuoteSignature {
		return nil, creationConflict("模型、技能或报价已变化，请重新确认报价")
	}
	raw, err := json.Marshal(snapshot)
	if err != nil {
		return nil, err
	}
	plan, _ := json.Marshal(snapshot.Quote.Segments)
	run := &model.EcommerceVideoRun{ID: newID(), UserID: userID, ProjectID: strings.TrimSpace(req.ProjectID), IdempotencyKey: key, RequestHash: requestHash, Status: "queued", Stage: "planning", SegmentCount: snapshot.Quote.SegmentCount, TargetSeconds: req.TargetSeconds, RequestJSON: string(raw), PlanJSON: string(plan), Version: 1}
	if err := s.repo.CreateEcommerceVideoRun(run); err != nil {
		return nil, err
	}
	stored, err := s.repo.EcommerceVideoRunByKey(userID, key)
	if err != nil {
		return nil, err
	}
	if stored.RequestHash != requestHash {
		return nil, creationConflict("该提交标识已用于其他创作内容")
	}
	return s.ecommerceVideoRunView(stored)
}

func (s *Service) EcommerceVideoRuns(userID, projectID, before string, limit int) ([]EcommerceVideoRunView, error) {
	if projectID == "" || len(projectID) > 80 || len(before) > 80 {
		return nil, BadAuthRequest("项目或分页游标无效")
	}
	if _, err := s.repo.EcommerceProject(userID, projectID); err != nil {
		return nil, NotFound("电商项目不存在")
	}
	limit = max(1, min(limit, 100))
	rows, err := s.repo.EcommerceVideoRuns(userID, projectID, before, limit)
	if err != nil {
		return nil, creationError(err)
	}
	views := make([]EcommerceVideoRunView, 0, len(rows))
	for i := range rows {
		view, err := s.ecommerceVideoRunView(&rows[i])
		if err != nil {
			return nil, err
		}
		views = append(views, *view)
	}
	return views, nil
}

func (s *Service) EcommerceVideoRun(userID, id string) (*EcommerceVideoRunView, error) {
	run, err := s.repo.EcommerceVideoRun(userID, id)
	if err != nil {
		return nil, NotFound("商品视频任务不存在")
	}
	if _, err := s.repo.EcommerceProject(userID, run.ProjectID); err != nil {
		return nil, NotFound("电商项目不存在")
	}
	return s.ecommerceVideoRunView(run)
}

func (s *Service) ecommerceVideoRunView(run *model.EcommerceVideoRun) (*EcommerceVideoRunView, error) {
	var snapshot ecommerceVideoSnapshot
	var segments []EcommerceVideoSegment
	if json.Unmarshal([]byte(run.RequestJSON), &snapshot) != nil || json.Unmarshal([]byte(run.PlanJSON), &segments) != nil {
		return nil, errors.New("商品视频执行记录损坏")
	}
	view := &EcommerceVideoRunView{EcommerceVideoRun: *run, IdempotencyKey: run.IdempotencyKey, Prompt: snapshot.Request.Prompt, ToolName: snapshot.ToolName, ModelSelection: snapshot.Request.ModelSelection, Segments: segments, TaskID: run.RenderTaskID, CanRetry: run.Status == "failed" || run.Status == "stopped"}
	view.Input = snapshot.Request
	if run.RenderTaskID != "" {
		task, err := s.repo.TaskForUser(run.UserID, run.RenderTaskID)
		if err != nil {
			return nil, err
		}
		summary := taskSummaryForOutput(*task)
		view.Result = &summary
	}
	return view, nil
}

func (s *Service) StopEcommerceVideoRun(userID, id string) (*EcommerceVideoRunView, error) {
	view, err := s.EcommerceVideoRun(userID, id)
	if err != nil {
		return nil, err
	}
	run := view.EcommerceVideoRun
	if run.Status == "completed" || run.Status == "stopped" {
		return view, nil
	}
	run.Status, run.Error = "stopped", "已停止后续生成；已提交的片段会继续完成"
	// A user stop invalidates the scheduler's version but never pretends that an
	// already-submitted provider request was cancelled or refunded.
	run.LeaseOwner = ""
	if err := s.repo.SaveEcommerceVideoRun(&run); err != nil {
		if errors.Is(err, repository.ErrEcommerceVideoChanged) {
			return nil, creationConflict("任务状态已变化，请刷新后重试")
		}
		return nil, err
	}
	return s.ecommerceVideoRunView(&run)
}

func (s *Service) RetryEcommerceVideoRun(userID, id string) (*EcommerceVideoRunView, error) {
	view, err := s.EcommerceVideoRun(userID, id)
	if err != nil {
		return nil, err
	}
	run := view.EcommerceVideoRun
	if err := s.requireEcommerceVideo(userID, run.ProjectID); err != nil {
		return nil, err
	}
	if !view.CanRetry {
		return nil, BadAuthRequest("当前商品视频无需重试")
	}
	if run.LeaseExpiresAt != nil && run.LeaseExpiresAt.After(time.Now()) {
		return nil, creationConflict("上一阶段仍在收尾，请稍后继续")
	}
	if run.Status == "failed" && run.Stage == "planning" && run.PlannerTaskID != "" {
		task, e := s.repo.TaskForUser(userID, run.PlannerTaskID)
		if e != nil {
			return nil, e
		}
		if task.Status == model.TaskStatusSucceeded {
			run.PlannerTaskID = ""
			run.CurrentTaskID = ""
		}
	}
	if run.Stage == "rendering" && run.RenderTaskID != "" {
		task, e := s.repo.TaskForUser(userID, run.RenderTaskID)
		if e != nil {
			return nil, e
		}
		if task.Status == model.TaskStatusFailed || task.Status == model.TaskStatusCancelled {
			run.RenderTaskID = ""
			run.CurrentTaskID = ""
		}
	}
	run.Status, run.Error, run.LeaseOwner = "queued", "", ""
	if err := s.repo.ResumeEcommerceVideoRun(&run); err != nil {
		if errors.Is(err, repository.ErrEcommerceVideoChanged) {
			return nil, creationConflict("任务状态已变化，请刷新后重试")
		}
		return nil, creationError(err)
	}
	return s.ecommerceVideoRunView(&run)
}
