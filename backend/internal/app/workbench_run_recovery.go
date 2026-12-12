package app

import (
	"context"
	"encoding/json"
	"errors"
	"gorm.io/gorm"
	"io"
	"log/slog"
	"strings"
	"time"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func (s *Service) StartWorkbenchRunRecovery() {
	s.runWorkerLoop(func(ctx context.Context) {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			if err := s.recoverWorkbenchRunSteps(ctx); err != nil && ctx.Err() == nil {
				slog.Warn("workbench recovery deferred", "error_type", "persistence_error")
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	})
}
func (s *Service) recoverWorkbenchRunSteps(ctx context.Context) error {
	steps, err := s.repo.SubmittedWorkbenchRunSteps(100)
	if err != nil {
		return err
	}
	var failures []error
	for _, step := range steps {
		if err := ctx.Err(); err != nil {
			return err
		}
		if step.Kind == "agent" {
			if err := s.StartApprovedWorkbenchAgentStep(step.UserID, step.RunID, step.ID); err != nil {
				failures = append(failures, err)
			}
			continue
		}
		if err := s.reconcileWorkbenchRunStep(ctx, step); err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}

func (s *Service) reconcileWorkbenchRunStep(ctx context.Context, step model.WorkbenchRunStep) error {
	task, err := s.repo.TaskForUser(step.UserID, step.TaskID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return s.repo.MutateWorkbenchRun(step.UserID, step.RunID, 0, func(current *model.WorkbenchRun, repo *repository.Repository) error {
			fresh, e := repo.WorkbenchRunStep(step.UserID, step.RunID, step.ID)
			if e != nil {
				return e
			}
			if fresh.Status != "submitted" {
				return nil
			}
			fresh.Status, fresh.Error = "failed", "任务记录不存在，未自动重复生成"
			if e := repo.SaveWorkbenchRunStep(fresh); e != nil {
				return e
			}
			return refreshWorkbenchStatus(repo, current)
		})
	}
	if err != nil {
		return err
	}
	if task.Status != model.TaskStatusSucceeded && task.Status != model.TaskStatusFailed && task.Status != model.TaskStatusCancelled {
		// Touch active steps so a long-running first page cannot starve later completions.
		return s.repo.WithContext(ctx).TouchSubmittedWorkbenchRunStep(step.ID, step.TaskID)
	}
	run, err := s.repo.WorkbenchRun(step.UserID, step.RunID)
	if err != nil {
		return err
	}
	result := map[string]any{"taskId": task.ID, "status": task.Status}
	status := string(task.Status)
	message := ""
	var plan *WorkbenchRunPlan
	if task.Status == model.TaskStatusSucceeded {
		if step.Kind == "analysis" {
			var output struct {
				Text string `json:"text"`
			}
			_ = json.Unmarshal([]byte(task.ResultJSON), &output)
			text := strings.TrimSpace(output.Text)
			if strings.HasPrefix(text, "```json") {
				text = strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(text, "```json"), "```"))
			} else if strings.HasPrefix(text, "```") {
				text = strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(text, "```"), "```"))
			}
			var proposal WorkbenchRunPlan
			decoder := json.NewDecoder(strings.NewReader(text))
			decoder.DisallowUnknownFields()
			if len(text) > 128000 || decoder.Decode(&proposal) != nil || decoder.Decode(new(any)) != io.EOF {
				status = "failed"
				message = "分析结果不符合镜头方案结构，请重新分析"
			} else if err := validateWorkbenchRunPlan(s.repo, step.UserID, run, proposal, true); err != nil {
				status = "failed"
				message = err.Error()
			} else {
				plan = &proposal
				result["plan"] = proposal
			}
		} else {
			resourceID, kind := taskOutputResource(task.ResultJSON, task.Type)
			if step.Kind == "render" {
				var rendered struct {
					ResourceID  string `json:"resourceId"`
					SubtitleSRT string `json:"subtitleSrt"`
				}
				if json.Unmarshal([]byte(task.ResultJSON), &rendered) == nil {
					resourceID, kind = rendered.ResourceID, "video"
					if rendered.SubtitleSRT != "" {
						result["subtitleSrt"] = rendered.SubtitleSRT
					}
				}
			}
			if resourceID != "" {
				resource, e := s.repo.ResourceForUser(step.UserID, resourceID)
				if e != nil && !errors.Is(e, gorm.ErrRecordNotFound) {
					return e
				}
				if e == nil && resource.Status == model.ResourceStatusReady && resource.Kind == kind && (step.Kind == kind || step.Kind == "render" && kind == "video") {
					result["resourceId"] = resource.ID
					result["mediaKind"] = kind
					result["durationMs"] = resource.DurationMs
					result["mimeType"] = resource.MimeType
				} else {
					status = "failed"
					message = "任务结果资源尚未保存，请在任务中心重试保存"
				}
			} else {
				status = "failed"
				message = "任务未返回可用媒体资源"
			}
		}
	} else {
		message = userFacingTaskError(task.Error)
		if task.Status == model.TaskStatusFailed && task.MediaRecoveryJSON != "" {
			status = "save_failed"
			message = "作品已生成但保存失败。重试保存会沿用原任务，不会重新生成。"
		}
	}
	encoded, _ := json.Marshal(result)
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	return s.repo.WithContext(ctx).MutateWorkbenchRun(step.UserID, step.RunID, 0, func(current *model.WorkbenchRun, repo *repository.Repository) error {
		fresh, e := repo.WorkbenchRunStep(step.UserID, step.RunID, step.ID)
		if e != nil {
			return e
		}
		if fresh.Status != "submitted" || fresh.TaskID != task.ID {
			return nil
		}
		if status == "save_failed" {
			// A manual retry may already have replaced the failed checkpoint.
			latest, err := repo.TaskForUser(step.UserID, step.TaskID)
			if err != nil {
				return err
			}
			if latest.Status != task.Status || latest.MediaRecoveryJSON != task.MediaRecoveryJSON {
				return nil
			}
		}
		delta := int64(len(encoded) - len(fresh.ResultJSON))
		if plan != nil {
			raw, _ := json.Marshal(plan)
			delta += int64(len(raw) - len(current.PlanJSON))
		}
		if e = s.validateWorkbenchRunStorage(repo, step.UserID, delta, 0); e != nil {
			return e
		}
		fresh.Status, fresh.ResultJSON, fresh.Error, fresh.UpdatedAt = status, string(encoded), message, time.Now()
		if e = repo.SaveWorkbenchRunStep(fresh); e != nil {
			return e
		}
		if plan != nil && current.PlanVersion == step.PlanVersion && current.Status != "cancelled" {
			encodedPlan, _ := json.Marshal(plan)
			current.PlanJSON = string(encodedPlan)
			current.PlanVersion++
			current.ApprovedPlanVersion = 0
			current.Status = "planning"
			if e = repo.InvalidateWorkbenchRunPrepared(current.ID); e != nil {
				return e
			}
		}
		if status == "succeeded" && (step.Kind == "video" || step.Kind == "audio") {
			if e = repo.InvalidateWorkbenchRunRenders(current.ID); e != nil {
				return e
			}
		}
		return refreshWorkbenchStatus(repo, current)
	})
}
