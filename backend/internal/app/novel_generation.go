package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type NovelBatchModel struct {
	Model  NovelModelChoice `json:"model"`
	Config map[string]any   `json:"config,omitempty"`
}

type NovelBatchModelEstimate struct {
	Index                 int    `json:"index"`
	ModelLabel            string `json:"modelLabel"`
	BillingMode           string `json:"billingMode"`
	EstimatedMicrocredits *int64 `json:"estimatedMicrocredits"`
}

type novelBatchTask struct {
	Task  *model.Task
	Order *model.BillingOrder
}

func validateNovelBatchModels(models []NovelBatchModel, budget int64) error {
	if len(models) < 2 || len(models) > 3 || budget < 0 {
		return BadAuthRequest("请选择 2 至 3 个不同的文本模型，并填写有效的总预算")
	}
	seen := map[string]bool{}
	for _, selected := range models {
		choice := selected.Model
		identity := "logical:" + choice.LogicalModelID
		if choice.LogicalModelID == "" {
			if strings.TrimSpace(choice.ChannelID) == "" || strings.TrimSpace(choice.ModelKey) == "" {
				return InvalidModelSelection("请为每个候选选择有效的文本模型")
			}
			identity = novelReferenceHash([]string{choice.ChannelID, choice.ModelKey})
		}
		if seen[identity] {
			return BadAuthRequest("多模型候选不能重复选择同一模型")
		}
		seen[identity] = true
	}
	return nil
}

// Both planning and chapter batches quote every task before any reservations.
// Unquoted providers cannot be covered by a platform credit limit.
func priceNovelBatch(models []NovelBatchModel, tasks []novelBatchTask, preview *NovelWritingPreview, budget int64) ([]NovelBatchModelEstimate, error) {
	estimates := make([]NovelBatchModelEstimate, 0, len(tasks))
	allBilled, total := true, int64(0)
	for i, item := range tasks {
		label := strings.TrimSpace(models[i].Model.Label)
		if label == "" {
			label = item.Task.Model
		}
		estimate := NovelBatchModelEstimate{Index: i, ModelLabel: label, BillingMode: "none"}
		if order := item.Order; order != nil {
			if order.AmountMicrocredits < 0 || total > math.MaxInt64-order.AmountMicrocredits {
				return nil, BadAuthRequest("批次报价超出有效范围")
			}
			total += order.AmountMicrocredits
			estimate.BillingMode, estimate.EstimatedMicrocredits = order.BillingMode, &order.AmountMicrocredits
		} else {
			allBilled = false
		}
		if i == 0 {
			preview.BillingMode = estimate.BillingMode
		} else if preview.BillingMode != estimate.BillingMode {
			preview.BillingMode = "mixed"
		}
		estimates = append(estimates, estimate)
	}
	if allBilled {
		preview.BudgetSupported, preview.EstimatedMicrocredits = true, &total
	}
	if budget > 0 {
		if !allBilled {
			return nil, &AppError{Status: 400, Code: 400, Reason: "novel_budget_unavailable", Message: "部分模型不经平台积分计费，无法设置本批平台积分总上限"}
		}
		if total > budget {
			return nil, &AppError{Status: 400, Code: 400, Reason: "novel_budget_exceeded", Message: "本批候选报价超过总预算，尚未创建任务或扣费"}
		}
		extra := budget - total
		for i, item := range tasks {
			limit := item.Order.AmountMicrocredits + extra/int64(len(tasks))
			if int64(i) < extra%int64(len(tasks)) {
				limit++
			}
			item.Order.ChargeLimitSet, item.Order.ChargeLimitMicrocredits = true, limit
			item.Task.AuthorizedChargeMicrocredits = limit
		}
	}
	return estimates, nil
}

// 配置只进入通用任务的加密输入；小说设置只保留模型身份。
func novelTaskInput(choice NovelModelChoice, config map[string]any, prompt string) (map[string]any, error) {
	if config == nil {
		config = map[string]any{}
	}
	input, err := normalizeTaskInput(map[string]any{"mode": "text", "prompt": prompt, "config": config})
	if err != nil {
		return nil, err
	}
	selected := input["config"].(map[string]any)
	if choice.LogicalModelID != "" {
		// 续章任务可能携带上一轮解析出的线路；逻辑模型仍由目录重新路由。
		for _, key := range []string{"channelId", "channelModelKey", "priceTierId", "providerModelKey", "baseUrl", "apiKey", "secretKey", "headers", "interfaceType", "apiFormat", "model", "capabilityConfig"} {
			delete(selected, key)
		}
		return input, nil
	}
	if strings.TrimSpace(choice.ModelKey) == "" {
		return nil, InvalidModelSelection("请选择文本生成模型")
	}
	if requested := stringValue(selected["model"]); requested != "" && requested != choice.ModelKey {
		return nil, InvalidModelSelection("模型配置与所选模型不一致，请重新选择")
	}
	selected["model"] = choice.ModelKey
	if !taskInputUsesCustomChannel(input) {
		if strings.TrimSpace(choice.ChannelID) == "" {
			return nil, InvalidModelSelection("请选择有效的模型渠道")
		}
		if requested := stringValue(selected["channelId"]); requested != "" && requested != choice.ChannelID {
			return nil, InvalidModelSelection("模型配置与所选渠道不一致，请重新选择")
		}
		selected["channelId"] = choice.ChannelID
	} else {
		// Keep an explicit empty system-channel identity for billing; a custom
		// provider has no catalog channel even when its UI choice has a local ID.
		selected["channelId"] = ""
	}
	return input, nil
}

func (s *Service) validateNovelModel(userID string, choice NovelModelChoice, config map[string]any) error {
	input, err := novelTaskInput(choice, config, "小说创作")
	if err != nil {
		return err
	}
	frontendEnabled, err := s.FeatureEnabled(FeatureFrontendModels)
	if err != nil {
		return err
	}
	_, input, err = s.resolveTaskModelSelection(userID, input, choice.LogicalModelID, "canvas_text", "text", frontendEnabled)
	if err != nil {
		return err
	}
	if err := s.requireCustomChannelsForTaskInput(input); err != nil {
		return err
	}
	if err := s.ValidateTaskCapability(input); err != nil {
		return err
	}
	encoded, err := json.Marshal(input["config"])
	if err != nil {
		return err
	}
	var provider providerConfig
	if err := json.Unmarshal(encoded, &provider); err != nil {
		return BadAuthRequest("模型配置格式无效")
	}
	provider, err = s.resolveProviderConfig(provider)
	if err != nil {
		return err
	}
	if provider.Model == "" || provider.APIKey == "" || provider.BaseURL == "" {
		return InvalidModelSelection("模型缺少地址、密钥或模型名，请检查渠道配置")
	}
	return s.validateGenerationInterface("text", provider.InterfaceType)
}

func (s *Service) novelTaskConfig(userID, projectID, taskID string) (map[string]any, error) {
	if taskID == "" {
		return nil, InvalidModelSelection("请重新选择模型并提交生成配置")
	}
	task, err := s.repo.TaskForUser(userID, taskID)
	if err != nil {
		return nil, err
	}
	if task.ProjectID != projectID || task.Type != "canvas_text" {
		return nil, InvalidModelSelection("章节任务的模型配置不可用")
	}
	raw, err := s.decryptTaskInputJSON(task.InputJSON)
	if err != nil {
		return nil, err
	}
	var input struct {
		Config map[string]any `json:"config"`
	}
	if err := json.Unmarshal([]byte(raw), &input); err != nil {
		return nil, err
	}
	if input.Config == nil {
		return nil, InvalidModelSelection("章节任务缺少模型配置，请重新选择模型")
	}
	return input.Config, nil
}

// 小说的后续章节和重生成仍需原配置；只为真实关联的章节保留加密配置，公开任务响应继续脱敏。
func (s *Service) novelCompletionInput(task *model.Task, publicInput string) (string, error) {
	if task.Type != "canvas_text" {
		return publicInput, nil
	}
	var input map[string]any
	if json.Unmarshal([]byte(task.InputJSON), &input) != nil {
		return publicInput, nil
	}
	metadata, _ := input["metadata"].(map[string]any)
	if stringValue(metadata["source"]) != "novel" {
		return publicInput, nil
	}
	chapter, err := s.novelChapterForTask(s.repo, task)
	if err != nil {
		return "", err
	}
	if chapter.ProjectID != task.ProjectID || chapter.ID != stringValue(metadata["chapterId"]) {
		return "", BadAuthRequest("小说章节与任务归属不一致")
	}
	if _, err := s.repo.GetNovelProject(task.UserID, chapter.ProjectID); err != nil {
		return "", err
	}
	var retained map[string]any
	if err := json.Unmarshal([]byte(publicInput), &retained); err != nil {
		return "", err
	}
	retained["config"] = input["config"]
	if err := s.protectTaskSecrets(retained); err != nil {
		return "", err
	}
	encoded, err := json.Marshal(retained)
	return string(encoded), err
}

// 草稿设置、章节、首批任务及积分预留必须一起提交；失败时仍保留原草稿。
func (s *Service) persistNovelProject(project *model.NovelProject, req CreateNovelRequest, skillPrompt string, existing bool) error {
	var chapters []model.NovelChapter
	var tasks []*model.Task
	var orders []*model.BillingOrder
	var candidates []*model.NovelChapterCandidate
	var policy RuntimePolicySetting
	if req.Start {
		var err error
		policy, err = s.RuntimePolicy()
		if err != nil {
			return err
		}
		chapters = make([]model.NovelChapter, req.Settings.ChapterCount)
		for i := range chapters {
			chapters[i] = model.NovelChapter{ID: newID(), ProjectID: project.ID, Number: i + 1, Status: "pending", Revision: 1}
			if i > 0 && req.Settings.GenerationMode != "batch" {
				continue
			}
			task, order, err := s.prepareNovelChapterTask(project, &chapters[i], req.Settings, req.Config, nil, skillPrompt)
			if err != nil {
				return err
			}
			chapters[i].TaskID, chapters[i].Status = task.ID, "generating"
			tasks = append(tasks, task)
			orders = append(orders, order)
			candidates = append(candidates, &model.NovelChapterCandidate{ID: newID(), ProjectID: project.ID, ChapterID: chapters[i].ID, TaskID: task.ID, RequestID: "start:" + task.ID, RequestHash: "", BaseRevision: 1, Revision: 1, Status: "generating", ModelLabel: task.Model})
		}
		project.Status = "writing"
	}

	s.storageMu.Lock()
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if existing {
			updated, err := repo.UpdateNovelDraft(project)
			if err != nil {
				return err
			}
			if !updated {
				return BadAuthRequest("仅未开始且无章节或任务记录的草稿可以编辑，请刷新后重试")
			}
		} else if err := repo.CreateNovelProject(project); err != nil {
			return err
		}
		for i := range chapters {
			if err := repo.CreateNovelChapter(&chapters[i]); err != nil {
				return err
			}
		}
		for i, task := range tasks {
			if err := createTaskWithStorageQuotaRepository(repo, task, orders[i], policy); err != nil {
				return err
			}
			if err := repo.CreateNovelCandidate(candidates[i]); err != nil {
				return err
			}
		}
		return nil
	})
	s.storageMu.Unlock()
	if errors.Is(err, repository.ErrInsufficientCredits) {
		return BadAuthRequest("积分不足，请先使用兑换码充值")
	}
	if errors.Is(err, repository.ErrActiveTaskLimit) {
		return BadAuthRequest("排队或运行中的任务已达到上限，请稍后再试")
	}
	if err != nil {
		return err
	}
	for _, task := range tasks {
		s.recordActivity(project.UserID, "task", 1)
		_ = s.log(project.UserID, task.ID, "info", "小说章节任务已进入队列", "")
	}
	if len(tasks) > 0 {
		s.wakeTaskDispatcher()
	}
	return nil
}

func (s *Service) prepareNovelChapterTask(project *model.NovelProject, chapter *model.NovelChapter, settings NovelSettings, config map[string]any, previousChapters []model.NovelChapter, skillPrompt string) (*model.Task, *model.BillingOrder, error) {
	prompt := novelProjectPrompt(project, chapter) + s.buildNovelChapterPrompt(settings, chapter.Number, previousChapters, skillPrompt)
	return s.prepareNovelWritingTask(project, chapter, settings, config, prompt, nil, 0)
}

func (s *Service) prepareNovelWritingTask(project *model.NovelProject, chapter *model.NovelChapter, settings NovelSettings, config map[string]any, prompt string, operation *model.NovelWritingOperation, budget int64) (*model.Task, *model.BillingOrder, error) {
	limit := 0
	if operation != nil {
		limit = operation.MaxOutputTokens
	}
	return s.prepareNovelTextTask(project, settings, config, prompt, map[string]any{"source": "novel", "chapterId": chapter.ID, "baseRevision": chapter.Revision}, limit, budget)
}

func isNovelTaskSource(source string) bool {
	return source == "novel" || source == "novel_planning" || source == "novel_reference" || source == "novel_story" || source == "novel_audit"
}

func (s *Service) prepareNovelTextTask(project *model.NovelProject, settings NovelSettings, config map[string]any, prompt string, metadata map[string]any, limit int, budget int64) (*model.Task, *model.BillingOrder, error) {
	if budget < 0 {
		return nil, nil, BadAuthRequest("积分预算不能为负数")
	}
	input, err := novelTaskInput(settings.Model, config, prompt)
	if err != nil {
		return nil, nil, err
	}
	input["metadata"] = metadata
	input["textOptions"] = map[string]any{"maxOutputTokens": limit, "stream": true}
	input["maxOutputTokens"] = limit
	if metadataString(metadata, "source") == "novel_story" {
		// Extraction needs the structured result within this budget, even
		// when the provider enables reasoning by default.
		input["textOptions"].(map[string]any)["thinkingLevel"] = ThinkingLevelOff
	}

	// 创建文本生成任务
	taskReq := CreateTaskRequest{
		ProjectID:      project.ID,
		Type:           "canvas_text",
		Operation:      "text",
		Prompt:         prompt,
		Model:          settings.Model.ModelKey,
		LogicalModelID: settings.Model.LogicalModelID,
		Input:          input,
	}
	prepared := &creationTaskPreparation{}
	taskReq.creationPrepare = prepared
	task, err := s.CreateTask(project.UserID, taskReq)
	if err != nil {
		return nil, nil, err
	}
	var resolvedInput canvasGenerationInput
	if err := json.Unmarshal([]byte(task.InputJSON), &resolvedInput); err != nil {
		return nil, nil, err
	}
	resolvedInput.Config, err = s.resolveProviderConfig(resolvedInput.Config)
	if err != nil {
		return nil, nil, err
	}
	if err := validateNovelWritingOutputLimit(withProtocolRegistry(context.Background(), s.protocolRegistry()), resolvedInput); err != nil {
		return nil, nil, err
	}
	if budget > 0 && prepared.Order == nil {
		return nil, nil, &AppError{Status: 400, Code: 400, Reason: "novel_budget_unavailable", Message: "此模型不经平台积分计费，无法设置平台积分上限"}
	}
	if budget > 0 && prepared.Order != nil {
		if prepared.Order.AmountMicrocredits > budget {
			return nil, nil, &AppError{Status: 400, Code: 400, Reason: "novel_budget_exceeded", Message: "本次模型报价超过积分上限，尚未创建任务或扣费"}
		}
		prepared.Order.ChargeLimitSet, prepared.Order.ChargeLimitMicrocredits = true, budget
		task.AuthorizedChargeMicrocredits = budget
	}
	var taskInput map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &taskInput); err != nil {
		return nil, nil, err
	}
	if err := s.protectTaskSecrets(taskInput); err != nil {
		return nil, nil, err
	}
	encoded, err := json.Marshal(taskInput)
	if err != nil {
		return nil, nil, err
	}
	task.InputJSON = string(encoded)
	if prepared.Order != nil {
		task.BillingOrderID = prepared.Order.ID
	}
	return task, prepared.Order, nil
}

// novelChapterForTask accepts only persisted associations, never arbitrary input metadata.
func (s *Service) novelChapterForTask(repo *repository.Repository, task *model.Task) (*model.NovelChapter, error) {
	var metadata struct {
		Metadata struct {
			Source    string `json:"source"`
			ChapterID string `json:"chapterId"`
		} `json:"metadata"`
	}
	if err := json.Unmarshal([]byte(task.InputJSON), &metadata); err != nil {
		return nil, err
	}
	if task.Type != "canvas_text" || metadata.Metadata.Source != "novel" {
		return nil, BadAuthRequest("不是小说生成任务")
	}
	candidate, err := repo.NovelCandidateByTask(task.ID)
	var chapter *model.NovelChapter
	if err == nil {
		chapter, err = repo.GetNovelChapterByID(candidate.ProjectID, candidate.ChapterID)
	} else if errors.Is(err, gorm.ErrRecordNotFound) {
		chapter, err = repo.GetNovelChapterByTaskID(task.ID)
	}
	if err != nil {
		return nil, err
	}
	if chapter.ProjectID != task.ProjectID || chapter.ID != metadata.Metadata.ChapterID {
		return nil, BadAuthRequest("小说章节与任务归属不一致")
	}
	if _, err := repo.GetNovelProject(task.UserID, chapter.ProjectID); err != nil {
		return nil, err
	}
	return chapter, nil
}

// Completion records a candidate only. It never writes the manuscript or queues
// another chapter, including for tasks created before the workspace migration.
func (s *Service) OnNovelChapterComplete(taskID string, content string) error {
	if strings.TrimSpace(content) == "" {
		return BadAuthRequest("任务结果中缺少文本内容")
	}
	task, err := s.repo.Task(taskID)
	if err != nil {
		return err
	}
	if task.Status != model.TaskStatusSucceeded {
		return nil
	}
	return s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(task.UserID, task.ProjectID); err != nil {
			return err
		}
		chapter, err := s.novelChapterForTask(repo, task)
		if err != nil {
			return err
		}
		candidate, err := repo.NovelCandidateByTask(task.ID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			// Legacy tasks have no reliable generation revision. Require an explicit
			// stale-candidate confirmation before their text can replace a manuscript.
			candidate = &model.NovelChapterCandidate{ID: newID(), ProjectID: chapter.ProjectID, ChapterID: chapter.ID, TaskID: task.ID, RequestID: "legacy:" + task.ID, Revision: 1, BaseRevision: 0, Status: "ready", Content: content, WordCount: len([]rune(content)), ModelLabel: task.Model}
			if err := repo.CreateNovelCandidate(candidate); err != nil {
				return err
			}
		} else if err != nil {
			return err
		} else if candidate.Status == "generating" {
			candidate.Status, candidate.Content, candidate.WordCount = "ready", content, len([]rune(content))
			if err := repo.UpdateNovelCandidate(candidate, candidate.Revision, "generating"); err != nil {
				return err
			}
		}
		return repo.ClearNovelChapterGenerating(chapter.ID, task.ID)
	})
}

// RegenerateNovelChapter retains the internal caller while sharing workspace admission.
func (s *Service) RegenerateNovelChapter(userID, projectID string, chapterNum int, budgetMicrocredits int64, config map[string]any) error {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return err
	}
	chapter, err := s.repo.GetNovelChapter(projectID, chapterNum)
	if err != nil {
		return novelWorkspaceError(err)
	}
	_, err = s.GenerateNovelChapter(userID, projectID, chapter.ID, GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: newID(), Config: config, BudgetMicrocredits: budgetMicrocredits})
	return err
}

// DeleteNovelProject 删除小说项目
func (s *Service) DeleteNovelProject(userID, projectID string) error {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return err
	}
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		chapters, err := repo.ListNovelChapters(projectID)
		if err != nil {
			return err
		}
		for i := range chapters {
			active, err := novelChapterHasActiveTask(repo, userID, &chapters[i])
			if err != nil {
				return err
			}
			if active {
				return BadAuthRequest(fmt.Sprintf("第 %d 章正在生成中，无法删除项目", chapters[i].Number))
			}
		}
		planning, err := repo.ListNovelPlanCandidates(projectID, "")
		if err != nil {
			return err
		}
		for _, candidate := range planning {
			task, err := novelRecordTask(repo, userID, candidate.TaskID)
			if err != nil {
				return err
			}
			if novelTaskActive(task) {
				return BadAuthRequest("作品仍有规划任务进行中，无法删除")
			}
		}
		references, err := repo.ListNovelReferenceEntries(projectID, "")
		if err != nil {
			return err
		}
		for _, entry := range references {
			task, err := novelRecordTask(repo, userID, entry.TaskID)
			if err != nil {
				return err
			}
			if novelTaskActive(task) {
				return BadAuthRequest("作品仍有参考分析任务进行中，无法删除")
			}
		}
		stories, err := repo.ListNovelStoryAnalyses(projectID, "")
		if err != nil {
			return err
		}
		for _, analysis := range stories {
			task, err := novelRecordTask(repo, userID, analysis.TaskID)
			if err != nil {
				return err
			}
			if novelTaskActive(task) {
				return BadAuthRequest("作品仍有故事记录提取任务进行中，无法删除")
			}
		}
		reports, err := repo.ListNovelAuditReports(projectID, "")
		if err != nil {
			return err
		}
		for _, report := range reports {
			task, err := novelRecordTask(repo, userID, report.TaskID)
			if err != nil {
				return err
			}
			if novelTaskActive(task) {
				return BadAuthRequest("作品仍有章节审校任务进行中，无法删除")
			}
		}
		return repo.DeleteNovelProject(userID, projectID)
	})
	if errors.Is(err, repository.ErrCreationConflict) {
		return BadAuthRequest("作品仍有未结束的连续写作流程，请先在写作任务中结束流程后再删除")
	}
	return novelWorkspaceError(err)
}
