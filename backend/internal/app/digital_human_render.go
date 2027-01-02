package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"yingce/backend/internal/model"
)

// 配音时间线只保留一个完整母轨。切片仅供上游参考，不把每段的编码延迟、
// 档位留白、模型配音或配乐带入最终音轨。
type narrationRenderClock struct {
	SampleRate   int     `json:"sampleRate"`
	TotalSamples int64   `json:"totalSamples"`
	Boundaries   []int64 `json:"boundaries"`
	BaseMs       int64   `json:"baseMs,omitempty"`
	Fingerprint  string  `json:"fingerprint"`
}

func (c *narrationRenderClock) atMs(sample int64) int64 {
	return c.BaseMs + narrationSampleMs(sample, int64(c.SampleRate))
}

// 以绝对边界就近取整再作差。原片占据的时间也参与同一次取整，
// 避免按镜头或按批次累计误差。
func (c *narrationRenderClock) frameCounts() ([]int64, error) {
	bad := BadAuthRequest("配音采样范围或续拍时长无效，请重新分析")
	if c == nil || c.SampleRate <= 0 || c.SampleRate > 192000 || c.TotalSamples <= 0 || c.TotalSamples > int64(c.SampleRate)*maxNarrationSeriesSeconds ||
		c.BaseMs < 0 || c.BaseMs >= maxNarrationSeriesSeconds*1000 || c.atMs(c.TotalSamples) > maxNarrationSeriesSeconds*1000 ||
		len(c.Boundaries) < 2 || len(c.Boundaries) > 301 || c.Boundaries[0] != 0 || c.Boundaries[len(c.Boundaries)-1] != c.TotalSamples {
		return nil, bad
	}
	rate := int64(c.SampleRate)
	frames := make([]int64, 0, len(c.Boundaries))
	var prev int64
	for i, sample := range c.Boundaries {
		if i == 0 && c.BaseMs == 0 {
			continue
		}
		if sample > c.TotalSamples || i > 0 && sample <= c.Boundaries[i-1] {
			return nil, bad
		}
		end := ((c.BaseMs*rate+sample*1000)*renderFPS + 500*rate) / (1000 * rate)
		if end <= prev {
			return nil, BadAuthRequest("保留画面不足一帧，请合并邻近的配音切点")
		}
		frames = append(frames, end-prev)
		prev = end
	}
	return frames, nil
}

func narrationClip(id, kind, track, resourceID string, start, duration int64) renderClip {
	return renderClip{ID: id, Kind: kind, TrackID: track, StartMs: start, DurationMs: duration, SourceDurationMs: duration, Volume: 1,
		DirectMedia: &struct {
			ID         string `json:"id"`
			Kind       string `json:"kind"`
			StorageKey string `json:"storageKey"`
		}{ID: resourceID, Kind: kind, StorageKey: "resource:" + resourceID},
	}
}

func (s *Service) narrationTimeline(userID string, p VideoSeriesPlan, state VideoSeriesState) (renderProject, error) {
	var out renderProject
	n := p.Narration
	if n == nil || p.Source != "digital-human" || !n.Consent || n.ResourceID == "" || n.Fingerprint == "" ||
		len(p.Parts) == 0 || len(p.Parts) != len(state.Parts) || len(n.Boundaries) != len(p.Parts)+1 {
		return out, BadAuthRequest("请核对数字人配音授权和分段计划")
	}
	if err := s.authorizeNarration(userID, p); err != nil {
		return out, err
	}
	clock := &narrationRenderClock{SampleRate: n.SampleRate, TotalSamples: n.TotalSamples, Boundaries: n.Boundaries, Fingerprint: n.Fingerprint}
	out = renderProject{Version: 2, Fit: renderFitPad, Narration: clock, Tracks: []renderTrack{
		{ID: "series", Kind: "video", Muted: true}, {ID: "narration", Kind: "audio"}, {ID: "captions", Kind: "subtitle"},
	}}
	if p.BaseResourceID != "" {
		base, err := s.videoSeriesVideoInfo(userID, p.BaseResourceID)
		if err != nil {
			return out, err
		}
		clock.BaseMs = base.DurationMs
		out.Tracks = append(out.Tracks, renderTrack{ID: "base", Kind: "video"})
		out.Clips = append(out.Clips, narrationClip("base", "video", "base", p.BaseResourceID, 0, clock.BaseMs))
	}
	if _, err := clock.frameCounts(); err != nil {
		return out, err
	}
	out.DurationMs = clock.atMs(clock.TotalSamples)
	for i, part := range state.Parts {
		info, err := s.videoSeriesVideoInfo(userID, part.ResourceID)
		if err != nil {
			return out, err
		}
		if i == 0 {
			out.Width, out.Height = videoSeriesMergeSize(p, info)
		}
		start := clock.atMs(clock.Boundaries[i])
		keep := clock.atMs(clock.Boundaries[i+1]) - start
		if p.Parts[i].UseMs != keep {
			return out, BadAuthRequest("分段取用时长与配音不符，请重新核对切点")
		}
		if info.DurationMs+(1000+renderFPS-1)/renderFPS < keep {
			return out, BadAuthRequest(fmt.Sprintf("第 %d 段画面短于配音，请补足该段后再合成", i+1))
		}
		clip := narrationClip(fmt.Sprintf("part-%d", i+1), "video", "series", part.ResourceID, start, keep)
		clip.SourceDurationMs = info.DurationMs
		out.Clips = append(out.Clips, clip)
	}
	out.Clips = append(out.Clips, narrationClip("narration", "audio", "narration", n.ResourceID, clock.BaseMs, out.DurationMs-clock.BaseMs))
	for i, cue := range n.Cues {
		start := clock.BaseMs + narrationSubtitleMs(cue.StartSample, int64(n.SampleRate))
		end := clock.BaseMs + narrationSubtitleMs(cue.EndSample, int64(n.SampleRate))
		if start < clock.BaseMs || end <= start || end > out.DurationMs {
			return out, BadAuthRequest("字幕超出配音范围或不足一毫秒，请调整时间")
		}
		out.Clips = append(out.Clips, renderClip{ID: fmt.Sprintf("cue-%d", i+1), Kind: "subtitle", TrackID: "captions", Text: cue.Text, StartMs: start, DurationMs: end - start})
	}
	return out, nil
}

// 同一后端实例只运行一份数字人重渲染。每次仅打开一个来源视频，
// 单独保留续拍原片用于最后接入原声，其他来源落盘文件逐个释放。
var narrationRenderSlot = make(chan struct{}, 1)

func (w *taskWorkerCoordinator) processNarrationRender(ctx context.Context, task *model.Task, plan renderPlan, clock *narrationRenderClock, bin string) error {
	fail := func(stage string, err error) error {
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		return w.failTimelineTask(task, stage, renderFailureReason(err))
	}
	counts, err := clock.frameCounts()
	if err != nil {
		return fail("配音计划无效", err)
	}
	if task.ProjectID != "" || len(plan.Segments) != len(counts) || len(plan.AudioOverlays) != 1 || planDurationMs(plan) != clock.atMs(clock.TotalSamples) {
		return fail("配音计划无效", BadAuthRequest("配音母轨与分段画面不匹配"))
	}
	overlay := &plan.AudioOverlays[0]
	audioID, ok := mediaResourceID(overlay.Clip)
	if !ok || overlay.Clip.StartMs != clock.BaseMs || overlay.DurationMs != planDurationMs(plan)-clock.BaseMs {
		return fail("配音计划无效", BadAuthRequest("配音母轨缺失或时长不符"))
	}
	select {
	case narrationRenderSlot <- struct{}{}:
		defer func() { <-narrationRenderSlot }()
	case <-ctx.Done():
		return fail("合成已中止", ctx.Err())
	}
	if err = w.progress(task, "正在核对配音…", 10); err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "yingce-narration-render-*")
	if err != nil {
		return fail("准备合成失败", err)
	}
	defer os.RemoveAll(dir)
	s := w.service
	audio, version, err := s.narrationSource(task.UserID, audioID)
	if err != nil {
		return fail("无法读取原配音", err)
	}
	if version != clock.Fingerprint {
		return fail("配音已变化", BadAuthRequest("请重新分析原配音"))
	}
	path, err := s.narrationInput(ctx, audio, dir)
	if err != nil {
		return fail("读取原配音失败", err)
	}
	path, err = filepath.Abs(path)
	if err != nil {
		return fail("读取原配音失败", err)
	}
	overlay.Source = &renderSource{ResourceID: audioID, Clip: overlay.Clip, Path: path}
	plan.PropagateID = task.ID
	var manifest strings.Builder
	var frames int64
	for i, seg := range plan.Segments {
		if err = w.progress(task, fmt.Sprintf("正在合成画面 %d/%d", i+1, len(counts)), 12+58*i/len(counts)); err != nil {
			return err
		}
		base := clock.BaseMs > 0 && i == 0
		if seg.Kind != "video" || (seg.Clip.ID == "base") != base || !base && seg.Clip.Volume >= 0 {
			return fail("分段画面无效", BadAuthRequest("原片或分段静音轨无效"))
		}
		// 子切片共享底层数组，保留真实来源尺寸和 AIGC 记录供成片追溯。
		piece := renderPlan{Segments: plan.Segments[i : i+1]}
		_, cleanup, err := materializeRenderSources(ctx, s, task.UserID, &piece)
		if err != nil {
			return fail("准备分段画面失败", err)
		}
		if base {
			defer cleanup()
		}
		name := fmt.Sprintf("part-%03d.mp4", i+1)
		err = encodeNarrationVideo(ctx, bin, plan, i, counts[i], filepath.Join(dir, name))
		if !base {
			cleanup()
		}
		if err != nil {
			return fail(fmt.Sprintf("第 %d 段画面合成失败", i+1), err)
		}
		frames += counts[i]
		fmt.Fprintf(&manifest, "file '%s'\nduration %.9f\n", name, float64(counts[i])/renderFPS)
	}
	if err = os.WriteFile(filepath.Join(dir, "parts.ffconcat"), []byte(manifest.String()), 0600); err != nil {
		return fail("写入拼接清单失败", err)
	}
	if err = w.progress(task, "正在接入完整配音…", 73); err != nil {
		return err
	}
	if err = muxNarration(ctx, bin, dir, plan, clock); err != nil {
		return fail("合并原配音失败", err)
	}
	if err = w.progress(task, "正在核验画面帧数和音轨时长…", 80); err != nil {
		return err
	}
	duration, err := verifyNarrationOutput(ctx, filepath.Join(dir, "render-output.mp4"), frames, clock)
	if err != nil {
		return fail("合成校验失败", err)
	}
	version, err = s.narrationAudioFingerprint(task.UserID, audioID)
	if err != nil {
		return fail("复核原配音失败", err)
	}
	if version != clock.Fingerprint {
		return fail("配音已变化", BadAuthRequest("合成期间配音发生变化，请重新核对"))
	}
	return w.saveTimelineRender(task, plan, dir, duration)
}

func encodeNarrationVideo(ctx context.Context, bin string, plan renderPlan, index int, frames int64, target string) error {
	source := plan.Segments[index].Source
	if source == nil || source.Path == "" {
		return BadAuthRequest("缺少画面来源")
	}
	width, height := plan.size()
	scale := renderFitFilter(renderSegmentFit(plan.Fit, source, width, height), width, height)
	// 最多补一帧容纳帧率换算差。缺口更大时终检会发现短片并拒绝交付。
	filter := fmt.Sprintf("setpts=PTS-STARTPTS,fps=%d,%s,setsar=1,format=yuv420p,tpad=stop_mode=clone:stop=1", renderFPS, scale)
	cmd := hideCommandWindow(exec.CommandContext(ctx, bin, "-nostdin", "-v", "error", "-xerror", "-threads", "1", "-filter_threads", "1",
		"-protocol_whitelist", "file", "-i", source.Path, "-map", "0:v:0", "-an", "-sn", "-dn", "-map_metadata", "-1",
		"-vf", filter, "-frames:v", strconv.FormatInt(frames, 10), "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency",
		"-crf", "20", "-threads", "2", "-bf", "0", "-video_track_timescale", "90000", "-movie_timescale", "90000", target))
	if err := cmd.Run(); err != nil {
		return renderCommandFailure(err, "无法解码画面或编码 H.264，请检查来源视频与 FFmpeg 环境")
	}
	return nil
}

// 只拼接同规格的无声视频，原声仅在最末一步编码一次。续拍原片没有声音时
// 保留相同长度的空白；绝不让生成视频的丢帧或静音改变母轨位置。
func muxNarration(ctx context.Context, bin, dir string, plan renderPlan, clock *narrationRenderClock) error {
	args := []string{"-nostdin", "-v", "error", "-xerror", "-filter_complex_threads", "1", "-protocol_whitelist", "file",
		"-f", "concat", "-safe", "1", "-i", filepath.Join(dir, "parts.ffconcat"),
		"-threads", "1", "-protocol_whitelist", "file", "-i", plan.AudioOverlays[0].Source.Path}
	format := fmt.Sprintf("aformat=sample_fmts=fltp:sample_rates=%d:channel_layouts=stereo", renderSampleRate)
	// 先在原采样率上按分析阶段验证过的有效长度裁掉编码填充，再重采样。
	filter := fmt.Sprintf("[1:a:0]atrim=end_sample=%d,asetpts=N/SR/TB,%s", clock.TotalSamples, format)
	if clock.BaseMs > 0 {
		base := plan.Segments[0].Source.Path
		probe := hideCommandWindow(exec.CommandContext(ctx, "ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=index", "-of", "csv=p=0", base))
		data, err := probe.Output()
		if err != nil {
			return BadAuthRequest("无法核实续拍原片的音轨")
		}
		samples := (clock.BaseMs*renderSampleRate + 500) / 1000
		if len(strings.TrimSpace(string(data))) == 0 {
			filter += fmt.Sprintf(",adelay=%dS:all=1", samples)
		} else {
			args = append(args, "-threads", "1", "-protocol_whitelist", "file", "-i", base)
			filter += fmt.Sprintf("[voice];[2:a:0]aresample=%d:async=1:first_pts=0,%s,apad,atrim=end_sample=%d,asetpts=N/SR/TB[base];[base][voice]concat=n=2:v=0:a=1,asetpts=N/SR/TB", renderSampleRate, format, samples)
		}
	}
	args = append(args, "-filter_complex", filter+"[sound]", "-map", "0:v:0", "-map", "[sound]", "-c:v", "copy", "-c:a", "aac", "-threads", "1", "-b:a", "192k",
		"-map_metadata", "-1", "-map_chapters", "-1", "-metadata", "AIGC="+renderAIGCJSON(plan), "-metadata", "comment="+renderAIGCComment,
		"-movflags", "+faststart+use_metadata_tags", "-movie_timescale", "90000", filepath.Join(dir, "render-output.mp4"))
	if err := hideCommandWindow(exec.CommandContext(ctx, bin, args...)).Run(); err != nil {
		return renderCommandFailure(err, "画面或原音轨无法拼接，请检查素材与 FFmpeg 环境")
	}
	return nil
}

func renderCommandFailure(err error, reason string) error {
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return BadAuthRequest(reason)
	}
	return err
}

// 对最终文件独立解码核验，检查实际帧数、两路起始时间与时长、音频采样总数。
// AAC 的最后一个编码包最多带 1023 个填充采样，不能按包数判定母轨被拉长。
func verifyNarrationOutput(ctx context.Context, path string, frames int64, clock *narrationRenderClock) (int64, error) {
	cmd := hideCommandWindow(exec.CommandContext(ctx, "ffprobe", "-v", "error", "-threads", "1", "-count_frames",
		"-show_entries", "stream=codec_type,nb_read_frames,start_time,duration,sample_rate:frame=media_type,best_effort_timestamp_time,nb_samples:format=duration",
		"-of", "json", path))
	data, err := cmd.Output()
	if err != nil {
		return 0, BadAuthRequest("FFprobe 无法读取成片，请重试合成")
	}
	var result struct {
		Streams []struct {
			Type     string `json:"codec_type"`
			Frames   string `json:"nb_read_frames"`
			Start    string `json:"start_time"`
			Duration string `json:"duration"`
			Rate     string `json:"sample_rate"`
		} `json:"streams"`
		Frames []struct {
			Kind    string `json:"media_type"`
			Time    string `json:"best_effort_timestamp_time"`
			Samples int64  `json:"nb_samples"`
		} `json:"frames"`
		Format struct {
			Duration string `json:"duration"`
		} `json:"format"`
	}
	invalid := BadAuthRequest("画面帧数或配音时长不符，请检查缺失的片段后重试合成")
	if json.Unmarshal(data, &result) != nil || len(result.Streams) != 2 {
		return 0, invalid
	}
	target := float64(clock.BaseMs)/1000 + float64(clock.TotalSamples)/float64(clock.SampleRate)
	var videoOK, audioOK bool
	for _, stream := range result.Streams {
		start, e := strconv.ParseFloat(stream.Start, 64)
		duration, d := strconv.ParseFloat(stream.Duration, 64)
		if e != nil || d != nil || !(math.Abs(start) <= 0.001 && math.Abs(duration-target) <= 1.0/renderFPS) {
			return 0, invalid
		}
		switch stream.Type {
		case "video":
			videoOK = stream.Frames == strconv.FormatInt(frames, 10)
		case "audio":
			audioOK = stream.Rate == strconv.Itoa(renderSampleRate) && math.Abs(duration-target) <= 0.002
		}
	}
	// 片首和片尾正确并不能证明中间没有接缝漂移，逐帧核对展示时间。
	var decoded, pictures int64
	for _, frame := range result.Frames {
		at, parseErr := strconv.ParseFloat(frame.Time, 64)
		if parseErr != nil || math.IsNaN(at) || math.IsInf(at, 0) {
			return 0, invalid
		}
		switch frame.Kind {
		case "video":
			if math.Abs(at-float64(pictures)/renderFPS) > 1.0/renderFPS {
				return 0, invalid
			}
			pictures++
		case "audio":
			if frame.Samples <= 0 || math.Abs(at-float64(decoded)/renderSampleRate) > 1.0/renderFPS {
				return 0, invalid
			}
			decoded += frame.Samples
		}
	}
	expected := int64(math.Round(target * renderSampleRate))
	duration, err := strconv.ParseFloat(result.Format.Duration, 64)
	if !videoOK || !audioOK || pictures != frames || decoded < expected-2 || decoded > expected+1025 || err != nil || !(math.Abs(duration-target) <= 1.0/renderFPS) {
		return 0, invalid
	}
	return int64(math.Round(duration * 1000)), nil
}
