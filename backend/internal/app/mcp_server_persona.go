package app

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func mcpPersonaTools() []MCPServerTool {
	id := map[string]any{"type": "string", "minLength": 1, "maxLength": 64}
	version := map[string]any{"type": "integer", "minimum": 1}
	key := map[string]any{"type": "string", "minLength": 8, "maxLength": 128}
	name := map[string]any{"type": "string", "minLength": 1, "maxLength": 120}
	selection := mcpModelSelectionSchema()
	profile := mcpObject(map[string]any{
		"source":   map[string]any{"type": "string", "enum": []string{"original", "authorized"}},
		"identity": mcpString("身份与性格"), "appearance": mcpString("形象特征"),
		"identityLocked": map[string]any{"type": "boolean", "description": "锁定形象、身份和背景。修改前须显式解锁。"},
		"voiceLocked":    map[string]any{"type": "boolean", "description": "锁定配音模型、音色和声音样本。修改前须显式解锁。"},
		"performance":    mcpString("动作、表情与视线习惯"), "camera": mcpString("摄影偏好"),
		"lockBackground": map[string]any{"type": "boolean"}, "background": mcpString("未锁定造型原背景时使用的场景描述"),
		"outfits": map[string]any{"type": "array", "description": "提供时整体替换造型。id 可沿用原值，新增可省略。", "items": mcpObject(map[string]any{
			"id": id, "name": name, "imageResourceId": id, "clothing": mcpString("服饰细节"),
			"hairstyle": mcpString("发型与发色"), "posture": mcpString("起始姿态"),
			"frontResourceId": id, "sideResourceId": id, "backResourceId": id,
			"useAngles": map[string]any{"type": "boolean", "description": "在网页数字人制作时附加同一造型的多角度图，MCP 生成仍使用主形象。"},
		}, "name", "imageResourceId")},
		"imageResourceId":  mcpString("主形象，须属于 outfits。传空串取消主形象"),
		"motionResourceId": mcpString("动作参考视频 ID，传空串移除"),
		"sampleResourceId": mcpString("声音样本音频 ID，只供参考，不自动克隆"),
		"voiceSelection":   selection,
		"voiceId":          mcpString("persona_voice_list 的 profile:编号或非托管渠道的已授权音色 ID"),
		"presetVoice":      mcpString("persona_voice_list 的系统音色值。与 voiceId 二选一"),
		"language":         mcpString("语言与口音"), "voiceInstructions": mcpString("声线和情绪"),
		"speed": map[string]any{"type": "number", "minimum": 0.5, "maximum": 2},
	})
	// 只暴露本工序可用的选项。身份、动作、朗读音色和静默开关由已选档案和制作方式决定。
	all := mcpCreativeOptionFields()
	visual := map[string]any{}
	for _, k := range []string{"size", "quality", "imageResolution", "resolution", "durationSeconds"} {
		visual[k] = all[k]
	}
	fields := map[string]any{"selection": selection, "options": mcpObject(visual)}
	fields["personaId"], fields["version"] = id, version
	fields["format"] = map[string]any{"type": "string", "enum": []string{"image", "act", "silent", "speak", "drive", "audio"}, "description": "形象设计、自由表演、静默动作、台词视频、音频参考、试听与旁白"}
	fields["text"] = mcpString("非 drive 必填，每行一段。speak 由视频模型演绎，指定音色请先生成 audio 再作为 drive 参考")
	fields["direction"] = mcpString("画面与表演要求，朗读时不传")
	fields["useMotion"] = map[string]any{"type": "boolean", "description": "使用档案的动作参考视频"}
	fields["tracks"] = map[string]any{"type": "array", "minItems": 1, "maxItems": mcpBatchLimit, "items": mcpObject(map[string]any{"audioResourceId": id, "text": mcpString("仅作片段标注，不改写参考音频")}, "audioResourceId"), "description": "drive 专用，每段一个已保存音频，按时长自动匹配视频档位"}
	fields["splitSpoken"] = map[string]any{"type": "boolean", "description": "台词或旁白在段落内按标点和建议长度继续切分"}
	fields["segmentIndex"] = map[string]any{"type": "integer", "minimum": 0, "maximum": mcpBatchLimit - 1, "description": "从 0 起，只试做或试听这一段。省略提交全部"}
	fields["idempotencyKey"] = key
	fields["maxCredits"] = map[string]any{"type": "number", "exclusiveMinimum": 0, "description": "本批次积分上限，正式准备必填"}
	fields["quoteOnly"] = map[string]any{"type": "boolean", "description": "仅试算，不保存、不审批，可省略幂等键和积分上限"}
	read := []string{"digital_human_read", "resources"}
	write := []string{"digital_human_read", "digital_human_write", "resources"}
	return []MCPServerTool{
		{Name: "persona_character_list", Description: "分页查找本人角色库，返回可导入的角色及当前版本。", ReadOnly: true, Scopes: read, InputSchema: mcpObject(map[string]any{
			"query": mcpString("角色名关键词"), "page": map[string]any{"type": "integer", "minimum": 1, "maximum": 10000},
		})},
		{Name: "persona_voice_list", Description: "按配音模型查询可用系统音色和本人未过期音色，返回值只适用于该模型。", ReadOnly: true, Scopes: []string{"digital_human_read"}, InputSchema: mcpObject(map[string]any{"selection": selection}, "selection")},
		{Name: "persona_import_character", Description: "从角色库当前版本新建数字人，导入身份、造型及声音样本。由本人在网站确认使用权。", Scopes: write, InputSchema: mcpObject(map[string]any{
			"characterId": id, "characterVersionId": id, "name": name, "idempotencyKey": key,
		}, "characterId", "characterVersionId", "idempotencyKey")},
		{Name: "persona_save", Description: "新建须给 name，更新须给 personaId 与最新 version。profile 仅传要改的字段。涉及肖像、声音、动作时须本人在网站确认。", Scopes: write, InputSchema: mcpObject(map[string]any{
			"personaId": id, "version": version, "name": name, "profile": profile, "idempotencyKey": key,
		}, "idempotencyKey")},
		{Name: "persona_generate", Description: "按当前档案试算或准备制作，最多 20 段。队列不足时请分批或用 segmentIndex 试做。正式准备须带 idempotencyKey 和 maxCredits，网站本人确认使用权并批准费用后方可提交。", Scopes: append(write, "generate"), InputSchema: mcpObject(fields, "personaId", "version", "format", "selection")},
	}
}

func (s *Service) mcpPersonaTool(ctx context.Context, p *MCPAccessPrincipal, name string, args map[string]any) (any, error) {
	if !p.HasScope("digital_human_read") || len(p.CanvasIDs) > 0 || (name != "persona_voice_list" && !p.HasScope("resources")) {
		return nil, Forbidden("当前授权不能访问数字人或其素材")
	}
	switch name {
	case "persona_character_list":
		page, err := s.ListCharacters(p.UserID, stringValue(args["query"]), max(1, mcpInt(args, "page")), 20, nil)
		if err != nil {
			return nil, err
		}
		items := make([]map[string]any, 0, len(page.Characters))
		for _, v := range page.Characters {
			items = append(items, map[string]any{"characterId": v.Asset.ID, "characterVersionId": v.Character.VersionID, "name": mcpEcommerceText(v.Asset.Title), "visualStatus": v.Character.VisualStatus, "voiceStatus": v.Character.VoiceStatus})
		}
		return map[string]any{"items": items, "page": page.Page, "hasMore": page.HasMore}, nil
	case "persona_voice_list":
		return s.mcpPersonaVoices(ctx, p.UserID, args)
	case "persona_save", "persona_import_character", "persona_generate":
		if !p.HasScope("digital_human_write") || (name == "persona_generate" && !p.HasScope("generate")) {
			return nil, Forbidden("当前授权不能保存数字人或准备生成")
		}
		return s.prepareMCPWork(ctx, p, name, args)
	default:
		return nil, BadAuthRequest("未知数字人工具")
	}
}

func (s *Service) describePersonaWork(ctx context.Context, userID, tool string, args map[string]any) (mcpWorkSpec, error) {
	if tool == "persona_generate" {
		plan, err := s.mcpPersonaProduction(ctx, userID, args)
		if err != nil {
			return mcpWorkSpec{}, err
		}
		spec, err := s.describeCreativeJobs(ctx, userID, tool, plan.Person.ID, plan.Person.Version, args, plan.Jobs)
		if err != nil {
			return mcpWorkSpec{}, err
		}
		spec.Title = "数字人 · " + mcpPersonaFormats[plan.Format]
		spec.Summary = fmt.Sprintf("%s v%d，制作 %d / %d 段。%s", mcpEcommerceText(plan.Person.Name), plan.Person.Version, len(plan.Jobs), len(plan.Segments), spec.Summary)
		spec.PersonConsent, spec.Direct = true, false
		if spec.Details == nil {
			spec.Details = map[string]any{}
		}
		spec.Details["persona"] = plan.Person.approval()
		spec.Details["segments"] = plan.Segments
		spec.Details["direction"] = plan.Direction
		spec.Details["useMotion"] = plan.UseMotion
		return spec, nil
	}
	person, err := s.mcpPersonaDraft(ctx, userID, tool, args)
	if err != nil {
		return mcpWorkSpec{}, err
	}
	change, err := person.change(s.repo.WithContext(ctx), userID)
	if err != nil {
		return mcpWorkSpec{}, err
	}
	spec := change.spec()
	spec.Summary = fmt.Sprintf("%s，%d 个造型", spec.Summary, len(person.Outfits))
	if tool == "persona_import_character" {
		spec.Title, spec.TargetID = "从角色库导入数字人", person.CharacterID
	}
	return spec, nil
}

// 与其他创作记录共用素材指纹和保存事务。审批后即使文件 ID 不变，也不能换掉对应的肖像、声音或动作。
func (p mcpPersona) change(repo *repository.Repository, userID string) (*mcpRecordChange, error) {
	raw, err := json.Marshal(p.mcpPersonaData)
	if err != nil {
		return nil, err
	}
	c := &mcpRecordChange{
		item: mcpRecordType{kind: "persona", label: "数字人"}, id: p.ID, consent: p.requiresConsent(), details: p.approval(),
		req: CreativeRecordInput{Kind: "persona", Name: p.Name, Version: p.Version, Data: raw},
	}
	seen := map[string]bool{}
	add := func(id string) {
		if id != "" && !seen[id] {
			seen[id] = true
			c.resourceIDs = append(c.resourceIDs, id)
		}
	}
	for _, o := range p.Outfits {
		add(o.ImageID)
		add(o.FrontID)
		add(o.SideID)
		add(o.BackID)
	}
	add(p.SampleID)
	add(p.MotionID)
	c.resources, err = mcpCreativeResourceSnapshot(repo, userID, c.resourceIDs)
	return c, err
}

func (s *Service) executePersonaWork(ctx context.Context, work *model.MCPWorkAction, args map[string]any) (any, error) {
	if work == nil || work.UserID == "" || work.Status != "executing" {
		return nil, Forbidden("数字人操作尚未获准执行")
	}
	if work.ToolName == "persona_generate" {
		plan, err := s.mcpPersonaProduction(ctx, work.UserID, args)
		if err != nil {
			return nil, err
		}
		input, err := plan.record()
		if err != nil {
			return nil, err
		}
		submit := maps.Clone(args)
		submit["personaPerformance"] = input
		return s.submitCreativeJobs(ctx, work, plan.Person.ID, plan.Person.Version, submit, plan.Jobs)
	}
	person, err := s.mcpPersonaDraft(ctx, work.UserID, work.ToolName, args)
	if err != nil {
		return nil, err
	}
	change, err := person.change(s.repo.WithContext(ctx), work.UserID)
	if err != nil {
		return nil, err
	}
	if change.spec().Fingerprint != work.Fingerprint {
		return nil, creationConflict("档案、素材或来源角色已变化，请重新准备")
	}
	// 网站独立审批后才写入授权状态。客户端参数没有 consent 和 audioConsent 字段。
	if change.consent {
		person.Consent = true
		change.req.Data, err = json.Marshal(person.mcpPersonaData)
		if err != nil {
			return nil, err
		}
	}
	_, result, err := s.persistMCPWorkRecord(ctx, work, change)
	return result, err
}
