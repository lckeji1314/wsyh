package app

import (
	"encoding/json"
	"errors"
	"math"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type AgentProductionIntent struct {
	ID         string  `json:"id,omitempty"`
	Kind       string  `json:"kind"`
	Goal       string  `json:"goal"`
	ProjectID  string  `json:"projectId,omitempty"`
	MaxCredits float64 `json:"maxCredits"`
	Revision   int64   `json:"revision,omitempty"`
}

type productionPayload struct {
	Action                productionAction `json:"action"`
	Prepared              productionResult `json:"prepared"`
	Result                productionResult `json:"result"`
	Failure               string           `json:"failure,omitempty"`
	AuthorizationRevision int64            `json:"authorizationRevision"`
}
type productionObservation struct {
	action productionAction
	result productionResult
}

func productionInputDigest(p productionPayload) string {
	return creationHash([]any{p.Action, p.Prepared.Version, p.Prepared.QuoteMicrocredits, p.Prepared.ExpiresAtUnix, p.AuthorizationRevision})
}

func productionScope(req CloudAgentRequest) string {
	// A new turn can select different references. Action grants are
	// always bound to one run and cannot follow a change of selection.
	return creationHash([]string{req.BranchID, req.CanvasID, req.Production.ProjectID})
}

func (s *Service) validateProductionIntent(userID, id, parent string, req *CloudAgentRequest) error {
	if req.Production == nil {
		return nil
	}
	p := *req.Production
	req.Production = &p
	p.Goal = strings.TrimSpace(p.Goal)
	if p.Goal == "" || utf8.RuneCountInString(p.Goal) > 2000 || len(p.ProjectID) > 128 || p.ProjectID != strings.TrimSpace(p.ProjectID) {
		return BadAuthRequest("请确认制作目标（最多 2000 字）和项目")
	}
	switch p.Kind {
	case "ad", "drama", "previs", "remake", "canvas", "general":
	default:
		return BadAuthRequest("不支持该制作类型")
	}
	amount := p.MaxCredits * float64(CreditScale)
	if math.IsNaN(amount) || math.IsInf(amount, 0) || amount < 1 || p.MaxCredits > 1_000_000 || float64(int64(math.Round(amount)))/float64(CreditScale) != p.MaxCredits {
		return BadAuthRequest("作品预算必须为正数，最多六位小数")
	}
	if req.TargetScope != nil && p.Kind != "canvas" {
		return BadAuthRequest("限定选区仅允许画布制作")
	}
	if p.ProjectID != "" {
		if _, err := s.repo.ProjectForUser(userID, p.ProjectID); err != nil {
			return Forbidden("未找到本人的制作项目")
		}
	}
	if p.ID == "" {
		if p.Revision != 0 {
			return creationConflict("新作品不应携带旧修订")
		}
		p.ID = "pd" + creationHash([]string{userID, id})[:32]
		p.Revision = 1
	} else {
		if parent == "" || req.BranchID == id {
			return Forbidden("新会话或分支不得继承已有制作授权")
		}
		row, err := s.repo.AgentProduction(userID, p.ID, false)
		if err != nil {
			return err
		}
		previous, err := s.repo.CloudAgentControl(userID, parent)
		if err != nil {
			return err
		}
		var original AgentProductionIntent
		if json.Unmarshal([]byte(row.GoalJSON), &original) != nil || row.ConversationID != firstNonEmpty(previous.ConversationID, parent) ||
			row.BranchID != req.BranchID || row.ScopeDigest != productionScope(*req) || row.Kind != p.Kind || original.Goal != p.Goal || original.ProjectID != p.ProjectID ||
			row.PauseRequested || row.StopRequested || row.ControlRevision != p.Revision || row.BudgetLimitMicrocredits != int64(math.Round(amount)) {
			return creationConflict("制作范围、版本或预算已变化，请重新读取作品后继续")
		}
	}
	if req.Budget.MaxCredits <= 0 || req.Budget.MaxCredits > p.MaxCredits {
		req.Budget.MaxCredits = p.MaxCredits
	}
	return nil
}

// Both records commit together even when a crash recovery creates the
// missing execution from its non-billable carrier.
func (s *Service) ensureProductionRun(run *model.CloudAgentExecution, initial cloudAgentState) error {
	p := initial.Request.Production
	return s.repo.Transaction(func(tx *repository.Repository) error {
		if err := tx.EnsureCloudAgent(run); err != nil {
			return err
		}
		head, err := tx.AgentProduction(run.UserID, p.ID, false)
		if err == nil {
			if head.ConversationID != run.ConversationID || head.ScopeDigest != productionScope(initial.Request) {
				return repository.ErrCreationConflict
			}
			return nil
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if p.ID != "pd"+creationHash([]string{run.UserID, run.ID})[:32] || p.Revision != 1 {
			return repository.ErrCreationConflict
		}
		raw, err := json.Marshal(p)
		if err != nil {
			return err
		}
		return tx.CreateAgentProduction(&model.AgentProduction{ID: p.ID, UserID: run.UserID, RootRunID: run.ID, ConversationID: run.ConversationID, BranchID: initial.Request.BranchID, Kind: p.Kind, GoalJSON: string(raw), WindowJSON: "{}", ScopeDigest: productionScope(initial.Request), BudgetLimitMicrocredits: int64(math.Round(p.MaxCredits * float64(CreditScale))), ControlRevision: 1, AuthorizationRevision: 1})
	})
}

func attachProductionGoal(req *canonicalAgentRequest, p *AgentProductionIntent) {
	if p == nil {
		return
	}
	raw, _ := json.Marshal(p)
	insertCloudAgentContextMessage(req, "production_goal", "已确认的作品目标和制作额度\n"+string(raw))
}
