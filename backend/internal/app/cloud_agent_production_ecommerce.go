package app

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/workbench"
)

// The director selects existing business objects. It cannot inject a provider
// payload, arbitrary image list, task ID, quote, approval flag or price.
type commerceProductionSource struct {
	project  *model.EcommerceProject
	draft    EcommerceDraft
	plan     model.EcommercePlan
	selected AgentMemorySource
}

func commerceParams(a productionAction, dst any) error {
	raw := string(a.Params)
	if len(raw) == 0 {
		raw = "{}"
	}
	if len(raw) > 64<<10 {
		return BadAuthRequest("商品操作参数过长，请分批处理")
	}
	if err := decodeCloudAgentJSONObject(raw, dst); err != nil {
		return cloudAgentJSONArgumentError(err)
	}
	return nil
}
func (s *Service) commerceProductionSource(a productionAction) (commerceProductionSource, error) {
	var c commerceProductionSource
	if a.Domain != "ecommerce" || a.State == nil || a.SourceIndex == nil || a.UserID == "" || a.ProjectID == "" {
		return c, Forbidden("请先选择本轮授权的商品项目")
	}
	b, err := s.boundProfessionalSource(a.UserID, a.State.Request, *a.SourceIndex, agenttool.EcommerceGetProduct)
	if err != nil {
		return c, err
	}
	c.selected = b.source
	if c.selected.ID != a.ProjectID {
		// Language/SKU plans are separate native projects. Following a derived
		// target is only allowed under its original immutable product revision.
		target, e := s.repo.EcommercePlanningTarget(a.UserID, a.ProjectID)
		if e != nil || target == nil || target.SourceProjectID != c.selected.ID || fmt.Sprint(target.SourceRevision) != b.version {
			return c, Forbidden("派生策划与当前商品版本不一致")
		}
	}
	c.project, err = s.repo.EcommerceProject(a.UserID, a.ProjectID)
	if err != nil {
		return c, wrapEcommerceNotFound(err)
	}
	if c.selected.ID == a.ProjectID && fmt.Sprint(c.project.Revision) != b.version {
		return c, creationConflict("商品已变化，请重新选择")
	}
	if json.Unmarshal([]byte(c.project.DraftJSON), &c.draft) != nil || (c.project.PlanJSON != "" && json.Unmarshal([]byte(c.project.PlanJSON), &c.plan) != nil) {
		return c, BadAuthRequest("商品方案不可读取")
	}
	if c.selected.SubID != "" && !slices.ContainsFunc(c.draft.Skus, func(v EcommerceSku) bool { return v.ID == c.selected.SubID }) {
		return c, Forbidden("该项目未绑定所选款式")
	}
	return c, nil
}
func (c commerceProductionSource) allows(image model.EcommercePlanTask) bool {
	return (c.selected.SubID == "" || c.selected.SubID == image.SkuID) && (c.selected.VariantID == "" || c.selected.VariantID == image.ID)
}
func (c commerceProductionSource) fingerprint(a productionAction, fields ...any) string {
	return creationHash([]any{"commerce-director-v1", a.UserID, a.ProductionID, a.OperationKey, a.Action, a.ProjectID, a.ObjectID, c.project.Revision, c.project.ActiveRoundID, c.selected.Version, a.Params, fields})
}
func commerceOrderKey(a productionAction) string {
	return "director-" + creationHash([]any{"commerce", a.UserID, a.ProductionID, a.OperationKey, a.Action})
}

func (s *Service) productionEcommerce(ctx context.Context, a productionAction) (productionResult, error) {
	var out productionResult
	if err := ctx.Err(); err != nil {
		return out, err
	}
	if a.Mode != "read" && a.Mode != "prepare" && a.Mode != "execute" {
		return out, BadAuthRequest("不支持的商品操作")
	}
	if a.Mode != "read" && (a.OperationKey == "" || a.ProductionID == "" || a.RunID == "" || a.Mode == "execute" && (a.Binding == nil || a.ApprovalID == "")) {
		return out, Forbidden("缺少制作任务及审批依据")
	}
	c, err := s.commerceProductionSource(a)
	if err != nil {
		return out, err
	}
	if a.Mode == "read" {
		switch a.Action {
		case "product":
			var args struct {
				Offset int `json:"offset,omitempty"`
			}
			if err = commerceParams(a, &args); err != nil {
				return out, err
			}
			if args.Offset < 0 || args.Offset > len(c.plan.Images) {
				return out, BadAuthRequest("请核对商品图位范围")
			}
			slots := []map[string]any{}
			i := args.Offset
			for ; i < len(c.plan.Images) && len(slots) < 20; i++ {
				im := c.plan.Images[i]
				if !c.allows(im) {
					continue
				}
				slots = append(slots, map[string]any{"imageId": im.ID, "skuId": im.SkuID, "language": im.Language, "goal": professionalText(im.Goal), "taskId": im.TaskID, "reused": im.Reused})
			}
			var skus []map[string]any
			for _, v := range c.draft.Skus {
				if c.selected.SubID != "" && v.ID != c.selected.SubID {
					continue
				}
				if len(skus) >= 100 {
					break
				}
				skus = append(skus, map[string]any{"skuId": v.ID, "name": professionalText(v.Name), "color": professionalText(v.Color), "spec": professionalText(v.Spec), "imageId": v.ResourceID, "packaging": professionalText(v.Packaging), "claims": professionalText(v.Claims)})
			}
			out.Data = map[string]any{"evidence": "metadata", "product": professionalText(c.draft.ProductName), "claims": professionalText(c.draft.Claims), "language": c.draft.Language, "revision": c.project.Revision, "roundId": c.project.ActiveRoundID, "skus": skus, "items": slots, "nextOffset": i, "more": i < len(c.plan.Images), "needsFactReview": len(c.plan.UncertainFacts) != 0}
			out.Version = fmt.Sprint(c.project.Revision)
			return out, nil
		case "script":
			if err := s.RequireFeature(FeatureEcommerceVideo); err != nil {
				return out, err
			}
			v, e := s.EcommerceMCPScript(a.UserID, a.ProjectID)
			if e != nil {
				return out, e
			}
			out.Version = v.SharedAt
			out.Data = map[string]any{"sharedAt": v.SharedAt, "shots": v.Shots[:min(20, len(v.Shots))], "total": len(v.Shots), "scope": "synced_text_only"}
			return out, nil
		case "batch_status", "queue_status":
			return s.commerceJobStatus(a, a.ObjectID)
		case "sku_frame":
			return s.productionSKUFrame(ctx, a, c)
		case "video_status":
			return s.commerceFilmReview(ctx, a, c)
		default:
			return out, BadAuthRequest("请选择商品、分镜或原业务任务查询")
		}
	}
	switch a.Action {
	case "planning", "images":
		if a.Mode == "execute" {
			return s.startCommerceJob(ctx, a, c)
		}
		if a.Action == "planning" {
			return s.quoteCommercePlans(ctx, a, c)
		}
		if e := s.commerceProductionLimit(ctx, a.UserID, "ecommerce-batch-quote"); e != nil {
			return out, e
		}
		return s.quoteCommerceImages(a, c)
	case "queue_control", "batch_control":
		return s.controlCommerceJob(ctx, a, c)
	case "script_save":
		var req EcommerceMCPScriptRequest
		if err := commerceParams(a, &req); err != nil {
			return out, err
		}
		if len(req.Shots) == 0 || len(req.Shots) > 100 || mcpRecordPrivate(req.Shots) {
			return out, BadAuthRequest("请提供有效的商品分镜，不得包含链接或凭据")
		}
		if err := s.RequireFeature(FeatureEcommerceVideo); err != nil {
			return out, err
		}
		v, e := s.EcommerceMCPScript(a.UserID, a.ProjectID)
		if e != nil {
			return out, e
		}
		if req.ExpectedSharedAt != v.SharedAt && !(a.Mode == "execute" && slices.Equal(v.Shots, req.Shots)) {
			return out, creationConflict("已同步分镜已变化")
		}
		out.Version = c.fingerprint(a, req.ExpectedSharedAt)
		out.Data = map[string]any{"scope": "synced_text_only", "shots": len(req.Shots), "previous": len(v.Shots), "sharedAt": v.SharedAt}
		if a.Mode == "prepare" {
			return out, nil
		}
		if err = validateProductionReworkBinding(a, out.Version, 0); err != nil {
			return out, err
		}
		v, e = s.updateEcommerceMCPScript(a.UserID, a.ProjectID, req, c.guard(ctx, a))
		if e != nil {
			return out, e
		}
		saved, e := s.EcommerceMCPScript(a.UserID, a.ProjectID)
		if e != nil {
			return out, e
		}
		if saved.SharedAt != v.SharedAt || !slices.Equal(saved.Shots, req.Shots) {
			return out, creationConflict("分镜回读与批准内容不符")
		}
		out.ReceiptRef = saved.SharedAt
		out.Data = map[string]any{"scope": "synced_text_only", "shots": len(saved.Shots), "sharedAt": saved.SharedAt}
		return out, nil
	case "adopt":
		return s.commerceAdoption(ctx, a, c)
	case "video_evidence":
		return s.commerceFilmEvidence(ctx, a, c)
	case "video_quality":
		return s.commerceFilmReview(ctx, a, c)
	default:
		return out, BadAuthRequest("未知的电商制作步骤")
	}
}

// Use the same per-user rate buckets as the native workbench HTTP routes.
// The worker still takes the task-creation limit for each actual dispatch.
func (s *Service) commerceProductionLimit(ctx context.Context, userID string, buckets ...string) error {
	policy, e := s.RuntimePolicy()
	if e != nil {
		return e
	}
	for _, bucket := range buckets {
		if e = ctx.Err(); e != nil {
			return e
		}
		ok, e := s.AllowRequest(ctx, bucket+":"+userID, policy.Request.TaskCreatePerMinute, time.Minute)
		if e != nil {
			return e
		}
		if !ok {
			return RateLimited("电商操作达到每分钟请求上限，请稍后重试")
		}
	}
	return nil
}

func (s *Service) commercePlanRequest(p *model.EcommerceProject, stage string) (CreateTaskRequest, error) {
	cfg, err := s.EcommerceAgentSetting()
	if err != nil {
		return CreateTaskRequest{}, err
	}
	ref := cfg.planningRef()
	config := map[string]any{}
	if ref.LogicalModelID == "" {
		if ref.ChannelID == "" || ref.ChannelModelID == "" || ref.ModelKey == "" {
			return CreateTaskRequest{}, BadAuthRequest("请先在电商工作台配置可用的策划模型")
		}
		config["channelId"], config["channelModelKey"], config["model"] = ref.ChannelID, ref.ModelKey, ref.ModelKey
	}
	return CreateTaskRequest{Type: "canvas_text", Operation: "text", LogicalModelID: ref.LogicalModelID, Model: ref.ModelKey, Provider: "managed", ProjectID: p.ID, Input: map[string]any{"mode": "text", "metadata": map[string]any{"source": "ecommerce-agent", "stage": stage, "ecommerceProjectId": p.ID}, "config": config}}, nil
}

type commercePlanVariant struct {
	SKU         string `json:"skuId,omitempty"`
	Language    string `json:"language"`
	Count       int    `json:"count"`
	ImageType   string `json:"imageType,omitempty"`
	RetryTaskID string `json:"retryTaskId,omitempty"`
}

func (c commerceProductionSource) variant(v commercePlanVariant) (EcommerceDraft, error) {
	d := c.draft
	d.ImageType = firstNonEmpty(v.ImageType, "main")
	d.Language = strings.TrimSpace(v.Language)
	d.Count = v.Count
	d.PlanningTaskID, d.DirectionsTaskID, d.ReferenceMode, d.LayoutReferenceID, d.CreativeRecommendationID, d.CreativeDirectionID = "", "", "product", "", "", ""
	d.ProductionGroups, d.LayoutReferences, d.TypeOptions, d.CloneOptions, d.Skus, d.References = nil, nil, nil, nil, nil, nil
	if d.Language == "" || d.Count < 1 || d.Count > ecommerceMaxImageCount || c.selected.VariantID != "" || c.selected.SubID != "" && c.selected.SubID != v.SKU {
		return d, BadAuthRequest("请核对商品来源、语言、款式和张数")
	}
	var chosen string
	if v.SKU != "" {
		if v.ImageType != "" && v.ImageType != "sku" {
			return d, BadAuthRequest("指定款式需选择 SKU 图")
		}
		d.ImageType = "sku"
		for _, sku := range c.draft.Skus {
			if sku.ID != v.SKU {
				continue
			}
			if len(d.Skus) > 0 || sku.ResourceID == "" {
				return d, BadAuthRequest("款式编号重复或缺少专图")
			}
			sku.Count = v.Count
			d.Skus = []EcommerceSku{sku}
			chosen = sku.ResourceID
		}
		if chosen == "" || !ecommerceDraftHasReference(c.draft.References, "sku", chosen) {
			return d, BadAuthRequest("无法核对 SKU 及专图")
		}
	}
	for _, ref := range c.draft.References {
		if !isEcommerceLayoutRole(ref.Role) && (ref.Role != "sku" || chosen != "" && ref.ResourceID == chosen) {
			d.References = append(d.References, ref)
		}
	}
	return ecommercePlanningVariant(c.draft, d)
}
func (s *Service) quoteCommercePlans(ctx context.Context, a productionAction, c commerceProductionSource) (productionResult, error) {
	var out productionResult
	var args struct {
		Variants []commercePlanVariant `json:"variants"`
	}
	if e := commerceParams(a, &args); e != nil {
		return out, e
	}
	if len(args.Variants) < 1 || len(args.Variants) > 20 || a.ProjectID != c.selected.ID {
		return out, BadAuthRequest("每批请选择原商品的 1–20 组款式和语言")
	}
	var limit int64
	req := EcommerceQueueRequest{Kind: "planning", Name: "商品策划 · " + truncateRunes(c.draft.ProductName, 80), IdempotencyKey: commerceOrderKey(a), MaxChargeMicrocredits: &limit}
	drafts := make([]EcommerceDraft, len(args.Variants))
	seen := map[string]bool{}
	for i, v := range args.Variants {
		d, e := c.variant(v)
		if e != nil {
			return out, e
		}
		k := creationHash(d)
		if seen[k] {
			return out, BadAuthRequest("重复的款式语言组合")
		}
		drafts[i], seen[k] = d, true
	}
	if e := s.commerceProductionLimit(ctx, a.UserID, "ecommerce-queue"); e != nil {
		return out, e
	}
	// 只传制作目标，不把对话、其他项目或工具上下文带入各款的策划任务。
	prompt := "按已保存商品事实、指定款式、交付语言和张数生成商品图方案。"
	if intent := a.State.Request.Production; intent != nil {
		if goal := agentMemoryRecallText(intent.Goal, 2000); goal != "" && !mcpRecordPrivate(goal) {
			prompt += "\n用户制作目标（仅作创作需求，商品、款式和交付范围以本次已选资料为准）：" + strings.ReplaceAll(goal, "@[tool:", "&#64;[tool:")
		}
	}
	for i, d := range drafts {
		if e := s.commerceProductionLimit(ctx, a.UserID, "ecommerce-target", "ecommerce-planning-quote"); e != nil {
			return out, e
		}
		if e := ctx.Err(); e != nil {
			return out, e
		}
		target, e := s.ClaimEcommercePlanningTarget(a.UserID, EcommercePlanningTargetRequest{SourceProjectID: a.ProjectID, SourceRevision: c.project.Revision, Draft: d, RetryTaskID: args.Variants[i].RetryTaskID})
		if e != nil {
			return out, e
		}
		if target.TaskID != "" {
			return out, creationConflict("该商品已有策划任务，请先核对原回执")
		}
		if target.QueueID != "" {
			row, err := s.EcommerceQueue(a.UserID, target.QueueID)
			if err != nil || row.KeyHash != creationHash(req.IdempotencyKey) || row.Status != "quoted" {
				return out, creationConflict("当前目标已在其他清单中，请核对原进度")
			}
		}
		text, e := s.commercePlanRequest(target.Project, "planning")
		if e != nil {
			return out, e
		}
		text.Prompt = prompt
		text.Input["prompt"] = text.Prompt
		var refs []any
		for _, ref := range d.References {
			if !isEcommerceProductPhoto(ref.Role) && ref.Role != "sku" {
				continue
			}
			refs = append(refs, map[string]any{"id": ref.ResourceID, "storageKey": "resource:" + ref.ResourceID, "name": ref.Role})
		}
		text.Input["referenceImages"] = refs
		q := EcommercePlanningQuoteRequest{Request: text, ProjectRevision: target.Project.Revision}
		source, e := s.ecommercePlanningProject(a.UserID, q)
		if e != nil {
			return out, e
		}
		prepared, e := s.prepareEcommercePlanningAdmission(a.UserID, source, q, nil)
		if e != nil {
			return out, e
		}
		if prepared.order == nil {
			return out, BadAuthRequest("策划渠道没有可核对的订单上限，请在工作台核对报价")
		}
		offer := prepared.quote
		if offer.MaxChargeMicrocredits < 0 || offer.MaxChargeMicrocredits > ecommerceBatchMaxAmount-limit {
			return out, BadAuthRequest("无法确认本批策划总费用")
		}
		limit += offer.MaxChargeMicrocredits
		signature, e := json.Marshal(struct {
			Draft json.RawMessage `json:"directorDraft"`
		}{[]byte(target.Project.DraftJSON)})
		if e != nil {
			return out, e
		}
		req.Items = append(req.Items, EcommerceQueueInput{Planning: &EcommercePlanningSubmitRequest{EcommercePlanningQuoteRequest: q, QuoteKey: offer.QuoteKey, MaxChargeMicrocredits: &offer.MaxChargeMicrocredits, IdempotencyKey: target.Operation}, PlanningSignature: string(signature)})
	}
	// The public creation method would dispatch immediately. Persist only a
	// quoted queue here. The sole start path below requires the exact approval.
	row, e := s.newEcommerceQueue(a.UserID, req, true)
	if e != nil {
		return out, e
	}
	if row.Status != "quoted" || row.KeyHash != creationHash(req.IdempotencyKey) || row.MaxChargeMicrocredits != limit || !row.ExpiresAt.After(time.Now()) {
		return out, creationConflict("已有清单或报价已变化，请核对原任务")
	}
	out = commerceQueueResult(row)
	out.Version = c.fingerprint(a, row.ID, row.Version, row.InputHash, row.MaxChargeMicrocredits)
	out.QuoteMicrocredits = limit
	out.ExpiresAtUnix = row.ExpiresAt.Unix()
	out.Waiting = false
	return out, nil
}

type commerceImagesParams struct {
	ImageIDs       []string       `json:"imageIds"`
	SampleFirst    bool           `json:"sampleFirst,omitempty"`
	Concurrency    int            `json:"concurrency,omitempty"`
	ChannelID      string         `json:"channelId,omitempty"`
	Model          string         `json:"model,omitempty"`
	LogicalModelID string         `json:"logicalModelId,omitempty"`
	Parameters     map[string]any `json:"parameters,omitempty"`
}

func (s *Service) quoteCommerceImages(a productionAction, c commerceProductionSource) (productionResult, error) {
	var out productionResult
	var args commerceImagesParams
	if err := commerceParams(a, &args); err != nil {
		return out, err
	}
	if len(args.ImageIDs) == 0 || len(args.ImageIDs) > 20 || args.Concurrency < 0 || args.Concurrency > 4 || len(c.plan.UncertainFacts) > 0 {
		return out, BadAuthRequest("请先核实商品事实，每批选择 1–20 个图位、并发上限 4")
	}
	if args.Parameters == nil {
		args.Parameters = map[string]any{}
	}
	for k, v := range args.Parameters {
		switch k {
		case "size", "ratio", "aspectRatio", "resolution", "quality", "priceTierId", "style", "outputFormat", "background", "width", "height":
			switch v.(type) {
			case string, float64:
			default:
				return out, BadAuthRequest("图片参数需使用模型支持的值")
			}
		default:
			return out, BadAuthRequest("不支持该商品图参数")
		}
	}
	args.Parameters["count"] = 1
	req := EcommerceBatchQuoteRequest{Name: "商品出图 · " + truncateRunes(c.draft.ProductName, 80), IdempotencyKey: commerceOrderKey(a), SampleFirst: args.SampleFirst, Concurrency: max(1, args.Concurrency)}
	for _, id := range args.ImageIDs {
		index := slices.IndexFunc(c.plan.Images, func(v model.EcommercePlanTask) bool { return v.ID == id })
		if index < 0 || !c.allows(c.plan.Images[index]) {
			return out, Forbidden("图位不在所选商品范围内")
		}
		im := c.plan.Images[index]
		input := WorkbenchTaskInput{EcommerceProjectID: a.ProjectID, Kind: WorkbenchKindImage, ChannelID: args.ChannelID, Model: args.Model, LogicalModelID: args.LogicalModelID, Parameters: args.Parameters, Prompt: im.Prompt}
		if input.LogicalModelID == "" {
			input.Model = firstNonEmpty(input.Model, im.ImageModel, c.draft.ImageModel)
		}
		if input.Prompt == "" || input.ChannelID == "" && input.LogicalModelID == "" {
			return out, BadAuthRequest("请先核对已保存的图位提示与图片模型")
		}
		ids, e := expectedEcommerceBatchReferences(c.draft, c.plan, im, input)
		if e != nil {
			return out, e
		}
		for _, resourceID := range ids {
			input.References = append(input.References, workbench.TaskReference{Kind: "image", Role: "reference", ResourceID: resourceID})
		}
		req.Items = append(req.Items, EcommerceBatchImageRequest{ProjectID: a.ProjectID, Revision: c.project.Revision, ImageID: id, LayoutMode: im.LayoutMode, Request: input})
	}
	row, e := s.quoteEcommerceBatch(a.UserID, req, true)
	if e != nil {
		return out, e
	}
	if row.Status != "quoted" || row.AmountMicrocredits < 0 || time.Since(row.UpdatedAt) > ecommerceBatchQuoteTTL {
		return out, creationConflict("报价已变化或已派发，请先读取原批次")
	}
	out = commerceBatchResult(row)
	out.Version = c.fingerprint(a, row.ID, row.Version, row.InputHash, row.AmountMicrocredits)
	out.QuoteMicrocredits = row.AmountMicrocredits
	out.ExpiresAtUnix = row.UpdatedAt.Add(ecommerceBatchQuoteTTL).Unix()
	out.Waiting = false
	return out, nil
}

func commerceJobResult(id, status, message string, version, authorized, used int64, items []map[string]any) productionResult {
	return productionResult{NativeJobID: id, Version: fmt.Sprint(version), Pending: status == "running" || status == "cancelling", Waiting: status == "paused" || status == "awaiting_approval" || status == "quoted", Data: map[string]any{"status": status, "message": professionalText(message), "jobId": id, "revision": version, "approvedLimitMicrocredits": authorized, "committedLimitMicrocredits": used, "items": items}}
}
func commerceQueueResult(q *model.EcommerceQueue) productionResult {
	var items []map[string]any
	for _, v := range q.Items[:min(len(q.Items), 20)] {
		items = append(items, map[string]any{"projectId": v.ProjectID, "taskId": v.TaskID, "name": professionalText(v.ProjectName), "status": v.Status, "reason": professionalText(v.Message), "amountMicrocredits": v.AmountMicrocredits})
	}
	return commerceJobResult(q.ID, q.Status, q.Message, q.Version, q.MaxChargeMicrocredits, q.UsedMicrocredits, items)
}
func commerceBatchResult(q *model.EcommerceBatch) productionResult {
	var items []map[string]any
	for _, v := range q.Items[:min(len(q.Items), 20)] {
		items = append(items, map[string]any{"projectId": v.ProjectID, "roundId": v.RoundID, "taskId": v.TaskID, "imageId": v.ImageID, "skuId": v.SkuID, "language": v.Language, "status": v.Status, "reason": professionalText(v.Message), "resourceId": v.ResourceID, "sample": v.IsSample, "amountMicrocredits": v.AmountMicrocredits})
	}
	return commerceJobResult(q.ID, q.Status, q.Message, q.Version, q.AmountMicrocredits, q.UsedMicrocredits, items)
}
func (s *Service) commerceJobBinding(a productionAction, id string) (*model.AgentProductionBinding, error) {
	b, e := s.repo.AgentProductionBindingByJob(a.UserID, "ecommerce", id)
	if e != nil {
		return nil, e
	}
	if b.ProductionID != a.ProductionID || b.ProjectID != a.ProjectID || b.NativeJobID != id {
		return nil, Forbidden("原任务不属于当前制作或商品")
	}
	return b, nil
}
func (s *Service) commerceJobStatus(a productionAction, id string) (productionResult, error) {
	var out productionResult
	if err := s.RequireFeature(FeatureEcommerce); err != nil {
		return out, err
	}
	b, e := s.commerceJobBinding(a, id)
	if e != nil {
		return out, e
	}
	if b.Action == "images" && (a.Action == "batch_status" || a.Action == "batch_control" || a.Action == "images") {
		row, e := s.EcommerceBatch(a.UserID, id)
		if e != nil {
			return out, e
		}
		for _, item := range row.Items {
			if item.ProjectID != a.ProjectID || item.UserID != a.UserID || item.BatchID != row.ID {
				return out, Forbidden("批次项目不匹配")
			}
			if row.Status == "completed" {
				task, err := ecommerceBatchTaskForItem(s.repo, &item)
				if err != nil {
					return out, err
				}
				image, err := s.ecommerceSavedImage(task)
				if err != nil || task.Status != model.TaskStatusSucceeded || item.Status != "succeeded" || image == "" || image != item.ResourceID {
					return out, creationConflict("已交付的图片与原任务不匹配，请核对资源")
				}
			}
		}
		out = commerceBatchResult(row)
	} else if b.Action == "planning" && (a.Action == "queue_status" || a.Action == "queue_control" || a.Action == "planning") {
		q, e := s.EcommerceQueue(a.UserID, id)
		if e != nil {
			return out, e
		}
		for _, item := range q.Items {
			if item.SourceProjectID != a.ProjectID || item.UserID != a.UserID || item.QueueID != q.ID {
				return out, Forbidden("策划清单来源不匹配")
			}
			if q.Status == "completed" {
				task, err := s.repo.TaskForUser(a.UserID, item.TaskID)
				if err != nil {
					return out, err
				}
				receipt, err := s.repo.EcommercePlanningReceipt(a.UserID, "", item.ProjectID, item.Revision)
				if err != nil {
					return out, err
				}
				if task.ProjectID != item.ProjectID || task.Type != ecommercePlanningTaskType || task.Status != model.TaskStatusSucceeded || receipt.TaskID != task.ID {
					return out, creationConflict("已交付策划与原任务不符")
				}
				p, err := s.repo.EcommerceProject(a.UserID, item.ProjectID)
				if err != nil {
					return out, err
				}
				var plan model.EcommercePlan
				if p.Revision != item.Revision+1 || json.Unmarshal([]byte(p.PlanJSON), &plan) != nil || len(plan.Images) == 0 {
					return out, creationConflict("策划结果已变化，请在商品工作台核对当前版本")
				}
			}
		}
		out = commerceQueueResult(q)
	} else {
		return out, Forbidden("请选择匹配的电商业务任务")
	}
	if a.Mode == "read" {
		out.Pending, out.Waiting = false, false
		return out, nil
	}
	if out.Data.(map[string]any)["status"] == "completed" {
		out.ReceiptRef = id
	}
	if !out.Pending && !out.Waiting && out.ReceiptRef == "" {
		return out, creationConflict("原生商品任务未全部交付，请核对失败项及已生成结果")
	}
	return out, nil
}
func (s *Service) startCommerceJob(ctx context.Context, a productionAction, c commerceProductionSource) (productionResult, error) {
	var out productionResult
	id := a.Binding.NativeJobID
	original, e := s.commerceJobBinding(a, id)
	if e != nil {
		return out, e
	}
	if original.ID != a.Binding.ID {
		return out, creationConflict("该作业已有原始授权，请从原操作恢复")
	}
	if a.Action == "planning" {
		q, e := s.EcommerceQueue(a.UserID, id)
		if e != nil {
			return out, e
		}
		if q.KeyHash != creationHash(commerceOrderKey(a)) || q.Kind != "planning" {
			return out, creationConflict("原策划记录不匹配")
		}
		if q.Status != "quoted" {
			return s.commerceJobStatus(a, id)
		}
		v := c.fingerprint(a, q.ID, q.Version, q.InputHash, q.MaxChargeMicrocredits)
		if e = validateProductionReworkBinding(a, v, q.MaxChargeMicrocredits); e != nil {
			return out, e
		}
		if e = s.linkProductionJob(a, q.ID); e != nil {
			return out, e
		}
		_, e = s.controlEcommerceQueue(a.UserID, id, EcommerceQueueControlRequest{Version: q.Version, Action: "approve_remaining", MaxChargeMicrocredits: &q.MaxChargeMicrocredits}, c.guard(ctx, a))
		if e != nil {
			return out, e
		}
	} else {
		row, e := s.EcommerceBatch(a.UserID, id)
		if e != nil {
			return out, e
		}
		if row.IdempotencyKey != commerceOrderKey(a) {
			return out, creationConflict("原批次记录不匹配")
		}
		if row.Status != "quoted" {
			return s.commerceJobStatus(a, id)
		}
		v := c.fingerprint(a, row.ID, row.Version, row.InputHash, row.AmountMicrocredits)
		if e = validateProductionReworkBinding(a, v, row.AmountMicrocredits); e != nil {
			return out, e
		}
		if e = s.linkProductionJob(a, id); e != nil {
			return out, e
		}
		_, e = s.controlEcommerceBatch(a.UserID, id, EcommerceBatchControlRequest{Version: row.Version, Action: "start", MaxChargeMicrocredits: &row.AmountMicrocredits}, c.guard(ctx, a))
		if e != nil {
			return out, e
		}
	}
	return s.commerceJobStatus(a, id)
}
func (s *Service) controlCommerceJob(ctx context.Context, a productionAction, c commerceProductionSource) (productionResult, error) {
	var out productionResult
	var args struct {
		Control string `json:"control"`
	}
	if err := commerceParams(a, &args); err != nil {
		return out, err
	}
	orig, err := s.commerceJobBinding(a, a.ObjectID)
	if err != nil {
		return out, err
	}
	if orig.ApprovalID == "" {
		return out, Forbidden("原批次尚未获得批准")
	}
	batch := a.Action == "batch_control"
	if args.Control != "pause" && args.Control != "resume" && args.Control != "cancel" && !(batch && (args.Control == "approve" || args.Control == "retry_failed")) {
		return out, BadAuthRequest("不支持的商品任务控制")
	}
	var version, amount int64
	var status string
	if batch && orig.Action == "images" {
		row, e := s.EcommerceBatch(a.UserID, a.ObjectID)
		if e != nil {
			return out, e
		}
		out = commerceBatchResult(row)
		version, amount, status = row.Version, row.AmountMicrocredits, row.Status
	} else if !batch && orig.Action == "planning" {
		row, e := s.EcommerceQueue(a.UserID, a.ObjectID)
		if e != nil {
			return out, e
		}
		out = commerceQueueResult(row)
		version, amount, status = row.Version, row.MaxChargeMicrocredits, row.Status
		if args.Control == "resume" {
			out.ExpiresAtUnix = row.ExpiresAt.Unix()
		}
	} else {
		return out, Forbidden("不匹配的商品任务类型")
	}
	out.Version = c.fingerprint(a, version, status, amount)
	out.Waiting, out.Pending = false, false
	out.NativeJobID = ""
	data := out.Data.(map[string]any)
	data["control"] = args.Control
	if args.Control == "resume" || args.Control == "approve" || args.Control == "retry_failed" {
		data["budgetNotice"] = "仅使用原批次已批准额度，已受理任务与原订单保留"
	}
	if amount > orig.AuthorizedMicrocredits && args.Control != "pause" && args.Control != "cancel" {
		return out, creationConflict("已超过原批次费用上限，请重新核价")
	}
	if a.Mode == "prepare" {
		return out, nil
	}
	if err = validateProductionReworkBinding(a, out.Version, 0); err != nil {
		return out, err
	}
	if batch {
		_, err = s.controlEcommerceBatch(a.UserID, a.ObjectID, EcommerceBatchControlRequest{Version: version, Action: args.Control, MaxChargeMicrocredits: &amount}, c.guard(ctx, a))
	} else {
		_, err = s.controlEcommerceQueue(a.UserID, a.ObjectID, EcommerceQueueControlRequest{Version: version, Action: args.Control}, c.guard(ctx, a))
	}
	if err != nil {
		return out, err
	}
	return s.commerceControlStatus(a)
}
func (s *Service) commerceControlStatus(a productionAction) (productionResult, error) {
	var args struct {
		Control string `json:"control"`
	}
	if err := commerceParams(a, &args); err != nil {
		return productionResult{}, err
	}
	check := a
	check.Mode = "read"
	out, err := s.commerceJobStatus(check, a.ObjectID)
	if err != nil {
		return out, err
	}
	out.NativeJobID = ""
	status := out.Data.(map[string]any)["status"]
	if args.Control == "pause" && status == "paused" || args.Control == "cancel" && status == "cancelled" {
		out.ReceiptRef = a.ObjectID
		return out, nil
	}
	out, err = s.commerceJobStatus(a, a.ObjectID)
	return out, err
}

func (s *Service) pollProductionEcommerce(ctx context.Context, a productionAction) (productionResult, error) {
	if err := ctx.Err(); err != nil {
		return productionResult{}, err
	}
	if a.Binding == nil || a.Binding.UserID != a.UserID || a.Binding.ProductionID != a.ProductionID || a.Binding.ProjectID != a.ProjectID || a.Binding.Domain != "ecommerce" || a.Binding.Action != a.Action {
		return productionResult{}, Forbidden("请核对原电商制作记录")
	}
	a.Mode = "poll"
	switch a.Action {
	case "images", "planning":
		return s.commerceJobStatus(a, a.Binding.NativeJobID)
	case "batch_control", "queue_control":
		return s.commerceControlStatus(a)
	case "video_quality", "video_evidence":
		c, e := s.commerceProductionSource(a)
		if e != nil {
			return productionResult{}, e
		}
		if a.Action == "video_evidence" {
			return s.commerceFilmEvidence(ctx, a, c)
		}
		return s.commerceFilmReview(ctx, a, c)
	}
	return productionResult{}, BadAuthRequest("此操作没有可恢复的电商后台任务")
}

type commerceProductionGuard func(*repository.Repository) error

func (g commerceProductionGuard) write(repo *repository.Repository, fn func(*repository.Repository) error) error {
	if g == nil {
		return fn(repo)
	}
	return repo.Transaction(func(tx *repository.Repository) error {
		if err := g(tx); err != nil {
			return err
		}
		return fn(tx)
	})
}
func (c commerceProductionSource) guard(ctx context.Context, a productionAction) commerceProductionGuard {
	return func(tx *repository.Repository) error {
		if err := checkProductionReworkWrite(ctx, tx, a); err != nil {
			return err
		}
		saved, err := tx.EcommerceProject(a.UserID, a.ProjectID)
		if err != nil {
			return err
		}
		if saved.Revision != c.project.Revision || saved.ActiveRoundID != c.project.ActiveRoundID {
			return creationConflict("商品已更新，请重新确认")
		}
		return nil
	}
}

type commerceAdoptParams struct {
	ImageID     string `json:"imageId"`
	TaskID      string `json:"taskId"`
	OutputIndex *int   `json:"outputIndex"`
	ResourceID  string `json:"resourceId"`
	Original    bool   `json:"original,omitempty"`
}

func (s *Service) commerceSlot(a productionAction, project *model.EcommerceProject) (deliveryState, commerceAdoptParams, error) {
	var slot deliveryState
	var args commerceAdoptParams
	if e := commerceParams(a, &args); e != nil {
		return slot, args, e
	}
	if args.TaskID == "" || args.ImageID == "" || args.OutputIndex == nil || *args.OutputIndex < 0 || args.ResourceID == "" || args.Original != (a.ObjectID == "") {
		return slot, args, BadAuthRequest("请明确图位、任务、输出序号和要采用的成品，切回底图需单独确认")
	}
	task, e := s.repo.TaskForUser(a.UserID, args.TaskID)
	if e != nil {
		return slot, args, wrapEcommerceNotFound(e)
	}
	slot, e = deliverySlot(s.repo, a.UserID, project.ID, project.ActiveRoundID, args.ImageID, task, *args.OutputIndex)
	if e != nil {
		return slot, args, e
	}
	id := slot.head.SourceResourceID
	if !args.Original {
		target, ok := slot.versions[a.ObjectID]
		if !ok {
			return slot, args, Forbidden("该成品不属于当前图位或输出")
		}
		id = target.ResourceID
	}
	if id != args.ResourceID {
		return slot, args, creationConflict("成品对应的资源已变化")
	}
	if e = s.requireReadyImageResource(a.UserID, id, "采用资源不可用"); e != nil {
		return slot, args, e
	}
	return slot, args, nil
}
func (s *Service) commerceAdoption(ctx context.Context, a productionAction, c commerceProductionSource) (productionResult, error) {
	var out productionResult
	slot, args, e := s.commerceSlot(a, c.project)
	if e != nil {
		return out, e
	}
	if !slices.ContainsFunc(c.plan.Images, func(v model.EcommercePlanTask) bool {
		return v.ID == args.ImageID && v.TaskID == args.TaskID && c.allows(v)
	}) {
		return out, Forbidden("图位或生成版本不在本次商品范围")
	}
	if c.selected.OutputIndex != nil && *c.selected.OutputIndex != *args.OutputIndex {
		return out, Forbidden("不能更换已选输出序号")
	}
	h := slot.head
	out.Version = c.fingerprint(a, h.ID, h.Revision, h.SelectedID, slot.latest)
	out.Data = map[string]any{"imageId": args.ImageID, "taskId": args.TaskID, "outputIndex": *args.OutputIndex, "resourceId": args.ResourceID, "before": h.SelectedID, "after": a.ObjectID, "roundId": h.RoundID}
	if a.Mode == "prepare" {
		return out, nil
	}
	if e = validateProductionReworkBinding(a, out.Version, 0); e != nil {
		return out, e
	}
	sel := EcommerceDeliverySelection{RoundID: h.RoundID, ImageID: args.ImageID, TaskID: args.TaskID, OutputIndex: *args.OutputIndex, ExpectedSelectionRevision: &h.Revision, ExpectedVersion: &slot.latest, PreviousDeliverableID: &h.SelectedID, ProjectRevision: &c.project.Revision}
	if _, e = s.selectEcommerceDeliverable(a.UserID, a.ProjectID, sel, nil, a.ObjectID, h.SourceResourceID, c.guard(ctx, a)); e != nil {
		return out, e
	}
	fresh, _, e := s.commerceSlot(a, c.project)
	if e != nil {
		return out, e
	}
	if fresh.head.SelectedID != a.ObjectID || fresh.head.Revision < 1 {
		return out, creationConflict("未读到本次正式采用结果")
	}
	out.TaskID = args.TaskID
	out.ReceiptRef = args.ResourceID
	out.Data = map[string]any{"adopted": true, "resourceId": args.ResourceID, "roundId": fresh.head.RoundID, "selectionRevision": fresh.head.Revision, "outputIndex": *args.OutputIndex}
	return out, nil
}
func (s *Service) productionCommerceAdopted(userID, projectID string, payload json.RawMessage) (string, error) {
	var saved struct {
		Action productionAction `json:"action"`
		Result struct {
			ReceiptRef string `json:"receiptRef"`
			TaskID     string `json:"taskId"`
			Data       struct {
				RoundID  string `json:"roundId"`
				Revision int64  `json:"selectionRevision"`
				Adopted  bool   `json:"adopted"`
			} `json:"data"`
		} `json:"result"`
	}
	if json.Unmarshal(payload, &saved) != nil || saved.Action.Action != "adopt" || saved.Action.Domain != "ecommerce" || saved.Action.ProjectID != projectID {
		return "", Forbidden("请核对商品来源")
	}
	a := saved.Action
	a.UserID = userID
	p, e := s.repo.EcommerceProject(userID, projectID)
	if e != nil {
		return "", e
	}
	slot, args, e := s.commerceSlot(a, p)
	if e != nil {
		return "", e
	}
	if slot.head.SelectedID != a.ObjectID || slot.head.Revision < 1 || !saved.Result.Data.Adopted ||
		saved.Result.Data.Revision != slot.head.Revision || saved.Result.Data.RoundID != slot.head.RoundID ||
		saved.Result.TaskID != args.TaskID || saved.Result.ReceiptRef != args.ResourceID {
		return "", creationConflict("该成果已不再是正式采用项")
	}
	return args.ResourceID, nil
}

type commerceVideoParams struct {
	TaskID      string `json:"taskId"`
	ResourceID  string `json:"resourceId"`
	OutputIndex *int   `json:"outputIndex"`
	SKU         string `json:"skuId,omitempty"`
	SeriesID    string `json:"seriesId,omitempty"`
}

func (s *Service) commerceVideoRequest(a productionAction, c commerceProductionSource, args commerceVideoParams) (EcommerceVideoQualityRequest, error) {
	var req EcommerceVideoQualityRequest
	if args.TaskID == "" || args.ResourceID == "" || args.OutputIndex == nil || *args.OutputIndex < 0 || c.selected.SubID != "" && args.SKU != c.selected.SubID {
		return req, BadAuthRequest("请指定所选商品的来源任务、资源和输出序号")
	}
	if err := s.RequireFeature(FeatureEcommerceVideo); err != nil {
		return req, err
	}
	task, e := s.repo.TaskForUser(a.UserID, args.TaskID)
	if e != nil {
		return req, wrapEcommerceNotFound(e)
	}
	if task.ProjectID != a.ProjectID || task.Status != model.TaskStatusSucceeded {
		return req, Forbidden("成片任务与商品不一致或尚未成功")
	}
	req = EcommerceVideoQualityRequest{RoundID: c.project.ActiveRoundID, ProjectRevision: c.project.Revision, PolicyVersion: commerceVideoPolicyVersion, TaskID: args.TaskID, ResourceID: args.ResourceID, SkuID: args.SKU, OutputIndex: *args.OutputIndex}
	if task.Type == model.TaskTypeTimelineRender {
		// A merged timeline has a single output. Prove its native series/render
		// binding before using the business service's saved-resource entry.
		var media timelineRenderResult
		if *args.OutputIndex != 0 || json.Unmarshal([]byte(task.ResultJSON), &media) != nil || media.ResourceID != args.ResourceID {
			return req, creationConflict("合成成片与原始输出不一致")
		}
		if args.SeriesID != "" {
			series, e := s.GetVideoSeries(a.UserID, args.SeriesID)
			if e != nil {
				return req, e
			}
			if series.Plan.ProjectID != a.ProjectID || series.Plan.Source != "ecommerce" || series.State.MergeTaskID != task.ID {
				return req, Forbidden("该系列未生成此商品成片")
			}
		} else {
			if task.Operation != "agent_production_render" || task.RequestID == "" {
				return req, Forbidden("缺少成片对应的制作记录")
			}
			b, e := s.repo.AgentProductionBindingByID(a.UserID, a.ProductionID, task.RequestID)
			if e != nil || b.Domain != "render" || b.ProjectID != a.ProjectID || b.TaskID != task.ID || b.ObjectVersion != task.SubmissionHash {
				return req, Forbidden("合成回执不再对应当前制作记录")
			}
		}
		req.TaskID = ""
	} else if e = s.validateVideoQualityOrigin(a.UserID, a.ProjectID, req); e != nil {
		return req, e
	}
	if a.Action == "video_evidence" || a.Action == "sku_frame" {
		return req, nil
	}
	photos, sku, e := videoQualityPhotos(c.draft, args.SKU)
	if e != nil {
		return req, e
	}
	req.Request, e = s.commercePlanRequest(c.project, "video-script")
	if e != nil {
		return req, e
	}
	n := 1
	if sku != nil {
		n = 2
	}
	var refs []any
	for _, photo := range photos[:n] {
		refs = append(refs, map[string]any{"storageKey": "resource:" + photo.ResourceID, "name": photo.Role})
	}
	req.Request.Input["referenceImages"] = refs
	req.Request.Input["referenceVideos"] = []any{map[string]any{"storageKey": "resource:" + args.ResourceID}}
	script, e := s.EcommerceMCPScript(a.UserID, a.ProjectID)
	if e != nil {
		return req, e
	}
	if len(script.Shots) > 12 {
		return req, BadAuthRequest("当前商品成片复核支持最多 12 镜，请先按段确认检查范围")
	}
	if len(script.Shots) > 0 {
		req.Script = &EcommerceVideoQualityScript{}
		for _, shot := range script.Shots {
			req.Script.Shots = append(req.Script.Shots, struct {
				Goal        string `json:"goal,omitempty"`
				Description string `json:"description,omitempty"`
				Voiceover   string `json:"voiceover,omitempty"`
			}{shot.Goal, shot.Description, shot.Voiceover})
		}
	}
	return req, nil
}
func (s *Service) commerceFilmReview(ctx context.Context, a productionAction, c commerceProductionSource) (productionResult, error) {
	var out productionResult
	var args commerceVideoParams
	if err := commerceParams(a, &args); err != nil {
		return out, err
	}
	req, err := s.commerceVideoRequest(a, c, args)
	if err != nil {
		return out, err
	}
	if err = ctx.Err(); err != nil {
		return out, err
	}
	if a.Mode == "prepare" || a.Mode == "execute" {
		bucket := "ecommerce-video-quote"
		if a.Mode == "execute" {
			bucket = "tasks"
		}
		if e := s.commerceProductionLimit(ctx, a.UserID, bucket); e != nil {
			return out, e
		}
	}
	var view *EcommerceVideoQualityView
	if a.Mode == "prepare" {
		view, err = s.QuoteEcommerceVideoQuality(a.UserID, a.ProjectID, req)
	} else {
		view, err = s.EcommerceVideoQualityStatus(a.UserID, a.ProjectID, req)
	}
	if err != nil {
		return out, err
	}
	if a.Mode == "prepare" && view.TaskID != "" {
		return out, creationConflict("已有该成片的复核记录，请查询原回执")
	}
	if a.Mode == "poll" || a.Mode == "execute" {
		if view.ReviewID == "" || view.ReviewID != a.Binding.NativeJobID || a.Binding.TaskID != "" && a.Binding.TaskID != view.TaskID {
			return out, creationConflict("成片检查记录已经变化")
		}
	}
	if a.Mode == "prepare" || a.Mode == "execute" && view.TaskID == "" {
		if view.Status != "quoted" || view.ReviewID == "" || view.QuoteKey == "" || view.ExpiresAt == nil || !view.ExpiresAt.After(time.Now()) || view.AmountMicrocredits == nil || *view.AmountMicrocredits < 0 || view.BillingMode == "free" {
			return out, BadAuthRequest("无法取得可用的成片质检报价，请核对素材证据和模型")
		}
		out.Version = c.fingerprint(a, view.ReviewID, view.QuoteKey, *view.AmountMicrocredits)
		out.QuoteMicrocredits = *view.AmountMicrocredits
		out.ExpiresAtUnix = view.ExpiresAt.Unix()
		if a.Mode == "execute" {
			if err = validateProductionReworkBinding(a, out.Version, out.QuoteMicrocredits); err != nil {
				return out, err
			}
			if err = s.linkProductionJob(a, view.ReviewID); err != nil {
				return out, err
			}
			req.QuoteKey, req.MaxChargeMicrocredits = view.QuoteKey, view.AmountMicrocredits
			view, err = s.SubmitEcommerceVideoQuality(a.UserID, a.ProjectID, req)
			if err != nil {
				return out, err
			}
			if view.ReviewID != a.Binding.NativeJobID || view.TaskID == "" {
				return out, creationConflict("成片质检未返回有效的原任务")
			}
		}
	}
	out.NativeJobID = view.ReviewID
	out.TaskID = view.TaskID
	report := strings.TrimSpace(view.ReportText)
	if mcpRecordPrivate(report) {
		report = ""
	}
	evidence := "metadata"
	if view.Status == string(model.TaskStatusSucceeded) && report != "" {
		evidence = "video_model_report"
	}
	out.Data = map[string]any{"status": view.Status, "reviewId": view.ReviewID, "taskId": view.TaskID, "videoTaskId": args.TaskID, "outputIndex": *args.OutputIndex, "skuId": args.SKU, "resourceId": args.ResourceID, "message": professionalText(view.Message), "reviewedAt": view.ReviewedAt, "evidence": evidence, "report": truncateRunes(report, 2300), "truncated": len([]rune(report)) > 2300, "actualMicrocredits": view.ActualMicrocredits}
	if a.Mode == "read" || a.Mode == "prepare" {
		return out, nil
	}
	switch view.Status {
	case string(model.TaskStatusRunning), string(model.TaskStatusQueued):
		out.Pending = true
	case string(model.TaskStatusSucceeded):
		if report == "" {
			return out, creationConflict("成片检查报告缺失，请核对原任务")
		}
		out.ReceiptRef = view.ReviewID
	default:
		return out, creationConflict("原成片质检未完成，请先核对订单和任务")
	}
	return out, nil
}

// A completed product video is the only entry point here. This local
// extraction does not transfer a video to any model or authorize a review.
func (s *Service) commerceFilmEvidence(ctx context.Context, a productionAction, c commerceProductionSource) (productionResult, error) {
	var out productionResult
	var args commerceVideoParams
	if e := commerceParams(a, &args); e != nil {
		return out, e
	}
	if _, e := s.commerceVideoRequest(a, c, args); e != nil {
		return out, e
	}
	if e := s.remakeSource(a.UserID, args.ResourceID); e != nil {
		return out, e
	}
	r, e := s.repo.ResourceForUser(a.UserID, args.ResourceID)
	if e != nil {
		return out, projectMemoryLookup(e)
	}
	out.Version = c.fingerprint(a, remakeVariant, r.ID, r.ObjectID, r.ETag, r.ContentSHA256, r.Size, r.DurationMs)
	if a.Mode == "prepare" {
		out.Data = map[string]any{"videoTaskId": args.TaskID, "resourceId": r.ID, "durationMs": r.DurationMs, "method": "local_shot_timing", "modelCalls": 0, "visualInspection": false}
		return out, nil
	}
	if a.Binding == nil || a.Binding.ObjectVersion != out.Version || a.Binding.AuthorizedMicrocredits != 0 {
		return out, creationConflict("成片取证来源或抽帧版本已变化")
	}
	if a.Mode == "poll" || a.Binding.NativeJobID != "" {
		if a.Binding.NativeJobID == "" {
			return out, creationConflict("未收到原抽帧作业，禁止自动重新提取")
		}
		job, err := s.repo.WithContext(ctx).RemakeMediaByID(a.UserID, a.Binding.NativeJobID)
		if err != nil {
			return out, projectMemoryLookup(err)
		}
		if job.ResourceID != r.ID || job.Variant != remakeVariant {
			return out, creationConflict("原取证作业不属于本次商品成片")
		}
		status, err := s.productionMediaStatus(job, productionExtraction{variant: remakeVariant})
		if err != nil {
			return out, err
		}
		return productionRemakeJob(status, out.Version, r.ID)
	}
	if e = validateProductionReworkBinding(a, out.Version, 0); e != nil {
		return out, e
	}
	return s.startProductionExtraction(ctx, a, out.Version, r.ID, productionExtraction{variant: remakeVariant})
}
