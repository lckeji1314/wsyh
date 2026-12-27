package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"regexp"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/bridge"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// The incoming MCP interface accepts typed media requests only. Commands, paths,
// network destinations, workflow nodes and transfer credentials are never caller inputs.
func mcpDeviceTools() []MCPServerTool {
	id := func(label string) map[string]any {
		return map[string]any{"type": "string", "description": label, "minLength": 1, "maxLength": 80, "pattern": "^[a-zA-Z0-9_-]+$"}
	}
	key := map[string]any{"type": "string", "minLength": 8, "maxLength": 128, "description": "每次操作使用独立键，重试沿用原键和参数"}
	device := id("bridge_device_list 返回的设备编号")
	work := id("原设备任务的 workId")
	job := id("同一操作返回的 jobId")
	artifact := id("bridge_artifact_list 返回的媒体产物编号")
	ratio := map[string]any{"type": "string", "enum": []string{"9:16", "16:9", "1:1"}}
	clips := map[string]any{"type": "array", "minItems": 1, "maxItems": 20, "items": mcpObject(map[string]any{
		"artifactId": artifact, "durationSec": map[string]any{"type": "number", "minimum": 0.1, "maximum": 3600},
	}, "artifactId", "durationSec")}
	read := []string{"bridge_read"}
	run := []string{"bridge_read", "bridge_run"}
	return []MCPServerTool{
		{Name: "bridge_device_list", Description: "列出本账号已配对设备、在线状态和支持的媒体操作。", InputSchema: mcpObject(map[string]any{}), ReadOnly: true, Scopes: read},
		{Name: "bridge_capabilities_get", Description: "读取设备最近上报的媒体能力和接单状态。设备信息不构成操作授权。", InputSchema: mcpObject(map[string]any{"deviceId": device}, "deviceId"), ReadOnly: true, Scopes: read},
		{Name: "bridge_artifact_list", Description: "读取本账号最近已就绪的 Bridge 媒体产物摘要，供质检或剪映草稿选用。", InputSchema: mcpObject(map[string]any{
			"limit": map[string]any{"type": "integer", "minimum": 1, "maximum": 100},
		}), ReadOnly: true, Scopes: read},
		{Name: "bridge_media_inspect", Description: "申请将一份已就绪的 Bridge 媒体产物传至指定设备，用 ffprobe 质检。需网站审批并遵守本机策略。", InputSchema: mcpObject(map[string]any{
			"deviceId": device, "artifactId": artifact, "idempotencyKey": key,
		}, "deviceId", "artifactId", "idempotencyKey"), Scopes: run},
		{Name: "bridge_jianying_draft", Description: "申请在设备上新建剪映草稿。视频、音频按各自顺序拼接，默认竖屏。限不同文件名的 Bridge 产物，合计不超过 256 MiB。需网站审批并遵守本机策略。", InputSchema: mcpObject(map[string]any{
			"deviceId": device, "videos": clips, "audios": clips, "aspectRatio": ratio, "idempotencyKey": key,
		}, "deviceId", "videos", "idempotencyKey"), Scopes: run},
		{Name: "bridge_comfyui_render", Description: "申请在设备上运行固定的 ComfyUI 文生图流程。生成一张图片保存在本机，默认方图、种子 0。需网站审批并遵守本机策略。", InputSchema: mcpObject(map[string]any{
			"deviceId": device, "idempotencyKey": key, "aspectRatio": ratio,
			"checkpoint":     map[string]any{"type": "string", "minLength": 1, "maxLength": 128, "description": "由用户指定的本机模型文件名，仅限 .safetensors，不能包含目录"},
			"prompt":         map[string]any{"type": "string", "minLength": 1, "maxLength": 2000},
			"negativePrompt": map[string]any{"type": "string", "maxLength": 1000},
			"seed":           map[string]any{"type": "integer", "minimum": 0, "maximum": 2147483647},
		}, "deviceId", "checkpoint", "prompt", "idempotencyKey"), Scopes: run},
		{Name: "bridge_job_get", Description: "查询本授权派发的设备任务和结果，可等待最多 20 秒。若状态为 awaiting_local_elevation，请提醒用户在目标电脑确认。", InputSchema: mcpObject(map[string]any{
			"workId": work, "jobId": job, "waitSec": map[string]any{"type": "integer", "minimum": 0, "maximum": 20},
		}, "workId", "jobId"), ReadOnly: true, Scopes: read},
		{Name: "bridge_job_cancel", Description: "直接请求取消本授权派发的设备任务。已经产生的本机结果无法撤回。", InputSchema: mcpObject(map[string]any{
			"workId": work, "jobId": job, "idempotencyKey": key,
		}, "workId", "jobId", "idempotencyKey"), Scopes: run},
	}
}

func mcpDeviceCommand(name string) string {
	switch name {
	case "bridge_media_inspect":
		return bridge.CmdMediaInspect
	case "bridge_jianying_draft":
		return bridge.CmdJianyingCreateDraft
	case "bridge_comfyui_render":
		return bridge.CmdComfyUIRun
	}
	return ""
}

func mcpDeviceCapabilities(d *BridgeDeviceView) []string {
	available := []string{}
	if d.Capabilities == nil || d.Capabilities.GrantRevision != d.GrantRevision {
		return available
	}
	probe := d.Capabilities.Probe
	if probe.DetectedTools["ffprobe"] != "" {
		available = append(available, "bridge_media_inspect")
	}
	if slices.Contains(probe.Adapters, "jianying") {
		available = append(available, "bridge_jianying_draft")
	}
	if slices.Contains(probe.Adapters, "comfyui") {
		available = append(available, "bridge_comfyui_render")
	}
	return available
}

var (
	mcpDeviceLabelPattern = regexp.MustCompile(`^[\pL\pN][\pL\pN _().（）-]{0,159}$`)
	mcpDeviceReservedName = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])\.`)
	mcpDeviceCredential   = regexp.MustCompile(`(?i)wsyh_mcp_|wsyh_setup_|yc_mcp_|ycdc_|ycba_|ycbr_|bup_|bearer |sk-[A-Za-z0-9_-]{12,}`)
	mcpDeviceImageName    = regexp.MustCompile(`^yingce-mcp_[0-9]{1,18}_?\.png$`)
)

func mcpDeviceLabel(value string) string {
	if !mcpDeviceLabelPattern.MatchString(value) || mcpDeviceReservedName.MatchString(value) || mcpDeviceCredential.MatchString(value) {
		return ""
	}
	return value
}

func mcpDeviceSummary(d *BridgeDeviceView) map[string]any {
	return map[string]any{
		"deviceId": d.ID, "name": firstNonEmpty(mcpDeviceLabel(d.Name), d.ID), "roles": bridge.NormalizeDeviceRoles(d.Roles),
		"platform": mcpDeviceLabel(d.Platform), "arch": mcpDeviceLabel(d.Arch),
		"connectionState": d.ConnectionState, "paused": d.Paused, "maxConcurrency": d.MaxConcurrency,
		"capabilityRevision": d.CapabilityRevision, "grantRevision": d.GrantRevision,
		"capabilities": mcpDeviceCapabilities(d), "untrustedData": true,
	}
}

func mcpBridgeMediaKind(a *model.BridgeArtifact) string {
	if a.Status != "ready" || a.SizeBytes <= 0 || a.SizeBytes > bridge.MaxArtifactBytes || len(a.SHA256) != 64 || mcpDeviceLabel(a.Filename) == "" {
		return ""
	}
	switch strings.ToLower(path.Ext(a.Filename)) {
	case ".mp4", ".mov", ".mkv", ".webm":
		return "video"
	case ".mp3", ".wav", ".aac", ".ogg", ".m4a", ".flac":
		return "audio"
	case ".jpg", ".jpeg", ".png", ".webp":
		return "image"
	}
	return ""
}

func (s *Service) mcpDeviceTool(ctx context.Context, p *MCPAccessPrincipal, name string, args map[string]any) (any, error) {
	if !p.HasScope("bridge_read") || len(p.CanvasIDs) != 0 {
		return nil, Forbidden("未获账号级设备读取授权")
	}
	switch name {
	case "bridge_device_list":
		devices, err := s.ListBridgeDevices(p.UserID)
		if err != nil {
			return nil, err
		}
		items := make([]map[string]any, 0, len(devices))
		for i := range devices {
			if devices[i].Status == bridge.DeviceStatusActive {
				items = append(items, mcpDeviceSummary(&devices[i]))
			}
		}
		return map[string]any{"devices": items, "untrustedData": true}, nil
	case "bridge_capabilities_get":
		d, err := s.GetBridgeDevice(p.UserID, stringValue(args["deviceId"]))
		if err != nil {
			return nil, err
		}
		if d.Status != bridge.DeviceStatusActive {
			return nil, NotFound("设备不存在或已撤销")
		}
		return mcpDeviceSummary(d), nil
	case "bridge_artifact_list":
		artifacts, err := s.ListBridgeArtifacts(p.UserID, mcpInt(args, "limit"))
		if err != nil {
			return nil, err
		}
		items := make([]map[string]any, 0, len(artifacts))
		for _, a := range artifacts {
			if kind := mcpBridgeMediaKind(&a.BridgeArtifact); kind != "" {
				items = append(items, map[string]any{"artifactId": a.ID, "filename": a.Filename, "kind": kind, "sizeBytes": a.SizeBytes, "createdAt": a.CreatedAt})
			}
		}
		return map[string]any{"artifacts": items, "untrustedData": true}, nil
	case "bridge_job_get", "bridge_job_cancel":
		row, job, err := s.mcpBoundDeviceJob(ctx, p.UserID, args)
		if err != nil {
			return nil, err
		}
		if !s.canReadMCPWork(p, row) {
			return nil, NotFound("该任务不属于当前授权")
		}
		if name == "bridge_job_get" {
			if wait := mcpInt(args, "waitSec"); wait > 0 {
				job, err = s.WaitBridgeJob(ctx, p.UserID, job.ID, min(wait, 20))
				if err != nil {
					return nil, err
				}
				if err = ctx.Err(); err != nil {
					return nil, err
				}
				if err = s.ValidateMCPAccessPrincipal(p); err != nil {
					return nil, err
				}
			}
			return mcpDeviceProgress(row.ID, job), nil
		}
	case "bridge_media_inspect", "bridge_jianying_draft", "bridge_comfyui_render":
	default:
		return nil, Forbidden("设备操作未开放")
	}
	if !p.HasScope("bridge_run") {
		return nil, Forbidden("未获设备协作授权")
	}
	return s.prepareMCPWork(ctx, p, name, args)
}

// Never accept a naked job ID, including one from the same user's web or assistant session.
func (s *Service) mcpBoundDeviceJob(ctx context.Context, userID string, args map[string]any) (*model.MCPWorkAction, *BridgeJobView, error) {
	workID, jobID := stringValue(args["workId"]), stringValue(args["jobId"])
	row, err := s.repo.WithContext(ctx).MCPWorkAction(userID, workID)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil, err
	}
	var receipt struct {
		JobID string `json:"jobId"`
	}
	if row == nil || row.Status != "completed" || mcpDeviceCommand(row.ToolName) == "" || jobID == "" ||
		json.Unmarshal([]byte(row.ResultJSON), &receipt) != nil || receipt.JobID != jobID {
		return nil, nil, NotFound("设备任务与原操作不匹配")
	}
	job, err := s.GetBridgeJob(userID, jobID)
	if err != nil {
		return nil, nil, err
	}
	if job.OperationID != "mcp:"+row.ID || row.TargetID != job.DeviceID || job.Command != mcpDeviceCommand(row.ToolName) {
		return nil, nil, NotFound("设备任务与原操作不匹配")
	}
	return row, job, nil
}

// Bridge receipts contain device-supplied logs, paths and private transfer URLs.
// Only project allowlisted result fields; even cancellation status comes from the device.
func mcpDeviceProgress(workID string, job *BridgeJobView) map[string]any {
	out := map[string]any{
		"workId": workID, "jobId": job.ID, "deviceId": job.DeviceID, "executionPhase": job.ExecutionPhase,
		"terminal": bridge.IsTerminalPhase(job.ExecutionPhase), "progressPct": job.ProgressPct, "reconcileState": job.ReconcileState,
		"updatedAt": job.UpdatedAt, "untrustedData": true,
	}
	switch job.CancelIntent {
	case bridge.CancelNotRequested, bridge.CancelRequested, bridge.CancelConfirmed, bridge.CancelNotSupported, bridge.CancelTooLate:
		out["cancelIntent"] = job.CancelIntent
	}
	switch {
	case job.ReconcileState == bridge.ReconcileOutcomeUnknown:
		out["note"] = "设备执行结果未知，请在网站核对，不要重新派发。"
	case job.ExecutionPhase == bridge.PhaseAwaitingLocalElevation:
		out["note"] = "请在目标电脑确认本次操作。"
		out["elevationExpiresAt"] = job.ElevationExpiresAt
	case job.ExecutionPhase == bridge.PhaseRejected || job.ExecutionPhase == bridge.PhaseFailed:
		out["note"] = "请在影策本地连接页面查看设备反馈。"
	case job.ExecutionPhase == bridge.PhaseSucceeded:
		var result map[string]any
		if json.Unmarshal(job.Result, &result) == nil {
			clean := map[string]any{}
			for _, field := range []string{"durationSec", "sizeBytes", "width", "height", "fps", "videoCount", "audioCount", "subtitleCount", "totalDurationSec", "outputCount"} {
				if n, ok := result[field].(float64); ok && n >= 0 && mcpSafeNumbers(n) {
					clean[field] = n
				}
			}
			for _, field := range []string{"hasAudio", "installedLocal"} {
				if value, ok := result[field].(bool); ok {
					clean[field] = value
				}
			}
			for _, field := range []string{"videoCodec", "audioCodec"} {
				switch codec, _ := result[field].(string); codec {
				case "h264", "hevc", "av1", "vp8", "vp9", "mpeg4", "mjpeg", "prores", "aac", "mp3", "flac", "opus", "vorbis", "pcm_s16le":
					clean[field] = codec
				}
			}
			// Only return a local basename generated by this operation, never a path.
			if job.Command == bridge.CmdJianyingCreateDraft && result["draftName"] == mcpDeviceDraftName(workID) {
				clean["draftName"] = result["draftName"]
			}
			if image, _ := result["firstFile"].(string); job.Command == bridge.CmdComfyUIRun && mcpDeviceImageName.MatchString(image) {
				clean["firstFile"] = image
			}
			out["result"] = clean
		}
	case job.CancelIntent == bridge.CancelRequested:
		out["note"] = "已请求取消，请等待设备确认。"
	case !bridge.IsTerminalPhase(job.ExecutionPhase):
		out["note"] = "已创建本机任务。请用 workId 和 jobId 调用 bridge_job_get 查询执行结果。"
	}
	return out
}

func (s *Service) describeDeviceWork(ctx context.Context, userID, tool string, args map[string]any) (mcpWorkSpec, error) {
	if tool == "bridge_job_cancel" {
		row, job, err := s.mcpBoundDeviceJob(ctx, userID, args)
		if err != nil {
			return mcpWorkSpec{}, err
		}
		details := map[string]any{"workId": row.ID, "jobId": job.ID, "deviceId": job.DeviceID}
		return mcpWorkSpec{Title: "取消设备任务", Summary: "向本机请求停止，已生成的文件会保留。", TargetID: job.ID,
			Direct: true, Details: details, Fingerprint: mcpWorkFingerprint(details)}, nil
	}
	spec, _, err := s.mcpDevicePlan(ctx, userID, tool, args, "")
	return spec, err
}

// Generate the same typed request again immediately before dispatch. Include
// device identity, both revisions and the selected artifact digests in approval.
func (s *Service) mcpDevicePlan(ctx context.Context, userID, tool string, args map[string]any, workID string) (mcpWorkSpec, BridgeJobCreateRequest, error) {
	var spec mcpWorkSpec
	req := BridgeJobCreateRequest{DeviceID: stringValue(args["deviceId"]), Command: mcpDeviceCommand(tool), TimeoutSec: 300}
	if userID == "" || req.DeviceID == "" || req.Command == "" {
		return spec, req, BadAuthRequest("请选择有效设备和支持的媒体操作")
	}
	dev, err := s.GetBridgeDevice(userID, req.DeviceID)
	if err != nil {
		return spec, req, err
	}
	if dev.Status != bridge.DeviceStatusActive {
		return spec, req, Forbidden("目标设备已撤销")
	}
	if dev.Paused || dev.ConnectionState != bridge.ConnOnline {
		return spec, req, NewAppError(409, "设备已暂停或未在线，请先在本地连接页面检查设备状态")
	}
	if !slices.Contains(mcpDeviceCapabilities(dev), tool) {
		return spec, req, NewAppError(409, "设备尚未上报所需能力，请检查本机工具和适配器开关")
	}
	label := firstNonEmpty(mcpDeviceLabel(dev.Name), dev.ID)
	spec.TargetID = dev.ID
	details := map[string]any{"deviceId": dev.ID, "deviceName": label}
	payload := map[string]any{}
	hashes := map[string]string{}
	switch req.Command {
	case bridge.CmdComfyUIRun:
		spec.Title = "本机 ComfyUI 文生图"
		spec.Summary = fmt.Sprintf("在「%s」使用固定流程生成一张图片并保存在本机。", label)
		req.TimeoutSec = 600
		if err = mcpComfyPayload(args, payload, details); err != nil {
			return spec, req, err
		}
	case bridge.CmdMediaInspect, bridge.CmdJianyingCreateDraft:
		origin, err := validatePublicResourceBaseURL(publicSiteURL())
		if err != nil || origin.ForceQuery {
			return spec, req, BadAuthRequest("请先配置有效的 CANVAS_PUBLIC_BASE_URL，供设备下载选中的媒体产物")
		}
		req.PublicOrigin = origin.String()
		if err = s.mcpDeviceInputs(ctx, userID, &req, args, payload, details, hashes); err != nil {
			return spec, req, err
		}
		if req.Command == bridge.CmdMediaInspect {
			spec.Title = "本机媒体质检"
			spec.Summary = fmt.Sprintf("将一份媒体产物下载到「%s」，使用 ffprobe 读取媒体参数。", label)
		} else {
			spec.Title = "新建本机剪映草稿"
			spec.Summary = fmt.Sprintf("将 %d 份媒体产物下载到「%s」并新建剪映草稿。", len(req.InputArtifactIDs), label)
		}
	}
	req.Summary = spec.Summary
	details["timeoutSec"] = req.TimeoutSec
	spec.Details = details
	spec.Fingerprint = mcpWorkFingerprint([]any{userID, req.Command, dev.KeyThumbprint, dev.CapabilityRevision, dev.GrantRevision, details, payload, hashes, req.PublicOrigin})
	if workID != "" {
		req.OperationID = "mcp:" + workID
		if req.Command == bridge.CmdJianyingCreateDraft {
			// The desktop writer creates a directory by name. Never overwrite a caller-chosen draft.
			payload["draftName"] = mcpDeviceDraftName(workID)
		}
	}
	req.Arguments, err = json.Marshal(payload)
	if err != nil || len(req.Arguments) > bridge.MaxJobPayloadBytes {
		return spec, req, BadAuthRequest("设备媒体参数无效或过长")
	}
	return spec, req, nil
}

func (s *Service) mcpDeviceInputs(ctx context.Context, userID string, req *BridgeJobCreateRequest, args, payload, details map[string]any, hashes map[string]string) error {
	inputs := []map[string]any{}
	names := map[string]bool{}
	var total int64
	add := func(id, kind string, duration float64) (string, error) {
		a, err := s.repo.WithContext(ctx).BridgeArtifactForUser(userID, id)
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return "", NotFound("设备媒体产物不存在或不属于本账号")
		}
		if err != nil {
			return "", err
		}
		actual := mcpBridgeMediaKind(a)
		if actual == "" || (kind != "" && kind != actual) {
			return "", BadAuthRequest("请选择已就绪且类型匹配的 Bridge 媒体产物")
		}
		total += a.SizeBytes
		key := strings.ToLower(a.Filename)
		if names[key] || total > bridge.MaxArtifactBytes {
			return "", BadAuthRequest("所选产物不能重名，合计不能超过 256 MiB")
		}
		names[key] = true
		req.InputArtifactIDs = append(req.InputArtifactIDs, a.ID)
		hashes[a.ID] = a.SHA256
		info := map[string]any{"artifactId": a.ID, "filename": a.Filename, "kind": actual, "sizeBytes": a.SizeBytes}
		if duration > 0 {
			info["durationSec"] = duration
		}
		inputs = append(inputs, info)
		return a.Filename, nil
	}
	if req.Command == bridge.CmdMediaInspect {
		if _, err := add(stringValue(args["artifactId"]), "", 0); err != nil {
			return err
		}
	} else {
		ratio := firstNonEmpty(stringValue(args["aspectRatio"]), "9:16")
		details["aspectRatio"] = ratio
		width, height := mcpDeviceDimensions(ratio, 1080, 1920)
		payload["width"], payload["height"], payload["fps"] = width, height, 30
		for _, kind := range []string{"video", "audio"} {
			raw, _ := args[kind+"s"].([]any)
			if (kind == "video" && len(raw) == 0) || len(raw) > 20 {
				return BadAuthRequest("剪映草稿需要视频片段，每轨最多 20 段")
			}
			clips := make([]map[string]any, 0, len(raw))
			for _, item := range raw {
				clip, _ := item.(map[string]any)
				duration, _ := clip["durationSec"].(float64)
				if duration < 0.1 || duration > 3600 {
					return BadAuthRequest("每段时长须在 0.1 到 3600 秒之间")
				}
				filename, err := add(stringValue(clip["artifactId"]), kind, duration)
				if err != nil {
					return err
				}
				clips = append(clips, map[string]any{"filename": filename, "durationSec": duration})
			}
			payload[kind+"s"] = clips
		}
	}
	details["inputs"] = inputs
	return nil
}

func mcpDeviceDraftName(workID string) string { return "yingce-" + mcpWorkFingerprint(workID)[:16] }

func mcpDeviceDimensions(ratio string, short, long int) (int, int) {
	switch ratio {
	case "9:16":
		return short, long
	case "16:9":
		return long, short
	default:
		return short, short
	}
}

func mcpComfyPayload(args, payload, details map[string]any) error {
	checkpoint := stringValue(args["checkpoint"])
	if mcpDeviceLabel(checkpoint) == "" || !strings.HasSuffix(checkpoint, ".safetensors") {
		return BadAuthRequest("请指定本机 .safetensors 模型文件名，不支持路径")
	}
	prompt, negative := stringValue(args["prompt"]), stringValue(args["negativePrompt"])
	if prompt == "" || safeGenerationText(prompt, 2000) != prompt || safeGenerationText(negative, 1000) != negative || mcpDeviceCredential.MatchString(prompt) || mcpDeviceCredential.MatchString(negative) {
		return BadAuthRequest("请使用纯文本提示词，勿包含链接或凭据")
	}
	seed := mcpInt(args, "seed")
	ratio := firstNonEmpty(stringValue(args["aspectRatio"]), "1:1")
	width, height := mcpDeviceDimensions(ratio, 576, 1024)
	details["checkpoint"], details["prompt"], details["negativePrompt"] = checkpoint, prompt, negative
	details["seed"], details["aspectRatio"] = seed, ratio

	// Only these built-in nodes can run. Prompt text is data, never a graph or tool name.
	node := func(kind string, inputs map[string]any) map[string]any {
		return map[string]any{"class_type": kind, "inputs": inputs}
	}
	link := func(id string, index int) []any { return []any{id, index} }
	payload["workflow"] = map[string]any{
		"1": node("CheckpointLoaderSimple", map[string]any{"ckpt_name": checkpoint}),
		"2": node("EmptyLatentImage", map[string]any{"width": width, "height": height, "batch_size": 1}),
		"3": node("CLIPTextEncode", map[string]any{"text": prompt, "clip": link("1", 1)}),
		"4": node("CLIPTextEncode", map[string]any{"text": negative, "clip": link("1", 1)}),
		"5": node("KSampler", map[string]any{
			"seed": seed, "steps": 20, "cfg": 7, "sampler_name": "euler", "scheduler": "normal", "denoise": 1,
			"model": link("1", 0), "positive": link("3", 0), "negative": link("4", 0), "latent_image": link("2", 0),
		}),
		"6": node("VAEDecode", map[string]any{"samples": link("5", 0), "vae": link("1", 2)}),
		"7": node("SaveImage", map[string]any{"images": link("6", 0), "filename_prefix": "yingce-mcp"}),
	}
	return nil
}

// Commit the work receipt with the actual Bridge job (or cancellation) and
// control outbox. A disconnected MCP caller can always recover the same job ID.
func (s *Service) executeDeviceWork(ctx context.Context, work *model.MCPWorkAction, args map[string]any) (any, error) {
	if work == nil || work.ID == "" || work.UserID == "" || work.SourceType != "mcp" || work.SourceID == "" || work.Status != "executing" {
		return nil, Forbidden("设备操作尚未获准执行")
	}
	var current *model.MCPWorkAction
	var result map[string]any
	var notify string
	err := s.repo.WithContext(ctx).Transaction(func(tx *repository.Repository) error {
		if err := s.lockWorkSource(tx, work); err != nil {
			return err
		}
		locked, err := tx.LockMCPWorkAction(work.UserID, work.ID)
		if err != nil {
			return err
		}
		current = locked
		if current.ToolName != work.ToolName || current.SourceType != work.SourceType || current.SourceID != work.SourceID ||
			current.SourceRevision != work.SourceRevision || current.CredentialID != work.CredentialID || current.TargetID != work.TargetID ||
			current.Fingerprint != work.Fingerprint || current.ArgumentsHash != mcpWorkFingerprint(args) {
			return creationConflict("设备工作单已变化，请重新核对")
		}
		if current.Status == "completed" {
			return json.Unmarshal([]byte(current.ResultJSON), &result)
		}
		if current.Status != "executing" || !current.ExpiresAt.After(time.Now()) {
			return creationConflict("设备工作单已失效")
		}
		if current.ToolName != "bridge_job_cancel" {
			if _, err = tx.LockBridgeWorkDevice(current.UserID, current.TargetID); err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return creationConflict("设备已暂停或已撤销")
				}
				return err
			}
		}
		local := &Service{repo: tx, dataDir: s.dataDir, bridge: s.bridgeHub()}
		result, err = local.dispatchMCPDeviceJob(ctx, current, args)
		if err != nil {
			return err
		}
		encoded, err := json.Marshal(result)
		if err != nil {
			return err
		}
		current.Status, current.ResultJSON = "completed", string(encoded)
		notify = stringValue(result["deviceId"])
		return tx.UpdateMCPWorkAction(current, "executing")
	})
	if err != nil {
		return nil, creationError(err)
	}
	*work = *current
	if notify != "" {
		// The original Bridge wake-up may have occurred before this outer commit.
		s.bridgeHub().NotifyOutbox(context.Background(), notify)
	}
	return result, nil
}

func (s *Service) dispatchMCPDeviceJob(ctx context.Context, work *model.MCPWorkAction, args map[string]any) (map[string]any, error) {
	if work.ToolName == "bridge_job_cancel" {
		row, job, err := s.mcpBoundDeviceJob(ctx, work.UserID, args)
		if err != nil {
			return nil, err
		}
		if row.SourceType != work.SourceType || row.SourceID != work.SourceID || row.SourceRevision != work.SourceRevision ||
			(row.CredentialID != "" && row.CredentialID != work.CredentialID) || work.TargetID != job.ID {
			return nil, Forbidden("只能取消本授权创建的任务")
		}
		if err = ctx.Err(); err != nil {
			return nil, err
		}
		if !bridge.IsTerminalPhase(job.ExecutionPhase) && job.CancelIntent != bridge.CancelRequested {
			job, err = s.CancelBridgeJob(work.UserID, job.ID, "mcp_cancel")
			if err != nil {
				return nil, err
			}
		}
		return mcpDeviceProgress(row.ID, job), nil
	}
	spec, req, err := s.mcpDevicePlan(ctx, work.UserID, work.ToolName, args, work.ID)
	if err != nil {
		return nil, err
	}
	if spec.TargetID != work.TargetID || spec.Fingerprint != work.Fingerprint {
		return nil, NewAppError(409, "设备权限、能力或媒体产物已变化，请重新申请审批")
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	job, err := s.CreateBridgeJob(work.UserID, req)
	if err != nil {
		return nil, err
	}
	if job.DeviceID != req.DeviceID || job.Command != req.Command || job.PayloadJSON != string(req.Arguments) || len(job.InputArtifacts) != len(req.InputArtifactIDs) {
		return nil, NewAppError(409, "已有设备任务与本次审批内容不一致")
	}
	for i, ref := range job.InputArtifacts {
		if ref.ArtifactID != req.InputArtifactIDs[i] {
			return nil, NewAppError(409, "已有设备任务的媒体产物不一致")
		}
	}
	return mcpDeviceProgress(work.ID, job), nil
}
