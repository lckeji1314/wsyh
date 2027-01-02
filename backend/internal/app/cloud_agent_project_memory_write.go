package app

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

func memoryConflict() error {
	return creationConflict("记忆版本或请求已变化，请刷新后核对正式版本和候选内容")
}

func (s AgentMemorySource) hasDeliverySelector() bool {
	return s.OutputIndex != nil || s.RoundID != "" || s.TaskID != "" || s.SourceResourceID != "" ||
		s.DeliverableID != "" || s.SelectionRevision != nil || s.RouteRun != 0 || s.DeliverableVersion != 0
}

func validateMemorySelector(v string, limit int) error {
	if err := validateCloudAgentID(v, "记忆标识", limit); err != nil {
		return err
	}
	if strings.ContainsAny(v, "/?#\\@") || strings.IndexFunc(v, agentMemoryInvisibleRune) >= 0 {
		return BadAuthRequest("请使用业务标识，不要填写链接")
	}
	return nil
}

func validateProjectMemoryChange(req *AgentMemoryChange, scope model.AgentProjectMemoryScope) error {
	if req.ExpectedRevision < 0 || !slices.Contains([]string{"propose", "confirm", "inspect", "undo", "delete"}, req.Action) {
		return BadAuthRequest("请选择记忆操作并提供当前版本")
	}
	if err := validateCloudAgentID(req.IdempotencyKey, "操作标识", 160); err != nil {
		return err
	}
	if req.Target != nil && (req.Action != "inspect" || !req.Target.valid()) {
		return BadAuthRequest("视频核验请单独选择镜头编号或有效的毫秒区间")
	}
	if req.Action == "inspect" {
		if req.MaxCredits <= 0 || math.IsNaN(req.MaxCredits) || math.IsInf(req.MaxCredits, 0) {
			return BadAuthRequest("请明确本次图片分析的积分上限")
		}
	} else if req.MaxCredits != 0 {
		return BadAuthRequest("此操作不应包含积分授权")
	}
	if req.Action == "confirm" || req.Action == "inspect" {
		if err := validateMemorySelector(req.TargetRevisionID, 80); err != nil {
			return err
		}
	} else if req.TargetRevisionID != "" {
		return BadAuthRequest("此操作不接受目标版本")
	}
	if req.ID != "" || req.Action != "propose" {
		if err := validateMemorySelector(req.ID, 80); err != nil {
			return err
		}
	}
	if req.Action != "propose" {
		if req.Source != (AgentMemorySource{}) || req.Value != "" {
			return BadAuthRequest("请选择已保存的候选版本")
		}
		return nil
	}
	if req.SubjectKind == "project" && req.SubjectID == "" {
		req.SubjectID = scope.ProjectID
	}
	if !slices.Contains([]string{"project", "character", "product", "scene", "shot"}, req.SubjectKind) ||
		!slices.Contains([]string{"appearance", "clothing", "hair", "voice", "packaging", "material", "layout", "continuity", "description", "reference"}, req.Facet) {
		return BadAuthRequest("请选择记忆对象和属性")
	}
	if err := validateMemorySelector(req.SubjectID, 256); err != nil {
		return err
	}
	if req.Source.Type == "" {
		req.Source.Type = "manual"
	}
	src := req.Source
	if src.Type == "manual" {
		if src != (AgentMemorySource{Type: "manual"}) {
			return BadAuthRequest("手动记忆不能声明素材证据")
		}
		return nil
	}
	if src.ID == "" || src.TimeMS < 0 || req.Value != "" {
		return BadAuthRequest("请指定专业来源，内容将从原记录读取")
	}
	if src.hasDeliverySelector() && (src.Type != "ecommerce" || src.VariantID == "" ||
		src.OutputIndex != nil && *src.OutputIndex < 0 || src.SelectionRevision != nil && *src.SelectionRevision < 0 ||
		src.RouteRun < 0 || src.DeliverableVersion < 0) {
		return BadAuthRequest("商品输出或采用版本参数无效")
	}
	for _, v := range []string{src.ID, src.SubID, src.VariantID, src.ResourceID, src.Version, src.TaskID, src.RoundID, src.SourceResourceID, src.DeliverableID} {
		if v != "" {
			if err := validateMemorySelector(v, 256); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Service) projectMemoryForChange(scope model.AgentProjectMemoryScope, req AgentMemoryChange) (*model.AgentProjectMemory, error) {
	if req.ID != "" {
		m, err := s.repo.AgentProjectMemory(scope, req.ID)
		if err != nil {
			return nil, projectMemoryLookup(err)
		}
		if req.Action == "propose" && (m.SubjectKind != req.SubjectKind || m.SubjectID != req.SubjectID || m.Facet != req.Facet) {
			return nil, memoryConflict()
		}
		return m, nil
	}
	id := creationHash([]any{scope.UserID, scope.OwnerKey, scope.ProjectKind, scope.ProjectID, scope.CanvasID, scope.BranchID, req.SubjectKind, req.SubjectID, req.Facet})
	m, err := s.repo.AgentProjectMemory(scope, id)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return &model.AgentProjectMemory{AgentProjectMemoryScope: scope, ID: id, SubjectKind: req.SubjectKind, SubjectID: req.SubjectID, Facet: req.Facet, State: "candidate"}, nil
	}
	return m, err
}

func (s *Service) memoryCandidate(m *model.AgentProjectMemory, id string) (model.AgentProjectMemoryRevision, error) {
	r, err := s.repo.AgentProjectMemoryRevision(m.AgentProjectMemoryScope, m.ID, id)
	if err != nil {
		return model.AgentProjectMemoryRevision{}, projectMemoryLookup(err)
	}
	if r.Sequence <= m.DeletedThrough || !s.projectMemoryView(m, *r, nil).Valid {
		return model.AgentProjectMemoryRevision{}, creationConflict("候选来源已失效，请重新关联")
	}
	return *r, nil
}

// Undo walks the effective choices, skipping later proposals and already
// undone decisions. It cannot restore content across an erasure boundary.
func (s *Service) undoProjectMemory(m *model.AgentProjectMemory) error {
	history, err := s.repo.AgentProjectMemoryRevisions(m.AgentProjectMemoryScope, m.ID, 100)
	if err != nil {
		return err
	}
	skip := 0
	for _, r := range history {
		if r.Sequence <= m.DeletedThrough {
			break
		}
		if r.Action == "undo" {
			skip++
			continue
		}
		if r.Action != "confirm" {
			continue
		}
		if skip > 0 {
			skip--
			continue
		}
		if r.TargetRevisionID != m.ConfirmedRevisionID {
			break
		}
		if r.PreviousConfirmedRevisionID != "" {
			if _, err := s.memoryCandidate(m, r.PreviousConfirmedRevisionID); err != nil {
				return err
			}
		}
		m.ConfirmedRevisionID = r.PreviousConfirmedRevisionID
		return nil
	}
	return BadAuthRequest("没有可撤销的采纳记录")
}

func (s *Service) projectMemoryChangeResult(m *model.AgentProjectMemory, rev model.AgentProjectMemoryRevision) (*AgentMemoryChangeResult, error) {
	items, err := s.projectMemoryItems(m.AgentProjectMemoryScope, []model.AgentProjectMemory{*m}, true)
	if err != nil {
		return nil, err
	}
	out := &AgentMemoryChangeResult{Item: &items[0]}
	if rev.Action == "inspect" && rev.Sequence > m.DeletedThrough {
		var proof projectMemoryEvidence
		if json.Unmarshal([]byte(rev.EvidenceJSON), &proof) == nil && proof.TaskID != "" {
			out.Status, out.TaskID, out.Coverage = "observed", proof.TaskID, proof.Coverage
		}
	}
	return out, nil
}

func (s *Service) ChangeAgentProjectMemory(ctx context.Context, userID string, req AgentMemoryChange) (*AgentMemoryChangeResult, error) {
	c, err := s.projectMemoryContext(userID, req.RunID, req.Level)
	if err != nil {
		return nil, err
	}
	if err = validateProjectMemoryChange(&req, c.scope); err != nil {
		return nil, err
	}
	m, err := s.projectMemoryForChange(c.scope, req)
	if err != nil {
		return nil, err
	}
	key := agentMemoryHash([]byte(req.IdempotencyKey))
	digest := creationHash(req)
	if m.Sequence > 0 {
		prev, lookup := s.repo.AgentProjectMemoryOperation(c.scope, m.ID, key)
		if lookup == nil {
			if prev.RequestHash != digest {
				return nil, memoryConflict()
			}
			if prev.Action == "inspect" && (prev.Sequence <= m.DeletedThrough || !s.projectMemoryView(m, *prev, nil).Valid) {
				return nil, creationConflict("原视觉证据已删除或来源已失效，无法重放")
			}
			return s.projectMemoryChangeResult(m, *prev)
		}
		if !errors.Is(lookup, gorm.ErrRecordNotFound) {
			return nil, lookup
		}
	}
	expected := req.ExpectedRevision
	if m.State == "deleted" {
		if req.Action != "propose" || req.ID != "" || expected != 0 {
			return nil, memoryConflict()
		}
		expected = m.Sequence
	}
	// An already dispatched visual task may finish after another user edit.
	// Only an exact receipt can be appended across that edit. Keep the frozen
	// authorization revision in the fingerprint and never cross an erasure.
	receiptOnly := req.Action == "inspect" && expected > m.DeletedThrough && expected < m.Sequence
	if expected != m.Sequence && !receiptOnly {
		return nil, memoryConflict()
	}
	if req.Action != "delete" && m.Sequence-m.DeletedThrough >= 100 {
		return nil, creationConflict("该属性已达到一百次修订上限，请先核对历史记录")
	}
	if req.Action != "delete" && req.Action != "undo" {
		ok, err := s.projectMemoryEnabled(userID)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, kernel.Forbidden("记忆已关闭，无法新增或采纳")
		}
	}
	rev := model.AgentProjectMemoryRevision{ID: creationHash([]string{m.ID, key}), MemoryID: m.ID, Action: req.Action, TargetRevisionID: req.TargetRevisionID, RunID: req.RunID, OperationKey: key, RequestHash: digest}
	var evidence projectMemoryEvidence
	switch req.Action {
	case "propose":
		if req.Source.Type == "manual" {
			evidence.Source = req.Source
			rev.Value, err = agentMemoryValidateText(req.Value, "项目记忆")
			rev.EvidenceKind = "user"
		} else {
			if p := c.state.Request.PageContext; p != nil && p.Kind == "drama" && m.SubjectKind == "shot" &&
				(!memoryMatchesPage(p, m.SubjectKind, m.SubjectID) || req.Source.Type == "drama" && (p.EpisodeID != req.Source.ID || p.ShotID != req.Source.SubID)) {
				return nil, BadAuthRequest("请选择当前镜头")
			}
			evidence, rev.Value, err = s.resolveProjectMemory(m, req.Source)
			rev.EvidenceKind = "metadata"
		}
		if err != nil {
			return nil, err
		}
	case "confirm":
		if req.TargetRevisionID == m.ConfirmedRevisionID {
			return nil, memoryConflict()
		}
		if _, err := s.memoryCandidate(m, req.TargetRevisionID); err != nil {
			return nil, err
		}
		m.ConfirmedRevisionID = req.TargetRevisionID
	case "undo":
		if err = s.undoProjectMemory(m); err != nil {
			return nil, err
		}
	case "delete":
		m.State, m.ConfirmedRevisionID = "deleted", ""
	case "inspect":
		target, err := s.memoryCandidate(m, req.TargetRevisionID)
		if err != nil {
			return nil, err
		}
		if target.EvidenceKind != "metadata" || target.ResourceID == "" || m.Facet == "voice" || json.Unmarshal([]byte(target.EvidenceJSON), &evidence) != nil {
			return nil, BadAuthRequest("请选择有可用图像或视频的来源，画面不能证明声音")
		}
		if target.Sequence > req.ExpectedRevision {
			return nil, memoryConflict()
		}
		origin := projectVisionOrigin{Level: req.Level, MemoryID: m.ID, RevisionID: target.ID, ExpectedRevision: req.ExpectedRevision, Target: req.Target, Operation: rev.ID, ReceiptOnly: receiptOnly}
		observation, err := s.inspectProjectMemory(ctx, c.run, c.state, target.ResourceID, m.Facet, creationHash([]string{m.ID, digest}), req.MaxCredits, origin)
		if err != nil {
			return nil, err
		}
		if observation.Status == "pending" {
			return &AgentMemoryChangeResult{Status: "pending", TaskID: observation.TaskID}, nil
		}
		if observation.Status != "observed" || observation.TaskID == "" || observation.Proof == "" || len(observation.Proof) > 1800 {
			return nil, creationConflict("尚无可核对的逐图观察结果")
		}
		if _, err := s.memoryCandidate(m, req.TargetRevisionID); err != nil {
			return nil, err
		}
		rev.Value, err = agentMemoryValidateText(observation.Value, "视觉观察")
		if err != nil {
			return nil, err
		}
		if observation.Inference != "" && utf8.RuneCountInString(observation.Inference) <= 180 {
			evidence.Inference, err = agentMemoryValidateText(observation.Inference, "模型推断")
			if err != nil {
				return nil, err
			}
		}
		evidence.TaskID, evidence.Proof, evidence.Coverage = observation.TaskID, observation.Proof, observation.Coverage
		rev.EvidenceKind = "observed"
		// CAS still protects any edit made since the latest scope read.
		expected = m.Sequence
	}
	if rev.EvidenceKind != "" {
		raw, err := json.Marshal(evidence)
		if err != nil {
			return nil, err
		}
		if len(raw) > 4096 {
			return nil, BadAuthRequest("来源记录超出单条容量")
		}
		rev.EvidenceJSON = string(raw)
		rev.SourceType, rev.SourceID, rev.SourceVersion, rev.ResourceID = evidence.Source.Type, evidence.Source.ID, evidence.Source.Version, evidence.Source.ResourceID
	}
	if req.Action != "delete" {
		m.State = "candidate"
		if m.ConfirmedRevisionID != "" {
			m.State = "active"
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err = s.repo.ApplyAgentProjectMemory(m, &rev, expected); err != nil {
		if errors.Is(err, repository.ErrCreationConflict) {
			return nil, memoryConflict()
		}
		return nil, projectMemoryLookup(err)
	}
	return s.projectMemoryChangeResult(m, rev)
}
