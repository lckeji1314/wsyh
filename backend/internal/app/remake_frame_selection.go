package app

import (
	"bytes"
	"context"
	"fmt"
	"math"
	"os"
	"regexp"
	"sort"
	"strconv"
	"sync"
	"time"
)

type RemakeFrameSelectionRequest struct {
	ResourceID  string `json:"resourceId"`
	StartMs     int64  `json:"startMs"`
	EndMs       int64  `json:"endMs"`
	CutMs       *int64 `json:"cutMs,omitempty"`
	Step        int    `json:"step,omitempty"`
	PreviewOnly bool   `json:"previewOnly,omitempty"`
}

type RemakeFrameSelection struct {
	ResourceID string            `json:"resourceId"`
	CutMs      *int64            `json:"cutMs,omitempty"`
	Shots      []RemakeMediaShot `json:"shots"`
}

// The decoder's frame ordinal is relative to the seek point. Preserve that
// ordinal for the JPEG pass even when the first PTS precedes the requested cut.
var remakeFramePTS = regexp.MustCompile(`(?m)^\[Parsed_showinfo_[^\]]+\]\s+n:\s*(\d+)\s+pts:\s*(-?\d+)\s`)

func remakeFrameTimes(ctx context.Context, dir string, seekMs, endMs int64) ([]int64, error) {
	var log bytes.Buffer
	err := decodeRemakeFrom(ctx, dir, seekMs, &remakeLog{&log, 64 << 20}, "-map", "0:v:0", "-an",
		"-vf", "settb=AVTB,showinfo=checksum=0", "-to", fmt.Sprintf("%.3f", float64(endMs+1)/1000),
		"-vsync", "0", "-frames:v", "72001", "-threads", "1", "-f", "null", "-")
	if err != nil {
		return nil, BadAuthRequest("无法读取镜头帧时间，请检查视频编码或缩短范围")
	}
	var times []int64
	for i, match := range remakeFramePTS.FindAllSubmatch(log.Bytes(), 72001) {
		n, nErr := strconv.Atoi(string(match[1]))
		pts, ptsErr := strconv.ParseInt(string(match[2]), 10, 64)
		if nErr != nil || ptsErr != nil || n != i || i >= 72000 {
			return nil, BadAuthRequest("视频帧序号异常或超过 72000 帧")
		}
		ms := max(int64(0), int64(math.RoundToEven(float64(pts)/1000)))
		if i > 0 && ms < times[i-1] {
			return nil, BadAuthRequest("视频帧时间顺序异常")
		}
		times = append(times, ms)
	}
	return times, nil
}

func (req RemakeFrameSelectionRequest) locate(times []int64) (int64, bool) {
	i := sort.Search(len(times), func(i int) bool {
		return times[i] > *req.CutMs || req.Step != 1 && times[i] == *req.CutMs
	})
	if req.Step == -1 {
		i--
	}
	if i < 0 || i >= len(times) || times[i] < req.StartMs || times[i] >= req.EndMs {
		return 0, false
	}
	return times[i], true
}

func remakeFrameInterval(times []int64, start, end int64) (remakePlanShot, error) {
	left := sort.Search(len(times), func(i int) bool { return times[i] >= start })
	right := sort.Search(len(times), func(i int) bool { return times[i] >= end })
	if left == right {
		return remakePlanShot{}, BadAuthRequest("镜头范围内没有可用画面，请调整切点")
	}
	middle := left
	for i := left + 1; i < right; i++ {
		if math.Abs(float64(2*times[i]-start-end)) < math.Abs(float64(2*times[middle]-start-end)) {
			middle = i
		}
	}
	shot := remakePlanShot{StartMs: start, EndMs: end}
	for _, index := range []int{left, middle, right - 1} {
		shot.Frames = append(shot.Frames, [2]int64{int64(index), times[index]})
	}
	return shot, nil
}

// A small ring of timestamps lets consecutive frame steps avoid downloading
// the source again. No pixels, credentials or resource handles are retained.
type remakePreviewWindow struct {
	userID, resourceID, digest string
	start, end, duration       int64
	times                      []int64
}

var remakePreviewWindows struct {
	sync.Mutex
	recent [16]remakePreviewWindow
	next   int
}

func (req RemakeFrameSelectionRequest) cachedPreview(userID, digest string) (int64, bool) {
	remakePreviewWindows.Lock()
	defer remakePreviewWindows.Unlock()
	for _, w := range remakePreviewWindows.recent {
		if w.userID != userID || w.resourceID != req.ResourceID || w.digest != digest ||
			req.EndMs > w.duration || *req.CutMs < w.start || *req.CutMs >= w.end {
			continue
		}
		if t, ok := req.locate(w.times); ok && t >= w.start && t < w.end {
			return t, true
		}
	}
	return 0, false
}

func (s *Service) SelectRemakeFrames(ctx context.Context, userID string, req RemakeFrameSelectionRequest) (*RemakeFrameSelection, error) {
	if req.StartMs < 0 || req.StartMs >= req.EndMs || req.EndMs > maxRemakeDurationMs ||
		req.Step < -1 || req.Step > 1 || req.CutMs == nil && (req.Step != 0 || req.PreviewOnly) ||
		req.CutMs != nil && (*req.CutMs < req.StartMs || *req.CutMs > req.EndMs) {
		return nil, BadAuthRequest("请核对镜头范围、切点与逐帧方向")
	}
	source, err := s.remakeSourceRecord(userID, req.ResourceID)
	if err != nil {
		return nil, err
	}
	out := &RemakeFrameSelection{ResourceID: source.ID, Shots: []RemakeMediaShot{}}
	if req.PreviewOnly && source.ContentSHA256 != "" {
		if cut, ok := req.cachedPreview(userID, source.ContentSHA256); ok {
			out.CutMs = &cut
			return out, nil
		}
	}
	select {
	case remakeMediaSlots <- struct{}{}:
		defer func() { <-remakeMediaSlots }()
	default:
		return nil, RateLimited("后台视频分析繁忙，请稍后重试")
	}
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	dir, err := os.MkdirTemp("", "yingce-remake-frames-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	if err := s.writeRemakeSource(ctx, userID, req.ResourceID, dir, &professionalSource{}); err != nil {
		return nil, err
	}
	if _, err := renderFfmpegBinary(); err != nil || !mediaProbeAvailable() {
		return nil, NewAppError(503, "后台需安装 FFmpeg 和 ffprobe")
	}
	info, _, err := probeRemakeSource(ctx, dir)
	if err != nil {
		return nil, err
	}
	if req.EndMs > info.DurationMs {
		return nil, BadAuthRequest("镜头范围超过原片时长")
	}
	start, end := req.StartMs, req.EndMs
	if req.PreviewOnly {
		start = max(start, *req.CutMs-2000)
		end = min(end, *req.CutMs+2000)
	}
	// Keep the frame whose sub-millisecond PTS rounded up to the left edge.
	seek := max(int64(0), start-1)
	times, err := remakeFrameTimes(ctx, dir, seek, end)
	if err != nil {
		return nil, err
	}
	bounds := []int64{req.StartMs}
	if req.CutMs != nil {
		cut, ok := req.locate(times)
		if !ok && req.PreviewOnly && (req.Step == -1 && start > req.StartMs || req.Step != -1 && end < req.EndMs) {
			// Very sparse VFR streams can have gaps longer than the preview window.
			start, end = req.StartMs, req.EndMs
			times, err = remakeFrameTimes(ctx, dir, max(int64(0), start-1), end)
			if err != nil {
				return nil, err
			}
			cut, ok = req.locate(times)
		}
		if !ok {
			return nil, BadAuthRequest("该方向已没有可用画面，请调整切点")
		}
		out.CutMs = &cut
		if req.PreviewOnly {
			if source.ContentSHA256 != "" && len(times) <= 4096 {
				remakePreviewWindows.Lock()
				w := &remakePreviewWindows
				w.recent[w.next] = remakePreviewWindow{userID, source.ID, source.ContentSHA256, start, end, info.DurationMs, times}
				w.next = (w.next + 1) % len(w.recent)
				w.Unlock()
			}
			return out, nil
		}
		bounds = append(bounds, cut)
	}
	bounds = append(bounds, req.EndMs)
	plan := &remakePlan{seekMs: seek}
	for i, endMs := range bounds[1:] {
		shot, err := remakeFrameInterval(times, bounds[i], endMs)
		if err != nil {
			return nil, err
		}
		plan.Shots = append(plan.Shots, shot)
	}
	out.Shots, err = s.remakeFrames(ctx, userID, dir, plan, func(string) {})
	if err != nil {
		return nil, err
	}
	return out, nil
}
