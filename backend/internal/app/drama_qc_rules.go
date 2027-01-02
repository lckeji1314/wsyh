package app

import (
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"sort"
	"strings"

	"yingce/backend/internal/model"
)

const dramaQCRuleVersion = "cpu-1"

type DramaQualityIssue struct {
	Code       string  `json:"code"`
	Severity   string  `json:"severity"`
	Message    string  `json:"message"`
	StartMs    int64   `json:"startMs"`
	EndMs      int64   `json:"endMs"`
	EvidenceMs []int64 `json:"evidenceMs"`
	Suggestion string  `json:"suggestion"`
}

type dramaQCIntent struct {
	from, to   int64
	transition string
	still      bool
}

type dramaQCPlan struct {
	targetMs, cutMs int64
	sound           bool
	shots           []dramaQCIntent
}

func dramaQCIntentFor(segment model.DramaSegment, expectedSeconds int, inputJSON string, shots []model.DramaShot) dramaQCPlan {
	var input struct {
		Config struct {
			Audio any `json:"videoGenerateAudio"`
		} `json:"config"`
	}
	_ = json.Unmarshal([]byte(inputJSON), &input)
	plan := dramaQCPlan{targetMs: int64(expectedSeconds) * 1000, cutMs: segment.VideoContentDurationMs, sound: fmt.Sprint(input.Config.Audio) == "true"}
	var at int64
	for _, shot := range shots {
		if shot.SegmentIndex != segment.SegmentIndex {
			continue
		}
		end := at + max(shot.DurationMs, 0)
		// 固定机位依然可以有动态表演，只有画面明确要求定格时才豁免冻结提示。
		still := strings.Contains(shot.Action, "画面静止") || strings.Contains(shot.Action, "定格") || strings.Contains(shot.Action, "静帧")
		plan.shots = append(plan.shots, dramaQCIntent{from: at, to: end, transition: shot.Transition, still: still})
		at = end
	}
	if plan.targetMs <= 0 {
		plan.targetMs = at
	}
	return plan
}

func (p dramaQCPlan) intended(code string, at int64) bool {
	for i, shot := range p.shots {
		if code == "freeze" && shot.still && at >= shot.from && at < shot.to {
			return true
		}
		delta := at - shot.from
		if code == "jump" && i > 0 && delta >= -160 && delta <= 160 {
			return true
		}
		if delta < -250 || delta > 450 {
			continue
		}
		if (shot.transition == "fadewhite" && (code == "white" || code == "flicker" || code == "jump")) ||
			(shot.transition == "fadeblack" && (code == "black" || code == "flicker" || code == "jump")) {
			return true
		}
	}
	return false
}

func dramaQCUnavailable(reason string) (string, []DramaQualityIssue) {
	return "unavailable", []DramaQualityIssue{{Code: "unavailable", Severity: "warning", Message: reason, EvidenceMs: []int64{}, Suggestion: "检查本机媒体处理环境，再重新处理原视频或人工审片"}}
}

func evaluateDramaQC(frames []dramaQCFrame, streams dramaQCStreams, plan dramaQCPlan) (string, []DramaQualityIssue) {
	duration := streams.durationMs
	if plan.cutMs > 0 {
		duration = min(duration, plan.cutMs)
	}
	frames = frames[:sort.Search(len(frames), func(i int) bool { return frames[i].at >= duration })]
	if len(frames) < 2 || duration <= 0 {
		return dramaQCUnavailable("有效正片区间内可分析帧不足")
	}
	issues := []DramaQualityIssue{}
	status := "passed"
	add := func(code, message, suggestion string, from, to int, hard bool) {
		from = max(0, min(from, len(frames)-1))
		to = min(max(from+1, to), len(frames))
		end := duration
		if to < len(frames) {
			end = frames[to].at
		}
		evidence := []int64{frames[max(0, from-1)].at, frames[from].at, frames[(from+to-1)/2].at, frames[min(len(frames)-1, to)].at}
		severity := "warning"
		if hard {
			severity = "error"
			status = "failed"
		} else if status == "passed" {
			status = "warning"
		}
		// 有意变化和不确定的信号只交给审片。每段限制展示数量，严重问题始终优先。
		if len(issues) >= 32 {
			if !hard {
				return
			}
			issues = issues[:31]
		}
		issues = append(issues, DramaQualityIssue{Code: code, Severity: severity, Message: message, StartMs: frames[from].at, EndMs: end, EvidenceMs: slices.Compact(evidence), Suggestion: suggestion})
	}
	n := len(frames)
	target := plan.targetMs
	if plan.cutMs > 0 && (target == 0 || plan.cutMs < target) {
		target = plan.cutMs
	}
	if duration+150 < target {
		add("short", fmt.Sprintf("正片仅 %.2f 秒，目标 %.2f 秒", float64(duration)/1000, float64(target)/1000), "核对模型时长与正片出点", n-1, n, target >= 3000 && duration*10 < target*4)
	}
	if plan.sound {
		if !streams.hasAudio {
			add("audio_missing", "请求了有声视频，但没有音轨", "确认是否需保留原声，或在配音间补录", 0, n, false)
		} else if streams.audioEndMs > 0 && streams.audioEndMs+250 < duration {
			start := sort.Search(n, func(i int) bool { return frames[i].at >= streams.audioEndMs })
			add("audio_short", fmt.Sprintf("音轨比正片提前 %.2f 秒结束", float64(duration-streams.audioEndMs)/1000), "核对尾句和声音淡出位置", start, n, false)
		}
	}
	// 连续区间采用半开边界。只有整段黑屏或整段无变化沿用原来的硬质检。
	spans := func(code, message, suggestion string, hit func(int) bool) {
		for i := 0; i < n; {
			if !hit(i) || plan.intended(code, frames[i].at) {
				i++
				continue
			}
			start := i
			for i < n && hit(i) && !plan.intended(code, frames[i].at) {
				i++
			}
			if code == "freeze" {
				start = max(0, start-1)
				end := duration
				if i < n {
					end = frames[i].at
				}
				if end-frames[start].at < 1000 {
					continue
				}
			}
			// 对缓慢推进镜头和黑底字幕保留提示，只有全片都缺少有效画面证据时允许沿用自动返工。
			hard := false
			if start == 0 && i == n {
				switch code {
				case "black":
					hard = !slices.ContainsFunc(frames, func(f dramaQCFrame) bool { return f.contrast >= 4 || f.luma >= 10 })
				case "freeze":
					hard = len(frames) >= 3 && !slices.ContainsFunc(frames, func(f dramaQCFrame) bool { return f.fromFirst >= 0.8 })
				}
			}
			add(code, message, suggestion, start, i, hard)
		}
	}
	spans("black", "画面接近全黑", "检查是否有意黑场，或裁去异常区间", func(i int) bool { return frames[i].black })
	spans("white", "画面接近全白", "确认是否为闪白转场", func(i int) bool { return frames[i].white })
	spans("freeze", "连续画面几乎无变化", "核对定格意图，或仅补拍冻结区间", func(i int) bool {
		return i > 0 && !frames[i].black && !frames[i].white && !frames[i-1].black && !frames[i-1].white && frames[i].diff < 0.55
	})
	// 单帧或周期性亮度突变会迅速恢复，普通硬切不会。跳变需明显高于前后运动幅度。
	flash := func(i int) bool {
		if i == 0 || i+1 >= n {
			return false
		}
		a, b, c := frames[i-1], frames[i], frames[i+1]
		return !b.black && !b.white && c.at-a.at <= 260 && c.bridged < 14 && math.Abs(2*b.luma-a.luma-c.luma) > 55 && b.diff > 25 && c.diff > 25
	}
	spans("flicker", "亮度骤变后迅速恢复，疑似闪烁", "核对闪光意图或局部修复异常帧", flash)
	spans("jump", "相邻画面运动幅度突增，疑似跳变", "核对切点与动作连续性", func(i int) bool {
		if i < 2 || i+1 >= n || flash(i) || flash(i-1) {
			return false
		}
		a, b, c := frames[i-1], frames[i], frames[i+1]
		return !a.black && !a.white && !b.black && !b.white && b.diff > 50 && b.diff > 4*max(a.diff, c.diff)
	})
	return status, issues
}
