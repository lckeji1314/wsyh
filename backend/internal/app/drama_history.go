package app

import (
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

type DramaHistoryRequest struct {
	ChapterID    string `json:"chapterId"`
	Revision     *int64 `json:"revision"`
	BaseHash     string `json:"baseHash"`
	Label        string `json:"label"`
	SourceShotID string `json:"sourceShotId"`
	TargetShotID string `json:"targetShotId"`
}

type DramaHistoryView struct {
	Revision         int64                          `json:"revision"`
	BaseHash         string                         `json:"baseHash"`
	Current          repository.DramaHistoryContent `json:"current"`
	Versions         []model.DramaRevision          `json:"versions"`
	AffectedEpisodes []int                          `json:"affectedEpisodes"`
}

func requireDramaStoryboardIdle(repo *repository.Repository, episode *model.DramaEpisode) error {
	if err := requireDramaStoryboardDecision(episode); err != nil {
		return err
	}
	jobs, err := repo.ActiveDramaEpisodeJobs(episode.ProjectID, episode.ID, 1)
	if err != nil {
		return err
	}
	if len(jobs) > 0 {
		return dramaEpisodeRewriteBusy()
	}
	return nil
}

func historyTarget(ep *model.DramaEpisode, chapterID string) (string, string, error) {
	if chapterID == "" {
		return model.DramaHistoryBoard, ep.ID, nil
	}
	if !containsString(decodeStringList(ep.ChapterIDsJSON), chapterID) {
		return "", "", NewAppError(404, "本集没有该章节")
	}
	return model.DramaHistorySource, chapterID, nil
}

func historyCurrent(repo *repository.Repository, ep *model.DramaEpisode, chapterID string, lock bool) (repository.DramaHistoryContent, error) {
	if chapterID != "" {
		return repo.DramaHistorySource(ep.ProjectID, chapterID, lock)
	}
	return repo.DramaHistoryBoard(ep, lock)
}

func (s *Service) DramaHistory(userID, projectID, episodeID, chapterID string) (DramaHistoryView, error) {
	var view DramaHistoryView
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return view, err
	}
	ep, err := s.repo.DramaEpisode(project.ID, episodeID)
	if err != nil {
		return view, dramaLookupError(err)
	}
	kind, target, err := historyTarget(ep, chapterID)
	if err != nil {
		return view, err
	}
	view.Current, err = historyCurrent(s.repo, ep, chapterID, false)
	if err != nil {
		return view, dramaLookupError(err)
	}
	view.BaseHash, view.Revision = view.Current.Fingerprint(), ep.Revision
	view.AffectedEpisodes = []int{ep.Number}
	if chapterID != "" {
		episodes, err := s.repo.DramaEpisodes(project.ID)
		if err != nil {
			return view, err
		}
		view.AffectedEpisodes = nil
		for _, item := range episodes {
			if containsString(decodeStringList(item.ChapterIDsJSON), chapterID) {
				view.AffectedEpisodes = append(view.AffectedEpisodes, item.Number)
			}
		}
	}
	view.Versions, err = s.repo.DramaRevisions(project.ID, kind, target)
	return view, err
}

func (s *Service) DramaHistoryDetail(userID, projectID, episodeID, chapterID, versionID string) (repository.DramaHistoryContent, error) {
	var content repository.DramaHistoryContent
	project, _, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return content, err
	}
	ep, err := s.repo.DramaEpisode(project.ID, episodeID)
	if err != nil {
		return content, dramaLookupError(err)
	}
	kind, target, err := historyTarget(ep, chapterID)
	if err != nil {
		return content, err
	}
	_, content, err = s.repo.DramaRevision(project.ID, kind, target, versionID)
	return content, dramaLookupError(err)
}

func historyShot(content repository.DramaHistoryContent, id string) (model.DramaShot, error) {
	for _, shot := range content.Shots {
		if shot.ID == id {
			return shot, nil
		}
	}
	return model.DramaShot{}, NewAppError(409, "所选镜头已变化，请刷新后重新选择")
}

// 读取时的集修订号和内容摘要都必须匹配。原文章节可能被其他集共用，单靠集修订号不能检测并发编辑。
func (s *Service) WriteDramaHistory(userID, projectID, episodeID, versionID string, req DramaHistoryRequest) (model.DramaRevision, error) {
	var saved model.DramaRevision
	project, row, err := s.dramaForUser(userID, projectID)
	if err != nil {
		return saved, err
	}
	req.Label = strings.TrimSpace(req.Label)
	if req.Revision == nil || req.BaseHash == "" {
		return saved, BadAuthRequest("缺少当前版本，请刷新后重试")
	}
	if versionID == "" && (req.Label == "" || utf8.RuneCountInString(req.Label) > 120) {
		return saved, BadAuthRequest("请输入 1 到 120 字的版本名称")
	}
	single := req.SourceShotID != "" || req.TargetShotID != ""
	if single && (versionID == "" || req.ChapterID != "" || req.TargetShotID == "" || req.SourceShotID == "") {
		return saved, BadAuthRequest("请指定历史镜头和要替换的当前镜头")
	}
	release, err := s.lockDramaSchedule(project.ID)
	if err != nil {
		return saved, err
	}
	defer release()
	if single {
		archived, err := s.DramaHistoryDetail(userID, project.ID, episodeID, "", versionID)
		if err != nil {
			return saved, err
		}
		shot, err := historyShot(archived, req.SourceShotID)
		if err != nil {
			return saved, err
		}
		target, err := s.repo.DramaShot(project.ID, req.TargetShotID)
		if err != nil {
			return saved, dramaLookupError(err)
		}
		if target.EpisodeID != episodeID {
			return saved, BadAuthRequest("请选择本集的镜头")
		}
		if shot.DurationMs > target.DurationMs {
			if err := s.checkDramaSegmentDuration(project.ID, row, *target, shot.DurationMs); err != nil {
				return saved, err
			}
		}
	}
	err = s.repo.WithDramaEpisodeRevision(project.ID, episodeID, *req.Revision, func(repo *repository.Repository) error {
		ep, err := repo.DramaEpisode(project.ID, episodeID)
		if err != nil {
			return err
		}
		kind, target, err := historyTarget(ep, req.ChapterID)
		if err != nil {
			return err
		}
		current, err := historyCurrent(repo, ep, req.ChapterID, true)
		if err != nil {
			return err
		}
		if current.Fingerprint() != req.BaseHash {
			return repository.ErrDramaEpisodeRevisionConflict
		}
		for _, shot := range current.Shots {
			if shot.DeleteAfter != nil {
				return NewAppError(409, "有镜头正在等待删除，请先撤销或等待删除完成")
			}
		}
		if versionID == "" {
			if req.ChapterID == "" && len(current.Shots) == 0 {
				return BadAuthRequest("本集还没有分镜")
			}
			saved, err = repo.SaveDramaRevision(project.ID, kind, target, req.Label, "manual", current)
			return err
		}
		version, content, err := repo.DramaRevision(project.ID, kind, target, versionID)
		if err != nil {
			return err
		}
		if !single && version.Fingerprint == req.BaseHash {
			return BadAuthRequest("所选版本与当前内容一致")
		}
		if err := requireDramaStoryboardIdle(repo, ep); err != nil {
			return err
		}
		if req.ChapterID != "" || len(current.Shots) > 0 {
			if _, err := repo.SaveDramaRevision(project.ID, kind, target, "恢复前", "automatic", current); err != nil {
				return err
			}
		}
		label := fmt.Sprintf("恢复自 V%d", version.Number)
		switch {
		case req.ChapterID != "":
			err = restoreDramaSource(repo, ep, req.ChapterID, content)
		case single:
			label = fmt.Sprintf("单镜恢复自 V%d", version.Number)
			err = restoreDramaShot(repo, row, ep, current, content, req)
		default:
			err = restoreDramaBoard(repo, project.UserID, ep, current, content)
		}
		if err != nil {
			return err
		}
		after, err := historyCurrent(repo, ep, req.ChapterID, false)
		if err != nil {
			return err
		}
		if after.Fingerprint() == req.BaseHash {
			return BadAuthRequest("所选内容与当前稿一致")
		}
		saved, err = repo.SaveDramaRevision(project.ID, kind, target, label, "restored", after)
		return err
	})
	if errors.Is(err, repository.ErrDramaEpisodeRevisionConflict) || errors.Is(err, repository.ErrDramaSegmentChanged) {
		return saved, NewAppError(409, "稿件已变化，请刷新后重新对比")
	}
	return saved, dramaLookupError(err)
}

func restoreDramaSource(repo *repository.Repository, ep *model.DramaEpisode, chapterID string, content repository.DramaHistoryContent) error {
	if strings.TrimSpace(content.SourceText) == "" {
		return BadAuthRequest("历史原文为空，无法恢复")
	}
	episodes, err := repo.DramaEpisodes(ep.ProjectID)
	if err != nil {
		return err
	}
	for _, item := range episodes {
		ids := decodeStringList(item.ChapterIDsJSON)
		if !containsString(ids, chapterID) {
			continue
		}
		if item.ID != ep.ID {
			if err := requireDramaStoryboardIdle(repo, &item); err != nil {
				return err
			}
		}
		if item.Passthrough {
			if _, err := production.ParsePassthroughStoryboard(content.SourceText); err != nil {
				return BadAuthRequest(err.Error())
			}
		}
		if item.SourceWindowsJSON != "" {
			chapters, err := repo.DramaChaptersByIDs(ep.ProjectID, ids)
			if err != nil {
				return err
			}
			for i := range chapters {
				if chapters[i].ID == chapterID {
					chapters[i].SourceText = content.SourceText
				}
			}
			if _, err := applyEpisodeSourceWindows(&item, chapters); err != nil {
				return BadAuthRequest(fmt.Sprintf("第 %d 集取材范围不匹配：%v", item.Number, err))
			}
		}
	}
	return repo.UpdateDramaChapterSource(ep.ProjectID, chapterID, nil, map[string]any{"source_text": content.SourceText, "word_count": utf8.RuneCountInString(content.SourceText), "title": content.Title})
}

func historyReviewFields(ep *model.DramaEpisode) map[string]any {
	return map[string]any{"stage": model.DramaEpisodeReview, "approved": false, "media_released": false, "history_media_held": true, "rewrite_review_required": true, "error": "", "final_stale": ep.FinalResourceID != ""}
}

func validatedHistoryCasts(repo *repository.Repository, projectID string, content repository.DramaHistoryContent) (map[string]model.DramaCast, error) {
	ids := content.CastIDs()
	casts, err := repo.DramaCasts(projectID)
	if err != nil {
		return nil, err
	}
	assets := make(map[string]model.DramaCast, len(casts))
	for _, cast := range casts {
		assets[cast.ID] = cast
		delete(ids, cast.ID)
	}
	if len(ids) > 0 {
		return nil, NewAppError(409, "历史稿使用的角色、场景、造型或道具已移除，请选择其他版本或仅恢复不受影响的镜头")
	}
	return assets, nil
}

func restoreDramaShot(repo *repository.Repository, row *model.DramaProduction, ep *model.DramaEpisode, current, content repository.DramaHistoryContent, req DramaHistoryRequest) error {
	shot, err := historyShot(content, req.SourceShotID)
	if err != nil {
		return err
	}
	target, err := repo.DramaShot(ep.ProjectID, req.TargetShotID)
	if err != nil {
		return err
	}
	if target.EpisodeID != ep.ID || shot.EpisodeID != ep.ID || shot.ProjectID != ep.ProjectID || shot.DurationMs <= 0 {
		return BadAuthRequest("历史镜头不属于本集或时长无效")
	}
	assets, err := validatedHistoryCasts(repo, ep.ProjectID, repository.DramaHistoryContent{Shots: []model.DramaShot{shot}})
	if err != nil {
		return err
	}
	fields := map[string]any{
		"scene": shot.Scene, "scene_cast_id": shot.SceneCastID, "cast_ids_json": shot.CastIDsJSON, "look_cast_ids_json": shot.LookCastIDsJSON,
		"prop_ids_json": shot.PropIDsJSON, "speaker": shot.Speaker, "dialogue": shot.Dialogue, "action": shot.Action, "shot_size": shot.ShotSize, "camera": shot.Camera,
		"transition": shot.Transition, "duration_ms": shot.DurationMs, "image_prompt": shot.ImagePrompt, "video_prompt": shot.VideoPrompt, "source_quote": shot.SourceQuote,
	}
	for _, seg := range current.Segments {
		if seg.SegmentIndex != target.SegmentIndex {
			continue
		}
		if mediaBusyStatus(seg.PromptStatus) || mediaBusyStatus(seg.VideoStatus) {
			return dramaEpisodeRewriteBusy()
		}
		prompt := map[string]any{"prompt_status": model.DramaPromptConflict, "prompt_error": "已恢复历史镜头，请核对本段提示词"}
		shot.ID, shot.SegmentIndex = target.ID, target.SegmentIndex
		if err := remapDramaShotOverride(seg.DramaSegment, current.Shots, shot, assets, row, prompt); err != nil {
			return err
		}
		if err := repo.UpdateDramaShotScript(*target, fields, seg.DramaSegment, prompt); err != nil {
			return err
		}
		return repo.UpdateDramaEpisodeMeta(ep.ID, historyReviewFields(ep))
	}
	return NewAppError(409, "当前镜头所属剧情段已变化")
}

func restoreDramaBoard(repo *repository.Repository, userID string, ep *model.DramaEpisode, current, content repository.DramaHistoryContent) error {
	if len(content.Shots) == 0 || len(content.Segments) == 0 {
		return BadAuthRequest("历史分镜为空")
	}
	if _, err := validatedHistoryCasts(repo, ep.ProjectID, content); err != nil {
		return err
	}
	ids := content.Resources()
	resources, err := repo.ResourcesForUserIDs(userID, ids)
	if err != nil {
		return err
	}
	if len(ids) != len(resources) {
		return NewAppError(409, "历史版本中的部分素材已不可用，可单独恢复镜头文字")
	}
	for _, resource := range resources {
		if resource.Status != model.ResourceStatusReady {
			return NewAppError(409, "历史版本中的素材尚未就绪，请稍后重试")
		}
	}
	previous := map[string]int64{}
	for _, seg := range current.Segments {
		if mediaBusyStatus(seg.PromptStatus) || mediaBusyStatus(seg.VideoStatus) {
			return dramaEpisodeRewriteBusy()
		}
		previous[seg.ID] = seg.Revision
	}
	segments := make([]model.DramaSegment, 0, len(content.Segments))
	group := map[int]int{}
	for _, saved := range content.Segments {
		seg := saved.DramaSegment
		if seg.ID == "" || seg.EpisodeID != ep.ID || seg.ProjectID != ep.ProjectID {
			return BadAuthRequest("历史段不属于本集")
		}
		group[seg.SegmentIndex] = 0
		seg.Revision = max(seg.Revision, previous[seg.ID]) + 1
		seg.ReferenceOrderJSON, seg.PromptContentDurationMs = saved.Order, saved.PromptDuration
		seg.PromptStatus, seg.PromptError = model.DramaPromptConflict, "已恢复历史分镜，请核对本段提示词"
		if seg.VideoPrompt == "" && seg.VideoPromptOverride == "" {
			seg.PromptStatus, seg.PromptError = model.DramaMediaDraft, ""
		}
		seg.VideoStatus = videoStatusAfterEpisodeRewrite(seg)
		segments = append(segments, seg)
	}
	var total int64
	for _, shot := range content.Shots {
		_, ok := group[shot.SegmentIndex]
		if !ok || shot.ID == "" || shot.ProjectID != ep.ProjectID || shot.EpisodeID != ep.ID || shot.DurationMs <= 0 || shot.DeleteAfter != nil {
			return BadAuthRequest("历史镜头不完整或分段不匹配")
		}
		total += shot.DurationMs
		group[shot.SegmentIndex]++
	}
	for _, count := range group {
		if count == 0 {
			return BadAuthRequest("历史稿包含空剧情段")
		}
	}
	fields := historyReviewFields(ep)
	fields["shot_count"], fields["duration_ms"], fields["novel_dialogue_mode"] = len(content.Shots), total, content.DialogueMode
	ep.NovelDialogueMode = content.DialogueMode
	return repo.RestoreDramaBoard(ep, content.Shots, segments, fields)
}
