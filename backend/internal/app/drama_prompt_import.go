package app

import (
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

type DramaPromptImportRequest struct {
	Revision     *int64                     `json:"revision"`
	Shots        []DramaPromptImportShot    `json:"shots"`
	Segments     []DramaPromptImportSegment `json:"segments"`
	Confirmation string                     `json:"confirmation,omitempty"`
}

type DramaPromptImportShot struct {
	ID                string    `json:"id"`
	ExpectedUpdatedAt time.Time `json:"expectedUpdatedAt"`
	ImagePrompt       *string   `json:"imagePrompt,omitempty"`
	VideoPrompt       *string   `json:"videoPrompt,omitempty"`
}

type DramaPromptImportSegment struct {
	Index            *int   `json:"index"`
	ExpectedRevision *int64 `json:"expectedRevision"`
	VideoPrompt      string `json:"videoPrompt"`
}

type DramaPromptImportResult struct {
	Confirmation string                    `json:"confirmation"`
	Applied      bool                      `json:"applied"`
	Segments     []DramaPromptImportImpact `json:"segments"`
	Warnings     []string                  `json:"warnings"`
}

type DramaPromptImportImpact struct {
	Index       int  `json:"index"`
	Changed     bool `json:"changed"`
	TailChanged bool `json:"tailChanged"`
	HasVideo    bool `json:"hasVideo"`
	Manual      bool `json:"manual"`
}

func (s *Service) ImportDramaPrompts(userID, projectID, episodeID string, req DramaPromptImportRequest) (*DramaPromptImportResult, error) {
	project, row, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	if req.Revision == nil || *req.Revision < 0 || len(req.Shots)+len(req.Segments) == 0 || len(req.Shots) > production.MaxScriptShots || len(req.Segments) > production.MaxScriptShots {
		return nil, BadAuthRequest("请提供当前集版本和有效的提示词变更")
	}
	confirm := req.Confirmation
	req.Confirmation = ""
	result := &DramaPromptImportResult{Warnings: []string{}}
	run := func(repo *repository.Repository) error {
		episode, err := repo.DramaEpisode(project.ID, episodeID)
		if err != nil {
			return dramaLookupError(err)
		}
		if episode.Revision != *req.Revision {
			return repository.ErrDramaEpisodeRevisionConflict
		}
		if err := requireDramaStoryboardDecision(episode); err != nil {
			return err
		}
		if confirm != "" {
			row, err = repo.DramaBillingProductionForUpdate(userID, project.ID)
			if err != nil {
				return dramaLookupError(err)
			}
		}
		settings, err := parseDramaSettingsStrict(row.SettingsJSON)
		if err != nil {
			return err
		}
		shots, segments, err := repo.DramaPromptBoard(episode, confirm != "")
		if err != nil {
			return err
		}
		edits, err := planDramaPromptImport(req, settings, shots, segments, result)
		if err != nil {
			return err
		}
		jobs, err := repo.ActiveDramaEpisodeJobs(project.ID, episodeID, -1)
		if err != nil {
			return err
		}
		for _, job := range jobs {
			if job.Status != model.DramaJobQueued || job.TaskID != "" {
				return dramaEpisodeRewriteBusy()
			}
			switch job.Kind {
			case model.DramaJobSegmentPrompt, model.DramaJobSegmentVideo:
				if edits.Segments[job.ShotID] == nil {
					return dramaEpisodeRewriteBusy()
				}
			case model.DramaJobRender, model.DramaJobCompose:
			default:
				return dramaEpisodeRewriteBusy()
			}
		}
		if len(jobs) > 0 {
			result.Warnings = append(result.Warnings, fmt.Sprintf("本次导入会取消本集 %d 项尚未派发的旧任务。", len(jobs)))
		}
		result.Confirmation = dramaDigest([]any{req, project.ID, episode, row.SettingsJSON, shots, segments, jobs, result.Segments})
		if confirm == "" {
			return nil
		}
		if confirm != result.Confirmation {
			return repository.ErrDramaEpisodeRevisionConflict
		}
		return repo.SaveDramaPromptImport(episode, edits, historyReviewFields(episode))
	}
	if confirm == "" {
		err = run(s.repo)
	} else {
		release, lockErr := s.lockDramaSchedule(project.ID)
		if lockErr != nil {
			return nil, lockErr
		}
		defer release()
		err = s.repo.WithDramaEpisodeRevision(project.ID, episodeID, *req.Revision, run)
	}
	if errors.Is(err, repository.ErrDramaEpisodeRevisionConflict) {
		conflict := NewAppError(409, "本集或导入内容已变化，请重新预览资产包")
		conflict.Reason = ReasonDramaSegmentChanged
		return nil, conflict
	}
	if err != nil {
		return nil, err
	}
	result.Applied = confirm != ""
	return result, nil
}

func planDramaPromptImport(req DramaPromptImportRequest, settings DramaSettings, shots []model.DramaShot, segments []model.DramaSegment, result *DramaPromptImportResult) (repository.DramaPromptEdits, error) {
	edits := repository.DramaPromptEdits{Shots: make(map[string]map[string]any), Segments: make(map[string]map[string]any)}
	byID := make(map[string]model.DramaShot, len(shots))
	first := make(map[int]int)
	for i, shot := range shots {
		if shot.DeleteAfter != nil {
			return edits, NewAppError(409, "有镜头正在等待删除，请先撤销或等待删除完成")
		}
		if shot.SegmentIndex < 0 || shot.SegmentIndex >= len(segments) {
			return edits, repository.ErrDramaEpisodeRevisionConflict
		}
		if _, exists := first[shot.SegmentIndex]; !exists {
			first[shot.SegmentIndex] = i
		}
		byID[shot.ID] = shot
	}
	for _, patch := range req.Shots {
		if patch.ID == "" || patch.ExpectedUpdatedAt.IsZero() || patch.ImagePrompt == nil && patch.VideoPrompt == nil ||
			patch.ImagePrompt != nil && strings.TrimSpace(*patch.ImagePrompt) == "" || patch.VideoPrompt != nil && strings.TrimSpace(*patch.VideoPrompt) == "" {
			return edits, BadAuthRequest("请提供镜头、版本和要导入的非空提示词")
		}
		shot, ok := byID[patch.ID]
		if !ok || !shot.UpdatedAt.Equal(patch.ExpectedUpdatedAt) {
			return edits, repository.ErrDramaEpisodeRevisionConflict
		}
		delete(byID, patch.ID)
		fields, err := applyDramaShotText(&shot, UpdateDramaShotRequest{ImagePrompt: patch.ImagePrompt, VideoPrompt: patch.VideoPrompt})
		if err != nil {
			return edits, err
		}
		if len(fields) > 0 {
			edits.Shots[shot.ID] = fields
			segment := segments[shot.SegmentIndex]
			edits.Segments[segment.ID] = dramaShotPromptEdit(segment, shot, fields, 0, 0, 0)
		}
	}
	seen := map[int]bool{}
	for _, patch := range req.Segments {
		prompt := production.NormalizeReferenceTokens(strings.TrimSpace(patch.VideoPrompt))
		if patch.Index == nil || *patch.Index < 0 || *patch.Index >= len(segments) || seen[*patch.Index] || patch.ExpectedRevision == nil || *patch.ExpectedRevision < 0 || prompt == "" || utf8.RuneCountInString(prompt) > dramaMaxSegmentPromptRunes {
			return edits, BadAuthRequest(fmt.Sprintf("请检查剧情段编号、版本和提示词，段号不能重复，提示词需为 1 到 %d 字", dramaMaxSegmentPromptRunes))
		}
		seen[*patch.Index] = true
		segment := segments[*patch.Index]
		if segment.Revision != *patch.ExpectedRevision {
			return edits, repository.ErrDramaEpisodeRevisionConflict
		}
		if previous, _ := dramaEffectiveSegmentPrompt(segment); previous == prompt && edits.Segments[segment.ID] == nil {
			continue
		}
		if edits.Segments[segment.ID] != nil {
			// 同段镜头已经改写，清空本次导入的手写稿时不能直接恢复旧模型稿。
			segment.PromptStatus = model.DramaMediaStale
		}
		fields := segmentPromptStatusAfterUpdate(segment, prompt, false)
		fields["video_prompt_override"] = prompt
		edits.Segments[segment.ID] = fields
	}
	if len(edits.Segments) == 0 {
		return edits, BadAuthRequest("本集没有可导入的提示词变化")
	}
	previousChanged := false
	for i, segment := range segments {
		start, ok := first[i]
		if !ok || segment.SegmentIndex != i {
			return edits, repository.ErrDramaEpisodeRevisionConflict
		}
		fields := edits.Segments[segment.ID]
		tail := previousChanged && !settings.parallelVideo() && (settings.VideoContinuity != DramaContinuityScene || !dramaSceneCut(shots, start))
		impact := DramaPromptImportImpact{Index: i, Changed: fields != nil, TailChanged: tail, HasVideo: segment.VideoResourceID != "", Manual: segment.VideoPromptOverride != ""}
		result.Segments = append(result.Segments, impact)
		previousChanged = impact.Changed || tail
		if !previousChanged {
			continue
		}
		if segment.PromptStatus == model.DramaMediaRunning || segment.VideoStatus == model.DramaMediaRunning {
			return edits, dramaEpisodeRewriteBusy()
		}
		if fields == nil {
			fields = make(map[string]any)
			edits.Segments[segment.ID] = fields
		}
		status, changed := fields["prompt_status"].(string)
		if !changed {
			status = segment.PromptStatus
		}
		// 空状态会让自动排产重新派发提示词任务。导入后留待用户核对。
		if status == "" || status == model.DramaMediaQueued {
			if segment.VideoPrompt == "" && segment.VideoPromptOverride == "" {
				fields["prompt_status"], fields["prompt_error"] = model.DramaMediaDraft, ""
			} else {
				fields["prompt_status"], fields["prompt_error"] = model.DramaPromptConflict, "导入后请核对本段提示词"
			}
		}
		if fields["prompt_status"] == model.DramaPromptConflict {
			result.Warnings = append(result.Warnings, fmt.Sprintf("第 %d 段镜头有变，原段提示词将保留，需重新核对。", i+1))
		}
		if impact.HasVideo || segment.VideoStatus != "" {
			fields["video_status"] = videoStatusAfterEpisodeRewrite(segment)
		}
	}
	return edits, nil
}
