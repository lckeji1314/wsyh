package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os/exec"
	"strconv"
	"time"
)

// 保留一张起始帧、三帧滑窗和每帧的数值摘要。超限或超时视为未完成，不能当作通过。
const (
	dramaQCFrameSize = 96 * 54
	dramaQCMaxFrames = 18000
)

var dramaQCSlots = make(chan struct{}, 2)

type dramaQCFrame struct {
	at                  int64
	black, white        bool
	luma, diff, bridged float64
	fromFirst, contrast float64
}

func measureDramaQCFrame(frame, prev, prev2, first []byte) dramaQCFrame {
	var dark, light, total, sumSq, diff, bridged, fromFirst int
	for i, c := range frame {
		v := int(c)
		total += v
		sumSq += v * v
		fromFirst += max(v, int(first[i])) - min(v, int(first[i]))
		if v < 12 {
			dark++
		}
		if v > 243 {
			light++
		}
		if len(prev) > 0 {
			diff += max(v, int(prev[i])) - min(v, int(prev[i]))
		}
		if len(prev2) > 0 {
			bridged += max(v, int(prev2[i])) - min(v, int(prev2[i]))
		}
	}
	n := float64(len(frame))
	luma := float64(total) / n
	return dramaQCFrame{black: dark*100 >= 98*len(frame), white: light*100 >= 98*len(frame),
		luma: luma, diff: float64(diff) / n, bridged: float64(bridged) / n,
		fromFirst: float64(fromFirst) / n, contrast: math.Sqrt(max(0, float64(sumSq)/n-luma*luma))}
}

// 从同一滤镜链读取 PTS，避免用平均帧率推算变帧率视频的证据位置。
type dramaQCPTS struct {
	partial []byte
	stamps  []int64
	invalid bool
}

func (p *dramaQCPTS) Write(data []byte) (int, error) {
	n := len(data)
	for len(data) > 0 && !p.invalid {
		line, rest, complete := bytes.Cut(data, []byte{'\n'})
		if len(p.partial)+len(line) > 64<<10 {
			p.invalid = true
			break
		}
		p.partial = append(p.partial, line...)
		if !complete {
			break
		}
		if bytes.Contains(p.partial, []byte("showinfo")) {
			if _, pts, ok := bytes.Cut(p.partial, []byte("pts_time:")); ok {
				fields := bytes.Fields(pts)
				if len(fields) == 0 || len(p.stamps) >= dramaQCMaxFrames {
					p.invalid = true
					break
				}
				seconds, err := strconv.ParseFloat(string(fields[0]), 64)
				if err != nil || math.IsNaN(seconds) || seconds < 0 || seconds > 3600 {
					p.invalid = true
					break
				}
				ms := int64(math.Round(seconds * 1000))
				if len(p.stamps) > 0 && ms < p.stamps[len(p.stamps)-1] {
					p.invalid = true
					break
				}
				p.stamps = append(p.stamps, ms)
			}
		}
		p.partial = p.partial[:0]
		data = rest
	}
	return n, nil
}

func scanDramaFrames(ctx context.Context, bin, input string) ([]dramaQCFrame, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "-nostdin", "-hide_banner", "-loglevel", "info", "-nostats", "-xerror", "-threads", "2", "-filter_threads", "1", "-protocol_whitelist", "file,pipe", "-i", input,
		"-map", "0:v:0", "-an", "-sn", "-dn", "-vf", "setpts=PTS-STARTPTS,scale=96:54:flags=area,format=gray,showinfo",
		"-vsync", "0", "-threads", "1", "-f", "rawvideo", "pipe:1")
	hideCommandWindow(cmd)
	var pts dramaQCPTS
	cmd.Stderr = &pts
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, err
	}
	var frames []dramaQCFrame
	var first [dramaQCFrameSize]byte
	var ring [3][dramaQCFrameSize]byte
	var prev, prev2 []byte
	for {
		frame := ring[len(frames)%len(ring)][:]
		_, err = io.ReadFull(pipe, frame)
		if err == io.EOF {
			break
		}
		if err != nil || len(frames) >= dramaQCMaxFrames {
			cancel()
			_ = pipe.Close()
			_ = cmd.Wait()
			return nil, errors.New("视频帧流不完整或超出检测上限")
		}
		if len(frames) == 0 {
			copy(first[:], frame)
		}
		frames = append(frames, measureDramaQCFrame(frame, prev, prev2, first[:]))
		prev2, prev = prev, frame
	}
	if err = cmd.Wait(); err != nil {
		return nil, err
	}
	if pts.invalid || len(frames) != len(pts.stamps) || len(frames) < 2 {
		return nil, errors.New("帧时间戳或有效帧不足")
	}
	for i := range frames {
		frames[i].at = pts.stamps[i]
	}
	return frames, nil
}

type dramaQCStreams struct {
	durationMs, audioEndMs int64
	hasAudio               bool
}

func probeDramaQCStreams(ctx context.Context, input string) (dramaQCStreams, error) {
	var info dramaQCStreams
	ctx, cancel := context.WithTimeout(ctx, mediaProbeTimeout)
	defer cancel()
	var doc struct {
		Streams []struct {
			Kind     string `json:"codec_type"`
			Start    string `json:"start_time"`
			Duration string `json:"duration"`
		} `json:"streams"`
		Format struct {
			Duration string `json:"duration"`
		} `json:"format"`
	}
	cmd := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-show_entries", "stream=codec_type,start_time,duration:format=duration", "-of", "json", input)
	hideCommandWindow(cmd)
	data, err := cmd.Output()
	if err != nil {
		return info, err
	}
	if err = json.Unmarshal(data, &doc); err != nil {
		return info, err
	}
	millis := func(value string) int64 {
		seconds, err := strconv.ParseFloat(value, 64)
		if err != nil || math.IsNaN(seconds) || math.Abs(seconds) > 3600 {
			return 0
		}
		return int64(math.Round(seconds * 1000))
	}
	var videoStart int64
	for _, stream := range doc.Streams {
		switch stream.Kind {
		case "video":
			if info.durationMs == 0 {
				info.durationMs = millis(stream.Duration)
				videoStart = millis(stream.Start)
			}
		case "audio":
			if !info.hasAudio {
				info.hasAudio = true
				if d := millis(stream.Duration); d > 0 {
					info.audioEndMs = millis(stream.Start) + d
				}
			}
		}
	}
	if info.durationMs <= 0 {
		info.durationMs = millis(doc.Format.Duration)
	}
	if info.audioEndMs > 0 {
		info.audioEndMs -= videoStart
	}
	if info.durationMs <= 0 {
		return info, errors.New("未能确定视频时长")
	}
	return info, nil
}

func scanDramaVideoQC(bin, input string, plan dramaQCPlan) (string, []DramaQualityIssue) {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	select {
	case dramaQCSlots <- struct{}{}:
		defer func() { <-dramaQCSlots }()
	case <-ctx.Done():
		return dramaQCUnavailable("质检等待超时")
	}
	streams, err := probeDramaQCStreams(ctx, input)
	if err != nil {
		return dramaQCUnavailable("无法探测视频与音轨信息")
	}
	frames, err := scanDramaFrames(ctx, bin, input)
	if err != nil {
		return dramaQCUnavailable("未完整解码视频或获取帧时间，请检查视频与 FFmpeg")
	}
	return evaluateDramaQC(frames, streams, plan)
}
