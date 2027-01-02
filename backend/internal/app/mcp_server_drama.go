package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func mcpDramaTools() []MCPServerTool {
	id := map[string]any{"type": "string", "minLength": 1, "maxLength": 36}
	key := map[string]any{"type": "string", "minLength": 8, "maxLength": 128, "description": "同一操作重试必须沿用原键和参数"}
	cap := map[string]any{"type": "number", "exclusiveMinimum": 0, "description": "本次新增消费的积分上限，最多六位小数，仍受作品预算限制"}
	enum := func(values ...string) map[string]any { return map[string]any{"type": "string", "enum": values} }
	format := enum("novel", "script", "storyboard")
	choice := mcpObject(map[string]any{
		"logicalModelId": id, "channelId": id, "modelKey": mcpString("短剧系统模型的型号"),
		"model": mcpString("来自 model_catalog 的 selection.model，自动转为 modelKey"),
		"label": mcpString("显示名称以当前目录为准"), "priceLabel": mcpString("价格以当前目录为准"),
	})
	choice["description"] = "逻辑模型仅填 logicalModelId。系统模型填 channelId 和 modelKey，也可直接使用 model_catalog 返回的 selection。model 与 modelKey 不能同时填写。"
	models := map[string]any{"type": "object", "additionalProperties": choice,
		"description": "按 text、image、video 选择模型。可选 bibleText、scriptText、promptText、characterImage、propImage 和 sceneImage 分工序指定。"}
	settings := map[string]any{
		"type": "object", "description": "采用网站的短剧制作设置。省略则使用推荐设置，默认手动放行媒体。",
		"properties": map[string]any{
			"mediaMode": enum(DramaMediaManual, DramaMediaAuto), "reviewMode": enum(DramaReviewEvery, DramaReviewSample, DramaReviewAuto),
			"models": models, "fallbackModels": map[string]any{"type": "object", "additionalProperties": choice, "description": "可选的 text、image、video 备用模型"},
		},
	}
	creation := map[string]any{
		"name":             map[string]any{"type": "string", "minLength": 1, "maxLength": 80},
		"sourceText":       mcpString("整段原文，按第一章、第1集或 Chapter 1 等标题拆章。与 chapters 二选一"),
		"chapters":         map[string]any{"type": "array", "minItems": 1, "maxItems": dramaMaxChapters, "items": mcpObject(map[string]any{"title": mcpString("标题"), "text": mcpString("本章正文")}, "text")},
		"selectedChapters": map[string]any{"type": "array", "items": map[string]any{"type": "integer", "minimum": 0}, "uniqueItems": true, "description": "参与制作的下标，从 0 起。未选择的章节保留为预留章节"},
		"inputFormat":      format, "sourceFormat": format, "stylePrompt": mcpString("画风提示词"),
		"episodeMode": enum("chapter", "auto"), "chaptersPerEpisode": map[string]any{"type": "integer", "minimum": 1, "maximum": dramaMaxChaptersPerEpisode},
		"budgetMicrocredits": map[string]any{"type": "integer", "minimum": 0, "description": "作品总预算，单位为微积分。不能替代本次审批上限"},
		"settings":           settings,
		"draft":              mcpObject(map[string]any{"sourceText": mcpString("保留在创建页的原文"), "styleId": mcpString("画风 ID")}),
	}
	quote := maps.Clone(creation)
	quote["projectId"] = id
	creation["idempotencyKey"], creation["maxCredits"] = key, cap
	creation["autoStart"] = map[string]any{"type": "boolean", "description": "默认 false。为 true 时需 generate 和 maxCredits，网站批准后才会创建并开工"}
	creation["start"] = map[string]any{"type": "boolean", "description": "网站原生参数，含义与 autoStart 相同"}
	read, write := []string{"drama_read"}, []string{"drama_write"}
	paid := []string{"drama_write", "generate"}
	return []MCPServerTool{
		{Name: "drama_list", Description: "列出本人短剧作品，按名称或制作状态筛选。", ReadOnly: true, Scopes: read, InputSchema: mcpObject(map[string]any{
			"status": enum("draft", "running", "paused", "completed"), "query": mcpString("作品名称"), "page": map[string]any{"type": "integer", "minimum": 1, "maximum": 10000},
		})},
		{Name: "drama_get", Description: "查看短剧制作进度、预算、分集和待处理事项。", ReadOnly: true, Scopes: read, InputSchema: mcpObject(map[string]any{"projectId": id}, "projectId")},
		{Name: "drama_episode", Description: "按分集 ID 或从 1 开始的集号读取剧本、分镜、剧情段与制作状态。", ReadOnly: true, Scopes: read, InputSchema: mcpObject(map[string]any{"projectId": id, "episodeId": mcpString("分集 ID 或集号字符串")}, "projectId", "episodeId")},
		{Name: "drama_casts", Description: "读取角色、道具、场景和定妆状态。读取素材标识需要素材权限。", ReadOnly: true, Scopes: read, InputSchema: mcpObject(map[string]any{"projectId": id, "kind": enum("character", "prop", "scene")}, "projectId")},
		{Name: "drama_quote", Description: "以 projectId 或拟创建作品的名称和正文估算整剧费用。结果可能只涵盖部分模型，不创建作品或订单。", ReadOnly: true, Scopes: read, InputSchema: mcpObject(quote)},
		{Name: "drama_create", Description: "导入小说、剧本或分镜。默认创建可编辑草稿。申请同时开工需另有生成权限、积分上限和网站审批。", Scopes: write, InputSchema: mcpObject(creation, "name", "idempotencyKey")},
		{Name: "drama_start", Description: "申请开始或恢复整剧制作。网站批准后按现有设置执行，遵守手动放行和审阅设置。", Scopes: paid, InputSchema: mcpObject(map[string]any{"projectId": id, "idempotencyKey": key, "maxCredits": cap}, "projectId", "idempotencyKey", "maxCredits")},
		{Name: "drama_pause", Description: "暂停后续自动制作。已提交的任务仍可能结算。", Scopes: write, InputSchema: mcpObject(map[string]any{"projectId": id, "idempotencyKey": key}, "projectId", "idempotencyKey")},
		{Name: "drama_retry", Description: "申请重试已暂停或已完成作品中当前失败的作业。默认全部失败项，每项最多一次新订单，须在网站审批。", Scopes: paid, InputSchema: mcpObject(map[string]any{"projectId": id, "scope": enum("all", "images", "videos"), "idempotencyKey": key, "maxCredits": cap}, "projectId", "idempotencyKey", "maxCredits")},
	}
}

func (s *Service) mcpDramaTool(ctx context.Context, p *MCPAccessPrincipal, name string, args map[string]any) (any, error) {
	if p == nil || p.UserID == "" || len(p.CanvasIDs) > 0 {
		return nil, Forbidden("当前授权不能访问短剧")
	}
	if err := s.RequireFeature(FeatureShortDrama); err != nil {
		return nil, err
	}
	switch name {
	case "drama_create", "drama_pause", "drama_start", "drama_retry":
		paid := name == "drama_start" || name == "drama_retry" || args["autoStart"] == true || args["start"] == true
		if !p.HasScope("drama_write") || paid && !p.HasScope("generate") {
			return nil, Forbidden("当前授权不能执行该短剧操作")
		}
		return s.prepareMCPWork(ctx, p, name, args)
	}
	if !p.HasScope("drama_read") {
		return nil, Forbidden("当前授权不能读取短剧")
	}
	id, resources := strings.TrimSpace(stringValue(args["projectId"])), p.HasScope("resources")
	switch name {
	case "drama_quote":
		return s.externalDramaQuote(p.UserID, args)
	case "drama_list":
		page, err := s.ListDramas(p.UserID, DramaListRequest{Page: max(1, mcpInt(args, "page")), PageSize: 20, Query: stringValue(args["query"]), Status: stringValue(args["status"])})
		if err != nil {
			return nil, err
		}
		rows, _ := page["items"].([]DramaListItem)
		items := make([]map[string]any, 0, len(rows))
		for _, row := range rows {
			items = append(items, map[string]any{"projectId": row.Project.ID, "name": row.Project.Name, "status": row.Status, "stage": row.Stage,
				"episodeCount": row.EpisodeCount, "doneCount": row.DoneCount, "hasDraftForm": row.HasDraftForm, "updatedAt": row.UpdatedAt})
		}
		page["items"] = items
		return page, nil
	case "drama_get":
		detail, err := s.DramaSummary(p.UserID, id)
		if err != nil {
			return nil, err
		}
		var ids []string
		for _, ep := range detail.Episodes {
			if ep.FinalResourceID != "" {
				ids = append(ids, ep.FinalResourceID)
			}
		}
		files, err := s.externalDramaResources(p.UserID, resources, ids)
		if err != nil {
			return nil, err
		}
		for i := range detail.Episodes {
			ep := &detail.Episodes[i]
			ep.FinalResourceID = files[ep.FinalResourceID]
		}
		return map[string]any{"projectId": id, "name": detail.Project.Name, "sourceFormat": detail.Project.SourceType,
			"production": detail.Production, "workflow": detail.Workflow, "episodes": detail.Episodes, "jobCounts": detail.JobCounts,
			"castCount": detail.CastCount, "inbox": detail.Inbox, "inboxCount": detail.InboxCount, "inboxRetryCounts": detail.InboxRetryCounts}, nil
	case "drama_episode":
		return s.mcpDramaEpisode(p.UserID, id, stringValue(args["episodeId"]), resources)
	case "drama_casts":
		return s.externalDramaCasts(p.UserID, id, stringValue(args["kind"]), resources)
	default:
		return nil, BadAuthRequest("未知短剧工具")
	}
}

// 单集数据保留剧本和分镜，不透传制作请求内的参考附件、任务正文等信息。
func (s *Service) mcpDramaEpisode(userID, projectID, episodeID string, resources bool) (any, error) {
	detail, err := s.externalDramaEpisode(userID, projectID, episodeID)
	if err != nil {
		return nil, err
	}
	ids := []string{detail.Episode.FinalResourceID}
	for _, seg := range detail.Segments {
		ids = append(ids, seg.VideoResourceID, seg.TailFrameResourceID)
	}
	files, err := s.externalDramaResources(userID, resources, ids)
	if err != nil {
		return nil, err
	}
	detail.Episode.FinalResourceID = files[detail.Episode.FinalResourceID]
	segments := make([]map[string]any, 0, len(detail.Segments))
	for _, seg := range detail.Segments {
		segments = append(segments, map[string]any{"id": seg.ID, "index": seg.Index, "title": seg.Title, "revision": seg.Revision,
			"durationMs": seg.DurationMs, "shotIds": seg.ShotIDs, "videoPrompt": seg.VideoPrompt, "promptStatus": seg.PromptStatus,
			"videoStatus": seg.VideoStatus, "videoResourceId": files[seg.VideoResourceID], "tailFrameResourceId": files[seg.TailFrameResourceID]})
	}
	return map[string]any{"projectId": projectID, "episode": detail.Episode, "chapters": detail.Chapters, "shots": detail.Shots, "segments": segments}, nil
}

// 章节编辑、镜头替换和失败重试不一定增加制作行版本。审批前及调度事务内
// 都按相同顺序读取各对象的版本、状态和最新失败槽位，不能只核对项目更新时间。
func mcpDramaSnapshot(repo *repository.Repository, userID, projectID string) (string, error) {
	project, err := repo.ProjectForUser(userID, projectID)
	if err != nil {
		return "", dramaLookupError(err)
	}
	row, err := repo.DramaProduction(project.ID)
	if err != nil {
		return "", dramaLookupError(err)
	}
	if row.UserID != userID || project.Status != model.ProjectStatusActive {
		return "", NotFound("短剧作品不可用")
	}
	// 暂停或已完成的项目仍可能回查媒体。SaveDramaProductionProgress 每次
	// 触碰 UpdatedAt 和 LastTickAt，不能以调度心跳作为用户审批的业务版本。
	production := map[string]any{
		"revision": row.Revision, "stage": row.Stage, "status": row.Status, "pauseReason": row.PauseReason,
		"settings": row.SettingsJSON, "bible": row.BibleJSON, "draft": mcpWorkFingerprint(row.DraftJSON),
		"budget": row.BudgetMicrocredits, "spent": row.SpentMicrocredits, "planCursor": row.PlanCursor, "planDone": row.PlanDone,
		"sampleApproved": row.SampleApproved, "assetsReleased": row.AssetsReleased,
	}
	// 显式绑定正文，等字数改稿也要重新确认。按章计算摘要，避免再拼接整部原稿。
	units, err := repo.ProjectUnits(project.ID)
	if err != nil {
		return "", err
	}
	chapters := make(map[string]any, len(units))
	for _, ch := range units {
		if ch.Kind == model.ProjectUnitKindChapter {
			chapters[ch.ID] = []any{ch.Title, ch.Position, ch.Status, ch.WordCount, ch.UpdatedAt, mcpWorkFingerprint(ch.SourceText)}
		}
	}
	episodes, err := repo.DramaEpisodes(project.ID)
	if err != nil {
		return "", err
	}
	windows := make(map[string]string, len(episodes))
	for _, episode := range episodes {
		windows[episode.ID] = episode.SourceWindowsJSON
	}
	casts, err := repo.DramaCasts(project.ID)
	if err != nil {
		return "", err
	}
	slices.SortFunc(casts, func(a, b model.DramaCast) int { return strings.Compare(a.ID, b.ID) })
	segments, err := repo.DramaSnapshotSegments(project.ID)
	if err != nil {
		return "", err
	}
	shots, err := repo.DramaSnapshotShots(project.ID)
	if err != nil {
		return "", err
	}
	active, err := repo.DramaJobsByStatus(project.ID, model.DramaJobQueued, model.DramaJobRunning)
	if err != nil {
		return "", err
	}
	failed, err := repo.LatestFailedDramaJobs(project.ID)
	if err != nil {
		return "", err
	}
	jobs := make(map[string]any, len(active)+len(failed))
	for _, job := range append(active, failed...) {
		jobs[job.ID] = []any{
			job.Kind, job.Status, job.EpisodeID, job.ShotID, job.CastID, job.TaskID, job.PayloadJSON, job.RunWhilePaused,
			job.Priority, job.Attempt, job.AutoRetry, job.RetryLimit, job.NextRetryAt, job.AttemptsJSON, job.CostMicrocredits, job.Error,
		}
	}
	snapshot := mcpWorkFingerprint([]any{project, production, chapters, episodes, windows, casts, segments, shots, jobs})
	if snapshot == "" {
		return "", BadAuthRequest("无法核对短剧内容版本")
	}
	return snapshot, nil
}

type mcpDramaWorkPlan struct {
	spec            mcpWorkSpec
	drama           *externalDramaPlan
	snapshot, scope string
}

func (s *Service) describeDramaWork(ctx context.Context, userID, tool string, args map[string]any) (mcpWorkSpec, error) {
	plan, err := s.planDramaWork(ctx, userID, tool, args)
	if err != nil {
		return mcpWorkSpec{}, err
	}
	return plan.spec, nil
}

func (s *Service) planDramaWork(ctx context.Context, userID, tool string, args map[string]any) (*mcpDramaWorkPlan, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if strings.TrimSpace(userID) == "" {
		return nil, Unauthorized("当前账号无效")
	}
	if err := s.RequireFeature(FeatureShortDrama); err != nil {
		return nil, err
	}
	plan := &mcpDramaWorkPlan{}
	spec := &plan.spec
	id := strings.TrimSpace(stringValue(args["projectId"]))
	if tool != "drama_create" && id == "" {
		return nil, BadAuthRequest("缺少短剧作品 ID")
	}
	var err error
	switch tool {
	case "drama_pause":
		project, row, e := s.dramaForUser(userID, id)
		if e != nil {
			return nil, e
		}
		if row.UserID != userID {
			return nil, NotFound("短剧作品不存在")
		}
		spec.Title, spec.TargetID, spec.Direct = "暂停短剧制作", project.ID, true
		spec.Summary = fmt.Sprintf("暂停《%s》的后续制作，已提交任务仍可能结算。", project.Name)
		spec.Details = map[string]any{"projectId": project.ID, "name": project.Name}
		spec.Fingerprint = mcpWorkFingerprint([]any{userID, tool, project.ID})
		return plan, nil
	case "drama_create":
		plan.drama, err = s.planExternalDramaCreation(userID, args)
		if err != nil {
			return nil, err
		}
		spec.Direct = !plan.drama.request.Start
		spec.Title = "创建短剧草稿"
		if !spec.Direct {
			spec.Title = "创建短剧并开工"
		}
	case "drama_start", "drama_retry":
		plan.drama, err = s.planExternalDramaProject(userID, id, true)
		if err != nil {
			return nil, err
		}
		status := plan.drama.production.Status
		if status != model.DramaStatusPaused && status != model.DramaStatusCompleted &&
			!(tool == "drama_start" && status == model.DramaStatusDraft) {
			return nil, BadAuthRequest("仅可启动草稿、恢复已暂停或已完成的作品，重试前请先暂停制作")
		}
		spec.Title, spec.TargetID = "启动短剧制作", id
		plan.snapshot, err = mcpDramaSnapshot(s.repo.WithContext(ctx), userID, id)
		if err != nil {
			return nil, err
		}
	default:
		return nil, BadAuthRequest("未知短剧操作")
	}
	drama := plan.drama
	spec.Details = drama.details()
	spec.Summary = fmt.Sprintf("《%s》选中 %d 章，共 %d 字。", drama.project.Name, drama.chapters, drama.words)
	if tool == "drama_retry" {
		plan.scope = firstNonEmpty(strings.TrimSpace(stringValue(args["scope"])), "all")
		label := map[string]string{"all": "全部失败项", "images": "参考图", "videos": "剧情段视频"}[plan.scope]
		if label == "" {
			return nil, BadAuthRequest("重试范围仅支持 all、images 或 videos")
		}
		jobs, err := approvedDramaRetryJobs(s.repo.WithContext(ctx), id, plan.scope)
		if err != nil {
			return nil, err
		}
		if len(jobs) == 0 {
			return nil, BadAuthRequest("当前范围内没有可重试的失败作业")
		}
		kinds := map[string]int{}
		for _, job := range jobs {
			kinds[job.Kind]++
		}
		spec.Title = "重试短剧失败作业"
		spec.Summary = fmt.Sprintf("《%s》%s中有 %d 项可重试，优先恢复已付费的结果，每项最多新增一笔订单。", drama.project.Name, label, len(jobs))
		spec.Details["scope"], spec.Details["retryCount"], spec.Details["retryKinds"] = plan.scope, len(jobs), kinds
	}
	if !spec.Direct {
		spec.CapMicrocredits, err = mcpWorkCap(args)
		if err != nil {
			return nil, err
		}
		if budget := drama.production.BudgetMicrocredits; budget > 0 && drama.spent+drama.held >= budget {
			return nil, BadAuthRequest("短剧已达到作品预算上限，请先在网站核对预算")
		}
		if err := drama.quote(s); err != nil {
			return nil, err
		}
		if !drama.estimate.Priced {
			return nil, BadAuthRequest("当前短剧模型均无法报价，请先核对计费设置再申请开工或重试")
		}
		spec.Estimate, spec.AmountMicrocredits = true, drama.estimate.MaxMicrocredits
		spec.Details["estimate"] = drama.estimate
		spec.Summary += fmt.Sprintf("整剧费用为估算值，本次最多新增 %s 积分，受作品预算限制。", formatCreditAmount(spec.CapMicrocredits))
		if drama.estimate.Note != "" {
			spec.Summary += drama.estimate.Note + "。"
		}
	}
	// 不包含预建行随机生成的作品、章节和分集 ID。审批绑定规范化后的原文和设置，
	// 已有作品还绑定实际版本、作业范围、当前报价以及本次积分上限。
	spec.Fingerprint = mcpWorkFingerprint([]any{userID, tool, plan.snapshot, plan.scope, drama.request, drama.settings, spec.Details, spec.CapMicrocredits})
	return plan, nil
}

func (s *Service) executeDramaWork(ctx context.Context, work *model.MCPWorkAction, args map[string]any) (any, error) {
	if work == nil || work.ID == "" || work.Status != "executing" || work.Fingerprint == "" {
		return nil, Forbidden("短剧工作单尚未获准执行")
	}
	plan, err := s.planDramaWork(ctx, work.UserID, work.ToolName, args)
	if err != nil {
		return nil, err
	}
	if plan.spec.Fingerprint != work.Fingerprint || plan.spec.TargetID != work.TargetID || plan.spec.CapMicrocredits != work.CapMicrocredits {
		return nil, NewAppError(http.StatusConflict, "作品内容、失败范围或报价已变化，请重新申请")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if plan.spec.Direct {
		return s.executeDirectDramaWork(ctx, work, plan)
	}
	var result DramaSummary
	switch work.ToolName {
	case "drama_create":
		result, err = s.createApprovedDrama(work.UserID, work.ID, *plan.drama.request, work.CapMicrocredits, plan.drama.estimate)
	case "drama_start":
		result, err = s.startApprovedDrama(work.UserID, work.TargetID, work.ID, work.CapMicrocredits, plan.drama.production.Revision, plan.snapshot, plan.drama.estimate)
	case "drama_retry":
		return s.retryApprovedDrama(work.UserID, work.TargetID, work.ID, plan.scope, work.CapMicrocredits, plan.drama.production.Revision, plan.snapshot, plan.drama.estimate)
	default:
		return nil, BadAuthRequest("未知短剧操作")
	}
	if err != nil {
		return nil, err
	}
	return dramaWorkResult(&result.Project, &model.DramaProduction{Status: result.Production.Status, Stage: result.Production.Stage}), nil
}

// 免费操作也在业务写入的同一个事务中复核授权并保存回执。草稿使用
// prepareDramaCreation 已校验过的行，暂停仅停止后续派发。
func (s *Service) executeDirectDramaWork(ctx context.Context, work *model.MCPWorkAction, plan *mcpDramaWorkPlan) (any, error) {
	var result map[string]any
	err := s.repo.WithContext(ctx).Transaction(func(tx *repository.Repository) error {
		if err := s.lockWorkSource(tx, work); err != nil {
			return err
		}
		current, err := tx.LockMCPWorkAction(work.UserID, work.ID)
		if err != nil {
			return err
		}
		if current.Status != "executing" || current.ToolName != work.ToolName || current.TargetID != work.TargetID ||
			current.SourceID != work.SourceID || current.SourceType != work.SourceType || current.SourceRevision != work.SourceRevision ||
			current.CredentialID != work.CredentialID || current.Fingerprint != work.Fingerprint || current.ArgumentsHash != work.ArgumentsHash ||
			current.AmountMicrocredits != 0 || current.CapMicrocredits != 0 {
			return creationConflict("短剧工作单或授权已变化，请重新准备")
		}
		switch work.ToolName {
		case "drama_create":
			creation := plan.drama.creation
			if creation.production.Status != model.DramaStatusDraft || creation.production.DraftJSON == "" || creation.project.UserID != current.UserID {
				return Forbidden("只能直接创建未开工的草稿")
			}
			err := tx.CreateDramaProject(&creation.project, creation.chapters, &creation.production, creation.episodes...)
			if errors.Is(err, repository.ErrProjectNameConflict) {
				return dramaNameConflict()
			}
			if err != nil {
				return err
			}
			result = dramaWorkResult(&creation.project, &creation.production)
		case "drama_pause":
			project, err := tx.ProjectForUser(current.UserID, current.TargetID)
			if err != nil {
				return dramaLookupError(err)
			}
			row, err := tx.DramaBillingProductionForUpdate(current.UserID, project.ID)
			if err != nil {
				return dramaLookupError(err)
			}
			if row.Status == model.DramaStatusRunning {
				if err := tx.UpdateDramaProduction(project.ID, map[string]any{"status": model.DramaStatusPaused}); err != nil {
					return err
				}
				row.Status = model.DramaStatusPaused
			}
			result = dramaWorkResult(project, row)
		default:
			return Forbidden("该短剧操作需要网站审批")
		}
		return persistDramaWorkReceipt(tx, current, result)
	})
	if err != nil {
		return nil, err
	}
	if work.ToolName == "drama_pause" {
		s.wakeDramaScheduler()
	}
	return result, nil
}

func dramaWorkResult(project *model.Project, row *model.DramaProduction) map[string]any {
	return map[string]any{"projectId": project.ID, "project": map[string]any{"id": project.ID, "name": project.Name},
		"production": map[string]any{"status": row.Status, "stage": row.Stage}}
}

// 将新作品编号写回同一工作单。重复操作可直接找回结果，避免进程中断后再次开工。
func persistDramaWorkReceipt(tx *repository.Repository, work *model.MCPWorkAction, result any) error {
	raw, err := json.Marshal(result)
	if err != nil {
		return err
	}
	if work.ToolName == "drama_create" {
		details, ok := result.(map[string]any)
		if !ok || stringValue(details["projectId"]) == "" {
			return BadAuthRequest("短剧回执缺少作品编号")
		}
		work.TargetID = stringValue(details["projectId"])
	}
	work.Status, work.ResultJSON = "completed", string(raw)
	return tx.UpdateMCPWorkAction(work, "executing")
}
