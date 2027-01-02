package app

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func (s *Service) loadProductionControl(repo *repository.Repository, userID string, st *cloudAgentRuntime, call cloudAgentCall) (productionAction, productionPayload, error) {
	var ref struct {
		OperationKey string `json:"operationKey"`
	}
	var a productionAction
	var p productionPayload
	if err := decodeCloudAgentJSONObject(call.Function.Arguments, &ref); err != nil || len(ref.OperationKey) > 80 || ref.OperationKey == "" {
		return a, p, BadAuthRequest("请使用本轮制作预览的操作号")
	}
	head, err := activeProduction(repo, userID, st)
	if err != nil {
		return a, p, err
	}
	b, err := repo.AgentProductionBinding(userID, ref.OperationKey)
	if err != nil {
		return a, p, err
	}
	if b.ProductionID != head.ID || b.RunID != st.RuntimeRunID || b.PlanRevision != st.PlanRevision || b.Domain == "budget" || b.Domain == "control" {
		return a, p, creationConflict("请使用当前作品和计划步骤的制作预览")
	}
	p, err = decodeProductionPayload(b)
	if err != nil {
		return a, p, err
	}
	a = p.Action
	a.UserID, a.RunID, a.ProductionID, a.OperationKey, a.Binding, a.Mode, a.State = userID, b.RunID, head.ID, b.OperationKey, b, "execute", st
	if st.Approval != nil {
		a.ApprovalID = st.Approval.ID
	}
	if b.ApprovalID == "" && (head.AuthorizationRevision != p.AuthorizationRevision || productionQuoteExpired(b)) {
		return a, p, creationConflict("制作授权或报价已过期，请按新版本重新准备")
	}
	if b.ApprovalID != "" && b.ApprovalID != a.ApprovalID {
		return a, p, creationConflict("原操作已获审批，请查询原任务")
	}
	return a, p, s.checkProductionScope(st, a)
}

func (s *Service) requestProductionApproval(run *model.CloudAgentExecution, st *cloudAgentRuntime, call cloudAgentCall) error {
	st.RuntimeRunID = run.ID
	repo := s.runnerRepo(st)
	a, p, err := s.loadProductionControl(repo, run.UserID, st, call)
	if err == nil {
		err = s.checkProductionRunSpend(run.UserID, a.ProductionID, run.ID, st, p.Prepared.QuoteMicrocredits)
	}
	if err != nil {
		return repo.MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
			cloudAgentRecordToolResult(current, st, call, nil, err)
			return cloudAgentSave(current, st)
		})
	}
	target := firstNonEmpty(a.ObjectID, a.ProjectID, st.Request.CanvasID, a.StepID)
	title := a.Domain + " · " + a.Action
	for _, item := range st.Plan {
		if item.ID == a.StepID {
			title = item.Title
			break
		}
	}
	summary := fmt.Sprintf("本次费用上限 %.6f 积分。仅批准当前步骤，变更输入或返工需重新确认。", float64(a.Binding.AuthorizedMicrocredits)/float64(CreditScale))
	details := productionApprovalFacts(a, p.Prepared)
	if label := productionActionTitle(a); label != "" {
		summary = label + "。" + summary
	}
	preview := cloudAgentApprovalPreview{Kind: "production", Title: title, Description: summary, Items: []cloudAgentApprovalPreviewItem{{Operation: call.Function.Name, NodeTitle: target, NodeTypeLabel: "专业制作", Summary: productionActionTitle(a), Details: details}}}
	if a.Domain == "canvas" || a.Domain == "previs" {
		var native cloudAgentApprovalPreview
		raw, e := json.Marshal(p.Prepared.Data)
		if e == nil && json.Unmarshal(raw, &native) == nil && len(native.Items) > 0 {
			preview.Items = native.Items
			preview.Description = summary + " " + native.Description
		}
	}
	return repo.MutateCloudAgent(run.UserID, run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		id := fmt.Sprintf("%s-%d-%d", run.ID, st.Step, st.CallIndex)
		st.Approval = &cloudAgentApproval{ID: id, Call: call, CallHash: cloudAgentApprovalCallHash(call), Preview: preview}
		st.PiResumePrompt = ""
		current.Status = "waiting_approval"
		st.event(run.ID, "approval_requested", map[string]any{"approvalId": id, "callId": call.ID, "toolName": call.Function.Name, "arguments": json.RawMessage(call.Function.Arguments), "preview": preview, "text": summary})
		return cloudAgentSave(current, st)
	})
}

func (s *Service) executeProductionControl(repo *repository.Repository, userID string, st *cloudAgentRuntime, call cloudAgentCall) (any, error) {
	approval := st.Approval
	if approval == nil || approval.ID == "" || approval.Call.ID != call.ID || approval.Decision != "approve" || st.Decisions[approval.ID] != "approve" || approval.CallHash != cloudAgentApprovalCallHash(call) {
		return nil, Forbidden("尚未确认本次专业制作")
	}
	a, p, err := s.loadProductionControl(repo, userID, st, call)
	if err != nil {
		return nil, err
	}
	obs := &productionObservation{action: a}
	st.productionObservation = obs
	b := a.Binding
	if b.ApprovalID != "" {
		obs.result = p.Result
		if p.Failure != "" {
			return nil, BadAuthRequest(p.Failure)
		}
		if b.ReceiptRef != "" || p.Result.Pending || p.Result.Waiting {
			if obs.result.ReceiptRef == "" {
				obs.result.ReceiptRef = b.ReceiptRef
			}
			return productionResponse(b, obs.result), nil
		}
		// The dispatch may have crossed the transaction boundary. Never
		// purchase it a second time after an interruption.
		if b.NativeJobID == "" {
			// An async admission may have committed the private grant and
			// job link immediately before the runner lost its connection.
			restoreErr := repo.Transaction(func(tx *repository.Repository) error {
				return restoreProductionJob(tx, b)
			})
			if restoreErr != nil {
				return nil, restoreErr
			}
		}
		if b.NativeJobID != "" || b.TaskID != "" {
			obs.result = productionResult{Pending: true, NativeJobID: b.NativeJobID, TaskID: b.TaskID}
			return productionResponse(b, obs.result), nil
		}
		return nil, creationConflict("原操作已取得授权，提交状态待核对，禁止自动重发")
	}
	b.ApprovalID = a.ApprovalID
	if err = repo.Transaction(func(tx *repository.Repository) error {
		if e := tx.CheckCloudAgentRunner(a.UserID, a.RunID); e != nil {
			return e
		}
		header, e := tx.AgentProduction(userID, a.ProductionID, true)
		if e != nil {
			return e
		}
		if header.AuthorizationRevision != p.AuthorizationRevision || header.PauseRequested || header.StopRequested || productionQuoteExpired(b) {
			return creationConflict("制作授权已变更")
		}
		return reserveProductionAction(tx, b, st)
	}); err != nil {
		return nil, err
	}
	handler := s.productionDomain(a.Domain)
	if handler == nil {
		return nil, Forbidden("未注册的专业模块")
	}
	result, execErr := handler(productionContext(st), a)
	obs.result = result
	if execErr == nil && result.Pending && result.NativeJobID == "" && result.TaskID == "" && b.NativeJobID == "" {
		execErr = creationConflict("缺少原作业回执，请核实后继续")
	}
	if execErr == nil && !result.Pending && !result.Waiting && strings.TrimSpace(result.ReceiptRef) == "" {
		execErr = creationConflict("未取得真实制作回执，已停止推进")
	}
	if execErr != nil {
		p.Failure = cloudAgentSafeToolError(execErr)
	}
	p.Result = result
	raw, e := json.Marshal(p)
	if e != nil || len(raw) > 256<<10 {
		return nil, BadAuthRequest("制作回执过大，请核对原任务")
	}
	b.PayloadJSON = string(raw)
	b.TaskID = firstNonEmpty(b.TaskID, result.TaskID)
	b.OrderID = firstNonEmpty(b.OrderID, result.OrderID)
	b.NativeJobID = firstNonEmpty(b.NativeJobID, result.NativeJobID)
	if execErr == nil && !result.Pending {
		b.ReceiptRef = firstNonEmpty(b.ReceiptRef, result.ReceiptRef)
	}
	if e = repo.SaveAgentProductionBinding(b, b.Revision); e != nil {
		return nil, e
	}
	if execErr != nil {
		return nil, execErr
	}
	return productionResponse(b, result), nil
}

func productionResponse(b *model.AgentProductionBinding, v productionResult) any {
	return map[string]any{"bindingId": b.ID, "domain": b.Domain, "action": b.Action, "stepId": b.StepID, "result": v, "pending": v.Pending, "waiting": v.Waiting, "receiptRef": b.ReceiptRef}
}

func productionQuoteExpired(b *model.AgentProductionBinding) bool {
	var payload struct {
		Prepared struct {
			ExpiresAtUnix int64 `json:"expiresAtUnix"`
		} `json:"prepared"`
	}
	if json.Unmarshal([]byte(b.PayloadJSON), &payload) != nil {
		return true
	}
	now := time.Now()
	if expiration := payload.Prepared.ExpiresAtUnix; expiration > 0 && now.Unix() >= expiration {
		return true
	}
	duration := 30 * time.Minute
	if b.Domain == "ecommerce" {
		duration = 10 * time.Minute
	}
	return !now.Before(b.CreatedAt.Add(duration))
}

func restoreProductionJob(tx *repository.Repository, b *model.AgentProductionBinding) error {
	if b.NativeJobID != "" {
		return nil
	}
	grant, e := tx.AgentProductionBinding(b.UserID, productionBudgetKey("grant", b.OperationKey))
	if e != nil || grant.NativeJobID == "" {
		return e
	}
	if e = verifyProductionGrant(tx, b); e != nil {
		return e
	}
	link, e := tx.AgentProductionJobLink(b.UserID, b.Domain, grant.NativeJobID, jobBudgetKey(b.Domain, grant.NativeJobID))
	if e != nil {
		return e
	}
	if link == nil || link.ObjectID != b.ID || link.RunID != b.RunID || link.ProductionID != b.ProductionID || link.ApprovalID != b.ApprovalID || link.InputDigest != b.InputDigest {
		return creationConflict("原任务与审批不对应")
	}
	b.NativeJobID = grant.NativeJobID
	return tx.SaveAgentProductionBinding(b, b.Revision)
}

// The action label and consequences come from the bound action. Never
// rely on a model's free-form checklist title to describe a paid change.
func productionActionTitle(a productionAction) string {
	domain := map[string]string{"ecommerce": "电商", "persona": "数字人", "drama": "短剧", "render": "合成", "remake": "解析与复刻", "quality": "质检", "assets": "资产", "rework": "补拍", "canvas": "画布", "previs": "三维预演"}[a.Domain]
	op := map[string]string{
		"planning": "提交策划", "images": "制作图片", "batch_control": "处理图片批次", "queue_control": "处理制作清单", "adopt": "采用指定版本",
		"video_evidence": "提取视频证据", "video_quality": "提交成片检查", "script_save": "保存分镜脚本", "speech": "生成口播", "series": "启动连续制作",
		"pause": "暂停后续任务", "cancel": "取消任务", "revoke": "撤销授权", "requote": "重新报价", "retake": "重新制作指定片段",
		"start": "启动排产", "approve_sample": "确认样片", "approve_episode": "确认指定集", "release_media": "放行媒体制作", "voice_batch": "生成配音",
		"voice_adopt": "更新配音采用", "voice_cancel": "取消剩余配音", "render_start": "合成候选", "render_adopt": "采用成片", "compose": "合成候选",
		"create": "创建", "patch": "修改场景", "frame": "调整归组", "extract": "专业拆镜与取证", "ocr_save": "按回读文字另存图片", "canvas_draft": "写入画布草稿（不生成）", "adapt": "另存改编稿", "scan": "检查片段", "review": "登记审片决定",
	}[a.Action]
	return domain + " · " + firstNonEmpty(op, "确认操作")
}

func productionApprovalFacts(a productionAction, q productionResult) []string {
	out := []string{}
	if a.SourceIndex != nil {
		src := a.State.Request.ProfessionalSources[*a.SourceIndex]
		out = append(out, "已选资料 "+src.ID)
		if src.SubID != "" {
			out = append(out, "选定款式或造型 "+src.SubID)
		}
	}
	if q.ExpiresAtUnix > 0 {
		out = append(out, "报价截止 "+time.Unix(q.ExpiresAtUnix, 0).UTC().Format(time.RFC3339))
	}
	if a.Domain == "remake" {
		if data, ok := q.Data.(map[string]any); ok {
			for _, field := range [][2]string{{"resourceId", "原始素材"}, {"effect", "处理方式"}, {"extractAudio", "提取音频"}, {"renderedResourceId", "对照成片"}, {"comparisonScope", "对照范围"}, {"mediaId", "拆镜任务"}, {"actualMode", "实际分析模式"}, {"notice", "提示"}, {"kind", "草稿类型"}, {"title", "标题"}, {"firstShot", "起始镜号"}, {"shots", "镜头数"}, {"savedResourceId", "另存参考图"}, {"original", "原文字"}, {"readback", "预览回读"}, {"previewSha256", "预览摘要"}} {
				if value, ok := data[field[0]]; ok {
					out = append(out, field[1]+" "+truncateRunes(fmt.Sprint(value), 240))
				}
			}
		}
	}
	var args map[string]any
	_ = json.Unmarshal(a.Params, &args)
	if a.Domain == "remake" && a.Action == "canvas_draft" && stringValue(args["prompt"]) != "" {
		out = append(out, "提示词 "+truncateRunes(stringValue(args["prompt"]), 700))
	}
	if nested, ok := args["plan"].(map[string]any); ok {
		args = nested
	}
	for _, k := range []struct{ key, label string }{
		{"control", "批次操作"}, {"decision", "审片决定"}, {"sampleFirst", "先做样稿"}, {"model", "模型"}, {"modelKey", "模型"}, {"logicalModelId", "模型"},
		{"skuId", "商品款式"}, {"episodeLimit", "限定集数"}, {"episodeIds", "指定集"}, {"partIndex", "片段序号（从 0 起）"}, {"durationMs", "时长（毫秒）"},
		{"totalSeconds", "时长（秒）"}, {"width", "宽度"}, {"height", "高度"}, {"ratio", "画幅"}, {"resolution", "分辨率"},
		{"text", "口播"}, {"name", "名称"}, {"shotId", "镜头"}, {"segmentId", "片段"}, {"newVersionId", "采用版本"}, {"outputIndex", "输出序号（从 0 起）"},
		{"imageIds", "图位"}, {"variants", "商品与语言"}, {"lines", "配音句"}, {"clips", "剪辑片段"}, {"parts", "视频分段"}, {"shotIds", "参考镜头"}, {"shots", "分镜"},
	} {
		if len(out) >= 11 {
			break
		}
		value, ok := args[k.key]
		if !ok {
			continue
		}
		var text string
		switch v := value.(type) {
		case []any:
			text = fmt.Sprintf("%d 项", len(v))
			if k.key == "variants" {
				for _, entry := range v {
					if row, ok := entry.(map[string]any); ok {
						text += " " + stringField(row, "skuId") + "/" + stringField(row, "language")
					}
				}
			} else if k.key == "episodeIds" || k.key == "imageIds" || k.key == "shotIds" {
				text += " " + fmt.Sprint(v)
			}
		case string:
			text = v
		case float64:
			text = fmt.Sprint(v)
		case bool:
			text = "否"
			if v {
				text = "是"
			}
		}
		if text != "" {
			out = append(out, k.label+" "+truncateRunes(text, 700))
		}
	}
	return append(out, "仅此版本有效，已提交的任务需按原订单核对")
}
