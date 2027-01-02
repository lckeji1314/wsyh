package app

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"time"
)

// Mirror the 1-based shot numbers in the remake manifest. A range uses
// [startMs,endMs); the anomaly label is a user's hint, never a capability.
type AgentVisionTarget struct {
	ShotIndex int    `json:"shotIndex,omitempty"`
	StartMS   int64  `json:"startMs,omitempty"`
	EndMS     int64  `json:"endMs,omitempty"`
	AnomalyID string `json:"anomalyId,omitempty"`
}

func (t AgentVisionTarget) valid() bool {
	if t.AnomalyID != "" && validateMemorySelector(t.AnomalyID, 64) != nil {
		return false
	}
	if t.ShotIndex != 0 {
		return t.ShotIndex > 0 && t.ShotIndex <= 240 && t.StartMS == 0 && t.EndMS == 0
	}
	return t.StartMS >= 0 && t.EndMS > t.StartMS && t.EndMS <= maxRemakeDurationMs
}

type AgentVisionRange struct {
	StartMS int64 `json:"startMs"`
	EndMS   int64 `json:"endMs"`
}

type AgentVisionCoverage struct {
	AgentVisionRange
	DurationMS       int64              `json:"durationMs"`
	ShotIndex        int                `json:"shotIndex,omitempty"`
	AnomalyID        string             `json:"anomalyId,omitempty"`
	SampledTimesMS   []int64            `json:"sampledTimesMs"`
	UnverifiedRanges []AgentVisionRange `json:"unverifiedRanges"`
}

func projectVisionRange(analysis *RemakeMediaAnalysis, target *AgentVisionTarget) (AgentVisionRange, error) {
	if target == nil {
		return AgentVisionRange{0, analysis.DurationMs}, nil
	}
	if !target.valid() || target.EndMS > analysis.DurationMs || target.ShotIndex > len(analysis.Shots) {
		return AgentVisionRange{}, BadAuthRequest("核验镜头或时间段超出已确认的视频范围")
	}
	if target.ShotIndex > 0 {
		shot := analysis.Shots[target.ShotIndex-1]
		return AgentVisionRange{shot.StartMs, shot.EndMs}, nil
	}
	return AgentVisionRange{target.StartMS, target.EndMS}, nil
}

// Called only after the provider receipt and every per-image observation are
// verified. A sampled instant covers only that millisecond, not its neighbours.
func (b projectVisionBinding) coverage() *AgentVisionCoverage {
	if b.DurationMS <= 0 || b.Window == nil {
		return nil
	}
	c := &AgentVisionCoverage{AgentVisionRange: *b.Window, DurationMS: b.DurationMS, UnverifiedRanges: []AgentVisionRange{}}
	if b.Target != nil {
		c.ShotIndex, c.AnomalyID = b.Target.ShotIndex, b.Target.AnomalyID
	}
	var cursor int64
	for _, f := range b.Frames {
		if f.TimeMs < cursor || f.TimeMs < c.StartMS || f.TimeMs >= c.EndMS {
			return nil
		}
		if cursor < f.TimeMs {
			c.UnverifiedRanges = append(c.UnverifiedRanges, AgentVisionRange{cursor, f.TimeMs})
		}
		c.SampledTimesMS = append(c.SampledTimesMS, f.TimeMs)
		cursor = f.TimeMs + 1
	}
	if cursor < b.DurationMS {
		c.UnverifiedRanges = append(c.UnverifiedRanges, AgentVisionRange{cursor, b.DurationMS})
	}
	return c
}

var projectFramePTS = regexp.MustCompile(`showinfo[^\n]*?\bn:\s*0\s+pts:\s*([0-9]+)\s+pts_time:`)

// No frame from the existing manifest falls inside the authorized range.
// Reuse the bounded local decoder, storage quota and deduplicated resources.
// The presentation timestamp comes from the decoded frame, never a seek hint.
func (s *Service) extractProjectVisionFrame(ctx context.Context, userID, resourceID string, window AgentVisionRange) (projectVisionFrame, error) {
	var frame projectVisionFrame
	select {
	case remakeMediaSlots <- struct{}{}:
		defer func() { <-remakeMediaSlots }()
	default:
		return frame, RateLimited("视频解码繁忙，请稍后重试")
	}
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	dir, err := os.MkdirTemp("", "yingce-vision-")
	if err != nil {
		return frame, err
	}
	defer os.RemoveAll(dir)
	if err = s.copyRemakeSource(ctx, userID, resourceID, dir); err != nil {
		return frame, err
	}
	if _, _, err = probeRemakeSource(ctx, dir); err != nil {
		return frame, err
	}
	var log bytes.Buffer
	filter := fmt.Sprintf("settb=1/1000000,select='gte(pts,%d)*lt(pts,%d)',scale='min(960,iw)':'min(960,ih)':force_original_aspect_ratio=decrease,format=yuvj420p,showinfo=checksum=0", window.StartMS*1000, window.EndMS*1000)
	if err = decodeRemake(ctx, dir, &remakeLog{&log, 1 << 20}, "-map", "0:v:0", "-an", "-vf", filter, "-vsync", "0", "-frames:v", "1", "-threads", "1", "-q:v", "3", "sample.jpg"); err != nil {
		if ctx.Err() != nil {
			return frame, ctx.Err()
		}
		return frame, BadAuthRequest("指定区间补取画面失败，未发起模型核验")
	}
	match := projectFramePTS.FindSubmatch(log.Bytes())
	if len(match) != 2 {
		return frame, BadAuthRequest("指定区间内没有可读取的视频帧，请扩大时间段")
	}
	pts, err := strconv.ParseInt(string(match[1]), 10, 64)
	if err != nil || pts < window.StartMS*1000 || pts >= window.EndMS*1000 {
		return frame, BadAuthRequest("未取得区间内的有效时间戳")
	}
	if ctx.Err() != nil {
		return frame, ctx.Err()
	}
	frame.ResourceID, err = s.saveRemakeFile(userID, filepath.Join(dir, "sample.jpg"), "image", 0)
	frame.TimeMs = pts / 1000
	return frame, err
}
