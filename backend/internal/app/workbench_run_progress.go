package app

import (
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// Only fields sent to a generator invalidate that generator's output. The
// renderer still checks actual media lengths, including reused narration.
func (plan WorkbenchRunPlan) shotHash(kind string, index int) string {
	shot := plan.Shots[index]
	text := plan.shotText(kind, index)
	switch kind {
	case "image":
		return creationHash([]any{text, append([]string{}, shot.ReferenceResourceIDs...)})
	case "video":
		parts := []any{text, shot.DurationSeconds, append([]string{}, shot.ReferenceResourceIDs...)}
		if shot.VideoReferenceMode != "" {
			parts = append(parts, shot.VideoReferenceMode)
		}
		return creationHash(parts)
	case "audio":
		return creationHash(text)
	}
	return ""
}

type workbenchProgress struct {
	applicable map[string]bool
	adopted    map[string]model.WorkbenchRunStep
	latest     map[string]model.WorkbenchRunStep
	active     bool
}

// Repository order is created_at, id. A quote or failure is never a replacement
// for an adopted result. An explicit choice wins over automatic selection.
func workbenchProgressFor(run WorkbenchRunView, steps []model.WorkbenchRunStep) workbenchProgress {
	p := workbenchProgress{applicable: map[string]bool{}, adopted: map[string]model.WorkbenchRunStep{}, latest: map[string]model.WorkbenchRunStep{}}
	hashes := map[string]string{}
	for index, shot := range run.Plan.Shots {
		hashes["image:"+shot.ID] = run.Plan.shotHash("image", index)
		hashes["video:"+shot.ID] = run.Plan.shotHash("video", index)
		if strings.TrimSpace(shot.Narration) != "" {
			hashes["audio:"+shot.ID] = run.Plan.shotHash("audio", index)
		}
	}
	for _, step := range steps {
		if step.Status == "stale" || step.Kind == "render" {
			continue
		}
		key := step.Kind + ":" + step.ShotID
		renderInput := step.Kind == "video" || step.Kind == "audio"
		if renderInput || step.Kind == "image" {
			if hashes[key] == "" || (step.PlanVersion != run.PlanVersion && hashes[key] != step.ShotHash) {
				continue
			}
		} else if step.PlanVersion != run.PlanVersion {
			continue
		}
		p.applicable[step.ID] = true
		if step.Status == "submitted" {
			p.active = true
		}
		if step.Status != "prepared" {
			p.latest[key] = step
		}
		if renderInput && step.Status == "succeeded" && step.TaskID != "" && (step.Pinned || !p.adopted[key].Pinned) {
			p.adopted[key] = step
		}
	}
	withVoice, silent := p.renderHash(run.Plan, true), p.renderHash(run.Plan, false)
	for _, step := range steps {
		if step.Kind != "render" || step.Status == "stale" || step.PlanVersion != run.PlanVersion || (step.ShotHash != withVoice && step.ShotHash != silent) {
			continue
		}
		p.applicable[step.ID] = true
		if step.Status == "submitted" {
			p.active = true
		}
		if step.Status != "prepared" {
			p.latest["render:"] = step
		}
	}
	return p
}

func (p workbenchProgress) renderHash(plan WorkbenchRunPlan, voice bool) string {
	ids := []string{}
	for _, shot := range plan.Shots {
		ids = append(ids, p.adopted["video:"+shot.ID].ID)
		if voice && strings.TrimSpace(shot.Narration) != "" {
			ids = append(ids, p.adopted["audio:"+shot.ID].ID)
		}
	}
	return creationHash(ids)
}

func refreshWorkbenchStatus(repo *repository.Repository, run *model.WorkbenchRun) error {
	steps, err := repo.WorkbenchRunSteps(run.UserID, run.ID)
	if err != nil {
		return err
	}
	workbenchProgressFor(workbenchRunView(*run), steps).updateStatus(run)
	return nil
}

func (p workbenchProgress) updateStatus(run *model.WorkbenchRun) {
	if run.Status == "cancelled" {
		return
	}
	if p.active {
		run.Status = "running"
		return
	}
	if run.PlanVersion > 0 && run.ApprovedPlanVersion != run.PlanVersion {
		run.Status = "planning"
	} else if run.PlanVersion == 0 {
		run.Status = "draft"
	} else {
		run.Status = "ready"
	}
	if p.latest["agent:"].Status == "succeeded" {
		run.Status = "planning"
	}
	if p.latest["render:"].Status == "succeeded" {
		run.Status = "completed"
		return
	}
	for key, step := range p.latest {
		if (step.Status == "failed" || step.Status == "save_failed" || step.Status == "cancelled") && p.adopted[key].ID == "" {
			run.Status = "needs_attention"
			return
		}
	}
}

func (s *Service) AdoptWorkbenchRunStep(userID, id, stepID string, req WorkbenchRunRevisionRequest) (*WorkbenchRunDetail, error) {
	if req.Revision < 1 {
		return nil, BadAuthRequest("缺少流程版本")
	}
	if _, err := s.authorizeWorkbenchRun(userID, id, true); err != nil {
		return nil, err
	}
	err := s.repo.MutateWorkbenchRun(userID, id, req.Revision, func(run *model.WorkbenchRun, repo *repository.Repository) error {
		if run.Status == "cancelled" || run.PlanVersion < 1 || run.PlanVersion != run.ApprovedPlanVersion {
			return creationConflict("请先确认当前方案")
		}
		steps, err := repo.WorkbenchRunSteps(userID, id)
		if err != nil {
			return err
		}
		view := workbenchRunView(*run)
		p := workbenchProgressFor(view, steps)
		for i, step := range steps {
			if step.ID != stepID || !p.applicable[step.ID] || (step.Kind != "video" && step.Kind != "audio") || step.Status != "succeeded" || step.TaskID == "" {
				continue
			}
			if _, err = workbenchStepResource(repo, userID, step); err != nil {
				return err
			}
			for j := range steps {
				other := &steps[j]
				if other.Kind != step.Kind || other.ShotID != step.ShotID || other.Pinned == (i == j) {
					continue
				}
				other.Pinned = i == j
				if err = repo.SaveWorkbenchRunStep(other); err != nil {
					return err
				}
			}
			workbenchProgressFor(view, steps).updateStatus(run)
			return repo.InvalidateWorkbenchRunRenders(id)
		}
		return creationConflict("该版本不适用于当前镜头")
	})
	if err != nil {
		return nil, creationError(err)
	}
	return s.GetWorkbenchRun(userID, id)
}

func workbenchStepResource(repo *repository.Repository, userID string, step model.WorkbenchRunStep) (*model.Resource, error) {
	task, err := repo.TaskForUser(userID, step.TaskID)
	if err != nil || task.Type != "canvas_"+step.Kind || task.Status != model.TaskStatusSucceeded {
		return nil, BadAuthRequest("镜头任务结果不可用")
	}
	resourceID, kind := taskOutputResource(task.ResultJSON, task.Type)
	if resourceID == "" || kind != step.Kind {
		return nil, BadAuthRequest("镜头尚未保存为可用资源，请先恢复保存")
	}
	resource, err := repo.ResourceForUser(userID, resourceID)
	if err != nil || resource.Status != model.ResourceStatusReady || resource.Kind != kind || resource.DurationMs <= 0 {
		return nil, BadAuthRequest("镜头资源缺失或时长未知，不能合成")
	}
	return resource, nil
}

// Bind a render receipt to the exact ordered inputs, not just a plan version.
func workbenchRenderStepHash(input map[string]any) string {
	metadata, _ := input["metadata"].(map[string]any)
	ids := []string{}
	for _, dep := range creationMaps(metadata["dependencies"]) {
		ids = append(ids, stringValue(dep["stepId"]))
	}
	return creationHash(ids)
}
