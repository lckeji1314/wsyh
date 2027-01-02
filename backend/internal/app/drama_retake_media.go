package app

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"yingce/backend/internal/model"
)

// 片段时间以原视频实际显示时间戳为准。镜内补拍不接受整集长片或没有有效视频流的容器。
type retakeMedia struct {
	duration      int64
	width, height int
	fps           float64
	audio         bool
	points        []int64
}

func (s *Service) readRetakeMedia(userID, resourceID string) (retakeMedia, error) {
	var media retakeMedia
	resource, err := s.repo.ResourceForUser(userID, resourceID)
	if err != nil {
		return media, dramaLookupError(err)
	}
	if resource.Status != model.ResourceStatusReady || resource.Kind != "video" || !strings.HasPrefix(resource.MimeType, "video/") || resource.Size <= 0 || resource.Size > 512<<20 {
		return media, BadAuthRequest("请选择已就绪并且不超过 512 MB 的视频素材")
	}
	err = s.withDramaVideoFile(userID, resourceID, func(_ *model.Resource, path string) error {
		var probeErr error
		media, probeErr = probeRetakeMedia(path)
		return probeErr
	})
	return media, err
}

func probeRetakeMedia(path string) (retakeMedia, error) {
	var m retakeMedia
	ctx, cancel := context.WithTimeout(context.Background(), mediaProbeTimeout)
	defer cancel()
	info, err := probeMediaFile(ctx, path)
	if err != nil || info.Width <= 0 || info.Height <= 0 || info.DurationMs <= 0 || info.DurationMs > 120_000 {
		return m, BadAuthRequest("无法识别视频画面或长度，请使用两分钟以内的短片")
	}
	m.width, m.height = videoSeriesMergeSize(VideoSeriesPlan{}, info)
	bin, err := exec.LookPath("ffprobe")
	if err != nil {
		return m, err
	}
	cmd := hideCommandWindow(exec.CommandContext(ctx, bin, "-v", "error", "-select_streams", "v:0", "-read_intervals", "%+#30000", "-show_entries", "stream=duration,avg_frame_rate:packet=pts_time,duration_time", "-of", "json", path))
	raw, err := cmd.Output()
	if err != nil {
		return m, BadAuthRequest("无法读取原片的帧时间，请重新编码后再试")
	}
	var src struct {
		Streams []struct {
			Duration string `json:"duration"`
			FPS      string `json:"avg_frame_rate"`
		} `json:"streams"`
		Packets []struct {
			PTS    string `json:"pts_time"`
			Length string `json:"duration_time"`
		} `json:"packets"`
	}
	if err = json.Unmarshal(raw, &src); err != nil || len(src.Streams) != 1 || len(src.Packets) < 2 || len(src.Packets) >= 30000 {
		return m, BadAuthRequest("原片视频流或帧数不适合局部补拍")
	}
	seconds, _ := strconv.ParseFloat(src.Streams[0].Duration, 64)
	num, den, _ := strings.Cut(src.Streams[0].FPS, "/")
	n, _ := strconv.ParseFloat(num, 64)
	d, _ := strconv.ParseFloat(den, 64)
	if n > 0 && d > 0 {
		m.fps = n / d
	}
	var end float64
	for _, p := range src.Packets {
		pts, e := strconv.ParseFloat(p.PTS, 64)
		if e != nil || !finiteRetakeTime(pts) || pts < 0 {
			continue
		}
		length, _ := strconv.ParseFloat(p.Length, 64)
		if finiteRetakeTime(length) && length > 0 {
			end = max(end, pts+length)
		}
		m.points = append(m.points, int64(math.Round(pts*1000)))
	}
	if seconds <= 0 {
		seconds = end
	}
	if !finiteRetakeTime(seconds) || seconds <= 0 || seconds > 120 || len(m.points) < 2 {
		return m, BadAuthRequest("原片缺少有效显示时间戳")
	}
	m.duration = int64(math.Round(seconds * 1000))
	if m.fps <= 0 || !finiteRetakeTime(m.fps) {
		m.fps = float64(len(m.points)) / seconds
	}
	slices.Sort(m.points)
	m.points = slices.Compact(m.points)
	if m.points[0] > int64(math.Ceil(1000/m.fps)) {
		return m, BadAuthRequest("原片视频流有延迟，请先校正音画起点")
	}
	m.points[0] = 0
	audio, err := hideCommandWindow(exec.CommandContext(ctx, bin, "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=index", "-of", "csv=p=0", path)).Output()
	if err != nil {
		return m, BadAuthRequest("无法确认原片音轨，请稍后重试")
	}
	m.audio = strings.TrimSpace(string(audio)) != ""
	return m, nil
}

func finiteRetakeTime(x float64) bool { return !math.IsNaN(x) && !math.IsInf(x, 0) }

// 入点和出点均吸附到最近源帧，出点为开区间。整段替换请直接采用已有视频。
func (m retakeMedia) cut(from, to, content int64) (int64, int64, int64, int64, error) {
	length := m.duration
	if content > 0 {
		length = min(length, content)
	}
	if from < 0 || to <= from || to > length || len(m.points) < 2 {
		return 0, 0, 0, 0, BadAuthRequest("补拍范围超出视频的有效时长")
	}
	snap := func(ms int64) int64 {
		i, _ := slices.BinarySearch(m.points, ms)
		if i == 0 {
			return 0
		}
		next := length
		if i < len(m.points) {
			next = min(next, m.points[i])
		}
		if ms-m.points[i-1] < next-ms {
			return m.points[i-1]
		}
		return next
	}
	a, b := snap(from), snap(to)
	if b-a < 1000/renderFPS || a == 0 && b == length {
		return 0, 0, 0, 0, BadAuthRequest("请选取至少一帧、短于整段的局部画面")
	}
	last, _ := slices.BinarySearch(m.points, b)
	if last < 1 {
		return 0, 0, 0, 0, BadAuthRequest("补拍范围内没有可用帧")
	}
	return a, b, length, m.points[last-1], nil
}

// 仅在确认后提取边界参考，估价不创建资源。首尾帧采用真实的用户资源，不接收外部地址。
func (s *Service) retakeReferences(row *model.DramaRetake, lastMs int64) (seriesPartMedia, error) {
	var media seriesPartMedia
	bin, err := renderFfmpegBinary()
	if err != nil {
		return media, err
	}
	err = s.withDramaVideoFile(row.UserID, row.SourceResourceID, func(_ *model.Resource, path string) error {
		ctx, cancel := context.WithTimeout(context.Background(), mediaProbeTimeout)
		defer cancel()
		for _, frame := range []struct {
			ms   int64
			role string
			ref  *map[string]any
		}{{row.FromMs, "first_frame", &media.first}, {lastMs, "last_frame", &media.last}} {
			out := filepath.Join(filepath.Dir(path), frame.role+".png")
			// 毫秒取整可能使 -ss 越过实际帧，以 1ms 容差取首个可显示帧。
			cmd := hideCommandWindow(exec.CommandContext(ctx, bin, "-nostdin", "-v", "error", "-threads", "1", "-ss", fmt.Sprintf("%.3f", float64(max(0, frame.ms-1))/1000), "-i", path, "-an", "-frames:v", "1", "-vf", fmt.Sprintf("scale=%d:%d", row.Width, row.Height), "-threads", "1", "-y", out))
			if err := cmd.Run(); err != nil {
				return BadAuthRequest("无法提取补拍边界帧，请检查视频或改用已有素材")
			}
			file, err := os.Open(out)
			if err != nil {
				return err
			}
			defer file.Close()
			st, err := file.Stat()
			if err != nil {
				return err
			}
			key := fmt.Sprintf("drama-retake:%s:%d", row.SourceResourceID, frame.ms)
			saved, err := s.UploadGeneratedResourceFile(row.UserID, "retake.png", st.Size(), "image", row.Width, row.Height, 0, file, key)
			if err != nil {
				return err
			}
			*frame.ref, err = dramaImageReference(saved, frame.role, frame.role)
			if err != nil {
				return err
			}
		}
		return nil
	})
	return media, err
}

// 全部画面静音拼接，原音频从同一素材一次性覆盖完整时间轴，避免补片替换对白或在切点截掉声音。
func retakeTimeline(row *model.DramaRetake) renderProject {
	t := renderProject{Version: 2, Width: row.Width, Height: row.Height, Fit: renderFitPad, DurationMs: row.SourceDurationMs, Tracks: []renderTrack{{ID: "picture", Kind: "video", Muted: true}}}
	add := func(id, track, kind, res string, at, duration, offset int64) {
		if duration <= 0 {
			return
		}
		t.Clips = append(t.Clips, renderClip{ID: id, TrackID: track, Kind: kind, StartMs: at, DurationMs: duration, SourceStartMs: offset, SourceDurationMs: offset + duration, Volume: 1, DirectMedia: &struct {
			ID         string `json:"id"`
			Kind       string `json:"kind"`
			StorageKey string `json:"storageKey"`
		}{ID: res, Kind: "video", StorageKey: "resource:" + res}})
	}
	add("before", "picture", "video", row.SourceResourceID, 0, row.FromMs, 0)
	add("patch", "picture", "video", row.PatchResourceID, row.FromMs, row.ToMs-row.FromMs, row.PatchFromMs)
	add("after", "picture", "video", row.SourceResourceID, row.ToMs, row.SourceDurationMs-row.ToMs, row.ToMs)
	if row.KeepAudio {
		t.Tracks = append(t.Tracks, renderTrack{ID: "original", Kind: "audio"})
		add("sound", "original", "audio", row.SourceResourceID, 0, row.SourceDurationMs, 0)
	}
	return t
}
