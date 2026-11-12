package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func (s *Service) startEcommerceVideoScheduler() {
	s.runWorkerLoop(func(ctx context.Context) {
		ticker := time.NewTicker(3 * time.Second)
		slots := make(chan struct{}, 2)
		defer ticker.Stop()
		for {
			rows, err := s.repo.PendingEcommerceVideoRuns(20)
			if err != nil {
				slog.Warn("ecommerce video scheduling failed", "error", err)
			} else {
				for i := range rows {
					if ctx.Err() != nil || s.IsDraining() {
						break
					}
					select {
					case slots <- struct{}{}:
					default:
						continue
					}
					run := rows[i]
					claimed, err := s.repo.ClaimEcommerceVideoRun(&run, newID())
					if err != nil || !claimed {
						<-slots
						continue
					}
					// Media inspection may take minutes; it must not block other runs.
					if !s.runWorkerTask(func() {
						defer func() { <-slots }()
						defer s.repo.ReleaseEcommerceVideoRun(run.ID, run.LeaseOwner)
						if err := s.advanceEcommerceVideo(&run); err != nil && !errors.Is(err, repository.ErrEcommerceVideoChanged) {
							run.Status, run.Error = "failed", sanitizeUserVisibleError(err.Error())
							if saveErr := s.repo.SaveEcommerceVideoRun(&run); saveErr != nil && !errors.Is(saveErr, repository.ErrEcommerceVideoChanged) {
								slog.Warn("ecommerce video checkpoint failed", "run", run.ID, "error", saveErr)
							}
						}
					}) {
						<-slots
						_ = s.repo.ReleaseEcommerceVideoRun(run.ID, run.LeaseOwner)
					}
				}
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	})
}

func (s *Service) advanceEcommerceVideo(run *model.EcommerceVideoRun) error {
	if err := s.requireEcommerceVideo(run.UserID, run.ProjectID); err != nil {
		return err
	}
	var snapshot ecommerceVideoSnapshot
	var segments []EcommerceVideoSegment
	if json.Unmarshal([]byte(run.RequestJSON), &snapshot) != nil || json.Unmarshal([]byte(run.PlanJSON), &segments) != nil || len(segments) != run.SegmentCount {
		return errors.New("商品视频执行快照无效")
	}
	if run.Status == "queued" {
		// An explicit retry is the only path which can requeue a failed paid task.
		if run.CurrentTaskID != "" {
			task, err := s.repo.TaskForUser(run.UserID, run.CurrentTaskID)
			if err != nil {
				return err
			}
			if task.Status == model.TaskStatusFailed || task.Status == model.TaskStatusCancelled {
				if task.MediaRecoveryJSON != "" {
					_, err = s.RecoverTaskMedia(run.UserID, task.ID)
				} else {
					_, err = s.taskLifecycle().retryTask(run.UserID, task.ID)
				}
				if err != nil {
					return err
				}
			}
		}
		run.Status = "running"
		if err := s.repo.SaveEcommerceVideoRun(run); err != nil {
			return err
		}
	}
	switch run.Stage {
	case "planning":
		if run.PlannerTaskID == "" {
			task, order, err := s.prepareEcommerceVideoPlanner(run.UserID, run.ID, &snapshot)
			if err != nil {
				return err
			}
			run.PlannerTaskID, run.CurrentTaskID = task.ID, task.ID
			return s.bindEcommerceVideoTask(run, task, order)
		}
		task, ready, err := s.ecommerceVideoFinishedTask(run.UserID, run.PlannerTaskID)
		if err != nil || !ready {
			return err
		}
		var result map[string]any
		if json.Unmarshal([]byte(task.ResultJSON), &result) != nil {
			return BadAuthRequest("视频策划结果无法读取")
		}
		segments, err = parseEcommerceVideoPlan(stringValue(result["text"]), segments, snapshot.PromptMaxChars)
		if err != nil {
			return err
		}
		run.Stage, run.CurrentSegment, run.CurrentTaskID = "generating", 1, ""
		return s.saveEcommerceVideoSegments(run, segments)
	case "generating":
		index := run.CurrentSegment - 1
		if index < 0 || index >= len(segments) {
			return errors.New("商品视频分段序号无效")
		}
		segment := &segments[index]
		if segment.TaskID == "" {
			task, order, err := s.prepareEcommerceVideoSegment(run, &snapshot, segments, index)
			if err != nil {
				return err
			}
			segment.TaskID, run.CurrentTaskID = task.ID, task.ID
			raw, _ := json.Marshal(segments)
			run.PlanJSON = string(raw)
			return s.bindEcommerceVideoTask(run, task, order)
		}
		task, ready, err := s.ecommerceVideoFinishedTask(run.UserID, segment.TaskID)
		if err != nil || !ready {
			return err
		}
		segment.ResourceID = dramaTaskResource(task)
		if segment.ResourceID == "" {
			return errors.New("视频任务未返回已保存的素材")
		}
		run.Stage = "extracting"
		return s.saveEcommerceVideoSegments(run, segments)
	case "extracting":
		index := run.CurrentSegment - 1
		if index < 0 || index >= len(segments) {
			return errors.New("商品视频分段序号无效")
		}
		segment := &segments[index]
		facts, err := s.inspectVideoTailFrame(run.UserID, segment.ResourceID)
		if err != nil {
			return err
		}
		if facts.DurationMs <= 0 {
			return errors.New("无法读取视频实际时长，请重试处理已生成视频")
		}
		segment.TailFrameResourceID, segment.DurationMs = facts.TailResourceID, facts.DurationMs
		if index+1 < len(segments) {
			run.Stage, run.CurrentSegment, run.CurrentTaskID = "generating", run.CurrentSegment+1, ""
		} else {
			run.Stage, run.CurrentTaskID = "rendering", ""
		}
		return s.saveEcommerceVideoSegments(run, segments)
	case "rendering":
		if run.RenderTaskID == "" {
			timeline, err := s.ecommerceVideoTimeline(run.UserID, run.TargetSeconds, segments)
			if err != nil {
				return err
			}
			task, err := s.CreateTimelineRenderTask(run.UserID, TimelineRenderCreateRequest{ProjectID: run.ProjectID, Timeline: timeline, prepareOnly: true, posterResourceID: segments[0].TailFrameResourceID})
			if err != nil {
				return err
			}
			task.Prompt = snapshot.Request.Prompt
			run.RenderTaskID, run.CurrentTaskID = task.ID, task.ID
			return s.bindEcommerceVideoTask(run, task, nil)
		}
		_, ready, err := s.ecommerceVideoFinishedTask(run.UserID, run.RenderTaskID)
		if err != nil || !ready {
			return err
		}
		run.Status, run.Stage, run.Error = "completed", "completed", ""
		return s.repo.SaveEcommerceVideoRun(run)
	default:
		return errors.New("商品视频执行阶段无效")
	}
}

func (s *Service) ecommerceVideoFinishedTask(userID, id string) (*model.Task, bool, error) {
	task, err := s.repo.TaskForUser(userID, id)
	if err != nil {
		return nil, false, err
	}
	switch task.Status {
	case model.TaskStatusSucceeded:
		return task, true, nil
	case model.TaskStatusFailed, model.TaskStatusCancelled:
		return task, false, errors.New(firstNonEmpty(task.Error, "生成已中断，请重试"))
	default:
		return task, false, nil
	}
}

func (s *Service) saveEcommerceVideoSegments(run *model.EcommerceVideoRun, segments []EcommerceVideoSegment) error {
	raw, err := json.Marshal(segments)
	if err != nil {
		return err
	}
	run.PlanJSON = string(raw)
	return s.repo.SaveEcommerceVideoRun(run)
}

func (s *Service) prepareEcommerceVideoSegment(run *model.EcommerceVideoRun, snapshot *ecommerceVideoSnapshot, segments []EcommerceVideoSegment, index int) (*model.Task, *model.BillingOrder, error) {
	req, segment := snapshot.Request, segments[index]
	intent := ecommerceVideoIntent(req, segment, index, len(segments))
	config := map[string]any{"mode": "video", "model": req.ModelSelection.Model}
	if req.ModelSelection.ChannelID != "" {
		config["channelId"] = req.ModelSelection.ChannelID
	}
	for key, value := range intent.Options {
		config[key] = providerConfigOptionValue(value)
	}
	metadata := map[string]any{"source": "ecommerce-video", "ecommerceProjectId": run.ProjectID, "ecommerceVideoRunId": run.ID, "segmentIndex": index + 1, "videoEditOperation": intent.Operation}
	input := map[string]any{"mode": "video", "prompt": segment.Prompt, "config": config, "metadata": metadata}
	groups := map[string][]any{"image": {}, "video": {}, "audio": {}}
	for _, ref := range req.References {
		if ref.Role == "first_frame" && index > 0 || ref.Role == "last_frame" && index < len(segments)-1 {
			continue
		}
		resource, err := s.repo.ResourceForUser(run.UserID, ref.ResourceID)
		if err != nil || resource.Status != model.ResourceStatusReady || resource.Kind != ref.Kind {
			return nil, nil, BadAuthRequest("视频参考素材已不可用")
		}
		groups[ref.Kind] = append(groups[ref.Kind], map[string]any{"id": resource.ID, "resourceId": resource.ID, "storageKey": "resource:" + resource.ID, "bytes": resource.Size, "durationMs": resource.DurationMs, "role": ref.Role, "slotKey": ref.SlotKey})
		if ref.Role == "first_frame" {
			metadata["videoStartFrameNodeId"] = resource.ID
		}
		if ref.Role == "last_frame" {
			metadata["videoEndFrameNodeId"] = resource.ID
		}
	}
	if index > 0 {
		previous := segments[index-1]
		if previous.ResourceID == "" || previous.TailFrameResourceID == "" {
			return nil, nil, errors.New("上一段尾帧尚未就绪")
		}
		resource, err := s.repo.ResourceForUser(run.UserID, previous.TailFrameResourceID)
		if err != nil || resource.Kind != "image" || resource.Status != model.ResourceStatusReady {
			return nil, nil, errors.New("上一段尾帧不可用，请重试处理")
		}
		groups["image"] = append([]any{map[string]any{"id": resource.ID, "resourceId": resource.ID, "storageKey": "resource:" + resource.ID, "bytes": resource.Size, "role": "first_frame"}}, groups["image"]...)
		metadata["videoStartFrameNodeId"] = resource.ID
	}
	input["referenceImages"], input["referenceVideos"], input["referenceAudios"] = groups["image"], groups["video"], groups["audio"]
	prepare := &creationTaskPreparation{}
	task, err := s.CreateTask(run.UserID, CreateTaskRequest{ProjectID: run.ProjectID, Type: "canvas_video", Operation: intent.Operation, Prompt: segment.Prompt, Model: req.ModelSelection.Model, LogicalModelID: req.ModelSelection.LogicalModelID, Input: input, creationPrepare: prepare, admission: &taskAdmission{ID: newID(), MaxCharge: segment.Microcredits}})
	return task, prepare.Order, err
}

func (s *Service) bindEcommerceVideoTask(run *model.EcommerceVideoRun, task *model.Task, order *model.BillingOrder) (bindErr error) {
	defer func() {
		if bindErr == nil {
			return
		}
		// Every failure path must discard child IDs that were never committed.
		stored, err := s.repo.EcommerceVideoRun(run.UserID, run.ID)
		if err != nil {
			bindErr = err
			return
		}
		if stored.LeaseOwner != run.LeaseOwner || stored.Status == "stopped" {
			bindErr = repository.ErrEcommerceVideoChanged
			return
		}
		*run = *stored
	}()
	policy, err := s.RuntimePolicy()
	if err != nil {
		return err
	}
	var input map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return err
	}
	if err := s.protectTaskSecrets(input); err != nil {
		return err
	}
	raw, err := json.Marshal(input)
	if err != nil {
		return err
	}
	task.InputJSON = string(raw)
	if order != nil {
		task.BillingOrderID = order.ID
	}
	s.storageMu.Lock()
	err = s.repo.Transaction(func(repo *repository.Repository) error {
		if err := createTaskWithStorageQuotaRepository(repo, task, order, policy); err != nil {
			return err
		}
		return repo.SaveEcommerceVideoRun(run)
	})
	s.storageMu.Unlock()
	if err != nil {
		return creationError(err)
	}
	s.wakeTaskDispatcher()
	return nil
}

func (s *Service) ecommerceVideoTimeline(userID string, targetSeconds int, segments []EcommerceVideoSegment) (renderProject, error) {
	timeline := renderProject{Version: 2, Tracks: []renderTrack{{ID: "video", Kind: "video"}}, Fit: "pad"}
	if len(segments) == 0 {
		return timeline, errors.New("没有可合成的视频")
	}
	remaining := int64(targetSeconds) * 1000
	for index, segment := range segments {
		if segment.DurationMs <= 0 || segment.ResourceID == "" {
			return timeline, errors.New("视频实际时长尚未确认")
		}
		duration := segment.DurationMs
		if index == len(segments)-1 {
			if remaining <= 0 || remaining > duration {
				return timeline, BadAuthRequest("模型返回的实际时长无法完成目标时长，已保留生成片段")
			}
			duration = remaining
		} else if duration >= remaining {
			return timeline, BadAuthRequest("中间片段实际时长超出目标，无法保留尾帧连续性")
		}
		resource, err := s.repo.ResourceForUser(userID, segment.ResourceID)
		if err != nil || resource.Kind != "video" || resource.Status != model.ResourceStatusReady {
			return timeline, BadAuthRequest("待合成视频不可用")
		}
		if index == 0 {
			timeline.Width, timeline.Height = resource.Width, resource.Height
		}
		clip := renderClip{ID: fmt.Sprintf("segment-%d", segment.Index), Kind: "video", TrackID: "video", StartMs: timeline.DurationMs, DurationMs: duration, SourceDurationMs: segment.DurationMs, Volume: 1}
		clip.DirectMedia = &struct {
			ID         string `json:"id"`
			Kind       string `json:"kind"`
			StorageKey string `json:"storageKey"`
		}{segment.ResourceID, "video", "resource:" + segment.ResourceID}
		timeline.Clips = append(timeline.Clips, clip)
		timeline.DurationMs += duration
		remaining -= duration
	}
	return timeline, nil
}
