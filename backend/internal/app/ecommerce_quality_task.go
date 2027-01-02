package app

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/imagelimit"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const ecommerceQualityStage = "consistency-review"

// Both the generic task endpoint and creation submissions accept client metadata.
// Neither may impersonate a server-prepared, version-bound paid review.
func (s *Service) guardEcommerceQualityTask(userID string, req CreateTaskRequest, input map[string]any) error {
	meta, _ := input["metadata"].(map[string]any)
	if stringValue(meta["stage"]) != ecommerceQualityStage && !req.ecommerceQuality {
		return nil
	}
	if !req.ecommerceQuality || req.creationPrepare == nil || req.admission != nil || strings.TrimSpace(userID) == "" ||
		req.ProjectID == "" || req.ProjectID != stringValue(meta["ecommerceProjectId"]) || stringValue(meta["source"]) != "ecommerce-agent" ||
		stringValue(meta["stage"]) != ecommerceQualityStage || req.Type != "canvas_text" || req.Operation != "text" || input["mode"] != "text" ||
		input["agentRequests"] != nil || taskInputUsesWorkflowProvider(input) || isTextReplayTaskRequest(input) {
		return BadAuthRequest("请通过电商作品的检查入口确认本次报价")
	}
	return nil
}

func isEcommerceQualityTask(task *model.Task) bool {
	if task == nil || task.Type != "canvas_text" {
		return false
	}
	var input struct {
		Metadata struct{ Source, Stage string }
	}
	return json.Unmarshal([]byte(task.InputJSON), &input) == nil && input.Metadata.Source == "ecommerce-agent" && input.Metadata.Stage == ecommerceQualityStage
}

type ecommerceQualityProposal struct {
	task        *model.Task
	order       *model.BillingOrder
	signature   string
	hash        string
	unavailable string
}

func qualityNotSupported(reason string) (*ecommerceQualityProposal, error) {
	return &ecommerceQualityProposal{unavailable: reason}, nil
}

// These checks concern the final channel, not just the logical capability or
// the draft's photo count. Dropping references to fit can hide SKU conflicts.
func (check *ecommerceInspection) capabilityProblem(text *TextCapabilityConfig, prompt string) string {
	if text == nil || text.References.MaxImages < len(check.source.Inputs) {
		return fmt.Sprintf("当前识图模型无法同时查看所需的 %d 张图片，请人工核对或更换模型", len(check.source.Inputs))
	}
	if text.References.PromptMaxChars > 0 && utf8.RuneCountInString(prompt) > text.References.PromptMaxChars {
		return "商品资料和检查要求超过当前模型输入上限，请人工核对"
	}
	for _, res := range check.media {
		if text.References.MaxImageBytes > 0 && res.Size > text.References.MaxImageBytes {
			return "检查图片超过当前模型单图上限，未删减参考图，请人工核对或更换模型"
		}
	}
	return ""
}

// 仅在报价和提交时预检已采用的本地 PNG。大图和其他存储仍走原流程，
// 不为文件检查下载远程对象，也不把未检查的内容记为视觉通过。
func (s *Service) inspectEcommerceLocalPNG(r model.Resource) (digest, problem string) {
	if r.Provider != "local" || r.MimeType != "image/png" || r.Size > resourceThumbnailSourceBytes {
		return "", ""
	}
	if r.Size <= 0 || !filepath.IsLocal(filepath.FromSlash(r.ObjectKey)) {
		return "", "待检成图的本地文件信息无效，请核对成品版本"
	}
	select {
	case agentDeliveryReaders <- struct{}{}:
		defer func() { <-agentDeliveryReaders }()
	case <-time.After(mediaProbeTimeout):
		return "", "本地图片核验繁忙，请稍后重新检查"
	}
	file, err := os.OpenInRoot(s.resourceObjectPath("."), filepath.FromSlash(r.ObjectKey))
	if err != nil {
		return "", "待检成图的本地文件不可读取，请核对成品版本"
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() != r.Size {
		return "", "待检成图的文件大小与保存记录不符，请核对成品版本"
	}
	data := make([]byte, r.Size)
	if _, err := io.ReadFull(file, data); err != nil {
		return "", "待检成图读取不完整，请核对成品版本"
	}
	digest = fmt.Sprintf("%x", sha256.Sum256(data))
	if r.ContentSHA256 != "" && !strings.EqualFold(r.ContentSHA256, digest) {
		return "", "待检成图的内容与保存记录不符，请核对成品版本"
	}
	// 部分历史渠道把所有内联图片标为 PNG，按解码器识别的真实格式处理。
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return "", "待检成图的 PNG 文件头无效，请重新保存图片"
	}
	if format != "png" {
		return digest, ""
	}
	if max(cfg.Width, cfg.Height) > mediaProbeMaxDimension || imagelimit.ValidateConfig(cfg.Width, cfg.Height, imagelimit.MaxPixels) != nil {
		return digest, ""
	}
	reader := bytes.NewReader(data)
	decoded, err := png.Decode(reader)
	if err != nil || reader.Len() != 0 {
		return "", "待检成图的 PNG 数据损坏或不完整，请重新保存图片"
	}
	// APNG 的默认画面可能全透明，不能据此判定整段动画为空。
	pixels, ok := decoded.(image.RGBA64Image)
	if !ok || bytes.Contains(data, []byte("\x00\x00\x00\x08acTL")) {
		return digest, ""
	}
	for y := 0; y < cfg.Height; y++ {
		for x := 0; x < cfg.Width; x++ {
			if pixels.RGBA64At(x, y).A != 0 {
				return digest, ""
			}
		}
	}
	return "", "待检成图完全透明，没有可供比对的内容，请重新选择成品"
}

func (s *Service) prepareEcommerceQuality(check *ecommerceInspection) (*ecommerceQualityProposal, error) {
	if check.source.Reason != "" {
		return qualityNotSupported(check.source.Reason)
	}
	if len(check.source.Inputs) < 2 {
		return qualityNotSupported("成图和实物依据不足，请人工核对")
	}
	pngDigest, reason := s.inspectEcommerceLocalPNG(check.media[check.source.Inputs[0].ResourceID])
	if reason != "" {
		return qualityNotSupported(reason)
	}
	setting, err := s.EcommerceAgentSetting()
	if err != nil {
		return nil, err
	}
	ref := setting.visionRef()
	prompt := ecommerceQualityPrompt(check.source.Facts, check.source.Inputs, check.key.Mode)
	cfg := map[string]any{}
	if ref.LogicalModelID != "" {
		logical, err := s.repo.LogicalModel(ref.LogicalModelID)
		if err != nil {
			return nil, err
		}
		revision, err := s.repo.LogicalModelRevision(logical.ActiveRevisionID)
		if err != nil {
			return nil, err
		}
		spec, err := DecodeCapabilitySpec(revision.CapabilitySpecJSON)
		if err != nil {
			return nil, err
		}
		if spec.Inputs["image"].Max < len(check.source.Inputs) {
			return qualityNotSupported(fmt.Sprintf("当前识图模型最多支持 %d 张图片，本次需 %d 张，请人工核对或更换模型", spec.Inputs["image"].Max, len(check.source.Inputs)))
		}
	} else if ref.ChannelModelID != "" && ref.ModelKey != "" && ref.ChannelID != "" {
		channel, err := s.repo.ChannelModel(ref.ChannelModelID)
		if err != nil {
			return nil, err
		}
		profile, err := normalizedChannelModelCapability(channel, s.protocolRegistry())
		if err != nil {
			return nil, err
		}
		if profile == nil {
			return qualityNotSupported("当前识图模型没有有效的多图能力配置")
		}
		if reason := check.capabilityProblem(profile.Text, prompt); reason != "" {
			return qualityNotSupported(reason)
		}
		cfg["channelId"], cfg["model"], cfg["channelModelKey"] = ref.ChannelID, ref.ModelKey, ref.ModelKey
	} else {
		return qualityNotSupported("未配置可用于商品对比的识图模型，请人工核对")
	}
	refs := make([]any, 0, len(check.source.Inputs))
	for _, entry := range check.source.Inputs {
		refs = append(refs, map[string]any{"id": entry.ResourceID, "storageKey": "resource:" + entry.ResourceID, "name": entry.Label})
	}
	tokens := 4096
	if check.key.Mode == "deep" {
		tokens = 6144
	}
	request := CreateTaskRequest{ecommerceQuality: true, Type: "canvas_text", Operation: "text", Prompt: prompt, ProjectID: check.key.ProjectID,
		LogicalModelID: ref.LogicalModelID, Model: ref.ModelKey, Provider: "managed", Input: map[string]any{
			"mode": "text", "prompt": prompt, "config": cfg, "referenceImages": refs,
			"textOptions": map[string]any{"stream": false, "responseFormat": "json_object", "maxOutputTokens": tokens},
			"metadata": map[string]any{"source": "ecommerce-agent", "stage": ecommerceQualityStage, "ecommerceProjectId": check.key.ProjectID,
				"evidenceHash": check.key.EvidenceHash, "sourceTaskId": check.key.SourceTaskID, "roundId": check.key.RoundID, "imageId": check.key.ImageID},
		}}
	task, order, signature, err := s.prepareCreationTask(check.key.UserID, request)
	if err != nil {
		return nil, err
	}
	var input struct {
		Config          struct{ ChannelID, Model string }
		ReferenceImages []ecommerceQualityMedia
	}
	if err = json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return nil, err
	}
	if len(input.ReferenceImages) != len(check.source.Inputs) {
		return nil, BadAuthRequest("提交的检查图片数量不一致")
	}
	for index, media := range input.ReferenceImages {
		if media.id() != check.source.Inputs[index].ResourceID {
			return nil, BadAuthRequest("提交的检查图片顺序不一致")
		}
	}
	cm, err := s.repo.ChannelModelByKey(input.Config.ChannelID, input.Config.Model)
	if err != nil {
		return nil, err
	}
	profile, err := normalizedChannelModelCapability(cm, s.protocolRegistry())
	if err != nil {
		return nil, err
	}
	if profile == nil {
		return qualityNotSupported("当前识图模型没有有效的多图能力配置")
	}
	if reason := check.capabilityProblem(profile.Text, prompt); reason != "" {
		return qualityNotSupported(reason)
	}
	if task.Model == "" {
		task.Model = cm.ModelKey
	}
	if order == nil {
		enabled, err := s.FeatureEnabled(FeatureCredits)
		if err != nil {
			return nil, err
		}
		if enabled {
			return nil, BadAuthRequest("无法核定检查费用，请重新报价")
		}
	} else if order.AmountMicrocredits < 0 || order.UserID != task.UserID || order.TaskID != task.ID || (order.BillingMode != "fixed_request" && order.BillingMode != "token") {
		return nil, BadAuthRequest("当前识图模型未提供有效的检查报价")
	}
	quote := creationQuoteFor(task, order, signature, time.Time{})
	binding := []any{check.key.Fingerprint, quote.QuoteHash, task.Model, task.LogicalModelRevisionID, task.RouteID, task.InputJSON}
	if pngDigest != "" {
		binding = append(binding, pngDigest)
	}
	hash := creationHash(binding)
	return &ecommerceQualityProposal{task: task, order: order, signature: signature, hash: hash}, nil
}

func (s *Service) qualityRetryAllowed(row *model.EcommerceQualityReview) (bool, error) {
	task, err := s.ecommerceQualityTask(row)
	if err != nil {
		return false, err
	}
	if task.Status != model.TaskStatusFailed && task.Status != model.TaskStatusCancelled {
		return false, nil
	}
	if task.ProviderCancelStatus == model.ProviderCancelStatusRequested || task.ProviderCancelStatus == model.ProviderCancelStatusUncertain ||
		task.ResultJSON != "" || task.TextDraft != "" || task.MediaRecoveryJSON != "" || isContentModerationFailure(task.Error) {
		return false, nil
	}
	if task.BillingOrderID != "" {
		order, err := s.repo.BillingOrder(task.BillingOrderID)
		if err != nil {
			return false, err
		}
		if order.TaskID != task.ID || order.UserID != row.UserID || order.Status != model.BillingStatusRefunded {
			return false, nil
		}
		if task.StartedAt != nil {
			if err := authorizeRetryBillingRelease(s.repo, task, order); err != nil {
				if err == repository.ErrTaskBillingReview {
					return false, nil
				}
				return false, err
			}
		}
	}
	if task.ProviderCancelStatus == model.ProviderCancelStatusConfirmed {
		return true, nil
	}
	if task.StartedAt == nil {
		return task.ProviderRequestID == "" && task.MediaStage == "", nil
	}
	d := taskExecutionDiagnostic(task)
	if task.BillingOrderID != "" {
		return true, nil
	}
	return d != nil && !d.TaskSubmitted && d.SubmissionOutcome == "not_submitted" && task.ProviderRequestID == "", nil
}
