package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
)

// 续拍与合成只使用当前账号的就绪视频。上传时声明的时长、模型请求档位
// 都不能当作实际片长，否则尾帧可能取在正片以外，合成也会补出静止画面。
func (s *Service) videoSeriesVideoInfo(userID, resourceID string) (mediaProbeInfo, error) {
	var info mediaProbeInfo
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(resourceID) == "" {
		return info, BadAuthRequest("请选择已上传的视频")
	}
	video, err := s.repo.ResourceForUser(userID, resourceID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return info, NotFound("视频已删除或不属于当前账号")
	}
	if err != nil {
		return info, err
	}
	if video.Status != model.ResourceStatusReady || video.Kind != "video" || !strings.HasPrefix(video.MimeType, "video/") || video.Size <= 0 {
		return info, BadAuthRequest("视频尚未就绪或文件类型不正确")
	}
	if !mediaProbeAvailable() {
		return info, NewAppError(503, "视频续拍与合成需要安装 ffprobe")
	}
	ctx := context.Background()
	info, err = s.probeStoredResourceMedia(ctx, video)
	// 部分对象存储 MP4 的 moov 在文件尾，前 8 MiB 无法确认时长。
	if video.Provider != "local" && (err != nil || info.DurationMs <= 0 || info.Width <= 0 || info.Height <= 0) {
		err = s.withDramaVideoFile(userID, resourceID, func(_ *model.Resource, path string) error {
			var probeErr error
			info, probeErr = probeMediaFile(ctx, path)
			return probeErr
		})
	}
	if err != nil || info.DurationMs <= 0 || info.Width <= 0 || info.Height <= 0 {
		return mediaProbeInfo{}, BadAuthRequest("无法读取视频的实际时长或画面尺寸，请检查素材后重试")
	}
	return info, nil
}

func (s *Service) videoSeriesTail(userID, resourceID string, useMs int64) (string, error) {
	if useMs < 0 {
		return "", BadAuthRequest("截取时长无效")
	}
	info, err := s.videoSeriesVideoInfo(userID, resourceID)
	if err != nil {
		return "", err
	}
	// 不裁剪时沿用短剧的片尾择优策略。仅在确实截短时取出点前一帧。
	if useMs >= info.DurationMs {
		useMs = 0
	}
	return s.extractDramaTailFrame(userID, resourceID, useMs)
}

// 以首段生成视频的实测显示尺寸为基准，避免续拍原片的方向覆盖本次画幅。
// 与 buildRenderPlan 的 4096 像素及 yuv420p 偶数约束对齐，超限等比缩小。
func videoSeriesMergeSize(plan VideoSeriesPlan, first mediaProbeInfo) (int, int) {
	w, h := float64(first.Width), float64(first.Height)
	if ratio, ok := dramaRatioValue(plan.Ratio); ok && ratio >= 1.0/256 && ratio <= 256 {
		short := min(w, h)
		if tier, err := strconv.Atoi(dramaResolutionTier(plan.Resolution)); err == nil && tier > 0 {
			short = float64(tier)
		}
		w, h = short*max(1.0, ratio), short/min(1.0, ratio)
	}
	scale := min(1.0, 4096/max(w, h))
	return max(16, int(math.Round(w*scale))&^1), max(16, int(math.Round(h*scale))&^1)
}

// 调度方先校验来源项目与生成权限，再把返回的任务和系列进度一并入库。
// 本函数只做素材、容量校验和快照准备，不能在这里提前入队。
func (s *Service) prepareVideoSeriesMerge(userID string, plan VideoSeriesPlan, state VideoSeriesState) (*model.Task, error) {
	if strings.TrimSpace(userID) == "" || !plan.Merge || len(plan.Parts) == 0 || len(plan.Parts) != len(state.Parts) {
		return nil, BadAuthRequest("分段合成计划不完整")
	}
	metadata := map[string]any{"source": plan.Source, "stage": "video-series-merge"}
	switch plan.Source {
	case "ecommerce":
		if strings.TrimSpace(plan.ProjectID) == "" {
			return nil, BadAuthRequest("缺少商品项目")
		}
		metadata["ecommerceProjectId"] = plan.ProjectID
	case "digital-human":
		if plan.PersonaID != "" {
			metadata["personaId"], metadata["personaVersion"] = plan.PersonaID, plan.PersonaVersion
		}
	default:
		return nil, BadAuthRequest("分段合成来源无效")
	}
	for i, part := range state.Parts {
		if part.Status != "done" || part.ResourceID == "" || plan.Parts[i].UseMs < 0 {
			return nil, BadAuthRequest(fmt.Sprintf("第 %d 段尚未具备合成条件", i+1))
		}
	}
	if _, err := renderFfmpegBinary(); err != nil {
		return nil, NewAppError(503, "视频合成需要安装 FFmpeg")
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	if err := s.requireStoredFileCapacityForTask(userID, model.TaskTypeTimelineRender, policy); err != nil {
		return nil, err
	}
	if plan.Narration != nil {
		timeline, err := s.narrationTimeline(userID, plan, state)
		if err != nil {
			return nil, err
		}
		return s.createVideoSeriesMergeTask(userID, plan, state, timeline, metadata)
	}

	const trackID = "series"
	timeline := renderProject{Version: 2, Fit: renderFitPad, Tracks: []renderTrack{{ID: trackID, Kind: "video"}}}
	add := func(id, resourceID string, useMs int64) error {
		info, err := s.videoSeriesVideoInfo(userID, resourceID)
		if err != nil {
			return err
		}
		if id != "base" && timeline.Width == 0 {
			timeline.Width, timeline.Height = videoSeriesMergeSize(plan, info)
		}
		duration := info.DurationMs
		if useMs > 0 {
			duration = min(useMs, duration)
		}
		if duration > math.MaxInt64-timeline.DurationMs {
			return BadAuthRequest("合成视频时长超出范围")
		}
		// 保留有声段原声。时间线 worker 按实际音轨为无声段补齐静音。
		clip := renderClip{
			ID: id, Kind: "video", TrackID: trackID, StartMs: timeline.DurationMs,
			DurationMs: duration, SourceDurationMs: info.DurationMs, Volume: 1,
			DirectMedia: &struct {
				ID         string `json:"id"`
				Kind       string `json:"kind"`
				StorageKey string `json:"storageKey"`
			}{ID: resourceID, Kind: "video", StorageKey: "resource:" + resourceID},
		}
		timeline.Clips = append(timeline.Clips, clip)
		timeline.DurationMs += duration
		return nil
	}
	if plan.BaseResourceID != "" {
		if err := add("base", plan.BaseResourceID, 0); err != nil {
			return nil, err
		}
	}
	for i, part := range state.Parts {
		if err := add(fmt.Sprintf("part-%d", i+1), part.ResourceID, plan.Parts[i].UseMs); err != nil {
			return nil, err
		}
	}
	return s.createVideoSeriesMergeTask(userID, plan, state, timeline, metadata)
}

func (s *Service) createVideoSeriesMergeTask(userID string, plan VideoSeriesPlan, state VideoSeriesState, timeline renderProject, metadata map[string]any) (*model.Task, error) {
	if state.DurationLimitMs > 0 && timeline.DurationMs > state.DurationLimitMs {
		return nil, BadAuthRequest(fmt.Sprintf("合并后的时长超过 %d 秒上限，请缩短续拍时长", state.DurationLimitMs/1000))
	}
	task, err := s.CreateTimelineRenderTask(userID, TimelineRenderCreateRequest{prepareOnly: true, ProjectID: plan.ProjectID, Timeline: timeline})
	if err != nil {
		return nil, err
	}
	var input map[string]json.RawMessage
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return nil, err
	}
	input["metadata"], err = json.Marshal(metadata)
	if err != nil {
		return nil, err
	}
	raw, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	task.InputJSON = string(raw)
	task.Prompt = "分段视频合成 · " + truncateRunes(plan.Title, 100)
	return task, nil
}
