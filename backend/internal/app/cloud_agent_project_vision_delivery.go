package app

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"io"
	"slices"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
)

// 只有服务端 task.operation 才能启用本路径。客户端输入、工具回执及模型自报都不能签发交付记录。
func projectVisionRequest(ctx context.Context) bool {
	metadata, ok := ctx.Value(providerAnalyticsKey{}).(providerAnalyticsContext)
	return ok && metadata.Operation == projectVisionOperation && metadata.TaskID != "" && metadata.UserID != ""
}

type projectVisionDelivery struct {
	Model   string   `json:"model"`
	Sources string   `json:"sources"`
	SHA256  []string `json:"sha256"`
}

var errProjectVisionDelivery = errors.New("视觉核验未能确认图片已按顺序交付模型")

// 对照最终协议的 user 媒体部分和服务端实际读取、压缩后的图片，不能用占位清单或文字中的
// data URL 代替。只做流式摘要，不在任务结果写入像素、地址或凭证。
func prepareProjectVisionDelivery(input canvasGenerationInput, body map[string]any) (projectVisionDelivery, error) {
	var delivery projectVisionDelivery
	if input.StreamText || body == nil || len(input.ReferenceImages) < 1 || len(input.ReferenceImages) > 3 {
		return delivery, errProjectVisionDelivery
	}
	delivery.Model = sanitizeCloudAgentChildText(input.Config.Model)
	if delivery.Model == "" || len(delivery.Model) > 256 {
		return delivery, errProjectVisionDelivery
	}
	// 此任务从不需要工具。空工具表与 tool_choice 组合还会触发部分渠道重试。
	for _, key := range []string{"tools", "tool_choice", "parallel_tool_calls", "toolConfig"} {
		delete(body, key)
	}
	keys := make([]string, 0, len(input.ReferenceImages))
	for _, field := range []string{"messages", "input", "contents"} {
		for _, message := range creationMaps(body[field]) {
			if stringField(message, "role") != "user" {
				continue
			}
			content := message["content"]
			if field == "contents" {
				content = message["parts"]
			}
			for _, part := range creationMaps(content) {
				var mime, data string
				switch {
				case field == "input" && part["type"] == "input_image":
					mime, data, _ = parseBase64DataURL(stringField(part, "image_url"))
				case field == "messages" && part["type"] == "image_url":
					mime, data, _ = parseBase64DataURL(stringField(protocolBodyObject(part["image_url"]), "url"))
				case field == "messages" && part["type"] == "image":
					source := protocolBodyObject(part["source"])
					if source["type"] == "base64" {
						mime, data = stringField(source, "media_type"), stringField(source, "data")
					}
				case field == "contents" && part["inlineData"] != nil:
					inline := protocolBodyObject(part["inlineData"])
					mime, data = stringField(inline, "mimeType"), stringField(inline, "data")
				default:
					continue
				}
				index := len(delivery.SHA256)
				if index >= len(input.ReferenceImages) {
					return delivery, errProjectVisionDelivery
				}
				ref := input.ReferenceImages[index]
				expected, encoded, ok := parseBase64DataURL(ref.DataURL)
				if !ok || !strings.HasPrefix(ref.StorageKey, "resource:") || !strings.HasPrefix(mime, "image/") || mime != expected || data != encoded {
					return delivery, errProjectVisionDelivery
				}
				sum := sha256.New()
				reader := io.TeeReader(base64.NewDecoder(base64.StdEncoding, strings.NewReader(data)), sum)
				config, _, err := image.DecodeConfig(reader)
				if err != nil || config.Height < 1 || config.Width < 1 {
					return delivery, errProjectVisionDelivery
				}
				if _, err := io.Copy(io.Discard, reader); err != nil {
					return delivery, errProjectVisionDelivery
				}
				delivery.SHA256 = append(delivery.SHA256, hex.EncodeToString(sum.Sum(nil)))
				keys = append(keys, ref.StorageKey)
			}
		}
	}
	if len(delivery.SHA256) != len(input.ReferenceImages) {
		return delivery, errProjectVisionDelivery
	}
	delivery.Sources = creationHash(keys)
	return delivery, nil
}

type projectVisionTaskInput struct {
	Admission projectVisionAdmission `json:"projectVisionAdmission"`
	Metadata  struct {
		ProjectVision projectVisionBinding `json:"projectVision"`
	} `json:"metadata"`
	Images []providerMedia `json:"referenceImages"`
}

func (in *projectVisionTaskInput) matchesImages() bool {
	frames := in.Metadata.ProjectVision.Frames
	if len(frames) < 1 || len(frames) > 3 || len(in.Images) != len(frames) {
		return false
	}
	for i, frame := range frames {
		if in.Images[i].StorageKey != "resource:"+frame.ResourceID || frame.Signature == "" {
			return false
		}
	}
	return true
}

// 排队期间用户可能撤销采纳、删除来源、移动画布或关闭记忆。仅在仍与已授权版本
// 完全一致时允许 Worker 读取和发送像素；过期授权不得改用新版本或重建帧。
func (s *Service) checkProjectVisionDispatch(task *model.Task) error {
	stale := creationConflict("视觉核验授权或素材已变化，请在原项目中重新确认")
	var input projectVisionTaskInput
	if task == nil || task.Operation != projectVisionOperation || task.Type != "canvas_text" || task.UserID == "" ||
		task.AgentRunID == "" ||
		json.Unmarshal([]byte(task.InputJSON), &input) != nil || !input.Admission.valid() || !input.matchesImages() {
		return stale
	}
	origin := input.Admission.Origin
	slots := projVisionTaskSlots(task.UserID, task.AgentRunID)
	index := slices.Index(slots, task.ID)
	if index < 0 || (index == 0) != (origin.Target == nil) {
		return stale
	}
	ctx, err := s.projectMemoryContext(task.UserID, task.AgentRunID, origin.Level)
	if err != nil {
		return err
	}
	enabled, err := s.projectMemoryEnabled(task.UserID)
	if err != nil {
		return err
	}
	if !enabled || ctx.run.CanvasID != task.ProjectID || !ctx.state.Request.VisionEnabled {
		return stale
	}
	m, err := s.repo.AgentProjectMemory(ctx.scope, origin.MemoryID)
	if err != nil {
		return projectMemoryLookup(err)
	}
	if m.State == "deleted" || m.Sequence != origin.ExpectedRevision || projectVisionFacets[m.Facet] == "" {
		return stale
	}
	revision, err := s.memoryCandidate(m, origin.RevisionID)
	if err != nil {
		return err
	}
	if revision.EvidenceKind != "metadata" || revision.ResourceID == "" {
		return stale
	}
	source, err := s.repo.ResourceForUser(task.UserID, revision.ResourceID)
	if err != nil {
		return projectMemoryLookup(err)
	}
	binding := input.Metadata.ProjectVision
	if binding.Fingerprint != input.Admission.fingerprint(ctx.run, ctx.state.Request, source, m.Facet) ||
		creationHash(binding.Target) != creationHash(origin.Target) || binding.Selection != projectVisionSelection(revision.ResourceID, origin.Target) ||
		(binding.FrameHash != "" || binding.Target != nil) && binding.FrameHash != binding.hash() {
		return stale
	}
	siblings, err := s.repo.TasksForUserIDs(task.UserID, slices.Delete(slots, index, index+1))
	if err != nil {
		return err
	}
	used := ctx.state.cloudAgentImageInspectionCalls()
	for _, sibling := range siblings {
		var prior projectVisionTaskInput
		if sibling.AgentRunID != task.AgentRunID || sibling.Operation != projectVisionOperation || !cloudAgentTaskTerminal(sibling.Status) ||
			json.Unmarshal([]byte(sibling.InputJSON), &prior) != nil || len(prior.Metadata.ProjectVision.Frames) == 0 {
			return stale
		}
		used += len(prior.Metadata.ProjectVision.Frames)
	}
	remaining, err := s.cloudAgentDispatchBudget(ctx.run, ctx.state, task.ID)
	if err != nil {
		return err
	}
	refs, err := s.cloudAgentVisionReferences(ctx.state.Request)
	if err != nil {
		return err
	}
	if remaining <= 0 || task.AuthorizedChargeMicrocredits < 0 || task.AuthorizedChargeMicrocredits > min(remaining, input.Admission.Limit) ||
		len(binding.Frames) > min(refs.MaxImages, cloudAgentMaxImageInspectionCallsPerRun-used) {
		return stale
	}
	return s.validateProjectVisionBinding(task.UserID, revision.ResourceID, binding)
}

func (s *Service) projectVisionObservation(task *model.Task, resourceID, fingerprint string) (projectMemoryObservation, error) {
	var empty projectMemoryObservation
	var input projectVisionTaskInput
	if json.Unmarshal([]byte(task.InputJSON), &input) != nil || input.Metadata.ProjectVision.Fingerprint != fingerprint {
		return empty, creationConflict("本轮已绑定其他视觉核验请求，请勿更换素材或授权")
	}
	binding := input.Metadata.ProjectVision
	frames := binding.Frames
	if len(frames) < 1 || len(frames) > 3 || (binding.FrameHash != "" || binding.Target != nil) && binding.FrameHash != binding.hash() {
		return empty, errProjectVisionDelivery
	}
	switch task.Status {
	case model.TaskStatusQueued, model.TaskStatusRunning:
		if !input.matchesImages() {
			return empty, errProjectVisionDelivery
		}
		return projectMemoryObservation{TaskID: task.ID, Status: "pending"}, nil
	case model.TaskStatusSucceeded:
	default:
		return empty, BadAuthRequest("本次视觉核验已失败或取消，未保存观察结果，不会自动重提")
	}
	if err := s.validateProjectVisionBinding(task.UserID, resourceID, binding); err != nil {
		return empty, err
	}
	result, err := readProjectVisionResult(task, frames)
	if err != nil {
		return empty, err
	}
	switch binding.AnalysisStatus {
	case "fallback":
		result.Value = "专业分析不可用，以下基于基础拆镜。" + result.Value
	case "review":
		result.Value = "专业拆镜提示需要人工复核。" + result.Value
	}
	result.Coverage = binding.coverage()
	return result, nil
}

func readProjectVisionResult(task *model.Task, frames []projectVisionFrame) (projectMemoryObservation, error) {
	var empty projectMemoryObservation
	var result struct {
		Text     string                `json:"text"`
		Calls    []json.RawMessage     `json:"toolCalls"`
		Delivery projectVisionDelivery `json:"projectVisionDelivery"`
	}
	if json.Unmarshal([]byte(task.ResultJSON), &result) != nil || len(result.Calls) != 0 || result.Delivery.Model == "" ||
		sanitizeCloudAgentChildText(result.Delivery.Model) != result.Delivery.Model || len(result.Delivery.SHA256) != len(frames) || len(frames) < 1 || len(frames) > 3 {
		return empty, errProjectVisionDelivery
	}
	// 完成时 publicTaskInputJSON 已清除 referenceImages，按保留的附件清单复算交付顺序摘要。
	keys := make([]string, len(frames))
	for i, frame := range frames {
		keys[i] = "resource:" + frame.ResourceID
	}
	if result.Delivery.Sources != creationHash(keys) {
		return empty, errProjectVisionDelivery
	}
	var report struct {
		Images []struct {
			Index       int    `json:"index"`
			Observed    bool   `json:"observed"`
			Observation string `json:"observation"`
			Inference   string `json:"inference"`
		} `json:"images"`
	}
	if len(result.Text) > 16<<10 || decodeCloudAgentJSONObject(result.Text, &report) != nil || len(report.Images) != len(frames) {
		return empty, BadAuthRequest("模型没有提供与附件逐一对应的视觉观察，未保存记忆")
	}
	var values, inferences []string
	evidence := make([]map[string]any, 0, len(frames))
	for i, item := range report.Images {
		digest := result.Delivery.SHA256[i]
		if _, err := hex.DecodeString(digest); len(digest) != 64 || err != nil {
			return empty, errProjectVisionDelivery
		}
		observation, inference := sanitizeCloudAgentChildText(item.Observation), sanitizeCloudAgentChildText(item.Inference)
		if item.Index != i+1 || !item.Observed || observation == "" || strings.EqualFold(observation, "unknown") ||
			(strings.TrimSpace(item.Inference) != "" && inference == "") {
			return empty, BadAuthRequest("模型未能明确辨认所有图片，未保存视觉记忆")
		}
		proof := map[string]any{"index": i + 1, "sha256": digest}
		prefix := ""
		if frames[i].TimeMs >= 0 {
			proof["timeMs"] = frames[i].TimeMs
			prefix = fmt.Sprintf("%d 毫秒画面，", frames[i].TimeMs)
		}
		evidence = append(evidence, proof)
		values = append(values, prefix+observation)
		if inference != "" {
			inferences = append(inferences, prefix+inference)
		}
	}
	encoded, err := json.Marshal(map[string]any{"taskId": task.ID, "model": result.Delivery.Model, "images": evidence})
	value, inference := strings.Join(values, "\n"), strings.Join(inferences, "\n")
	if err != nil || len(encoded) > 1800 || utf8.RuneCountInString(value) > 400 || utf8.RuneCountInString(inference) > 180 {
		return empty, BadAuthRequest("视觉核验结果超出记忆长度上限，未保存记忆")
	}
	return projectMemoryObservation{TaskID: task.ID, Status: "observed", Value: value, Inference: inference, Proof: string(encoded)}, nil
}
