package app

import (
	"context"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type agentTargetContextKey struct{}

// A run-local context is carried by the transaction's repository copy. This
// also reaches specialized handlers which start a nested transaction.
func repoForAgentTarget(repo *repository.Repository, state *cloudAgentRuntime) *repository.Repository {
	if state == nil || state.Request.TargetScope == nil {
		return repo
	}
	return repo.WithContext(context.WithValue(repo.RequestContext(), agentTargetContextKey{}, state.Request.TargetScope))
}

func agentCanvasTarget(repo *repository.Repository) *CloudAgentTargetScope {
	if repo == nil {
		return nil
	}
	scope, _ := repo.RequestContext().Value(agentTargetContextKey{}).(*CloudAgentTargetScope)
	return scope
}

func bindAgentCanvasTarget(repo *repository.Repository, userID string, state *cloudAgentRuntime) (*repository.Repository, error) {
	repo = repoForAgentTarget(repo, state)
	if agentCanvasTarget(repo) == nil {
		return repo, nil
	}
	_, err := lockAgentCanvasTarget(repo, userID, state.Request.CanvasID)
	return repo, err
}

// Called inside the same transaction as the write. Lock before loading the
// plan's source document, including delayed media completion and batch drafts.
func lockAgentCanvasTarget(repo *repository.Repository, userID, canvasID string) (*model.CanvasProject, error) {
	scope := agentCanvasTarget(repo)
	if scope != nil {
		if scope.Mode != "edit" {
			return nil, agentTargetReadOnly()
		}
		if err := repo.LockCanvasMutation(userID, canvasID); err != nil {
			return nil, err
		}
	}
	project, err := repo.CanvasProjectForUser(userID, canvasID)
	if err != nil {
		return nil, err
	}
	if scope != nil {
		doc, err := creationDocument(project.PayloadJSON)
		if err != nil {
			return nil, err
		}
		if err := checkAgentTarget(scope, project, doc); err != nil {
			return nil, err
		}
	}
	return project, nil
}

func agentTargetLocked(node map[string]any) bool {
	meta, _ := node["metadata"].(map[string]any)
	return node["locked"] == true || meta["locked"] == true
}

func checkAgentStructuredTarget(scope *CloudAgentTargetScope, canvas *model.CanvasProject, doc map[string]any, nodeID string, linked []string) error {
	if scope == nil {
		return nil
	}
	if scope.Mode != "edit" {
		return agentTargetReadOnly()
	}
	if err := checkAgentTarget(scope, canvas, doc); err != nil {
		return err
	}
	selected := agentTargetSet(scope)
	nodes := cloudAgentLayoutNodesByID(doc)
	for _, id := range append([]string{nodeID}, linked...) {
		if !selected[id] || agentTargetLocked(nodes[id]) {
			return agentTargetOutside()
		}
	}
	return nil
}

func checkAgentStructuredDelta(scope *CloudAgentTargetScope, canvas *model.CanvasProject, doc map[string]any) error {
	if scope == nil {
		return nil
	}
	before, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		return err
	}
	return validateAgentTargetDelta(scope, before, doc)
}

// A reference hidden in a patch (e.g. a video start frame, storyboard row,
// batch parent or character binding) is subject to the same boundary as an edge.
func agentTargetExternalReferences(node map[string]any, selected map[string]bool) map[string]string {
	out := map[string]string{}
	var visit func(string, string, any)
	visit = func(path, k string, value any) {
		switch v := value.(type) {
		case map[string]any:
			for key, child := range v {
				visit(path+"."+key, key, child)
			}
		case []any:
			for i, child := range v {
				visit(path+"["+strconv.Itoa(i)+"]", k, child)
			}
		case []map[string]any:
			for i, child := range v {
				visit(path+"["+strconv.Itoa(i)+"]", k, child)
			}
		case []string:
			for i, child := range v {
				visit(path+"["+strconv.Itoa(i)+"]", k, child)
			}
		case string:
			if (k == "nodeId" || k == "nodeIds" || k == "parentId" || k == "batchRootId" || strings.HasSuffix(k, "NodeId") || strings.HasSuffix(k, "NodeIds")) && v != "" && !selected[v] {
				out[path] = v
			}
		}
	}
	visit("", "", node)
	return out
}

func validateAgentTargetDelta(scope *CloudAgentTargetScope, before, after map[string]any) error {
	return validateAgentTargetGraph(scope, before, after, false)
}

func validateAgentTargetGraph(scope *CloudAgentTargetScope, before, after map[string]any, persisted bool) error {
	if scope == nil {
		return nil
	}
	if scope.Mode != "edit" {
		return agentTargetReadOnly()
	}
	if digest, err := agentTargetDigest(scope, before); err != nil || scope.Digest == "" || scope.Binding == "" || digest != scope.Digest {
		return agentTargetChanged()
	}
	// Compare the actual resulting graph, not only model-declared targets.
	for _, doc := range []map[string]any{before, after} {
		for key := range doc {
			switch key {
			case "nodes", "connections", "updatedAt", "revision":
				continue
			case "id", "title", "createdAt", "projectId", "remoteContentHash":
				// The storage adapter may fill missing envelope fields on
				// the first write. They are never accepted as model edits.
				if persisted {
					continue
				}
			}
			if !jsonValuesEqual(before[key], after[key]) {
				return agentTargetOutside()
			}
		}
	}
	oldNodes, newNodes := cloudAgentLayoutNodesByID(before), cloudAgentLayoutNodesByID(after)
	if len(newNodes) != len(creationMaps(after["nodes"])) {
		return agentTargetOutside()
	}
	selected := agentTargetSet(scope)
	touched := map[string]bool{}
	for id, node := range newNodes {
		if oldNodes[id] != nil {
			continue
		}
		bounds, ok := agentTargetBounds(node)
		if scope.Kind != "region" || scope.Rect == nil || !ok || !scope.Rect.contains(bounds) {
			return agentTargetOutside()
		}
		selected[id] = true
		touched[id] = true
	}
	if len(selected) > agentTargetNodeLimit {
		return agentTargetOutside()
	}
	for id, old := range oldNodes {
		next := newNodes[id]
		if reflect.DeepEqual(old, next) || jsonValuesEqual(old, next) {
			continue
		}
		if !selected[id] || agentTargetLocked(old) {
			return agentTargetOutside()
		}
		touched[id] = true
		if next != nil && scope.Rect != nil && !reflect.DeepEqual(old["position"], next["position"]) {
			bounds, ok := agentTargetBounds(next)
			if !ok || !scope.Rect.contains(bounds) {
				return agentTargetOutside()
			}
		}
	}
	for id := range touched {
		old, next := oldNodes[id], newNodes[id]
		if !reflect.DeepEqual(agentTargetExternalReferences(old, selected), agentTargetExternalReferences(next, selected)) {
			return agentTargetOutside()
		}
	}
	// The order of input edges has business meaning. The entire subsequence
	// involving non-target or locked nodes must be bit-for-bit equivalent.
	protected := func(doc map[string]any) []map[string]any {
		var result []map[string]any
		for _, edge := range creationMaps(doc["connections"]) {
			from, to := stringField(edge, "fromNodeId"), stringField(edge, "toNodeId")
			if !selected[from] || !selected[to] || agentTargetLocked(oldNodes[from]) || agentTargetLocked(oldNodes[to]) {
				result = append(result, edge)
			}
		}
		return result
	}
	if !jsonValuesEqual(protected(before), protected(after)) {
		return agentTargetOutside()
	}
	return nil
}

func advanceAgentCanvasTarget(scope *CloudAgentTargetScope, before, after map[string]any, revision int64) error {
	if scope == nil {
		return nil
	}
	if err := validateAgentTargetGraph(scope, before, after, true); err != nil {
		return err
	}
	next := copyAgentTarget(scope)
	original := cloudAgentLayoutNodesByID(before)
	selected := agentTargetSet(scope)
	next.NodeIDs = make([]string, 0, len(scope.NodeIDs))
	for _, node := range creationMaps(after["nodes"]) {
		id := stringField(node, "id")
		if selected[id] || original[id] == nil {
			next.NodeIDs = append(next.NodeIDs, id)
		}
	}
	slices.Sort(next.NodeIDs)
	next.CurrentRevision = revision
	next.SnapshotHash = cloudAgentCanvasHash(after)
	var err error
	next.Digest, err = agentTargetDigest(next, after)
	if err != nil {
		return err
	}
	*scope = *next
	return nil
}

// Do not let the default whole-canvas placement move a new object out of a
// user-selected region. Explicit coordinates are checked, never overridden.
func placeAgentTargetAdditions(scope *CloudAgentTargetScope, doc map[string]any, ops []agentCanvasOp) error {
	if scope == nil {
		return nil
	}
	nodes := cloudAgentLayoutNodesByID(doc)
	for _, op := range ops {
		if op.Type != "add_node" {
			continue
		}
		if scope.Kind != "region" || scope.Rect == nil {
			return agentTargetOutside()
		}
		if op.X != nil && op.Y != nil {
			continue
		}
		node := nodes[op.ID]
		bounds, ok := agentTargetBounds(node)
		if !ok {
			return agentTargetOutside()
		}
		region := *scope.Rect
		x, y := region.X, region.Y
		if op.X != nil {
			x = *op.X
		}
		if op.Y != nil {
			y = *op.Y
		}
		placed := false
		for candidate := 0; candidate < agentTargetNodeLimit+1; candidate++ {
			if op.X == nil {
				x = region.X + float64(candidate)*(bounds.Width+16)
			}
			if op.Y == nil {
				if op.X != nil {
					y = region.Y + float64(candidate)*(bounds.Height+16)
				} else if x+bounds.Width > region.X+region.Width {
					cols := max(1, int((region.Width+16)/(bounds.Width+16)))
					x = region.X + float64(candidate%cols)*(bounds.Width+16)
					y = region.Y + float64(candidate/cols)*(bounds.Height+16)
				}
			}
			bounds.X, bounds.Y = x, y
			if !region.contains(bounds) {
				continue
			}
			blocked := false
			for id, other := range nodes {
				if id != op.ID {
					if box, ok := agentTargetBounds(other); ok && box.intersects(bounds) {
						blocked = true
						break
					}
				}
			}
			if !blocked {
				node["position"] = map[string]any{"x": x, "y": y}
				placed = true
				break
			}
		}
		if !placed {
			return BadAuthRequest("选区内没有适合新增节点的空位，请扩大选区或指定位置")
		}
	}
	return nil
}

func checkAgentMediaTargets(scope *CloudAgentTargetScope, a cloudAgentMediaArgs, nodes []map[string]any) error {
	if scope == nil {
		return nil
	}
	if scope.Mode != "edit" {
		return agentTargetReadOnly()
	}
	if !slices.Contains(scope.NodeIDs, a.NodeID) && (scope.Kind != "region" || cloudAgentNodeIndex(nodes, a.NodeID) >= 0) {
		return agentTargetOutside()
	}
	return checkAgentTargetReferences(scope, a)
}

func checkAgentTargetReferences(scope *CloudAgentTargetScope, a cloudAgentMediaArgs) error {
	if scope == nil {
		return nil
	}
	ids := []string{a.SourceNodeID, a.VideoStartFrameNodeID, a.VideoEndFrameNodeID}
	ids = append(ids, a.ReferenceNodeIDs...)
	for _, pair := range a.AudioVoiceBindings {
		ids = append(ids, pair.CharacterNodeID, pair.AudioNodeID)
	}
	for id := range a.ModelReferenceViews {
		ids = append(ids, id)
	}
	for _, id := range ids {
		if id != "" && !slices.Contains(scope.NodeIDs, id) {
			return agentTargetOutside()
		}
	}
	return nil
}
