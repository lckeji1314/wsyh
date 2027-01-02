package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// 不创建新模型任务。即使服务在供应商返回、素材登记或渲染排队后重启，也只能续接到同一份回执。
func (s *Service) tickDramaRetakes(ctx context.Context) {
	rows, err := s.repo.CompletedDramaRetakeTasks(8)
	if err != nil {
		slog.Warn("load drama retakes", "error", err)
		return
	}
	for _, row := range rows {
		if ctx.Err() != nil || s.IsDraining() {
			return
		}
		if err := s.reconcileDramaRetake(row); err != nil && !errors.Is(err, repository.ErrDramaJobChanged) {
			slog.Warn("sync drama retake", "id", row.ID, "error", err)
		}
	}
}

func (s *Service) reconcileDramaRetake(row model.DramaRetake) error {
	stage := row.Status
	taskID, kind := row.RenderTaskID, model.TaskTypeTimelineRender
	if stage == "generating" {
		taskID, kind = row.GenerateTaskID, "canvas_video"
	} else if stage != "rendering" {
		return nil
	}
	fail := func(reason string) error {
		row.Status, row.Error = "failed", reason
		return s.repo.AdvanceDramaRetake(&row, stage)
	}
	if taskID == "" {
		return fail("缺少任务回执，请先核对原任务")
	}
	task, err := s.repo.TaskForUser(row.UserID, taskID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return fail("找不到原任务，请先核对提交记录")
	}
	if err != nil {
		return err
	}
	if task.ProjectID != row.ProjectID || task.Type != kind {
		return fail("任务与补拍作品不匹配")
	}
	switch task.Status {
	case model.TaskStatusCancelled:
		return fail("补拍任务已取消")
	case model.TaskStatusFailed:
		if stage == "generating" {
			if id, readErr := dramaTaskResource(task); readErr == nil && id != "" {
				// 支付成功后的保存失败可能已经写出了资源，只核对该原单。
				break
			}
			if s.dramaTaskMediaRecoveryRetryable(task) {
				if err := s.repo.RequeueTaskMediaRecovery(task, task.MediaRecoveryJSON); err != nil {
					if errors.Is(err, repository.ErrTaskStateConflict) {
						return nil
					}
					return err
				}
				s.wakeTaskDispatcher()
				return nil
			}
			return fail("补片生成或保存失败，请核对原任务，未重新下单")
		}
		return fail("局部合成失败，可使用已有补片重新合成")
	case model.TaskStatusSucceeded:
	default:
		return nil
	}
	if stage == "rendering" {
		var result timelineRenderResult
		if json.Unmarshal([]byte(task.ResultJSON), &result) != nil || result.ResourceID == "" || result.DurationMs != row.SourceDurationMs {
			return fail("合成回执无效或时长已变化，请检查原任务")
		}
		output, err := s.readRetakeMedia(row.UserID, result.ResourceID)
		if err != nil {
			return fail("无法核验合成视频，请核对原任务后使用已有补片重试")
		}
		if delta := output.duration - row.SourceDurationMs; delta < -34 || delta > 34 || row.KeepAudio && !output.audio {
			return fail("合成时长偏差超过一帧或缺失原音轨，已保留原版")
		}
		row.Status, row.ResourceID = "ready", result.ResourceID
		return s.repo.AdvanceDramaRetake(&row, stage)
	}
	id, err := dramaTaskResource(task)
	if err != nil || id == "" {
		return fail("没有可用的补片，请核对原任务")
	}
	owned, err := s.repo.ResourceForUser(row.UserID, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return fail("补片未保存或暂不可用，请核对原任务")
	}
	if err != nil {
		return err
	}
	if owned.Status != model.ResourceStatusReady || owned.Kind != "video" {
		return fail("补片类型或状态不正确，请核对原任务")
	}
	row.PatchResourceID = id
	patch, err := s.readRetakeMedia(row.UserID, id)
	if err != nil {
		return fail("无法读取生成的补片，请核对原任务，未重新下单")
	}
	use := row.ToMs - row.FromMs
	if patch.duration < use {
		return fail("模型返回的补片短于选区，请缩短区间后使用已有补片")
	}
	// 优先使用报价中的中央区间。若模型实际返回时长较短，仅缩短两侧余量。
	row.PatchFromMs = min(row.PatchFromMs, (patch.duration-use)/2)
	render, err := s.prepareRetakeRender(&row)
	if err != nil {
		return fail("无法准备局部合成，请使用已生成的补片重试")
	}
	row.RenderTaskID, row.Status = render.ID, "rendering"
	err = s.persistRetakeTask(&row, render, nil, "", func(tx *repository.Repository) error {
		return tx.AdvanceDramaRetake(&row, stage)
	})
	if errors.Is(err, repository.ErrDramaJobChanged) {
		return nil
	}
	if err != nil {
		row.RenderTaskID = ""
		if errors.Is(err, repository.ErrActiveTaskLimit) {
			// 让其他完成项有机会推进，不重复调用模型。
			row.Status = stage
			return s.repo.AdvanceDramaRetake(&row, stage)
		}
		var appErr *AppError
		if errors.As(err, &appErr) {
			return fail("原段、配额或项目状态已改变，补片已保留，请核对后重新合成")
		}
	}
	return err
}

func (s *Service) AdoptDramaRetake(userID, projectID, id string, req AdoptDramaRetakeRequest) (*model.DramaRetake, error) {
	return s.adoptDramaRetakeWithBinding(userID, projectID, id, req, nil)
}

func (s *Service) adoptDramaRetakeWithBinding(userID, projectID, id string, req AdoptDramaRetakeRequest, bind func(*repository.Repository) error) (*model.DramaRetake, error) {
	if _, _, err := s.dramaForUser(userID, projectID); err != nil {
		return nil, err
	}
	row, err := s.repo.DramaRetake(userID, projectID, id)
	if err != nil {
		return nil, dramaLookupError(err)
	}
	if req.ExpectedRevision == nil || *req.ExpectedRevision != row.Revision || req.SourceResourceID == "" || req.SourceResourceID != row.SourceResourceID || req.ResourceID == "" || req.ResourceID != row.ResourceID {
		return nil, dramaSegmentChangedError()
	}
	if row.Status == "adopted" {
		return row, nil
	}
	if row.Status != "ready" {
		return nil, BadAuthRequest("候选尚未就绪")
	}
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		if err := tx.LockDramaRender(userID, projectID, row.EpisodeID); err != nil {
			return dramaLookupError(err)
		}
		if bind != nil {
			if err := bind(tx); err != nil {
				return err
			}
		}
		segment, err := tx.LockDramaRetakeSource(row)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return dramaSegmentChangedError()
		}
		if err != nil {
			return err
		}
		prod, _, err := retakeSegment(tx, userID, projectID, DramaRetakeDraft{EpisodeID: row.EpisodeID, SegmentID: row.SegmentID, ExpectedRevision: req.ExpectedRevision, SourceResourceID: req.SourceResourceID, PatchResourceID: row.PatchResourceID})
		if err != nil {
			return err
		}
		media, err := tx.ResourceForUser(userID, row.ResourceID)
		if err != nil {
			return dramaLookupError(err)
		}
		if media.Status != model.ResourceStatusReady || media.Kind != "video" || media.MimeType != "video/mp4" {
			return BadAuthRequest("候选视频已失效")
		}
		if err = tx.EnsureDramaRetakeOriginal(row, segment, newID()); err != nil {
			return err
		}
		if err = tx.CreateDramaTake(&model.DramaTake{ID: newID(), ProjectID: projectID, OwnerID: row.SegmentID, Kind: "video", ResourceID: row.ResourceID, TaskID: row.RenderTaskID, DurationMs: row.SourceDurationMs, Prompt: "镜内局部补拍", CreatedAt: time.Now()}); err != nil {
			return err
		}
		fields := map[string]any{"video_resource_id": row.ResourceID, "video_seconds": int((row.SourceDurationMs + 999) / 1000), "video_content_duration_ms": int64(0), "tail_frame_resource_id": "", "video_status": model.DramaMediaReady, "video_error": ""}
		ok, _, err := tx.AdoptDramaSegmentVideo(*segment, fields, segment.SegmentIndex)
		if err != nil {
			return err
		}
		if !ok {
			return dramaSegmentChangedError()
		}
		if row.ToMs == row.SourceDurationMs {
			if err = tx.InvalidateDramaRetakeTail(segment); err != nil {
				return err
			}
		}
		// 采用候选不表示授权续购。已完成项目回到待处理，不自行启动整部制作。
		if prod.Status == model.DramaStatusCompleted {
			if err = tx.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusPaused, "stage": model.DramaStageProduce, "pause_reason": "已采用局部补拍，请核对成片和续接范围"}); err != nil {
				return err
			}
		}
		row.Status = "adopted"
		return tx.AdvanceDramaRetake(row, "ready")
	})
	if errors.Is(err, repository.ErrDramaJobChanged) || errors.Is(err, repository.ErrDramaSegmentChanged) {
		return nil, dramaSegmentChangedError()
	}
	if err != nil {
		return nil, err
	}
	if current, err := s.repo.DramaSegment(projectID, row.SegmentID); err == nil && current.VideoResourceID == row.ResourceID && current.TailFrameResourceID == "" {
		if err = s.backfillDramaSegmentTail(userID, *current); err != nil {
			slog.Warn("backfill retake tail", "retake", row.ID, "error", err)
		}
	}
	s.wakeDramaScheduler()
	return row, nil
}
