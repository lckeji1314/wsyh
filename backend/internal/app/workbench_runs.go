package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"gorm.io/gorm"
	"strings"
	"time"
	"unicode/utf8"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/workbench"
)

func (s *Service) WorkbenchDefinitions() []WorkbenchDefinition {
	narration, _ := workbench.NarrationRequirements()
	renderIssue := workbenchRenderIssue()
	return []WorkbenchDefinition{
		{ID: "reference_remix", RenderIssue: renderIssue, ExecutionMode: "pipeline", Label: "参考视频改编", Description: "分析参考片并确认镜头方案，再逐镜生成与配音", Version: 1, Available: true, NarrationRequirements: narration},
		{ID: "guided_storyboard", RenderIssue: renderIssue, ExecutionMode: "agent", Label: "Agent 辅助分镜", Description: "在真实 Agent 会话中规划，确认方案后生成镜头", Version: 1, Available: true, NarrationRequirements: narration},
	}
}

func workbenchRunView(row model.WorkbenchRun) WorkbenchRunView {
	view := WorkbenchRunView{WorkbenchRun: row}
	_ = json.Unmarshal([]byte(row.InputJSON), &view.Input)
	_ = json.Unmarshal([]byte(row.PlanJSON), &view.Plan)
	return view
}
func workbenchStepView(row model.WorkbenchRunStep) WorkbenchRunStepView {
	view := WorkbenchRunStepView{WorkbenchRunStep: row}
	_ = json.Unmarshal([]byte(row.QuoteJSON), &view.Quote)
	_ = json.Unmarshal([]byte(row.ResultJSON), &view.Result)
	return view
}

func (s *Service) authorizeWorkbenchRun(userID, id string, write bool) (*model.WorkbenchRun, error) {
	run, err := s.repo.WorkbenchRun(userID, id)
	if err != nil {
		return nil, creationError(err)
	}
	if !write {
		return run, nil
	}
	if run.Status == "cancelled" {
		return nil, creationConflict("流程已停止，请先恢复")
	}
	tool, err := s.repo.WorkbenchTool(run.ToolID)
	if err != nil || !tool.Enabled || tool.Version != run.ToolVersion {
		return nil, creationConflict("工具已更新或下线，请新建流程")
	}
	var capability struct {
		Surfaces              []string `json:"surfaces"`
		ExecutionDefinitionID string   `json:"executionDefinitionId"`
	}
	if err = json.Unmarshal([]byte(tool.CapabilityJSON), &capability); err != nil {
		return nil, err
	}
	if capability.ExecutionDefinitionID != run.DefinitionID {
		return nil, creationConflict("工具执行定义已变化")
	}
	if run.EcommerceProjectID != "" {
		if !workbench.ToolSupportsSurface(capability.Surfaces, "ecommerce_video") {
			return nil, BadAuthRequest("工具不适用于电商入口")
		}
		project, err := s.repo.EcommerceProject(userID, run.EcommerceProjectID)
		if err != nil {
			return nil, NotFound("电商项目不存在")
		}
		if project.Revision != run.EcommerceProjectRevision || project.ActiveRoundID != run.EcommerceRoundID {
			return nil, creationConflict("电商项目已变化，请创建新的创作流程")
		}
		if err = s.RequireFeature(FeatureEcommerce); err != nil {
			return nil, err
		}
		if err = s.RequireFeature(FeatureEcommerceVideo); err != nil {
			return nil, err
		}
	} else {
		if !workbench.ToolSupportsSurface(capability.Surfaces, "workbench") {
			return nil, BadAuthRequest("工具不适用于通用入口")
		}
		if err = s.RequireFeature(FeatureVideoWorkbench); err != nil {
			return nil, err
		}
	}
	return run, nil
}

func (s *Service) CreateWorkbenchRun(userID string, req CreateWorkbenchRunRequest) (*WorkbenchRunDetail, error) {
	if userID == "" {
		return nil, Unauthorized("请先登录")
	}
	if err := validateCloudAgentID(req.ClientKey, "幂等键", 160); err != nil {
		return nil, err
	}
	if strings.TrimSpace(req.Prompt) == "" || utf8.RuneCountInString(req.Prompt) > 12000 || utf8.RuneCountInString(req.Title) > 160 {
		return nil, BadAuthRequest("请填写有效的创作需求和标题")
	}
	if len(req.ReferenceResourceIDs) > 12 {
		return nil, BadAuthRequest("参考素材最多十二个")
	}
	if err := validateCreationJSON(req.WorkbenchRunInput); err != nil {
		return nil, err
	}
	fingerprint := creationHash(req)
	if old, err := s.repo.WorkbenchRunByClientKey(userID, req.ClientKey); err == nil {
		if old.CreateHash != fingerprint {
			return nil, creationConflict("同一幂等键的创作内容不同")
		}
		return s.GetWorkbenchRun(userID, old.ID)
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	tool, err := s.repo.WorkbenchTool(req.ToolID)
	if err != nil || !tool.Enabled || tool.Kind != "video" {
		return nil, BadAuthRequest("请选择已开放的视频流程工具")
	}
	var config struct {
		ExecutionMode         string   `json:"executionMode"`
		ExecutionDefinitionID string   `json:"executionDefinitionId"`
		Surfaces              []string `json:"surfaces"`
	}
	if json.Unmarshal([]byte(tool.CapabilityJSON), &config) != nil || config.ExecutionMode == "direct" || !workbench.ValidExecutionDefinition(config.ExecutionMode, config.ExecutionDefinitionID) {
		return nil, BadAuthRequest("工具没有可执行的多步骤定义")
	}
	req.ProductContext = nil
	if req.EcommerceProjectID != "" {
		if !workbench.ToolSupportsSurface(config.Surfaces, "ecommerce_video") {
			return nil, BadAuthRequest("工具不适用于电商入口")
		}
		context, e := s.EcommerceVideoContext(userID, req.EcommerceProjectID)
		if e != nil {
			return nil, e
		}
		if context.Revision != req.EcommerceProjectRevision || context.ActiveRoundID != req.EcommerceRoundID {
			return nil, creationConflict("电商项目已变化，请刷新后创建")
		}
		req.ProductContext = context
	} else {
		if !workbench.ToolSupportsSurface(config.Surfaces, "workbench") {
			return nil, BadAuthRequest("工具不适用于通用入口")
		}
		if err = s.RequireFeature(FeatureVideoWorkbench); err != nil {
			return nil, err
		}
	}
	seen := map[string]bool{}
	hasVideo := false
	for _, id := range req.ReferenceResourceIDs {
		if seen[id] {
			return nil, BadAuthRequest("参考素材重复")
		}
		seen[id] = true
		r, e := s.repo.ResourceForUser(userID, id)
		if e != nil || r.Status != model.ResourceStatusReady {
			return nil, BadAuthRequest("参考素材不存在或尚未就绪")
		}
		if r.Kind != "image" && r.Kind != "video" && r.Kind != "audio" {
			return nil, BadAuthRequest("不支持的参考素材类型")
		}
		if r.Kind == "video" {
			hasVideo = true
			if r.DurationMs <= 0 || r.DurationMs > 180000 || r.Size > 256<<20 {
				return nil, BadAuthRequest("参考视频需要有效时长，最多三分钟和256MB")
			}
		}
	}
	if config.ExecutionDefinitionID == "reference_remix" && !hasVideo {
		return nil, BadAuthRequest("参考视频改编需要上传参考视频")
	}
	for _, aspect := range req.ReferenceAspects {
		switch aspect {
		case "camera", "rhythm", "story", "style", "dialogue", "structure":
		default:
			return nil, BadAuthRequest("不支持的参考维度")
		}
	}
	input, _ := json.Marshal(req.WorkbenchRunInput)
	now := time.Now()
	run := model.WorkbenchRun{ID: newID(), UserID: userID, ClientKey: req.ClientKey, CreateHash: fingerprint, ToolID: tool.ID, ToolVersion: tool.Version, DefinitionID: config.ExecutionDefinitionID, Title: strings.TrimSpace(req.Title), Revision: 1, Status: "draft", InputJSON: string(input), PlanJSON: `{"title":"","shots":[]}`, CreatedAt: now, UpdatedAt: now}
	run.EcommerceProjectID, run.EcommerceProjectRevision, run.EcommerceRoundID = req.EcommerceProjectID, req.EcommerceProjectRevision, req.EcommerceRoundID
	if run.Title == "" {
		run.Title = tool.Name
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	if err = s.validateWorkbenchRunStorage(s.repo, userID, int64(len(run.InputJSON)+len(run.PlanJSON)), 1); err != nil {
		return nil, err
	}
	if err = s.repo.CreateWorkbenchRun(&run); err != nil {
		if old, e := s.repo.WorkbenchRunByClientKey(userID, req.ClientKey); e == nil && old.CreateHash == fingerprint {
			return s.GetWorkbenchRun(userID, old.ID)
		}
		return nil, err
	}
	return s.GetWorkbenchRun(userID, run.ID)
}

func (s *Service) ListWorkbenchRuns(userID, projectID string) (map[string]any, error) {
	if projectID != "" {
		if _, err := s.repo.EcommerceProject(userID, projectID); err != nil {
			return nil, NotFound("电商项目不存在")
		}
	}
	rows, err := s.repo.WorkbenchRuns(userID, projectID)
	if err != nil {
		return nil, err
	}
	views := make([]WorkbenchRunView, 0, len(rows))
	for _, row := range rows {
		views = append(views, workbenchRunView(row))
	}
	return map[string]any{"runs": views}, nil
}
func (s *Service) GetWorkbenchRun(userID, id string) (*WorkbenchRunDetail, error) {
	run, err := s.authorizeWorkbenchRun(userID, id, false)
	if err != nil {
		return nil, err
	}
	steps, err := s.repo.WorkbenchRunSteps(userID, id)
	if err != nil {
		return nil, err
	}
	detail := &WorkbenchRunDetail{Run: workbenchRunView(*run), Steps: make([]WorkbenchRunStepView, 0, len(steps))}
	progress := workbenchProgressFor(detail.Run, steps)
	ids := []string{}
	for _, step := range steps {
		if step.TaskID != "" && step.Kind != "agent" && step.Kind != "render" {
			ids = append(ids, step.TaskID)
		}
	}
	orders, err := s.repo.BillingOrdersByTaskIDs(userID, ids)
	if err != nil {
		return nil, err
	}
	for _, step := range steps {
		view := workbenchStepView(step)
		view.Applicable = progress.applicable[step.ID]
		view.Reusable = view.Applicable && (step.Kind == "video" || step.Kind == "audio") && step.ShotID != "" && step.Status == "succeeded" && step.TaskID != ""
		view.Adopted = view.Reusable && progress.adopted[step.Kind+":"+step.ShotID].ID == step.ID
		if order, ok := orders[step.TaskID]; ok && order.Status == model.BillingStatusSettled {
			view.SettledMicrocredits = &order.ActualAmountMicrocredits
		}
		if step.Kind == "agent" {
			var result struct {
				Spent *int64 `json:"spentMicrocredits"`
			}
			if json.Unmarshal([]byte(step.ResultJSON), &result) == nil {
				view.SettledMicrocredits = result.Spent
			}
		}
		detail.Steps = append(detail.Steps, view)
	}
	return detail, nil
}

func (shot WorkbenchShot) videoOperation() (string, error) {
	switch shot.VideoReferenceMode {
	case "":
		if len(shot.ReferenceResourceIDs) == 0 {
			return "text_to_video", nil
		}
		return "reference_to_video", nil
	case "frames":
		if n := len(shot.ReferenceResourceIDs); n < 1 || n > 2 {
			return "", errors.New("首尾帧模式需要一张首帧和可选的一张尾帧")
		}
		return "image_to_video", nil
	default:
		return "", errors.New("视频用图方式无效")
	}
}

func (plan WorkbenchRunPlan) shotDirectionIssue(index int) string {
	shot := plan.Shots[index]
	if strings.TrimSpace(shot.VisualPrompt) == "" {
		return "请填写画面描述"
	}
	if shot.ContinuityFromShotID != "" {
		if index == 0 || shot.ContinuityFromShotID != plan.Shots[index-1].ID {
			return "承接的镜头已不是上一镜，请重新选择或取消承接"
		}
		previous := plan.Shots[index-1]
		if cloudAgentMediaMention.MatchString(firstNonEmpty(previous.ContinuityOut, previous.VisualPrompt)) {
			return "请用主体名称填写上一镜的镜尾状态，不要跨镜头引用素材编号"
		}
	}
	for _, field := range []struct {
		label, text string
		limit       int
	}{
		{"标题", shot.Title, 160}, {"画面描述", shot.VisualPrompt, 8000}, {"旁白", shot.Narration, 4000},
		{"原片观察", shot.SourceObservation, 2000},
		{"静帧描述", shot.ImageGenerationPrompt, 8000},
		{"视频动作", shot.VideoMotionPrompt, 8000},
		{"运镜", shot.Camera, 2000},
		{"景别", shot.ShotSize, 2000},
		{"光线与氛围", shot.LightingAndAtmosphere, 2000},
		{"表演与走位", shot.PerformanceBlocking, 2000},
		{"其他运动", shot.Motion, 2000},
		{"时间节奏", shot.TimeBeats, 2000},
		{"镜尾状态", shot.ContinuityOut, 2000},
		{"排除内容", shot.NegativePrompt, 2000},
	} {
		if utf8.RuneCountInString(field.text) > field.limit {
			return fmt.Sprintf("%s不能超过 %d 字", field.label, field.limit)
		}
	}
	slots := map[string]bool{}
	for i := range shot.ReferenceResourceIDs {
		slots[fmt.Sprintf("@图片%d", i+1)] = true
	}
	for _, kind := range []string{"image", "video"} {
		text := plan.shotText(kind, index)
		if utf8.RuneCountInString(text) > 16000 {
			return "画面与分镜细节合计过长，请精简至 16000 字内"
		}
		for _, token := range cloudAgentMediaMention.FindAllString(text, -1) {
			if !slots[token] {
				return token + " 没有对应的本镜参考图，请核对图片顺序和编号"
			}
		}
	}
	return ""
}

func validateWorkbenchRunPlan(repo *repository.Repository, userID string, run *model.WorkbenchRun, plan WorkbenchRunPlan, fromAnalysis bool) error {
	if len(plan.Shots) == 0 || len(plan.Shots) > 12 || utf8.RuneCountInString(plan.Title) > 160 {
		return BadAuthRequest("方案需要一至十二个镜头和有效标题")
	}
	var input WorkbenchRunInput
	_ = json.Unmarshal([]byte(run.InputJSON), &input)
	allowed := map[string]bool{}
	for _, id := range input.ReferenceResourceIDs {
		allowed[id] = true
	}
	checkedImages := map[string]bool{}
	seen := map[string]bool{}
	total := 0
	hasSource := false
	for index, shot := range plan.Shots {
		invalid := func(reason string) error { return BadAuthRequest(fmt.Sprintf("第 %d 镜：%s", index+1, reason)) }
		if err := validateCloudAgentID(shot.ID, "镜头标识", 64); err != nil {
			return err
		}
		if seen[shot.ID] {
			return invalid("镜头标识重复")
		}
		if issue := plan.shotDirectionIssue(index); issue != "" {
			return invalid(issue)
		}
		seen[shot.ID] = true
		if shot.DurationSeconds < 1 || shot.DurationSeconds > 30 {
			return invalid("单镜头时长必须为一至三十秒")
		}
		total += shot.DurationSeconds
		if fromAnalysis && shot.VideoReferenceMode != "" {
			return invalid("首尾帧须在编辑方案时手动指定")
		}
		if _, err := shot.videoOperation(); err != nil {
			return invalid(err.Error())
		}
		if len(shot.ReferenceResourceIDs) > 8 {
			return invalid("单镜头参考素材过多")
		}
		refs := map[string]bool{}
		for _, id := range shot.ReferenceResourceIDs {
			// Only a manual edit can add images beyond the original analysis inputs.
			if fromAnalysis && !allowed[id] {
				return invalid("分析结果引用了本次输入之外的图片")
			}
			if strings.TrimSpace(id) == "" || refs[id] {
				return invalid("同一镜头的参考图不能为空或重复")
			}
			refs[id] = true
			if !checkedImages[id] {
				r, e := repo.ResourceForUser(userID, id)
				if e != nil || r.Status != model.ResourceStatusReady || r.Kind != "image" {
					return invalid("镜头生成引用必须是已就绪图片；原视频只用于分析")
				}
				checkedImages[id] = true
			}
		}
		if shot.SourceResourceID != "" {
			hasSource = true
			if !allowed[shot.SourceResourceID] {
				return invalid("镜头来源不属于参考素材")
			}
			r, e := repo.ResourceForUser(userID, shot.SourceResourceID)
			if e != nil || r.Status != model.ResourceStatusReady || r.Kind != "video" || shot.SourceStartMs < 0 || shot.SourceEndMs <= shot.SourceStartMs || shot.SourceEndMs > r.DurationMs {
				return invalid("镜头来源时间范围无效")
			}
			if shot.KeyframeMs != nil && (*shot.KeyframeMs < shot.SourceStartMs || *shot.KeyframeMs > shot.SourceEndMs) {
				return invalid("关键帧时间超出来源范围")
			}
		} else if shot.SourceStartMs != 0 || shot.SourceEndMs != 0 || shot.KeyframeMs != nil || strings.TrimSpace(shot.SourceObservation) != "" {
			return invalid("原片观察和来源时间必须关联真实参考视频")
		}
	}
	if fromAnalysis && !hasSource {
		return BadAuthRequest("分析方案至少需要一镜关联原片的有效时段")
	}
	if total > 180 {
		return BadAuthRequest("方案总时长最多三分钟")
	}
	return validateCreationJSON(plan)
}
func (s *Service) SaveWorkbenchRunPlan(userID, id string, req WorkbenchRunPlanRequest) (*WorkbenchRunDetail, error) {
	if req.Revision < 1 {
		return nil, BadAuthRequest("缺少流程版本")
	}
	if _, err := s.authorizeWorkbenchRun(userID, id, true); err != nil {
		return nil, err
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	err := s.repo.MutateWorkbenchRun(userID, id, req.Revision, func(current *model.WorkbenchRun, repo *repository.Repository) error {
		if err := validateWorkbenchRunPlan(repo, userID, current, req.Plan, false); err != nil {
			return err
		}
		encoded, err := json.Marshal(req.Plan)
		if err != nil {
			return err
		}
		if err := s.validateWorkbenchRunStorage(repo, userID, int64(len(encoded)-len(current.PlanJSON)), 0); err != nil {
			return err
		}
		if current.Status == "cancelled" {
			return creationConflict("流程已停止")
		}
		current.PlanJSON = string(encoded)
		current.PlanVersion++
		current.ApprovedPlanVersion = 0
		current.Status = "planning"
		return repo.InvalidateWorkbenchRunPrepared(id)
	})
	if err != nil {
		return nil, creationError(err)
	}
	return s.GetWorkbenchRun(userID, id)
}
func (s *Service) ApproveWorkbenchRunPlan(userID, id string, req WorkbenchRunRevisionRequest) (*WorkbenchRunDetail, error) {
	if req.Revision < 1 {
		return nil, BadAuthRequest("缺少流程版本")
	}
	run, err := s.authorizeWorkbenchRun(userID, id, true)
	if err != nil {
		return nil, err
	}
	view := workbenchRunView(*run)
	if err = validateWorkbenchRunPlan(s.repo, userID, run, view.Plan, false); err != nil {
		return nil, err
	}
	err = s.repo.MutateWorkbenchRun(userID, id, req.Revision, func(current *model.WorkbenchRun, repo *repository.Repository) error {
		if current.PlanVersion < 1 {
			return BadAuthRequest("请先保存镜头方案")
		}
		current.ApprovedPlanVersion = current.PlanVersion
		return refreshWorkbenchStatus(repo, current)
	})
	if err != nil {
		return nil, creationError(err)
	}
	return s.GetWorkbenchRun(userID, id)
}
func (s *Service) ChangeWorkbenchRun(userID, id, action string, req WorkbenchRunRevisionRequest) (*WorkbenchRunDetail, error) {
	if req.Revision < 1 {
		return nil, BadAuthRequest("缺少流程版本")
	}
	if action != "cancel" && action != "resume" {
		return nil, BadAuthRequest("不支持的流程动作")
	}
	if _, err := s.authorizeWorkbenchRun(userID, id, false); err != nil {
		return nil, err
	}
	err := s.repo.MutateWorkbenchRun(userID, id, req.Revision, func(run *model.WorkbenchRun, repo *repository.Repository) error {
		if action == "cancel" {
			run.Status = "cancelled"
			return repo.InvalidateWorkbenchRunPrepared(id)
		}
		run.Status = "draft"
		return refreshWorkbenchStatus(repo, run)
	})
	if err != nil {
		return nil, creationError(err)
	}
	if action == "cancel" {
		steps, e := s.repo.WorkbenchRunSteps(userID, id)
		if e != nil {
			return nil, e
		}
		for _, step := range steps {
			if step.Status != "submitted" || step.TaskID == "" {
				continue
			}
			if step.Kind == "agent" {
				if err := s.CancelCloudAgent(context.Background(), userID, step.TaskID); err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
					return nil, err
				}
				continue
			}
			task, e := s.repo.TaskForUser(userID, step.TaskID)
			if e == nil && task.Status == model.TaskStatusQueued && !taskUpstreamSubmitted(task) {
				_, _ = s.taskLifecycle().cancelTaskWithIntent(context.Background(), userID, task.ID, model.TaskCancellationIntent{Source: model.TaskCancellationUserRequest})
			}
		}
	}
	return s.GetWorkbenchRun(userID, id)
}

func workbenchRunStepKey(kind, shotID, clientKey string) string {
	return fmt.Sprintf("%s:%s:%s", kind, shotID, clientKey)
}

func (s *Service) validateWorkbenchRunStorage(repo *repository.Repository, userID string, delta, count int64) error {
	usage, err := repo.UserStorageUsage(userID)
	if err != nil {
		return err
	}
	// Read through the same transaction; an uncached outer connection can block
	// forever when a single-connection SQLite transaction owns the only slot.
	policy, err := platform.New(repo, nil, nil).RuntimePolicy()
	if err != nil {
		return err
	}
	if usage.TaskCount+count > policy.Resource.TaskCount {
		return QuotaExceeded("账号创作流程与任务记录达到上限，请联系管理员归档")
	}
	return validateTaskDataGrowthQuotaWithPolicy(usage, delta, policy.Resource)
}
