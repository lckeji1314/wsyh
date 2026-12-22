package app

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

type DramaArrangement struct {
	ShotIDs      []string             `json:"shotIds,omitempty"`
	Applied      bool                 `json:"applied"`
	Confirmation string               `json:"confirmation"`
	ShotCount    int                  `json:"shotCount"`
	Segments     []DramaArrangeImpact `json:"segments"`
	Warnings     []string             `json:"warnings"`
	Retired      int                  `json:"retired"`
}

type DramaArrangeImpact struct {
	Index       int   `json:"index"`
	DurationMs  int64 `json:"durationMs"`
	MaxSeconds  int   `json:"maxSeconds"`
	References  int   `json:"references"`
	Capacity    int   `json:"capacity"`
	Changed     bool  `json:"changed"`
	TailChanged bool  `json:"tailChanged"`
	Manual      bool  `json:"manual"`
	HasVideo    bool  `json:"hasVideo"`
}

// ArrangeDramaShots 两次请求均从服务端现稿推演。确认串绑定原稿、编排动作和实际影响。
// 预演只读模型能力，不创建任务。落库前重新校验集版本和段快照。
func (s *Service) ArrangeDramaShots(userID, projectID, episodeID string, req DramaArrangeRequest) (*DramaArrangement, error) {
	project, p, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return nil, err
	}
	if req.Revision == nil || *req.Revision < 0 || len(req.Segments) == 0 || len(req.Segments) > production.MaxScriptShots || len(req.Edits) > production.MaxScriptShots*4 {
		return nil, BadAuthRequest("请提供当前集版本和有效的镜头编排")
	}
	episode, err := s.repo.DramaEpisode(project.ID, episodeID)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	if episode.Revision != *req.Revision {
		return nil, NewAppError(409, "本集已有新修改，请重新打开编排台")
	}
	if err := requireDramaStoryboardIdle(s.repo, episode); err != nil {
		return nil, err
	}
	before, err := s.repo.DramaShots(episode.ID)
	if err != nil {
		return nil, err
	}
	origins, err := s.repo.DramaSegments(episode.ID)
	if err != nil {
		return nil, err
	}
	for i, row := range origins {
		if row.SegmentIndex != i || mediaBusyStatus(row.VideoStatus) || mediaBusyStatus(row.PromptStatus) {
			return nil, NewAppError(409, "本集仍在处理，请完成或取消任务后再编排")
		}
	}
	casts, err := s.repo.DramaCasts(project.ID)
	if err != nil {
		return nil, err
	}
	cast := make(map[string]model.DramaCast, len(casts))
	for _, item := range casts {
		cast[item.ID] = item
	}
	shots, err := arrangeDramaShots(req, before, cast)
	if err != nil {
		return nil, err
	}
	rows, result, err := s.previewDramaArrangement(p, episode, req.Segments, before, shots, origins, cast)
	if err != nil {
		return nil, err
	}
	confirm := req.Confirmation
	req.Confirmation = ""
	payload, err := json.Marshal([]any{req, result, episode.ID, p.SettingsJSON, before, origins})
	if err != nil {
		return nil, err
	}
	result.Confirmation = fmt.Sprintf("%x", sha256.Sum256(payload))
	if confirm == "" {
		return result, nil
	}
	if confirm != result.Confirmation {
		return nil, NewAppError(409, "编排内容或生成条件已变化，请重新预览影响")
	}
	release, err := s.lockDramaSchedule(project.ID)
	if err != nil {
		return nil, err
	}
	defer release()
	err = s.repo.WithDramaEpisodeRevision(project.ID, episode.ID, episode.Revision, func(repo *repository.Repository) error {
		live, err := repo.DramaProduction(project.ID)
		if err != nil {
			return err
		}
		if live.SettingsJSON != p.SettingsJSON {
			return repository.ErrDramaEpisodeRevisionConflict
		}
		if err := requireDramaStoryboardIdle(repo, episode); err != nil {
			return err
		}
		return repo.SaveDramaArrangement(*episode, before, shots, origins, rows)
	})
	if errors.Is(err, repository.ErrDramaEpisodeRevisionConflict) {
		return nil, NewAppError(409, "本集已变化，请重新打开编排台")
	}
	if err != nil {
		return nil, err
	}
	result.Applied = true
	for _, shot := range shots {
		result.ShotIDs = append(result.ShotIDs, shot.ID)
	}
	return result, nil
}

// 仅在依赖上一段尾帧时传播过期状态。并行模式和场景切换都会终止传播。
func arrangementTail(settings DramaSettings, drafts []dramaSegmentDraft, rows []model.DramaSegment, index int) string {
	if index == 0 || settings.parallelVideo() || settings.VideoContinuity == DramaContinuityScene && drafts[index].input.NewScene {
		return ""
	}
	return rows[index-1].ID
}

func (s *Service) previewDramaArrangement(p *model.DramaProduction, episode *model.DramaEpisode, groups []DramaArrangeGroup, before, shots []model.DramaShot, origins []model.DramaSegment, cast map[string]model.DramaCast) ([]model.DramaSegment, *DramaArrangement, error) {
	settings, meta := parseDramaSettings(p.SettingsJSON), parseDramaBibleMeta(p.BibleJSON)
	original := buildDramaSegmentDrafts(settings, meta, before, cast, origins)
	if len(original) != len(origins) {
		return nil, nil, NewAppError(409, "本集分镜与剧情段不一致，请重新加载")
	}
	result := &DramaArrangement{ShotCount: len(shots), Warnings: []string{}}
	byID := make(map[string]model.DramaSegment, len(origins))
	for index, row := range origins {
		if original[index].view.Index != index {
			return nil, nil, NewAppError(409, "原稿段号已变化，请重新加载")
		}
		byID[row.ID] = row
	}
	rows := make([]model.DramaSegment, len(groups))
	used := map[string]bool{}
	position := 0
	for i, group := range groups {
		row, ok := byID[group.SourceID]
		if !ok {
			return nil, nil, BadAuthRequest("编排引用了本集以外的剧情段")
		}
		anchor := original[row.SegmentIndex].shots[0]
		for range group.ShotIDs {
			if shots[position].SegmentTitle != anchor.SegmentTitle {
				shots[position].SegmentTitle = anchor.SegmentTitle
			}
			position++
		}
		if used[row.ID] {
			// 新段沿用来源的模型、参考配置和待核对文字，但视频及其版本只属于原段。
			row = model.DramaSegment{
				ID: newID(), EpisodeID: episode.ID, ProjectID: episode.ProjectID, CreatedAt: time.Now(),
				VideoModelJSON: row.VideoModelJSON, VideoPromptOverride: row.VideoPromptOverride, VideoPrompt: row.VideoPrompt,
				ReferenceCastIDsJSON: row.ReferenceCastIDsJSON, ReferenceImagesJSON: row.ReferenceImagesJSON,
				ReferenceOrderJSON: row.ReferenceOrderJSON, AudioCastIDsJSON: row.AudioCastIDsJSON,
			}
		}
		used[group.SourceID] = true
		row.SegmentIndex = i
		rows[i] = row
	}
	for _, old := range origins {
		if !used[old.ID] {
			result.Retired++
			if old.VideoPromptOverride != "" || old.VideoResourceID != "" || old.ReferenceCastIDsJSON != "" || old.ReferenceImagesJSON != "" || old.AudioCastIDsJSON != "" {
				result.Warnings = append(result.Warnings, fmt.Sprintf("原第 %d 段不再独立。该段的手写稿、参考配置与视频留在编排前的版本中。", old.SegmentIndex+1))
			}
		}
	}
	drafts := buildDramaSegmentDrafts(settings, meta, shots, cast, rows)
	speakers := dramaSpeakerIndex(cast)
	resources, err := s.dramaPreviewResources(p.UserID, "", rows, drafts, cast, speakers)
	if err != nil {
		return nil, nil, err
	}
	preparation := dramaSegmentPreparation{
		referencesOnly: true, videoProfile: s.dramaPreviewVideoProfiles(buildDramaSegmentViews(settings, drafts, rows)),
		speakerIndex: speakers, resource: func(id string) (*model.Resource, error) {
			res, ok := resources[id]
			if !ok {
				return nil, gorm.ErrRecordNotFound
			}
			return &res, nil
		},
	}
	modified, previousChanged := len(rows) != len(origins), false
	for i, draft := range drafts {
		row := &rows[i]
		old := byID[groups[i].SourceID]
		source := original[old.SegmentIndex]
		changed := old.ID != row.ID || !slices.EqualFunc(source.shots, draft.shots, func(a, b model.DramaShot) bool {
			a.Position, a.SegmentIndex = b.Position, b.SegmentIndex
			return a == b
		})
		modified = modified || changed || i != old.SegmentIndex
		beforeTail := arrangementTail(settings, original, origins, old.SegmentIndex)
		tail := arrangementTail(settings, drafts, rows, i)
		tailChanged := tail != beforeTail || tail != "" && previousChanged
		previousChanged = changed || tailChanged
		impact := DramaArrangeImpact{
			Index: i, DurationMs: draft.view.DurationMs, Changed: changed, TailChanged: tailChanged,
			HasVideo: row.VideoResourceID != "", Manual: row.VideoPromptOverride != "", References: len(draft.view.Request.References),
		}
		if changed || tailChanged {
			var prior *model.DramaSegment
			if tail != "" {
				prior = &rows[i-1]
			}
			draft.passthrough = episode.Passthrough
			request, _, _, err := preparation.prepare(settings, draft, *row, prior, cast)
			if err != nil {
				return nil, nil, BadAuthRequest(fmt.Sprintf("第 %d 段（%.2f 秒）%s", i+1, float64(impact.DurationMs)/1000, err.Error()))
			}
			impact.MaxSeconds, impact.Capacity = request.MaxVideoSeconds, request.ReferenceCapacity
			if impact.References > impact.Capacity {
				result.Warnings = append(result.Warnings, fmt.Sprintf("第 %d 段有 %d 张参考图，当前模型和续接设置最多附 %d 张。超出的设定只按文字描述。", i+1, impact.References, impact.Capacity))
			}
			// 只有确实留有旧视频的段才需用户显式重做。新段在审稿、放行后参与正常调度。
			row.VideoStatus, row.VideoError = "", ""
			if impact.HasVideo {
				row.VideoStatus = model.DramaMediaStale
			}
			row.Revision++
		}
		if changed {
			row.PromptStatus = model.DramaPromptConflict
			row.PromptError = "分镜已重新编排，请按新的镜头顺序和时长核对提示词，或选择重新撰写。"
			if row.VideoPrompt == "" && !impact.Manual {
				row.PromptStatus, row.PromptError = model.DramaMediaDraft, ""
			}
			if impact.Manual {
				prompt, err := remapDramaSegmentPromptReferences(row.VideoPromptOverride, source.view.Request.References, draft.view.Request.References)
				if err == nil {
					row.VideoPromptOverride = prompt
				} else {
					row.PromptError = "手写稿已原样保留，请核对参考图编号。" + err.Error()
					result.Warnings = append(result.Warnings, fmt.Sprintf("第 %d 段的手写稿无法自动换号，请核对参考图。", i+1))
				}
			}
		}
		result.Segments = append(result.Segments, impact)
	}
	if !modified {
		return nil, nil, BadAuthRequest("编排与原稿相同，无需保存")
	}
	return rows, result, nil
}
