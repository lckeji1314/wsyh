package app

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
)

// Source IDs are selectors. Ownership, selected version and evidence are resolved
// again by the corresponding business service, never by the assistant or browser.
type AgentMemorySource struct {
	Type       string `json:"type"`
	ID         string `json:"id,omitempty"`
	SubID      string `json:"subId,omitempty"`
	VariantID  string `json:"variantId,omitempty"`
	ResourceID string `json:"resourceId,omitempty"`
	Version    string `json:"version,omitempty"`
	TimeMS     int64  `json:"timeMs,omitempty"`
	// 商品任务可以产生多张图。显式第 0 张和没有指定输出不是同一个选择。
	OutputIndex        *int   `json:"outputIndex,omitempty"`
	RoundID            string `json:"roundId,omitempty"`
	TaskID             string `json:"taskId,omitempty"`
	SourceResourceID   string `json:"sourceResourceId,omitempty"`
	DeliverableID      string `json:"deliverableId,omitempty"`
	SelectionRevision  *int64 `json:"selectionRevision,omitempty"`
	RouteRun           int    `json:"routeRun,omitempty"`
	DeliverableVersion int64  `json:"deliverableVersion,omitempty"`
}

type AgentMemoryChange struct {
	RunID            string             `json:"runId"`
	Level            string             `json:"level"`
	Action           string             `json:"action"`
	ID               string             `json:"id,omitempty"`
	ExpectedRevision int64              `json:"expectedRevision"`
	IdempotencyKey   string             `json:"idempotencyKey"`
	TargetRevisionID string             `json:"targetRevisionId,omitempty"`
	SubjectKind      string             `json:"subjectKind,omitempty"`
	SubjectID        string             `json:"subjectId,omitempty"`
	Facet            string             `json:"facet,omitempty"`
	Value            string             `json:"value,omitempty"`
	Source           AgentMemorySource  `json:"source,omitempty"`
	MaxCredits       float64            `json:"maxCredits,omitempty"`
	Target           *AgentVisionTarget `json:"target,omitempty"`
}

type AgentMemoryChangeResult struct {
	Coverage *AgentVisionCoverage `json:"coverage,omitempty"`
	Item     *AgentMemoryItem     `json:"item,omitempty"`
	Status   string               `json:"status,omitempty"`
	TaskID   string               `json:"taskId,omitempty"`
}

type AgentMemoryItem struct {
	ID                  string               `json:"id"`
	SubjectKind         string               `json:"subjectKind"`
	SubjectID           string               `json:"subjectId"`
	Facet               string               `json:"facet"`
	State               string               `json:"state"`
	Revision            int64                `json:"revision"`
	ConfirmedRevisionID string               `json:"confirmedRevisionId,omitempty"`
	Confirmed           *AgentMemoryRevision `json:"confirmed,omitempty"`
	Latest              *AgentMemoryRevision `json:"latest,omitempty"`
}

type AgentMemoryRevision struct {
	MediaKind  string               `json:"mediaKind,omitempty"`
	DurationMS int64                `json:"durationMs,omitempty"`
	Coverage   *AgentVisionCoverage `json:"coverage,omitempty"`
	ID         string               `json:"id"`
	Revision   int64                `json:"revision"`
	Action     string               `json:"action"`
	Value      string               `json:"value,omitempty"`
	Source     *AgentMemorySource   `json:"source,omitempty"`
	Evidence   string               `json:"evidence"`
	Inference  string               `json:"inference,omitempty"`
	Adopted    bool                 `json:"adopted,omitempty"`
	Valid      bool                 `json:"valid"`
	CreatedAt  time.Time            `json:"createdAt"`
}

type agentMemoryResolution struct {
	Ecommerce                  *AgentMemorySource
	Version, Value, ResourceID string
	Adopted                    bool
	TimeMS                     int64
}

type agentProjectFact struct {
	SubjectKind, SubjectID, Facet, Value, Evidence, SourceType string
}

type projectMemoryEvidence struct {
	MediaKind  string               `json:"-"`
	DurationMS int64                `json:"-"`
	Coverage   *AgentVisionCoverage `json:"coverage,omitempty"`
	Source     AgentMemorySource    `json:"source"`
	Signature  string               `json:"signature,omitempty"`
	Adopted    bool                 `json:"adopted,omitempty"`
	TaskID     string               `json:"taskId,omitempty"`
	Proof      string               `json:"proof,omitempty"`
	Inference  string               `json:"inference,omitempty"`
}

type projectMemoryContext struct {
	scope model.AgentProjectMemoryScope
	run   *model.CloudAgentExecution
	state *cloudAgentRuntime
}

func projectMemoryMissing() error {
	return kernel.NotFound("记忆或所关联的创作范围不可用")
}
func projectMemoryLookup(err error) error {
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return projectMemoryMissing()
	}
	return err
}

// No owner key, branch or project selector comes from the client. A saved
// canvas can move between projects. Check the current association on each read.
func (s *Service) projectMemoryScope(run *model.CloudAgentExecution, state *cloudAgentRuntime, level string) (model.AgentProjectMemoryScope, error) {
	var scope model.AgentProjectMemoryScope
	if level != "canvas" && level != "project" {
		return scope, BadAuthRequest("请选择项目或画布范围")
	}
	req := state.Request
	if run.UserID == "" || run.MemoryScope == "" || run.MemoryScope != req.MemoryScope || run.CanvasID != req.CanvasID ||
		(req.BranchID != "" && req.BranchID != firstNonEmpty(run.ConversationID, run.ID)) {
		return scope, projectMemoryMissing()
	}
	// Team workspaces do not expose Agent runs. Never turn an actor's
	// personal run into access to a workspace by accepting a team selector.
	owner, err := s.WorkspaceContentKey(run.UserID, "")
	if err != nil || strings.HasPrefix(owner, "t:") {
		return scope, projectMemoryMissing()
	}
	scope = model.AgentProjectMemoryScope{UserID: run.UserID, OwnerKey: owner, BranchID: req.BranchID}
	var canvas *model.CanvasProject
	switch {
	case req.CanvasID != "" && len(req.ContextScope) == 1 && req.ContextScope[0] == "canvas" && req.PageContext == nil:
		canvas, err = s.repo.CanvasProjectMetadataForUser(owner, req.CanvasID)
		if err != nil {
			return scope, projectMemoryLookup(err)
		}
		scope.ProjectKind, scope.ProjectID = "canvas", canvas.ID
		if canvas.ProjectID != "" {
			project, lookupErr := s.repo.ProjectForUser(owner, canvas.ProjectID)
			if lookupErr != nil {
				return scope, projectMemoryLookup(lookupErr)
			}
			if project.Status == model.ProjectStatusArchived {
				return scope, projectMemoryMissing()
			}
			scope.ProjectKind, scope.ProjectID = "project", canvas.ProjectID
			// The drama page and a canvas linked to that same production
			// share one project-level choice. Canvas-specific facts stay local.
			if req.DramaLinked {
				page := &CloudAgentPageContext{Kind: "drama", ProjectID: canvas.ProjectID}
				if _, err = cloudAgentDramaPageTarget(s.repo, owner, page, "", ""); err != nil {
					return scope, err
				}
				scope.ProjectKind = "drama"
			}
		}
		if level == "canvas" {
			scope.CanvasID = canvas.ID
		}
	case req.CanvasID == "" && req.PageContext != nil && req.PageContext.Kind == "drama" && level == "project":
		target, lookupErr := cloudAgentDramaPageTarget(s.repo, owner, req.PageContext, "", "")
		if lookupErr != nil {
			return scope, lookupErr
		}
		if target.Project.Status == model.ProjectStatusArchived {
			return scope, projectMemoryMissing()
		}
		scope.ProjectKind, scope.ProjectID = "drama", req.PageContext.ProjectID
	default:
		return scope, projectMemoryMissing()
	}
	if cloudAgentMemoryScope(req, canvas) != run.MemoryScope {
		return scope, projectMemoryMissing()
	}
	return scope, nil
}

func (s *Service) projectMemoryContext(userID, runID, level string) (*projectMemoryContext, error) {
	if err := validateCloudAgentID(runID, "会话轮次", 80); err != nil {
		return nil, err
	}
	if err := s.RequireSkillAccess(userID); err != nil {
		return nil, err
	}
	run, err := s.repo.CloudAgent(userID, runID)
	if err != nil {
		return nil, projectMemoryLookup(err)
	}
	if run.Status != "completed" || run.CleanupPending {
		return nil, creationConflict("请先完成这一轮对话")
	}
	state, err := cloudAgentDecode(run)
	if err != nil {
		return nil, err
	}
	scope, err := s.projectMemoryScope(run, &state, level)
	if err != nil {
		return nil, err
	}
	return &projectMemoryContext{scope, run, &state}, nil
}

func (s *Service) resolveProjectMemory(m *model.AgentProjectMemory, src AgentMemorySource) (projectMemoryEvidence, string, error) {
	return s.resolveProjectMemoryCached(m, src, nil)
}

func (s *Service) resolveProjectMemoryCached(m *model.AgentProjectMemory, src AgentMemorySource, cache *productionMemoryCache) (projectMemoryEvidence, string, error) {
	var res agentMemoryResolution
	var err error
	var evidence projectMemoryEvidence
	scope := m.AgentProjectMemoryScope
	switch src.Type {
	case "asset", "shot":
		res, err = s.resolveAssetMemory(scope, m.SubjectKind, m.SubjectID, m.Facet, src)
	case "canvas", "drama", "previs":
		res, err = s.resolveProductionMemoryCached(scope, m.SubjectKind, m.SubjectID, m.Facet, src, cache)
	case "persona", "ecommerce", "remake":
		res, err = s.resolveCreativeMemory(scope, m.SubjectKind, m.SubjectID, m.Facet, src)
	default:
		return evidence, "", BadAuthRequest("记忆来源无效")
	}
	if err != nil {
		return evidence, "", projectMemoryLookup(err)
	}
	if res.Version == "" || len(res.Version) > 128 || (src.Version != "" && src.Version != res.Version) ||
		(src.ResourceID != "" && src.ResourceID != res.ResourceID) || (src.TimeMS != 0 && src.TimeMS != res.TimeMS) {
		return evidence, "", creationConflict("来源版本或素材已变化，请重新选择")
	}
	if res.ResourceID != "" {
		resource, e := cache.lookup(s)(scope.OwnerKey, res.ResourceID)
		if e != nil {
			return evidence, "", projectMemoryLookup(e)
		}
		if resource == nil || resource.UserID != scope.OwnerKey || resource.ID != res.ResourceID || resource.Status != model.ResourceStatusReady || ((src.Type == "persona" || src.Type == "ecommerce" || src.Type == "remake") && resource.Kind != "image") {
			return evidence, "", projectMemoryMissing()
		}
		evidence.Signature = creationHash([]string{cloudAgentResourceSignature(resource), resource.ObjectID, resource.ContentSHA256})
		evidence.MediaKind, evidence.DurationMS = resource.Kind, max(int64(0), resource.DurationMs)
	}
	if res.Ecommerce != nil {
		src = *res.Ecommerce
	}
	src.Version, src.ResourceID, src.TimeMS = res.Version, res.ResourceID, res.TimeMS
	evidence.Source, evidence.Adopted = src, res.Adopted
	value, err := agentMemoryValidateText(res.Value, "来源摘要")
	return evidence, value, err
}

// Invalid evidence remains auditable but cannot supply text, image references
// or model observations. Transient source failures never change a pointer.
func (s *Service) projectMemoryView(m *model.AgentProjectMemory, r model.AgentProjectMemoryRevision, cache *productionMemoryCache) *AgentMemoryRevision {
	v := &AgentMemoryRevision{ID: r.ID, Revision: r.Sequence, Action: r.Action, Evidence: r.EvidenceKind, CreatedAt: r.CreatedAt}
	if m.State == "deleted" || r.Value == "" || (r.Action != "propose" && r.Action != "inspect") {
		return v
	}
	var proof projectMemoryEvidence
	if json.Unmarshal([]byte(r.EvidenceJSON), &proof) != nil || proof.Source.Type != r.SourceType {
		return v
	}
	if r.SourceType != "manual" {
		resolved, err := s.projectMemorySource(m, proof.Source, cache)
		if err != nil || proof.Signature != resolved.Signature || proof.Adopted != resolved.Adopted || !reflect.DeepEqual(proof.Source, resolved.Source) {
			return v
		}
		if r.EvidenceKind == "observed" && (proof.TaskID == "" || proof.Proof == "" || proof.Signature == "") {
			return v
		}
		v.MediaKind, v.DurationMS = resolved.MediaKind, resolved.DurationMS
	}
	v.Valid, v.Value, v.Adopted, v.Inference, v.Source, v.Coverage = true, r.Value, proof.Adopted, proof.Inference, &proof.Source, proof.Coverage
	return v
}
