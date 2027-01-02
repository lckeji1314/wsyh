package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"io"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// 探测结果只在本次校验中传递，不保存文件、上游链接或存储位置。
type agentMediaDeliveryProbe struct {
	taskSignature string
	kind          string
	content       string
	outputs       []agentDeliveryOutput
	status        string
	reason        string
}

type agentDeliveryOutput struct {
	resourceID string
	signature  string
	durationMS int64
}

// 防止高并发恢复时成批拉取原图或启动 ffprobe。人工重新核验也共用同一上限。
var agentDeliveryReaders = make(chan struct{}, 2)

func deliveryTaskSignature(t *model.Task) string {
	return creationHash([]any{t.UserID, t.ID, t.AgentRunID, t.ProjectID, t.Type, t.Status, t.RouteRun, t.GenerationID, t.ApprovalID, t.ResultJSON})
}

// 只接受 Worker 的顶层产物。metadata 内的参考图、封面和输入地址不能证明生成成功。
func agentDeliveryOutputs(t *model.Task) (agentMediaDeliveryProbe, bool) {
	var p agentMediaDeliveryProbe
	var result map[string]any
	if json.Unmarshal([]byte(t.ResultJSON), &result) != nil {
		return p, false
	}
	p.kind = taskOutputMediaType(t.Type)
	var raw []any
	var text bool
	switch t.Type {
	case "canvas_image", "canvas_model":
		raw, _ = result[p.kind+"s"].([]any)
	case "canvas_video":
		if result["videos"] != nil {
			raw, _ = result["videos"].([]any)
		} else {
			raw = []any{result["video"]}
		}
	case "canvas_audio":
		raw, _ = result["audios"].([]any)
		if len(raw) == 0 && result["audio"] != nil {
			raw = []any{result["audio"]}
		}
		if len(raw) == 0 {
			text = true
			p.kind = "file"
			raw, _ = result["files"].([]any)
			p.content = stringValue(result["text"])
			if data, ok := result["data"]; ok {
				b, err := json.MarshalIndent(data, "", "  ")
				if err != nil {
					return p, false
				}
				p.content += "\n\n" + string(b)
			}
		}
	default:
		return p, false
	}
	if len(raw) > mediaCheckpointItemLimit(p.kind) {
		return p, false
	}
	for _, item := range raw {
		row, ok := item.(map[string]any)
		if !ok {
			return p, false
		}
		rawID := stringValue(row["resourceId"])
		id := validCanvasResourceID(rawID)
		if rawID != "" && id == "" {
			return p, false
		}
		for _, field := range []string{"storageKey", "url", "dataUrl"} {
			if value := stringValue(row[field]); value != "" {
				resolved := canvasResourceID(value)
				if resolved == "" || (id != "" && id != resolved) {
					return p, false
				}
				id = resolved
			}
		}
		if id == "" {
			return p, false
		}
		p.outputs = append(p.outputs, agentDeliveryOutput{resourceID: id})
		if text {
			name := strings.NewReplacer("[", "", "]", "").Replace(firstNonEmpty(stringValue(row["name"]), "下载文件"))
			p.content += "\n\n[" + name + "](<" + resourceFileURL(id) + ">)"
		}
	}
	if text {
		p.content = strings.TrimSpace(p.content)
		return p, p.content != ""
	}
	return p, len(p.outputs) > 0
}

func deliveryResources(repo *repository.Repository, userID string, outputs []agentDeliveryOutput) (map[string]*model.Resource, error) {
	ids := make([]string, 0, len(outputs))
	for _, o := range outputs {
		ids = append(ids, o.resourceID)
	}
	rows, err := repo.ResourcesForUserIDs(userID, ids)
	if err != nil {
		return nil, err
	}
	resources := make(map[string]*model.Resource, len(rows))
	for i := range rows {
		r := &rows[i]
		if r.UserID != userID || r.Status != model.ResourceStatusReady {
			continue
		}
		if err := repo.ResolveResourceObject(r); err != nil {
			return nil, err
		}
		if r.Status == model.ResourceStatusReady {
			resources[r.ID] = r
		}
	}
	return resources, nil
}

// 在运行事务和画布写锁之外完成所有文件读取。只允许读取账号资源，绝不回访结果中的 URL。
func (s *Service) probeAgentDelivery(t *model.Task) agentMediaDeliveryProbe {
	return s.probeAgentDeliveryContext(context.Background(), t)
}

func (s *Service) probeAgentDeliveryContext(parent context.Context, t *model.Task) agentMediaDeliveryProbe {
	if t == nil || t.ID == "" || t.UserID == "" || t.Status != model.TaskStatusSucceeded {
		return agentMediaDeliveryProbe{}
	}
	p, ok := agentDeliveryOutputs(t)
	p.taskSignature = deliveryTaskSignature(t)
	if !ok {
		p.status, p.reason = "failed", "output_missing"
		return p
	}
	if len(p.outputs) == 0 {
		p.status = "verified"
		return p
	}
	ctx, cancel := context.WithTimeout(parent, mediaProbeTimeout)
	defer cancel()
	select {
	case agentDeliveryReaders <- struct{}{}:
		defer func() { <-agentDeliveryReaders }()
	case <-ctx.Done():
		p.status, p.reason = "unknown", "probe_busy"
		return p
	}
	resources, err := deliveryResources(s.repo.WithContext(ctx), t.UserID, p.outputs)
	if err != nil {
		p.status, p.reason = "unknown", "resource_lookup"
		return p
	}
	verified := 0
	for i := range p.outputs {
		o := &p.outputs[i]
		r := resources[o.resourceID]
		status, reason := "failed", "resource_unavailable"
		if r != nil && r.Kind == p.kind && (p.kind == "file" || strings.HasPrefix(strings.ToLower(r.MimeType), p.kind+"/")) {
			o.signature = projectVisionImageSignature(r)
			o.durationMS, status, reason = s.probeDeliveryFile(ctx, r)
		}
		if status == "verified" {
			verified++
		} else if p.status == "" || (status == "failed" && p.status == "unknown") {
			p.status, p.reason = status, reason
		}
	}
	if verified == len(p.outputs) {
		p.status = "verified"
	} else if verified > 0 {
		p.status = "partial"
	}
	return p
}

func (s *Service) probeDeliveryFile(ctx context.Context, r *model.Resource) (int64, string, string) {
	if ctx.Err() != nil {
		return 0, "unknown", "probe_timeout"
	}
	if r.ObjectKey == "" || r.Size < 1 {
		return 0, "unknown", "file_metadata_missing"
	}
	if r.Provider == "local" {
		if !filepath.IsLocal(filepath.FromSlash(r.ObjectKey)) {
			return 0, "failed", "file_invalid"
		}
		stat, err := os.Lstat(s.resourceObjectPath(r.ObjectKey))
		if errors.Is(err, os.ErrNotExist) {
			return 0, "failed", "file_missing"
		}
		if err != nil {
			return 0, "unknown", "file_unreadable"
		}
		if !stat.Mode().IsRegular() || stat.Size() != r.Size {
			return 0, "failed", "file_mismatch"
		}
	}
	if r.Kind == "video" || r.Kind == "audio" {
		info, err := s.probeStoredResourceMedia(ctx, r)
		if err != nil || info.DurationMs <= 0 {
			return 0, "unknown", "duration_unavailable"
		}
		if r.Kind == "video" && (info.Width < 1 || info.Height < 1) {
			return info.DurationMs, "failed", "video_stream_missing"
		}
		if r.DurationMs > 0 && math.Abs(float64(r.DurationMs-info.DurationMs)) > 1 {
			return info.DurationMs, "failed", "duration_mismatch"
		}
		return info.DurationMs, "verified", ""
	}

	// 图片限制压缩字节和解码像素，超出上限保留原件并明确提示尚未核验。
	const maxImageBytes = 32 << 20
	if r.Kind == "image" && r.Size > maxImageBytes {
		return 0, "unknown", "image_limit"
	}
	window := "bytes=0-63"
	if r.Kind == "image" {
		window = ""
	}
	stream, err := s.openResourceRange(r.UserID, r, window)
	if err != nil {
		return 0, "unknown", "file_unreadable"
	}
	defer stream.Body.Close()
	closeOnTimeout := context.AfterFunc(ctx, func() { _ = stream.Body.Close() })
	defer closeOnTimeout()
	if r.ETag != "" && stream.ETag != "" && strings.Trim(r.ETag, "\"") != strings.Trim(stream.ETag, "\"") {
		return 0, "failed", "file_mismatch"
	}
	if r.Kind != "image" {
		var head [64]byte
		if _, err := io.ReadFull(stream.Body, head[:min(int64(len(head)), r.Size)]); err != nil {
			return 0, "unknown", "file_unreadable"
		}
		return 0, "verified", ""
	}
	if stream.ContentLength > 0 && stream.ContentLength != r.Size {
		return 0, "failed", "file_mismatch"
	}
	w, h, body, err := probeImageDimensions(io.LimitReader(stream.Body, maxImageBytes))
	if err != nil {
		return 0, "unknown", "file_unreadable"
	}
	if w <= 0 || h <= 0 {
		if r.MimeType == "image/avif" || r.MimeType == "image/webp" {
			info, err := s.probeStoredResourceMedia(ctx, r)
			if err == nil && info.Width > 0 && info.Height > 0 {
				return 0, "verified", ""
			}
			return 0, "unknown", "image_codec"
		}
		if r.Size > resourceImageProbeBytes {
			return 0, "unknown", "image_header_limit"
		}
		return 0, "failed", "invalid_image"
	}
	if w > mediaProbeMaxDimension || h > mediaProbeMaxDimension || int64(w)*int64(h) > 32<<20 {
		return 0, "unknown", "image_limit"
	}
	_, codec, err := image.Decode(body)
	if err != nil {
		if ctx.Err() != nil {
			return 0, "unknown", "probe_timeout"
		}
		return 0, "failed", "invalid_image"
	}
	mime := strings.ToLower(strings.TrimSpace(strings.SplitN(r.MimeType, ";", 2)[0]))
	if mime != "image/"+codec && !(codec == "jpeg" && mime == "image/jpg") {
		return 0, "failed", "image_type_mismatch"
	}
	return 0, "verified", ""
}

// 与真实写回同事务再读任务、资源身份及目标。文件校验期间发生的重试、换绑和替换不会沿用旧证据。
func verifyAgentMediaDelivery(repo *repository.Repository, run *model.CloudAgentExecution, task *model.Task, nodeID string, p agentMediaDeliveryProbe) CloudAgentDeliveryItem {
	item := CloudAgentDeliveryItem{NodeID: nodeID}
	fail := func(status, reason, detail string) CloudAgentDeliveryItem {
		item.Status, item.Reason, item.Detail = status, reason, detail
		return item
	}
	if run == nil || run.UserID == "" || run.ID == "" || run.CanvasID == "" || task == nil || task.ID == "" || task.UserID != run.UserID || task.AgentRunID != run.ID || task.ProjectID != run.CanvasID {
		return fail("failed", "task_mismatch", "任务与当前运行或画布不匹配")
	}
	item.TaskID = task.ID
	current, err := repo.TaskForUser(run.UserID, task.ID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return fail("failed", "task_missing", "任务已不可用")
	}
	if err != nil {
		return fail("unknown", "task_lookup", "任务状态暂时无法核验")
	}
	if current.AgentRunID != run.ID || current.ProjectID != run.CanvasID || current.RouteRun != task.RouteRun {
		return fail("failed", "task_mismatch", "原任务的绑定或版本已变化")
	}
	// 旧记录精简正文后可能没有 metadata。保留的目标标识必须与回执一致。
	if client := taskClientContext(current.InputJSON); client != nil && client.NodeID != "" && client.NodeID != nodeID {
		return fail("failed", "task_binding_changed", "原任务提交目标与待核验节点不一致")
	}
	switch current.Status {
	case model.TaskStatusRunning, model.TaskStatusQueued:
		return fail("pending", "task_pending", "任务仍在处理中")
	case model.TaskStatusCancelled:
		return fail("failed", "task_cancelled", "任务已取消")
	case model.TaskStatusSucceeded:
	default:
		if current.MediaRecoveryJSON != "" {
			return fail("unknown", "persistence", "作品保存未完成，请恢复原任务")
		}
		return fail("failed", "task_failed", "原任务未成功")
	}
	if p.taskSignature != deliveryTaskSignature(current) {
		return fail("unknown", "result_changed", "任务结果已变化，需重新核验")
	}
	item.OutputCount = len(p.outputs)
	item.Mode = taskOutputMediaType(current.Type)
	if len(p.outputs) > 0 {
		item.DurationMS = p.outputs[0].durationMS
	}
	switch p.reason {
	case "invalid_image", "image_type_mismatch", "video_stream_missing", "output_missing", "file_mismatch":
		item.StructureValid = new(bool)
	}
	if p.status != "verified" {
		detail := map[string]string{
			"duration_unavailable": "文件时长尚未测得，请核对原素材",
			"duration_mismatch":    "实测时长与原素材记录不符",
			"video_stream_missing": "原视频缺少有效画面流",
			"file_missing":         "媒体文件已不存在",
			"resource_unavailable": "任务产物未就绪或不可访问",
			"file_mismatch":        "实际文件与登记的素材不一致",
			"invalid_image":        "图片内容无法解码",
			"image_type_mismatch":  "图片实际格式与资源记录不符",
			"output_missing":       "任务未返回有效产物",
			"image_limit":          "图片超出安全解码上限",
		}[p.reason]
		return fail(p.status, p.reason, firstNonEmpty(detail, "媒体文件尚未核验，请核对原任务"))
	}
	resources, err := deliveryResources(repo, run.UserID, p.outputs)
	if err != nil {
		return fail("unknown", "resource_lookup", "产物状态暂时无法核验")
	}
	signatures := []string{p.taskSignature}
	for i, o := range p.outputs {
		resource := resources[o.resourceID]
		if resource == nil || resource.Kind != p.kind || projectVisionImageSignature(resource) != o.signature {
			return fail("failed", "resource_changed", "素材绑定或版本已变化")
		}
		signatures = append(signatures, o.signature)
		if i == 0 {
			item.ResourceID, item.OutputIndex = o.resourceID, new(int)
		}
	}
	item.SourceVersion = creationHash(signatures)
	if p.kind == "image" || p.kind == "video" || p.kind == "audio" {
		valid := true
		item.StructureValid = &valid
	}
	canvas, err := repo.CanvasProjectForUser(run.UserID, run.CanvasID)
	if err != nil {
		return fail("unknown", "canvas_unavailable", "原任务画布暂时无法读取")
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		return fail("unknown", "canvas_invalid", "画布内容无法核验")
	}
	nodes, err := creationObjects(doc["nodes"])
	if err != nil || nodeID == "" || nodes[nodeID] == nil {
		return fail("failed", "target_missing", "交付目标已变化")
	}
	node := nodes[nodeID]
	meta, _ := node["metadata"].(map[string]any)
	if meta["taskId"] != current.ID || meta["taskStatus"] != "succeeded" || meta["status"] != "success" {
		return fail("failed", "task_binding_changed", "节点未保留原任务的成功回执")
	}
	if p.kind == "file" {
		if node["type"] != "text" || meta["generationMode"] != "audio" || meta["content"] != p.content {
			return fail("failed", "text_mismatch", "音频操作的文本或附件与实际结果不符")
		}
	} else {
		if node["type"] != p.kind || item.ResourceID == "" || meta["storageKey"] != "resource:"+item.ResourceID || meta["content"] != resourceFileURL(item.ResourceID) {
			return fail("failed", "output_mismatch", "画布节点与任务主产物不一致")
		}
		if p.kind == "image" {
			if count, err := strconv.Atoi(fmt.Sprint(meta["count"])); err == nil && count > item.OutputCount {
				return fail("partial", "output_count", "图片数量少于目标数量，请核对已生成的产物")
			}
		}
		if p.kind == "video" {
			_, options, err := cloudAgentMediaDraftConfiguration(cloudAgentMediaArgs{Mode: "video", NodeID: nodeID}, doc)
			if err != nil {
				return fail("unknown", "duration_target_unknown", "无法核对目标视频时长，请检查原生成设置")
			}
			if seconds := options.DurationSeconds; seconds != nil && *seconds > 0 && math.Abs(*seconds*1000-float64(item.DurationMS)) > 500 {
				return fail("failed", "duration_mismatch", "实测视频时长与生成目标不符")
			}
		}
	}
	item.Status, item.Detail = "verified", fmt.Sprintf("已核对 %d 项产物及目标节点", item.OutputCount)
	if p.kind == "file" {
		item.Detail = "已核对音频操作的文本及附件"
	}
	if item.DurationMS > 0 {
		item.Detail += fmt.Sprintf("，实测时长 %d 毫秒", item.DurationMS)
	}
	return item
}
