package app

import (
	"errors"
	"slices"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

type projectMemorySourceKey struct {
	kind, id, facet, selector string
}

// Inputs are scoped revision rows from the server. Keep the physical
// resource lookup and repeated source checks local to this single read.
func (s *Service) memoryReadCache(scope model.AgentProjectMemoryScope, sets ...[]model.AgentProjectMemoryRevision) (*productionMemoryCache, error) {
	seen := map[string]bool{}
	var ids []string
	for _, rows := range sets {
		for _, row := range rows {
			if row.SourceType != "manual" && row.Value != "" && row.ResourceID != "" && !seen[row.ResourceID] {
				seen[row.ResourceID] = true
				ids = append(ids, row.ResourceID)
			}
		}
	}
	resources, err := s.repo.AgentMemoryResourcesForUserIDs(scope.OwnerKey, ids)
	if err != nil {
		return nil, err
	}
	for _, id := range ids {
		// Distinguish an explicitly missing resource from a paired reference
		// absent from the revision rows.
		if _, found := resources[id]; !found {
			resources[id] = nil
		}
	}
	return &productionMemoryCache{scope: scope, resources: resources, sources: map[projectMemorySourceKey]projectMemoryEvidence{}}, nil
}

func (c *productionMemoryCache) lookup(s *Service) func(string, string) (*model.Resource, error) {
	if c == nil || c.resources == nil {
		return s.repo.ResourceForUser
	}
	return func(userID, id string) (*model.Resource, error) {
		if userID == "" || id == "" || c.scope.OwnerKey != userID {
			return nil, gorm.ErrRecordNotFound
		}
		resource, ok := c.resources[id]
		if !ok {
			// A bound storyboard can include a paired reference not present in
			// the saved revision. Resolve it through the normal owner check.
			var err error
			resource, err = s.repo.ResourceForUser(userID, id)
			if err != nil {
				return nil, err
			}
			c.resources[id] = resource
		}
		if resource == nil || resource.ID != id || resource.UserID != userID {
			return nil, gorm.ErrRecordNotFound
		}
		return resource, nil
	}
}

func (s *Service) projectMemorySource(m *model.AgentProjectMemory, src AgentMemorySource, c *productionMemoryCache) (projectMemoryEvidence, error) {
	if c == nil || c.scope != m.AgentProjectMemoryScope || c.sources == nil {
		resolved, _, err := s.resolveProjectMemory(m, src)
		return resolved, err
	}
	key := projectMemorySourceKey{m.SubjectKind, m.SubjectID, m.Facet, creationHash(src)}
	if resolved, ok := c.sources[key]; ok {
		return resolved, nil
	}
	resolved, _, err := s.resolveProjectMemoryCached(m, src, c)
	if err == nil {
		c.sources[key] = resolved
	}
	return resolved, err
}

func (s *Service) projectMemoryEnabled(userID string) (bool, error) {
	doc, err := s.repo.AgentMemoryDocument(userID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return agentMemoryMode(doc.Mode) != model.AgentMemoryDocumentModeOff, nil
}

func (s *Service) projectMemoryItems(scope model.AgentProjectMemoryScope, rows []model.AgentProjectMemory, includeLatest bool) ([]AgentMemoryItem, error) {
	ids, confirmed := make([]string, 0, len(rows)), make([]string, 0, len(rows))
	for _, m := range rows {
		ids = append(ids, m.ID)
		if m.ConfirmedRevisionID != "" {
			confirmed = append(confirmed, m.ConfirmedRevisionID)
		}
	}
	versions, err := s.repo.AgentProjectMemoryVersions(scope, confirmed)
	if err != nil {
		return nil, err
	}
	applied := make(map[string]model.AgentProjectMemoryRevision, len(versions))
	for _, r := range versions {
		applied[r.ID] = r
	}
	latest := map[string]model.AgentProjectMemoryRevision{}
	var changes []model.AgentProjectMemoryRevision
	if includeLatest && len(ids) > 0 {
		changes, err = s.repo.AgentProjectMemoryLatest(scope, ids)
		if err != nil {
			return nil, err
		}
		for _, r := range changes {
			latest[r.MemoryID] = r
		}
	}
	items := make([]AgentMemoryItem, 0, len(rows))
	cache, err := s.memoryReadCache(scope, versions, changes)
	if err != nil {
		return nil, err
	}
	for _, m := range rows {
		item := AgentMemoryItem{ID: m.ID, SubjectKind: m.SubjectKind, SubjectID: m.SubjectID, Facet: m.Facet, State: m.State, Revision: m.Sequence, ConfirmedRevisionID: m.ConfirmedRevisionID}
		if r, ok := applied[m.ConfirmedRevisionID]; ok && r.MemoryID == m.ID {
			item.Confirmed = s.projectMemoryView(&m, r, cache)
		}
		if r, ok := latest[m.ID]; ok && r.Sequence == m.Sequence {
			item.Latest = s.projectMemoryView(&m, r, cache)
		}
		if m.ConfirmedRevisionID != "" && (item.Confirmed == nil || !item.Confirmed.Valid) ||
			m.ConfirmedRevisionID == "" && item.Latest != nil && (item.Latest.Action == "propose" || item.Latest.Action == "inspect") && !item.Latest.Valid {
			item.State = "invalid"
		}
		items = append(items, item)
	}
	return items, nil
}

func (s *Service) ListAgentProjectMemories(userID, runID, level string) ([]AgentMemoryItem, error) {
	c, err := s.projectMemoryContext(userID, runID, level)
	if err != nil {
		return nil, err
	}
	rows, err := s.repo.AgentProjectMemories(c.scope, nil, 256)
	if err != nil {
		return nil, err
	}
	return s.projectMemoryItems(c.scope, rows, true)
}

func (s *Service) AgentProjectMemoryHistory(userID, runID, level, id string) ([]AgentMemoryRevision, error) {
	c, err := s.projectMemoryContext(userID, runID, level)
	if err != nil {
		return nil, err
	}
	m, err := s.repo.AgentProjectMemory(c.scope, id)
	if err != nil {
		return nil, projectMemoryLookup(err)
	}
	versions, err := s.repo.AgentProjectMemoryRevisions(c.scope, id, 100)
	if err != nil {
		return nil, err
	}
	history := make([]AgentMemoryRevision, 0, len(versions))
	cache, err := s.memoryReadCache(c.scope, versions)
	if err != nil {
		return nil, err
	}
	for _, r := range versions {
		history = append(history, *s.projectMemoryView(m, r, cache))
		if r.Action == "delete" {
			break
		}
	}
	return history, nil
}

// A shot is time-bound. Never inject another shot's future events into a
// focused drama page, even if the character names happen to match.
func memoryMatchesPage(page *CloudAgentPageContext, kind, id string) bool {
	return page == nil || page.Kind != "drama" || kind != "shot" || (page.ShotID != "" && id == page.ShotID)
}

func (s *Service) currentAgentProjectFacts(run *model.CloudAgentExecution, state *cloudAgentRuntime) ([]agentProjectFact, error) {
	enabled, err := s.projectMemoryEnabled(run.UserID)
	if err != nil || !enabled {
		return nil, err
	}
	req := state.Request
	level := "project"
	if req.CanvasID != "" {
		level = "canvas"
	}
	scope, err := s.projectMemoryScope(run, state, level)
	// A revoked binding must omit all facts. An old run must not acquire the
	// new project's data merely because the same canvas ID still exists.
	if err != nil {
		return nil, nil
	}
	scopes := []model.AgentProjectMemoryScope{scope}
	if scope.CanvasID != "" {
		project := scope
		project.CanvasID = ""
		scopes = append(scopes, project)
	}
	focus := slices.Clone(req.FocusNodeIDs[:min(len(req.FocusNodeIDs), 16)])
	if req.PageContext != nil && req.PageContext.ShotID != "" {
		focus = append(focus, req.PageContext.ShotID)
	}
	var facts []agentProjectFact
	for _, visible := range scopes {
		n := 32 / len(scopes)
		// Prioritize directly addressed subjects independently from recency.
		var rows []model.AgentProjectMemory
		if len(focus) > 0 {
			rows, err = s.repo.AgentProjectMemoryActive(visible, focus, n/2)
			if err != nil {
				return nil, err
			}
		}
		recent, err := s.repo.AgentProjectMemoryActive(visible, nil, n)
		if err != nil {
			return nil, err
		}
		seen := map[string]bool{}
		selected := make([]model.AgentProjectMemory, 0, n)
		for _, m := range append(rows, recent...) {
			if seen[m.ID] || !memoryMatchesPage(req.PageContext, m.SubjectKind, m.SubjectID) {
				continue
			}
			seen[m.ID] = true
			selected = append(selected, m)
			if len(selected) >= n {
				break
			}
		}
		if len(selected) == 0 {
			continue
		}
		items, err := s.projectMemoryItems(visible, selected, false)
		if err != nil {
			return nil, err
		}
		for _, m := range items {
			r := m.Confirmed
			if m.State != "active" || r == nil || !r.Valid || r.Source == nil {
				continue
			}
			facts = append(facts, agentProjectFact{SubjectKind: m.SubjectKind, SubjectID: m.SubjectID, Facet: m.Facet, Value: r.Value, Evidence: r.Evidence, SourceType: r.Source.Type})
		}
	}
	return facts, nil
}
