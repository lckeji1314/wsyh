package app

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func (s *Service) productionDomain(domain string) productionHandler {
	switch domain {
	case "canvas":
		return s.productionCanvas
	case "ecommerce":
		return s.productionEcommerce
	case "persona":
		return s.productionPersona
	case "drama":
		return s.productionDrama
	case "previs":
		return s.productionPrevis
	case "remake":
		return s.productionRemake
	case "assets":
		return s.productionAssets
	case "quality":
		return s.productionQuality
	case "rework":
		return s.productionRework
	case "render":
		return s.productionRender
	}
	return nil
}

func productionContext(st *cloudAgentRuntime) context.Context {
	if st.runnerCtx != nil {
		return st.runnerCtx
	}
	return context.Background()
}

func activeProduction(repo *repository.Repository, userID string, st *cloudAgentRuntime) (*model.AgentProduction, error) {
	p := st.Request.Production
	if p == nil || p.ID == "" || st.RuntimeRunID == "" {
		return nil, Forbidden("未绑定专业制作")
	}
	row, err := repo.AgentProduction(userID, p.ID, false)
	if err != nil {
		return nil, err
	}
	run, err := repo.CloudAgentControl(userID, st.RuntimeRunID)
	if err != nil {
		return nil, err
	}
	if row.StopRequested || row.PauseRequested || row.BranchID != st.Request.BranchID || row.ScopeDigest != productionScope(st.Request) || row.ConversationID != firstNonEmpty(run.ConversationID, run.ID) || run.CleanupPending || (run.Status != "running" && run.Status != "queued") {
		return nil, creationConflict("当前制作已暂停、结束或授权范围改变")
	}
	return row, nil
}

func (s *Service) checkProductionScope(st *cloudAgentRuntime, a productionAction) error {
	if st.Request.Production == nil || st.Request.Production.ID != a.ProductionID {
		return Forbidden("缺少本轮制作授权")
	}
	if st.Request.TargetScope != nil && a.Domain != "canvas" {
		return Forbidden("指定区域只允许画布操作")
	}
	if a.SourceIndex != nil && (*a.SourceIndex < 0 || *a.SourceIndex >= len(st.Request.ProfessionalSources)) {
		return BadAuthRequest("未绑定指定的专业来源")
	}
	if a.Domain == "drama" || a.Domain == "assets" || a.Domain == "quality" || a.Domain == "rework" {
		if a.ProjectID != st.Request.Production.ProjectID && !(a.ProjectID != "" && st.Request.Production.ProjectID == "" && s.directorDramaProjectAllowed(a.UserID, a.ProductionID, a.ProjectID)) {
			return Forbidden("操作超出已确认的制作项目")
		}
	}
	if a.Mode != "read" && st.Request.PermissionMode == "read_only" {
		return Forbidden("只读制作不能写入")
	}
	if !productionActionAllowed(a.Domain, a.Action, a.Mode) {
		return BadAuthRequest("专业操作不在当前目录中")
	}
	return validateProductionStep(st, a)
}

func cloudAgentHandleProduction(repo *repository.Repository, userID string, st *cloudAgentRuntime, call cloudAgentCall, services ...*Service) (any, error) {
	s := cloudAgentToolService(services)
	if st == nil || s == nil || repo == nil || !cloudAgentToolAllowed(st.Request, call.Function.Name) {
		return nil, Forbidden("当前工具未授权")
	}
	head, err := activeProduction(repo, userID, st)
	if err != nil {
		return nil, err
	}
	if call.Function.Name == tool.ProductionControl {
		return s.executeProductionControl(repo, userID, st, call)
	}
	var a productionAction
	if err := decodeCloudAgentJSONObject(call.Function.Arguments, &a); err != nil {
		return nil, cloudAgentJSONArgumentError(err)
	}
	a.UserID, a.RunID, a.ProductionID, a.State = userID, st.RuntimeRunID, head.ID, st
	if len(a.ProjectID) > 128 || len(a.ObjectID) > 256 || len(a.Version) > 256 || len(a.Params) > 32768 || len(a.StepID) > 64 ||
		(len(a.Params) > 0 && !strings.HasPrefix(strings.TrimSpace(string(a.Params)), "{")) {
		return nil, BadAuthRequest("制作参数无效或过长")
	}
	handler := s.productionDomain(a.Domain)
	if handler == nil || st.Request.TargetScope != nil && a.Domain != "canvas" {
		return nil, Forbidden("此专业领域不在授权范围")
	}
	switch call.Function.Name {
	case tool.ProductionRead:
		a.Mode = "read"
		if a.Action == "catalog" {
			return map[string]any{"domain": a.Domain, "actions": productionCatalog(a.Domain), "kind": head.Kind, "projectId": st.Request.Production.ProjectID, "productionId": head.ID}, nil
		}
	case tool.ProductionPrepare:
		a.Mode = "prepare"
	default:
		return nil, Forbidden("未知专业制作入口")
	}
	if err := s.checkProductionScope(st, a); err != nil {
		return nil, err
	}
	if a.Mode == "read" {
		return handler(productionContext(st), a)
	}
	a.OperationKey = "pa" + creationHash([]any{userID, a.RunID, head.AuthorizationRevision, st.PlanRevision, a})
	generation := 1
	old, err := repo.AgentProductionBinding(userID, a.OperationKey)
	// Reuse unexpired drafts exactly. An expired unapproved quote may
	// produce a successor, but an accepted action is never reissued.
	for err == nil && old.ApprovalID == "" && old.RunID == a.RunID && old.ProductionID == head.ID && productionQuoteExpired(old) {
		if generation >= 16 {
			return nil, creationConflict("预览多次失效，请更新制作计划")
		}
		generation++
		a.OperationKey = "pa" + creationHash([]string{a.OperationKey, old.ID})
		old, err = repo.AgentProductionBinding(userID, a.OperationKey)
	}
	if err == nil {
		if old.ProductionID != head.ID || old.RunID != a.RunID || old.ApprovalID != "" {
			return nil, creationConflict("已有审批或原任务，请先核对原结果")
		}
		p, err := decodeProductionPayload(old)
		if err != nil {
			return nil, err
		}
		return productionPreparation(old, p.Prepared), nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	result, err := handler(productionContext(st), a)
	if err != nil {
		return nil, err
	}
	if (result.ExpiresAtUnix > 0 && result.ExpiresAtUnix <= time.Now().Unix()) || result.QuoteMicrocredits < 0 || result.Pending || result.Waiting || result.Version == "" || len(result.Version) > 128 {
		return nil, BadAuthRequest("制作预览缺少有效版本或报价")
	}
	if err = s.checkProductionRunSpend(userID, head.ID, a.RunID, st, result.QuoteMicrocredits); err != nil {
		return nil, err
	}
	p := productionPayload{Action: a, Prepared: result, AuthorizationRevision: head.AuthorizationRevision}
	raw, err := json.Marshal(p)
	if err != nil || len(raw) > 128<<10 {
		return nil, BadAuthRequest("制作预览过大，请缩小范围")
	}
	b := &model.AgentProductionBinding{ID: newID(), UserID: userID, ProductionID: head.ID, RunID: a.RunID, StepID: a.StepID, OperationKey: a.OperationKey, Domain: a.Domain, Action: a.Action, ProjectID: a.ProjectID, ObjectID: a.ObjectID, ObjectVersion: result.Version, InputDigest: productionInputDigest(p), NativeJobID: result.NativeJobID, PlanRevision: st.PlanRevision, Generation: generation, AuthorizedMicrocredits: result.QuoteMicrocredits, PayloadJSON: string(raw)}
	if err := repo.CreateAgentProductionBinding(b); err != nil {
		return nil, err
	}
	return productionPreparation(b, result), nil
}

func productionPreparation(b *model.AgentProductionBinding, result productionResult) any {
	return map[string]any{"bindingId": b.ID, "stepId": b.StepID, "operationKey": b.OperationKey, "domain": b.Domain, "action": b.Action, "preview": result, "submitted": false, "approvalRequired": true}
}

func decodeProductionPayload(b *model.AgentProductionBinding) (productionPayload, error) {
	var p productionPayload
	dec := json.NewDecoder(strings.NewReader(b.PayloadJSON))
	dec.UseNumber()
	if err := dec.Decode(&p); err != nil || b.InputDigest != productionInputDigest(p) || b.Domain != p.Action.Domain || b.Action != p.Action.Action ||
		b.StepID != p.Action.StepID || b.ObjectVersion != p.Prepared.Version || b.AuthorizedMicrocredits != p.Prepared.QuoteMicrocredits ||
		b.ProjectID != p.Action.ProjectID || b.ObjectID != p.Action.ObjectID {
		return p, creationConflict("制作操作记录不完整，请核对原始回执")
	}
	return p, nil
}
