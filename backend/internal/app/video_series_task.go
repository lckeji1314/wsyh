package app

import (
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	"yingce/backend/internal/model"
)

// 仅标识智能预检中由额外开场图引发的协议冲突。保留原错误供业务响应和错误码识别。
type videoSeriesLinkUnsupportedError struct{ error }

func (e *videoSeriesLinkUnsupportedError) Unwrap() error { return e.error }

func isVideoSeriesLinkUnsupported(err error) bool {
	var unsupported *videoSeriesLinkUnsupportedError
	return errors.As(err, &unsupported)
}

// 此处只试算和准备。序列调度器在校验授权、版本、依赖和预算后，才把任务、订单和段绑定写入同一事务。
func (s *Service) prepareVideoSeriesPart(userID string, plan VideoSeriesPlan, index int, tailResourceID, taskID string, ceiling *int64) (*model.Task, *model.BillingOrder, error) {
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(taskID) == "" || index < 0 || index >= len(plan.Parts) {
		return nil, nil, BadAuthRequest("分段任务缺少有效的用户、任务编号或段序")
	}
	part := plan.Parts[index]
	prompt := strings.TrimSpace(part.Prompt)
	if prompt == "" || part.Seconds <= 0 || part.Seconds > 3600 || part.UseMs <= 0 || part.UseMs > int64(part.Seconds)*1000 {
		return nil, nil, BadAuthRequest("请检查本段提示词、模型时长和实际保留时长")
	}
	if !part.Link && tailResourceID != "" || part.Link && (index == 0 && plan.BaseResourceID == "" || ceiling != nil && tailResourceID == "") {
		return nil, nil, BadAuthRequest("本段衔接关系与前段尾帧不匹配")
	}
	if (plan.ChannelID == "") == (plan.LogicalModelID == "") || strings.TrimSpace(plan.Model) == "" {
		return nil, nil, InvalidModelSelection("请选择一个有效的系统视频模型")
	}
	if err := s.videoSeriesScope(userID, plan.Source, plan.ProjectID, true); err != nil {
		return nil, nil, err
	}
	fields := []any{plan.Title, plan.Model, plan.LogicalModelID, plan.ChannelID, plan.Ratio, plan.Resolution, prompt}
	if err := validateCreationContent(fields); err != nil {
		return nil, nil, err
	}
	if mcpRecordPrivate(fields) {
		return nil, nil, BadAuthRequest("请移除分段内容中的链接或凭据")
	}
	metadata := map[string]any{"clientOperationId": taskID, "segmentIndex": index, "assetTitle": plan.Title}
	if plan.Source == "ecommerce" {
		// 自由创作没有工具或预设。作品页用 publicWorkbenchInput 从真实任务还原参数和参考图。
		if len(part.References) > 20 || (part.Link && len(part.References) == 20) {
			return nil, nil, BadAuthRequest("商品视频每段含衔接图最多允许 20 份素材")
		}
		metadata["source"], metadata["workbenchKind"], metadata["ecommerceProjectId"] = "workbench", WorkbenchKindVideo, plan.ProjectID
	} else {
		metadata["source"], metadata["nodeId"] = "digital-human", "digital-human-"+taskID
		if plan.PersonaID != "" {
			metadata["personaId"], metadata["personaVersion"] = plan.PersonaID, plan.PersonaVersion
		}
	}
	media, err := s.seriesPartReferences(userID, part, tailResourceID)
	if err != nil {
		return nil, nil, err
	}
	config := map[string]any{"videoSeconds": strconv.Itoa(part.Seconds), "size": plan.Ratio}
	if plan.ChannelID != "" {
		config["channelId"], config["model"] = plan.ChannelID, plan.Model
	}
	if plan.Resolution != "" {
		config["vquality"] = plan.Resolution
	}
	audio := part.GenerateAudio
	if audio == nil {
		audio = plan.GenerateAudio
	}
	if audio != nil {
		config["videoGenerateAudio"] = strconv.FormatBool(*audio)
	}
	input := map[string]any{"mode": "video", "config": config, "metadata": metadata}
	media.apply(input)
	profile, err := s.seriesPartProfile(userID, plan.LogicalModelID, input)
	if err != nil {
		return nil, nil, err
	}
	resolveMode := func(v *VideoCapabilityConfig) (seriesVideoMode, error) {
		// 参考时长按本段的完整解码样本算，不能直接使用成片的毫秒差值。
		// 逻辑模型初选与最终实际线路均需检查，避免切换线路后越过更短的参考上限。
		if n := plan.Narration; n != nil && n.Mode == "reference" {
			if n.SampleRate <= 0 || index+1 >= len(n.Boundaries) || len(media.audios) != 1 || v.References.MaxAudios < 1 {
				return seriesVideoMode{}, ModelCapabilityNotSupported("请为本段选择支持参考音频的模型，或改用后期配音")
			}
			samples := n.Boundaries[index+1] - n.Boundaries[index]
			var totalMs int64
			if samples <= 0 || !addReferenceDuration(&totalMs, narrationSampleMs(samples, int64(n.SampleRate)), v.References.MaxTotalAudioDuration) {
				return seriesVideoMode{}, BadAuthRequest("本段配音超过实际模型线路的参考音频时长限制，请重新拆分")
			}
		}
		mode, err := media.mode(v, part.Link)
		if err == nil && v.providerID == "haryai-video" && media.last != nil && plan.Ratio != "adaptive" {
			// 此协议只自动转换单首帧；同时指定结束帧时必须显式选择自适应画幅。
			err = BadAuthRequest("当前模型使用首尾帧时必须选择自适应画幅，或移除结束帧")
		}
		if err == nil || !part.Link || index == 0 || plan.Mode != "smart" || ceiling != nil {
			return mode, err
		}
		// 仅检查模式，绝不在此重试准入、改写方案或删除用户素材。非衔接引发的错误保持原样。
		p := dramaVideoProfile{video: v, Operations: v.Operations}
		independent := media
		independent.first = nil
		_, standaloneErr := independent.mode(v, false)
		if !p.supportsTailFrame() || (independent.last == nil && standaloneErr == nil) {
			return mode, &videoSeriesLinkUnsupportedError{err}
		}
		return mode, err
	}
	mode, err := resolveMode(profile)
	if err != nil {
		return nil, nil, err
	}
	media.bind(metadata, mode)
	if part.Link {
		header := "以首帧所示的上一段结尾为起点，保持主体、空间关系和动作方向连续。"
		if mode.firstAsReference {
			header = "第一张参考图是上一段的尾帧，以其构图和动作落点作为本段开场参考。"
		}
		prompt = header + "\n" + prompt
	}
	input["prompt"] = prompt
	const maxSafeCredits int64 = 1<<53 - 1
	limit := maxSafeCredits
	if ceiling != nil {
		if *ceiling < 0 || *ceiling > maxSafeCredits {
			return nil, nil, BadAuthRequest("本段授权金额无效")
		}
		limit = *ceiling
	}
	prepared := &creationTaskPreparation{}
	req := CreateTaskRequest{
		Type: "canvas_video", Operation: mode.operation, ProjectID: plan.ProjectID, Prompt: prompt, Model: plan.Model, LogicalModelID: plan.LogicalModelID,
		Input: input, creationPrepare: prepared, admission: &taskAdmission{ID: taskID, MaxCharge: limit},
	}
	task, err := s.CreateTask(userID, req)
	if err != nil {
		return nil, nil, err
	}
	var resolved map[string]any
	if err = json.Unmarshal([]byte(task.InputJSON), &resolved); err != nil {
		return nil, nil, err
	}
	if err = validateCloudAgentResolvedMediaOptions(config, resolved); err != nil {
		return nil, nil, err
	}

	// 逻辑模型可能在两次选模间切换线路。不得把已按另一份协议装配的首帧当作普通图片发送。
	actual, err := s.seriesPartProfile(userID, "", resolved)
	if err != nil {
		return nil, nil, err
	}
	finalMode, err := resolveMode(actual)
	if err != nil {
		return nil, nil, err
	}
	if mode != finalMode || task.Operation != mode.operation {
		return nil, nil, creationConflict("模型线路的衔接方式已变化，请重新核价")
	}
	if audio != nil && !actual.GenerateAudio.Supported && *audio != actual.GenerateAudio.Default {
		return nil, nil, ModelCapabilityNotSupported("所选模型不支持本段指定的原声设置")
	}
	if err = s.protectTaskSecrets(resolved); err != nil {
		return nil, nil, err
	}
	raw, err := json.Marshal(resolved)
	if err != nil {
		return nil, nil, err
	}
	task.InputJSON = string(raw)
	if order := prepared.Order; order != nil {
		if order.ID == "" || order.Capability != "video" || order.TaskID != taskID || order.UserID != userID || order.AmountMicrocredits < 0 || order.AmountMicrocredits > limit || !order.ChargeLimitSet || order.ChargeLimitMicrocredits != order.AmountMicrocredits {
			return nil, nil, creationConflict("本段报价与生成授权不一致，请重新核价")
		}
		task.BillingOrderID = order.ID
	}
	return task, prepared.Order, nil
}

func (s *Service) seriesPartProfile(userID, logicalID string, input map[string]any) (*VideoCapabilityConfig, error) {
	access, err := s.userGroupAccess(userID)
	if err != nil {
		return nil, err
	}
	var row *model.ChannelModel
	if logicalID != "" {
		if err = s.RequireFeature(FeatureFrontendModels); err != nil {
			return nil, err
		}
		intent := ModelRequestIntentFromTaskInput(input, "canvas_video", "")
		if intent.Inputs["image"] == 0 && intent.Inputs["video"] == 0 && intent.Inputs["audio"] == 0 {
			intent.Operation = "text_to_video"
		}
		routed, routeErr := s.ResolveLogicalModel(access, logicalID, intent)
		if routeErr != nil {
			return nil, routeErr
		}
		row = &routed.ChannelModel
	} else {
		config, _ := input["config"].(map[string]any)
		_, row, err = s.loadSystemChannelSelectionModel(access, config)
		if err != nil {
			return nil, err
		}
	}
	if row == nil || row.Capability != "video" {
		return nil, InvalidModelSelection("请选择系统视频生成模型")
	}
	capability, err := normalizedChannelModelCapability(row, s.protocolRegistry())
	if err != nil {
		return nil, err
	}
	if capability == nil || capability.Video == nil || capability.Video.Processing != nil || !videoDurationSupported(capability.Video) {
		return nil, ModelCapabilityNotSupported("所选模型无法按指定时长生成视频，请改用支持时长档位的模型")
	}
	return capability.Video, nil
}
