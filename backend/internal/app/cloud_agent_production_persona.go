package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// The model can select only records bound by the user. A narration master,
// consent and derived audio slices must come from an existing native quote.
type productionPersonaParams struct {
	PersonaSourceIndex *int             `json:"personaSourceIndex,omitempty"`
	PartIndex          *int             `json:"partIndex,omitempty"`
	Plan               *VideoSeriesPlan `json:"plan,omitempty"`
	Text               string           `json:"text,omitempty"`
}

func parseProductionPersona(a productionAction) (productionPersonaParams, error) {
	var p productionPersonaParams
	if a.Domain != "persona" || a.SourceIndex == nil || a.UserID == "" || strings.HasPrefix(a.UserID, "t:") || a.State == nil {
		return p, Forbidden("请先选择本人的数字人或电商资料")
	}
	if len(a.Params) > 0 {
		if err := decodeCloudAgentJSONObject(string(a.Params), &p); err != nil {
			return p, cloudAgentJSONArgumentError(err)
		}
	}
	read := a.Action == "voice" || a.Action == "status"
	if read && a.Mode != "read" || !read && a.Mode != "prepare" && a.Mode != "execute" {
		return p, Forbidden("此操作需要经过制作确认")
	}
	if a.Mode == "execute" && (a.Binding == nil || a.RunID == "" || a.ProductionID == "" || a.OperationKey == "" || a.ApprovalID == "" ||
		a.Binding.UserID != a.UserID || a.Binding.OperationKey != a.OperationKey || a.Binding.RunID != a.RunID ||
		a.Binding.ApprovalID != a.ApprovalID || a.Binding.ProductionID != a.ProductionID || a.Binding.Domain != a.Domain || a.Binding.Action != a.Action) {
		return p, Forbidden("缺少有效的制作审批")
	}
	if (a.Action == "speech") != (strings.TrimSpace(p.Text) != "") || a.Action != "series" && p.Plan != nil ||
		(a.Action == "retake") != (p.PartIndex != nil) && a.Action != "status" || p.PartIndex != nil && *p.PartIndex < 0 {
		return p, BadAuthRequest("请核对朗读文本、视频计划或镜头序号")
	}
	switch a.Action {
	case "voice", "speech":
		if p.PersonaSourceIndex != nil || a.ProjectID != "" || a.ObjectID != "" || a.Version != "" {
			return p, BadAuthRequest("声线只从本轮数字人档案读取")
		}
	case "series":
		if (p.Plan == nil) == (a.ObjectID == "") || p.Plan != nil && (p.Plan.Narration != nil || p.Plan.BaseResourceID != "" || a.Version != "") {
			return p, BadAuthRequest("普通视频请提供一份计划，使用母轨或续拍请先在数字人工作台确认授权，选择其报价及版本")
		}
	case "status", "pause", "cancel", "revoke", "retake", "requote":
		if a.ObjectID == "" {
			return p, BadAuthRequest("请选择已保存的连续制作记录")
		}
	default:
		return p, BadAuthRequest("不支持此数字人操作")
	}
	if a.ObjectID != "" && a.Version == "" && a.Action != "status" {
		return p, BadAuthRequest("请指定原制作版本")
	}
	return p, nil
}

// A product series belongs to its product project. Its optional presenter is
// a second user-selected source, not a second project owner.
type productionSeriesSources struct {
	product, actor *professionalBinding
}

func (s *Service) productionSeriesSources(a productionAction, params productionPersonaParams) (productionSeriesSources, error) {
	var refs productionSeriesSources
	actor := a.SourceIndex
	if a.ProjectID != "" {
		product, err := s.boundProfessionalSource(a.UserID, a.State.Request, *a.SourceIndex, agenttool.EcommerceGetProduct)
		if err != nil {
			return refs, err
		}
		if product.source.ID != a.ProjectID || product.source.ResourceID == "" || product.source.VariantID != "" && !product.detail.Adopted {
			return refs, Forbidden("请选择当前商品款式的实物参考图或已采用成品")
		}
		refs.product = &product
		actor = params.PersonaSourceIndex
	} else if params.PersonaSourceIndex != nil {
		return refs, BadAuthRequest("数字人制作请直接通过来源序号选定档案")
	}
	if actor != nil {
		b, err := s.boundProfessionalSource(a.UserID, a.State.Request, *actor, agenttool.PersonaGetProfile)
		if err != nil {
			return refs, err
		}
		refs.actor = &b
	}
	return refs, nil
}

func (r productionSeriesSources) checkPlan(p *VideoSeriesPlan, original bool) error {
	var actorID, productID string
	if r.product != nil {
		productID = r.product.source.ResourceID
		if p.Source != "ecommerce" || p.ProjectID != r.product.source.ID {
			return videoSeriesConflict()
		}
	} else if p.Source != "digital-human" || p.ProjectID != "" {
		return videoSeriesConflict()
	}
	if r.actor != nil {
		actorID = r.actor.source.ResourceID
		if actorID == "" || p.PersonaID != r.actor.source.ID || strconv.FormatInt(p.PersonaVersion, 10) != r.actor.version {
			return creationConflict("数字人造型或版本不一致，请重新选择")
		}
	} else if p.PersonaID != "" || p.PersonaVersion != 0 {
		return Forbidden("商品讲解需先绑定数字人档案")
	}
	actorUsed, productUsed := actorID == "", productID == ""
	for _, part := range p.Parts {
		for _, ref := range part.References {
			actor := ref.Kind == "image" && ref.ResourceID == actorID && actorID != ""
			product := ref.Kind == "image" && ref.ResourceID == productID && productID != ""
			if !original && !actor && !product {
				return Forbidden("仅可使用本轮选定的造型和商品图片，配音或动作素材请先在工作台授权")
			}
			actorUsed, productUsed = actorUsed || actor, productUsed || product
		}
	}
	if !actorUsed || !productUsed {
		return BadAuthRequest("制作计划没有引用所选形象或商品的实际图片")
	}
	return nil
}

func (s *Service) productionPersona(ctx context.Context, a productionAction) (productionResult, error) {
	var out productionResult
	params, err := parseProductionPersona(a)
	if err != nil {
		return out, err
	}
	if err = ctx.Err(); err != nil {
		return out, err
	}
	if a.Mode == "execute" && a.Binding.NativeJobID != "" {
		link, e := s.repo.AgentProductionBinding(a.UserID, jobBudgetKey(a.Domain, a.Binding.NativeJobID))
		if e != nil && !errors.Is(e, gorm.ErrRecordNotFound) {
			return out, e
		}
		if link != nil && link.ObjectID == a.Binding.ID && link.ApprovalID == a.ApprovalID && link.ProductionID == a.ProductionID {
			return s.pollProductionPersona(ctx, a)
		}
	}
	refs, err := s.productionSeriesSources(a, params)
	if err != nil {
		return out, err
	}
	if a.Action == "voice" || a.Action == "speech" {
		return s.productionPersonaVoice(ctx, a, params, *refs.actor)
	}
	var v *VideoSeriesView
	if params.Plan != nil {
		v = &VideoSeriesView{Plan: *params.Plan, Version: 1, Status: "quoted", State: VideoSeriesState{Parts: make([]VideoSeriesPartState, len(params.Plan.Parts))}}
	} else {
		v, err = s.GetVideoSeries(a.UserID, a.ObjectID)
		if err != nil {
			return out, err
		}
		if a.Version != "" && strconv.FormatInt(v.Version, 10) != a.Version {
			return out, videoSeriesConflict()
		}
	}
	if err = refs.checkPlan(&v.Plan, params.Plan == nil); err != nil {
		return out, err
	}
	switch a.Action {
	case "status":
		return s.productionSeriesProgress(a.UserID, v, params.PartIndex, false)
	case "pause", "cancel", "revoke":
		if a.Action != "pause" && v.Plan.Narration == nil {
			return out, BadAuthRequest("此类连续制作支持暂停后续提交，撤销授权仅适用于专用配音计划")
		}
		out.Version = a.Version
		out.Data = map[string]any{"seriesId": v.ID, "status": v.Status, "action": a.Action, "version": v.Version}
		if a.Mode == "prepare" {
			return out, nil
		}
		if a.Binding.ObjectVersion != a.Version {
			return out, videoSeriesConflict()
		}
		v, err = s.ControlVideoSeries(a.UserID, v.ID, a.Action, v.Version)
		if err != nil {
			return out, err
		}
		// A cancellation request stops further submissions. The native
		// scheduler may still be reconciling work already sent upstream.
		out.ReceiptRef = v.ID
		out.Data = map[string]any{"seriesId": v.ID, "status": v.Status, "stage": v.State.Stage, "version": v.Version, "reconciling": v.Status == "cancelling"}
		return out, nil
	}
	return s.productionSeriesSubmit(ctx, a, params, refs, v)
}

func productionPersonaJobID(a productionAction) string {
	return cloudAgentID(a.UserID, "director:persona:"+a.ProductionID+":"+a.OperationKey)
}

func (s *Service) priceProductionSeries(a productionAction, p productionPersonaParams, v *VideoSeriesView) error {
	state := &v.State
	if state.ConsentWithdrawn {
		return Forbidden("制作授权已撤回")
	}
	switch a.Action {
	case "retake":
		if (v.Status != "done" && v.Status != "failed") || *p.PartIndex >= len(state.Parts) {
			return videoSeriesConflict()
		}
		for _, part := range state.Parts {
			if part.Status != "done" || part.ResourceID == "" || part.TaskID == "" {
				return BadAuthRequest("请先核对未完成片段，再选择单镜重做")
			}
		}
		state.Parts[*p.PartIndex] = VideoSeriesPartState{}
	case "requote":
		if v.Status != "paused" && v.Status != "failed" && v.Status != "cancelled" {
			return videoSeriesConflict()
		}
		raw, err := json.Marshal(v.Plan)
		if err != nil {
			return err
		}
		row := &model.VideoSeries{ID: v.ID, UserID: a.UserID, Source: v.Plan.Source, ProjectID: v.Plan.ProjectID, PlanJSON: string(raw)}
		if err := s.reconcileSeriesRetry(row, state); err != nil {
			return err
		}
		if state.MergeTaskID != "" {
			return BadAuthRequest("请先同步原合成任务，避免重复制作")
		}
	case "series":
		if v.Status != "quoted" {
			return videoSeriesConflict()
		}
	}
	if a.Action != "series" {
		// Never mutate the original adopted work or its task/approval IDs.
		*state = VideoSeriesState{Parts: state.Parts}
	}
	prior := creationHash([]any{state.Parts, state.AmountMicrocredits})
	if err := s.priceVideoSeriesWithPolicy(a.UserID, v.Plan, state, p.Plan != nil, true); err != nil {
		return err
	}
	if a.Action == "series" && p.Plan == nil && prior != creationHash([]any{state.Parts, state.AmountMicrocredits}) {
		return creationConflict("原报价的模型、规格或价格已变化，请重新核价")
	}
	return nil
}

func (s *Service) productionSeriesSubmit(ctx context.Context, a productionAction, p productionPersonaParams, refs productionSeriesSources, v *VideoSeriesView) (productionResult, error) {
	var out productionResult
	existing := a.Action == "series" && p.Plan == nil
	id := productionPersonaJobID(a)
	if existing {
		id = v.ID
	}
	if err := s.priceProductionSeries(a, p, v); err != nil {
		return out, err
	}
	if err := ctx.Err(); err != nil {
		return out, err
	}
	row := &model.VideoSeries{ID: id, UserID: a.UserID, Source: v.Plan.Source, ProjectID: v.Plan.ProjectID, Status: "quoted", Version: 1, UpdatedAt: time.Now().UTC()}
	if existing {
		updated, err := time.Parse(time.RFC3339Nano, v.UpdatedAt)
		if err != nil {
			return out, videoSeriesConflict()
		}
		row.Version, row.UpdatedAt = v.Version, updated
	}
	quoteStage := v.State.Stage
	if err := s.prepareSeriesStart(row, v); err != nil {
		return out, err
	}
	info := map[string]any{"title": v.Plan.Title, "parts": len(v.Plan.Parts), "seconds": v.Plan.TotalSeconds, "model": v.Plan.Model, "ratio": v.Plan.Ratio, "merge": v.Plan.Merge, "stage": quoteStage}
	if p.PartIndex != nil {
		info["partIndex"] = *p.PartIndex
	}
	var locked []AgentMemorySource
	for _, ref := range []*professionalBinding{refs.product, refs.actor} {
		if ref != nil {
			locked = append(locked, ref.source)
		}
	}
	out = productionResult{NativeJobID: id, QuoteMicrocredits: v.State.AmountMicrocredits, Version: creationHash([]any{a.Action, a.ObjectID, a.Version, v.Plan, v.State.Parts, locked}), Data: info}
	if a.Mode == "prepare" {
		return out, nil
	}
	if err := checkPersonaApproval(a, out); err != nil {
		return productionResult{}, err
	}
	planJSON, err := json.Marshal(v.Plan)
	if err != nil {
		return productionResult{}, err
	}
	row.PlanJSON = string(planJSON)
	v.State.Stage = "等待后台生成"
	stateJSON, err := json.Marshal(v.State)
	if err != nil {
		return productionResult{}, err
	}
	row.StateJSON = string(stateJSON)
	err = s.runnerRepo(a.State).WithContext(ctx).Transaction(func(tx *repository.Repository) error {
		if err := tx.CheckCloudAgentRunner(a.UserID, a.RunID); err != nil {
			return err
		}
		var source *model.VideoSeries
		if a.ObjectID != "" {
			original, e := tx.VideoSeriesForUpdate(a.UserID, a.ObjectID, v.Version)
			if e != nil {
				return videoSeriesConflict()
			}
			source = original
			if original.Status != v.Status || original.Source != row.Source || original.ProjectID != row.ProjectID {
				return videoSeriesConflict()
			}
			if existing && time.Since(original.UpdatedAt) > videoSeriesQuoteTTL {
				return videoSeriesConflict()
			}
		}
		if err := bindProductionJob(tx, a, id); err != nil {
			return err
		}
		if err := s.recheckProductionPersona(tx, a, p); err != nil {
			return err
		}
		if v.Plan.Narration != nil {
			if err := checkNarrationConsent(v.Plan.Narration); err != nil {
				return err
			}
		}
		if existing {
			source.Status = "running"
			source.LeaseID, source.LeaseUntil = "", time.Time{}
			return writeVideoSeries(tx, source, v.State)
		}
		return tx.CreateVideoSeries(row)
	})
	if err != nil {
		return productionResult{}, creationError(err)
	}
	info["stage"] = v.State.Stage
	out.Pending = true
	return out, nil
}

func checkPersonaApproval(a productionAction, out productionResult) error {
	if a.Binding == nil || a.Binding.ObjectVersion != out.Version || a.Binding.AuthorizedMicrocredits != out.QuoteMicrocredits ||
		a.Binding.NativeJobID != "" && a.Binding.NativeJobID != out.NativeJobID {
		return creationConflict("制作来源、模型、计费或报价已变化，请重新确认")
	}
	return nil
}

// Resolve the frozen references again on the same transaction as each order.
// An old persona revision or unselected product image cannot be substituted.
func (s *Service) recheckProductionPersona(tx *repository.Repository, a productionAction, p productionPersonaParams) error {
	if a.SourceIndex == nil || a.State == nil {
		return Forbidden("缺少本次创作的资料授权")
	}
	scoped := cloudAgentDramaPageService(tx, s)
	refs, err := scoped.productionSeriesSources(a, p)
	if err != nil {
		return err
	}
	if refs.actor != nil {
		row, err := tx.CreativeRecordForUpdate(a.UserID, refs.actor.source.ID)
		if err != nil || row.Kind != "persona" || fmt.Sprint(row.Version) != refs.actor.version {
			return videoSeriesConflict()
		}
		// The immutable revision and consent were checked through
		// mcpReadCreativeRecord above. This lock pins its current pointer.
	}
	return nil
}

var errProductionSeriesPaused = errors.New("作品已暂停，保留当前连续制作进度")

func (s *Service) authorizeProductionSeriesPart(tx *repository.Repository, row *model.VideoSeries, task *model.Task, order *model.BillingOrder) error {
	b, err := productionJobApproval(tx, row.UserID, "persona", row.ID)
	if err != nil {
		// The shared budget gate also blocks a paused production. Retain the
		// original quote and job instead of turning a pause into a failure.
		link, e := tx.AgentProductionJobLink(row.UserID, "persona", row.ID, jobBudgetKey("persona", row.ID))
		if e == nil && link != nil {
			head, e := tx.AgentProduction(row.UserID, link.ProductionID, true)
			if e == nil && head.PauseRequested && !head.StopRequested {
				return errProductionSeriesPaused
			}
		}
		return err
	}
	if b == nil {
		return nil
	}
	signed, err := decodeProductionPayload(b)
	if err != nil || signed.Action.Domain != "persona" || signed.Action.Action != b.Action ||
		row.ProjectID != b.ProjectID || (b.Action != "series" && b.Action != "retake" && b.Action != "requote") {
		return Forbidden("连续制作缺少原始有效审批")
	}
	run, err := tx.CloudAgent(row.UserID, b.RunID)
	if err != nil {
		return err
	}
	st, err := cloudAgentDecode(run)
	if err != nil {
		return err
	}
	a := signed.Action
	a.State, a.UserID, a.RunID, a.ProductionID, a.ApprovalID, a.OperationKey, a.Binding, a.Mode = &st, b.UserID, b.RunID, b.ProductionID, b.ApprovalID, b.OperationKey, b, "execute"
	params, err := parseProductionPersona(a)
	if err != nil {
		return err
	}
	if err = s.recheckProductionPersona(tx, a, params); err != nil {
		return err
	}
	if a.ObjectID != "" && a.ObjectID != row.ID {
		original, err := tx.VideoSeries(row.UserID, a.ObjectID)
		if err != nil {
			return err
		}
		view, err := videoSeriesView(original)
		if err != nil || view.State.ConsentWithdrawn || fmt.Sprint(view.Version) != a.Version {
			return videoSeriesConflict()
		}
	}
	if task.Type == model.TaskTypeTimelineRender && order == nil {
		// The local merge does not create a billable model order.
		return nil
	}
	return bindRequiredProductionTask(tx, task, order, "persona", row.ID)
}

func (s *Service) productionPersonaVoice(ctx context.Context, a productionAction, p productionPersonaParams, b professionalBinding) (productionResult, error) {
	var out productionResult
	n, err := strconv.ParseInt(b.version, 10, 64)
	if err != nil {
		return out, videoSeriesConflict()
	}
	args := map[string]any{"personaId": b.source.ID, "version": float64(n)}
	person, err := s.mcpPersonaCurrent(ctx, a.UserID, args)
	if err != nil {
		return out, err
	}
	if (person.Source == "authorized" || person.SampleID != "" || person.VoiceID != "" || person.CharacterID != "") && !person.Consent {
		return out, Forbidden("请先在数字人工作台确认肖像与声音授权")
	}
	if person.VoiceModel == "" || person.VoiceID == "" && person.PresetVoice == "" {
		return out, BadAuthRequest("请先在数字人档案选择配音模型及可用声线")
	}
	selection := map[string]any{"logicalModelId": person.VoiceModel}
	if channel, key, ok := strings.Cut(person.VoiceModel, "::"); ok {
		selection = map[string]any{"channelId": channel, "model": key}
	}
	args["selection"] = selection
	voice, err := s.mcpPersonaVoices(ctx, a.UserID, args)
	if err != nil {
		return out, err
	}
	if err = voice.check(person); err != nil {
		return out, err
	}
	data := map[string]any{"persona": professionalText(person.Name), "version": n, "voiceLocked": person.VoiceLocked, "model": voice.Model, "speed": person.Speed, "language": professionalText(person.Language), "available": true}
	if a.Action == "voice" {
		return productionResult{Data: data, Version: b.version}, nil
	}
	args["format"], args["text"] = "audio", p.Text
	plan, err := s.mcpPersonaProduction(ctx, a.UserID, args)
	if err != nil {
		return out, err
	}
	if len(plan.Jobs) != 1 {
		return out, BadAuthRequest("每个配音步骤仅支持一段文字，请分句提交")
	}
	id := productionPersonaJobID(a)
	req := plan.Jobs[0].Request
	if req.Type != "canvas_audio" || req.ProjectID != "" || req.Input["replay"] != nil || taskInputUsesCustomChannel(req.Input) || taskInputUsesWorkflowProvider(req.Input) {
		return out, Forbidden("此声线不支持受控配音")
	}
	req.admission = &taskAdmission{ID: id, MaxCharge: mcpCreativeMaxAmount}
	req.creationPrepare = &creationTaskPreparation{}
	task, err := s.CreateTask(a.UserID, req)
	if err != nil {
		return out, err
	}
	order := req.creationPrepare.Order
	if order == nil || order.Capability != "audio" || order.BillingMode == "per_second" || !order.ChargeLimitSet || order.ChargeLimitMicrocredits != task.AuthorizedChargeMicrocredits {
		return out, BadAuthRequest("当前声线缺少可确定的收费上限，请在数字人工作台确认或选择可封顶的计费方式")
	}
	var input map[string]any
	if err = json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return out, err
	}
	config, _ := input["config"].(map[string]any)
	signature, err := s.repo.CreationPriceSignature(task, stringValue(config["channelId"]), stringValue(config["model"]))
	if err != nil {
		return out, err
	}
	data["text"] = professionalText(p.Text)
	out = productionResult{Data: data, NativeJobID: id, QuoteMicrocredits: order.ChargeLimitMicrocredits, Version: creationHash([]any{b.source.Version, p.Text, videoSeriesBinding(task, order), cloudAgentQuoteHash(order), signature})}
	if a.Mode == "prepare" {
		return out, nil
	}
	if err = checkPersonaApproval(a, out); err != nil {
		return productionResult{}, err
	}
	if err = s.protectTaskSecrets(input); err != nil {
		return productionResult{}, err
	}
	raw, err := json.Marshal(input)
	if err != nil {
		return productionResult{}, err
	}
	task.InputJSON, task.BillingOrderID, task.SubmissionHash = string(raw), order.ID, a.Binding.InputDigest
	policy, err := s.RuntimePolicy()
	if err != nil {
		return productionResult{}, err
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	err = s.runnerRepo(a.State).WithContext(ctx).Transaction(func(tx *repository.Repository) error {
		if err := tx.CheckCloudAgentRunner(a.UserID, a.RunID); err != nil {
			return err
		}
		if err := bindProductionJob(tx, a, id); err != nil {
			return err
		}
		if err := s.recheckProductionPersona(tx, a, p); err != nil {
			return err
		}
		if err := requireStoredFileCapacityWhileLocked(tx, a.UserID, task.Type, policy); err != nil {
			return err
		}
		if err := checkCreationPriceSignature(tx, task, signature); err != nil {
			return err
		}
		if err := bindRequiredProductionTask(tx, task, order, a.Domain, id); err != nil {
			return err
		}
		return createTaskWithStorageQuotaRepository(tx, task, order, policy)
	})
	if err != nil {
		return productionResult{}, creationError(err)
	}
	s.wakeTaskDispatcher()
	out.TaskID, out.OrderID, out.Pending = id, order.ID, true
	return out, nil
}

func (s *Service) pollProductionPersona(ctx context.Context, a productionAction) (productionResult, error) {
	var out productionResult
	b := a.Binding
	if b == nil || a.UserID == "" || b.UserID != a.UserID || b.Domain != "persona" || b.ProductionID != a.ProductionID || b.NativeJobID == "" || b.ApprovalID == "" {
		return out, Forbidden("缺少原制作任务的身份")
	}
	repo := s.repo.WithContext(ctx)
	link, err := repo.AgentProductionJobLink(b.UserID, b.Domain, b.NativeJobID, jobBudgetKey(b.Domain, b.NativeJobID))
	if err != nil {
		return out, err
	}
	if link == nil || link.ObjectID != b.ID || link.ApprovalID != b.ApprovalID || link.InputDigest != b.InputDigest || link.ProductionID != b.ProductionID {
		return out, Forbidden("找不到已批准任务的原始派单记录，请先核对原任务")
	}
	if b.Action == "speech" {
		task, order, e := repo.TaskWithBillingForUser(b.UserID, b.NativeJobID)
		if e != nil {
			return out, e
		}
		if order == nil || order.UserID != task.UserID || order.ID != task.BillingOrderID || task.Type != "canvas_audio" || task.SubmissionHash != b.InputDigest {
			return out, creationConflict("配音任务或订单与授权不一致")
		}
		out = productionResult{NativeJobID: task.ID, TaskID: task.ID, OrderID: order.ID, Version: b.ObjectVersion, QuoteMicrocredits: b.AuthorizedMicrocredits}
		data := map[string]any{"status": task.Status, "taskId": task.ID}
		out.Data = data
		switch task.Status {
		case model.TaskStatusRunning, model.TaskStatusQueued:
			out.Pending = true
		case model.TaskStatusSucceeded:
			id := mcpWorkResourceID(task)
			if id == "" || order.Status != model.BillingStatusSettled {
				return out, creationConflict("配音任务缺少完整回执，请先核对原订单")
			}
			r, err := repo.ResourceForUser(b.UserID, id)
			if err != nil || r.Status != model.ResourceStatusReady || r.Kind != "audio" || r.Size <= 0 {
				return out, NotFound("配音资源不可用，请检查原任务")
			}
			out.ReceiptRef = id
			data["resourceId"] = id
		default:
			return out, creationConflict("配音没有完成，请核对原始任务与订单")
		}
		return out, nil
	}
	v, err := s.GetVideoSeries(b.UserID, b.NativeJobID)
	if err != nil {
		return out, err
	}
	if v.Plan.ProjectID != b.ProjectID {
		return out, videoSeriesConflict()
	}
	return s.productionSeriesProgress(b.UserID, v, nil, true)
}

// Return only a selected part or a compact roll-up. Do not expose scripts,
// raw task input, voice credentials, temporary media URLs or the entire plan.
func (s *Service) productionSeriesProgress(userID string, v *VideoSeriesView, index *int, poll bool) (productionResult, error) {
	var done int
	var failed []int
	for i, part := range v.State.Parts {
		if part.Status == "done" {
			done++
		}
		if part.Status == "failed" {
			failed = append(failed, i)
		}
	}
	data := map[string]any{"seriesId": v.ID, "status": v.Status, "version": v.Version, "stage": v.State.Stage, "completed": done, "total": len(v.State.Parts), "failed": failed, "merge": v.Plan.Merge}
	out := productionResult{Data: data, NativeJobID: v.ID, Version: fmt.Sprint(v.Version)}
	row := &model.VideoSeries{ID: v.ID, UserID: userID, ProjectID: v.Plan.ProjectID, Source: v.Plan.Source}
	if index != nil {
		if *index < 0 || *index >= len(v.State.Parts) {
			return out, BadAuthRequest("镜头序号超出制作计划")
		}
		part := v.State.Parts[*index]
		data["partIndex"], data["partStatus"] = *index, part.Status
		if part.TaskID != "" {
			task, id, err := s.videoSeriesResult(row, part.TaskID, false)
			if err != nil {
				return out, err
			}
			data["partTaskId"], data["taskStatus"] = task.ID, task.Status
			if id != "" {
				data["partResourceId"] = id
			}
		}
	}
	switch v.Status {
	case "done":
		if done != len(v.State.Parts) {
			return out, videoSeriesConflict()
		}
		if v.Plan.Merge {
			task, id, err := s.videoSeriesResult(row, v.State.MergeTaskID, true)
			if err != nil {
				return out, err
			}
			if id == "" || id != v.State.OutputResourceID {
				return out, videoSeriesConflict()
			}
			info, err := s.videoSeriesVideoInfo(userID, id)
			if err != nil {
				return out, err
			}
			data["durationMs"], data["resourceId"], data["mergeTaskId"] = info.DurationMs, id, task.ID
			out.ReceiptRef = id
		} else {
			// A collection of separate clips is not an adopted master.
			var ids, resources []string
			for _, part := range v.State.Parts {
				ids = append(ids, part.TaskID)
				resources = append(resources, part.ResourceID)
			}
			tasks, err := s.repo.TasksForUserIDs(userID, ids)
			if err != nil {
				return out, err
			}
			rows, err := s.repo.ResourcesForUserIDs(userID, resources)
			if err != nil {
				return out, err
			}
			ready := map[string]bool{}
			for _, r := range rows {
				ready[r.ID] = r.Kind == "video" && r.Size > 0 && r.Status == model.ResourceStatusReady
			}
			for _, part := range v.State.Parts {
				task := tasks[part.TaskID]
				if task == nil || task.ProjectID != v.Plan.ProjectID || task.Type != "canvas_video" || task.Status != model.TaskStatusSucceeded ||
					mcpWorkResourceID(task) != part.ResourceID || !ready[part.ResourceID] {
					return out, videoSeriesConflict()
				}
			}
			data["resourceIds"] = resources
			out.ReceiptRef = v.ID
			if len(resources) == 1 {
				out.ReceiptRef = resources[0]
			}
		}
	case "running", "cancelling":
		out.Pending = poll
	case "paused", "quoted":
		out.Waiting = poll
	case "failed", "cancelled":
		data["reason"] = professionalText(v.State.Error)
		if poll {
			return out, creationConflict("连续制作已停止，请核对保留片段、原始任务与订单")
		}
	default:
		return out, videoSeriesConflict()
	}
	return out, nil
}
