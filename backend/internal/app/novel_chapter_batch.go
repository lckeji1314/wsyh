package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type GenerateNovelChapterBatchRequest struct {
	Revision           int64                        `json:"revision"`
	RequestID          string                       `json:"requestId"`
	Models             []NovelBatchModel            `json:"models"`
	Operation          *model.NovelWritingOperation `json:"operation"`
	BudgetMicrocredits int64                        `json:"budgetMicrocredits"`
}

type NovelChapterBatchPreview struct {
	*NovelWritingPreview
	Models    []NovelBatchModelEstimate `json:"models"`
	TaskCount int                       `json:"taskCount"`
}

type NovelChapterBatchSummary struct {
	model.NovelChapterBatch
	Status         string `json:"status"`
	ActiveCount    int    `json:"activeCount"`
	CompletedCount int    `json:"completedCount"`
	FailedCount    int    `json:"failedCount"`
	CancelledCount int    `json:"cancelledCount"`
}

type NovelChapterBatchResponse struct {
	Batch      NovelChapterBatchSummary      `json:"batch"`
	Candidates []model.NovelChapterCandidate `json:"candidates"`
	Tasks      []*model.Task                 `json:"tasks"`
}

func projectNovelChapterBatch(batch model.NovelChapterBatch, candidates []model.NovelChapterCandidate) NovelChapterBatchSummary {
	summary := NovelChapterBatchSummary{NovelChapterBatch: batch}
	for _, candidate := range candidates {
		if candidate.BatchID != batch.ID {
			continue
		}
		if candidate.ProviderCancelStatus == string(model.ProviderCancelStatusRequested) {
			summary.ActiveCount++
			continue
		}
		switch model.TaskStatus(candidate.TaskStatus) {
		case model.TaskStatusFailed:
			summary.FailedCount++
		case model.TaskStatusCancelled:
			summary.CancelledCount++
		case model.TaskStatusSucceeded:
			if candidate.Status == "ready" || candidate.Status == "adopted" || candidate.Status == "discarded" {
				summary.CompletedCount++
			} else {
				summary.ActiveCount++
			}
		default:
			summary.ActiveCount++
		}
	}
	switch {
	case summary.ActiveCount > 0:
		summary.Status = "running"
	case summary.CompletedCount == batch.CandidateCount:
		summary.Status = "completed"
	case summary.CompletedCount > 0:
		summary.Status = "partial"
	case summary.CancelledCount == batch.CandidateCount:
		summary.Status = "cancelled"
	default:
		summary.Status = "failed"
	}
	return summary
}

func (s *Service) prepareNovelChapterBatch(project *model.NovelProject, chapter *model.NovelChapter, req GenerateNovelChapterBatchRequest) (*NovelChapterBatchPreview, *novelChapterWritingMaterial, []novelBatchTask, error) {
	if req.Revision < 1 || req.Revision != chapter.Revision {
		return nil, nil, nil, novelRevisionConflict()
	}
	if err := validateNovelBatchModels(req.Models, req.BudgetMicrocredits); err != nil {
		return nil, nil, nil, err
	}
	op := req.Operation
	if op == nil || op.Kind != "generate" || op.ApplicationMode != "replace_chapter" || op.Selection != nil || op.AuditRef != nil {
		return nil, nil, nil, BadAuthRequest("多模型批次仅支持整章创作，不能包含选区、审校或候选细化")
	}
	var settings NovelSettings
	if err := json.Unmarshal([]byte(project.SettingsJSON), &settings); err != nil {
		return nil, nil, nil, err
	}
	// Read chapter, planning and reference material once for the entire batch.
	// This request deliberately cannot carry a source candidate.
	material, err := s.prepareNovelChapterWritingMaterial(project, chapter, settings, GenerateNovelChapterRequest{Revision: req.Revision, Operation: op})
	if err != nil {
		return nil, nil, nil, err
	}
	preview := &NovelChapterBatchPreview{NovelWritingPreview: &NovelWritingPreview{Prompt: material.Prompt, References: material.References, InputCharacters: utf8.RuneCountInString(material.Prompt), BillingMode: "none"}, TaskCount: len(req.Models)}
	tasks := make([]novelBatchTask, 0, len(req.Models))
	for _, selected := range req.Models {
		settings.Model = selected.Model
		if err := s.validateNovelModel(project.UserID, selected.Model, selected.Config); err != nil {
			return nil, nil, nil, err
		}
		task, order, err := s.prepareNovelWritingTask(project, chapter, settings, selected.Config, material.Prompt, material.Operation, 0)
		if err != nil {
			return nil, nil, nil, err
		}
		tasks = append(tasks, novelBatchTask{Task: task, Order: order})
	}
	preview.Models, err = priceNovelBatch(req.Models, tasks, preview.NovelWritingPreview, req.BudgetMicrocredits)
	if err != nil {
		return nil, nil, nil, err
	}
	return preview, material, tasks, nil
}

func (s *Service) PreviewNovelChapterBatch(userID, projectID, chapterID string, req GenerateNovelChapterBatchRequest) (*NovelChapterBatchPreview, error) {
	project, err := s.ownedNovelProject(userID, projectID)
	if err != nil {
		return nil, err
	}
	chapter, err := s.repo.GetNovelChapterByID(projectID, chapterID)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if req.BudgetMicrocredits < 0 {
		return nil, BadAuthRequest("积分预算不能为负数")
	}
	req.BudgetMicrocredits = 0
	preview, _, _, err := s.prepareNovelChapterBatch(project, chapter, req)
	return preview, err
}

func (s *Service) GenerateNovelChapterBatch(userID, projectID, chapterID string, req GenerateNovelChapterBatchRequest) (*NovelChapterBatchResponse, error) {
	project, err := s.ownedNovelProject(userID, projectID)
	if err != nil {
		return nil, err
	}
	if req.Revision < 1 || strings.TrimSpace(req.RequestID) == "" || len(req.RequestID) > 128 {
		return nil, BadAuthRequest("请提供有效的章节版本和批次请求标识")
	}
	encoded, err := json.Marshal(struct {
		ChapterID string
		Request   GenerateNovelChapterBatchRequest
	}{chapterID, req})
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(encoded)
	hash := hex.EncodeToString(digest[:])
	req.RequestID = strings.TrimSpace(req.RequestID)
	replay := func(repo *repository.Repository) (*NovelChapterBatchResponse, error) {
		batch, err := repo.NovelChapterBatchByRequest(projectID, req.RequestID)
		if err != nil {
			return nil, err
		}
		if batch.ChapterID != chapterID || batch.RequestHash != hash {
			return nil, BadAuthRequest("此批次请求标识已用于其他内容，请创建新的请求")
		}
		candidates, err := repo.NovelChapterBatchCandidates(projectID, chapterID, batch.ID)
		if err != nil {
			return nil, err
		}
		if len(candidates) != batch.CandidateCount {
			return nil, novelRevisionConflict()
		}
		tasks := make([]*model.Task, 0, len(candidates))
		for i := range candidates {
			if candidates[i].BatchIndex != i {
				return nil, novelRevisionConflict()
			}
			task, err := repo.TaskForUser(userID, candidates[i].TaskID)
			if err != nil {
				return nil, novelWorkspaceError(err)
			}
			if task.ProjectID != projectID {
				return nil, BadAuthRequest("小说任务归属不一致")
			}
			projectNovelCandidate(&candidates[i], task)
			tasks = append(tasks, taskForOutput(*task))
		}
		return &NovelChapterBatchResponse{Batch: projectNovelChapterBatch(*batch, candidates), Candidates: candidates, Tasks: tasks}, nil
	}
	if existing, err := replay(s.repo); err == nil {
		return existing, nil
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	chapter, err := s.repo.GetNovelChapterByID(projectID, chapterID)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	preview, material, prepared, err := s.prepareNovelChapterBatch(project, chapter, req)
	if err != nil {
		return nil, err
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	batch := &model.NovelChapterBatch{ID: newID(), ProjectID: projectID, ChapterID: chapterID, RequestID: req.RequestID, RequestHash: hash, BaseRevision: chapter.Revision, CandidateCount: len(prepared), BudgetMicrocredits: req.BudgetMicrocredits, EstimatedMicrocredits: preview.EstimatedMicrocredits}
	input := GenerateNovelChapterRequest{Revision: req.Revision, Operation: material.Operation}
	candidates := make([]model.NovelChapterCandidate, 0, len(prepared))
	for i, item := range prepared {
		input.RequestID = newID()
		candidate, err := newNovelChapterCandidate(chapter, input, hash, preview.Models[i].ModelLabel, item.Task, material)
		if err != nil {
			return nil, err
		}
		candidate.BatchID, candidate.BatchIndex = batch.ID, i
		candidates = append(candidates, *candidate)
	}
	var response *NovelChapterBatchResponse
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
		if err := validateNovelChapterAdmission(repo, userID, projectID, chapterID, input, material, &candidates[0]); err != nil {
			return err
		}
		if err := repo.CreateNovelChapterBatch(batch); err != nil {
			return err
		}
		tasks := make([]*model.Task, 0, len(prepared))
		for i, item := range prepared {
			if err := createTaskWithStorageQuotaRepository(repo, item.Task, item.Order, policy); err != nil {
				return err
			}
			if err := repo.CreateNovelCandidate(&candidates[i]); err != nil {
				return err
			}
			projectNovelCandidate(&candidates[i], item.Task)
			tasks = append(tasks, taskForOutput(*item.Task))
		}
		// The legacy single-task pointer is a stable configuration fallback only;
		// admission and progress inspect all associated candidate tasks.
		if err := repo.BindNovelChapterTask(chapterID, prepared[0].Task.ID, req.Revision); err != nil {
			return err
		}
		if err := repo.SetNovelProjectWriting(projectID); err != nil {
			return err
		}
		response = &NovelChapterBatchResponse{Batch: projectNovelChapterBatch(*batch, candidates), Candidates: candidates, Tasks: tasks}
		created = true
		return nil
	})
	s.storageMu.Unlock()
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if created {
		for _, item := range prepared {
			s.recordActivity(userID, "task", 1)
			_ = s.log(userID, item.Task.ID, "info", "小说整章批次候选已进入队列", "")
		}
		s.wakeTaskDispatcher()
	}
	return response, nil
}
