package app

import (
	"context"
	"strings"

	"yingce/backend/internal/model"
)

// A comparison requires a second independently authorized video. Never
// pass a caller-provided resource ID to the native analysis worker.
type productionComparison struct {
	CompareSourceIndex *int   `json:"compareSourceIndex,omitempty"`
	CompareObjectID    string `json:"compareObjectId,omitempty"`
}

type productionExtractOptions struct {
	productionComparison
	Audio bool `json:"audio,omitempty"`
}

type productionExtraction struct {
	variant      string
	rendered     string
	otherVersion string
	audio        bool
}

func (x productionExtraction) version(src productionRemakeSource) string {
	if x.variant == remakeVariant {
		// Already approved before professional analysis became the default.
		return creationHash([]any{src.version, remakeVariant, x.audio})
	}
	return creationHash([]any{src.version, x.variant, x.audio, x.rendered, x.otherVersion})
}

func (x productionExtraction) key() string {
	if x.audio {
		return x.variant + "-audio"
	}
	return x.variant
}

func (s *Service) productionExtractionFor(ctx context.Context, a productionAction, src productionRemakeSource, opt productionExtractOptions) (productionExtraction, error) {
	x := productionExtraction{audio: opt.Audio}
	source, err := s.remakeSourceRecord(a.UserID, src.media.ResourceID)
	if err != nil {
		return x, err
	}
	var other *model.Resource
	if opt.CompareSourceIndex != nil || opt.CompareObjectID != "" {
		if src.shotID != "" || opt.CompareSourceIndex != nil && opt.CompareObjectID != "" {
			return x, Forbidden("请分别选择两份完整视频")
		}
		second := a
		second.Action, second.SourceIndex, second.ObjectID, second.Version, second.ProjectID = "extract", opt.CompareSourceIndex, opt.CompareObjectID, "", ""
		selected, err := s.productionRemakeSource(ctx, second)
		if err != nil {
			return x, err
		}
		if selected.media.Kind != "video" || selected.media.ResourceID == source.ID {
			return x, BadAuthRequest("请绑定与原片不同的成片视频")
		}
		x.rendered, x.otherVersion = selected.media.ResourceID, selected.version
		other, err = s.remakeSourceRecord(a.UserID, x.rendered)
		if err != nil {
			return x, err
		}
	}
	x.variant = professionalVariant(source, other)
	return x, nil
}

// Re-read by ID before reporting a job or using its frames. The native
// professional cache authenticates the evidence and the second video.
// An unavailable runtime has no professional observations or measurements.
func (s *Service) productionMediaStatus(job *model.RemakeMediaJob, x productionExtraction) (*RemakeMediaStatus, error) {
	if job.Variant != x.key() {
		return nil, creationConflict("拆镜任务版本或音频选项已变化")
	}
	status, err := s.remakeStatus(job)
	if err != nil || status.Status != "completed" {
		return status, err
	}
	ev := status.Result
	if err := validateRemakeVideo(&mcpRemakeDraft{Source: mcpRemakeSource{ResourceID: job.ResourceID}, Evidence: ev}); err != nil {
		return nil, err
	}
	e := ev.Enhancement
	if x.variant == remakeVariant {
		if e != nil || x.rendered != "" {
			return nil, creationConflict("基础拆镜与专业分析结果不符")
		}
	} else if e == nil || (x.rendered != "") != (e.Comparison != nil) || e.Comparison != nil && e.Comparison.ResourceID != x.rendered {
		return nil, creationConflict("专业拆镜缺少对应的原片或成片依据")
	} else if e.Status == "fallback" {
		if e.RequestedMode != "professional" || e.ActualMode != "standard" || e.Version != "" || len(e.Shots) != 0 || e.Reason != "专业分析暂不可用，已自动使用基础拆镜。" ||
			e.Comparison != nil && (e.Comparison.Status != "unknown" || e.Comparison.Summary != "") {
			return nil, creationConflict("基础拆镜回退记录无法核实")
		}
	} else if !reusableProfessional(job, ev, x.rendered) || e.Comparison != nil && e.Comparison.Status != "measured" {
		return nil, creationConflict("专业拆镜结果已变化或过期，请重新核对原任务")
	}
	return status, nil
}

func describeProductionMedia(data map[string]any, ev *RemakeMediaAnalysis) {
	data["actualMode"] = "standard"
	data["requestedMode"] = "standard"
	if ev.AudioResourceID != "" {
		data["audioResourceId"] = ev.AudioResourceID
	}
	if e := ev.Enhancement; e != nil {
		data["requestedMode"], data["actualMode"], data["analysisStatus"] = e.RequestedMode, e.ActualMode, e.Status
		if e.Version != "" {
			data["analysisVersion"] = e.Version
		}
		if e.Reason != "" {
			data["notice"] = e.Reason
		}
		if e.Comparison != nil {
			data["comparison"] = e.Comparison
		}
	}
}

// Queries never submit jobs. A historical standard manifest may be
// inspected when no professional job exists, never in place of a failed,
// cancelled, expired or mismatched professional attempt.
func (s *Service) productionRemakeManifest(ctx context.Context, a productionAction, src productionRemakeSource, mediaID string, opt productionExtractOptions) (*RemakeMediaStatus, error) {
	x, err := s.productionExtractionFor(ctx, a, src, opt)
	if err != nil {
		return nil, err
	}
	repo := s.repo.WithContext(ctx)
	var job *model.RemakeMediaJob
	if mediaID != "" {
		job, err = repo.RemakeMediaByID(a.UserID, mediaID)
	} else {
		keys := []string{x.key()}
		if !opt.Audio {
			keys = append(keys, x.variant+"-audio")
		}
		if x.rendered == "" && a.Action == "timeline" {
			if !opt.Audio {
				keys = append(keys, remakeVariant)
			}
			keys = append(keys, remakeVariant+"-audio")
		}
		for _, key := range keys {
			job, err = repo.RemakeMediaSource(a.UserID, src.media.ResourceID, key)
			if job != nil || err != nil {
				break
			}
		}
	}
	if err != nil {
		return nil, projectMemoryLookup(err)
	}
	if job == nil {
		return nil, nil
	}
	if job.ResourceID != src.media.ResourceID {
		return nil, creationConflict("拆镜任务不属于所选视频")
	}
	if !opt.Audio && strings.HasSuffix(job.Variant, "-audio") {
		x.audio = true
	}
	if x.rendered == "" && (job.Variant == remakeVariant || job.Variant == remakeVariant+"-audio") {
		x.variant = remakeVariant
	}
	return s.productionMediaStatus(job, x)
}
