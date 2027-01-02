package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"yingce/backend/internal/model"
)

// 专业工作台是个人资料的唯一来源。只解析用户绑定的对象，不能按名称搜索、
// 继承审批，或者把个人档案带进同一用户参与的团队项目。
func (s *Service) resolveCreativeMemory(scope model.AgentProjectMemoryScope, subjectKind, subjectID, facet string, src AgentMemorySource) (agentMemoryResolution, error) {
	var out agentMemoryResolution
	if scope.UserID == "" || scope.OwnerKey != scope.UserID || strings.HasPrefix(scope.OwnerKey, "t:") {
		return out, Forbidden("个人创作资料仅可绑定在本人个人空间")
	}
	if scope.ProjectID == "" || strings.TrimSpace(subjectID) == "" || strings.TrimSpace(src.ID) == "" || src.TimeMS < 0 {
		return out, BadAuthRequest("请指定记忆对象和有效的创作来源")
	}
	ctx := context.Background()
	var err error
	switch {
	case src.Type == "persona" && subjectKind == "character":
		out, err = s.resolvePersonaMemory(ctx, scope.UserID, facet, src)
	case src.Type == "ecommerce" && subjectKind == "product":
		out, err = s.resolveEcommerceMemory(scope.UserID, facet, src)
	case src.Type == "remake" && (subjectKind == "shot" || subjectKind == "scene" || subjectKind == "project"):
		out, err = s.resolveRemakeMemory(ctx, scope.UserID, facet, src)
	default:
		return out, BadAuthRequest("记忆对象与专业工作台来源不匹配")
	}
	if err != nil {
		return agentMemoryResolution{}, err
	}
	if src.ResourceID != "" && src.ResourceID != out.ResourceID || src.TimeMS != 0 && src.TimeMS != out.TimeMS {
		return agentMemoryResolution{}, creationConflict("所选创作素材或关键帧已变化，请重新选择")
	}
	value := strings.Join(strings.Fields(out.Value), " ")
	if value == "" || facet == "reference" && out.ResourceID == "" {
		return agentMemoryResolution{}, BadAuthRequest("该创作来源缺少所选资料")
	}
	if mcpRecordPrivate(value) || !agentMemoryProposalTextSafe(value) || strings.ContainsAny(value, "{}") || strings.Contains(value, "://") {
		return agentMemoryResolution{}, BadAuthRequest("创作资料包含链接、敏感信息或不适合记忆的内容")
	}
	// 图片归属、状态及文件签名在 resolveProjectMemory 统一核验。
	// 这里只返回业务元数据，不能把档案文字当作已查看图片的证据。
	out.Value = cloudAgentTruncateRunes(value, agentMemoryEntryMaxRunes-1)
	return out, nil
}

func (s *Service) resolvePersonaMemory(ctx context.Context, userID, facet string, src AgentMemorySource) (agentMemoryResolution, error) {
	var out agentMemoryResolution
	// 版本 0 始终解引用当前指针。不能用仍然保留的旧版绕过授权撤回。
	row, err := s.mcpReadCreativeRecord(ctx, userID, "persona", src.ID, 0)
	if err != nil {
		return out, err
	}
	p := mcpPersona{ID: row.ID, Name: row.Name, Version: row.Version}
	p.Speed = "1"
	if json.Unmarshal(row.Data, &p.mcpPersonaData) != nil {
		return out, BadAuthRequest("数字人档案格式无效")
	}
	if err := s.checkMCPPersona(ctx, userID, p); err != nil {
		return out, err
	}
	out.Version = fmt.Sprint(row.Version)
	if facet == "voice" {
		if src.SubID != "" || src.VariantID != "" {
			return out, BadAuthRequest("声音资料不能选择图片造型或角度")
		}
		// 仅核对本地音色目录，禁止将模型、音色标识、授权或样音当作人物描述。
		var label string
		if p.VoiceID != "" || p.PresetVoice != "" {
			selection := map[string]any{"logicalModelId": p.VoiceModel}
			if channel, key, ok := strings.Cut(p.VoiceModel, "::"); ok {
				selection = map[string]any{"channelId": channel, "model": key}
			}
			voices, err := s.mcpPersonaVoices(ctx, userID, map[string]any{"selection": selection})
			if err != nil {
				return out, err
			}
			if err := voices.check(p); err != nil {
				return out, err
			}
			id := firstNonEmpty(p.VoiceID, p.PresetVoice)
			label = voices.System[id]
			for _, profile := range voices.Profiles {
				if profile.ID == id {
					label = profile.Name
					break
				}
			}
			out.Version = creationHash([]any{row.Version, label})
		}
		out.Adopted = p.VoiceLocked
		out.Value = mcpPersonaJoin(label, p.Language, p.VoiceInstructions)
		if out.Value != "" || p.VoiceLocked {
			out.Value = mcpPersonaJoin(out.Value, "语速 "+p.Speed+" 倍")
		}
		return out, nil
	}

	var look mcpPersonaOutfit
	for _, outfit := range p.Outfits {
		if src.SubID != "" && outfit.ID == src.SubID || src.SubID == "" && outfit.ImageID == p.ImageID {
			look = outfit
			break
		}
	}
	if src.SubID != "" && look.ID == "" {
		return out, NotFound("当前档案中没有所选造型")
	}
	out.ResourceID = look.ImageID
	if src.VariantID != "" {
		out.ResourceID = map[string]string{"front": look.FrontID, "side": look.SideID, "back": look.BackID}[src.VariantID]
		if !look.UseAngles || out.ResourceID == "" {
			return out, BadAuthRequest("当前造型未启用所选角度或缺少相应图片")
		}
	}
	out.Adopted = p.IdentityLocked && look.ImageID == p.ImageID
	switch facet {
	case "appearance":
		out.Value = p.Appearance
	case "clothing":
		out.Value = look.Clothing
	case "hair":
		out.Value = look.Hairstyle
	case "description":
		out.Value = mcpPersonaJoin(p.Name, p.Identity, p.Appearance)
	case "reference":
		out.Value = mcpPersonaJoin("数字人造型参考", p.Name, look.Name)
	}
	return out, nil
}

func (s *Service) resolveEcommerceMemory(userID, facet string, src AgentMemorySource) (agentMemoryResolution, error) {
	var out agentMemoryResolution
	if err := s.RequireFeature(FeatureEcommerce); err != nil {
		return out, err
	}
	project, err := s.repo.EcommerceProject(userID, src.ID)
	if err != nil {
		return out, wrapEcommerceNotFound(err)
	}
	draftJSON := project.DraftJSON
	image := model.EcommercePlanTask{SkuID: src.SubID}
	out.Version = fmt.Sprint(project.Revision)
	if src.VariantID != "" {
		if src.RoundID != "" && src.RoundID != project.ActiveRoundID {
			return out, creationConflict("商品生产轮次已变化，请重新选择")
		}
		var plan model.EcommercePlan
		if json.Unmarshal([]byte(project.PlanJSON), &plan) != nil {
			return out, BadAuthRequest("商品方案无法读取")
		}
		// 只读本轮图位当前任务。历史候选即使通过了人工质检，也不能替代采用项。
		for _, slot := range plan.Images {
			if slot.ID == src.VariantID {
				if image.ID != "" {
					return out, BadAuthRequest("商品图位重复")
				}
				image = slot
			}
		}
		if image.TaskID == "" || src.SubID != "" && image.SkuID != src.SubID {
			return out, NotFound("该商品或款式没有所选图位的当前作品")
		}
		if _, err := ecommerceQualityVersion(plan.Images, image.ID, image.TaskID); err != nil {
			return out, err
		}
		if image.Reused {
			draftJSON = string(image.SourceDraft)
		}
		task, err := s.repo.TaskForUser(userID, image.TaskID)
		if err != nil {
			return out, wrapEcommerceNotFound(err)
		}
		if src.TaskID != "" && src.TaskID != task.ID || src.RouteRun != 0 && src.RouteRun != task.RouteRun {
			return out, creationConflict("商品图位任务或生成版本已变化")
		}
		var result struct{ Images []ecommerceQualityMedia }
		if json.Unmarshal([]byte(task.ResultJSON), &result) != nil || len(result.Images) == 0 {
			return out, BadAuthRequest("商品图位没有可核验的图片")
		}
		index := 0
		if src.OutputIndex != nil {
			index = *src.OutputIndex
		} else if len(result.Images) != 1 {
			return out, BadAuthRequest("同一商品图位有多个输出，请明确选择图片序号")
		}
		slot, err := deliverySlot(s.repo, userID, project.ID, project.ActiveRoundID, image.ID, task, index)
		if err != nil {
			return out, deliveryConflict(err)
		}
		head := slot.head
		if src.SourceResourceID != "" && src.SourceResourceID != head.SourceResourceID ||
			(src.DeliverableID != "" || src.SelectionRevision != nil) && src.DeliverableID != head.SelectedID ||
			src.SelectionRevision != nil && *src.SelectionRevision != head.Revision {
			return out, creationConflict("商品底图或成品采用记录已变化")
		}
		out.ResourceID = head.SourceResourceID
		var deliveryVersion int64
		if selected := slot.previous; selected != nil {
			var layout EcommerceDeliveryLayout
			if selected.ID != head.SelectedID || selected.ResourceID == "" || selected.ResourceID == head.SourceResourceID ||
				json.Unmarshal([]byte(selected.LayoutJSON), &layout) != nil || validateEcommerceDeliveryLayout(layout) != nil {
				return out, creationConflict("排版成品与图位不一致")
			}
			if err := s.requireReadyImageResource(userID, head.SourceResourceID, "成品原图已失效"); err != nil {
				return out, err
			}
			out.ResourceID, out.Adopted = selected.ResourceID, selected.Adopted
			deliveryVersion = selected.Version
		} else if head.Revision > 0 && head.SelectedID == "" {
			// 只有已持久化的空选择才是主动切回底图。新图位的默认空值没有确认含义。
			out.Adopted = true
		} else if sample := plan.Sample; sample != nil {
			out.Adopted = sample.ImageID == image.ID && sample.TaskID == task.ID && sample.ResourceID == out.ResourceID
		}
		if src.DeliverableVersion != 0 && src.DeliverableVersion != deliveryVersion ||
			src.ResourceID != "" && src.ResourceID != out.ResourceID {
			return out, creationConflict("成品版本或资源已变化，请重新选择")
		}
		legacy := creationHash([]any{project.Revision, project.ActiveRoundID, image.ID, task.ID, task.RouteRun, head.SourceResourceID, head.SelectedID, head.Revision})
		if !src.hasDeliverySelector() && src.Version == legacy && src.ResourceID == out.ResourceID && len(result.Images) == 1 {
			// 旧记忆仅在唯一输出、原摘要及资源完全吻合时沿用。
			out.Version = legacy
		} else {
			src.TaskID, src.RoundID, src.RouteRun = task.ID, project.ActiveRoundID, task.RouteRun
			src.SubID, src.OutputIndex = image.SkuID, &index
			src.SourceResourceID, src.ResourceID = head.SourceResourceID, out.ResourceID
			src.DeliverableID, src.SelectionRevision, src.DeliverableVersion = head.SelectedID, &head.Revision, deliveryVersion
			out.Version = creationHash([]any{legacy, image.SkuID, index, deliveryVersion, out.ResourceID})
			if src.Version != "" && src.Version != out.Version {
				return out, creationConflict("商品来源已变化，请重新核对")
			}
			src.Version = out.Version
			out.Ecommerce = &src
		}
	} else if src.hasDeliverySelector() {
		return out, BadAuthRequest("指定商品输出前请选择已保存的图位")
	}

	var d EcommerceDraft
	if json.Unmarshal([]byte(draftJSON), &d) != nil {
		return out, BadAuthRequest("无法读取商品资料")
	}
	var sku EcommerceSku
	if image.SkuID != "" {
		for _, item := range d.Skus {
			if item.ID == image.SkuID {
				if sku.ID != "" {
					return out, BadAuthRequest("商品款式编号重复")
				}
				sku = item
			}
		}
		if sku.ID == "" || sku.ResourceID != "" && !ecommerceDraftHasReference(d.References, "sku", sku.ResourceID) {
			return out, NotFound("商品款式或其专属参考图已失效")
		}
	}
	if src.VariantID == "" {
		if sku.ID != "" {
			out.ResourceID = sku.ResourceID
		} else {
			// 沿用质检的实物参考过滤规则。版式图、模特、其他款专图都不能当作商品。
			var product ecommerceQualitySource
			product.loadProduct(d, image)
			for _, input := range product.Inputs {
				if input.Role == "primary" && src.ResourceID == "" ||
					input.ResourceID == src.ResourceID && isEcommerceProductPhoto(input.Role) {
					out.ResourceID = input.ResourceID
					break
				}
			}
		}
	}
	name := mcpPersonaJoin(d.ProductName, sku.Name)
	switch facet {
	case "appearance":
		out.Value = mcpPersonaJoin(firstNonEmpty(sku.Color, d.Colors), firstNonEmpty(sku.Spec, d.Specifications), d.LockedDetails)
	case "packaging":
		out.Value = firstNonEmpty(sku.Packaging, d.Packaging)
	case "material":
		out.Value = d.Materials
	case "description":
		out.Value = mcpPersonaJoin(name, d.Brand, firstNonEmpty(sku.ModelNumber, d.ModelNumber), d.Description)
	case "reference":
		out.Value = mcpPersonaJoin("商品参考图", name)
	}
	return out, nil
}

func (s *Service) resolveRemakeMemory(ctx context.Context, userID, facet string, src AgentMemorySource) (agentMemoryResolution, error) {
	var out agentMemoryResolution
	row, err := s.mcpReadCreativeRecord(ctx, userID, "remake", src.ID, 0)
	if err != nil {
		return out, err
	}
	// 工作台还在当前制作行保存 taskId，必须与本人任务主产物交叉核验。
	var data struct {
		mcpRemakeData
		Rows []struct {
			mcpRemakeRow
			TaskID string `json:"taskId"`
		} `json:"rows"`
	}
	if json.Unmarshal(row.Data, &data) != nil || (data.Type != "draft" && data.Type != "production") || !data.Draft.Plan.valid() {
		return out, BadAuthRequest("复刻记录或镜号无效")
	}
	if data.PendingAnalysis != nil && data.PendingAnalysis.Version == row.Version {
		return out, creationConflict("复刻分析尚未完成，请先同步结果")
	}
	plan, source := data.Draft.Plan, data.Draft.Source
	out.Version = fmt.Sprint(row.Version)
	var shot mcpRemakeShot
	if src.SubID != "" {
		for _, item := range plan.Shots {
			if item.ID == src.SubID {
				shot = item
				break
			}
		}
		if shot.ID == "" {
			return out, NotFound("复刻方案中没有所选镜头")
		}
	}

	// 复刻方案是可编辑的业务资料。拆帧、制作完成、返修后自动换版都不是人工确认。
	switch facet {
	case "description":
		out.Value = plan.Summary
		if shot.ID != "" {
			out.Value = mcpPersonaJoin(shot.Title, shot.Subject, shot.Action, shot.Scene)
		}
	case "appearance":
		out.Value = mcpPersonaJoin(shot.Subject, plan.Style)
	case "layout":
		out.Value = mcpPersonaJoin(shot.Scene, shot.Props, shot.Light)
	case "continuity":
		out.Value = mcpPersonaJoin(plan.Continuity, shot.Action, shot.Motion, shot.Rhythm)
	case "reference":
		out.Value = mcpPersonaJoin("复刻参考", row.Name, shot.Title)
	}
	variant := src.VariantID
	if variant == "" && source.Kind == "video" && shot.ID != "" && facet == "reference" {
		variant = "middle"
	}
	switch variant {
	case "":
		if source.Kind == "image" {
			out.ResourceID = source.ResourceID
		}
	case "first", "middle", "last":
		if source.Kind != "video" || shot.ID == "" {
			return out, BadAuthRequest("关键帧必须指定视频原片和镜头")
		}
		frame, jobID, err := s.creativeRemakeFrame(userID, source, shot, variant, data.Draft.Evidence)
		if err != nil {
			return out, err
		}
		out.ResourceID, out.TimeMS = frame.ResourceID, frame.TimeMs
		out.Version = creationHash([]any{row.Version, jobID, shot.ID, frame})
		if facet == "reference" {
			out.Value = fmt.Sprintf("复刻关键帧 %d 毫秒，%s", frame.TimeMs, out.Value)
		}
	default:
		if data.Type != "production" {
			return out, BadAuthRequest("请从复刻制作清单选择成品")
		}
		for _, item := range data.Rows {
			if item.ID != variant {
				continue
			}
			if out.ResourceID != "" || item.State != "done" || item.ResourceID == "" || item.TaskID == "" || shot.ID != "" && shot.ID != item.ShotID {
				return out, BadAuthRequest("请选择该镜头已完成的图片作品")
			}
			task, err := s.repo.TaskForUser(userID, item.TaskID)
			if err != nil {
				return out, creationError(err)
			}
			if task.Status != model.TaskStatusSucceeded || task.Type != "canvas_image" || mcpWorkResourceID(task) != item.ResourceID {
				return out, creationConflict("制作清单与实际图片任务回执不符")
			}
			out.ResourceID = item.ResourceID
			out.Version = creationHash([]any{row.Version, item.ID, task.ID, task.RouteRun})
			switch facet {
			case "reference":
				out.Value = mcpPersonaJoin("复刻成品参考", row.Name, item.Title)
			case "description":
				out.Value = item.Title
			default:
				if item.Template != nil || item.ShotID != shot.ID {
					return out, BadAuthRequest("请选择该行对应的原方案镜头读取属性")
				}
			}
		}
		if out.ResourceID == "" {
			return out, NotFound("复刻制作行不存在")
		}
	}
	return out, nil
}

// 档案里的帧 ID 和时间可编辑，只信任同一账号、同一原片的已完成拆镜清单。
// 不启动拆镜或模型任务，也不从相邻镜头猜测缺失的证据。
func (s *Service) creativeRemakeFrame(userID string, source mcpRemakeSource, shot mcpRemakeShot, role string, evidence *RemakeMediaAnalysis) (RemakeMediaFrame, string, error) {
	x := productionExtraction{variant: remakeVariant}
	if evidence != nil && evidence.Enhancement != nil {
		clip, err := s.remakeSourceRecord(userID, source.ResourceID)
		if err != nil {
			return RemakeMediaFrame{}, "", err
		}
		var other *model.Resource
		if compare := evidence.Enhancement.Comparison; compare != nil {
			other, err = s.remakeSourceRecord(userID, compare.ResourceID)
			if err != nil {
				return RemakeMediaFrame{}, "", err
			}
			x.rendered = other.ID
		}
		x.variant = professionalVariant(clip, other)
	}
	for _, variant := range []string{x.variant, x.variant + "-audio"} {
		job, err := s.repo.RemakeMediaSource(userID, source.ResourceID, variant)
		if err != nil {
			return RemakeMediaFrame{}, "", err
		}
		if job == nil || job.Status != "completed" {
			continue
		}
		x.audio = variant != x.variant
		status, err := s.productionMediaStatus(job, x)
		if err != nil {
			return RemakeMediaFrame{}, "", err
		}
		if status.Status != "completed" || validateRemakeVideo(&mcpRemakeDraft{Source: source, Evidence: status.Result}) != nil {
			continue
		}
		for _, cut := range status.Result.Shots {
			if cut.StartMs != shot.StartMs || cut.EndMs != shot.EndMs {
				continue
			}
			frame, expected := cut.Middle, shot.MiddleResourceID
			switch role {
			case "first":
				frame, expected = cut.First, shot.FirstResourceID
			case "last":
				frame, expected = cut.Last, shot.LastResourceID
			}
			if frame.ResourceID != "" && frame.ResourceID == expected {
				return frame, job.ID, nil
			}
		}
	}
	return RemakeMediaFrame{}, "", creationConflict("原片关键帧已失效或与所选镜头不符，请在复刻工作台重新核对")
}
