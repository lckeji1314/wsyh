package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func dramaReviewConflict() error {
	return &AppError{Status: 409, Code: 409, Reason: "drama_review_changed", Message: "审阅内容或制作范围已经变化，请刷新后重新确认"}
}

func dramaShotEditConflict() error {
	return &AppError{Status: 409, Code: 409, Reason: "drama_shot_revision_conflict", Message: "镜头已被修改，请重新读取后再提交"}
}

// 自动写回段提示词、图像或音色可能不递增集版本。核对送审时实际看到的输入，
// 不纳入无关集、任务进度、冻结费用、模型健康等易变数据。
func dramaEpisodeReviewSnapshot(p *model.DramaProduction, ep *model.DramaEpisode, segments []model.DramaSegment, shots []model.DramaShot, casts []model.DramaCast) string {
	if ep.RewriteReviewRequired || ep.HistoryMediaHeld || ep.Stage != model.DramaEpisodeReview && !(ep.Stage == model.DramaEpisodeDone && ep.Number == 1) {
		return ""
	}
	stored, err := readStoredDramaSettings(p.SettingsJSON)
	if err != nil {
		return ""
	}
	hash := sha256.New()
	enc := json.NewEncoder(hash)
	mode := stored.ReviewMode
	_ = enc.Encode([]any{"drama-review-v1", p.ProjectID, p.Revision, mode, ep.ID, ep.Number, ep.Stage, ep.Revision, ep.FinalResourceID, ep.FinalStale})
	if mode == DramaReviewSample {
		return hex.EncodeToString(hash.Sum(nil))
	}
	byID := make(map[string]model.DramaCast, len(casts))
	for _, cast := range casts {
		byID[cast.ID] = cast
	}
	speakers := dramaSpeakerIndex(byID)
	used := map[string]any{}
	include := func(id string) {
		c := byID[id]
		used[id] = []any{c.ID, c.Revision, c.ImageResourceID, c.VoiceSampleResourceID, c.LookName, c.Name}
	}
	groups := map[int][]model.DramaShot{}
	for _, shot := range shots {
		_ = enc.Encode(shot)
		groups[shot.SegmentIndex] = append(groups[shot.SegmentIndex], shot)
		for _, id := range dramaShotCastIDs(shot) {
			include(id)
		}
	}
	for _, seg := range segments {
		_ = enc.Encode([]any{seg.ID, seg.SegmentIndex, seg.Revision, seg.VideoPrompt, seg.VideoPromptOverride, seg.PromptStatus,
			seg.PromptSeconds, seg.PromptContentDurationMs, seg.VideoModelJSON, seg.ReferenceCastIDsJSON, seg.ReferenceImagesJSON,
			seg.ReferenceOrderJSON, seg.AudioCastIDsJSON, seg.VideoResourceID, seg.TailFrameResourceID})
		for _, id := range decodeStringList(seg.ReferenceCastIDsJSON) {
			include(id)
		}
		for _, id := range decodeStringList(seg.AudioCastIDsJSON) {
			include(id)
		}
		if seg.AudioCastIDsJSON == "" {
			auto, _ := dramaSegmentAudioSpeakers(groups[seg.SegmentIndex], byID, speakers, "")
			for _, cast := range auto {
				include(cast.ID)
			}
		}
	}
	_ = enc.Encode(used)
	return hex.EncodeToString(hash.Sum(nil))
}

// 批准与恢复运行一起提交。若准备或复核失败，不留下已经放行的半完成状态。
func (s *Service) approveDramaSnapshot(p *model.DramaProduction, episodeID string, req ApproveDramaEpisodeRequest) error {
	return s.approveDramaSnapshotChecked(p, episodeID, req, nil)
}

func (s *Service) approveDramaSnapshotChecked(p *model.DramaProduction, episodeID string, req ApproveDramaEpisodeRequest, check func(*repository.Repository) error) error {
	if req.Revision == nil || strings.TrimSpace(req.ReviewSnapshot) == "" {
		return BadAuthRequest("请提供分集及审阅内容的版本")
	}
	stored, err := readStoredDramaSettings(p.SettingsJSON)
	if err != nil {
		return BadAuthRequest("制作设置或授权不可用，请重新核对")
	}
	fields := map[string]any{}
	if p.Status == model.DramaStatusPaused || p.Status == model.DramaStatusCompleted {
		resume, err := s.prepareDramaResume(p)
		if err != nil {
			return err
		}
		fields = resume
		if stored.Approval != nil {
			// 样片、剧本确认不能解除单次审批的作业范围或额度。
			delete(fields, "settings_json")
		}
	} else if p.Status != model.DramaStatusRunning {
		return BadAuthRequest("当前作品尚未开始制作")
	}
	return s.repo.Transaction(func(tx *repository.Repository) error {
		locked, err := tx.DramaBillingProductionForUpdate(p.UserID, p.ProjectID)
		if err != nil {
			return err
		}
		if locked.Status != p.Status || locked.Revision != p.Revision || locked.SettingsJSON != p.SettingsJSON {
			return dramaReviewConflict()
		}
		if check != nil {
			if err := check(tx); err != nil {
				return err
			}
		}
		if len(fields) > 0 && locked.BudgetMicrocredits > 0 {
			totals, err := tx.DramaBillingTotals(p.UserID, []string{p.ProjectID})
			if err != nil {
				return err
			}
			spend := totals[p.ProjectID]
			if spend.HeldMicrocredits() >= locked.BudgetMicrocredits-spend.ChargedMicrocredits() {
				return BadAuthRequest("已达到预算上限，请先提高预算")
			}
		}
		ep, err := tx.DramaEpisodeForApproval(p.ProjectID, episodeID)
		if err != nil {
			return dramaLookupError(err)
		}
		if ep.Revision != *req.Revision || ep.RewriteReviewRequired || ep.HistoryMediaHeld {
			return dramaReviewConflict()
		}
		switch stored.ReviewMode {
		case DramaReviewSample:
			if req.FinalResourceID == "" || ep.Number != 1 || ep.Stage != model.DramaEpisodeDone || ep.FinalStale {
				return BadAuthRequest("样片完成后请提供已审阅的首集成片")
			}
			if ep.FinalResourceID != req.FinalResourceID || req.ReviewSnapshot != dramaEpisodeReviewSnapshot(locked, ep, nil, nil, nil) {
				return dramaReviewConflict()
			}
			resource, err := tx.ResourceForUser(p.UserID, ep.FinalResourceID)
			if err != nil {
				return dramaLookupError(err)
			}
			if resource.Kind != "video" || resource.Status != model.ResourceStatusReady || resource.DurationMs <= 0 {
				return BadAuthRequest("首集成片当前不可用")
			}
			ok, err := tx.UpdateDramaEpisodeIfRevision(ep.ID, ep.Revision, map[string]any{"review_snapshot": req.ReviewSnapshot})
			if err != nil {
				return err
			}
			if !ok {
				return dramaReviewConflict()
			}
			fields["sample_approved"], fields["sample_episode_id"] = true, ep.ID
			fields["sample_episode_revision"], fields["sample_resource_id"] = ep.Revision, ep.FinalResourceID
		case DramaReviewEvery:
			if ep.Stage != model.DramaEpisodeReview || ep.Approved || req.FinalResourceID != "" {
				return BadAuthRequest("本集当前不在等待审阅")
			}
			segments, shots, casts, err := tx.DramaReviewInputs(p.ProjectID, ep.ID)
			if err != nil {
				return err
			}
			if req.ReviewSnapshot != dramaEpisodeReviewSnapshot(locked, ep, segments, shots, casts) {
				return dramaReviewConflict()
			}
			if len(segments) == 0 {
				return BadAuthRequest("尚无视频提示词")
			}
			for _, segment := range segments {
				if !dramaPromptReady(segment) {
					return BadAuthRequest("所有剧情段视频提示词就绪后才能确认")
				}
			}
			if err := tx.UpdateDramaEpisodeUser(ep.ID, map[string]any{
				"approved": true, "review_snapshot": req.ReviewSnapshot, "stage": model.DramaEpisodeVideo,
			}); err != nil {
				return err
			}
		default:
			return BadAuthRequest("当前制作模式无需确认")
		}
		if len(fields) > 0 {
			return tx.UpdateDramaProduction(p.ProjectID, fields)
		}
		return nil
	})
}

// 预检和入队之间首集也可能被替换。与计费、绑定共用同一事务，已排队的后续集也要重新核对。
func checkDramaSampleDispatch(repo *repository.Repository, row *model.DramaProduction, job *model.DramaJob, settings DramaSettings) error {
	if settings.ReviewMode != DramaReviewSample || job.Kind != model.DramaJobSegmentVideo {
		return nil
	}
	episode, err := repo.DramaEpisodeForApproval(row.ProjectID, job.EpisodeID)
	if err != nil {
		return err
	}
	if episode.Number == 1 {
		return nil
	}
	bound, err := repo.DramaSampleBound(row, true)
	if err != nil {
		return err
	}
	if !bound {
		return errDramaVideoWaiting
	}
	return nil
}
