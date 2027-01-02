package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

type DramaRewriteStep struct {
	Model DramaModelChoice `json:"model"`
	Skill *DramaSkillRef   `json:"skill,omitempty"`
}

type RewriteDramaEpisodeRequest struct {
	Scope    string            `json:"scope"`
	Revision *int64            `json:"revision"`
	Script   *DramaRewriteStep `json:"script,omitempty"`
	Prompt   *DramaRewriteStep `json:"prompt"`
}

type dramaRewriteSteps struct {
	Script         *DramaRewriteStep        `json:"script,omitempty"`
	Prompt         *DramaRewriteStep        `json:"prompt"`
	Previous       *dramaStoryboardState    `json:"previous,omitempty"`
	Candidate      *dramaPreparedStoryboard `json:"candidate,omitempty"`
	runWhilePaused bool
}

// 只记录需要恢复的集状态。原镜头、剧情段和已排队的任务在采用前仍是原记录。
type dramaStoryboardState struct {
	Stage    string `json:"stage"`
	Approved bool   `json:"approved"`
	Review   bool   `json:"review"`
	Error    string `json:"error,omitempty"`
}

func (state *dramaStoryboardState) restore(repo *repository.Repository, episode *model.DramaEpisode) error {
	applied, err := repo.UpdateDramaEpisodeIfRevision(episode.ID, episode.Revision, map[string]any{
		"revision": episode.Revision + 1, "stage": state.Stage, "approved": state.Approved, "rewrite_review_required": state.Review, "error": state.Error,
	})
	if err == nil && !applied {
		return repository.ErrDramaJobChanged
	}
	return err
}

// 候选等待期间，其他集可能已新建设定。保留原文中的名称，采用时按最新档案重新关联。
type dramaShotAssetNames struct {
	Scene      string                 `json:"scene,omitempty"`
	Characters []string               `json:"characters,omitempty"`
	Props      []string               `json:"props,omitempty"`
	Looks      production.LookChoices `json:"looks,omitempty"`
}

// 仅存在于分镜作业的内部载荷，详情只公开镜头和总时长。采用或放弃后清掉候选内容。
type dramaPreparedStoryboard struct {
	DramaStoryboardCandidate
	Created           []model.DramaCast        `json:"-"`
	Assets            []dramaShotAssetNames    `json:"assets"`
	Hints             []production.ScriptCast  `json:"hints,omitempty"`
	Segments          []production.Segment     `json:"segments"`
	Warnings          []string                 `json:"warnings,omitempty"`
	Info              production.ScriptEpisode `json:"info"`
	Locked            bool                     `json:"locked,omitempty"`
	SourceFormat      string                   `json:"sourceFormat"`
	NovelDialogueMode string                   `json:"novelDialogueMode,omitempty"`
}

func (s *Service) prepareDramaRewriteSteps(userID string, req RewriteDramaEpisodeRequest) (*dramaRewriteSteps, error) {
	if req.Revision == nil || *req.Revision < 0 {
		return nil, BadAuthRequest("需要本集当前版本")
	}
	if req.Scope != "prompts" && req.Scope != "storyboard_and_prompts" {
		return nil, BadAuthRequest("未知的本集重写范围")
	}
	if req.Prompt == nil || (req.Scope == "storyboard_and_prompts") != (req.Script != nil) {
		return nil, BadAuthRequest("请为所选范围的每个文字步骤指定模型")
	}
	steps := &dramaRewriteSteps{Script: req.Script, Prompt: req.Prompt}
	for _, step := range []*DramaRewriteStep{steps.Script, steps.Prompt} {
		if step == nil {
			continue
		}
		choice := step.Model
		if choice.Empty() || (choice.LogicalModelID != "" && (choice.ModelKey != "" || choice.ChannelID != "")) {
			return nil, BadAuthRequest("请选择一个平台文本模型或系统渠道文本模型")
		}
		option, err := s.lookupDramaModelOption(userID, "text", choice)
		if err != nil {
			return nil, err
		}
		step.Model = option.Choice
		if step.Skill != nil && strings.TrimSpace(step.Skill.SkillID) == "" {
			return nil, BadAuthRequest("请选择有效的写作技能或使用内置写法")
		}
		step.Skill = normalizedDramaSkillRef(step.Skill)
		if err := s.validateDramaWritingSkill(userID, step.Skill, "本集重写"); err != nil {
			return nil, err
		}
	}
	return steps, nil
}

func (s *Service) RewriteDramaEpisode(userID, projectID, episodeID string, req RewriteDramaEpisodeRequest) (DramaEpisodeDetail, error) {
	project, row, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	episode, err := s.repo.DramaEpisode(project.ID, episodeID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	if episode.Passthrough {
		return DramaEpisodeDetail{}, BadAuthRequest("本集已锁定原分镜，可编辑镜头或从原文重新导入")
	}
	steps, err := s.prepareDramaRewriteSteps(userID, req)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	return s.beginDramaEpisodeRewrite(project, row, episode, *req.Revision, steps)
}

func (s *Service) beginDramaEpisodeRewrite(project *model.Project, row *model.DramaProduction, episode *model.DramaEpisode, revision int64, steps *dramaRewriteSteps) (DramaEpisodeDetail, error) {
	if exhausted, err := s.dramaBudgetExhausted(row); err != nil {
		return DramaEpisodeDetail{}, err
	} else if exhausted && (steps.Candidate == nil || !steps.Candidate.Locked) {
		return DramaEpisodeDetail{}, BadAuthRequest("已达到制作预算，请先提高预算")
	}
	release, err := s.lockDramaSchedule(project.ID)
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	defer release()
	err = s.repo.WithDramaEpisodeRevision(project.ID, episode.ID, revision, func(repo *repository.Repository) error {
		status, err := repo.DramaProductionStatusForUpdate(project.ID)
		if err != nil {
			return err
		}
		if status == model.DramaStatusDraft {
			return BadAuthRequest("请先开始制作")
		}
		current, err := repo.DramaEpisode(project.ID, episode.ID)
		if err != nil {
			return err
		}
		pending, err := repo.PendingDramaShotEpisodes(project.ID)
		if err != nil {
			return err
		}
		if pending[current.ID] {
			return NewAppError(409, "有镜头正在等待删除，请先撤销或等待删除完成")
		}
		if current.RewriteReviewRequired && current.Stage == model.DramaEpisodeScript {
			latest, err := repo.LatestDramaJob(project.ID, model.DramaJobScript, current.ID)
			if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
			if latest != nil {
				previous, err := storyboardRewrite(current, latest)
				if err != nil {
					return err
				}
				if previous != nil {
					if previous.Candidate != nil {
						return BadAuthRequest("请先对比并处理本集已有的新分镜")
					}
					steps.Previous = previous.Previous
				}
			}
		}
		episode = current
		compare := steps.Script != nil && episode.ShotCount > 0
		steps.runWhilePaused = status == model.DramaStatusPaused || status == model.DramaStatusCompleted
		if err := prepareEpisodeRewriteQueue(repo, episode, steps.runWhilePaused, compare); err != nil {
			return err
		}
		segments, err := repo.DramaSegments(episode.ID)
		if err != nil {
			return err
		}
		if !steps.runWhilePaused && episode.Stage == model.DramaEpisodeScript && episode.Error == "" && !episode.RewriteReviewRequired {
			return dramaEpisodeRewriteBusy()
		}
		for _, segment := range segments {
			for _, slot := range []string{segment.PromptStatus, segment.VideoStatus} {
				if slot == model.DramaMediaRunning || (slot == model.DramaMediaQueued && !steps.runWhilePaused) {
					return dramaEpisodeRewriteBusy()
				}
			}
		}
		fields := map[string]any{"stage": model.DramaEpisodePrompts, "approved": false, "rewrite_review_required": true, "error": ""}
		if steps.Script != nil {
			if len(decodeStringList(episode.ChapterIDsJSON)) == 0 {
				return BadAuthRequest("本集没有可重新拆镜的原文")
			}
			if compare && steps.Previous == nil {
				steps.Previous = &dramaStoryboardState{Stage: episode.Stage, Approved: episode.Approved, Review: episode.RewriteReviewRequired, Error: episode.Error}
				if episode.Stage == model.DramaEpisodeScript {
					steps.Previous = &dramaStoryboardState{Stage: model.DramaEpisodePrompts, Review: true}
				}
			}
			fields["stage"] = model.DramaEpisodeScript
			job := episodeRewriteJob(episode, model.DramaJobScript, "", revision+1, steps, episodePriority(dramaRankScript, episode.Number), fmt.Sprintf("第 %d 集 重新设计分镜", episode.Number))
			if steps.Candidate != nil {
				job.Status, job.FinishedAt, job.Label = model.DramaJobSucceeded, &job.CreatedAt, fmt.Sprintf("第 %d 集 原文分镜导入", episode.Number)
			}
			if err := repo.CreateDramaJobs([]model.DramaJob{job}); err != nil {
				return err
			}
		} else {
			if len(segments) == 0 {
				return BadAuthRequest("请先完成本集分镜")
			}
			if err := repo.CaptureDramaStoryboardRevision(project.ID, episode.ID, "重写提示词前"); err != nil {
				return err
			}
			if err := queueEpisodeRewritePrompts(repo, episode, segments, steps); err != nil {
				return err
			}
			fields["final_stale"] = episode.FinalResourceID != ""
		}
		return repo.UpdateDramaEpisodeUser(episode.ID, fields)
	})
	if errors.Is(err, repository.ErrDramaEpisodeRevisionConflict) {
		return DramaEpisodeDetail{}, &AppError{Status: 409, Code: 409, Reason: "drama_episode_revision_conflict", Message: "本集已变化，请刷新后重新发起"}
	}
	if err != nil {
		return DramaEpisodeDetail{}, err
	}
	s.wakeDramaScheduler()
	return s.DramaEpisodeDetail(project.UserID, project.ID, episode.ID)
}

func dramaEpisodeRewriteBusy() error {
	return &AppError{Status: 409, Code: 409, Reason: "drama_episode_busy", Message: "本集已有作业排队或运行，请在结束后重写"}
}

func requireDramaStoryboardDecision(episode *model.DramaEpisode) error {
	// 失败稿没有待选新分镜，允许沿用旧稿并补写提示词。
	if episode.RewriteReviewRequired && episode.Stage == model.DramaEpisodeScript && episode.Error == "" {
		return NewAppError(409, "本集正在改编或等待选稿，请先采用新分镜或保留原稿，再编辑当前分镜")
	}
	return nil
}

func (s *Service) checkDramaShotEditable(shot *model.DramaShot) error {
	episode, err := s.repo.DramaEpisode(shot.ProjectID, shot.EpisodeID)
	if err != nil {
		return err
	}
	return requireDramaStoryboardDecision(episode)
}

func prepareEpisodeRewriteQueue(repo *repository.Repository, episode *model.DramaEpisode, held, keepQueued bool) error {
	jobs, err := repo.ActiveDramaEpisodeJobs(episode.ProjectID, episode.ID, -1)
	if err != nil {
		return err
	}
	for index := range jobs {
		job := &jobs[index]
		if !held || job.Status != model.DramaJobQueued || job.TaskID != "" || job.RunWhilePaused {
			return dramaEpisodeRewriteBusy()
		}
		switch job.Kind {
		case model.DramaJobScript, model.DramaJobSegmentPrompt:
			var payload dramaRevisionPayload
			if job.PayloadJSON != "" {
				if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
					return err
				}
			}
			if payload.Rewrite != nil {
				return dramaEpisodeRewriteBusy()
			}
		case model.DramaJobSegmentVideo, model.DramaJobRender, model.DramaJobCompose:
		default:
			continue
		}
		if keepQueued {
			if job.Kind == model.DramaJobScript {
				return dramaEpisodeRewriteBusy()
			}
			continue
		}
		now := time.Now()
		job.Status, job.FinishedAt = model.DramaJobCanceled, &now
		if err := repo.BindDramaJobTask(job, model.DramaJobQueued, ""); err != nil {
			if errors.Is(err, repository.ErrDramaJobChanged) {
				return dramaEpisodeRewriteBusy()
			}
			return err
		}
	}
	return nil
}

func storyboardRewrite(episode *model.DramaEpisode, job *model.DramaJob) (*dramaRewriteSteps, error) {
	if episode.Stage != model.DramaEpisodeScript || !episode.RewriteReviewRequired || job.PayloadJSON == "" {
		return nil, nil
	}
	var payload dramaRevisionPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return nil, err
	}
	if payload.Revision != episode.Revision || payload.Rewrite == nil || payload.Rewrite.Script == nil {
		return nil, nil
	}
	return payload.Rewrite, nil
}

func (s *Service) decideDramaStoryboard(project *model.Project, row *model.DramaProduction, episode *model.DramaEpisode, revision int64, accept bool) error {
	release, err := s.lockDramaSchedule(project.ID)
	if err != nil {
		return err
	}
	defer release()
	err = s.repo.WithDramaEpisodeRevision(project.ID, episode.ID, revision, func(repo *repository.Repository) error {
		current, err := repo.DramaEpisode(project.ID, episode.ID)
		if err != nil {
			return err
		}
		job, err := repo.LatestDramaJob(project.ID, model.DramaJobScript, current.ID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return repository.ErrDramaEpisodeRevisionConflict
		}
		if err != nil {
			return err
		}
		steps, err := storyboardRewrite(current, job)
		if err != nil {
			return err
		}
		if steps == nil || steps.Previous == nil {
			return repository.ErrDramaEpisodeRevisionConflict
		}
		if (steps.Candidate == nil || job.Status != model.DramaJobSucceeded) && (accept || job.Status != model.DramaJobFailed) {
			return repository.ErrDramaEpisodeRevisionConflict
		}
		if accept {
			unchanged, err := repo.DramaChaptersUnchangedSince(project.ID, decodeStringList(current.ChapterIDsJSON), job.CreatedAt)
			if err != nil {
				return err
			}
			board := steps.Candidate
			if !unchanged || board.SourceFormat != current.SourceFormat || board.Locked != current.Passthrough {
				return NewAppError(409, "原文或素材类型已变化，请保留原分镜后重新改编")
			}
			status, err := repo.DramaProductionStatusForUpdate(project.ID)
			if err != nil {
				return err
			}
			steps.runWhilePaused = status == model.DramaStatusPaused || status == model.DramaStatusCompleted
			if err := prepareEpisodeRewriteQueue(repo, current, true, false); err != nil {
				return err
			}
			run := dramaRun{s: s, project: project, production: row, settings: parseDramaSettings(row.SettingsJSON)}
			board.Created, err = run.bindStoryboardAssets(repo, current, board.Shots, board.Assets, board.Hints)
			if err != nil {
				return err
			}
			if err := run.storeDramaStoryboard(repo, current, board, steps); err != nil {
				return err
			}
		} else if err := steps.Previous.restore(repo, current); err != nil {
			return err
		}
		steps.Candidate, steps.Previous = nil, nil
		encoded, err := json.Marshal(dramaRevisionPayload{Revision: revision, Rewrite: steps})
		if err != nil {
			return err
		}
		job.PayloadJSON = string(encoded)
		return repo.BindDramaJobTask(job, job.Status, job.TaskID)
	})
	if errors.Is(err, repository.ErrDramaEpisodeRevisionConflict) || errors.Is(err, repository.ErrDramaJobChanged) {
		return NewAppError(409, "分镜已变化，请刷新后重新对比")
	}
	return err
}

func videoStatusAfterEpisodeRewrite(segment model.DramaSegment) string {
	if segment.VideoResourceID != "" {
		return model.DramaMediaStale
	}
	return ""
}

func (s *Service) approveEpisodeRewrite(episode *model.DramaEpisode, req ApproveDramaEpisodeRequest) error {
	revision := episode.Revision
	if episode.HistoryMediaHeld && req.Revision == nil {
		return BadAuthRequest("请提供恢复稿的当前版本")
	}
	if req.Revision != nil {
		revision = *req.Revision
	}
	err := s.repo.WithDramaEpisodeRevision(episode.ProjectID, episode.ID, revision, func(repo *repository.Repository) error {
		current, err := repo.DramaEpisode(episode.ProjectID, episode.ID)
		if err != nil {
			return err
		}
		if !current.RewriteReviewRequired && (!current.HistoryMediaHeld || current.Approved) {
			return repository.ErrDramaEpisodeRevisionConflict
		}
		if req.UseExistingPrompts {
			if err := requireFailedStoryboardRewrite(repo, current); err != nil {
				return err
			}
		} else if current.Stage != model.DramaEpisodeReview && current.Stage != model.DramaEpisodePrompts {
			return BadAuthRequest("本集文字重写完成后才能确认")
		}
		segments, err := repo.DramaSegments(current.ID)
		if err != nil {
			return err
		}
		if len(segments) == 0 {
			return BadAuthRequest("本集尚无视频提示词")
		}
		for _, segment := range segments {
			if !dramaPromptReady(segment) {
				return BadAuthRequest("请先完成并核对全部剧情段提示词")
			}
			if !current.HistoryMediaHeld && !req.UseExistingPrompts && segment.VideoStatus == model.DramaMediaStale {
				if err := repo.UpdateDramaSegmentFields(segment.ID, map[string]any{"video_status": "", "video_error": ""}); err != nil {
					return err
				}
			}
		}
		// 历史稿确认只保存审阅结果。视频和参考图由用户另外指定要生成的段。
		if current.HistoryMediaHeld || req.UseExistingPrompts {
			return repo.UpdateDramaEpisodeUser(current.ID, map[string]any{"approved": true, "rewrite_review_required": false, "stage": model.DramaEpisodeReview, "error": ""})
		}
		if err := repo.UpdateDramaEpisodeUser(current.ID, map[string]any{"approved": true, "rewrite_review_required": false, "media_released": true, "stage": model.DramaEpisodeVideo}); err != nil {
			return err
		}
		return s.releaseDramaEpisodes(repo, current.ProjectID, []string{current.ID})
	})
	if errors.Is(err, repository.ErrDramaEpisodeRevisionConflict) {
		return NewAppError(409, "本集已变化，请刷新后重新确认")
	}
	return err
}

func requireFailedStoryboardRewrite(repo *repository.Repository, episode *model.DramaEpisode) error {
	unavailable := BadAuthRequest("只有分镜重写失败且保留原稿时才能沿用现有提示词")
	if episode.Stage != model.DramaEpisodeScript || episode.ShotCount == 0 {
		return unavailable
	}
	job, err := repo.LatestDramaJob(episode.ProjectID, model.DramaJobScript, episode.ID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return unavailable
	}
	if err != nil {
		return err
	}
	if job.Status != model.DramaJobFailed || job.PayloadJSON == "" {
		return unavailable
	}
	var payload dramaRevisionPayload
	if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
		return err
	}
	if payload.Rewrite == nil || payload.Rewrite.Script == nil {
		return unavailable
	}
	jobs, err := repo.ActiveDramaEpisodeJobs(episode.ProjectID, episode.ID, -1)
	if err != nil {
		return err
	}
	for _, active := range jobs {
		if active.Kind == model.DramaJobScript || active.Kind == model.DramaJobSegmentPrompt {
			return BadAuthRequest("请等待本集文字作业结束后再确认")
		}
	}
	return nil
}

func episodeRewriteJob(episode *model.DramaEpisode, kind, segmentID string, revision int64, steps *dramaRewriteSteps, priority int, label string) model.DramaJob {
	payload, _ := json.Marshal(dramaRevisionPayload{Revision: revision, Rewrite: steps})
	now := time.Now()
	return model.DramaJob{ID: newID(), ProjectID: episode.ProjectID, EpisodeID: episode.ID, Kind: kind, ShotID: segmentID, Status: model.DramaJobQueued, RunWhilePaused: steps.runWhilePaused, PayloadJSON: string(payload), Label: label, Priority: priority, CreatedAt: now, UpdatedAt: now}
}

func queueEpisodeRewritePrompts(repo *repository.Repository, episode *model.DramaEpisode, segments []model.DramaSegment, steps *dramaRewriteSteps) error {
	jobs := make([]model.DramaJob, 0, len(segments))
	promptSteps := &dramaRewriteSteps{Prompt: steps.Prompt, runWhilePaused: steps.runWhilePaused}
	for _, segment := range segments {
		fields := map[string]any{
			"prompt_status": model.DramaMediaQueued, "prompt_error": "", "revision": segment.Revision + 1,
			"video_status": videoStatusAfterEpisodeRewrite(segment), "video_error": "",
		}
		applied, err := repo.UpdateDramaSegmentRevision(segment.ID, segment.Revision, fields)
		if err != nil {
			return err
		}
		if !applied {
			return repository.ErrDramaEpisodeRevisionConflict
		}
		jobs = append(jobs, episodeRewriteJob(episode, model.DramaJobSegmentPrompt, segment.ID, segment.Revision+1, promptSteps, segmentPriority(dramaRankPrompt, episode.Number, segment.SegmentIndex), fmt.Sprintf("第 %d 集第 %d 段 重写视频提示词", episode.Number, segment.SegmentIndex+1)))
	}
	return repo.CreateDramaJobs(jobs)
}

func retryEpisodeRewriteJobs(repo *repository.Repository, projectID string, replayEpisodes []string, heldSegments ...string) error {
	jobs, err := repo.FailedDramaRewriteTextJobs(projectID)
	if err != nil {
		return err
	}
	for _, job := range jobs {
		if job.Kind == model.DramaJobScript && slices.Contains(replayEpisodes, job.EpisodeID) {
			continue
		}
		if job.Kind == model.DramaJobSegmentPrompt && slices.Contains(heldSegments, job.ShotID) {
			continue
		}
		if job.PayloadJSON == "" {
			continue
		}
		var payload dramaRevisionPayload
		if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil {
			return err
		}
		if payload.Rewrite == nil {
			continue
		}
		if job.Kind == model.DramaJobScript {
			episode, err := repo.DramaEpisode(projectID, job.EpisodeID)
			if err != nil {
				return err
			}
			if episode.Revision != payload.Revision || episode.Stage != model.DramaEpisodeScript || episode.Error == "" {
				continue
			}
		} else {
			segment, err := repo.DramaSegment(projectID, job.ShotID)
			if errors.Is(err, gorm.ErrRecordNotFound) {
				continue
			}
			if err != nil {
				return err
			}
			if segment.Revision != payload.Revision || segment.PromptStatus != model.DramaMediaFailed {
				continue
			}
		}
		previousTaskID := job.TaskID
		reuse := false
		if job.TaskID != "" {
			task, err := repo.Task(job.TaskID)
			if err != nil {
				return err
			}
			reuse = task.Status == model.TaskStatusSucceeded
		}
		job.Status, job.Error, job.FinishedAt = model.DramaJobRunning, "", nil
		promptStatus := model.DramaMediaRunning
		if !reuse {
			job.TaskID, job.Status, job.StartedAt, job.Attempt = "", model.DramaJobQueued, nil, 0
			promptStatus = model.DramaMediaQueued
		}
		var applied bool
		if job.Kind == model.DramaJobScript {
			applied, err = repo.UpdateDramaEpisodeIfRevision(job.EpisodeID, payload.Revision, map[string]any{"error": ""})
		} else {
			applied, err = repo.UpdateDramaSegmentRevision(job.ShotID, payload.Revision, map[string]any{"prompt_status": promptStatus, "prompt_error": ""})
		}
		if err != nil {
			return err
		}
		if !applied {
			return repository.ErrDramaEpisodeRevisionConflict
		}
		if err := repo.BindDramaJobTask(&job, model.DramaJobFailed, previousTaskID); err != nil {
			return err
		}
	}
	return nil
}
