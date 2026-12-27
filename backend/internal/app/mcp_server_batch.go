package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"yingce/backend/internal/model"
)

const mcpBatchLimit = 20

func validateMCPBatchIDs(ids []string) error {
	if len(ids) < 1 || len(ids) > mcpBatchLimit {
		return BadAuthRequest("每批需要 1 到 20 个 ID")
	}
	seen := map[string]bool{}
	for _, id := range ids {
		if err := validateCloudAgentID(id, "操作 ID", 36); err != nil {
			return err
		}
		if seen[id] {
			return BadAuthRequest("同一批次不能重复使用 ID")
		}
		seen[id] = true
	}
	return nil
}

func (s *Service) mcpQuoteGeneration(ctx context.Context, p *MCPAccessPrincipal, raw json.RawMessage) (any, error) {
	plan, err := s.planMCPGeneration(ctx, p, raw, true)
	if err != nil {
		return nil, err
	}
	var amount int64
	var mode string
	if plan.order != nil {
		amount, mode = plan.order.AmountMicrocredits, plan.order.BillingMode
	}
	return map[string]any{"modelName": plan.name, "amountMicrocredits": amount, "amountCredits": float64(amount) / float64(CreditScale), "billingMode": mode, "estimated": mode == "token", "binding": false, "taskSubmitted": false}, nil
}

func mcpBatchItemError(index int, err error) error {
	var field *cloudAgentFieldArgumentError
	if errors.As(err, &field) {
		return cloudAgentFieldErrorWithAllowed(fmt.Sprintf("items[%d].%s", index, field.Field), field.Issue, field.Error(), field.AllowedValues)
	}
	return err
}

func (s *Service) mcpPrepareBatch(ctx context.Context, p *MCPAccessPrincipal, raw json.RawMessage) (any, error) {
	var batch struct {
		CanvasID   string                       `json:"canvasId"`
		MaxCredits json.RawMessage              `json:"maxCredits"`
		Items      []map[string]json.RawMessage `json:"items"`
	}
	if err := decodeCloudAgentJSONObject(string(raw), &batch); err != nil {
		return nil, cloudAgentJSONArgumentError(err)
	}
	limit, err := mcpGenerationBudget(batch.MaxCredits)
	if err != nil {
		return nil, err
	}
	if len(batch.Items) < 1 || len(batch.Items) > mcpBatchLimit {
		return nil, BadAuthRequest("每批可准备 1 到 20 项生成")
	}
	canvasID, _ := json.Marshal(batch.CanvasID)
	var plans []*mcpGenerationPlan
	keys, targets := map[string]bool{}, map[string]bool{}
	var total int64
	var replayed int
	for i, item := range batch.Items {
		if item == nil {
			return nil, BadAuthRequest("生成参数不能为空")
		}
		item["canvasId"] = canvasID
		body, err := json.Marshal(item)
		if err != nil {
			return nil, err
		}
		plan, err := s.planMCPGeneration(ctx, p, body, false)
		if err != nil {
			return nil, mcpBatchItemError(i, err)
		}
		if keys[plan.row.IdempotencyKey] {
			return nil, cloudAgentFieldError(fmt.Sprintf("items[%d].idempotencyKey", i), "duplicate", "每项需要独立的幂等键")
		}
		keys[plan.row.IdempotencyKey] = true
		var amount int64
		if plan.media == nil {
			replayed++
			var data mcpPreparedGeneration
			if json.Unmarshal([]byte(plan.row.PreparedJSON), &data) != nil || data.Prepared == nil {
				return nil, creationConflict("无法核对原操作报价")
			}
			amount = data.Prepared.Quote.AmountMicrocredits
		} else {
			if targets[plan.media.Args.NodeID] {
				return nil, cloudAgentFieldError(fmt.Sprintf("items[%d].nodeId", i), "duplicate", "同一批次不能重复写入同一节点")
			}
			targets[plan.media.Args.NodeID] = true
			if plan.order != nil {
				amount = plan.order.AmountMicrocredits
			}
		}
		if amount < 0 || amount > limit-total {
			return nil, cloudAgentFieldError("maxCredits", "budget_exceeded", "批量总报价超过积分上限，未写入新草稿")
		}
		total += amount
		plans = append(plans, plan)
	}
	if replayed > 0 && replayed != len(plans) {
		return nil, creationConflict("请分别处理已准备的操作和新请求，或使用原批次参数重试")
	}
	if replayed == 0 {
		for _, plan := range plans {
			args := plan.media.Args
			if targets[args.SourceNodeID] {
				return nil, BadAuthRequest("同批草稿不能作为生成来源")
			}
			for _, ref := range args.ReferenceNodeIDs {
				if targets[ref] {
					return nil, BadAuthRequest("同批草稿不能互为参考，请分批准备")
				}
			}
		}
		if err := s.persistMCPGenerations(ctx, p, plans); err != nil {
			return nil, err
		}
	}
	ids := make([]string, 0, len(plans))
	items := make([]map[string]any, 0, len(plans))
	for _, plan := range plans {
		view, err := mcpOperationView(plan.row)
		if err != nil {
			return nil, err
		}
		ids = append(ids, plan.row.ID)
		items = append(items, map[string]any{"operationId": plan.row.ID, "status": plan.row.Status, "quote": view["quote"], "modelName": view["modelName"], "taskIds": view["taskIds"]})
	}
	return map[string]any{"items": items, "operationIds": ids, "amountMicrocredits": total, "amountCredits": float64(total) / float64(CreditScale), "approvalUrl": "/mcp?batch=" + strings.Join(ids, ",")}, nil
}

func (s *Service) mcpGenerationRows(ctx context.Context, userID string, ids []string) ([]*model.MCPOperation, error) {
	if err := validateMCPBatchIDs(ids); err != nil {
		return nil, err
	}
	rows, err := s.repo.WithContext(ctx).MCPGenerationBatch(userID, ids)
	if err != nil {
		return nil, err
	}
	if len(rows) != len(ids) {
		return nil, NotFound("部分生成请求已不可用")
	}
	byID := map[string]*model.MCPOperation{}
	for i := range rows {
		row := &rows[i]
		if row.CanvasID != rows[0].CanvasID || row.TokenID != rows[0].TokenID || row.CredentialID != rows[0].CredentialID {
			return nil, BadAuthRequest("同批生成须使用同一客户端、授权和画布")
		}
		byID[row.ID] = row
	}
	ordered := make([]*model.MCPOperation, 0, len(ids))
	for _, id := range ids {
		ordered = append(ordered, byID[id])
	}
	return ordered, nil
}

func (s *Service) MCPBatchPreview(ctx context.Context, userID string, ids []string) ([]map[string]any, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	rows, err := s.mcpGenerationRows(ctx, userID, ids)
	if err != nil {
		return nil, err
	}
	items := make([]map[string]any, 0, len(ids))
	for _, row := range rows {
		view, err := mcpOperationView(row)
		if err != nil {
			return nil, err
		}
		items = append(items, view)
	}
	return items, nil
}

// Each submission owns a durable single-task receipt. An interrupted call may
// be repeated with the same IDs, including those already submitted.
func (s *Service) mcpSubmitBatch(ctx context.Context, p *MCPAccessPrincipal, ids []string) (any, error) {
	rows, err := s.mcpGenerationRows(ctx, p.UserID, ids)
	if err != nil {
		return nil, err
	}
	if !p.ownsMCPOperation(rows[0]) || !p.AllowCanvas(rows[0].CanvasID) {
		return nil, NotFound("生成请求不可用")
	}
	items := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		item := map[string]any{"operationId": row.ID, "status": row.Status}
		if row.Status == model.MCPOperationRejected || row.Status == model.MCPOperationPendingApproval {
			item["skipped"] = true
		} else if value, err := s.MCPSubmitGeneration(ctx, p, row.ID); err != nil {
			item["error"] = MCPToolError(err)
		} else {
			view := value.(map[string]any)
			item["status"], item["taskIds"] = view["status"], view["taskIds"]
		}
		items = append(items, item)
	}
	return map[string]any{"items": items}, nil
}

func (s *Service) mcpTaskPage(ctx context.Context, p *MCPAccessPrincipal, canvasID string, ids []string, page int) (any, error) {
	rows, err := s.repo.WithContext(ctx).MCPTaskSummaries(p.UserID, canvasID, ids, page, p.operationClientID())
	if err != nil {
		return nil, err
	}
	hasMore := len(rows) > 50
	if hasMore {
		rows = rows[:50]
	}
	byID := map[string]map[string]any{}
	items := []map[string]any{}
	for _, row := range rows {
		if !p.AllowCanvas(row.ProjectID) {
			continue
		}
		item := map[string]any{"taskId": row.ID, "canvasId": row.ProjectID, "type": row.Type, "status": row.Status, "progress": row.Progress, "stage": row.Stage, "createdAt": row.CreatedAt, "updatedAt": row.UpdatedAt}
		if len(ids) == 0 {
			items = append(items, item)
		} else {
			byID[row.ID] = item
		}
	}
	for _, id := range ids {
		item := byID[id]
		if item == nil {
			item = map[string]any{"taskId": id, "unavailable": true}
		}
		items = append(items, item)
	}
	return map[string]any{"items": items, "page": page, "hasMore": hasMore}, nil
}

func (s *Service) mcpWaitTask(ctx context.Context, p *MCPAccessPrincipal, id string, seconds int) (any, error) {
	if seconds == 0 {
		seconds = 10
	}
	deadline := time.NewTimer(time.Duration(seconds) * time.Second)
	defer deadline.Stop()
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		rows, err := s.repo.WithContext(ctx).MCPTaskSummaries(p.UserID, "", []string{id}, 1, p.operationClientID())
		if err != nil {
			return nil, err
		}
		if len(rows) != 1 || !p.AllowCanvas(rows[0].ProjectID) {
			return nil, NotFound("任务不可用")
		}
		if rows[0].Status != model.TaskStatusQueued && rows[0].Status != model.TaskStatusRunning {
			return s.MCPGetTask(ctx, p, id)
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-deadline.C:
			return s.MCPGetTask(ctx, p, id)
		case <-ticker.C:
		}
	}
}
