package app

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// The model may choose only a frozen professional source or a selected
// canvas node. Raw resource IDs never grant access to a new input.
type productionRemakeSource struct {
	media   mcpRemakeSource
	record  *CreativeRecordOutput
	draft   mcpRemakeDraft
	shotID  string
	version string
}

type productionRemakePage struct {
	productionComparison
	MediaID string `json:"mediaId,omitempty"`
	Offset  int    `json:"offset,omitempty"`
	Limit   int    `json:"limit,omitempty"`
	Audio   bool   `json:"audio,omitempty"`
}

type productionRemakeAdapt struct {
	productionComparison
	Name       string            `json:"name"`
	MediaID    string            `json:"mediaId,omitempty"`
	Changes    map[string]string `json:"changes,omitempty"`
	Continuity string            `json:"continuity,omitempty"`
	Seconds    float64           `json:"seconds,omitempty"`
	ShotIDs    []string          `json:"shotIds,omitempty"`
	Product    *int              `json:"productSourceIndex,omitempty"`
	Persona    *int              `json:"personaSourceIndex,omitempty"`
}

func (s *Service) productionRemakeSource(ctx context.Context, a productionAction) (productionRemakeSource, error) {
	var src productionRemakeSource
	if a.State == nil || a.State.Request.Production == nil || a.ProductionID == "" || a.State.Request.Production.ID != a.ProductionID || a.UserID == "" || strings.HasPrefix(a.UserID, "t:") || a.Domain != "remake" {
		return src, Forbidden("复刻仅限当前个人工作区选定的来源")
	}
	req := a.State.Request
	if a.SourceIndex != nil {
		b, err := s.boundProfessionalSource(a.UserID, req, *a.SourceIndex, agenttool.RemakeGetAnalysis)
		if err != nil {
			return src, err
		}
		if (a.ObjectID != "" && a.ObjectID != b.source.ID) || (a.ProjectID != "" && a.ProjectID != b.source.ID && a.ProjectID != req.CanvasID) || b.source.VariantID != "" {
			return src, Forbidden("请绑定复刻方案本身，不能从单帧或成品推断原片授权")
		}
		row, err := s.mcpReadCreativeRecord(ctx, a.UserID, "remake", b.source.ID, 0)
		if err != nil {
			return src, err
		}
		var data mcpRemakeData
		if fmt.Sprint(row.Version) != b.version || json.Unmarshal(row.Data, &data) != nil ||
			(data.Type != "draft" && data.Type != "production") || !data.Draft.Plan.valid() ||
			data.PendingAnalysis != nil && data.PendingAnalysis.Version == row.Version {
			return src, creationConflict("复刻记录已变化或分析尚未完成")
		}
		src.record, src.draft, src.media, src.shotID = row, data.Draft, data.Draft.Source, b.source.SubID
		if src.media.Kind != src.draft.Plan.Kind || (src.shotID != "" && a.Action != "timeline") {
			return src, Forbidden("单镜授权仅可查看该镜，请选择整份复刻方案后再制作")
		}
		src.version = b.source.Version
	} else {
		if req.CanvasID == "" || !slices.Contains(req.ContextScope, "canvas") || !cloudAgentToolAllowed(req, agenttool.CanvasGetState) || a.ObjectID == "" || (a.ProjectID != "" && a.ProjectID != req.CanvasID) ||
			(req.TargetScope == nil && !slices.Contains(req.FocusNodeIDs, a.ObjectID)) {
			return src, Forbidden("请先选中参考视频或图片节点")
		}
		if err := validateAgentTargetRead(a.State, []string{a.ObjectID}); err != nil {
			return src, err
		}
		repo := s.repo.WithContext(ctx)
		project, err := repo.CanvasProjectForUser(a.UserID, req.CanvasID)
		if err != nil {
			return src, projectMemoryLookup(err)
		}
		if req.MemoryScope != "" && req.MemoryScope != cloudAgentMemoryScope(req, project) {
			return src, creationConflict("参考画布归属已经变化")
		}
		doc, err := creationDocument(project.PayloadJSON)
		if err != nil {
			return src, err
		}
		if err = checkAgentTarget(req.TargetScope, project, doc); err != nil {
			return src, err
		}
		nodes, err := creationObjects(doc["nodes"])
		if err != nil {
			return src, err
		}
		node := nodes[a.ObjectID]
		kind := stringField(node, "type")
		if kind != "video" && kind != "image" {
			return src, BadAuthRequest("参考节点必须是视频或图片")
		}
		ref, _, err := cloudAgentReference(repo, a.UserID, node)
		if err != nil {
			return src, err
		}
		src.media = mcpRemakeSource{Kind: kind, ResourceID: canvasResourceID(stringField(ref, "storageKey")), Name: firstNonEmpty(professionalText(stringField(node, "title")), "画布参考")}
		src.version = creationHash([]any{req.CanvasID, project.ProjectID, node})
	}
	if src.media.Kind != "video" && src.media.Kind != "image" {
		return src, BadAuthRequest("请选择视频或图片复刻来源")
	}
	r, err := s.remakeResource(ctx, a.UserID, src.media.ResourceID, src.media.Kind)
	if err != nil {
		return src, err
	}
	src.version = creationHash([]any{src.version, cloudAgentResourceSignature(r)})
	if a.Version != "" && a.Version != src.version && (src.record == nil || a.Version != fmt.Sprint(src.record.Version)) {
		return src, creationConflict("参考素材或原稿已变化，请刷新")
	}
	return src, nil
}

func (s *Service) productionRemake(ctx context.Context, a productionAction) (productionResult, error) {
	var result productionResult
	src, err := s.productionRemakeSource(ctx, a)
	if err != nil {
		return result, err
	}
	raw := string(a.Params)
	if raw == "" {
		raw = "{}"
	}
	if a.Mode == "read" {
		switch a.Action {
		case "source":
			if src.shotID != "" {
				return result, Forbidden("单镜授权只允许核对该镜时间轴")
			}
			if err := commerceParams(a, &struct{}{}); err != nil {
				return result, err
			}
			data := map[string]any{"kind": src.media.Kind, "resourceId": src.media.ResourceID, "name": professionalText(src.media.Name), "visualInspected": false}
			if src.record != nil {
				data["recordId"], data["recordVersion"] = src.record.ID, src.record.Version
			} else {
				data["canvasId"], data["nodeId"] = a.State.Request.CanvasID, a.ObjectID
			}
			return productionResult{Version: src.version, Data: data}, nil
		case "ocr":
			return s.productionImageEvidence(ctx, a, src)
		case "ocr_result":
			return s.productionOCRResult(ctx, a, src)
		}
	}
	if a.Action == "timeline" && a.Mode == "read" {
		var page productionRemakePage
		if err := decodeCloudAgentJSONObject(raw, &page); err != nil {
			return result, cloudAgentJSONArgumentError(err)
		}
		return s.productionRemakeTimeline(ctx, a, src, page)
	}
	if (a.Mode != "prepare" && a.Mode != "execute") || a.State.Request.PermissionMode == "read_only" {
		return result, Forbidden("当前权限不允许准备或执行复刻操作")
	}
	if a.Mode == "execute" {
		b := a.Binding
		if b == nil || b.AuthorizedMicrocredits != 0 || b.RunID != a.RunID || a.RunID == "" || b.ProjectID != a.ProjectID || b.ObjectID != a.ObjectID || a.OperationKey == "" || b.OperationKey != a.OperationKey || b.UserID != a.UserID ||
			b.ProductionID != a.ProductionID || b.Domain != a.Domain || b.Action != a.Action ||
			b.StepID != a.StepID || a.ApprovalID == "" || b.ApprovalID != a.ApprovalID {
			return result, Forbidden("复刻操作缺少本步骤的审批绑定")
		}
	}
	switch a.Action {
	case "ocr_save":
		return s.productionImageEvidence(ctx, a, src)
	case "canvas_draft":
		return s.productionCanvasRemake(ctx, a, src)
	case "extract":
		var options productionExtractOptions
		if err := decodeCloudAgentJSONObject(raw, &options); err != nil {
			return result, cloudAgentJSONArgumentError(err)
		}
		if src.media.Kind != "video" {
			return result, BadAuthRequest("拆镜仅用于视频")
		}
		x, err := s.productionExtractionFor(ctx, a, src, options)
		if err != nil {
			return result, err
		}
		if a.Mode == "execute" && a.Binding.NativeJobID != "" {
			return s.pollProductionRemake(ctx, a)
		}
		result.Version = x.version(src)
		if a.Mode == "prepare" {
			data := map[string]any{"name": professionalText(src.media.Name), "resourceId": src.media.ResourceID, "extractAudio": options.Audio, "modelCalls": 0, "requestedMode": "professional", "variant": x.key(), "effect": "5.1 专业拆镜与关键帧。仅运行环境不可用时回退并标明基础拆镜。"}
			if x.rendered != "" {
				data["renderedResourceId"] = x.rendered
				data["comparisonScope"] = "仅镜头数和时长"
			}
			result.Data = data
			return result, nil
		}
		if a.Binding.ObjectVersion != result.Version {
			return result, creationConflict("拆镜来源或提取参数已变化")
		}
		return s.startProductionExtraction(ctx, a, result.Version, src.media.ResourceID, x)
	case "adapt":
		var changes productionRemakeAdapt
		if err := decodeCloudAgentJSONObject(raw, &changes); err != nil {
			return result, cloudAgentJSONArgumentError(err)
		}
		return s.productionAdaptRemake(ctx, a, src, changes)
	default:
		return result, BadAuthRequest("不支持该复刻操作")
	}
}

func (s *Service) startProductionExtraction(ctx context.Context, a productionAction, version, resourceID string, x productionExtraction) (productionResult, error) {
	result := productionResult{Version: version}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	status, err := s.startRemakeMedia(a.UserID, resourceID, x.audio, x.variant != remakeVariant, x.rendered, func(job, old *model.RemakeMediaJob) (bool, error) {
		if job.Variant != x.key() || job.ResourceID != resourceID {
			return false, creationConflict("审批后视频版本发生变化")
		}
		// A crash before the first heartbeat must not start a second
		// extraction when the original owner resumes.
		next := *a.Binding
		var claimed bool
		commitErr := s.runnerRepo(a.State).WithContext(ctx).Transaction(func(tx *repository.Repository) error {
			if err := checkProductionRemakeGrant(tx, a); err != nil {
				return err
			}
			var claimErr error
			claimed, claimErr = tx.ClaimRemakeMedia(job, old)
			if claimErr != nil || !claimed {
				return claimErr
			}
			next.NativeJobID = job.ID
			return tx.SaveAgentProductionBinding(&next, next.Revision)
		})
		if commitErr == nil && claimed {
			*a.Binding = next
		}
		return claimed, commitErr
	})
	if err != nil {
		return result, err
	}
	job, err := s.repo.WithContext(ctx).RemakeMediaByID(a.UserID, status.ID)
	if err != nil {
		return result, projectMemoryLookup(err)
	}
	if job.ResourceID != resourceID {
		return result, creationConflict("拆镜任务的原片已变化")
	}
	status, err = s.productionMediaStatus(job, x)
	if err != nil {
		return result, err
	}
	result, err = productionRemakeJob(status, result.Version, resourceID)
	if err != nil || a.Binding.NativeJobID != "" {
		return result, err
	}
	// A cache hit never invokes the claim callback. Pin the shared
	// job in this grant without taking ownership of other subscribers.
	next := *a.Binding
	err = s.runnerRepo(a.State).WithContext(ctx).Transaction(func(tx *repository.Repository) error {
		if err := checkProductionRemakeGrant(tx, a); err != nil {
			return err
		}
		live, err := tx.RemakeMediaByID(a.UserID, status.ID)
		if err != nil {
			return err
		}
		if live.ResourceID != resourceID || live.Variant != x.key() || live.ResultJSON != job.ResultJSON || live.Status != job.Status || (live.Status != "running" && live.Status != "completed") {
			return creationConflict("原拆镜作业已停止或被替换")
		}
		next.NativeJobID = status.ID
		return saveRemakeReceipt(tx, &next, result)
	})
	if err != nil {
		return productionResult{}, creationError(err)
	}
	*a.Binding = next
	return result, nil
}

func (s *Service) pollProductionRemake(ctx context.Context, a productionAction) (productionResult, error) {
	b := a.Binding
	if b == nil || b.NativeJobID == "" || b.UserID != a.UserID || b.Domain != "remake" || b.Action != "extract" || b.ProductionID != a.ProductionID {
		return productionResult{}, Forbidden("请查询本步骤已绑定的拆镜任务")
	}
	if a.State == nil {
		run, err := s.repo.WithContext(ctx).CloudAgent(a.UserID, b.RunID)
		if err != nil {
			return productionResult{}, err
		}
		st, err := cloudAgentDecode(run)
		if err != nil {
			return productionResult{}, err
		}
		a.State = &st
	}
	src, err := s.productionRemakeSource(ctx, a)
	if err != nil {
		return productionResult{}, err
	}
	job, err := s.repo.WithContext(ctx).RemakeMediaByID(a.UserID, b.NativeJobID)
	if err != nil {
		return productionResult{}, projectMemoryLookup(err)
	}
	var options productionExtractOptions
	if err := commerceParams(a, &options); err != nil {
		return productionResult{}, err
	}
	x, err := s.productionExtractionFor(ctx, a, src, options)
	if err != nil {
		return productionResult{}, err
	}
	if x.rendered == "" && (job.Variant == remakeVariant || job.Variant == remakeVariant+"-audio") {
		x.variant = remakeVariant
	}
	if job.ResourceID != src.media.ResourceID || x.version(src) != b.ObjectVersion {
		return productionResult{}, creationConflict("原视频或拆镜版本已变化")
	}
	status, err := s.productionMediaStatus(job, x)
	if err != nil {
		return productionResult{}, err
	}
	return productionRemakeJob(status, b.ObjectVersion, src.media.ResourceID)
}

func productionRemakeJob(status *RemakeMediaStatus, version, resourceID string) (productionResult, error) {
	result := productionResult{NativeJobID: status.ID, Version: version}
	data := map[string]any{"mediaId": status.ID, "stage": status.Stage, "status": status.Status, "resourceId": resourceID}
	result.Data = data
	switch status.Status {
	case "running":
		result.Pending = true
	case "completed":
		if err := validateRemakeVideo(&mcpRemakeDraft{Source: mcpRemakeSource{ResourceID: resourceID}, Evidence: status.Result}); err != nil {
			return result, err
		}
		result.ReceiptRef = status.ID
		describeProductionMedia(data, status.Result)
		data["durationMs"], data["shots"], data["evidence"] = status.Result.DurationMs, len(status.Result.Shots), "timestamps_and_frames"
	default:
		return result, creationConflict(firstNonEmpty(status.Stage, "拆镜未完成，请先检查原任务"))
	}
	return result, nil
}

func (s *Service) productionRemakeTimeline(ctx context.Context, a productionAction, src productionRemakeSource, page productionRemakePage) (productionResult, error) {
	data := map[string]any{"kind": src.media.Kind, "version": src.version, "evidence": "metadata", "visualInspected": false}
	result := productionResult{Version: src.version, Data: data}
	if page.Offset < 0 || page.Limit < 0 || page.Limit > 20 {
		return result, BadAuthRequest("时间轴每页最多 20 镜，偏移量不能为负")
	}
	if page.Limit == 0 {
		page.Limit = 8
	}
	if src.media.Kind != "video" {
		return result, BadAuthRequest("时间轴只适用于视频")
	}
	status, err := s.productionRemakeManifest(ctx, a, src, page.MediaID, productionExtractOptions{productionComparison: page.productionComparison, Audio: page.Audio})
	if err != nil {
		return result, err
	}
	if status == nil {
		data["status"] = "not_analyzed"
		data["nextAction"] = "extract"
		return result, nil
	}
	data["status"], data["stage"], data["mediaId"] = status.Status, status.Stage, status.ID
	if status.Status != "completed" {
		return result, nil
	}
	ev := status.Result
	if src.shotID == "" {
		describeProductionMedia(data, ev)
		data["resourceId"] = src.media.ResourceID
	}
	// Only describe a saved plan on an unambiguous exact interval match.
	// Camera and rhythm labels are editable descriptions, not CPU observations.
	descriptions := make(map[[2]int64]*mcpRemakeShot)
	for i := range src.draft.Plan.Shots {
		shot := &src.draft.Plan.Shots[i]
		if src.shotID != "" && src.shotID != shot.ID {
			continue
		}
		key := [2]int64{shot.StartMs, shot.EndMs}
		if _, duplicate := descriptions[key]; duplicate {
			descriptions[key] = nil
		} else {
			descriptions[key] = shot
		}
	}
	cuts := ev.Shots
	if src.shotID != "" {
		cuts = nil
		for _, cut := range ev.Shots {
			if descriptions[[2]int64{cut.StartMs, cut.EndMs}] != nil {
				cuts = append(cuts, cut)
			}
		}
		if len(cuts) != 1 {
			return result, creationConflict("所选镜头无法匹配当前拆镜清单")
		}
	} else {
		data["durationMs"] = ev.DurationMs
	}
	if page.Offset >= len(cuts) {
		return result, BadAuthRequest("时间轴已到末尾，请检查页码")
	}
	end := min(page.Offset+page.Limit, len(cuts))
	rows := make([]map[string]any, 0, end-page.Offset)
	for _, cut := range cuts[page.Offset:end] {
		row := map[string]any{"index": cut.Index, "startMs": cut.StartMs, "endMs": cut.EndMs, "durationMs": cut.EndMs - cut.StartMs,
			"first": cut.First, "middle": cut.Middle, "last": cut.Last}
		if e := ev.Enhancement; e != nil && e.ActualMode == "professional" {
			row["observation"] = e.Shots[cut.Index-1]
		}
		if shot := descriptions[[2]int64{cut.StartMs, cut.EndMs}]; shot != nil {
			row["shotId"] = shot.ID
			row["savedPlan"] = map[string]any{"motion": professionalText(shot.Motion), "rhythm": professionalText(shot.Rhythm),
				"scene": professionalText(shot.Scene), "uncertainty": professionalText(shot.Uncertainty), "plannedMs": shot.duration()}
		} else {
			row["shotId"] = fmt.Sprintf("cut-%d", cut.Index)
		}
		rows = append(rows, row)
	}
	data["shots"], data["total"], data["evidence"] = rows, len(cuts), "timestamps_and_frames"
	if end < len(cuts) {
		data["nextOffset"] = end
	}
	return result, nil
}

type productionRemakeDraftPlan struct {
	plan    mcpRemakeWorkPlan
	records map[string]int64
	product professionalBinding
	persona professionalBinding
	mediaID string
}

// Produce a separate, editable native record. An optional subset remains in
// original time order, with timing changes limited to planned durations.
func (s *Service) productionAdaptRemake(ctx context.Context, a productionAction, src productionRemakeSource, p productionRemakeAdapt) (productionResult, error) {
	var result productionResult
	p.Name = strings.TrimSpace(p.Name)
	if p.Name == "" || utf8.RuneCountInString(p.Name) > 120 || p.Seconds < 0 || p.Seconds > 600 || len(p.ShotIDs) > 20 || utf8.RuneCountInString(p.Continuity) > 1000 ||
		mcpRecordPrivate([]any{p.Name, p.Continuity}) {
		return result, BadAuthRequest("请核对新稿名称、目标时长、连续性和所选镜号")
	}
	plan := productionRemakeDraftPlan{records: map[string]int64{}}
	var evidence *RemakeMediaAnalysis
	if src.media.Kind == "video" {
		status, err := s.productionRemakeManifest(ctx, a, src, p.MediaID, productionExtractOptions{productionComparison: p.productionComparison})
		if err != nil {
			return result, err
		}
		if status == nil || status.Status != "completed" {
			return result, creationConflict("请先完成所选视频的拆镜")
		}
		plan.mediaID = status.ID
		evidence = status.Result
	} else if p.CompareSourceIndex != nil || p.CompareObjectID != "" || p.MediaID != "" || len(p.ShotIDs) > 0 || p.Seconds > 0 {
		return result, BadAuthRequest("图片改编不接受视频的时间或镜头参数")
	}
	if src.record == nil {
		draft, err := s.startRemakeDraft(ctx, a.UserID, map[string]any{"name": src.media.Name, "kind": src.media.Kind, "resourceId": src.media.ResourceID, "mediaId": plan.mediaID})
		if err != nil {
			return result, err
		}
		plan.plan.data = draft
	} else {
		if !src.draft.Original.valid() || src.draft.Original.Kind != src.media.Kind {
			return result, creationConflict("原片分析稿缺失或已损坏")
		}
		plan.records[src.record.ID] = src.record.Version
		plan.plan.data = &mcpRemakeData{Type: "draft", Draft: src.draft}
	}
	draft := &plan.plan.data.Draft
	// A first import shares its source slice between Original and Plan.
	// Changes to prompts or durations must never change original evidence.
	draft.Plan.Shots = slices.Clone(draft.Plan.Shots)
	if len(p.ShotIDs) > 0 {
		keep := map[string]bool{}
		for _, id := range p.ShotIDs {
			if id == "" || keep[id] {
				return result, BadAuthRequest("请选择不重复的有效镜头")
			}
			keep[id] = true
		}
		draft.Plan.Shots = slices.DeleteFunc(draft.Plan.Shots, func(shot mcpRemakeShot) bool { return !keep[shot.ID] })
		if len(draft.Plan.Shots) != len(keep) {
			return result, creationConflict("镜头已删除或版本不匹配")
		}
	}
	if src.media.Kind == "video" {
		draft.Evidence = evidence
		byTime := map[[2]int64]RemakeMediaShot{}
		for _, cut := range evidence.Shots {
			byTime[[2]int64{cut.StartMs, cut.EndMs}] = cut
		}
		for _, shots := range [][]mcpRemakeShot{draft.Plan.Shots, draft.Original.Shots} {
			for i, shot := range shots {
				cut, ok := byTime[[2]int64{shot.StartMs, shot.EndMs}]
				if !ok || shot.FirstResourceID != "" && shot.FirstResourceID != cut.First.ResourceID ||
					shot.MiddleResourceID != "" && shot.MiddleResourceID != cut.Middle.ResourceID ||
					shot.LastResourceID != "" && shot.LastResourceID != cut.Last.ResourceID {
					return result, creationConflict("分镜与原片证据不符，请在复刻工作台核对")
				}
				shots[i].FirstResourceID, shots[i].MiddleResourceID, shots[i].LastResourceID = cut.First.ResourceID, cut.Middle.ResourceID, cut.Last.ResourceID
			}
		}
	}
	changes := map[string]any{}
	for k, v := range p.Changes {
		if !slices.Contains([]string{"subject", "product", "scene", "style", "composition", "copy"}, k) || strings.TrimSpace(v) == "" || utf8.RuneCountInString(v) > 2000 || mcpRecordPrivate(v) {
			return result, BadAuthRequest("请核对替换字段和内容")
		}
		changes[k] = map[string]any{"to": v}
	}
	refs := map[string]any{}
	if p.Product != nil {
		product, err := s.boundProfessionalSource(a.UserID, a.State.Request, *p.Product, agenttool.EcommerceGetProduct)
		if err != nil {
			return result, err
		}
		if product.source.ResourceID == "" || product.source.VariantID != "" && !product.detail.Adopted {
			return result, creationConflict("请绑定已确认的商品实拍图、款式图或正式采用的成品")
		}
		plan.product = product
		refs["productResourceId"] = product.source.ResourceID
	}
	if p.Persona != nil {
		person, err := s.boundProfessionalSource(a.UserID, a.State.Request, *p.Persona, agenttool.PersonaGetProfile)
		if err != nil {
			return result, err
		}
		row, err := s.mcpReadCreativeRecord(ctx, a.UserID, "persona", person.source.ID, 0)
		if err != nil {
			return result, err
		}
		if fmt.Sprint(row.Version) != person.version || person.source.ResourceID == "" {
			return result, creationConflict("数字人版本已变化或缺少造型图")
		}
		// A visual handoff uses only the selected portrait. It cannot inherit
		// voice credentials, unselected angles or an earlier speaker's consent.
		draft.Persona, err = productionRemakePortrait(row, person.source)
		if err != nil {
			return result, err
		}
		delete(draft.Replacements, "subjectResourceId")
		plan.persona = person
		plan.records[row.ID] = row.Version
		if changes["subject"] == nil {
			changes["subject"] = map[string]any{"to": "已选数字人造型：" + row.Name}
		}
	} else if draft.Persona != nil || draft.Replacements["subjectResourceId"] != "" {
		return result, Forbidden("原稿含人物，请先绑定已获授权的数字人造型")
	}
	args := map[string]any{"name": p.Name, "replacements": refs, "changes": changes, "seconds": p.Seconds, "continuity": p.Continuity}
	if err := s.adaptRemakeDraft(ctx, a.UserID, draft, args); err != nil {
		return result, err
	}
	if err := s.prepareRemakeRecord(ctx, a.UserID, &plan.plan, args); err != nil {
		return result, err
	}
	result.Version = creationHash([]any{src.version, plan.mediaID, plan.plan.fingerprint("remake_adapt", args), plan.product.source, plan.persona.source})
	data := map[string]any{"name": p.Name, "shots": len(draft.Plan.Shots), "newDraft": true, "modelCalls": 0, "changes": p.Changes, "sourceResourceId": src.media.ResourceID,
		"seconds": p.Seconds, "shotIds": p.ShotIDs, "continuity": p.Continuity}
	if evidence != nil {
		data["mediaId"] = plan.mediaID
		describeProductionMedia(data, evidence)
	}
	if p.Product != nil {
		data["product"] = plan.product.summary(*p.Product)
	}
	if p.Persona != nil {
		data["portrait"] = plan.persona.summary(*p.Persona)
	}
	result.Data = data
	if a.Mode == "prepare" {
		return result, nil
	}
	if a.Binding.ObjectVersion != result.Version {
		return result, creationConflict("授权后的原片、商品、人物或改编内容已变化")
	}
	saved, err := s.persistProductionRemake(ctx, a, src, &plan)
	if err != nil {
		return productionResult{}, err
	}
	data["recordId"], data["version"], data["type"] = saved.ID, saved.Version, "draft"
	result.ReceiptRef = saved.ID
	return result, nil
}

// Project the selected look into the native visual profile. Requiring a
// separate voice binding prevents appearance approval from approving audio.
func productionRemakePortrait(row *CreativeRecordOutput, selected AgentMemorySource) (map[string]any, error) {
	var person mcpPersona
	if json.Unmarshal(row.Data, &person.mcpPersonaData) != nil || selected.ResourceID == "" {
		return nil, BadAuthRequest("请重新选择数字人造型")
	}
	for _, look := range person.Outfits {
		if selected.SubID != "" && look.ID != selected.SubID || selected.SubID == "" && look.ImageID != person.ImageID {
			continue
		}
		if person.IdentityLocked && look.ImageID != person.ImageID {
			return nil, creationConflict("数字人已锁定主造型，请先核对身份")
		}
		look.ImageID = selected.ResourceID
		look.FrontID, look.SideID, look.BackID, look.UseAngles = "", "", "", false
		portrait := mcpPersona{ID: row.ID, Version: row.Version, Name: row.Name, mcpPersonaData: mcpPersonaData{
			Source: person.Source, Consent: person.Consent, IdentityLocked: person.IdentityLocked,
			CharacterID: person.CharacterID, CharacterVersionID: person.CharacterVersionID,
			Identity: person.Identity, Appearance: person.Appearance, Performance: person.Performance,
			Camera: person.Camera, Background: person.Background, LockBackground: person.LockBackground,
			Outfits: []mcpPersonaOutfit{look}, ImageID: selected.ResourceID, Speed: "1",
		}}
		encoded, err := json.Marshal(portrait)
		if err != nil {
			return nil, err
		}
		var out map[string]any
		if err = json.Unmarshal(encoded, &out); err != nil {
			return nil, err
		}
		out["version"] = row.Version
		return out, validateCreativePersona(out)
	}
	return nil, creationConflict("当前档案中没有已选的数字人造型")
}

func (s *Service) persistProductionRemake(ctx context.Context, a productionAction, src productionRemakeSource, plan *productionRemakeDraftPlan) (*CreativeRecordOutput, error) {
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	next := *a.Binding
	var saved *CreativeRecordOutput
	err = s.runnerRepo(a.State).WithContext(ctx).Transaction(func(tx *repository.Repository) error {
		if err := checkProductionRemakeGrant(tx, a); err != nil {
			return err
		}
		if err := tx.LockCreativeOwner(a.UserID); err != nil {
			return err
		}
		for id, version := range plan.records {
			row, err := tx.CreativeRecordForUpdate(a.UserID, id)
			if err != nil {
				return err
			}
			if row.Version != version {
				return creationConflict("复刻或人物档案已改变，请重新确认")
			}
		}
		if src.record == nil {
			if err := tx.LockCanvasMutation(a.UserID, a.State.Request.CanvasID); err != nil {
				return err
			}
			project, err := tx.CanvasProjectForUser(a.UserID, a.State.Request.CanvasID)
			if err != nil {
				return err
			}
			doc, err := creationDocument(project.PayloadJSON)
			if err != nil {
				return err
			}
			if err := checkAgentTarget(a.State.Request.TargetScope, project, doc); err != nil {
				return err
			}
			nodes, err := creationObjects(doc["nodes"])
			if err != nil {
				return err
			}
			r, err := tx.ResourceForUser(a.UserID, src.media.ResourceID)
			if err != nil {
				return err
			}
			if creationHash([]any{creationHash([]any{project.ID, project.ProjectID, nodes[a.ObjectID]}), cloudAgentResourceSignature(r)}) != src.version {
				return creationConflict("参考节点已更改，请重新核对")
			}
		}
		if plan.product.source.ID != "" {
			project, err := tx.EcommerceProject(a.UserID, plan.product.source.ID)
			if err != nil {
				return err
			}
			if fmt.Sprint(project.Revision) != plan.product.version {
				return creationConflict("商品版本已变化")
			}
		}
		if plan.mediaID != "" {
			if err := checkProductionManifest(tx, a.UserID, plan.mediaID, plan.plan.data.Draft.Evidence); err != nil {
				return err
			}
		}
		saved, err = saveCreativeRecordTx(tx, a.UserID, "", plan.plan.record, policy)
		if err != nil {
			return err
		}
		hash, err := mcpCreativeResourceSnapshot(tx, a.UserID, plan.plan.resourceIDs)
		if err != nil {
			return err
		}
		if hash != plan.plan.references {
			return creationConflict("素材版本已变化")
		}
		// Saving the native record and pinning the receipt must be atomic.
		receipt := productionResult{ReceiptRef: saved.ID, Version: next.ObjectVersion, Data: map[string]any{
			"recordId": saved.ID, "version": saved.Version, "type": "draft", "name": saved.Name, "shots": len(plan.plan.data.Draft.Plan.Shots),
		}}
		return saveRemakeReceipt(tx, &next, receipt)
	})
	if err != nil {
		return nil, creationError(err)
	}
	*a.Binding = next
	return saved, nil
}

func saveRemakeReceipt(tx *repository.Repository, b *model.AgentProductionBinding, result productionResult) error {
	payload, err := decodeProductionPayload(b)
	if err != nil {
		return err
	}
	payload.Result = result
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	b.ReceiptRef, b.PayloadJSON = result.ReceiptRef, string(raw)
	return tx.SaveAgentProductionBinding(b, b.Revision)
}

func checkProductionRemakeGrant(tx *repository.Repository, a productionAction) error {
	if err := tx.CheckCloudAgentRunner(a.UserID, a.RunID); err != nil {
		return err
	}
	head, err := tx.AgentProduction(a.UserID, a.ProductionID, true)
	if err != nil {
		return err
	}
	if head.PauseRequested || head.StopRequested {
		return creationConflict("当前制作已暂停或停止")
	}
	b, err := tx.AgentProductionBinding(a.UserID, a.OperationKey)
	if err != nil {
		return err
	}
	if b.Revision != a.Binding.Revision || !sameProductionGrant(b, a.Binding) || b.ApprovalID != a.ApprovalID || b.ReceiptRef != "" || b.NativeJobID != "" {
		return creationConflict("复刻步骤已执行或原始授权已变化")
	}
	payload, err := decodeProductionPayload(b)
	if err != nil || payload.AuthorizationRevision != head.AuthorizationRevision || !jsonValuesEqual(payload.Action, a) || payload.Failure != "" || !jsonValuesEqual(payload.Result, productionResult{}) {
		return creationConflict("原复刻计划、授权或回执已变化")
	}
	return verifyProductionGrant(tx, b)
}
