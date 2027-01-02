package app

import (
	"context"
	"errors"
	"slices"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

type projectVisionFrame struct {
	ResourceID string `json:"resourceId"`
	TimeMs     int64  `json:"timeMs"`
	Signature  string `json:"signature"`
}

func (s *Service) projectVisionFrames(ctx context.Context, userID, resourceID string, limit int) ([]projectVisionFrame, bool, error) {
	return s.resolveProjectVisionFrames(ctx, userID, resourceID, limit, true, &projectVisionBinding{})
}

// 复核已有任务时只读原片和拆镜清单。缓存丢失或变更时不可补抽帧冒充当时的附件。
func (s *Service) validateProjectVisionFrames(userID, resourceID string, frames []projectVisionFrame) error {
	return s.validateProjectVisionBinding(userID, resourceID, projectVisionBinding{Frames: frames})
}

func (s *Service) validateProjectVisionBinding(userID, resourceID string, binding projectVisionBinding) error {
	frames := binding.Frames
	current, pending, err := s.resolveProjectVisionFrames(context.Background(), userID, resourceID, len(frames), false, &binding)
	if err != nil {
		return err
	}
	if pending || !slices.Equal(current, frames) {
		return creationConflict("视觉记忆关联的图片或关键帧已变化")
	}
	return nil
}

func projectVisionImage(r *model.Resource) bool {
	return r.Kind == "image" && r.Status == model.ResourceStatusReady && r.Size > 0 && strings.HasPrefix(strings.ToLower(r.MimeType), "image/")
}

func projectVisionImageSignature(r *model.Resource) string {
	return creationHash([]string{cloudAgentResourceSignature(r), r.ObjectID, r.ContentSHA256})
}

func (s *Service) resolveProjectVisionFrames(ctx context.Context, userID, resourceID string, limit int, start bool, binding *projectVisionBinding) ([]projectVisionFrame, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(resourceID) == "" || limit <= 0 {
		return nil, false, BadAuthRequest("视觉记忆需要可用的图片输入和明确的素材")
	}
	repo := s.repo.WithContext(ctx)
	source, err := repo.ResourceForUser(userID, resourceID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, false, NotFound("视觉记忆素材不存在或无权访问")
	}
	if err != nil {
		return nil, false, err
	}
	if projectVisionImage(source) {
		if binding.Target != nil || binding.Window != nil || binding.DurationMS != 0 || binding.MediaID != "" || binding.Variant != "" {
			return nil, false, BadAuthRequest("定向镜头核验只适用于视频")
		}
		return []projectVisionFrame{{ResourceID: source.ID, TimeMs: -1, Signature: projectVisionImageSignature(source)}}, false, nil
	}
	if source.Kind != "video" || source.Status != model.ResourceStatusReady || !strings.HasPrefix(source.MimeType, "video/") {
		return nil, false, BadAuthRequest("视觉记忆仅支持已就绪的图片和视频")
	}
	// Only a new, authorized observation may start work. A receipt must use
	// the exact manifest it was billed against. Legacy bindings used shots-v2.
	x := productionExtraction{variant: remakeVariant}
	var job *model.RemakeMediaJob
	if start {
		x.variant = professionalVariant(source, nil)
		job, err = repo.RemakeMediaSource(userID, resourceID, x.variant)
	} else if binding.MediaID != "" {
		job, err = repo.RemakeMediaByID(userID, binding.MediaID)
		if err == nil && (job.ResourceID != resourceID || job.Variant != binding.Variant || binding.Variant != professionalVariant(source, nil)) {
			return nil, false, creationConflict("视觉核验对应的原片或拆镜版本已变化")
		}
		x.variant = binding.Variant
	} else if binding.Variant == "" {
		job, err = repo.RemakeMediaSource(userID, resourceID, remakeVariant)
	}
	if err != nil {
		return nil, false, projectMemoryLookup(err)
	}
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	if job == nil {
		if !start {
			return nil, false, creationConflict("视频关键帧清单已失效")
		}
		state, err := s.AnalyzeRemakeMediaMode(userID, resourceID, false, "professional", "")
		if err != nil {
			return nil, false, err
		}
		if state.Status == "running" {
			return nil, true, nil
		}
		job, err = repo.RemakeMediaByID(userID, state.ID)
		if err != nil {
			return nil, false, projectMemoryLookup(err)
		}
	}
	if start {
		binding.MediaID, binding.Variant = job.ID, x.variant
	}
	status, err := s.productionMediaStatus(job, x)
	if err != nil {
		return nil, false, err
	}
	if status.Status == "running" {
		return nil, true, nil
	}
	if status.Status != "completed" || status.Result == nil {
		return nil, false, creationConflict("视频关键帧不可用，请先在解析与复刻中重新拆镜")
	}
	analysis := status.Result
	if extra := analysis.Enhancement; extra != nil {
		if start {
			binding.AnalysisStatus = extra.Status
		} else if binding.AnalysisStatus != extra.Status {
			return nil, false, creationConflict("原拆镜状态已变化")
		}
	}
	window, err := projectVisionRange(analysis, binding.Target)
	if err != nil {
		return nil, false, err
	}
	if start {
		binding.Window, binding.DurationMS = &window, analysis.DurationMs
	} else if binding.Window != nil || binding.Target != nil || binding.DurationMS != 0 {
		if binding.Window == nil || *binding.Window != window || binding.DurationMS != analysis.DurationMs || binding.coverage() == nil {
			return nil, false, creationConflict("核验的时间区间或镜头边界已变化")
		}
	}
	frames := selectProjectVisionWindow(analysis, limit, window)
	if len(frames) == 0 && binding.Target != nil {
		if start {
			frame, extractErr := s.extractProjectVisionFrame(ctx, userID, resourceID, window)
			if extractErr != nil {
				return nil, false, extractErr
			}
			frames = []projectVisionFrame{frame}
		} else if len(binding.Frames) == 1 && binding.Frames[0].TimeMs >= window.StartMS && binding.Frames[0].TimeMs < window.EndMS {
			// Supplemental pixels are already materialized. Never re-extract
			// on execution or receipt replay, even if the image was removed.
			frames = slices.Clone(binding.Frames)
		}
	}
	if len(frames) == 0 {
		return nil, false, creationConflict("没有当前区间的可用关键帧")
	}
	// ResourceForUser 还会解析绑定的存储对象，避免只验证清单中的逻辑资源行。
	for i, frame := range frames {
		image, err := repo.ResourceForUser(userID, frame.ResourceID)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, false, creationConflict("视频关键帧不存在或不可访问")
		}
		if err != nil {
			return nil, false, err
		}
		if !projectVisionImage(image) {
			return nil, false, creationConflict("视频关键帧不是可用图片")
		}
		frames[i].Signature = projectVisionImageSignature(image)
	}
	return frames, false, nil
}

// 同图可能出现在多个时刻，按实际资源去重。单帧取最接近片中时刻的画面，
// 两帧取首尾，三帧在首尾之间再选取最接近片中的画面。
func selectProjectVisionFrames(analysis *RemakeMediaAnalysis, limit int) []projectVisionFrame {
	if limit < 1 || analysis == nil {
		return nil
	}
	return selectProjectVisionWindow(analysis, limit, AgentVisionRange{0, analysis.DurationMs})
}
func selectProjectVisionWindow(analysis *RemakeMediaAnalysis, limit int, window AgentVisionRange) []projectVisionFrame {
	if limit < 1 || analysis == nil {
		return nil
	}
	limit = min(limit, 3)
	seen := make(map[string]bool)
	var frames []projectVisionFrame
	for _, shot := range analysis.Shots {
		for _, frame := range remakeAnalysisFrames(shot, 3+len(shot.Samples)) {
			if frame.TimeMs < window.StartMS || frame.TimeMs >= window.EndMS {
				continue
			}
			if !seen[frame.ResourceID] {
				seen[frame.ResourceID] = true
				frames = append(frames, projectVisionFrame{ResourceID: frame.ResourceID, TimeMs: frame.TimeMs})
			}
		}
	}
	if len(frames) <= limit {
		return frames
	}
	first, last := frames[0], frames[len(frames)-1]
	if limit == 2 {
		return []projectVisionFrame{first, last}
	}
	if limit == 3 {
		frames = frames[1 : len(frames)-1]
	}
	middle := frames[0]
	for _, frame := range frames[1:] {
		if frame.TimeMs+middle.TimeMs >= window.StartMS+window.EndMS {
			break
		}
		middle = frame
	}
	if limit == 1 {
		return []projectVisionFrame{middle}
	}
	return []projectVisionFrame{first, middle, last}
}
