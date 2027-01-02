package app

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"yingce/backend/internal/model"
	remakeruntime "yingce/backend/remake-runtime"
)

type professionalSource struct {
	SHA256   string              `json:"sha256"`
	HasAudio bool                `json:"hasAudio"`
	Audio    bool                `json:"audio"`
	Rendered *professionalSource `json:"rendered,omitempty"`
}

type professionalReceipt struct {
	Source       string `json:"source"`
	Stream       *int   `json:"stream"`
	TimeBase     string `json:"timeBase"`
	Frames       int64  `json:"frames"`
	Sampling     string `json:"sampling"`
	Segmentation string `json:"segmentation"`
	Plan         string `json:"plan"`
}

type professionalOutput struct {
	Rejected           string               `json:"rejected"`
	Version            string               `json:"version"`
	Toolchain          string               `json:"toolchain"`
	SubmissionEligible *bool                `json:"submission_eligible"`
	Receipt            professionalReceipt  `json:"receipt"`
	Rendered           *professionalReceipt `json:"rendered"`
	Comparison         string               `json:"comparison"`
	Plan               remakePlan           `json:"plan"`
	Shots              []RemakeShotEvidence `json:"shots"`
}

type remakeProfessionalBinding struct {
	Runtime   string               `json:"runtime"`
	Tools     string               `json:"tools"`
	Reference professionalReceipt  `json:"reference"`
	Rendered  *professionalReceipt `json:"rendered,omitempty"`
}

type professionalCache struct {
	*RemakeMediaAnalysis
	Binding *remakeProfessionalBinding `json:"_binding"`
	Digest  string                     `json:"_digest"`
}

func (c professionalCache) fingerprint(job *model.RemakeMediaJob) string {
	body, err := json.Marshal([]any{job.UserID, job.ResourceID, job.Variant, c.Binding, c.RemakeMediaAnalysis})
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

func encodeRemakeResult(job *model.RemakeMediaJob, result *RemakeMediaAnalysis) ([]byte, error) {
	if result.Enhancement == nil || result.Enhancement.binding == nil {
		return json.Marshal(result)
	}
	cache := professionalCache{RemakeMediaAnalysis: result, Binding: result.Enhancement.binding}
	cache.Digest = cache.fingerprint(job)
	return json.Marshal(cache)
}

// The existing unique key includes owner and immutable resource ID. Fit a
// 128-bit deployment/source revision and the optional "-audio" in 32 bytes.
func professionalVariant(source, other *model.Resource) string {
	fields := []any{remakeruntime.Version(), "full/v:0/224/limit3"}
	for _, r := range []*model.Resource{source, other} {
		if r != nil {
			fields = append(fields, r.ID, r.ObjectID, r.ObjectKey, r.Size, r.ContentSHA256, r.ETag)
		}
	}
	ffmpeg, _ := renderFfmpegBinary()
	probe, _ := exec.LookPath("ffprobe")
	for _, name := range []string{remakeInterpreter(), ffmpeg, probe} {
		if st, err := os.Stat(name); err == nil {
			fields = append(fields, name, st.Size(), st.ModTime().UnixNano())
		}
	}
	body, _ := json.Marshal(fields)
	key := sha256.Sum256(body)
	return "p51-" + base64.RawURLEncoding.EncodeToString(key[:16])
}

func reusableProfessional(job *model.RemakeMediaJob, result *RemakeMediaAnalysis, rendered string) bool {
	if result == nil || result.Enhancement == nil || job.LeaseUntil.Before(time.Now().Add(-30*24*time.Hour)) {
		return false
	}
	e := result.Enhancement
	if e.Version != "5.1" || e.RequestedMode != "professional" || e.ActualMode != "professional" ||
		(e.Status != "ready" && e.Status != "review") || len(e.Shots) != len(result.Shots) {
		return false
	}
	if (rendered != "") != (e.Comparison != nil) || e.Comparison != nil && e.Comparison.ResourceID != rendered {
		return false
	}
	var cache professionalCache
	if json.Unmarshal([]byte(job.ResultJSON), &cache) != nil || cache.Binding == nil || cache.Binding.Runtime != remakeruntime.Version() ||
		!remakeDigest(cache.Digest) || cache.fingerprint(job) != cache.Digest {
		return false
	}
	for i, shot := range result.Shots {
		v := e.Shots[i]
		if shot.Index != i+1 || v.Index != shot.Index || v.StartMs != shot.StartMs || v.EndMs != shot.EndMs {
			return false
		}
	}
	return true
}

func remakeDigest(value string) bool {
	_, err := hex.DecodeString(value)
	return len(value) == 64 && err == nil
}

func (r professionalReceipt) valid(src *professionalSource) bool {
	a, b, ok := strings.Cut(r.TimeBase, "/")
	num, _ := strconv.ParseUint(a, 10, 32)
	den, _ := strconv.ParseUint(b, 10, 32)
	return ok && num > 0 && den > 0 && r.Stream != nil && *r.Stream >= 0 && r.Frames > 0 && r.Frames <= 72000 &&
		remakeDigest(r.Source) && r.Source == src.SHA256 && remakeDigest(r.Sampling) && remakeDigest(r.Segmentation) && remakeDigest(r.Plan)
}

func (o *professionalOutput) valid(src *professionalSource) bool {
	p := o.Plan
	if o.Version != "5.1" || !remakeDigest(o.Toolchain) || o.SubmissionEligible == nil || *o.SubmissionEligible || !o.Receipt.valid(src) ||
		(o.Rendered != nil) != (src.Rendered != nil) || o.Rendered != nil && (!o.Rendered.valid(src.Rendered) || o.Comparison == "") ||
		p.DurationMs <= 0 || p.DurationMs > maxRemakeDurationMs || p.FPS <= 0 || math.IsInf(p.FPS, 0) || math.IsNaN(p.FPS) ||
		len(p.Shots) == 0 || len(p.Shots) > 240 || len(p.Shots) != len(o.Shots) {
		return false
	}
	var end int64
	previous := int64(-1)
	for i, s := range p.Shots {
		v := o.Shots[i]
		if v.Index != i+1 || v.StartMs != s.StartMs || v.EndMs != s.EndMs || s.StartMs != end || s.EndMs <= end || s.EndMs > p.DurationMs ||
			len(s.Frames) < 3 || int64(len(s.Frames)-3) > (s.EndMs-s.StartMs-1)/5000 || !src.Audio && v.AudioVisual != "" {
			return false
		}
		first, middle, last := s.Frames[0], s.Frames[1], s.Frames[2]
		if first[0] <= previous || first[0] > middle[0] || middle[0] > last[0] || last[0] >= o.Receipt.Frames ||
			first[1] > middle[1] || middle[1] > last[1] {
			return false
		}
		for j, f := range s.Frames {
			if f[0] < first[0] || f[0] > last[0] || f[1] < s.StartMs || f[1] >= s.EndMs {
				return false
			}
			if j >= 3 && (f[0] == first[0] || f[0] == middle[0] || f[0] == last[0] || j > 3 && f[0] <= s.Frames[j-1][0]) {
				return false
			}
		}
		previous, end = last[0], s.EndMs
	}
	return end == p.DurationMs
}

type remakeQualityRejection struct {
	code, message string
}

func (r *remakeQualityRejection) Error() string { return r.message }

func rejectRemakeQuality(code, message string) error {
	return WrapAppError(400, message, &remakeQualityRejection{code: code, message: message})
}

func (s *Service) observeRemakeQuality(ctx context.Context, job *model.RemakeMediaJob, rendered string, rejected *remakeQualityRejection, result *RemakeEnhancement, at time.Time) {
	signal := qualitySignal{
		Source: "remake", UserID: job.UserID, RefType: "remake_source", RefID: job.ResourceID,
		EventID: job.ID, EvidenceRefID: job.ID, ObservedAt: at,
	}
	if rendered != "" {
		signal.RefType, signal.RefID = "remake_comparison", job.ResourceID+":"+rendered
	}
	switch {
	case rejected != nil:
		signal.Code, signal.Severity, signal.Summary = rejected.code, "error", rejected.message
	case result == nil || result.ActualMode != "professional":
		// 基础拆镜无法证明专业分析问题已解决。
		return
	case result.Status == "review":
		signal.Code, signal.Severity = "shot_review", "warning"
		signal.Summary = "专业复刻分析发现部分镜头观测需人工复核。"
	case result.Status == "ready":
		signal.Clean = true
	default:
		return
	}
	s.observeQuality(ctx, signal)
}

func (s *Service) planProfessional(ctx context.Context, userID, dir, rendered string, src *professionalSource) (*remakePlan, *RemakeEnhancement, error) {
	extra := &RemakeEnhancement{RequestedMode: "professional", ActualMode: "professional", Status: "ready", Version: "5.1"}
	if rendered != "" {
		sub := filepath.Join(dir, "second")
		if err := os.Mkdir(sub, 0700); err != nil {
			return nil, nil, err
		}
		src.Rendered = &professionalSource{}
		if err := s.writeRemakeSource(ctx, userID, rendered, sub, src.Rendered); err != nil {
			return nil, nil, err
		}
		if src.SHA256 == src.Rendered.SHA256 {
			return nil, nil, BadAuthRequest("原片和成片内容相同，无法比较")
		}
		_, has, err := probeRemakeSource(ctx, sub)
		if err != nil {
			return nil, nil, err
		}
		src.Rendered.HasAudio = has
		if err = os.Rename(filepath.Join(sub, "source.mp4"), filepath.Join(dir, "rendered.mp4")); err != nil {
			return nil, nil, err
		}
		extra.Comparison = &RemakeComparison{ResourceID: rendered, Status: "unknown"}
	}
	request, err := json.Marshal(src)
	if err != nil {
		return nil, nil, err
	}
	data, err := runRemakeProfessional(ctx, "video", dir, request)
	if ctx.Err() != nil {
		return nil, nil, ctx.Err()
	}
	if errors.Is(err, errRemakeUnavailable) {
		extra.ActualMode, extra.Status, extra.Reason, extra.Version = "standard", "fallback", "专业分析暂不可用，已自动使用基础拆镜。", ""
		return nil, extra, nil
	}
	var out professionalOutput
	if errors.Is(err, context.DeadlineExceeded) {
		return nil, nil, BadAuthRequest("专业分析超时，请截取较短片段")
	}
	if err != nil || json.Unmarshal(data, &out) != nil {
		return nil, nil, BadAuthRequest(errRemakeUntrusted.Error())
	}
	switch out.Rejected {
	case "A42_REVIEW":
		return nil, nil, rejectRemakeQuality(out.Rejected, "采样计划存在未确认的切点，请人工复核原片")
	case "NO_CLEAN_SAMPLE":
		return nil, nil, rejectRemakeQuality(out.Rejected, "部分镜头没有可安全采样的画面，请人工复核")
	case "UNREPRESENTABLE_SHOT_MS", "UNVERIFIED_CUTS", "SOURCE_SPAN":
		return nil, nil, rejectRemakeQuality(out.Rejected, "无法验证完整视频的分镜和展示时间，请核对原片")
	case "SHOT_LIMIT":
		return nil, nil, rejectRemakeQuality(out.Rejected, "视频超过 240 个镜头，请分段分析")
	case "FRAME_LIMIT":
		return nil, nil, rejectRemakeQuality(out.Rejected, "视频超过 72000 帧，请分段分析")
	}
	if out.Rejected != "" || !out.valid(src) {
		return nil, nil, BadAuthRequest(errRemakeUntrusted.Error())
	}
	extra.binding = &remakeProfessionalBinding{Runtime: remakeruntime.Version(), Tools: out.Toolchain, Reference: out.Receipt, Rendered: out.Rendered}
	extra.Shots = out.Shots
	for _, shot := range out.Shots {
		if len(shot.ReviewReasons) > 0 {
			extra.Status, extra.Reason = "review", "安全采样已核对，部分镜头观测需人工复核"
			break
		}
	}
	if extra.Comparison != nil {
		if err := s.remakeSource(userID, rendered); err != nil {
			return nil, nil, err
		}
		extra.Comparison.Status = "measured"
		extra.Comparison.Summary = out.Comparison
	}
	return &out.Plan, extra, nil
}
