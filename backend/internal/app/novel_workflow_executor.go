package app

import (
	"context"
	"errors"
	"log/slog"
	"reflect"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func (s *Service) startNovelWorkflowWorker() {
	s.runWorkerLoop(func(ctx context.Context) {
		ticker := time.NewTicker(3 * time.Second)
		defer ticker.Stop()
		cursor := ""
		for {
			rows, err := s.repo.ActiveNovelWorkflows(cursor, 20)
			if err == nil {
				if len(rows) == 0 {
					cursor = ""
				}
				for _, row := range rows {
					if ctx.Err() != nil {
						return
					}
					cursor = row.ID
					if err := s.advanceNovelWorkflow(row.UserID, row.ProjectID, row.ID); err != nil && !errors.Is(err, repository.ErrCreationConflict) {
						slog.Warn("novel workflow transition failed", "id", row.ID, "error", err)
					}
				}
			} else {
				slog.Warn("novel workflow recovery failed", "error", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	})
}

func novelWorkflowBlock(row *model.NovelWorkflow, reason, message string) {
	row.Status, row.Reason, row.Message = "blocked", reason, message
}

func (s *Service) mutateNovelWorkflow(row *model.NovelWorkflow, fn func(*repository.Repository, *model.NovelWorkflow) error) error {
	return s.repo.Transaction(func(repo *repository.Repository) error {
		if err := repo.LockNovelProject(row.UserID, row.ProjectID); err != nil {
			return err
		}
		current, err := repo.NovelWorkflow(row.UserID, row.ProjectID, row.ID)
		if err != nil {
			return err
		}
		if current.Revision != row.Revision {
			return repository.ErrCreationConflict
		}
		before := *current
		before.ChapterIDs = append([]string(nil), current.ChapterIDs...)
		before.ChapterRevisions = make(map[string]int64, len(current.ChapterRevisions))
		for id, revision := range current.ChapterRevisions {
			before.ChapterRevisions[id] = revision
		}
		before.ChapterNumbers = make(map[string]int, len(current.ChapterNumbers))
		for id, number := range current.ChapterNumbers {
			before.ChapterNumbers[id] = number
		}
		if err := fn(repo, current); err != nil {
			return err
		}
		if reflect.DeepEqual(*current, before) {
			return nil
		}
		return repo.SaveNovelWorkflow(current, row.Revision)
	})
}

// One transition, with all external preparation outside the database transaction.
func (s *Service) advanceNovelWorkflow(userID, projectID, id string) error {
	row, err := s.repo.NovelWorkflow(userID, projectID, id)
	if err != nil {
		return err
	}
	if row.CurrentTaskID != "" {
		return s.finishNovelWorkflowTask(row)
	}
	if row.Status != "running" && row.Status != "waiting_author" {
		return nil
	}
	if row.PauseRequested {
		return s.mutateNovelWorkflow(row, func(_ *repository.Repository, current *model.NovelWorkflow) error {
			current.Status, current.Reason, current.Message = "paused", "user_pause", "流程已暂停"
			return nil
		})
	}
	if err := validateNovelWorkflowChapterOrder(s.repo, row); err != nil {
		return s.blockNovelWorkflowError(row, err)
	}
	if row.Phase == "adopt" || row.Phase == "review_story" || row.Phase == "next_chapter" {
		return s.advanceNovelWorkflowAuthorGate(row)
	}
	p, err := s.prepareNovelWorkflowStep(row)
	if err != nil {
		return s.blockNovelWorkflowError(row, err)
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return err
	}
	s.storageMu.Lock()
	err = s.mutateNovelWorkflow(row, func(repo *repository.Repository, current *model.NovelWorkflow) error {
		if current.Status != "running" || current.CurrentTaskID != "" || current.PauseRequested {
			return repository.ErrCreationConflict
		}
		if err := s.validateNovelWorkflowPreparation(repo, current, p); err != nil {
			return err
		}
		return p.commit(repo, current, policy)
	})
	s.storageMu.Unlock()
	if err != nil {
		if errors.Is(err, repository.ErrCreationConflict) {
			return err
		}
		return s.blockNovelWorkflowError(row, err)
	}
	s.recordActivity(userID, "task", 1)
	s.wakeTaskDispatcher()
	return nil
}

func (s *Service) blockNovelWorkflowError(row *model.NovelWorkflow, cause error) error {
	var appErr *AppError
	if !errors.As(cause, &appErr) {
		return cause
	}
	reason := "source_changed"
	switch appErr.Reason {
	case "model_changed", "budget_exceeded", "billing_pending", "audit_review":
		reason = string(appErr.Reason)
	case "novel_budget_exceeded":
		reason = "budget_exceeded"
	case "invalid_model_selection", "novel_budget_unavailable":
		reason = "model_changed"
	}
	return s.mutateNovelWorkflow(row, func(_ *repository.Repository, current *model.NovelWorkflow) error {
		novelWorkflowBlock(current, reason, appErr.Message)
		return nil
	})
}

func (s *Service) finishNovelWorkflowTask(row *model.NovelWorkflow) error {
	task, err := s.repo.TaskForUser(row.UserID, row.CurrentTaskID)
	if err != nil {
		return err
	}
	if task.ProjectID != row.ProjectID {
		return BadAuthRequest("流程任务归属不一致")
	}
	if novelTaskActive(task) {
		if row.Status == "cancelled" {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_, err = s.CancelTask(ctx, row.UserID, task.ID)
			return err
		}
		return nil
	}
	if task.Status == model.TaskStatusSucceeded {
		if err := s.HandleTaskCompletion(*task); err != nil {
			return err
		}
	} else {
		switch row.Phase {
		case "audit":
			err = s.syncNovelAuditTask(row.UserID, task.ID, false)
		case "extract_story":
			err = s.syncNovelStoryTask(row.UserID, task.ID, false)
		}
		if err != nil {
			return err
		}
	}
	return s.mutateNovelWorkflow(row, func(repo *repository.Repository, current *model.NovelWorkflow) error {
		if current.CurrentTaskID != task.ID {
			return repository.ErrCreationConflict
		}
		stored, err := repo.TaskForUser(row.UserID, task.ID)
		if err != nil {
			return err
		}
		if novelTaskActive(stored) {
			return repository.ErrCreationConflict
		}
		status := "failed"
		authorCandidateStatus := ""
		message := "任务未成功完成，请明确重试后再继续"
		if stored.Status == model.TaskStatusCancelled {
			status = "cancelled"
		}
		if stored.Status == model.TaskStatusSucceeded {
			switch current.Phase {
			case "generate":
				item, err := repo.NovelCandidateByTask(task.ID)
				if err != nil {
					return err
				}
				status = item.Status
				if status == "adopted" || status == "discarded" {
					authorCandidateStatus, status = status, "ready"
				}
			case "audit":
				item, err := repo.NovelAuditReportByTask(task.ID)
				if err != nil {
					return err
				}
				status = item.Status
			case "extract_story":
				item, err := repo.NovelStoryAnalysisByTask(task.ID)
				if err != nil {
					return err
				}
				status = item.Status
			}
		}
		if status == "ready" {
			message = ""
		}
		if err := repo.FinishNovelWorkflowStep(current.ID, task.ID, status, message); err != nil {
			return err
		}
		current.CurrentTaskID = ""
		if current.Status == "cancelled" {
			return nil
		}
		if authorCandidateStatus != "" {
			if authorCandidateStatus == "adopted" {
				current.Phase = "audit"
				novelWorkflowBlock(current, "source_changed", "候选已在流程审校前采用，请明确改用当前正式正文后继续审校")
			} else {
				novelWorkflowBlock(current, "candidate_discarded", "候选已被作者弃用，可明确重新生成或改用当前正式正文")
			}
			return nil
		}
		if status != "ready" {
			novelWorkflowBlock(current, "task_failed", message)
			return nil
		}
		previousPhase := current.Phase
		switch previousPhase {
		case "generate":
			current.Phase = "audit"
		case "audit":
			if current.UseCurrent {
				current.Phase = "extract_story"
			} else {
				current.Phase, current.Status = "adopt", "waiting_author"
			}
			if err := validateNovelWorkflowAuditGate(repo, current); err != nil {
				var detail *AppError
				if !errors.As(err, &detail) {
					return err
				}
				reason := "source_changed"
				if detail.Reason == "audit_review" {
					reason = "audit_review"
				}
				novelWorkflowBlock(current, reason, detail.Message)
				return nil
			}
		case "extract_story":
			current.Phase, current.Status = "review_story", "waiting_author"
		}
		if current.PauseRequested || previousPhase == "generate" && current.StopAfter == "candidate" || previousPhase == "audit" && current.StopAfter == "audit" {
			current.Status, current.Reason, current.Message = "paused", "stop_point", "已到达所选停止点"
			if current.PauseRequested {
				current.Reason, current.Message = "user_pause", "流程已暂停"
			}
		} else if current.Status == "waiting_author" {
			current.Reason = current.Phase
			if current.Phase == "adopt" {
				current.Message = "请检查并采用本章候选，或明确采用已保存正文"
			} else {
				current.Message = "请核对故事记录后继续"
			}
		}
		return nil
	})
}

func (s *Service) advanceNovelWorkflowAuthorGate(row *model.NovelWorkflow) error {
	return s.mutateNovelWorkflow(row, func(repo *repository.Repository, current *model.NovelWorkflow) error {
		chapter, err := repo.GetNovelChapterByID(current.ProjectID, current.ChapterID)
		if err != nil {
			return err
		}
		if current.Phase == "review_story" || current.Phase == "next_chapter" {
			if err := validateNovelWorkflowAuditGate(repo, current); err != nil {
				var detail *AppError
				if !errors.As(err, &detail) {
					return err
				}
				reason := "source_changed"
				if detail.Reason == "audit_review" {
					reason = "audit_review"
				}
				novelWorkflowBlock(current, reason, detail.Message)
				return nil
			}
		}
		switch current.Phase {
		case "adopt":
			candidate, err := repo.NovelCandidate(current.ProjectID, current.ChapterID, current.CandidateID)
			if err != nil {
				return err
			}
			report, err := repo.NovelAuditReport(current.ProjectID, current.ReportID)
			if err != nil {
				return err
			}
			if candidate.Status == "discarded" {
				current.Phase = "generate"
				novelWorkflowBlock(current, "candidate_discarded", "本章候选已弃用，请明确采用当前正文或重新生成")
				return nil
			}
			if candidate.Status != "adopted" {
				return nil
			}
			if err := validateNovelWorkflowAuditGate(repo, current); err != nil {
				var detail *AppError
				if !errors.As(err, &detail) {
					return err
				}
				reason := "source_changed"
				if detail.Reason == "audit_review" {
					reason = "audit_review"
				}
				novelWorkflowBlock(current, reason, detail.Message)
				return nil
			}
			if candidate.AdoptedRevision != chapter.Revision || candidate.Revision != report.SourceCandidateRevision+1 || candidate.Content != chapter.Content || report.SourceContentHash != novelStoryContentHash(chapter.Content) || report.SourceCandidateID != candidate.ID {
				novelWorkflowBlock(current, "source_changed", "采用的正文或候选已变化，请明确采用当前正文并重新审校")
				return nil
			}
			if err := validateNovelAuditSources(repo, report); err != nil {
				novelWorkflowBlock(current, "source_changed", "审校依据已变化，请重新确认采用当前正文")
				return nil
			}
			current.AdoptedRevision, current.Phase, current.Status = chapter.Revision, "extract_story", "running"
		case "review_story":
			analysis, err := repo.NovelStoryAnalysis(current.ProjectID, current.AnalysisID)
			if err != nil {
				return err
			}
			if analysis.SourceContentHash != novelStoryContentHash(chapter.Content) || chapter.Revision != current.AdoptedRevision {
				novelWorkflowBlock(current, "source_changed", "正文已变化，请确认当前正文并重新审校、提取")
				return nil
			}
			if analysis.Status != "ready" || analysis.ReviewedRevision != analysis.Revision {
				return nil
			}
			current.Phase, current.Status = "next_chapter", "running"
			if current.CurrentIndex == len(current.ChapterIDs)-1 {
				current.Status, current.Reason, current.Message = "completed", "", "所选章节流程已完成"
				return nil
			}
			if current.StopAfter == "chapter" {
				current.Status, current.Reason, current.Message = "paused", "stop_point", "本章已完成，继续后进入下一章"
				return nil
			}
		case "next_chapter":
			if err := validateNovelWorkflowStoryGate(repo, current, chapter); err != nil {
				novelWorkflowBlock(current, "source_changed", "前章正文或故事核对状态已变化，请重新核对后继续")
				return nil
			}
			if current.CurrentIndex >= len(current.ChapterIDs)-1 {
				current.Status = "completed"
				return nil
			}
			analysis, err := repo.NovelStoryAnalysis(current.ProjectID, current.AnalysisID)
			if err != nil {
				return err
			}
			current.PreviousStoryRef = &model.NovelStoryRef{AnalysisID: analysis.ID, Revision: analysis.Revision}
			current.CurrentIndex++
			current.ChapterID = current.ChapterIDs[current.CurrentIndex]
			current.Phase, current.Status = "generate", "running"
			current.CandidateID, current.ReportID, current.AnalysisID = "", "", ""
			current.AdoptedRevision, current.UseCurrent = 0, false
			current.AcceptedAuditRevision = 0
		}
		current.Reason, current.Message = "", ""
		return nil
	})
}

func validateNovelWorkflowAuditGate(repo *repository.Repository, row *model.NovelWorkflow) error {
	if row.ReportID == "" {
		return novelWorkflowConflict("audit_review", "缺少本章审校报告")
	}
	report, err := repo.NovelAuditReport(row.ProjectID, row.ReportID)
	if err != nil {
		return err
	}
	if report.Status != "ready" {
		return novelWorkflowConflict("audit_review", "审校报告尚未就绪")
	}
	if err := validateNovelAuditSources(repo, report); err != nil {
		return err
	}
	for _, issue := range report.Issues {
		if issue.Severity == "high" && issue.Status == "open" {
			return novelWorkflowConflict("audit_review", "请先处理高严重度审校问题")
		}
	}
	for _, coverage := range report.Coverage {
		if coverage.Status != "checked" && row.AcceptedAuditRevision != report.Revision {
			return novelWorkflowConflict("audit_review", "请明确确认本次审校的有限覆盖范围")
		}
	}
	return nil
}

func validateNovelWorkflowStoryGate(repo *repository.Repository, row *model.NovelWorkflow, chapter *model.NovelChapter) error {
	analysis, err := repo.NovelStoryAnalysis(row.ProjectID, row.AnalysisID)
	if err != nil {
		return err
	}
	if analysis.Status != "ready" || analysis.ReviewedRevision != analysis.Revision || analysis.SourceContentHash != novelStoryContentHash(chapter.Content) || chapter.Revision != row.AdoptedRevision {
		return novelWorkflowConflict("source_changed", "故事核对或正文版本已变化")
	}
	return nil
}
