package app

import (
	"errors"
	"slices"
	"strings"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

// 时序的生效内容只有故事序与标注文字。更正记录原因、重复佐证及 ID 变化不改变生产输入。
func sameDramaStoryTime(a, b production.StoryTime) bool {
	if a.Conflicted || b.Conflicted {
		return a.Conflicted && b.Conflicted
	}
	if a.Order != b.Order || (len(a.Facts) == 0) != (len(b.Facts) == 0) {
		return false
	}
	return len(a.Facts) == 0 || strings.TrimSpace(a.Facts[0].Value) == strings.TrimSpace(b.Facts[0].Value)
}

// 与工作台相同，只使用来源有效的当前确认。保存候选和读取历史均不参与选择。
func activeDramaMarkers(repo *repository.Repository, projectID, episodeID string) ([]model.DramaStoryFact, error) {
	rows, err := repo.DramaTimelineMarkers(projectID, episodeID)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	src, err := readStorySources(repo, projectID, rows, false)
	if err != nil {
		return nil, err
	}
	var casts map[string]bool
	if slices.ContainsFunc(rows, func(f model.DramaStoryFact) bool { return f.SubjectID != "" }) {
		items, err := repo.DramaStoryCastIndex(projectID)
		if err != nil {
			return nil, err
		}
		casts = make(map[string]bool, len(items))
		for _, cast := range items {
			casts[cast.ID] = true
		}
	}
	return slices.DeleteFunc(rows, func(f model.DramaStoryFact) bool {
		return src.view(f).SourceStale || (f.SubjectID != "" && !casts[f.SubjectID])
	}), nil
}

func dramaTimelineWriteConflict(issue *production.StoryIssue) error {
	return &AppError{Status: 409, Code: 409, Reason: "drama_timeline_conflict", Message: issue.Message + "。请在连戏检查中修正或撤回冲突标注，新增记录也可保存为候选。"}
}

func checkDramaRetakeTimeline(repo *repository.Repository, ep *model.DramaEpisode, segmentIndex int) error {
	markers, err := activeDramaMarkers(repo, ep.ProjectID, ep.ID)
	if err != nil || len(markers) == 0 {
		return err
	}
	shots, err := repo.DramaPreflightShots(ep.ProjectID, ep.ID, segmentIndex)
	if err != nil {
		return err
	}
	snapshot := dramaStorySnapshot{timeline: production.BuildStoryTimeline(*ep, markers)}
	if issue := snapshot.timelineConflict(shots); issue != nil {
		return dramaTimelineWriteConflict(issue)
	}
	return nil
}

// 先锁作品、校验事实版本和来源，再用同一批当前证据模拟变更。移动到另一集时也核对原集。
func applyDramaTimelineEdit(tx *repository.Repository, p *model.DramaProduction, prior, next model.DramaStoryFact) error {
	var episodes []string
	for _, f := range []model.DramaStoryFact{prior, next} {
		if f.Predicate == "timeline" && f.Status == "confirmed" {
			episodes = append(episodes, f.EpisodeID)
		}
	}
	slices.Sort(episodes)
	for _, id := range slices.Compact(episodes) {
		ep, err := tx.DramaEpisodeForApproval(p.ProjectID, id)
		if errors.Is(err, gorm.ErrRecordNotFound) && (next.EpisodeID != id || next.Status == "withdrawn") {
			continue // 已删除的来源仍允许撤回或重新绑定到另一集。
		}
		if err != nil {
			return dramaLookupError(err)
		}
		markers, err := activeDramaMarkers(tx, p.ProjectID, ep.ID)
		if err != nil {
			return err
		}
		before := production.BuildStoryTimeline(*ep, markers)
		markers = slices.DeleteFunc(markers, func(f model.DramaStoryFact) bool { return f.ID == prior.ID })
		confirm := next.EpisodeID == id && next.Predicate == "timeline" && next.Status == "confirmed"
		if confirm {
			markers = append(markers, next)
		}
		after := production.BuildStoryTimeline(*ep, markers)
		if confirm {
			if issue := after.Resolve(next.ShotNumber).ConflictIssue(); issue != nil {
				return dramaTimelineWriteConflict(issue)
			}
		}
		// 只有原位置和新位置可能改变时序区间。如果两处都等效，避免重复锁整集。
		if sameDramaStoryTime(before.Resolve(prior.ShotNumber), after.Resolve(prior.ShotNumber)) &&
			sameDramaStoryTime(before.Resolve(next.ShotNumber), after.Resolve(next.ShotNumber)) {
			continue
		}
		if err := invalidateDramaTimeline(tx, p, ep, before, after); err != nil {
			return err
		}
	}
	return nil
}

// 已有请求凭据时，按实际送出的首帧判断。没有凭据的早期作品按原有续接策略处理。
func dramaTimelineChanges(settings DramaSettings, shots []model.DramaShot, segments []model.DramaSegment, bindings []model.DramaDependencySnapshot, before, after production.StoryTimeline) (direct, affected map[int]bool) {
	direct, affected = map[int]bool{}, map[int]bool{}
	first := map[int]int{}
	for pos, shot := range shots {
		if _, ok := first[shot.SegmentIndex]; !ok {
			first[shot.SegmentIndex] = pos
		}
		n := shot.Position + 1
		if !sameDramaStoryTime(before.Resolve(n), after.Resolve(n)) {
			direct[shot.SegmentIndex] = true
		}
	}
	head := map[string][]string{}
	for _, item := range bindings {
		if item.Kind == "first_frame" {
			head[item.SegmentID] = append(head[item.SegmentID], item.ResourceID)
		} else if _, ok := head[item.SegmentID]; !ok {
			head[item.SegmentID] = nil
		}
	}
	for i, seg := range segments {
		idx := seg.SegmentIndex
		if direct[idx] {
			affected[idx] = true
			continue
		}
		if i == 0 || !affected[segments[i-1].SegmentIndex] {
			continue
		}
		if frames, known := head[seg.ID]; known {
			tail := segments[i-1].TailFrameResourceID
			affected[idx] = tail != "" && slices.Contains(frames, tail)
			continue
		}
		start := first[idx]
		affected[idx] = !settings.parallelVideo() && (settings.VideoContinuity != DramaContinuityScene || start <= 0 || !dramaSceneCut(shots, start))
	}
	return direct, affected
}

func invalidateDramaTimeline(tx *repository.Repository, p *model.DramaProduction, ep *model.DramaEpisode, before, after production.StoryTimeline) error {
	segments, shots, jobs, err := tx.DramaTimelineWork(p.ProjectID, ep.ID)
	if err != nil {
		return err
	}
	bindings, err := tx.DramaTimelineVideoInputs(p.UserID, p.ProjectID, ep.ID)
	if err != nil {
		return err
	}
	stored, err := readStoredDramaSettings(p.SettingsJSON)
	if err != nil {
		return err
	}
	direct, affected := dramaTimelineChanges(stored.DramaSettings, shots, segments, bindings, before, after)
	pending := map[string]bool{}
	for _, job := range jobs {
		pending[job.ShotID] = true
	}
	scriptChanged := ep.Stage == model.DramaEpisodeScript && !sameDramaStoryTime(before.Resolve(0), after.Resolve(0))
	revised := map[string]bool{}
	promptsChanged := false
	for _, seg := range segments {
		if !affected[seg.SegmentIndex] {
			continue
		}
		if !pending[seg.ID] && seg.PromptStatus == "" && seg.VideoStatus == "" && seg.VideoPrompt == "" && seg.VideoPromptOverride == "" && seg.VideoResourceID == "" {
			continue
		}
		// 修改时序不授予新的购买许可。仅撤回排队意图，保留原始资源和手稿，迟到结果由修订号拦截。
		fields := map[string]any{"revision": seg.Revision + 1, "video_status": model.DramaMediaStale, "video_error": ""}
		if direct[seg.SegmentIndex] || seg.PromptStatus == model.DramaMediaRunning || seg.PromptStatus == model.DramaMediaQueued || seg.PromptStatus == "" {
			fields["prompt_status"] = model.DramaMediaStale
			if seg.VideoPromptOverride != "" || seg.PromptStatus == model.DramaPromptConflict || seg.PromptStatus == model.DramaPromptReview {
				fields["prompt_status"] = model.DramaPromptConflict
			}
			fields["prompt_error"] = "故事时序已变化，请核对本段提示词后再制作"
			promptsChanged = true
		}
		ok, err := tx.UpdateDramaSegmentRevision(seg.ID, seg.Revision, fields)
		if err != nil {
			return err
		}
		if !ok {
			return repository.ErrDramaSegmentChanged
		}
		revised[seg.ID] = true
	}
	if len(revised) == 0 && !scriptChanged {
		return nil
	}
	var cancel []string
	for _, job := range jobs {
		if !revised[job.ShotID] && job.Kind != model.DramaJobScript {
			continue
		}
		switch job.Status {
		case model.DramaJobQueued:
			cancel = append(cancel, job.ID)
		case model.DramaJobRunning:
			if err := cancelUnsentDramaTimelineJob(tx, p.UserID, p.ProjectID, job.ID); err != nil {
				return err
			}
		}
	}
	if err := tx.CancelDramaTimelineJobs(p.ProjectID, ep.ID, cancel); err != nil {
		return err
	}
	fields := map[string]any{"approved": false, "review_snapshot": "", "final_stale": true}
	if ep.Stage == model.DramaEpisodeScript {
		fields["error"] = "故事时序已变化，请核对后再启动本集改编"
		if ep.RewriteReviewRequired && ep.ShotCount > 0 {
			fields["rewrite_review_required"] = false
			fields["stage"] = model.DramaEpisodePrompts
		}
	} else if promptsChanged && dramaStageOrder[ep.Stage] > dramaStageOrder[model.DramaEpisodePrompts] {
		fields["stage"] = model.DramaEpisodePrompts
	} else if ep.Stage == model.DramaEpisodeDone || ep.Stage == model.DramaEpisodeRender {
		fields["stage"] = model.DramaEpisodeVideo
	}
	if err := tx.UpdateDramaEpisodeUser(ep.ID, fields); err != nil {
		return err
	}
	if ep.Number == 1 {
		return tx.InvalidateDramaSample(p.ProjectID)
	}
	return nil
}
