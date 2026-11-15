package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type CreateNovelChapterRequest struct {
	Title   string `json:"title"`
	Outline string `json:"outline"`
	Content string `json:"content"`
}

type SaveNovelChapterRequest struct {
	Title    string  `json:"title"`
	Outline  string  `json:"outline"`
	Content  string  `json:"content"`
	Revision int64   `json:"revision"`
	Number   *int    `json:"number,omitempty"`
	Summary  *string `json:"summary,omitempty"`
}

type GenerateNovelChapterRequest struct {
	Revision           int64                        `json:"revision"`
	RequestID          string                       `json:"requestId"`
	Model              *NovelModelChoice            `json:"model,omitempty"`
	Config             map[string]any               `json:"config,omitempty"`
	BudgetMicrocredits int64                        `json:"budgetMicrocredits"`
	Operation          *model.NovelWritingOperation `json:"operation,omitempty"`
	SourceCandidate    *NovelChapterCandidateRef    `json:"sourceCandidate,omitempty"`
}

type NovelChapterCandidateRef struct {
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
}

type SaveNovelCandidateRequest struct {
	Revision int64  `json:"revision"`
	Content  string `json:"content"`
}

type AdoptNovelCandidateRequest struct {
	Revision        int64 `json:"revision"`
	ChapterRevision int64 `json:"chapterRevision"`
	AcceptStale     bool  `json:"acceptStale"`
}

type NovelRevisionRequest struct {
	Revision int64 `json:"revision"`
}

type NovelChapterWorkspace struct {
	Chapter    *model.NovelChapter           `json:"chapter"`
	Candidates []model.NovelChapterCandidate `json:"candidates"`
	Versions   []model.NovelChapterVersion   `json:"versions"`
	Batches    []NovelChapterBatchSummary    `json:"batches"`
}

type NovelGenerationResponse struct {
	Candidate *model.NovelChapterCandidate `json:"candidate"`
	Task      *model.Task                  `json:"task"`
}

type NovelCandidateAdoption struct {
	Chapter   *model.NovelChapter          `json:"chapter"`
	Candidate *model.NovelChapterCandidate `json:"candidate"`
}

func novelRevisionConflict() error {
	return &AppError{Status: 409, Code: 409, Reason: "novel_revision_conflict", Message: "内容已被更新，请刷新并核对后重试"}
}

func novelWorkspaceError(err error) error {
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return NotFound("小说项目或章节不存在")
	}
	if errors.Is(err, repository.ErrTaskStateConflict) {
		return novelRevisionConflict()
	}
	if errors.Is(err, repository.ErrInsufficientCredits) {
		return BadAuthRequest("积分不足，请先使用兑换码充值")
	}
	if errors.Is(err, repository.ErrActiveTaskLimit) {
		return BadAuthRequest("排队或运行中的任务已达到上限，请稍后再试")
	}
	return err
}

func validateNovelChapterText(title, outline, content string) error {
	if utf8.RuneCountInString(title) > 200 {
		return BadAuthRequest("章节标题不能超过 200 字")
	}
	if utf8.RuneCountInString(outline) > 20000 {
		return BadAuthRequest("章节纲要不能超过 20000 字")
	}
	if utf8.RuneCountInString(content) > 200000 {
		return BadAuthRequest("章节正文不能超过 200000 字")
	}
	return nil
}

func (s *Service) ownedNovelProject(userID, projectID string) (*model.NovelProject, error) {
	if err := s.RequireFeature(FeatureNovel); err != nil {
		return nil, err
	}
	if userID == "" || projectID == "" {
		return nil, BadAuthRequest("小说项目参数无效")
	}
	project, err := s.repo.GetNovelProject(userID, projectID)
	return project, novelWorkspaceError(err)
}

func novelVersion(chapter *model.NovelChapter, reason string) *model.NovelChapterVersion {
	return &model.NovelChapterVersion{ID: newID(), ProjectID: chapter.ProjectID, ChapterID: chapter.ID, Revision: chapter.Revision, Number: chapter.Number, Title: chapter.Title, Outline: chapter.Outline, Content: chapter.Content, Summary: chapter.Summary, SummaryRevision: chapter.SummaryRevision, WordCount: chapter.WordCount, Reason: reason}
}

func novelManuscriptStatus(content string) string {
	if strings.TrimSpace(content) == "" {
		return "draft"
	}
	return "completed"
}

func (s *Service) CreateNovelChapter(userID, projectID string, req CreateNovelChapterRequest) (*model.NovelChapter, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	if err := validateNovelChapterText(req.Title, req.Outline, req.Content); err != nil {
		return nil, err
	}
	chapter := &model.NovelChapter{ID: newID(), ProjectID: projectID, Title: strings.TrimSpace(req.Title), Outline: req.Outline, Content: req.Content, Revision: 1, WordCount: utf8.RuneCountInString(req.Content), Status: novelManuscriptStatus(req.Content)}
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		chapters, err := repo.ListNovelChapters(projectID)
		if err != nil {
			return err
		}
		if len(chapters) >= 200 {
			return BadAuthRequest("一本小说最多创建 200 章")
		}
		chapter.Number = len(chapters) + 1
		if err := repo.CreateNovelChapter(chapter); err != nil {
			return err
		}
		return repo.SetNovelProjectWriting(projectID)
	})
	return chapter, novelWorkspaceError(err)
}

func (s *Service) SaveNovelChapter(userID, projectID, chapterID string, req SaveNovelChapterRequest) (*model.NovelChapter, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	if req.Revision < 1 {
		return nil, BadAuthRequest("请提供章节版本号")
	}
	if err := validateNovelChapterText(req.Title, req.Outline, req.Content); err != nil {
		return nil, err
	}
	if req.Summary != nil && utf8.RuneCountInString(*req.Summary) > 20000 {
		return nil, BadAuthRequest("章节摘要不能超过 20000 字")
	}
	var chapter *model.NovelChapter
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		var err error
		chapter, err = repo.GetNovelChapterByID(projectID, chapterID)
		if err != nil {
			return err
		}
		if chapter.Revision != req.Revision {
			return novelRevisionConflict()
		}
		version := novelVersion(chapter, "save")
		if req.Number != nil && *req.Number != chapter.Number {
			chapters, err := repo.ListNovelChapters(projectID)
			if err != nil {
				return err
			}
			if *req.Number < 1 || *req.Number > len(chapters) {
				return BadAuthRequest("章节顺序无效")
			}
			for i := range chapters {
				sibling := &chapters[i]
				if sibling.ID == chapter.ID {
					continue
				}
				old := novelVersion(sibling, "reorder")
				if *req.Number < chapter.Number && sibling.Number >= *req.Number && sibling.Number < chapter.Number {
					sibling.Number++
				} else if *req.Number > chapter.Number && sibling.Number <= *req.Number && sibling.Number > chapter.Number {
					sibling.Number--
				} else {
					continue
				}
				if err := repo.SaveNovelChapterRevision(sibling, sibling.Revision, old); err != nil {
					return err
				}
			}
			chapter.Number = *req.Number
		}
		chapter.Title, chapter.Outline, chapter.Content = strings.TrimSpace(req.Title), req.Outline, req.Content
		if req.Summary != nil {
			chapter.Summary, chapter.SummaryRevision = *req.Summary, req.Revision+1
		}
		chapter.WordCount, chapter.Status = utf8.RuneCountInString(req.Content), novelManuscriptStatus(req.Content)
		return repo.SaveNovelChapterRevision(chapter, req.Revision, version)
	})
	return chapter, novelWorkspaceError(err)
}

func novelRecordTask(repo *repository.Repository, userID, taskID string) (*model.Task, error) {
	if taskID == "" {
		return nil, nil
	}
	return repo.TaskForUser(userID, taskID)
}

func novelTaskActive(task *model.Task) bool {
	return task != nil && (task.Status != model.TaskStatusSucceeded && task.Status != model.TaskStatusFailed && task.Status != model.TaskStatusCancelled || task.ProviderCancelStatus == model.ProviderCancelStatusRequested)
}

func novelChapterHasActiveTask(repo *repository.Repository, userID string, chapter *model.NovelChapter) (bool, error) {
	candidates, err := repo.ListNovelCandidates(chapter.ProjectID, chapter.ID)
	if err != nil {
		return false, err
	}
	taskIDs := map[string]bool{}
	if chapter.TaskID != "" {
		taskIDs[chapter.TaskID] = true
	}
	for _, candidate := range candidates {
		if candidate.TaskID != "" {
			taskIDs[candidate.TaskID] = true
		}
	}
	for taskID := range taskIDs {
		task, err := repo.TaskForUser(userID, taskID)
		if err != nil {
			return false, err
		}
		if task.ProjectID != chapter.ProjectID {
			return false, BadAuthRequest("小说任务归属不一致")
		}
		if novelTaskActive(task) {
			return true, nil
		}
	}
	return false, nil
}

func projectNovelCandidate(candidate *model.NovelChapterCandidate, task *model.Task) {
	if task == nil {
		return
	}
	candidate.TaskStatus, candidate.TaskError = string(task.Status), taskForOutput(*task).Error
	candidate.ProviderCancelStatus = string(task.ProviderCancelStatus)
	if candidate.Status == "generating" {
		if task.Status == model.TaskStatusCancelled {
			candidate.Status = "cancelled"
		}
		if task.Status == model.TaskStatusFailed {
			candidate.Status = "failed"
		}
	}
}

// Surface already queued legacy work without starting a task or reserving credits.
// The project lock makes this read-time migration race safely with completion.
func (s *Service) reconcileNovelLegacyCandidate(userID string, chapter *model.NovelChapter) error {
	if chapter.TaskID == "" {
		return nil
	}
	if _, err := s.repo.NovelCandidateByTask(chapter.TaskID); err == nil {
		return nil
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	task, err := s.repo.TaskForUser(userID, chapter.TaskID)
	if err != nil {
		return err
	}
	// Completed manuscripts from the former editor remain ordinary manuscripts.
	if task.Status == model.TaskStatusSucceeded && chapter.Status != "generating" {
		return nil
	}
	return s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, chapter.ProjectID); err != nil {
			return err
		}
		if _, err := repo.NovelCandidateByTask(task.ID); err == nil {
			return nil
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		current, err := s.novelChapterForTask(repo, task)
		if err != nil {
			return err
		}
		if current.ID != chapter.ID {
			return BadAuthRequest("小说章节与任务归属不一致")
		}
		return repo.CreateNovelCandidate(&model.NovelChapterCandidate{ID: newID(), ProjectID: current.ProjectID, ChapterID: current.ID, TaskID: task.ID, RequestID: "legacy:" + task.ID, Revision: 1, BaseRevision: 0, Status: "generating", ModelLabel: task.Model})
	})
}

func (s *Service) NovelChapterWorkspace(userID, projectID, chapterID string) (*NovelChapterWorkspace, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	chapter, err := s.repo.GetNovelChapterByID(projectID, chapterID)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if err := s.reconcileNovelLegacyCandidate(userID, chapter); err != nil {
		return nil, novelWorkspaceError(err)
	}
	if chapter.TaskID != "" && chapter.Status == "generating" {
		task, err := s.repo.TaskForUser(userID, chapter.TaskID)
		if err != nil {
			return nil, novelWorkspaceError(err)
		}
		if task.Status == model.TaskStatusSucceeded {
			if err := s.HandleTaskCompletion(*task); err != nil {
				return nil, novelWorkspaceError(err)
			}
			chapter, err = s.repo.GetNovelChapterByID(projectID, chapterID)
			if err != nil {
				return nil, novelWorkspaceError(err)
			}
		}
	}
	candidates, err := s.repo.ListNovelCandidates(projectID, chapterID)
	if err != nil {
		return nil, err
	}
	for i := range candidates {
		task, err := novelRecordTask(s.repo, userID, candidates[i].TaskID)
		if err != nil {
			return nil, novelWorkspaceError(err)
		}
		// The task event can arrive before the business callback. Reconcile its
		// durable result so one refresh always observes the completed candidate.
		if task != nil && task.Status == model.TaskStatusSucceeded && candidates[i].Status == "generating" {
			if err := s.HandleTaskCompletion(*task); err != nil {
				return nil, novelWorkspaceError(err)
			}
			current, err := s.repo.NovelCandidate(projectID, chapterID, candidates[i].ID)
			if err != nil {
				return nil, novelWorkspaceError(err)
			}
			candidates[i] = *current
		}
		projectNovelCandidate(&candidates[i], task)
	}
	versions, err := s.repo.ListNovelVersions(projectID, chapterID)
	if err != nil {
		return nil, err
	}
	rows, err := s.repo.ListNovelChapterBatches(projectID, chapterID)
	if err != nil {
		return nil, err
	}
	batches := make([]NovelChapterBatchSummary, 0, len(rows))
	for _, row := range rows {
		batches = append(batches, projectNovelChapterBatch(row, candidates))
	}
	return &NovelChapterWorkspace{Chapter: chapter, Candidates: candidates, Versions: versions, Batches: batches}, nil
}

func newNovelChapterCandidate(chapter *model.NovelChapter, req GenerateNovelChapterRequest, hash, modelLabel string, task *model.Task, material *novelChapterWritingMaterial) (*model.NovelChapterCandidate, error) {
	candidate := &model.NovelChapterCandidate{ID: newID(), ProjectID: chapter.ProjectID, ChapterID: chapter.ID, TaskID: task.ID, RequestID: req.RequestID, RequestHash: hash, BaseRevision: chapter.Revision, Revision: 1, Status: "generating", ModelLabel: modelLabel, Operation: material.Operation, Refinement: material.Refinement}
	candidate.ReferenceSources = novelLearningSources(material.References)
	candidate.StorySources = novelStorySources(material.References)
	var auditRef *model.NovelAuditRef
	if candidate.Operation != nil {
		auditRef = candidate.Operation.AuditRef
	}
	if err := setNovelTaskContextSources(task, candidate.ReferenceSources, candidate.StorySources, auditRef); err != nil {
		return nil, err
	}
	if candidate.ModelLabel == "" {
		candidate.ModelLabel = task.Model
	}
	return candidate, nil
}

// Run once under the project lock, before either one candidate or a batch is written.
func validateNovelChapterAdmission(repo *repository.Repository, userID, projectID, chapterID string, req GenerateNovelChapterRequest, material *novelChapterWritingMaterial, candidate *model.NovelChapterCandidate) error {
	current, err := repo.GetNovelChapterByID(projectID, chapterID)
	if err != nil {
		return err
	}
	if current.Revision != req.Revision {
		return novelRevisionConflict()
	}
	if candidate.Refinement != nil {
		refinement, err := resolveNovelChapterRefinement(repo, current, req)
		if err != nil {
			return err
		}
		if novelReferenceHash(refinement) != novelReferenceHash(candidate.Refinement) {
			return novelRevisionConflict()
		}
	}
	for _, reference := range material.References {
		if reference.Kind == "audit" {
			report, err := repo.NovelAuditReport(projectID, reference.ID)
			if err != nil {
				return err
			}
			if report.Revision != reference.Revision {
				return novelAuditConflict("审校问题的处理记录已变化，请重新预览后生成")
			}
		}
		if reference.Kind != "planning" {
			continue
		}
		node, err := repo.NovelPlanNode(projectID, reference.ID)
		if err != nil {
			return err
		}
		if node.Revision != reference.Revision {
			return novelPlanConflict("引用的规划已修改，请重新预览后生成")
		}
	}
	if err := validateNovelLearningSnapshot(repo, projectID, candidate.ReferenceSources); err != nil {
		return err
	}
	if err := validateNovelStorySnapshot(repo, projectID, current, candidate.StorySources); err != nil {
		return err
	}
	if _, _, err := resolveNovelAuditWritingIssue(repo, projectID, current, candidate.Operation); err != nil {
		return err
	}
	active, err := novelChapterHasActiveTask(repo, userID, current)
	if err != nil {
		return err
	}
	if active {
		return BadAuthRequest("该章节的任务尚未结束，请等待完成或停止生成")
	}
	return nil
}

// Both the editor and Agent commit through this admission boundary. The caller
// holds the project lock and owns the transaction (including any Agent checkpoint).
func commitNovelChapterGeneration(repo *repository.Repository, userID, projectID, chapterID string, req GenerateNovelChapterRequest, material *novelChapterWritingMaterial, candidate *model.NovelChapterCandidate, task *model.Task, order *model.BillingOrder, policy RuntimePolicySetting) error {
	if err := validateNovelChapterAdmission(repo, userID, projectID, chapterID, req, material, candidate); err != nil {
		return err
	}
	if err := createTaskWithStorageQuotaRepository(repo, task, order, policy); err != nil {
		return err
	}
	if err := repo.CreateNovelCandidate(candidate); err != nil {
		return err
	}
	if err := repo.BindNovelChapterTask(chapterID, task.ID, req.Revision); err != nil {
		return err
	}
	return repo.SetNovelProjectWriting(projectID)
}

func (s *Service) GenerateNovelChapter(userID, projectID, chapterID string, req GenerateNovelChapterRequest) (*NovelGenerationResponse, error) {
	project, err := s.ownedNovelProject(userID, projectID)
	if err != nil {
		return nil, err
	}
	if req.Revision < 1 || strings.TrimSpace(req.RequestID) == "" || len(req.RequestID) > 128 {
		return nil, BadAuthRequest("请提供有效的章节版本和生成请求标识")
	}
	encoded, err := json.Marshal(struct {
		ChapterID string
		Request   GenerateNovelChapterRequest
	}{chapterID, req})
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(encoded)
	hash := hex.EncodeToString(digest[:])
	req.RequestID = strings.TrimSpace(req.RequestID)
	replay := func(repo *repository.Repository) (*NovelGenerationResponse, error) {
		candidate, err := repo.NovelCandidateByRequest(projectID, req.RequestID)
		if err != nil {
			return nil, err
		}
		if candidate.ChapterID != chapterID || candidate.RequestHash != hash {
			return nil, BadAuthRequest("生成请求标识已用于其他内容，请创建新的请求")
		}
		task, err := repo.TaskForUser(userID, candidate.TaskID)
		if err != nil {
			return nil, novelWorkspaceError(err)
		}
		projectNovelCandidate(candidate, task)
		return &NovelGenerationResponse{Candidate: candidate, Task: taskForOutput(*task)}, nil
	}
	if response, err := replay(s.repo); err == nil {
		return response, nil
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	chapter, err := s.repo.GetNovelChapterByID(projectID, chapterID)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if chapter.Revision != req.Revision {
		return nil, novelRevisionConflict()
	}
	if chapter.TaskID != "" && chapter.Status == "generating" {
		task, err := s.repo.TaskForUser(userID, chapter.TaskID)
		if err != nil {
			return nil, novelWorkspaceError(err)
		}
		if task.Status == model.TaskStatusSucceeded {
			if err := s.HandleTaskCompletion(*task); err != nil {
				return nil, novelWorkspaceError(err)
			}
		}
	}
	var settings NovelSettings
	if err := json.Unmarshal([]byte(project.SettingsJSON), &settings); err != nil {
		return nil, err
	}
	if req.Model != nil {
		settings.Model = *req.Model
	}
	config := req.Config
	if config == nil && req.Model == nil && chapter.TaskID != "" {
		config, err = s.novelTaskConfig(userID, projectID, chapter.TaskID)
		if err != nil {
			return nil, err
		}
	}
	if err := s.validateNovelModel(userID, settings.Model, config); err != nil {
		return nil, err
	}
	material, err := s.prepareNovelChapterWritingMaterial(project, chapter, settings, req)
	if err != nil {
		return nil, err
	}
	task, order, err := s.prepareNovelWritingTask(project, chapter, settings, config, material.Prompt, material.Operation, req.BudgetMicrocredits)
	if err != nil {
		return nil, err
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	candidate, err := newNovelChapterCandidate(chapter, req, hash, settings.Model.Label, task, material)
	if err != nil {
		return nil, err
	}
	var response *NovelGenerationResponse
	created := false
	s.storageMu.Lock()
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		if existing, err := replay(repo); err == nil {
			response = existing
			return nil
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err := commitNovelChapterGeneration(repo, userID, projectID, chapterID, req, material, candidate, task, order, policy); err != nil {
			return err
		}
		response = &NovelGenerationResponse{Candidate: candidate, Task: taskForOutput(*task)}
		created = true
		return nil
	})
	s.storageMu.Unlock()
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if created {
		s.recordActivity(userID, "task", 1)
		_ = s.log(userID, task.ID, "info", "小说候选任务已进入队列", "")
		s.wakeTaskDispatcher()
	}
	return response, nil
}

func (s *Service) SaveNovelCandidate(userID, projectID, chapterID, candidateID string, req SaveNovelCandidateRequest) (*model.NovelChapterCandidate, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	if req.Revision < 1 {
		return nil, BadAuthRequest("请提供候选版本号")
	}
	if err := validateNovelChapterText("", "", req.Content); err != nil {
		return nil, err
	}
	var candidate *model.NovelChapterCandidate
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		var err error
		candidate, err = repo.NovelCandidate(projectID, chapterID, candidateID)
		if err != nil {
			return err
		}
		if candidate.Revision != req.Revision {
			return novelRevisionConflict()
		}
		if candidate.Status != "ready" {
			return BadAuthRequest("只有待采用的候选可以编辑")
		}
		candidate.Content, candidate.WordCount = req.Content, utf8.RuneCountInString(req.Content)
		return repo.UpdateNovelCandidate(candidate, req.Revision, "ready")
	})
	return candidate, novelWorkspaceError(err)
}

func (s *Service) AdoptNovelCandidate(userID, projectID, chapterID, candidateID string, req AdoptNovelCandidateRequest) (*NovelCandidateAdoption, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	if req.Revision < 1 || req.ChapterRevision < 1 {
		return nil, BadAuthRequest("请提供章节和候选版本号")
	}
	result := &NovelCandidateAdoption{}
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		chapter, err := repo.GetNovelChapterByID(projectID, chapterID)
		if err != nil {
			return err
		}
		candidate, err := repo.NovelCandidate(projectID, chapterID, candidateID)
		if err != nil {
			return err
		}
		result.Chapter, result.Candidate = chapter, candidate
		// A retried adoption acknowledges its original result without overwriting
		// edits saved after that adoption.
		if candidate.Status == "adopted" {
			return nil
		}
		if candidate.Revision != req.Revision || chapter.Revision != req.ChapterRevision {
			return novelRevisionConflict()
		}
		if candidate.Status != "ready" || strings.TrimSpace(candidate.Content) == "" {
			return BadAuthRequest("只能采用已有正文的待采用候选")
		}
		mode := "replace_chapter"
		if candidate.Operation != nil {
			mode = candidate.Operation.ApplicationMode
		}
		if candidate.BaseRevision != chapter.Revision && (mode != "replace_chapter" || !req.AcceptStale) {
			message := "候选生成后章节已修改，请重新选择范围并生成候选"
			if mode == "replace_chapter" {
				message = "候选生成后正文已修改，请核对后确认覆盖"
			}
			return &AppError{Status: 409, Code: 409, Reason: "novel_revision_conflict", Message: message}
		}
		if _, _, err := resolveNovelAuditWritingIssue(repo, projectID, chapter, candidate.Operation); err != nil {
			return err
		}
		version := novelVersion(chapter, "adopt")
		if err := applyNovelWritingCandidate(chapter, candidate); err != nil {
			return err
		}
		if err := repo.SaveNovelChapterRevision(chapter, req.ChapterRevision, version); err != nil {
			return err
		}
		candidate.Status, candidate.AdoptedRevision = "adopted", chapter.Revision
		return repo.UpdateNovelCandidate(candidate, req.Revision, "ready")
	})
	return result, novelWorkspaceError(err)
}

func (s *Service) DiscardNovelCandidate(userID, projectID, chapterID, candidateID string, req NovelRevisionRequest) (*model.NovelChapterCandidate, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	if req.Revision < 1 {
		return nil, BadAuthRequest("请提供候选版本号")
	}
	var candidate *model.NovelChapterCandidate
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		var err error
		candidate, err = repo.NovelCandidate(projectID, chapterID, candidateID)
		if err != nil {
			return err
		}
		if candidate.Status == "discarded" {
			return nil
		}
		if candidate.Revision != req.Revision {
			return novelRevisionConflict()
		}
		if candidate.Status == "adopted" {
			return BadAuthRequest("已采用的候选不能丢弃")
		}
		task, err := novelRecordTask(repo, userID, candidate.TaskID)
		if err != nil {
			return err
		}
		if novelTaskActive(task) {
			return BadAuthRequest("请先停止生成并等待任务结束，再丢弃候选")
		}
		previousStatus := candidate.Status
		candidate.Status = "discarded"
		return repo.UpdateNovelCandidate(candidate, req.Revision, previousStatus)
	})
	return candidate, novelWorkspaceError(err)
}

func (s *Service) RestoreNovelChapterVersion(userID, projectID, chapterID, versionID string, req NovelRevisionRequest) (*model.NovelChapter, error) {
	if _, err := s.ownedNovelProject(userID, projectID); err != nil {
		return nil, err
	}
	if req.Revision < 1 {
		return nil, BadAuthRequest("请提供章节版本号")
	}
	var chapter *model.NovelChapter
	err := s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(userID, projectID); err != nil {
			return err
		}
		var err error
		chapter, err = repo.GetNovelChapterByID(projectID, chapterID)
		if err != nil {
			return err
		}
		if chapter.Revision != req.Revision {
			return novelRevisionConflict()
		}
		version, err := repo.NovelVersion(projectID, chapterID, versionID)
		if err != nil {
			return err
		}
		before := novelVersion(chapter, "restore")
		chapter.Title, chapter.Outline, chapter.Content = version.Title, version.Outline, version.Content
		chapter.Summary, chapter.SummaryRevision = version.Summary, 0
		if version.SummaryRevision == version.Revision {
			chapter.SummaryRevision = req.Revision + 1
		}
		chapter.WordCount, chapter.Status = version.WordCount, novelManuscriptStatus(version.Content)
		return repo.SaveNovelChapterRevision(chapter, req.Revision, before)
	})
	return chapter, novelWorkspaceError(err)
}

func novelProjectPrompt(project *model.NovelProject, chapter *model.NovelChapter) string {
	return fmt.Sprintf("## 小说基本信息\n\n名称：%s\n题材：%s\n简介：%s\n\n## 当前章节\n\n标题：%s\n纲要：%s\n\n当前已保存正文（以本轮创作为目标改写或续写，输出完整章节候选）：\n%s\n\n", project.Name, project.Genre, project.Synopsis, chapter.Title, chapter.Outline, chapter.Content)
}
