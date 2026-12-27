package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

type mcpGenerationInput struct {
	cloudAgentMediaArgs
	CanvasID       string  `json:"canvasId"`
	IdempotencyKey string  `json:"idempotencyKey"`
	MaxCredits     float64 `json:"maxCredits"`
}

type mcpPreparedGeneration struct {
	Version       int                      `json:"version"`
	TokenRevision int64                    `json:"tokenRevision"`
	CredentialID  string                   `json:"credentialId,omitempty"`
	Args          cloudAgentMediaArgs      `json:"args"`
	Request       CreateTaskRequest        `json:"request"`
	Prepared      *cloudAgentPreparedMedia `json:"prepared"`
	MaxCharge     int64                    `json:"maxChargeMicrocredits"`
	ApprovedAt    *time.Time               `json:"approvedAt,omitempty"`
	ModelName     string                   `json:"modelName"`
	References    []map[string]string      `json:"references"`
	TaskID        string                   `json:"taskId,omitempty"`
}

// MCP supplies explicit proposed options. They are shown verbatim in the
// independent approval; omitted fields inherit the existing draft only.
func resolveMCPMediaDraftOptions(a *cloudAgentMediaArgs, raw string, doc map[string]any) error {
	if a.ConfigurationChange != nil {
		return BadAuthRequest("MCP 生成直接填写待批准规格，不接受站内对话的 configurationChange")
	}
	_, options, err := cloudAgentMediaDraftConfiguration(*a, doc)
	if err != nil {
		return err
	}
	var supplied map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &supplied); err != nil {
		return err
	}
	change := &cloudAgentMediaConfigurationChange{}
	for _, field := range []string{"model", "size", "quality", "imageResolution", "imageParameters", "durationSeconds", "videoGenerateAudio", "videoPromptOptimization", "modelOperation", "modelParameters"} {
		if _, exists := supplied[field]; exists || field == "model" {
			change.Fields = append(change.Fields, field)
		}
	}
	a.ConfigurationChange = change
	watermark := a.VideoWatermark
	applyCloudAgentMediaDraftOptions(a, options)
	if _, exists := supplied["videoWatermark"]; exists {
		a.VideoWatermark = watermark
	}
	a.ConfigurationChange = nil
	return validateCloudAgentModelSelection(raw, *a)
}

// Parse the original JSON decimal before float normalization. Bound exponents
// before allocating a rational, and keep the browser's integer receipt exact.
func mcpGenerationBudget(raw json.RawMessage) (int64, error) {
	invalid := cloudAgentFieldError("maxCredits", "invalid_value", "积分上限须为正数，最小单位为 0.000001 积分，最多 9007199254.740991 积分")
	value := string(raw)
	if len(value) == 0 || len(value) > 64 || value[0] < '0' || value[0] > '9' || !json.Valid(raw) {
		return 0, invalid
	}
	if pos := strings.IndexAny(value, "eE"); pos >= 0 {
		exponent, err := strconv.Atoi(value[pos+1:])
		if err != nil || exponent < -64 || exponent > 64 {
			return 0, invalid
		}
	}
	amount, ok := new(big.Rat).SetString(value)
	if !ok {
		return 0, invalid
	}
	amount.Mul(amount, big.NewRat(CreditScale, 1))
	if !amount.IsInt() || amount.Sign() <= 0 || amount.Num().BitLen() > 53 {
		return 0, invalid
	}
	return amount.Num().Int64(), nil
}

// Only installations of a trust policy have separate canvas receipts.
// Existing manual authorizations continue sharing receipts at token scope.
func (p *MCPAccessPrincipal) operationClientID() string {
	if p != nil && p.TrustMode {
		return p.CredentialID
	}
	return ""
}

func (p *MCPAccessPrincipal) ownsMCPOperation(row *model.MCPOperation) bool {
	return p != nil && row != nil && row.UserID == p.UserID && row.TokenID == p.TokenID &&
		(!p.TrustMode || p.CredentialID != "") && row.CredentialID == p.operationClientID()
}

// Canvas operations used by other site features may have a GenerationID but
// no MCP receipt. Only filter tasks backed by a client-bound MCP operation.
func mcpCanvasTaskOperation(repo *repository.Repository, p *MCPAccessPrincipal, task *model.Task) (*model.MCPOperation, error) {
	if task.GenerationID == "" {
		return nil, nil
	}
	row, err := repo.MCPOperationForUser(p.UserID, task.GenerationID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if (p.TrustMode || row.CredentialID != "") && !p.ownsMCPOperation(row) {
		return nil, NotFound("当前客户端没有此画布任务")
	}
	return row, nil
}

func (s *Service) cancelMCPTask(ctx context.Context, p *MCPAccessPrincipal, taskID string) (*model.Task, error) {
	if err := s.ValidateMCPAccessPrincipal(p); err != nil {
		return nil, err
	}
	intent := model.TaskCancellationIntent{Source: model.TaskCancellationUserRequest, ActorID: p.UserID}
	return s.taskLifecycle().cancelTaskWithAuthorization(p.UserID, taskID, intent, nil, func(tx *repository.Repository) error {
		_, err := s.lockMCPAccessPrincipal(tx.WithContext(ctx), p)
		return err
	})
}

func (s *Service) requireMCPGenerationPrincipal(p *MCPAccessPrincipal, canvasID string) error {
	if err := s.ValidateMCPAccessPrincipal(p); err != nil {
		return err
	}
	if !p.HasScope("write") || !p.HasScope("generate") || !p.AllowCanvas(canvasID) {
		return Forbidden("MCP 未授权在此画布生成媒体")
	}
	_, err := s.repo.CanvasProjectForUser(p.UserID, canvasID)
	return err
}

type mcpGenerationPlan struct {
	row       *model.MCPOperation
	media     *cloudAgentMediaPlan
	request   CreateTaskRequest
	task      *model.Task
	order     *model.BillingOrder
	maxCharge int64
	name      string
}

func (s *Service) planMCPGeneration(ctx context.Context, principal *MCPAccessPrincipal, raw json.RawMessage, quoteOnly bool) (*mcpGenerationPlan, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(raw) > repository.MCPOperationArgumentsLimit {
		return nil, BadAuthRequest("MCP 生成参数过大")
	}
	var input mcpGenerationInput
	if err := decodeCloudAgentJSONObject(string(raw), &input); err != nil {
		return nil, cloudAgentJSONArgumentError(err)
	}
	if err := validateCloudAgentID(input.CanvasID, "画布 ID", 80); err != nil {
		return nil, err
	}
	if !quoteOnly {
		if err := validateCloudAgentID(input.IdempotencyKey, "幂等键", 160); err != nil {
			return nil, err
		}
	}
	if len(input.ReferenceTransientIDs) != 0 {
		return nil, BadAuthRequest("MCP 引用请先保存为当前账号的资源或画布节点")
	}
	if err := s.requireMCPGenerationPrincipal(principal, input.CanvasID); err != nil {
		return nil, err
	}
	var arguments map[string]any
	if err := json.Unmarshal(raw, &arguments); err != nil {
		return nil, err
	}
	var maxCharge int64
	if !quoteOnly {
		var budget struct {
			MaxCredits json.RawMessage `json:"maxCredits"`
		}
		if err := json.Unmarshal(raw, &budget); err != nil {
			return nil, err
		}
		var err error
		maxCharge, err = mcpGenerationBudget(budget.MaxCredits)
		if err != nil {
			return nil, err
		}
		// Keep the original hash format for ordinary values, including 1.001.
		amount := big.NewRat(maxCharge, CreditScale).FloatString(6)
		arguments["maxCredits"] = json.Number(strings.TrimRight(strings.TrimRight(amount, "0"), "."))
	}
	canonical, err := json.Marshal(arguments)
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(canonical)
	row := &model.MCPOperation{ID: newID(), UserID: principal.UserID, TokenID: principal.TokenID, CredentialID: principal.operationClientID(), SourceName: principal.SourceName, CanvasID: input.CanvasID,
		ToolName: "generate_media", IdempotencyKey: input.IdempotencyKey, ArgumentsJSON: string(canonical), ArgumentsHash: hex.EncodeToString(digest[:]),
		Status: model.MCPOperationPendingApproval, PreparedJSON: "{}", ResultJSON: "{}", TaskIDsJSON: "[]", ExpiresAt: time.Now().UTC().Add(cloudAgentMediaQuoteLifetime)}
	if !quoteOnly {
		if previous, readErr := s.repo.MCPOperationByKey(row.UserID, row.IdempotencyKey); readErr == nil {
			if !principal.ownsMCPOperation(previous) || previous.CanvasID != row.CanvasID || previous.ToolName != row.ToolName || previous.ArgumentsHash != row.ArgumentsHash {
				return nil, creationConflict("同一 MCP 幂等键已用于不同操作")
			}
			return &mcpGenerationPlan{row: previous}, nil
		} else if !errors.Is(readErr, gorm.ErrRecordNotFound) {
			return nil, readErr
		}
	}
	delete(arguments, "canvasId")
	delete(arguments, "idempotencyKey")
	delete(arguments, "maxCredits")
	mediaRaw, err := json.Marshal(arguments)
	if err != nil {
		return nil, err
	}
	call := cloudAgentCall{ID: row.ID}
	call.Function.Name, call.Function.Arguments = "generate_media", string(mediaRaw)
	state := &cloudAgentRuntime{Request: CloudAgentRequest{CanvasID: input.CanvasID}}
	state.Request.Budget.MaxCredits = input.MaxCredits
	req, plan, err := s.prepareCanvasMedia(row.UserID, "", row.ID, state, call)
	if err != nil {
		return nil, err
	}
	preparation := &creationTaskPreparation{}
	req.creationPrepare = preparation
	task, err := s.CreateTask(row.UserID, req)
	if err != nil {
		return nil, err
	}
	if !quoteOnly && preparation.Order != nil && preparation.Order.AmountMicrocredits > maxCharge {
		return nil, cloudAgentFieldError("maxCredits", "budget_exceeded", "本次报价为 "+cloudAgentCreditsLabel(preparation.Order.AmountMicrocredits)+"，超过积分上限，未创建草稿或扣费")
	}
	if err := applyCloudAgentResolvedMediaDefaults(&req, plan, task); err != nil {
		return nil, err
	}
	name, err := s.cloudAgentMediaModelName(plan.Args)
	if err != nil {
		return nil, err
	}
	return &mcpGenerationPlan{row: row, media: plan, request: req, task: task, order: preparation.Order, maxCharge: maxCharge, name: name}, nil
}

func (s *Service) MCPPrepareGeneration(ctx context.Context, principal *MCPAccessPrincipal, raw json.RawMessage) (any, error) {
	plan, err := s.planMCPGeneration(ctx, principal, raw, false)
	if err != nil {
		return nil, err
	}
	if plan.media != nil {
		if err := s.persistMCPGenerations(ctx, principal, []*mcpGenerationPlan{plan}); err != nil {
			return nil, err
		}
	}
	return mcpOperationView(plan.row)
}

func (s *Service) persistMCPGenerations(ctx context.Context, principal *MCPAccessPrincipal, plans []*mcpGenerationPlan) error {
	policy, err := s.RuntimePolicy()
	if err != nil {
		return err
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	return s.repo.WithContext(ctx).Transaction(func(repo *repository.Repository) error {
		if _, err := s.lockMCPAccessPrincipal(repo, principal); err != nil {
			return err
		}
		canvasID := plans[0].row.CanvasID
		if err := repo.LockCanvasMutation(principal.UserID, canvasID); err != nil {
			return err
		}
		canvas, err := repo.CanvasProjectForUser(principal.UserID, canvasID)
		if err != nil {
			return err
		}
		doc, err := creationDocument(canvas.PayloadJSON)
		if err != nil {
			return err
		}
		initialHash, currentHash := cloudAgentCanvasHash(doc), cloudAgentMediaContentHash(doc)
		initialContent := currentHash
		for _, item := range plans {
			if item.media == nil {
				continue
			}
			created, persisted, err := repo.CreateMCPOperation(item.row, repository.MCPOperationRecordLimit)
			if err != nil {
				return err
			}
			if !created {
				if len(plans) > 1 {
					return creationConflict("同批操作已由另一请求准备，请用原参数重试")
				}
				item.row = persisted
				continue
			}
			// All items were validated on the same initial document. Only advance
			// the hash over writes made inside this locked transaction.
			if hash := item.media.Args.SnapshotHash; hash != initialHash && hash != initialContent {
				return creationConflict("画布内容已变化，请重新读取后准备生成")
			}
			item.media.Args.SnapshotHash = currentHash
			if err := item.persist(repo, principal.Revision, policy); err != nil {
				return err
			}
			currentHash = item.media.Args.SnapshotHash
		}
		return nil
	})
}

func (item *mcpGenerationPlan) persist(repo *repository.Repository, revision int64, policy RuntimePolicySetting) error {
	row, plan := item.row, item.media
	if err := createCloudAgentMediaNode(repo, row.UserID, row.CanvasID, plan, nil, policy); err != nil {
		return err
	}
	canvas, err := repo.CanvasProjectForUser(row.UserID, row.CanvasID)
	if err != nil {
		return err
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		return err
	}
	plan.Args.SnapshotHash = cloudAgentMediaContentHash(doc)
	prepared, err := prepareCloudAgentMediaApproval(repo, row.UserID, doc, plan, item.request, item.task, item.order)
	if err != nil {
		return err
	}
	prepared.GenerationID = row.ID
	prepared.Hash = creationHash(prepared)
	data := mcpPreparedGeneration{Version: 1, TokenRevision: revision, CredentialID: row.CredentialID, Args: plan.Args, Request: item.request, Prepared: prepared, MaxCharge: item.maxCharge, ModelName: item.name, References: []map[string]string{}}
	for _, node := range creationMaps(doc["nodes"]) {
		if id := stringValue(node["id"]); slices.Contains(plan.Args.ReferenceNodeIDs, id) || id == plan.Args.SourceNodeID {
			data.References = append(data.References, map[string]string{"nodeId": id, "title": stringValue(node["title"]), "type": stringValue(node["type"])})
		}
	}
	encoded, err := json.Marshal(data)
	if err != nil {
		return err
	}
	row.PreparedJSON, row.ExpiresAt = string(encoded), prepared.Quote.ExpiresAt
	if err := pinCloudAgentPreparedMedia(repo, row.UserID, row.ID, "mcp:"+row.ID, prepared); err != nil {
		return err
	}
	return repo.UpdateMCPOperation(row, model.MCPOperationPendingApproval)
}

func decodeMCPPreparedGeneration(row *model.MCPOperation) (*mcpPreparedGeneration, error) {
	var data mcpPreparedGeneration
	if row.ToolName != "generate_media" || json.Unmarshal([]byte(row.PreparedJSON), &data) != nil || data.Version != 1 || data.CredentialID != row.CredentialID || data.Prepared == nil || data.Prepared.GenerationID != row.ID || data.Prepared.Hash == "" || data.MaxCharge <= 0 {
		return nil, BadAuthRequest("MCP 生成准备态不可用")
	}
	data.Args.DraftOperationID, data.Args.Prepared = row.ID, data.Prepared
	data.Args.CharacterVersions = data.Prepared.CharacterVersions
	return &data, nil
}

func mcpOperationView(row *model.MCPOperation) (map[string]any, error) {
	var result map[string]any
	if err := json.Unmarshal([]byte(row.ResultJSON), &result); err != nil {
		return nil, err
	}
	var taskIDs []string
	if err := json.Unmarshal([]byte(row.TaskIDsJSON), &taskIDs); err != nil {
		return nil, err
	}
	view := map[string]any{"id": row.ID, "operationId": row.ID, "tokenId": row.TokenID, "canvasId": row.CanvasID, "toolName": row.ToolName,
		"status": row.Status, "createdAt": row.CreatedAt, "updatedAt": row.UpdatedAt, "expiresAt": row.ExpiresAt,
		"taskIds": taskIDs, "result": result, "approvalUrl": "/mcp?operation=" + url.QueryEscape(row.ID)}
	if row.ArgumentsJSON == "" {
		view["archived"] = true
	}
	if row.ToolName == "generate_media" {
		var data mcpPreparedGeneration
		if err := json.Unmarshal([]byte(row.PreparedJSON), &data); err != nil {
			return nil, err
		}
		if data.Prepared == nil {
			return nil, BadAuthRequest("生成回执缺少报价")
		}
		if row.ArgumentsJSON == "" {
			view["title"], view["modelName"] = data.Args.Title, data.ModelName
		} else {
			if data.Version != 1 || data.Prepared.GenerationID != row.ID || data.Prepared.Hash == "" || data.MaxCharge <= 0 {
				return nil, BadAuthRequest("MCP 生成准备态不可用")
			}
			view["generation"], view["modelName"], view["references"] = data.Args, data.ModelName, data.References
		}
		quote := data.Prepared.Quote
		view["maxCredits"] = float64(data.MaxCharge) / float64(CreditScale)
		view["maxChargeMicrocredits"] = data.MaxCharge
		view["quote"] = map[string]any{"id": quote.ID, "amountMicrocredits": quote.AmountMicrocredits, "amountCredits": float64(quote.AmountMicrocredits) / float64(CreditScale), "billingMode": quote.BillingMode, "estimated": quote.BillingMode == "token", "expiresAt": quote.ExpiresAt}
	}
	return view, nil
}

func (s *Service) MCPGetOperation(userID, id string) (any, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	row, err := s.repo.MCPOperationForUser(userID, id)
	if err != nil {
		return nil, err
	}
	if row.Status == model.MCPOperationSubmitted && row.ToolName == "generate_media" {
		if err := s.settleMCPGeneration(userID, id); err != nil {
			return nil, err
		}
		row, err = s.repo.MCPOperationForUser(userID, id)
		if err != nil {
			return nil, err
		}
	}
	if (row.Status == model.MCPOperationPendingApproval || row.Status == model.MCPOperationApproved) && !row.ExpiresAt.After(time.Now().UTC()) {
		if err := s.expireMCPGeneration(userID, id); err != nil {
			return nil, err
		}
		row, err = s.repo.MCPOperationForUser(userID, id)
		if err != nil {
			return nil, err
		}
	}
	return mcpOperationView(row)
}

func (s *Service) MCPDecideOperation(ctx context.Context, userID, id, decision string) (any, error) {
	rows, err := s.decideMCPGenerations(ctx, userID, []string{id}, decision, nil)
	if err != nil {
		return nil, err
	}
	return mcpOperationView(rows[0])
}

func (s *Service) MCPDecideOperations(ctx context.Context, userID string, ids []string, decision string, total *int64) (any, error) {
	if decision == "approve" && total == nil {
		return nil, BadAuthRequest("请确认所选请求的总报价")
	}
	rows, err := s.decideMCPGenerations(ctx, userID, ids, decision, total)
	if err != nil {
		return nil, err
	}
	return map[string]any{"count": len(rows), "decision": decision}, nil
}

func (s *Service) decideMCPGenerations(ctx context.Context, userID string, ids []string, decision string, total *int64) ([]*model.MCPOperation, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	if decision != "approve" && decision != "reject" {
		return nil, BadAuthRequest("MCP 操作决定必须是 approve 或 reject")
	}
	if err := validateMCPBatchIDs(ids); err != nil {
		return nil, err
	}
	ids = slices.Clone(ids)
	slices.Sort(ids)
	rows := make([]*model.MCPOperation, 0, len(ids))
	initial, err := s.repo.MCPOperationForUser(userID, ids[0])
	if err != nil {
		return nil, err
	}
	err = s.repo.WithContext(ctx).Transaction(func(repo *repository.Repository) error {
		var token *model.MCPAccessToken
		if decision == "approve" {
			var err error
			// Approval is authenticated by the user's session, independent of
			// the external client's IP. Its authorization revision still binds.
			token, err = repo.LockMCPAccessToken(userID, initial.TokenID, time.Now().UTC())
			if err != nil {
				return err
			}
			if token.TrustMode != (initial.CredentialID != "") {
				return Forbidden("生成请求的客户端与授权不符")
			}
			if token.TrustMode {
				client, err := repo.MCPClientCredentialForUser(userID, initial.CredentialID)
				if err != nil {
					return err
				}
				if client.TokenID != token.ID || client.RevokedAt != nil {
					return Forbidden("生成请求的客户端已失效")
				}
			}
		}
		var amount int64
		for _, id := range ids {
			row, err := repo.LockMCPOperation(userID, id)
			if err != nil {
				return err
			}
			if row.ToolName != "generate_media" || row.TokenID != initial.TokenID || row.CredentialID != initial.CredentialID || row.CanvasID != initial.CanvasID {
				return BadAuthRequest("请选择同一客户端、授权和画布下的生成请求")
			}
			rows = append(rows, row)
			data, err := decodeMCPPreparedGeneration(row)
			if err != nil {
				return err
			}
			if decision == "approve" {
				if token == nil || data.TokenRevision < 1 || data.TokenRevision != token.Revision {
					return cloudAgentStaleApprovalError("MCP 授权已变化，请重新准备并审批生成", "reprepare")
				}
				now := time.Now().UTC()
				if !row.ExpiresAt.After(now) || !data.Prepared.Quote.ExpiresAt.After(now) || data.Prepared.Quote.AmountMicrocredits > data.MaxCharge {
					return cloudAgentStaleApprovalError("报价已过期或超过积分上限，请重新准备", "reprepare")
				}
				if data.Prepared.Quote.AmountMicrocredits < 0 || data.Prepared.Quote.AmountMicrocredits > 9007199254740991-amount {
					return BadAuthRequest("所选请求总额超出范围")
				}
				amount += data.Prepared.Quote.AmountMicrocredits
			}
			if row.Status == model.MCPOperationApproved && decision == "approve" || row.Status == model.MCPOperationRejected && decision == "reject" {
				continue
			}
			previous := row.Status
			if previous != model.MCPOperationPendingApproval && !(previous == model.MCPOperationApproved && decision == "reject") {
				return creationConflict("MCP 操作已处理，请刷新状态")
			}
			if decision == "reject" {
				row.Status = model.MCPOperationRejected
				row.ResultJSON = `{"taskSubmitted":false,"message":"用户已拒绝，草稿保留，未提交生成或扣费"}`
				if previous == model.MCPOperationApproved {
					row.ResultJSON = `{"taskSubmitted":false,"reason":"withdrawn","message":"用户已撤回授权，草稿保留，未提交生成或扣费"}`
				}
				if err := repo.ReleaseCloudAgentResourceLeases(userID, "mcp:"+id); err != nil {
					return err
				}
			} else {
				now := time.Now().UTC()
				data.ApprovedAt = &now
				encoded, err := json.Marshal(data)
				if err != nil {
					return err
				}
				row.PreparedJSON, row.Status = string(encoded), model.MCPOperationApproved
				row.ResultJSON = `{"taskSubmitted":false,"message":"已授权，等待外部 Agent 调用 generation_submit"}`
			}
			if err := repo.UpdateMCPOperation(row, previous); err != nil {
				return err
			}
		}
		if decision == "approve" && total != nil && amount != *total {
			return creationConflict("所选报价合计与确认金额不一致，请刷新后核对")
		}
		return nil
	})
	if err != nil {
		if len(rows) > 0 {
			return nil, s.mcpAdmissionFailure(rows[len(rows)-1], err)
		}
		return nil, err
	}
	return rows, nil
}

func (s *Service) MCPSubmitGeneration(ctx context.Context, principal *MCPAccessPrincipal, id string) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if principal == nil {
		return nil, Unauthorized("MCP 访问授权无效")
	}
	row, err := s.repo.MCPOperationForUser(principal.UserID, id)
	if err != nil {
		return nil, err
	}
	if !principal.ownsMCPOperation(row) {
		return nil, Forbidden("不能提交其他 MCP 连接创建的生成操作")
	}
	if err := s.requireMCPGenerationPrincipal(principal, row.CanvasID); err != nil {
		return nil, err
	}
	if row.ToolName != "generate_media" {
		return nil, BadAuthRequest("此操作没有生成任务")
	}
	if row.Status == model.MCPOperationFailed && row.TaskIDsJSON == "[]" {
		return nil, cloudAgentStaleApprovalError("本次审批已失效，请重新准备并审批", "reprepare")
	}
	if row.Status == model.MCPOperationSubmitted || row.Status == model.MCPOperationCompleted || row.Status == model.MCPOperationFailed {
		return s.MCPGetOperation(principal.UserID, id)
	}
	data, err := decodeMCPPreparedGeneration(row)
	if err != nil {
		return nil, err
	}
	if data.TokenRevision < 1 || data.TokenRevision != principal.Revision {
		return nil, s.mcpAdmissionFailure(row, cloudAgentStaleApprovalError("MCP 授权已变化，请重新准备并审批生成", "reprepare"))
	}
	if row.Status != model.MCPOperationApproved || data.ApprovedAt == nil {
		return nil, Forbidden("请先在 MCP 接入的审批中心完成本次生成审批，再调用 generation_submit")
	}
	if !row.ExpiresAt.After(time.Now().UTC()) {
		if err := s.expireMCPGeneration(row.UserID, id); err != nil {
			return nil, err
		}
		return nil, cloudAgentStaleApprovalError("MCP 生成报价已过期，请重新准备并审批", "reprepare")
	}
	refs, err := cloudAgentPreparedReferences(s.repo, row.UserID, data.Prepared)
	if err != nil {
		return nil, s.mcpAdmissionFailure(row, err)
	}
	req := data.Request
	for _, key := range []string{"referenceImages", "referenceVideos", "referenceAudios"} {
		delete(req.Input, key)
	}
	for key, value := range refs {
		req.Input[key] = value
	}
	preparation := &creationTaskPreparation{}
	req.creationPrepare = preparation
	req.admission = &taskAdmission{ID: cloudAgentID(row.UserID, "mcp-task:"+row.ID), MaxCharge: data.MaxCharge, GenerationID: row.ID, ApprovalID: row.ID}
	task, err := s.CreateTask(row.UserID, req)
	if err != nil {
		return nil, s.mcpAdmissionFailure(row, err)
	}
	var taskInput map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &taskInput); err != nil {
		return nil, err
	}
	if err := s.protectTaskSecrets(taskInput); err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(taskInput)
	if err != nil {
		return nil, err
	}
	task.InputJSON = string(encoded)
	if preparation.Order != nil {
		task.BillingOrderID = preparation.Order.ID
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		return nil, err
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	err = s.repo.WithContext(ctx).Transaction(func(repo *repository.Repository) error {
		if _, err := s.lockMCPAccessPrincipal(repo, principal); err != nil {
			return err
		}
		current, err := repo.LockMCPOperation(row.UserID, row.ID)
		if err != nil {
			return err
		}
		if !principal.ownsMCPOperation(current) || current.CanvasID != row.CanvasID {
			return Forbidden("不能提交其他 MCP 连接创建的生成操作")
		}
		if current.Status == model.MCPOperationSubmitted || current.Status == model.MCPOperationCompleted || current.Status == model.MCPOperationFailed {
			row = current
			return nil
		}
		if current.Status != model.MCPOperationApproved || current.PreparedJSON != row.PreparedJSON {
			return creationConflict("MCP 审批或报价已变化，未提交任务")
		}
		if !current.ExpiresAt.After(time.Now().UTC()) {
			return cloudAgentStaleApprovalError("报价已过期，请重新准备并审批", "reprepare")
		}
		if err := repo.LockCanvasMutation(row.UserID, row.CanvasID); err != nil {
			return err
		}
		canvas, err := repo.CanvasProjectForUser(row.UserID, row.CanvasID)
		if err != nil {
			return err
		}
		doc, err := creationDocument(canvas.PayloadJSON)
		if err != nil {
			return err
		}
		if err := validateCloudAgentPreparedAdmission(repo, row.UserID, data.Prepared, task, preparation.Order, doc, data.Args); err != nil {
			return err
		}
		plan := &cloudAgentMediaPlan{Args: data.Args, CallID: row.ID, Prepared: data.Prepared}
		if err := createCloudAgentMediaNode(repo, row.UserID, row.CanvasID, plan, task, policy); err != nil {
			return err
		}
		if err := createTaskWithStorageQuotaRepository(repo, task, preparation.Order, policy); err != nil {
			return err
		}
		if err := repo.TransferCloudAgentResourceLeases(row.UserID, "mcp:"+row.ID, "task:"+task.ID, task.ID, data.Prepared.Quote.ExpiresAt); err != nil {
			return err
		}
		data.TaskID = task.ID
		preparedJSON, err := json.Marshal(data)
		if err != nil {
			return err
		}
		taskIDs, _ := json.Marshal([]string{task.ID})
		resultJSON, _ := json.Marshal(map[string]any{"taskSubmitted": true, "taskId": task.ID, "nodeId": data.Args.NodeID, "status": task.Status, "writebackStatus": "pending"})
		current.PreparedJSON, current.TaskIDsJSON, current.ResultJSON, current.Status = string(preparedJSON), string(taskIDs), string(resultJSON), model.MCPOperationSubmitted
		if err := repo.UpdateMCPOperation(current, model.MCPOperationApproved); err != nil {
			return err
		}
		row = current
		return nil
	})
	if err != nil {
		return nil, s.mcpAdmissionFailure(row, err)
	}
	if row.Status == model.MCPOperationSubmitted {
		s.wakeTaskDispatcher()
	}
	return mcpOperationView(row)
}

func (s *Service) MCPGetTask(ctx context.Context, principal *MCPAccessPrincipal, taskID string) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := s.ValidateMCPAccessPrincipal(principal); err != nil {
		return nil, err
	}
	if !principal.HasScope("read") && !principal.HasScope("generate") {
		return nil, Forbidden("MCP 未授权读取任务")
	}
	task, err := s.repo.TaskForUser(principal.UserID, taskID)
	if err != nil {
		return nil, err
	}
	if !principal.AllowCanvas(task.ProjectID) {
		return nil, Forbidden("MCP 未授权读取此画布的任务")
	}
	if _, err = s.repo.CanvasProjectMetadata(principal.UserID, task.ProjectID); err != nil {
		return nil, NotFound("画布任务不可用")
	}
	row, err := mcpCanvasTaskOperation(s.repo, principal, task)
	if err != nil {
		return nil, err
	}
	if row != nil && row.ToolName == "generate_media" && task.AgentRunID == "" && task.Status != model.TaskStatusQueued && task.Status != model.TaskStatusRunning {
		if err := s.settleMCPGeneration(principal.UserID, row.ID); err != nil {
			return nil, err
		}
		task, err = s.repo.TaskForUser(principal.UserID, taskID)
		if err != nil {
			return nil, err
		}
	}
	result := cloudAgentTaskDiagnostic(s.repo, task)
	result["status"], result["progress"], result["stage"] = task.Status, task.Progress, task.Stage
	result["text"] = truncateRunes(taskResultText(task.ResultJSON), 4000)
	if resourceID, mediaType := taskOutputResource(task.ResultJSON, task.Type); resourceID != "" && principal.HasScope("resources") {
		resource, err := s.repo.ResourceForUser(principal.UserID, resourceID)
		if err != nil {
			return nil, err
		}
		result["resource"] = map[string]any{"resourceId": resource.ID, "mediaType": mediaType, "mimeType": resource.MimeType, "ready": resource.Status == model.ResourceStatusReady,
			"width": resource.Width, "height": resource.Height, "durationMs": resource.DurationMs, "uri": "yingce://resources/" + resource.ID}
	}
	return result, nil
}
