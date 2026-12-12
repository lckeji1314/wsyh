package app

import (
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"

	"yingce/backend/internal/model"
)

func workbenchRenderIssue() string {
	binary, err := renderFfmpegBinary()
	if err == nil {
		_, err = exec.LookPath(binary)
	}
	if err != nil {
		return "服务器尚未配置成片合成环境（ffmpeg）"
	}
	if _, err := exec.LookPath("ffprobe"); err != nil {
		return "服务器尚未配置媒体探测环境（ffprobe）"
	}
	return ""
}

type workbenchRenderOptions struct {
	Width            int    `json:"width"`
	Height           int    `json:"height"`
	Fit              string `json:"fit"`
	MuteOriginal     bool   `json:"muteOriginal"`
	IncludeNarration bool   `json:"includeNarration"`
}

func workbenchRunPreparedTaskHash(task *model.Task) (string, error) {
	if task.Type != model.TaskTypeTimelineRender {
		return cloudAgentResolvedMediaHash(task)
	}
	var input map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return "", err
	}
	return creationHash(map[string]any{"type": task.Type, "input": input}), nil
}

// Build a closed render plan from this run's completed steps, never client URLs
// or an arbitrary timeline. Rebuilding at approval detects changed dependencies.
func (s *Service) prepareWorkbenchRunRenderTask(userID string, run *model.WorkbenchRun, request CreateTaskRequest) (*model.Task, error) {
	if run.PlanVersion < 1 || run.ApprovedPlanVersion != run.PlanVersion {
		return nil, creationConflict("请先确认当前镜头方案")
	}
	if issue := workbenchRenderIssue(); issue != "" {
		return nil, BadAuthRequest(issue)
	}
	options := workbenchRenderOptions{Width: 1280, Height: 720, Fit: "pad", IncludeNarration: true}
	config, ok := request.Input["config"].(map[string]any)
	if !ok {
		return nil, BadAuthRequest("请提供合成设置")
	}
	encoded, err := json.Marshal(config)
	if err != nil {
		return nil, err
	}
	decoder := json.NewDecoder(strings.NewReader(string(encoded)))
	decoder.DisallowUnknownFields()
	if err = decoder.Decode(&options); err != nil {
		return nil, BadAuthRequest("合成设置包含未知字段或无效值")
	}
	if options.Width < 64 || options.Height < 64 || options.Width > 1920 || options.Height > 1920 || options.Width%2 != 0 || options.Height%2 != 0 {
		return nil, BadAuthRequest("合成宽高须为64至1920之间的偶数")
	}
	if options.Fit != "pad" && options.Fit != "crop" && options.Fit != "auto" {
		return nil, BadAuthRequest("请选择留边或裁切画幅适配")
	}
	view := workbenchRunView(*run)
	if err = validateWorkbenchRunPlan(s.repo, userID, run, view.Plan, false); err != nil {
		return nil, err
	}
	steps, err := s.repo.WorkbenchRunSteps(userID, run.ID)
	if err != nil {
		return nil, err
	}
	adopted := workbenchProgressFor(view, steps).adopted
	timeline := renderProject{Version: 2, Width: options.Width, Height: options.Height, Fit: options.Fit, Tracks: []renderTrack{{ID: "video", Kind: "video"}, {ID: "narration", Kind: "audio"}, {ID: "subtitles", Kind: "subtitle"}}}
	resources := map[string]*model.Resource{}
	dependencies := []map[string]any{}
	cursor := int64(0)
	load := func(kind, shotID string) (*model.Resource, error) {
		step, exists := adopted[kind+":"+shotID]
		if !exists || step.Status != "succeeded" || step.TaskID == "" {
			return nil, BadAuthRequest("请先完成各镜头的" + map[string]string{"video": "视频", "audio": "配音"}[kind] + "，再合成成片")
		}
		resource, e := workbenchStepResource(s.repo, userID, step)
		if e != nil {
			return nil, e
		}
		resources[resource.ID] = resource
		dependencies = append(dependencies, map[string]any{"stepId": step.ID, "taskId": step.TaskID, "resourceId": resource.ID, "signature": cloudAgentResourceSignature(resource)})
		return resource, nil
	}
	for _, shot := range view.Plan.Shots {
		video, e := load("video", shot.ID)
		if e != nil {
			return nil, e
		}
		duration := int64(shot.DurationSeconds) * 1000
		if video.DurationMs+100 < duration {
			return nil, BadAuthRequest(fmt.Sprintf("%s 的视频短于方案时长，请调整方案或重新生成", shot.Title))
		}
		if video.DurationMs < duration {
			duration = video.DurationMs
		}
		volume := float64(1)
		if options.MuteOriginal {
			// The shared renderer treats zero as the default gain and negative as muted.
			volume = -1
		}
		timeline.Clips = append(timeline.Clips, workbenchRenderClip(shot.ID+"-video", "video", video, cursor, duration, volume))
		if strings.TrimSpace(shot.Narration) != "" {
			if options.IncludeNarration {
				audio, e := load("audio", shot.ID)
				if e != nil {
					return nil, e
				}
				if audio.DurationMs > duration {
					return nil, BadAuthRequest(fmt.Sprintf("%s 的旁白长于镜头，请缩短文稿或增加镜头时长后重新生成", shot.Title))
				}
				timeline.Clips = append(timeline.Clips, workbenchRenderClip(shot.ID+"-audio", "audio", audio, cursor, audio.DurationMs, 1))
			}
			timeline.Clips = append(timeline.Clips, renderClip{ID: shot.ID + "-subtitle", Kind: "subtitle", TrackID: "subtitles", StartMs: cursor, DurationMs: duration, Text: shot.Narration})
		}
		cursor += duration
	}
	timeline.DurationMs = cursor
	if cursor <= 0 || cursor > 180000 {
		return nil, BadAuthRequest("成片时长须在三分钟以内")
	}
	task, err := s.CreateTimelineRenderTask(userID, TimelineRenderCreateRequest{ProjectID: run.EcommerceProjectID, Timeline: timeline, prepareOnly: true})
	if err != nil {
		return nil, err
	}
	var input map[string]any
	if err = json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return nil, err
	}
	input["metadata"] = map[string]any{"source": "workbench-run", "workbenchRunId": run.ID, "workbenchPlanVersion": run.PlanVersion, "workbenchStepKind": "render", "dependencies": dependencies}
	videoRefs, audioRefs := []any{}, []any{}
	// Stable shot/dependency order is also the approval fingerprint order.
	for _, dependency := range dependencies {
		resource := resources[stringValue(dependency["resourceId"])]
		ref := map[string]any{"resourceId": resource.ID, "storageKey": "resource:" + resource.ID, "durationMs": resource.DurationMs}
		if resource.Kind == "video" {
			videoRefs = append(videoRefs, ref)
		} else {
			audioRefs = append(audioRefs, ref)
		}
	}
	input["referenceVideos"], input["referenceAudios"] = videoRefs, audioRefs
	encoded, err = json.Marshal(input)
	if err != nil {
		return nil, err
	}
	task.InputJSON = string(encoded)
	return task, nil
}

func workbenchRenderClip(id, kind string, resource *model.Resource, start, duration int64, volume float64) renderClip {
	track := "video"
	if kind == "audio" {
		track = "narration"
	}
	clip := renderClip{ID: id, Kind: kind, TrackID: track, StartMs: start, DurationMs: duration, SourceDurationMs: resource.DurationMs, Volume: volume}
	clip.DirectMedia = &struct {
		ID         string `json:"id"`
		Kind       string `json:"kind"`
		StorageKey string `json:"storageKey"`
	}{ID: resource.ID, Kind: kind, StorageKey: "resource:" + resource.ID}
	return clip
}
