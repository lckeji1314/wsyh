package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type GenerateNovelPlanBatchRequest struct {
	Revision           int64                     `json:"revision"`
	RequestID          string                    `json:"requestId"`
	Models             []NovelBatchModel         `json:"models"`
	Scope              []string                  `json:"scope"`
	UseDraftRefs       []model.NovelPlanDraftRef `json:"useDraftRefs"`
	MaxOutputTokens    int                       `json:"maxOutputTokens"`
	BudgetMicrocredits int64                     `json:"budgetMicrocredits"`
}

type NovelPlanBatchPreview struct {
	*NovelWritingPreview
	Models    []NovelBatchModelEstimate `json:"models"`
	TaskCount int                       `json:"taskCount"`
}

type NovelPlanBatchSummary struct {
	model.NovelPlanBatch
	Status         string `json:"status"`
	ActiveCount    int    `json:"activeCount"`
	CompletedCount int    `json:"completedCount"`
	FailedCount    int    `json:"failedCount"`
	CancelledCount int    `json:"cancelledCount"`
}

type NovelPlanBatchResponse struct {
	Batch      NovelPlanBatchSummary      `json:"batch"`
	Candidates []model.NovelPlanCandidate `json:"candidates"`
	Tasks      []*model.Task              `json:"tasks"`
}

func projectNovelPlanBatch(batch model.NovelPlanBatch, candidates []model.NovelPlanCandidate) NovelPlanBatchSummary {
	summary := NovelPlanBatchSummary{NovelPlanBatch: batch}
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
			continue
		case model.TaskStatusCancelled:
			summary.CancelledCount++
			continue
		case model.TaskStatusSucceeded:
			if candidate.Error != "" {
				summary.FailedCount++
				continue
			}
		default:
			summary.ActiveCount++
			continue
		}
		switch candidate.Status {
		case "ready", "adopted", "discarded":
			summary.CompletedCount++
		case "failed", "invalid":
			summary.FailedCount++
		case "cancelled":
			summary.CancelledCount++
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

func (s *Service) prepareNovelPlanBatch(project *model.NovelProject, node *model.NovelPlanNode, req GenerateNovelPlanBatchRequest) (*NovelPlanBatchPreview, []*novelPlanPreparation, error) {
	if req.Revision < 1 || req.Revision != node.Revision {
		return nil, nil, novelRevisionConflict()
	}
	if err := validateNovelBatchModels(req.Models, req.BudgetMicrocredits); err != nil {
		return nil, nil, err
	}
	var settings NovelSettings
	if err := json.Unmarshal([]byte(project.SettingsJSON), &settings); err != nil {
		return nil, nil, err
	}
	input := GenerateNovelPlanRequest{Revision: req.Revision, Scope: req.Scope, UseDraftRefs: req.UseDraftRefs, MaxOutputTokens: req.MaxOutputTokens}
	// Build author inputs and references once. Each provider sees this exact
	// material even if a source changes while the models are being prepared.
	material, err := s.prepareNovelPlanMaterial(project, node, settings, input)
	if err != nil {
		return nil, nil, err
	}
	preview := &NovelPlanBatchPreview{NovelWritingPreview: novelPlanMaterialPreview(material), TaskCount: len(req.Models)}
	prepared := make([]*novelPlanPreparation, 0, len(req.Models))
	tasks := make([]novelBatchTask, 0, len(req.Models))
	for _, selected := range req.Models {
		choice := selected.Model
		settings.Model = choice
		if err := s.validateNovelModel(project.UserID, choice, selected.Config); err != nil {
			return nil, nil, err
		}
		input.Model, input.Config = &choice, selected.Config
		item, err := s.prepareNovelPlanTask(project, node, settings, input, material)
		if err != nil {
			return nil, nil, err
		}
		tasks = append(tasks, novelBatchTask{Task: item.Task, Order: item.Order})
		prepared = append(prepared, item)
	}
	preview.Models, err = priceNovelBatch(req.Models, tasks, preview.NovelWritingPreview, req.BudgetMicrocredits)
	if err != nil {
		return nil, nil, err
	}
	return preview, prepared, nil
}

func (s *Service) PreviewNovelPlanBatch(userID, projectID, nodeID string, req GenerateNovelPlanBatchRequest) (*NovelPlanBatchPreview, error) {
	project, err := s.ownedNovelProject(userID, projectID)
	if err != nil {
		return nil, err
	}
	node, err := s.repo.NovelPlanNode(projectID, nodeID)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	if req.BudgetMicrocredits < 0 {
		return nil, BadAuthRequest("积分预算不能为负数")
	}
	req.BudgetMicrocredits = 0
	preview, _, err := s.prepareNovelPlanBatch(project, node, req)
	return preview, err
}

func (s *Service) GenerateNovelPlanBatch(userID, projectID, nodeID string, req GenerateNovelPlanBatchRequest) (*NovelPlanBatchResponse, error) {
	project, err := s.ownedNovelProject(userID, projectID)
	if err != nil {
		return nil, err
	}
	if req.Revision < 1 || strings.TrimSpace(req.RequestID) == "" || len(req.RequestID) > 128 {
		return nil, BadAuthRequest("请提供有效的规划版本和批次请求标识")
	}
	encoded, err := json.Marshal(struct {
		NodeID  string
		Request GenerateNovelPlanBatchRequest
	}{nodeID, req})
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(encoded)
	hash := hex.EncodeToString(digest[:])
	req.RequestID = strings.TrimSpace(req.RequestID)
	replay := func(repo *repository.Repository) (*NovelPlanBatchResponse, error) {
		batch, err := repo.NovelPlanBatchByRequest(projectID, req.RequestID)
		if err != nil {
			return nil, err
		}
		if batch.NodeID != nodeID || batch.RequestHash != hash {
			return nil, BadAuthRequest("此批次请求标识已用于其他内容，请创建新的请求")
		}
		candidates, err := repo.NovelPlanBatchCandidates(projectID, nodeID, batch.ID)
		if err != nil {
			return nil, err
		}
		if len(candidates) != batch.CandidateCount {
			return nil, novelPlanConflict("批次候选记录不完整，请核对已有任务")
		}
		tasks := make([]*model.Task, 0, len(candidates))
		for i := range candidates {
			if candidates[i].BatchIndex != i {
				return nil, novelPlanConflict("批次候选顺序不完整，请核对已有任务")
			}
			task, err := repo.TaskForUser(userID, candidates[i].TaskID)
			if err != nil {
				return nil, novelWorkspaceError(err)
			}
			if task.ProjectID != projectID {
				return nil, BadAuthRequest("规划任务归属不一致")
			}
			projectNovelPlanCandidate(&candidates[i], task)
			tasks = append(tasks, taskForOutput(*task))
		}
		return &NovelPlanBatchResponse{Batch: projectNovelPlanBatch(*batch, candidates), Candidates: candidates, Tasks: tasks}, nil
	}
	if existing, err := replay(s.repo); err == nil {
		return existing, nil
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	node, err := s.repo.NovelPlanNode(projectID, nodeID)
	if err != nil {
		return nil, novelWorkspaceError(err)
	}
	preview, prepared, err := s.prepareNovelPlanBatch(project, node, req)
	if err != nil {
		return nil, err
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	batch := &model.NovelPlanBatch{ID: newID(), ProjectID: projectID, NodeID: nodeID, RequestID: req.RequestID, RequestHash: hash, BaseRevision: node.Revision, CandidateCount: len(prepared), BudgetMicrocredits: req.BudgetMicrocredits, EstimatedMicrocredits: preview.EstimatedMicrocredits}
	input := GenerateNovelPlanRequest{Revision: req.Revision, Scope: req.Scope, UseDraftRefs: req.UseDraftRefs, MaxOutputTokens: req.MaxOutputTokens}
	candidates := make([]model.NovelPlanCandidate, 0, len(prepared))
	for i, item := range prepared {
		// Child keys are server-generated, independent of both public request
		// namespaces. Only the batch receipt handles complete-request retries.
		input.RequestID = newID()
		candidate := newNovelPlanCandidate(projectID, node, input, hash, item)
		candidate.BatchID, candidate.BatchIndex, candidate.ModelLabel = batch.ID, i, preview.Models[i].ModelLabel
		candidates = append(candidates, *candidate)
	}
	var response *NovelPlanBatchResponse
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
		if err := validateNovelPlanAdmission(repo, userID, projectID, nodeID, input, &candidates[0]); err != nil {
			return err
		}
		if err := repo.CreateNovelPlanBatch(batch); err != nil {
			return err
		}
		tasks := make([]*model.Task, 0, len(prepared))
		for i, item := range prepared {
			if err := createTaskWithStorageQuotaRepository(repo, item.Task, item.Order, policy); err != nil {
				return err
			}
			if err := repo.CreateNovelPlanCandidate(&candidates[i]); err != nil {
				return err
			}
			projectNovelPlanCandidate(&candidates[i], item.Task)
			tasks = append(tasks, taskForOutput(*item.Task))
		}
		response = &NovelPlanBatchResponse{Batch: projectNovelPlanBatch(*batch, candidates), Candidates: candidates, Tasks: tasks}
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
			_ = s.log(userID, item.Task.ID, "info", "小说规划批次候选已进入队列", "")
		}
		s.wakeTaskDispatcher()
	}
	return response, nil
}
