package app

import (
	"errors"
	"fmt"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

// 只导出服务端可复现的原版时间线。本机精剪、变速、特效等没有服务端快照，
// 不接收客户端传入的媒体 ID 或任意时间线，避免误把本机内容标记为已交付。
type dramaRenderPlan struct {
	timeline   renderProject
	digest     string
	reason     string
	voiceCount int
}

func readDramaRenderPlan(repo *repository.Repository, row *model.DramaProduction, ep *model.DramaEpisode) (dramaRenderPlan, error) {
	stored, err := readStoredDramaSettings(row.SettingsJSON)
	if err != nil {
		return dramaRenderPlan{}, err
	}
	settings := stored.DramaSettings
	switch {
	case ep.RewriteReviewRequired || ep.HistoryMediaHeld:
		return dramaRenderPlan{reason: "请先确认当前分镜和制作范围"}, nil
	case settings.ReviewMode == DramaReviewSample && !row.SampleApproved && ep.Number != 1:
		return dramaRenderPlan{reason: "请先确认首集样片"}, nil
	case settings.ReviewMode == DramaReviewEvery && !ep.Approved:
		return dramaRenderPlan{reason: "请先确认本集提示词"}, nil
	case ep.Stage != model.DramaEpisodeRender && ep.Stage != model.DramaEpisodeDone:
		return dramaRenderPlan{reason: "等待本集全部剧情段就绪"}, nil
	}
	shots, err := repo.DramaShots(ep.ID)
	if err != nil {
		return dramaRenderPlan{}, err
	}
	if current, err := dramaRenderStoryForShots(repo, row.UserID, *ep, shots); err != nil {
		return dramaRenderPlan{}, err
	} else if !current {
		return dramaRenderPlan{reason: "故事时序有冲突，或所选视频依赖的剧情事实与原镜头已变化，请先到连戏检查核对"}, nil
	}
	if err := ensureDramaRenderQuality(repo, row.UserID, row.ProjectID, ep.ID); err != nil {
		var problem *AppError
		if errors.As(err, &problem) && problem.Status >= 400 && problem.Status < 500 {
			return dramaRenderPlan{reason: problem.Message}, nil
		}
		return dramaRenderPlan{}, err
	}
	segments, err := repo.DramaSegments(ep.ID)
	if err != nil {
		return dramaRenderPlan{}, err
	}
	voices, err := dramaRenderVoices(repo, row.UserID, row.ProjectID, ep.ID)
	if err != nil {
		return dramaRenderPlan{}, err
	}
	ids := make([]string, 0, len(segments)+len(voices))
	for _, seg := range segments {
		if seg.ProjectID != row.ProjectID || seg.EpisodeID != ep.ID {
			return dramaRenderPlan{}, NotFound("剧情段不属于当前剧集")
		}
		ids = append(ids, seg.VideoResourceID)
	}
	for _, shot := range shots {
		if shot.ProjectID != row.ProjectID || shot.EpisodeID != ep.ID {
			return dramaRenderPlan{}, NotFound("镜头不属于当前剧集")
		}
	}
	for _, voice := range voices {
		ids = append(ids, voice.ResourceID)
	}
	media, err := repo.ResourcesForUserIDs(row.UserID, ids)
	if err != nil {
		return dramaRenderPlan{}, err
	}
	resources := make(map[string]model.Resource, len(media))
	for _, resource := range media {
		resources[resource.ID] = resource
	}
	return buildDramaRenderPlan(settings, segments, shots, voices, resources), nil
}

func dramaMediaClip(id, kind, resourceID string, start, duration int64) renderClip {
	return renderClip{
		ID: id, Kind: kind, TrackID: kind, StartMs: start, DurationMs: duration, SourceDurationMs: duration, Volume: 1,
		DirectMedia: &struct {
			ID         string `json:"id"`
			Kind       string `json:"kind"`
			StorageKey string `json:"storageKey"`
		}{ID: resourceID, Kind: kind, StorageKey: "resource:" + resourceID},
	}
}

func buildDramaRenderPlan(settings DramaSettings, segments []model.DramaSegment, shots []model.DramaShot, voices []dramaRenderVoice, media map[string]model.Resource) dramaRenderPlan {
	plan := dramaRenderPlan{voiceCount: len(voices)}
	block := func(reason string) dramaRenderPlan { plan.reason = reason; return plan }
	bySegment := dramaShotsBySegment(shots)
	if len(segments) == 0 || len(bySegment) != len(segments) {
		return block("剧情段或镜头不完整，请先核对分镜")
	}
	for _, shot := range shots {
		if shot.DeleteAfter != nil {
			return block("有镜头等待删除或撤销，请稍后重新检查")
		}
	}
	width, height := dramaRenderSize(settings.AspectRatio)
	timeline := renderProject{Version: 2, Width: width, Height: height, Fit: renderFitPad, Tracks: []renderTrack{{ID: "video", Kind: "video"}, {ID: "audio", Kind: "audio"}, {ID: "subtitle", Kind: "subtitle"}}}
	// 素材按身份和实际内容绑定，播放副本、缓存或访问时间变化无需重新渲染。
	var bytes int64
	var refs []any
	addResource := func(resource model.Resource, kind string) bool {
		if resource.ID == "" || resource.Status != model.ResourceStatusReady || resource.Kind != kind || !strings.HasPrefix(resource.MimeType, kind+"/") || resource.Size <= 0 || resource.Size > dramaArchiveMaxBytes-bytes {
			return false
		}
		bytes += resource.Size
		refs = append(refs, []any{resource.ID, resource.ObjectID, resource.ETag, resource.Size, resource.DurationMs})
		return true
	}
	shotClips := make(map[string]int, len(shots))
	dubs := make(map[string][]dramaRenderVoice)
	for _, voice := range voices {
		dubs[voice.ShotID] = append(dubs[voice.ShotID], voice)
	}
	previous := -1
	for _, segment := range segments {
		items := bySegment[segment.SegmentIndex]
		resource := media[segment.VideoResourceID]
		if len(items) == 0 || !dramaSegmentVideoDone(segment) || !addResource(resource, "video") {
			return block(fmt.Sprintf("第 %d 段未就绪、已过期或素材不可用，请先核对", segment.SegmentIndex+1))
		}
		duration := resource.DurationMs
		if duration <= 0 {
			duration = int64(segment.VideoSeconds) * 1000
		}
		if segment.VideoContentDurationMs > 0 {
			duration = min(duration, segment.VideoContentDurationMs)
		}
		if duration <= 0 || duration > 24*60*60*1000-timeline.DurationMs {
			return block("素材时长未知或超出范围，请检查原片")
		}
		start := timeline.DurationMs
		clip := dramaMediaClip(segment.ID, "video", resource.ID, start, duration)
		clip.SourceDurationMs = resource.DurationMs
		transition := settings.Storyboard.EffectiveTransition(items[0].Transition, previous < 0)
		if previous >= 0 && transition != production.TransitionCut {
			color := "black"
			if transition == production.TransitionWhite {
				color = "white"
			}
			fade := int64(settings.Storyboard.Normalized().TransitionMs) / 2
			timeline.Clips[previous].FadeOutMs, timeline.Clips[previous].FadeOutColor = fade, color
			clip.FadeInMs, clip.FadeInColor = fade, color
		}
		previous = len(timeline.Clips)
		var dialogueShots []string
		for _, shot := range items {
			shotClips[shot.ID] = previous
			if strings.TrimSpace(shot.Dialogue) != "" {
				dialogueShots = append(dialogueShots, shot.ID)
			}
		}
		timeline.Clips = append(timeline.Clips, clip)
		refs = append(refs, []any{segment.ID, segment.Revision, segment.TailFrameResourceID})
		// 同剪映导出使用段内镜头占比，整数时间边界不重叠。
		captions := dramaSegmentCaptions(items, start*1000, duration*1000)
		if len(captions) != len(dialogueShots) {
			return block("含对白的镜头没有有效时长，请先核对分镜")
		}
		for n, c := range captions {
			begin, end := c.StartUs/1000, (c.StartUs+c.DurationUs)/1000
			if begin >= end {
				return block("字幕时间过短，请先检查镜头时长")
			}
			shotID := dialogueShots[n]
			timeline.Clips = append(timeline.Clips, dramaRenderCaptions(shotID, c.Text, begin, end, dubs[shotID])...)
		}
		timeline.DurationMs += duration
	}
	for _, v := range voices {
		i, ok := shotClips[v.ShotID]
		if !ok || v.Stale || !addResource(media[v.ResourceID], "audio") {
			return block("已采用的配音已过期或不可用，请到配音间核对")
		}
		source := &timeline.Clips[i]
		if v.DurationMs <= 0 || v.StartMs < source.StartMs || v.StartMs >= source.StartMs+source.DurationMs || v.DurationMs > timeline.DurationMs-v.StartMs {
			return block("已采用的配音与当前时间线不匹配或超出片尾，请先调整配音")
		}
		source.Volume = -1
		timeline.Clips = append(timeline.Clips, dramaMediaClip(v.LineID, "audio", v.ResourceID, v.StartMs, v.DurationMs))
	}
	plan.timeline = timeline
	plan.digest = creationHash([]any{"drama-render-v1", timeline, refs, voices})
	return plan
}

// 仅当整镜台词均有对应的已采用录音，且声轨没有重叠或越界时，才用实测句长。
// 部分配音保留全句和原字幕区间，避免遗漏未配台词。
func dramaRenderCaptions(shotID, text string, begin, end int64, dubs []dramaRenderVoice) []renderClip {
	var combined strings.Builder
	var clips []renderClip
	cursor := begin
	for _, line := range dubs {
		if line.StartMs < cursor || line.StartMs >= end || line.DurationMs <= 0 || line.DurationMs > end-line.StartMs || strings.TrimSpace(line.Text) == "" {
			clips = nil
			break
		}
		combined.WriteString(line.Text)
		clips = append(clips, renderClip{ID: "caption-" + line.LineID, Kind: "subtitle", TrackID: "subtitle", StartMs: line.StartMs, DurationMs: line.DurationMs, Text: line.Text})
		cursor = line.StartMs + line.DurationMs
	}
	if len(clips) > 0 && strings.Join(strings.Fields(combined.String()), "") == strings.Join(strings.Fields(text), "") {
		return clips
	}
	return []renderClip{{ID: "caption-" + shotID, Kind: "subtitle", TrackID: "subtitle", StartMs: begin, DurationMs: end - begin, Text: text}}
}
