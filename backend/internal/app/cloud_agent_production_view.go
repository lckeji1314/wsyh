package app

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// This projection intentionally omits the raw plan, private source identifiers,
// operation keys, billing records and approval data. A summary grants no rights.
type AgentProductionView struct {
	ID                      string  `json:"id"`
	RootRunID               string  `json:"rootRunId"`
	ConversationID          string  `json:"conversationId"`
	BranchID                string  `json:"branchId,omitempty"`
	Kind                    string  `json:"kind"`
	Goal                    string  `json:"goal"`
	ProjectID               string  `json:"projectId,omitempty"`
	MaxCredits              float64 `json:"maxCredits"`
	Revision                int64   `json:"revision"`
	Paused                  bool    `json:"paused"`
	Stopped                 bool    `json:"stopped"`
	SelectedOutputBindingID string  `json:"selectedOutputBindingId,omitempty"`
}

type AgentProductionBindingView struct {
	ID                     string `json:"id"`
	RunID                  string `json:"runId"`
	StepID                 string `json:"stepId"`
	Domain                 string `json:"domain"`
	Action                 string `json:"action"`
	ProjectID              string `json:"projectId,omitempty"`
	UnitID                 string `json:"unitId,omitempty"`
	ShotID                 string `json:"shotId,omitempty"`
	ObjectID               string `json:"objectId,omitempty"`
	NativeJobID            string `json:"nativeJobId,omitempty"`
	TaskID                 string `json:"taskId,omitempty"`
	ReceiptRef             string `json:"receiptRef,omitempty"`
	AuthorizedMicrocredits int64  `json:"authorizedMicrocredits"`
	Revision               int64  `json:"revision"`
	Approved               bool   `json:"approved"`
	Pending                bool   `json:"pending"`
	Waiting                bool   `json:"waiting,omitempty"`
	Failure                string `json:"failure,omitempty"`
	AnalysisMode           string `json:"analysisMode,omitempty"`
	AnalysisStatus         string `json:"analysisStatus,omitempty"`
}

type AgentProductionList struct {
	Items      []AgentProductionView `json:"items"`
	NextCursor string                `json:"nextCursor,omitempty"`
}

type AgentProductionDetail struct {
	Production *AgentProductionView         `json:"production"`
	Items      []AgentProductionBindingView `json:"items"`
	NextCursor string                       `json:"nextCursor,omitempty"`
	Budget     any                          `json:"budget"`
}

type AgentProductionControl struct {
	Action         string   `json:"action"`
	Revision       int64    `json:"revision"`
	MaxCredits     *float64 `json:"maxCredits,omitempty"`
	IdempotencyKey string   `json:"idempotencyKey"`
}

func projectProductionView(p *model.AgentProduction) (*AgentProductionView, error) {
	if p.StopRequested && p.GoalJSON == "{}" && p.WindowJSON == "{}" {
		return nil, kernel.NotFound("制作记录不存在")
	}
	var intent AgentProductionIntent
	if json.Unmarshal([]byte(p.GoalJSON), &intent) != nil {
		return nil, creationConflict("制作目标无法读取，请核对原记录")
	}
	return &AgentProductionView{
		ID: p.ID, RootRunID: p.RootRunID, ConversationID: p.ConversationID, BranchID: p.BranchID,
		Kind: p.Kind, Goal: intent.Goal, ProjectID: intent.ProjectID,
		MaxCredits: float64(p.BudgetLimitMicrocredits) / float64(CreditScale),
		Revision:   p.ControlRevision, Paused: p.PauseRequested, Stopped: p.StopRequested,
		SelectedOutputBindingID: p.SelectedOutputBindingID,
	}, nil
}

func (s *Service) agentProductionView(userID, id string) (*AgentProductionView, error) {
	if err := validateCloudAgentID(id, "制作 ID", 80); err != nil {
		return nil, err
	}
	p, err := s.repo.AgentProduction(userID, id, false)
	if err != nil {
		return nil, creationError(err)
	}
	return projectProductionView(p)
}

// The existing bounded history batch owns these projections. Reload them on
// every request because a control change need not advance any run revision.
func (s *Service) agentProductionPageHeaders(userID string, states map[string]*cloudAgentRuntime) (map[string]*model.AgentProduction, error) {
	var ids []string
	seen := make(map[string]bool)
	for _, state := range states {
		if state != nil && state.Request.Production != nil {
			id := state.Request.Production.ID
			if id != "" && !seen[id] {
				ids = append(ids, id)
				seen[id] = true
			}
		}
	}
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := s.repo.AgentProductionHeaders(userID, ids)
	if err != nil {
		return nil, err
	}
	result := make(map[string]*model.AgentProduction, len(rows))
	for i := range rows {
		result[rows[i].ID] = &rows[i]
	}
	return result, nil
}

func (s *Service) productionViewForRun(run *model.CloudAgentExecution, state *cloudAgentRuntime, facts *cloudAgentPageFacts) (*AgentProductionView, error) {
	p := state.Request.Production
	if p == nil {
		return nil, nil
	}
	var head *model.AgentProduction
	if facts == nil {
		// Direct parent handoff does not need a complete history batch.
		var err error
		head, err = s.repo.AgentProduction(run.UserID, p.ID, false)
		if err != nil {
			return nil, creationError(err)
		}
	} else if run.UserID == facts.userID && facts.states[run.ID] != nil {
		head = facts.productions[p.ID]
	}
	if !validProductionOwner(head, run, state) {
		return nil, kernel.NotFound("制作记录不存在")
	}
	return projectProductionView(head)
}

func projectProductionBinding(row *model.AgentProductionBinding) AgentProductionBindingView {
	v := AgentProductionBindingView{
		ID: row.ID, RunID: row.RunID, StepID: row.StepID, Domain: row.Domain, Action: row.Action,
		ProjectID: row.ProjectID, UnitID: row.UnitID, ShotID: row.ShotID, ObjectID: row.ObjectID,
		NativeJobID: row.NativeJobID, TaskID: row.TaskID, ReceiptRef: row.ReceiptRef,
		AuthorizedMicrocredits: row.AuthorizedMicrocredits, Revision: row.Revision, Approved: row.ApprovalID != "",
	}
	// Decode only status fields. User materials, prepared arguments, provider
	// payloads and unpublished artifacts must never be returned as tool output.
	var evidence struct {
		Result struct {
			Pending, Waiting bool
			Data             json.RawMessage
		}
		Failure string
	}
	if json.Unmarshal([]byte(row.PayloadJSON), &evidence) != nil {
		v.Failure = "回执无法读取，请核对原任务"
	} else if evidence.Failure != "" {
		v.Failure = evidence.Failure
		if !cloudAgentSafeUserMessage(v.Failure) {
			v.Failure = "制作步骤异常，请核对原任务"
		}
	} else {
		if row.Domain == "remake" && v.Approved && row.ReceiptRef != "" {
			var facts struct{ ActualMode, AnalysisStatus string }
			if json.Unmarshal(evidence.Result.Data, &facts) == nil {
				if facts.ActualMode == "professional" && (facts.AnalysisStatus == "ready" || facts.AnalysisStatus == "review") || facts.ActualMode == "standard" && (facts.AnalysisStatus == "fallback" || facts.AnalysisStatus == "") {
					v.AnalysisMode, v.AnalysisStatus = facts.ActualMode, facts.AnalysisStatus
				}
			}
		}
		v.Waiting = evidence.Result.Waiting
		v.Pending = !v.Waiting && (evidence.Result.Pending || (v.Approved && row.ReceiptRef == ""))
	}
	return v
}

func validateProductionPage(before string, limit int) error {
	if limit < 1 || limit > 200 {
		return BadAuthRequest("每页需读取 1 至 200 项")
	}
	if before != "" {
		return validateCloudAgentID(before, "分页位置", 80)
	}
	return nil
}

// Read ahead by one. At the repository cap the extra probe is a separate
// keyset call so a 200-row final page does not advertise an empty next page.
func productionPageRows[T any](before string, limit int, read func(string, int) ([]T, error), id func(T) string) ([]T, string, error) {
	if err := validateProductionPage(before, limit); err != nil {
		return nil, "", err
	}
	rows, err := read(before, min(limit+1, 200))
	if err != nil {
		return nil, "", err
	}
	if len(rows) < limit {
		return rows, "", nil
	}
	last := id(rows[limit-1])
	more := len(rows) > limit
	if limit == 200 {
		next, err := read(last, 1)
		if err != nil {
			return nil, "", err
		}
		more = len(next) > 0
	}
	if !more {
		last = ""
	}
	return rows[:limit], last, nil
}

func (s *Service) AgentProductions(userID, before string, limit int) (*AgentProductionList, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	rows, next, err := productionPageRows(before, limit, func(cursor string, count int) ([]model.AgentProduction, error) {
		return s.repo.AgentProductions(userID, cursor, count)
	}, func(p model.AgentProduction) string { return p.ID })
	if err != nil {
		return nil, err
	}
	result := &AgentProductionList{Items: make([]AgentProductionView, 0, len(rows)), NextCursor: next}
	for i := range rows {
		v, err := projectProductionView(&rows[i])
		if err != nil {
			return nil, err
		}
		result.Items = append(result.Items, *v)
	}
	return result, nil
}

func (s *Service) AgentProductionDetail(userID, id, before string, limit int) (*AgentProductionDetail, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	head, err := s.agentProductionView(userID, id)
	if err != nil {
		return nil, err
	}
	rows, next, err := productionPageRows(before, limit, func(cursor string, count int) ([]model.AgentProductionBinding, error) {
		return s.repo.AgentProductionBindings(userID, id, cursor, count)
	}, func(b model.AgentProductionBinding) string { return b.ID })
	if err != nil {
		return nil, err
	}
	budget, err := s.productionBudget(userID, id)
	if err != nil {
		return nil, creationError(err)
	}
	current, err := s.repo.AgentProduction(userID, id, false)
	if err != nil {
		return nil, creationError(err)
	}
	if current.ControlRevision != head.Revision {
		return nil, creationConflict("制作状态已变化，请刷新")
	}
	result := &AgentProductionDetail{Production: head, Items: make([]AgentProductionBindingView, 0, len(rows)), NextCursor: next, Budget: budget}
	for i := range rows {
		result.Items = append(result.Items, projectProductionBinding(&rows[i]))
	}
	return result, nil
}

func validateProductionControl(req AgentProductionControl) (int64, error) {
	if req.Revision < 1 || req.Revision == math.MaxInt64 {
		return 0, BadAuthRequest("请指定有效的制作版本")
	}
	if err := validateCloudAgentID(req.IdempotencyKey, "幂等键", 128); err != nil || utf8.RuneCountInString(req.IdempotencyKey) < 8 {
		return 0, BadAuthRequest("幂等键长度应为 8 至 128 个字符")
	}
	switch req.Action {
	case "pause", "resume", "stop":
		if req.MaxCredits != nil {
			return 0, BadAuthRequest("只有调整预算时可提供积分上限")
		}
		return 0, nil
	case "budget":
		if req.MaxCredits == nil {
			return 0, BadAuthRequest("请明确指定作品预算")
		}
		amount := *req.MaxCredits
		if math.IsNaN(amount) || math.IsInf(amount, 0) || amount <= 0 || amount > 1_000_000 {
			return 0, BadAuthRequest("作品预算须为正数且不超过 100 万积分")
		}
		limit := int64(math.Round(amount * float64(CreditScale)))
		if float64(limit)/float64(CreditScale) != amount {
			return 0, BadAuthRequest("积分最多支持六位小数")
		}
		return limit, nil
	default:
		return 0, BadAuthRequest("不支持的制作控制操作")
	}
}

func applyProductionControl(tx *repository.Repository, p *model.AgentProduction, req AgentProductionControl, amount int64) error {
	if p.ControlRevision != req.Revision || p.StopRequested {
		return creationConflict("制作已停止或版本已变化，请刷新")
	}
	switch req.Action {
	case "pause", "resume":
		if p.PauseRequested == (req.Action == "pause") {
			return creationConflict("制作状态已变化，请刷新")
		}
		p.PauseRequested = req.Action == "pause"
	case "stop":
		p.StopRequested = true
		p.PauseRequested = false
	case "budget":
		if amount == p.BudgetLimitMicrocredits || p.AuthorizationRevision == math.MaxInt64 {
			return creationConflict("没有可提交的预算变化")
		}
		used, err := tx.AgentProductionExposure(p.UserID, p.ID, "", "")
		if err != nil {
			return err
		}
		if amount < used {
			return creationConflict("新上限低于已授权总额，请先核对已派发和未结清的任务")
		}
		p.BudgetLimitMicrocredits = amount
		p.AuthorizationRevision++
	default:
		return BadAuthRequest("不支持的制作控制操作")
	}
	return nil
}

// Serialize changes on the same production row used by billing admission.
// A repeated request returns current truth and never re-applies an old intent.
func (s *Service) ControlAgentProduction(ctx context.Context, userID, id string, req AgentProductionControl) (*AgentProductionView, error) {
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	if err := validateCloudAgentID(id, "制作 ID", 80); err != nil {
		return nil, err
	}
	amount, err := validateProductionControl(req)
	if err != nil {
		return nil, err
	}
	key := "control-" + creationHash([]string{userID, id, req.IdempotencyKey})
	digest := creationHash(req)
	var view *AgentProductionView
	var changed bool
	err = s.repo.WithContext(ctx).Transaction(func(tx *repository.Repository) error {
		p, err := tx.AgentProduction(userID, id, true)
		if err != nil {
			return err
		}
		view, err = projectProductionView(p)
		if err != nil {
			return err
		}
		receipt, err := tx.AgentProductionBinding(userID, key)
		if err == nil {
			if receipt.Domain != "control" || receipt.ProductionID != id || receipt.InputDigest != digest {
				return creationConflict("幂等键已用于其他操作")
			}
			return nil
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if err := applyProductionControl(tx, p, req, amount); err != nil {
			return err
		}
		control := model.AgentProductionBinding{
			ID: newID(), UserID: userID, ProductionID: id, RunID: p.RootRunID, StepID: "control", Domain: "control",
			Action: req.Action, OperationKey: key, InputDigest: digest, ReceiptRef: key, PayloadJSON: "{}",
		}
		if err := tx.CreateAgentProductionBinding(&control); err != nil {
			return err
		}
		if err := tx.SaveAgentProduction(p, req.Revision); err != nil {
			return err
		}
		changed = true
		view, err = projectProductionView(p)
		return err
	})
	if err != nil {
		return nil, creationError(err)
	}
	if req.Action == "stop" && view.Stopped {
		if err := s.closeProductionWait(ctx, userID, view); err != nil {
			return nil, err
		}
	}
	if changed && (req.Action == "resume" || req.Action == "stop") {
		s.recoverCloudAgentPiRunners()
	}
	return view, nil
}

// Approval and user waits are not regular work for the recovery dispatcher.
// Stop only the matching live turn after committing the durable dispatch fence.
// A repeat of the same stop repairs a crash between commit and cancellation.
func (s *Service) closeProductionWait(ctx context.Context, userID string, view *AgentProductionView) error {
	latest, err := s.repo.CloudAgentConversationLatest(userID, view.ConversationID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if latest.Status != "waiting_approval" && latest.Status != "waiting_user" {
		return nil
	}
	run, err := s.repo.CloudAgent(userID, latest.ID)
	if err != nil {
		return err
	}
	if run.Status != "waiting_approval" && run.Status != "waiting_user" {
		return nil
	}
	state, err := cloudAgentDecode(run)
	if err != nil {
		return err
	}
	if state.Request.Production == nil || state.Request.Production.ID != view.ID ||
		strings.TrimSpace(state.Request.BranchID) != view.BranchID {
		return nil
	}
	return s.CancelCloudAgent(ctx, userID, run.ID)
}
