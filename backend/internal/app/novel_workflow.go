package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func novelWorkflowConflict(reason, message string) error {
	return &AppError{Status: 409, Code: 409, Reason: kernel.ErrorReason(reason), Message: message}
}

func normalizeNovelWorkflowRequest(req *NovelWorkflowRequest) error {
	if len(req.ChapterIDs) < 1 || len(req.ChapterIDs) > 20 {
		return BadAuthRequest("请选择 1 至 20 个章节")
	}
	if req.MaxOutputTokens != 0 && req.MaxOutputTokens < 64 {
		return BadAuthRequest("输出上限须至少为 64 Token，或设为 0 跟随模型上限")
	}
	if req.BudgetMicrocredits < 0 || req.BudgetMicrocredits > math.MaxInt64/4 {
		return BadAuthRequest("流程积分预算无效")
	}
	if req.StopAfter == "" {
		req.StopAfter = "chapter"
	}
	if !slices.Contains([]string{"candidate", "audit", "chapter", "range"}, req.StopAfter) {
		return BadAuthRequest("流程停止点无效")
	}
	if len(req.Checks) == 0 {
		req.Checks = []string{"outline", "character", "style"}
	}
	seen := map[string]bool{}
	for _, check := range req.Checks {
		if novelAuditChecks[check] == "" || seen[check] {
			return BadAuthRequest("审校检查项无效或重复")
		}
		seen[check] = true
	}
	if utf8.RuneCountInString(req.Instruction) > 10000 {
		return BadAuthRequest("写作要求不能超过 10000 字")
	}
	seen = map[string]bool{}
	for _, id := range req.ChapterIDs {
		if id == "" || len(id) > 36 || seen[id] {
			return BadAuthRequest("章节范围无效或重复")
		}
		seen[id] = true
	}
	encoded, err := json.Marshal(req.Config)
	if err != nil || len(encoded) > 65536 {
		return BadAuthRequest("模型配置过大或无效")
	}
	return nil
}

func novelWorkflowRequestHash(req NovelWorkflowRequest) string {
	req.PreviewToken = ""
	return creationHash(req)
}

func novelWorkflowOptions(row *model.NovelWorkflow) (NovelWorkflowRequest, error) {
	var req NovelWorkflowRequest
	err := json.Unmarshal([]byte(row.OptionsJSON), &req)
	return req, err
}

func (s *Service) newNovelWorkflow(userID, projectID string, req NovelWorkflowRequest) (*model.NovelWorkflow, error) {
	if err := normalizeNovelWorkflowRequest(&req); err != nil {
		return nil, err
	}
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	row := &model.NovelWorkflow{ID: newID(), UserID: userID, ProjectID: projectID, RequestID: req.RequestID, RequestHash: novelWorkflowRequestHash(req), Revision: 1, Status: "running", Phase: "generate", ChapterIDs: slices.Clone(req.ChapterIDs), ChapterRevisions: map[string]int64{}, ChapterNumbers: map[string]int{}, ChapterID: req.ChapterIDs[0], StopAfter: req.StopAfter, BudgetMicrocredits: req.BudgetMicrocredits}
	last := 0
	for _, id := range req.ChapterIDs {
		chapter, err := s.repo.GetNovelChapterByID(projectID, id)
		if err != nil {
			return nil, novelWorkspaceError(err)
		}
		if chapter.Number <= last {
			return nil, BadAuthRequest("请选择按章节顺序排列的范围")
		}
		last = chapter.Number
		row.ChapterRevisions[id] = chapter.Revision
		row.ChapterNumbers[id] = chapter.Number
	}
	config, err := json.Marshal(req.Config)
	if err != nil {
		return nil, err
	}
	row.EncryptedConfig, err = s.encryptSettingSecret(string(config))
	if err != nil {
		return nil, err
	}
	req.Config, req.PreviewToken = nil, ""
	encoded, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	row.OptionsJSON = string(encoded)
	row.SourceHash, err = novelWorkflowSourceHash(s.repo, userID, projectID)
	return row, err
}

// Settings and planning are stable authorization inputs; chapter text is checked
// separately because adoption intentionally changes it at each author gate.
func novelWorkflowSourceHash(repo *repository.Repository, userID, projectID string) (string, error) {
	project, err := repo.GetNovelProject(userID, projectID)
	if err != nil {
		return "", err
	}
	plans, err := repo.ListNovelPlanNodes(projectID)
	if err != nil {
		return "", err
	}
	var settings NovelSettings
	if err := json.Unmarshal([]byte(project.SettingsJSON), &settings); err != nil {
		return "", err
	}
	var skillSource any
	if settings.WritingSkill != nil {
		skill, err := repo.Skill(settings.WritingSkill.SkillID)
		if err != nil {
			return "", err
		}
		installed, err := repo.UserSkillState(userID, skill.ID)
		if err != nil {
			return "", err
		}
		if installed == nil || !installed.Added || skill.Status != 1 {
			return "", BadAuthRequest("已选写作技能不再可用")
		}
		files, err := repo.SkillFiles(skill.CurrentVersionID)
		if err != nil {
			return "", err
		}
		skillSource = map[string]any{"id": skill.ID, "version": skill.CurrentVersionID, "hash": skill.ContentHash, "installedVersion": installed.InstalledVersionID, "files": files}
	}
	return creationHash(map[string]any{"name": project.Name, "genre": project.Genre, "synopsis": project.Synopsis, "settings": project.SettingsJSON, "plans": plans, "skill": skillSource}), nil
}

func (s *Service) PreviewNovelWorkflow(userID, projectID string, req NovelWorkflowRequest) (*NovelWorkflowPreview, error) {
	row, err := s.newNovelWorkflow(userID, projectID, req)
	if err != nil {
		return nil, err
	}
	prepared, err := s.prepareNovelWorkflowStep(row)
	if err != nil {
		return nil, err
	}
	return s.novelWorkflowPreview(row, prepared, "start", row.RequestHash)
}

func (s *Service) novelWorkflowPreview(row *model.NovelWorkflow, p *novelWorkflowPreparation, action, requestHash string) (*NovelWorkflowPreview, error) {
	approval := novelWorkflowApproval{Version: 1, UserID: row.UserID, ProjectID: row.ProjectID, WorkflowID: row.ID, Revision: row.Revision, Action: action, RequestHash: requestHash, MaterialHash: p.MaterialHash, CatalogHash: p.CatalogHash, SourceHash: p.SourceHash, ExpiresAt: time.Now().UTC().Add(10 * time.Minute)}
	if action == "start" {
		approval.WorkflowID = ""
		approval.Revision = 0
	}
	encoded, err := json.Marshal(approval)
	if err != nil {
		return nil, err
	}
	token, err := s.encryptSettingSecret(string(encoded))
	if err != nil {
		return nil, err
	}
	return &NovelWorkflowPreview{PreviewToken: token, ExpiresAt: approval.ExpiresAt, ChapterCount: len(row.ChapterIDs), TaskCount: len(row.ChapterIDs) * 3, FirstChapterID: row.ChapterID, Preview: p.Preview, BudgetMicrocredits: row.BudgetMicrocredits, ContextPolicy: "生成后续章节时，追加本流程紧邻前一章已由作者核对且来源仍有效的故事记录；原有手选资料保持不变。", AuditCoverage: p.AuditCoverage, HighIssueCount: p.HighIssueCount}, nil
}

func (s *Service) checkNovelWorkflowApproval(token string, row *model.NovelWorkflow, p *novelWorkflowPreparation, action, hash string) error {
	raw, err := s.decryptSettingSecret(token)
	var a novelWorkflowApproval
	if err != nil || json.Unmarshal([]byte(raw), &a) != nil || a.Version != 1 || a.UserID != row.UserID || a.ProjectID != row.ProjectID || a.Action != action || a.RequestHash != hash || !time.Now().Before(a.ExpiresAt) || a.MaterialHash != p.MaterialHash || a.CatalogHash != p.CatalogHash || a.SourceHash != p.SourceHash || action != "start" && (a.WorkflowID != row.ID || a.Revision != row.Revision) {
		return novelWorkflowConflict("novel_workflow_preview_required", "资料、模型或流程状态已变化，请重新预览后确认")
	}
	return nil
}

func (s *Service) StartNovelWorkflow(userID, projectID string, req NovelWorkflowRequest) (*NovelWorkflowView, error) {
	if err := normalizeNovelWorkflowRequest(&req); err != nil {
		return nil, err
	}
	req.RequestID = strings.TrimSpace(req.RequestID)
	if req.RequestID == "" || len(req.RequestID) > 128 {
		return nil, BadAuthRequest("请提供流程请求标识")
	}
	hash := novelWorkflowRequestHash(req)
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	if row, err := s.repo.NovelWorkflowByRequest(userID, projectID, req.RequestID); err == nil {
		if row.RequestHash != hash {
			return nil, novelWorkflowConflict("novel_workflow_request_conflict", "流程请求标识已用于其他内容")
		}
		return s.NovelWorkflow(userID, projectID, row.ID)
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	row, err := s.newNovelWorkflow(userID, projectID, req)
	if err != nil {
		return nil, err
	}
	p, err := s.prepareNovelWorkflowStep(row)
	if err != nil {
		return nil, err
	}
	if err := s.checkNovelWorkflowApproval(req.PreviewToken, row, p, "start", hash); err != nil {
		return nil, err
	}
	row.CatalogHash = p.CatalogHash
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		if old, err := repo.NovelWorkflowByRequest(userID, projectID, req.RequestID); err == nil {
			if old.RequestHash != hash {
				return novelWorkflowConflict("novel_workflow_request_conflict", "流程请求标识已用于其他内容")
			}
			row = old
			return nil
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		open, err := repo.HasOpenNovelWorkflow(projectID)
		if err != nil {
			return err
		}
		if open {
			return novelWorkflowConflict("novel_workflow_active", "本作品已有未结束流程，请继续或终止现有流程")
		}
		if err := s.validateNovelWorkflowPreparation(repo, row, p); err != nil {
			return err
		}
		return repo.CreateNovelWorkflow(row)
	})
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	return s.NovelWorkflow(userID, projectID, row.ID)
}

func (s *Service) NovelWorkflow(userID, projectID, id string) (*NovelWorkflowView, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	row, err := s.repo.NovelWorkflow(userID, projectID, id)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	options, err := novelWorkflowOptions(row)
	if err != nil {
		return nil, err
	}
	steps, err := s.repo.NovelWorkflowSteps(id)
	if err != nil {
		return nil, err
	}
	spent, held, frozen, err := novelWorkflowBudgetUsage(s.repo, row)
	if err != nil {
		return nil, err
	}
	view := &NovelWorkflowView{Workflow: row, Steps: steps, Model: options.Model, MaxOutputTokens: options.MaxOutputTokens, Checks: options.Checks, Instruction: options.Instruction, WritingContext: options.WritingContext, SpentMicrocredits: spent, HeldMicrocredits: held, FrozenMicrocredits: frozen, RemainingMicrocredits: max(int64(0), row.BudgetMicrocredits-spent-held)}
	cancellationTaskID := row.CurrentTaskID
	if cancellationTaskID == "" && row.Status == "cancelled" && len(steps) > 0 {
		cancellationTaskID = steps[len(steps)-1].TaskID
	}
	if cancellationTaskID != "" {
		task, err := s.repo.TaskForUser(userID, cancellationTaskID)
		if err != nil {
			return nil, err
		}
		view.ProviderCancelStatus = string(task.ProviderCancelStatus)
	}
	return view, nil
}

func (s *Service) NovelWorkflows(userID, projectID string) ([]NovelWorkflowView, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	rows, err := s.repo.NovelWorkflows(userID, projectID)
	if err != nil {
		return nil, err
	}
	out := []NovelWorkflowView{}
	for _, row := range rows {
		view, err := s.NovelWorkflow(userID, projectID, row.ID)
		if err != nil {
			return nil, err
		}
		out = append(out, *view)
	}
	return out, nil
}

func novelWorkflowBudgetUsage(repo *repository.Repository, row *model.NovelWorkflow) (spent, held, frozen int64, err error) {
	orders, err := repo.NovelWorkflowOrders(row.UserID, row.ID)
	if err != nil {
		return 0, 0, 0, err
	}
	for _, order := range orders {
		switch order.Status {
		case model.BillingStatusSettled:
			spent += order.ActualAmountMicrocredits
		case model.BillingStatusRefunded:
		default:
			if !order.ChargeLimitSet {
				return 0, 0, 0, novelWorkflowConflict("novel_workflow_billing_uncertain", "存在未限定授权额度的账单，请核对费用后继续")
			}
			held += max(order.ChargeLimitMicrocredits, order.AmountMicrocredits)
			frozen += order.ReservedAmountMicrocredits
		}
		if spent < 0 || held < 0 || frozen < 0 || spent > math.MaxInt64/4 || held > math.MaxInt64/4 || frozen > math.MaxInt64/4 {
			return 0, 0, 0, fmt.Errorf("novel workflow billing total invalid")
		}
	}
	return spent, held, frozen, nil
}

func (s *Service) PreviewNovelWorkflowControl(userID, projectID, id string, req NovelWorkflowControlRequest) (*NovelWorkflowPreview, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	row, err := s.repo.NovelWorkflow(userID, projectID, id)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if err := s.prepareNovelWorkflowControl(row, req); err != nil {
		return nil, err
	}
	p, err := s.prepareNovelWorkflowStep(row)
	if err != nil {
		return nil, err
	}
	return s.novelWorkflowPreview(row, p, req.Action, novelWorkflowControlHash(req))
}

func novelWorkflowControlHash(req NovelWorkflowControlRequest) string {
	req.PreviewToken = ""
	return creationHash(req)
}

// Mutates only the detached in-memory row. The caller persists it with CAS.
func (s *Service) prepareNovelWorkflowControl(row *model.NovelWorkflow, req NovelWorkflowControlRequest) error {
	if row.Revision != req.Revision {
		return novelRevisionConflict()
	}
	if row.Status == "completed" || row.Status == "cancelled" || row.CurrentTaskID != "" {
		return novelWorkflowConflict("novel_workflow_busy", "请等待当前任务收尾；已结束流程不能恢复")
	}
	if !slices.Contains([]string{"resume", "retry", "use_current"}, req.Action) {
		return BadAuthRequest("流程操作无效")
	}
	if req.Action == "resume" && row.Status != "paused" && !(row.Status == "blocked" && slices.Contains([]string{"source_changed", "model_changed", "budget_exceeded", "billing_pending", "audit_review"}, row.Reason)) {
		return BadAuthRequest("此流程需要明确重试或采用当前正文，不能直接恢复")
	}
	if req.Action == "retry" {
		if row.Status != "blocked" && row.Status != "waiting_author" && row.Status != "paused" {
			return BadAuthRequest("请先暂停流程再重试")
		}
		if row.Phase == "adopt" {
			row.Phase = "audit"
		}
		if row.Phase == "review_story" {
			row.Phase = "extract_story"
		}
		if !slices.Contains([]string{"generate", "audit", "extract_story"}, row.Phase) {
			return BadAuthRequest("当前步骤不能重试")
		}
	}
	chapter, err := s.repo.GetNovelChapterByID(row.ProjectID, row.ChapterID)
	if err != nil {
		return err
	}
	if req.Action == "resume" && row.ReportID != "" && slices.Contains([]string{"adopt", "extract_story", "review_story", "next_chapter"}, row.Phase) {
		report, err := s.repo.NovelAuditReport(row.ProjectID, row.ReportID)
		if err != nil {
			return err
		}
		for _, issue := range report.Issues {
			if issue.Severity == "high" && issue.Status == "open" {
				return BadAuthRequest("请先处理或明确忽略高严重度审校问题")
			}
		}
		row.AcceptedAuditRevision = report.Revision
	}
	if req.Action == "use_current" {
		if strings.TrimSpace(chapter.Content) == "" {
			return BadAuthRequest("请先保存要采用的正式正文")
		}
		row.UseCurrent, row.CandidateID, row.ReportID, row.AnalysisID, row.Phase = true, "", "", "", "audit"
		row.AcceptedAuditRevision = 0
		row.AdoptedRevision = chapter.Revision
	}
	if req.BudgetMicrocredits != nil {
		if *req.BudgetMicrocredits < 0 || *req.BudgetMicrocredits > math.MaxInt64/4 {
			return BadAuthRequest("流程积分预算无效")
		}
		if (*req.BudgetMicrocredits == 0) != (row.BudgetMicrocredits == 0) {
			return BadAuthRequest("平台模型需要正数积分上限；自定义模型的平台积分预算保持为 0")
		}
		spent, held, _, err := novelWorkflowBudgetUsage(s.repo, row)
		if err != nil {
			return err
		}
		if *req.BudgetMicrocredits < spent+held {
			return novelWorkflowConflict("budget_exceeded", "总预算不能低于已花费和未结算任务的授权占用")
		}
		row.BudgetMicrocredits = *req.BudgetMicrocredits
	}
	row.ChapterRevisions[row.ChapterID] = chapter.Revision
	if row.CurrentIndex > 0 {
		if err := s.rebindNovelWorkflowPreviousStory(row, chapter); err != nil {
			return err
		}
	}
	last := 0
	for _, id := range row.ChapterIDs {
		item, err := s.repo.GetNovelChapterByID(row.ProjectID, id)
		if err != nil {
			return err
		}
		if item.Number <= last {
			return BadAuthRequest("章节顺序已变化，请终止后重新选择范围")
		}
		last = item.Number
		row.ChapterNumbers[id] = item.Number
	}
	row.SourceHash, err = novelWorkflowSourceHash(s.repo, row.UserID, row.ProjectID)
	return err
}

// A replacement is selected only during explicit control preview/confirmation.
// The worker consumes this persisted reference and never discovers a substitute.
func (s *Service) rebindNovelWorkflowPreviousStory(row *model.NovelWorkflow, chapter *model.NovelChapter) error {
	previousID := row.ChapterIDs[row.CurrentIndex-1]
	if row.PreviousStoryRef != nil {
		source, err := resolveNovelStorySource(s.repo, row.ProjectID, chapter, *row.PreviousStoryRef)
		if err == nil && source.ChapterID == previousID {
			return nil
		}
	}
	analyses, err := s.repo.ListNovelStoryAnalyses(row.ProjectID, previousID)
	if err != nil {
		return err
	}
	for _, analysis := range analyses {
		ref := model.NovelStoryRef{AnalysisID: analysis.ID, Revision: analysis.Revision}
		if _, err := resolveNovelStorySource(s.repo, row.ProjectID, chapter, ref); err == nil {
			row.PreviousStoryRef = &ref
			return nil
		}
	}
	return novelWorkflowConflict("source_changed", "请先重新提取并核对前一章的当前故事记录，再预览继续")
}

func (s *Service) ControlNovelWorkflow(userID, projectID, id string, req NovelWorkflowControlRequest) (*NovelWorkflowView, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	row, err := s.repo.NovelWorkflow(userID, projectID, id)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if req.Action == "pause" && (row.Status == "paused" || row.PauseRequested) || req.Action == "stop" && row.Status == "cancelled" {
		if req.Action == "stop" {
			if err := s.stopNovelWorkflowTask(row); err != nil {
				return nil, err
			}
		}
		return s.NovelWorkflow(userID, projectID, id)
	}
	if req.Revision != row.Revision {
		return nil, novelRevisionConflict()
	}
	if row.Status == "completed" || row.Status == "cancelled" {
		return nil, BadAuthRequest("流程已结束")
	}
	var p *novelWorkflowPreparation
	if req.Action != "pause" && req.Action != "stop" {
		if err := s.prepareNovelWorkflowControl(row, req); err != nil {
			return nil, err
		}
		p, err = s.prepareNovelWorkflowStep(row)
		if err != nil {
			return nil, err
		}
		if err := s.checkNovelWorkflowApproval(req.PreviewToken, row, p, req.Action, novelWorkflowControlHash(req)); err != nil {
			return nil, err
		}
		row.CatalogHash = p.CatalogHash
	}
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		current, err := repo.NovelWorkflow(userID, projectID, id)
		if err != nil {
			return err
		}
		if current.Revision != req.Revision {
			return novelRevisionConflict()
		}
		switch req.Action {
		case "pause":
			current.PauseRequested = true
			if current.CurrentTaskID == "" {
				current.Status = "paused"
				current.Reason = "user_pause"
				current.Message = "流程已暂停"
			}
		case "stop":
			current.Status, current.Reason, current.Message = "cancelled", "user_stop", "流程已终止，已有结果保留"
			current.PauseRequested = false
		default:
			if err := s.validateNovelWorkflowPreparation(repo, row, p); err != nil {
				return err
			}
			spent, held, _, err := novelWorkflowBudgetUsage(repo, current)
			if err != nil {
				return err
			}
			if row.BudgetMicrocredits < spent+held {
				return novelWorkflowConflict("budget_exceeded", "总预算不能低于已花费和未结算任务的授权占用")
			}
			current = row
			current.Status, current.PauseRequested, current.Reason, current.Message = "running", false, "", ""
			if current.Phase == "adopt" || current.Phase == "review_story" {
				current.Status = "waiting_author"
			}
		}
		return repo.SaveNovelWorkflow(current, req.Revision)
	})
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if req.Action == "stop" && row.CurrentTaskID != "" {
		if err := s.stopNovelWorkflowTask(row); err != nil {
			return nil, err
		}
	}
	return s.NovelWorkflow(userID, projectID, id)
}

func (s *Service) stopNovelWorkflowTask(row *model.NovelWorkflow) error {
	if row.CurrentTaskID == "" {
		return nil
	}
	task, err := s.repo.TaskForUser(row.UserID, row.CurrentTaskID)
	if err != nil {
		return err
	}
	if task.ProjectID != row.ProjectID {
		return BadAuthRequest("流程任务归属不一致")
	}
	if task.Status != model.TaskStatusQueued && task.Status != model.TaskStatusRunning {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := s.CancelTask(ctx, row.UserID, task.ID); err != nil {
		latest, readErr := s.repo.TaskForUser(row.UserID, task.ID)
		if readErr == nil && latest.Status != model.TaskStatusQueued && latest.Status != model.TaskStatusRunning {
			return nil
		}
		return errors.Join(novelWorkflowConflict("novel_workflow_stop_incomplete", "已停止后续步骤，但当前模型任务尚未停止，请刷新后重试停止"), err, readErr)
	}
	return nil
}
