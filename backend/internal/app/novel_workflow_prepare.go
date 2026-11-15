package app

import (
	"encoding/json"
	"fmt"
	"slices"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type novelWorkflowPreparation struct {
	Task                *model.Task
	Order               *model.BillingOrder
	Step                *model.NovelWorkflowStep
	Chapter             *model.NovelChapter
	ChapterRequest      GenerateNovelChapterRequest
	Material            *novelChapterWritingMaterial
	Candidate           *model.NovelChapterCandidate
	AuditRequest        GenerateNovelAuditRequest
	Report              *model.NovelAuditReport
	StoryRequest        GenerateNovelStoryRequest
	Analysis            *model.NovelStoryAnalysis
	Preview             NovelWritingPreview
	SourceHash          string
	CatalogHash         string
	MaterialHash        string
	DependencyHash      string
	Input               map[string]any
	Model               NovelModelChoice
	AuditCoverage       []model.NovelAuditCoverage
	HighIssueCount      int
	PreviousStorySource *model.NovelStorySource
}

func novelWorkflowGateHash(repo *repository.Repository, row *model.NovelWorkflow) (string, error) {
	chapter, err := repo.GetNovelChapterByID(row.ProjectID, row.ChapterID)
	if err != nil {
		return "", err
	}
	var candidate *model.NovelChapterCandidate
	var analysis *model.NovelStoryAnalysis
	var report *model.NovelAuditReport
	if row.CandidateID != "" {
		candidate, err = repo.NovelCandidate(row.ProjectID, row.ChapterID, row.CandidateID)
		if err != nil {
			return "", err
		}
	}
	if row.AnalysisID != "" {
		analysis, err = repo.NovelStoryAnalysis(row.ProjectID, row.AnalysisID)
		if err != nil {
			return "", err
		}
	}
	if row.ReportID != "" {
		report, err = repo.NovelAuditReport(row.ProjectID, row.ReportID)
		if err != nil {
			return "", err
		}
	}
	return creationHash(map[string]any{"chapter": chapter, "candidate": candidate, "analysis": analysis, "report": report, "phase": row.Phase, "budget": row.BudgetMicrocredits, "previousStoryRef": row.PreviousStoryRef}), nil
}

func (s *Service) prepareNovelWorkflowStep(row *model.NovelWorkflow) (*novelWorkflowPreparation, error) {
	options, err := novelWorkflowOptions(row)
	if err != nil {
		return nil, err
	}
	p := &novelWorkflowPreparation{Model: options.Model}
	p.SourceHash, err = novelWorkflowSourceHash(s.repo, row.UserID, row.ProjectID)
	if err != nil {
		return nil, err
	}
	p.DependencyHash, err = cloudAgentNovelDependencyHash(s.repo, row.UserID, row.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := validateNovelWorkflowChapterOrder(s.repo, row); err != nil {
		return nil, err
	}
	if row.ReportID != "" {
		report, err := s.repo.NovelAuditReport(row.ProjectID, row.ReportID)
		if err != nil {
			return nil, err
		}
		p.AuditCoverage = report.Coverage
		for _, issue := range report.Issues {
			if issue.Severity == "high" && issue.Status == "open" {
				p.HighIssueCount++
			}
		}
	}
	chapter, err := s.repo.GetNovelChapterByID(row.ProjectID, row.ChapterID)
	if err != nil {
		return nil, err
	}
	p.Chapter = chapter
	if row.CurrentIndex > 0 {
		if row.PreviousStoryRef == nil {
			return nil, novelWorkflowConflict("source_changed", "缺少前一章的已核对故事记录，请重新预览")
		}
		p.PreviousStorySource, err = resolveNovelStorySource(s.repo, row.ProjectID, chapter, *row.PreviousStoryRef)
		if err != nil {
			return nil, err
		}
		if p.PreviousStorySource.ChapterID != row.ChapterIDs[row.CurrentIndex-1] {
			return nil, novelWorkflowConflict("source_changed", "前章故事记录与流程范围不一致")
		}
	}
	if row.Phase == "adopt" || row.Phase == "review_story" || row.Phase == "next_chapter" {
		p.MaterialHash, err = novelWorkflowGateHash(s.repo, row)
		p.CatalogHash = row.CatalogHash
		p.Preview = NovelWritingPreview{References: []NovelWritingReference{}, BillingMode: "none"}
		if p.PreviousStorySource != nil {
			p.Preview.References = append(p.Preview.References, NovelWritingReference{Kind: "story", ID: p.PreviousStorySource.AnalysisID, Title: "前一章已核对故事记录", Revision: p.PreviousStorySource.Revision, StorySource: p.PreviousStorySource})
		}
		return p, err
	}
	project, err := s.ownedNovelProject(row.UserID, row.ProjectID)
	if err != nil {
		return nil, err
	}
	var settings NovelSettings
	if err := json.Unmarshal([]byte(project.SettingsJSON), &settings); err != nil {
		return nil, err
	}
	settings.Model = options.Model
	raw, err := s.decryptSettingSecret(row.EncryptedConfig)
	if err != nil {
		return nil, err
	}
	var config map[string]any
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		return nil, err
	}
	steps, err := s.repo.NovelWorkflowSteps(row.ID)
	if err != nil {
		return nil, err
	}
	attempt := 1
	for _, step := range steps {
		if step.ChapterID == row.ChapterID && step.Phase == row.Phase && step.Attempt >= attempt {
			attempt = step.Attempt + 1
		}
	}
	if attempt > 20 {
		return nil, BadAuthRequest("本步骤已达到 20 次尝试上限，请终止流程后重新规划")
	}
	identity := fmt.Sprintf("workflow:%s:%s:%s:%d", row.ID, row.ChapterID, row.Phase, attempt)
	p.Step = &model.NovelWorkflowStep{ID: cloudAgentID(row.UserID, identity+":step"), WorkflowID: row.ID, ProjectID: row.ProjectID, ChapterID: row.ChapterID, Phase: row.Phase, Attempt: attempt, Status: "running", SourceRevision: chapter.Revision}
	context := options.WritingContext
	context.StoryRefs = slices.Clone(context.StoryRefs)
	// Only the adjacent completed chapter is added. Author-selected references
	// are neither replaced nor silently trimmed to fit the existing context cap.
	if p.PreviousStorySource != nil {
		ref := *row.PreviousStoryRef
		if !slices.ContainsFunc(context.StoryRefs, func(item model.NovelStoryRef) bool { return item.AnalysisID == ref.AnalysisID }) {
			context.StoryRefs = append(context.StoryRefs, ref)
		}
	}
	switch row.Phase {
	case "generate":
		if chapter.Revision != row.ChapterRevisions[chapter.ID] {
			return nil, novelWorkflowConflict("source_changed", "待生成章节已修改，请重新预览后继续")
		}
		op := &model.NovelWritingOperation{Kind: "generate", ApplicationMode: "replace_chapter", Instruction: options.Instruction, Context: context, MaxOutputTokens: options.MaxOutputTokens}
		p.ChapterRequest = GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: identity, Model: &options.Model, Config: config, Operation: op}
		if err := s.validateNovelModel(row.UserID, options.Model, config); err != nil {
			return nil, err
		}
		p.Material, err = s.prepareNovelChapterWritingMaterial(project, chapter, settings, p.ChapterRequest)
		if err != nil {
			return nil, err
		}
		p.Task, p.Order, err = s.prepareNovelWritingTask(project, chapter, settings, config, p.Material.Prompt, p.Material.Operation, 0)
		if err != nil {
			return nil, err
		}
		p.Preview.References = p.Material.References
	case "audit":
		p.AuditRequest = GenerateNovelAuditRequest{Revision: chapter.Revision, RequestID: identity, Model: &options.Model, Config: config, Checks: options.Checks, PlanNodeIDs: context.PlanNodeIDs, StoryRefs: context.StoryRefs, MaxOutputTokens: options.MaxOutputTokens}
		if !row.UseCurrent {
			candidate, err := s.repo.NovelCandidate(row.ProjectID, row.ChapterID, row.CandidateID)
			if err != nil {
				return nil, err
			}
			p.AuditRequest.CandidateID, p.AuditRequest.CandidateRevision = candidate.ID, candidate.Revision
		} else if chapter.Revision != row.AdoptedRevision {
			return nil, novelWorkflowConflict("source_changed", "正式正文已修改，请重新确认采用当前正文")
		}
		p.Report, p.Task, p.Order, err = s.prepareNovelAudit(project, chapter, p.AuditRequest)
		if err != nil {
			return nil, err
		}
		p.AuditRequest.SourcesHash = novelAuditSourcesHash(p.Report)
		p.Preview = novelAuditMaterialPreview(p.Report, p.Task, chapter).NovelWritingPreview
		p.AuditCoverage, p.HighIssueCount = p.Report.Coverage, 0
	case "extract_story":
		if chapter.Revision != row.AdoptedRevision {
			return nil, novelWorkflowConflict("source_changed", "采用后的正文已修改，请重新确认采用当前正文")
		}
		if err := validateNovelWorkflowAuditGate(s.repo, row); err != nil {
			return nil, err
		}
		p.StoryRequest = GenerateNovelStoryRequest{Revision: chapter.Revision, RequestID: identity, Model: &options.Model, Config: config, MaxOutputTokens: options.MaxOutputTokens}
		p.Task, p.Order, err = s.prepareNovelStoryAnalysis(project, chapter, p.StoryRequest)
		if err != nil {
			return nil, err
		}
		p.Preview.References = []NovelWritingReference{{Kind: "current", ID: chapter.ID, Title: chapter.Title, Revision: chapter.Revision, Characters: utf8.RuneCountInString(chapter.Content)}}
	default:
		return nil, BadAuthRequest("流程阶段无效")
	}
	if p.Order != nil && row.BudgetMicrocredits <= 0 {
		return nil, BadAuthRequest("平台模型的流程需要设置总积分上限")
	}
	if p.Order == nil && row.BudgetMicrocredits != 0 {
		return nil, &AppError{Status: 400, Code: 400, Reason: "novel_budget_unavailable", Message: "此模型不经平台积分计费，请将平台积分预算设为 0"}
	}
	p.Task.ID = cloudAgentID(row.UserID, identity+":task")
	p.Step.TaskID = p.Task.ID
	if p.Order != nil {
		p.Order.TaskID = p.Task.ID
		p.Order.IdempotencyKey = identity
		p.Step.EstimatedMicrocredits = p.Order.AmountMicrocredits
	}
	input, err := s.decryptTaskInputJSON(p.Task.InputJSON)
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal([]byte(input), &p.Input); err != nil {
		return nil, err
	}
	p.CatalogHash, err = cloudAgentNovelCatalogHash(s.repo, options.Model, p.Input)
	if err != nil {
		return nil, err
	}
	p.Preview.Prompt, p.Preview.InputCharacters, p.Preview.BudgetSupported, p.Preview.BillingMode = p.Task.Prompt, utf8.RuneCountInString(p.Task.Prompt), p.Order != nil, "none"
	if p.Order != nil {
		amount := p.Order.AmountMicrocredits
		p.Preview.EstimatedMicrocredits = &amount
		p.Preview.BillingMode = p.Order.BillingMode
	}
	dependency, err := cloudAgentNovelDependencyHash(s.repo, row.UserID, row.ProjectID)
	if err != nil {
		return nil, err
	}
	if dependency != p.DependencyHash {
		return nil, novelWorkflowConflict("source_changed", "准备期间小说资料已变化，请重新预览")
	}
	p.MaterialHash = creationHash(map[string]any{"phase": row.Phase, "chapterId": chapter.ID, "revision": chapter.Revision, "prompt": p.Task.Prompt, "references": p.Preview.References, "auditSources": p.AuditRequest.SourcesHash, "candidateId": p.AuditRequest.CandidateID, "candidateRevision": p.AuditRequest.CandidateRevision, "budget": row.BudgetMicrocredits, "quote": cloudAgentQuoteHash(p.Order), "auditCoverage": p.AuditCoverage, "highIssues": p.HighIssueCount, "dependency": p.DependencyHash, "previousStory": p.PreviousStorySource})
	p.Step.SourceHash = p.MaterialHash
	metadata, ok := p.Input["metadata"].(map[string]any)
	if !ok {
		return nil, fmt.Errorf("novel workflow task metadata missing")
	}
	metadata["novelWorkflowId"], metadata["novelWorkflowStepId"] = row.ID, p.Step.ID
	if err := s.protectTaskSecrets(p.Input); err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(p.Input)
	if err != nil {
		return nil, err
	}
	p.Task.InputJSON = string(encoded)
	switch row.Phase {
	case "generate":
		p.Candidate, err = newNovelChapterCandidate(chapter, p.ChapterRequest, p.MaterialHash, options.Model.Label, p.Task, p.Material)
		if err != nil {
			return nil, err
		}
		p.Step.CandidateID = p.Candidate.ID
	case "audit":
		p.Report.TaskID, p.Report.RequestID, p.Report.RequestHash = p.Task.ID, identity, p.MaterialHash
		p.Step.ReportID = p.Report.ID
	case "extract_story":
		p.Analysis = newNovelStoryAnalysis(row.ProjectID, chapter, p.StoryRequest, p.MaterialHash, p.Task)
		p.Step.AnalysisID = p.Analysis.ID
	}
	return p, nil
}

func (s *Service) validateNovelWorkflowPreparation(repo *repository.Repository, row *model.NovelWorkflow, p *novelWorkflowPreparation) error {
	if err := validateNovelWorkflowChapterOrder(repo, row); err != nil {
		return err
	}
	dependency, err := cloudAgentNovelDependencyHash(repo, row.UserID, row.ProjectID)
	if err != nil {
		return err
	}
	if dependency != p.DependencyHash {
		return novelWorkflowConflict("source_changed", "小说引用资料在准备后变化，请重新预览")
	}
	if p.PreviousStorySource != nil {
		if err := validateNovelStorySnapshot(repo, row.ProjectID, p.Chapter, []model.NovelStorySource{*p.PreviousStorySource}); err != nil {
			return err
		}
	}
	source, err := novelWorkflowSourceHash(repo, row.UserID, row.ProjectID)
	if err != nil {
		return err
	}
	if source != p.SourceHash || source != row.SourceHash {
		return novelWorkflowConflict("source_changed", "规划、设定或写作技能已变化，请重新预览后继续")
	}
	if p.Task == nil {
		hash, err := novelWorkflowGateHash(repo, row)
		if err != nil {
			return err
		}
		if hash != p.MaterialHash {
			return novelWorkflowConflict("source_changed", "作者操作状态已变化，请重新预览")
		}
		return nil
	}
	config, _ := p.Input["config"].(map[string]any)
	if err := repo.LockNovelWorkflowCatalog(stringValue(config["channelId"]), p.Model.LogicalModelID); err != nil {
		return err
	}
	catalog, err := cloudAgentNovelCatalogHash(repo, p.Model, p.Input)
	if err != nil {
		return err
	}
	if catalog != p.CatalogHash || row.CatalogHash != "" && catalog != row.CatalogHash {
		return novelWorkflowConflict("model_changed", "模型或价格已变化，请重新预览后继续")
	}
	chapter, err := repo.GetNovelChapterByID(row.ProjectID, row.ChapterID)
	if err != nil {
		return err
	}
	if chapter.Revision != p.Chapter.Revision || chapter.Content != p.Chapter.Content {
		return novelWorkflowConflict("source_changed", "章节正文已变化，请重新预览")
	}
	switch row.Phase {
	case "generate":
		return validateNovelChapterAdmission(repo, row.UserID, row.ProjectID, row.ChapterID, p.ChapterRequest, p.Material, p.Candidate)
	case "audit":
		return validateNovelAuditSources(repo, p.Report)
	case "extract_story":
		return validateNovelWorkflowAuditGate(repo, row)
	}
	return nil
}

func validateNovelWorkflowChapterOrder(repo *repository.Repository, row *model.NovelWorkflow) error {
	for _, id := range row.ChapterIDs {
		chapter, err := repo.GetNovelChapterByID(row.ProjectID, id)
		if err != nil {
			return novelWorkflowConflict("source_changed", "流程章节已删除，请终止流程后重新选择")
		}
		if chapter.Number != row.ChapterNumbers[id] {
			return novelWorkflowConflict("source_changed", "章节顺序已调整，请重新预览后继续")
		}
	}
	return nil
}

func (p *novelWorkflowPreparation) commit(repo *repository.Repository, row *model.NovelWorkflow, policy RuntimePolicySetting) error {
	spent, held, _, err := novelWorkflowBudgetUsage(repo, row)
	if err != nil {
		return err
	}
	remaining := row.BudgetMicrocredits - spent - held
	if p.Order != nil {
		if remaining < p.Order.AmountMicrocredits || remaining <= 0 {
			reason := "budget_exceeded"
			if held > 0 {
				reason = "billing_pending"
			}
			return novelWorkflowConflict(reason, "流程剩余积分不足，请等待账单结算或提高总预算后继续")
		}
		p.Order.ChargeLimitSet, p.Order.ChargeLimitMicrocredits = true, remaining
		p.Task.AuthorizedChargeMicrocredits, p.Step.ChargeLimitMicrocredits = remaining, remaining
	}
	switch row.Phase {
	case "generate":
		err = commitNovelChapterGeneration(repo, row.UserID, row.ProjectID, row.ChapterID, p.ChapterRequest, p.Material, p.Candidate, p.Task, p.Order, policy)
	case "audit":
		err = commitNovelAudit(repo, row.UserID, row.ProjectID, row.ChapterID, p.AuditRequest, p.Report, p.Task, p.Order, policy)
	case "extract_story":
		err = commitNovelStoryAnalysis(repo, row.UserID, row.ProjectID, row.ChapterID, p.StoryRequest, p.Analysis, p.Task, p.Order, policy)
	default:
		return BadAuthRequest("当前流程步骤不能提交任务")
	}
	if err != nil {
		return err
	}
	if err := repo.CreateNovelWorkflowStep(p.Step); err != nil {
		return err
	}
	row.CurrentTaskID = p.Task.ID
	if p.Candidate != nil {
		row.CandidateID = p.Candidate.ID
		row.ReportID = ""
		row.AnalysisID = ""
	}
	if p.Report != nil {
		row.ReportID = p.Report.ID
		row.AcceptedAuditRevision = 0
	}
	if p.Analysis != nil {
		row.AnalysisID = p.Analysis.ID
	}
	row.Reason, row.Message = "", ""
	return nil
}
