package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"fmt"
	"image/jpeg"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

//go:embed remake_media.py
var remakeMediaScript string

const (
	maxRemakeBytes      = 512 << 20
	maxRemakeDurationMs = 600000
	// Keep demuxing local to ordinary uploaded containers, including during probing.
	remakeFormats = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,mpegts,mpeg,ogg"
)

type remakePlan struct {
	DurationMs int64            `json:"durationMs"`
	FPS        float64          `json:"fps"`
	Shots      []remakePlanShot `json:"shots"`
	seekMs     int64
}

type remakePlanShot struct {
	StartMs int64      `json:"startMs"`
	EndMs   int64      `json:"endMs"`
	Frames  [][2]int64 `json:"frames"` // decoder frame, presentation time in ms
}

func (s *Service) copyRemakeSource(ctx context.Context, userID, resourceID, dir string) error {
	return s.writeRemakeSource(ctx, userID, resourceID, dir, nil)
}

func (s *Service) writeRemakeSource(ctx context.Context, userID, resourceID, dir string, input *professionalSource) error {
	source, body, err := s.OpenResource(userID, resourceID)
	if err != nil {
		return err
	}
	defer body.Close()
	stop := context.AfterFunc(ctx, func() { _ = body.Close() })
	defer stop()
	file, err := os.Create(filepath.Join(dir, "source.mp4"))
	if err != nil {
		return err
	}
	var dest io.Writer = file
	hash := sha256.New()
	if input != nil {
		dest = io.MultiWriter(file, hash)
	}
	n, err := io.Copy(dest, io.LimitReader(body, maxRemakeBytes+1))
	closeErr := file.Close()
	if err != nil || n != source.Size || n > maxRemakeBytes {
		return BadAuthRequest("参考视频读取不完整，请重新上传")
	}
	if input != nil {
		input.SHA256 = fmt.Sprintf("%x", hash.Sum(nil))
		if source.ContentSHA256 != "" && !strings.EqualFold(input.SHA256, source.ContentSHA256) {
			return BadAuthRequest("视频内容与已上传的来源不一致，请重新核对")
		}
	}
	return closeErr
}

func probeRemakeSource(ctx context.Context, dir string) (mediaProbeInfo, bool, error) {
	var empty mediaProbeInfo
	if !mediaProbeAvailable() {
		return empty, false, errMediaProbeUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, mediaProbeTimeout)
	defer cancel()
	probe := func(stream, fields string) ([]byte, error) {
		cmd := hideCommandWindow(exec.CommandContext(ctx, "ffprobe", "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", remakeFormats, "-select_streams", stream, "-show_entries", fields, "-of", "json", "source.mp4"))
		cmd.Dir = dir
		return cmd.Output()
	}
	output, err := probe("v:0", "stream=width,height:stream_side_data=rotation:format=duration")
	if err != nil {
		return empty, false, BadAuthRequest("无法解码参考视频，请上传标准 MP4 或 WebM 文件")
	}
	info, err := parseMediaProbeOutput(output)
	if err != nil || info.Width <= 0 || info.Height <= 0 || info.DurationMs <= 0 {
		return empty, false, BadAuthRequest("无法确认视频画面或时长，请重新导出视频")
	}
	if info.DurationMs > maxRemakeDurationMs || info.Width*info.Height > 8192*4320 {
		return empty, false, BadAuthRequest("视频超过 10 分钟或 8K 分辨率，请分段或压缩后再分析")
	}
	output, err = probe("a:0", "stream=index")
	var audio struct {
		Streams []json.RawMessage `json:"streams"`
	}
	if err != nil || json.Unmarshal(output, &audio) != nil {
		return empty, false, BadAuthRequest("视频音轨信息读取失败")
	}
	return info, len(audio.Streams) > 0, nil
}

// Stop the decoder if malformed media produces excessive diagnostic output.
type remakeLog struct {
	writer    io.Writer
	remaining int
}

func (l *remakeLog) Write(b []byte) (int, error) {
	if len(b) > l.remaining {
		return 0, io.ErrShortWrite
	}
	l.remaining -= len(b)
	return l.writer.Write(b)
}

func decodeRemake(ctx context.Context, dir string, log io.Writer, args ...string) error {
	return decodeRemakeFrom(ctx, dir, 0, log, args...)
}

func decodeRemakeFrom(ctx context.Context, dir string, seekMs int64, log io.Writer, args ...string) error {
	bin, err := renderFfmpegBinary()
	if err != nil {
		return NewAppError(503, "后台视频分析需要安装 FFmpeg")
	}
	options := []string{"-hide_banner", "-nostdin", "-nostats", "-loglevel", "info", "-protocol_whitelist", "file", "-format_whitelist", remakeFormats, "-threads", "2", "-filter_threads", "1"}
	if seekMs > 0 {
		options = append(options, "-ss", fmt.Sprintf("%.3f", float64(seekMs)/1000), "-copyts", "-start_at_zero")
	}
	options = append(options, "-i", "source.mp4", "-map_metadata", "-1", "-sn", "-dn")
	cmd := hideCommandWindow(exec.CommandContext(ctx, bin, append(options, args...)...))
	cmd.Dir = dir
	cmd.Stderr = log
	return cmd.Run()
}

func planRemake(ctx context.Context, dir string, duration int64) (*remakePlan, error) {
	timing, err := os.Create(filepath.Join(dir, "timing.log"))
	if err != nil {
		return nil, err
	}
	err = decodeRemake(ctx, dir, &remakeLog{timing, 64 << 20}, "-map", "0:v:0", "-an", "-vf", "scale=16:10:flags=area,format=rgb24,showinfo=checksum=0", "-vsync", "0", "-frames:v", "72001", "-threads", "1", "-f", "rawvideo", "thumbs.rgb")
	closeErr := timing.Close()
	if err != nil || closeErr != nil {
		return nil, BadAuthRequest("视频预解码失败，请尝试标准 MP4 文件")
	}
	// 与复刻主运行时共用同一受信任解释器配置，不再按 PATH 猜测 python。
	bin := remakeInterpreter()
	if bin == "" {
		return nil, NewAppError(503, "后台视频分析需要安装 Python 3")
	}
	cmd := hideCommandWindow(exec.CommandContext(ctx, bin, "-I", "-S", "-B", "-c", remakeMediaScript, strconv.FormatInt(duration, 10)))
	cmd.Dir = dir
	output, err := cmd.Output()
	if exit, ok := err.(*exec.ExitError); ok && exit.ExitCode() == 3 {
		return nil, BadAuthRequest("视频超过 72000 帧、240 个镜头或 10 分钟，请分段分析")
	}
	var plan remakePlan
	if err != nil || json.Unmarshal(output, &plan) != nil || len(plan.Shots) == 0 || plan.DurationMs > maxRemakeDurationMs {
		return nil, BadAuthRequest("视频镜头时间轴解析失败，请检查源文件")
	}
	return &plan, nil
}

// Balanced selection avoids a deeply nested filter for long or fast-cut videos.
// Both decoding passes use the same source frame numbers, without FPS conversion.
func remakeSelection(indices []int64) string {
	if len(indices) == 1 {
		return fmt.Sprintf("eq(n,%d)", indices[0])
	}
	mid := len(indices) / 2
	return "(" + remakeSelection(indices[:mid]) + "+" + remakeSelection(indices[mid:]) + ")"
}

func (s *Service) saveRemakeFile(userID, path, kind string, duration int64) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	var width, height int
	if kind == "image" {
		cfg, err := jpeg.DecodeConfig(file)
		if err != nil {
			return "", err
		}
		width, height = cfg.Width, cfg.Height
		if _, err = file.Seek(0, io.SeekStart); err != nil {
			return "", err
		}
	}
	// Re-analysis of the same frame, even in a different audio mode, reuses the
	// stored object. Generated frames and audio use the strict storage quota.
	digest := sha256.New()
	n, err := io.Copy(digest, file)
	if err != nil {
		return "", err
	}
	key := fmt.Sprintf("remake:%s:%x", kind, digest.Sum(nil))
	resource, err := s.UploadGeneratedResourceFile(userID, filepath.Base(path), n, kind, width, height, duration, file, key)
	if err != nil {
		return "", err
	}
	return resource.ID, nil
}

func (s *Service) remakeFrames(ctx context.Context, userID, dir string, plan *remakePlan, report func(string)) ([]RemakeMediaShot, error) {
	var indices []int64
	for _, shot := range plan.Shots {
		if len(shot.Frames) < 3 {
			return nil, BadAuthRequest("镜头画面不完整，请重新分析")
		}
		for _, f := range shot.Frames {
			indices = append(indices, f[0])
		}
	}
	slices.Sort(indices)
	indices = slices.Compact(indices)
	filter := "select='" + remakeSelection(indices) + "',scale='min(960,iw)':'min(960,ih)':force_original_aspect_ratio=decrease,format=yuvj420p"
	if err := decodeRemakeFrom(ctx, dir, plan.seekMs, nil, "-map", "0:v:0", "-an", "-vf", filter, "-vsync", "0", "-frames:v", strconv.Itoa(len(indices)), "-threads", "1", "-q:v", "3", "frame-%04d.jpg"); err != nil {
		return nil, BadAuthRequest("关键帧解码失败，请检查视频编码")
	}
	ids := make(map[int64]string, len(indices))
	for i, index := range indices {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if i%20 == 0 {
			report(fmt.Sprintf("正在保存关键帧 %d/%d", i+1, len(indices)))
		}
		id, err := s.saveRemakeFile(userID, filepath.Join(dir, fmt.Sprintf("frame-%04d.jpg", i+1)), "image", 0)
		if err != nil {
			return nil, err
		}
		ids[index] = id
	}
	shots := make([]RemakeMediaShot, 0, len(plan.Shots))
	for i, shot := range plan.Shots {
		frames := make([]RemakeMediaFrame, 0, len(shot.Frames))
		for _, f := range shot.Frames {
			frames = append(frames, RemakeMediaFrame{ResourceID: ids[f[0]], TimeMs: f[1]})
		}
		shots = append(shots, RemakeMediaShot{Index: i + 1, StartMs: shot.StartMs, EndMs: shot.EndMs, First: frames[0], Middle: frames[1], Last: frames[2], Samples: frames[3:]})
	}
	return shots, nil
}

var remakeSilenceEvent = regexp.MustCompile(`(?m)^\[[^\]]*silencedetect[^\]]*\]\s+silence_(start|end):\s*([0-9.eE+-]+)`)

func (s *Service) remakeAudio(ctx context.Context, userID, dir string, extract bool, result *RemakeMediaAnalysis) error {
	var log bytes.Buffer
	// WAV has no presentation timestamps. Fill leading and trailing gaps on the
	// original timeline before detecting silence and exporting the audio track.
	duration := fmt.Sprintf("%.3f", float64(result.DurationMs)/1000)
	filter := "aresample=16000:async=1:first_pts=0,apad=whole_dur=" + duration + ",atrim=duration=" + duration + ",silencedetect=noise=-38dB:d=0.4"
	args := []string{"-map", "0:a:0", "-vn", "-af", filter, "-ac", "1", "-ar", "16000", "-t", duration}
	if extract {
		args = append(args, "-c:a", "pcm_s16le", "audio.wav")
	} else {
		args = append(args, "-f", "null", "-")
	}
	if err := decodeRemake(ctx, dir, &remakeLog{&log, 2 << 20}, args...); err != nil {
		return BadAuthRequest("参考视频音频解码失败")
	}
	start := int64(-1)
	for _, event := range remakeSilenceEvent.FindAllSubmatch(log.Bytes(), -1) {
		sec, err := strconv.ParseFloat(string(event[2]), 64)
		if err != nil {
			continue
		}
		t := max(int64(0), min(result.DurationMs, int64(math.Round(sec*1000))))
		if string(event[1]) == "start" {
			start = t
		} else if start >= 0 && t > start {
			result.Silences = append(result.Silences, remakeSilence{StartMs: start, EndMs: t})
			start = -1
		}
	}
	if extract {
		path := filepath.Join(dir, "audio.wav")
		probe, err := probeMediaFile(ctx, path)
		if err != nil || probe.DurationMs <= 0 || math.Abs(float64(probe.DurationMs-result.DurationMs)) > 1 {
			return BadAuthRequest("导出音轨与画面时长不一致，请重新导出原片")
		}
		id, err := s.saveRemakeFile(userID, path, "audio", probe.DurationMs)
		if err != nil {
			return err
		}
		result.AudioResourceID = id
	}
	return nil
}

func (s *Service) extractRemakeEvidence(ctx context.Context, userID, resourceID string, audio, professional bool, rendered string, report func(string)) (*RemakeMediaAnalysis, error) {
	dir, err := os.MkdirTemp("", "yingce-remake-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	var input *professionalSource
	if professional {
		input = &professionalSource{Audio: audio}
	}
	if err = s.writeRemakeSource(ctx, userID, resourceID, dir, input); err != nil {
		return nil, err
	}
	if _, err = renderFfmpegBinary(); err != nil || !mediaProbeAvailable() {
		return nil, NewAppError(503, "后台需安装 FFmpeg 和 ffprobe")
	}
	info, hasAudio, err := probeRemakeSource(ctx, dir)
	if err != nil {
		return nil, err
	}
	var plan *remakePlan
	var extra *RemakeEnhancement
	if professional {
		input.HasAudio = hasAudio
		report("正在核对专业拆镜、时间轴与安全采样")
		plan, extra, err = s.planProfessional(ctx, userID, dir, rendered, input)
		if err != nil {
			return nil, err
		}
	}
	if plan == nil {
		report("正在检测镜头变化与时间轴")
		plan, err = planRemake(ctx, dir, info.DurationMs)
	}
	if err != nil {
		return nil, err
	}
	result := &RemakeMediaAnalysis{ResourceID: resourceID, Width: info.Width, Height: info.Height, DurationMs: plan.DurationMs, FPS: plan.FPS, HasAudio: hasAudio, Silences: []remakeSilence{}}
	result.Enhancement = extra
	if hasAudio {
		report("正在分析音轨和静音区间")
		if err = s.remakeAudio(ctx, userID, dir, audio, result); err != nil {
			return nil, err
		}
	}
	report("正在提取首帧、中间帧和尾帧")
	result.Shots, err = s.remakeFrames(ctx, userID, dir, plan, report)
	if err != nil {
		return nil, err
	}
	return result, nil
}
