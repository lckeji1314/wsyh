package app

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/model"
)

// 拆镜、生成分析稿、生成作品是三个独立步骤。任何一个步骤均不隐式提交下一笔模型任务。
func mcpRemakeTools() []MCPServerTool {
	id := map[string]any{"type": "string", "minLength": 1, "maxLength": 36}
	version := map[string]any{"type": "integer", "minimum": 1}
	name := map[string]any{"type": "string", "minLength": 1, "maxLength": 120}
	enum := func(values ...string) map[string]any { return map[string]any{"type": "string", "enum": values} }
	record := map[string]any{"recordId": id, "version": version}
	key := map[string]any{"type": "string", "minLength": 8, "maxLength": 128}
	read := []string{"remake_read", "resources"}
	tools := []MCPServerTool{{Name: "remake_media_get", Description: "按 mediaId 查询本人的拆镜进度、原片毫秒时间轴、首中尾帧和可选音轨。", ReadOnly: true, Scopes: read, InputSchema: mcpObject(map[string]any{"mediaId": id}, "mediaId")}}
	add := func(tool, description string, fields map[string]any, paid bool, required ...string) {
		scopes := append(read, "remake_write")
		fields["idempotencyKey"] = key
		if paid {
			scopes = append(scopes, "generate")
			fields["maxCredits"] = map[string]any{"type": "number", "exclusiveMinimum": 0, "description": "本次合计积分上限，最多六位小数。仅试算可省略。"}
			fields["quoteOnly"] = map[string]any{"type": "boolean", "description": "仅试算可省略 idempotencyKey 和 maxCredits，不提交审批和模型任务。"}
			description += " 正式申请须带 idempotencyKey 和 maxCredits。"
		} else {
			required = append(required, "idempotencyKey")
		}
		tools = append(tools, MCPServerTool{Name: tool, Description: description, Scopes: scopes, InputSchema: mcpObject(fields, required...)})
	}
	add("remake_media_extract", "从已上传视频拆镜并提取关键帧，audio=true 同时提取音轨。无需模型，返回 mediaId。", map[string]any{"resourceId": id, "audio": map[string]any{"type": "boolean"}}, false, "resourceId")
	add("remake_media_cancel", "取消本人正在进行的拆镜，仅作用于本次 mediaId。", map[string]any{"mediaId": id}, false, "mediaId")
	add("remake_start", "新建复刻草稿。文案传 text，图片传 resourceId，视频传 resourceId 和已完成拆镜的 mediaId。", map[string]any{
		"name": name, "kind": enum("text", "image", "video"), "resourceId": id, "mediaId": id, "text": map[string]any{"type": "string", "minLength": 1, "maxLength": 60000},
	}, false, "name", "kind")
	analysis := maps.Clone(record)
	analysis["selection"] = mcpCreativeModelFields()["selection"]
	analysis["mode"] = enum("smart", "full", "custom")
	analysis["modules"] = map[string]any{"type": "array", "minItems": 1, "uniqueItems": true, "items": enum(mcpRemakeModules...)}
	analysis["goal"] = map[string]any{"type": "string", "maxLength": 2000}
	analysis["input"] = enum("auto", "video", "frames")
	analysis["startShot"], analysis["endShot"] = version, version
	add("remake_analyze", "按草稿原素材用文本或视觉模型反推提示词和分镜。视频可按原镜号 startShot 至 endShot 分段，含两端。按当前排队名额分段，每次最多 20 批。网站确认分析后替换相应区间原稿和可编辑方案，不提交制作。", analysis, true, "recordId", "version", "selection")
	changes, references := map[string]any{}, map[string]any{}
	for _, field := range mcpRemakeFields {
		changes[field.key] = mcpObject(map[string]any{"from": mcpString("可选原文，精确匹配"), "to": mcpString("新的内容")})
		if field.image {
			references[field.key+"ResourceId"] = id
		}
	}
	adapt := maps.Clone(record)
	adapt["name"], adapt["changes"], adapt["replacements"] = name, mcpObject(changes), mcpObject(references)
	adapt["continuity"] = mcpString("全片连续性要求")
	adapt["seconds"] = map[string]any{"type": "number", "exclusiveMinimum": 0, "maximum": 3600}
	add("remake_adapt", "基于指定版本另存改编草稿，保留原稿和原始取证。可换主体、商品、场景、风格、构图、文案或调整视频时长。", adapt, false, "recordId", "version", "name")
	values := map[string]any{"type": "object", "additionalProperties": map[string]any{"type": "string", "minLength": 1, "maxLength": 4000}}
	add("remake_apply_template", "套用本人指定版本的模板，按 values 填写变量，生成独立复刻草稿。可指定主体、商品、场景和风格图片。", map[string]any{
		"templateId": id, "version": version, "name": name, "values": values,
		"replacements": mcpObject(references),
	}, false, "templateId", "version", "name", "values")
	build := maps.Clone(record)
	build["name"], build["range"], build["mode"] = name, enum("shots", "full"), enum("prompt", "source", "references", "first", "pair")
	build["useMotion"] = map[string]any{"type": "boolean", "description": "引用已授权数字人的动作视频，仅视频的 references 模式可用"}
	build["selection"] = mcpCreativeModelFields()["selection"]
	build["options"] = mcpObject(map[string]any{"size": mcpString("画幅"), "resolution": mcpString("视频分辨率"), "imageResolution": mcpString("图片分辨率"), "durationSeconds": map[string]any{"type": "integer", "minimum": 1}})
	add("remake_build_production", "按当前方案另建网页可用的制作清单。shots 为逐镜，full 为整篇。只生成清单，未下单。", build, false, "name", "recordId", "version", "selection", "mode", "range")
	batch := map[string]any{"name": name, "selection": build["selection"], "range": build["range"], "options": build["options"], "mode": enum("references", "first"), "values": values}
	batch["templates"] = map[string]any{"type": "array", "minItems": 1, "maxItems": mcpBatchLimit, "uniqueItems": true, "items": mcpObject(map[string]any{"templateId": id, "version": version}, "templateId", "version")}
	batch["products"] = map[string]any{"type": "array", "minItems": 1, "maxItems": mcpBatchLimit, "uniqueItems": true, "items": mcpObject(map[string]any{"resourceId": id, "name": name}, "resourceId", "name")}
	add("remake_build_batch", "一份模板套用多件商品，或同一商品尝试多份同类模板。商品图自动填入商品或主体变量，其他变量传 values。仅建立制作清单，稍后用 remake_produce 单项试做或按行审批。", batch, false, "name", "selection", "range", "mode", "templates", "products")
	produce := maps.Clone(record)
	produce["selection"] = mcpCreativeModelFields()["selection"]
	produce["rowIds"] = map[string]any{"type": "array", "minItems": 1, "maxItems": mcpBatchLimit, "uniqueItems": true, "items": map[string]any{"type": "string", "pattern": "^[1-9][0-9]*$"}}
	add("remake_produce", "按制作清单和原模型单独报价审批。先传一个 rowId 试做，确认结果后读取最新版本，再指定剩余行批量制作。按可用排队名额选择，每批最多 20 项。", produce, true, "recordId", "version", "selection", "rowIds")
	return tools
}

func (s *Service) mcpRemakeTool(ctx context.Context, p *MCPAccessPrincipal, name string, args map[string]any) (any, error) {
	if p == nil || len(p.CanvasIDs) > 0 || !p.HasScope("remake_read") || !p.HasScope("resources") {
		return nil, Forbidden("请单独授权读取复刻和参考素材")
	}
	if name == "remake_media_get" {
		return s.RemakeMediaStatus(p.UserID, stringValue(args["mediaId"]), false)
	}
	// 个人档案并不因进入复刻工作区而自动向令牌开放。
	if id := stringValue(args["recordId"]); id != "" && !p.HasScope("digital_human_read") {
		if _, err := s.mcpCreativeRecord(ctx, p, "remake", id, int64(mcpInt(args, "version"))); err != nil {
			return nil, err
		}
	}
	return s.prepareMCPWork(ctx, p, name, args)
}

type mcpRemakeWorkPlan struct {
	recordID    string
	version     int64
	title       string
	consent     bool
	data        *mcpRemakeData
	jobs        []mcpCreativeJob
	record      CreativeRecordInput
	references  string
	resourceIDs []string
}

func (s *Service) planRemakeWork(ctx context.Context, userID, tool string, args map[string]any) (*mcpRemakeWorkPlan, error) {
	plan := &mcpRemakeWorkPlan{recordID: stringValue(args["recordId"]), version: int64(mcpInt(args, "version"))}
	var err error
	if mcpRecordPrivate(args) {
		return nil, BadAuthRequest("请移除外部链接、密钥或临时媒体")
	}
	if plan.recordID != "" {
		row, e := s.mcpReadCreativeRecord(ctx, userID, "remake", plan.recordID, plan.version)
		if e != nil {
			return nil, e
		}
		if plan.version < 1 || row.Version != plan.version {
			return nil, BadAuthRequest("请先读取复刻记录的最新版本")
		}
		var data mcpRemakeData
		if json.Unmarshal(row.Data, &data) != nil || !data.Draft.Plan.valid() || !data.Draft.Original.valid() {
			return nil, BadAuthRequest("复刻记录格式无效，请在网页中核对方案")
		}
		if data.PendingAnalysis != nil && data.PendingAnalysis.Version == row.Version {
			return nil, BadAuthRequest("正在分析，请先同步任务结果")
		}
		if (tool == "remake_produce" && data.Type != "production") || (tool != "remake_produce" && data.Type != "draft") {
			return nil, BadAuthRequest("请确认使用的是复刻草稿或制作清单")
		}
		if person := data.Draft.Persona; person != nil {
			if err := validateCreativePersona(person); err != nil {
				return nil, err
			}
			plan.consent = true
		}
		data.PendingAnalysis = nil
		plan.data = &data
	}
	switch tool {
	case "remake_media_extract":
		plan.recordID, plan.title = stringValue(args["resourceId"]), "提取视频关键帧"
		err = s.remakeSource(userID, plan.recordID)
	case "remake_media_cancel":
		plan.recordID, plan.title = stringValue(args["mediaId"]), "取消视频拆镜"
		_, err = s.RemakeMediaStatus(userID, plan.recordID, false)
	case "remake_start":
		plan.title = "创建复刻草稿"
		plan.data, err = s.startRemakeDraft(ctx, userID, args)
	case "remake_apply_template":
		plan.recordID, plan.title = stringValue(args["templateId"]), "套用复刻模板"
		plan.data, err = s.applyRemakeTemplate(ctx, userID, args)
	case "remake_build_batch":
		plan.title = "建立商品批量复刻清单"
		plan.data, err = s.buildRemakeBatch(ctx, userID, args)
	case "remake_adapt", "remake_analyze", "remake_build_production", "remake_produce":
		if plan.data == nil {
			return nil, BadAuthRequest("缺少复刻记录和版本")
		}
		switch tool {
		case "remake_adapt":
			plan.title = "另存改编草稿"
			err = s.adaptRemakeDraft(ctx, userID, &plan.data.Draft, args)
		case "remake_analyze":
			plan.jobs, err = s.remakeAnalysisJobs(ctx, userID, &plan.data.Draft, args)
		case "remake_build_production":
			plan.title = "建立复刻制作清单"
			err = s.buildRemakeProduction(ctx, userID, plan.data, args)
		case "remake_produce":
			plan.jobs, err = s.remakeProductionJobs(ctx, userID, plan.data, args)
			for _, job := range plan.jobs {
				if plan.data.Rows[job.Index].Job.Audio != "" {
					plan.consent = true
				}
			}
		}
	default:
		return nil, BadAuthRequest("未知复刻操作")
	}
	if err != nil {
		return nil, err
	}
	if plan.data != nil {
		plan.consent = plan.consent || plan.data.Draft.Replacements["subjectResourceId"] != ""
		if len(plan.jobs) == 0 {
			if err := s.prepareRemakeRecord(ctx, userID, plan, args); err != nil {
				return nil, err
			}
		}
	}
	return plan, nil
}

// Both entry points prepare the same native draft and freeze the resource
// versions. Each keeps its own approval, identity and receipt transaction.
func (s *Service) prepareRemakeRecord(ctx context.Context, userID string, plan *mcpRemakeWorkPlan, args map[string]any) error {
	var err error
	plan.record, err = plan.newRecord(args)
	if err != nil {
		return err
	}
	plan.resourceIDs, err = creativeResourceIDs(plan.record)
	if err != nil || len(plan.resourceIDs) == 0 {
		return err
	}
	plan.references, err = mcpCreativeResourceSnapshot(s.repo.WithContext(ctx), userID, plan.resourceIDs)
	return err
}

func (p *mcpRemakeWorkPlan) newRecord(args map[string]any) (CreativeRecordInput, error) {
	raw, err := json.Marshal(p.data)
	if err != nil {
		return CreativeRecordInput{}, err
	}
	req := CreativeRecordInput{Kind: "remake", Name: stringValue(args["name"]), Data: raw}
	if req.Name == "" || utf8.RuneCountInString(req.Name) > 120 {
		return req, BadAuthRequest("请填写 1 至 120 字的记录名称")
	}
	return req, nil
}

func (s *Service) describeRemakeWork(ctx context.Context, userID, tool string, args map[string]any) (mcpWorkSpec, error) {
	plan, err := s.planRemakeWork(ctx, userID, tool, args)
	if err != nil {
		return mcpWorkSpec{}, err
	}
	if len(plan.jobs) > 0 {
		spec, err := s.describeCreativeJobs(ctx, userID, tool, plan.recordID, plan.version, args, plan.jobs)
		if err != nil {
			return mcpWorkSpec{}, err
		}
		if tool == "remake_analyze" {
			spec.Summary += "。仅分析并替换对应原稿与可编辑内容，不提交制作。"
			spec.Details["analysisMode"] = firstNonEmpty(stringValue(args["mode"]), "smart")
			spec.Details["goal"] = stringValue(args["goal"])
			if args["modules"] != nil {
				spec.Details["modules"] = args["modules"]
			}
		}
		if plan.consent {
			spec.PersonConsent = true
			spec.Direct = false
		}
		plan.details(spec.Details)
		return spec, nil
	}
	summary := strings.TrimSpace(plan.title + " " + stringValue(args["name"]))
	details := map[string]any{"name": stringValue(args["name"]), "version": plan.version}
	if plan.data != nil {
		plan.details(details)
		if tool == "remake_build_batch" {
			details["templates"], details["products"] = args["templates"], args["products"]
		}
		if len(plan.data.Rows) > 0 {
			summary += fmt.Sprintf("，共 %d 项，未提交模型", len(plan.data.Rows))
			details["rows"] = len(plan.data.Rows)
		}
	}
	return mcpWorkSpec{Title: plan.title, Summary: summary, TargetID: plan.recordID, Direct: !plan.consent, PersonConsent: plan.consent, Details: details,
		Fingerprint: plan.fingerprint(tool, args)}, nil
}

func (p *mcpRemakeWorkPlan) fingerprint(tool string, args map[string]any) string {
	return mcpWorkFingerprint([]any{tool, args, p.data, p.references})
}

func (p *mcpRemakeWorkPlan) details(details map[string]any) {
	d := p.data.Draft
	details["kind"], details["shots"] = d.Plan.Kind, len(d.Plan.Shots)
	details["sourceName"] = mcpRecordName(d.Source.Name)
	if d.Source.ResourceID != "" {
		details["sourceResourceId"] = d.Source.ResourceID
	}
	if d.Persona != nil {
		details["personaId"], details["personaVersion"], details["personaName"] = d.Persona["id"], d.Persona["version"], mcpRecordName(stringValue(d.Persona["name"]))
	}
	if len(d.Replacements) > 0 {
		details["replacements"] = d.Replacements
	}
	if p.data.Settings != nil {
		details["settings"] = p.data.Settings
	}
}

func (s *Service) executeRemakeWork(ctx context.Context, work *model.MCPWorkAction, args map[string]any) (any, error) {
	if work == nil || work.UserID == "" || work.Status != "executing" {
		return nil, Forbidden("复刻操作尚未获准执行")
	}
	tool := work.ToolName
	plan, err := s.planRemakeWork(ctx, work.UserID, tool, args)
	if err != nil {
		return nil, err
	}
	if len(plan.jobs) > 0 {
		return s.submitCreativeJobs(ctx, work, plan.recordID, plan.version, args, plan.jobs)
	}
	if work.Fingerprint != plan.fingerprint(tool, args) {
		return nil, creationConflict("复刻方案或参考素材已变化，请重新准备")
	}
	switch tool {
	case "remake_media_extract", "remake_media_cancel":
		var state *RemakeMediaStatus
		var err error
		if tool == "remake_media_extract" {
			state, err = s.AnalyzeRemakeMedia(work.UserID, stringValue(args["resourceId"]), args["audio"] == true)
		} else {
			state, err = s.RemakeMediaStatus(work.UserID, stringValue(args["mediaId"]), true)
		}
		if err != nil {
			return nil, err
		}
		return map[string]any{"mediaId": state.ID, "status": state.Status, "stage": state.Stage}, nil
	}
	_, receipt, err := s.persistMCPWorkRecord(ctx, work, &mcpRecordChange{req: plan.record, resources: plan.references, resourceIDs: plan.resourceIDs})
	return receipt, err
}
