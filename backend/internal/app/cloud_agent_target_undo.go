package app

import (
	"encoding/json"
	"slices"
	"strings"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/canvas"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// The undo capability lives only in the server checkpoint and covers the last
// successful scoped edit. It is neither tool input nor a replacement document.
type cloudAgentTargetUndo struct {
	StepID      string                   `json:"stepId"`
	Binding     string                   `json:"binding"`
	AfterHash   string                   `json:"afterHash"`
	BeforeStamp string                   `json:"beforeStamp"`
	AfterStamp  string                   `json:"afterStamp"`
	UndoneHash  string                   `json:"undoneHash,omitempty"`
	NodeIDs     []string                 `json:"nodeIds"`
	EdgeOrder   []string                 `json:"edgeOrder,omitempty"`
	Inverse     []canvas.CanvasOperation `json:"inverse"`
}

const agentTargetUndoLimit = 48 << 10

func agentUndoNodeIDs(ops []canvas.CanvasOperation) ([]string, bool) {
	ids := map[string]bool{}
	for _, op := range ops {
		switch op.Type {
		case "create_node":
			var node map[string]any
			if json.Unmarshal(op.Node, &node) != nil {
				return nil, false
			}
			ids[stringField(node, "id")] = true
		case "patch_node", "remove_node":
			ids[op.ID] = true
		case "create_connection", "remove_connection", "update_connection":
			for _, raw := range []json.RawMessage{op.Connection, op.Expected} {
				if len(raw) == 0 {
					continue
				}
				var edge map[string]any
				if json.Unmarshal(raw, &edge) != nil {
					return nil, false
				}
				ids[stringField(edge, "fromNodeId")] = true
				ids[stringField(edge, "toNodeId")] = true
			}
		default:
			return nil, false
		}
	}
	if len(ids) == 0 || ids[""] || len(ids) > agentTargetNodeLimit {
		return nil, false
	}
	ordered := make([]string, 0, len(ids))
	for id := range ids {
		ordered = append(ordered, id)
	}
	slices.Sort(ordered)
	return ordered, true
}

func agentUndoProjection(doc map[string]any, ids []string) (string, []string) {
	selected := make(map[string]bool, len(ids))
	for _, id := range ids {
		selected[id] = true
	}
	nodes := []map[string]any{}
	for _, node := range creationMaps(doc["nodes"]) {
		if selected[stringField(node, "id")] {
			nodes = append(nodes, node)
		}
	}
	// Recreated nodes can be appended by the canvas service. Connection
	// ordering, on the other hand, determines reference priority.
	slices.SortFunc(nodes, func(a, b map[string]any) int { return strings.Compare(stringField(a, "id"), stringField(b, "id")) })
	var order []string
	edges := []map[string]any{}
	for _, edge := range creationMaps(doc["connections"]) {
		if selected[stringField(edge, "fromNodeId")] || selected[stringField(edge, "toNodeId")] {
			edges = append(edges, edge)
			order = append(order, stringField(edge, "id"))
		}
	}
	return cloudAgentCanvasHash(map[string]any{"nodes": nodes, "connections": edges}), order
}

func prepareAgentTargetUndo(state *cloudAgentRuntime, input cloudAgentMutationInput, before, after map[string]any) *cloudAgentTargetUndo {
	scope := state.Request.TargetScope
	policy, known := agenttool.Get(input.Operation)
	if scope == nil || scope.Mode != "edit" || scope.Binding == "" || !known || !policy.Write() || policy.Media() ||
		input.HasSubmittedTask || input.StepID == "" || input.BeforeSnapshotHash == input.AfterSnapshotHash ||
		input.AfterSnapshotHash != cloudAgentCanvasHash(after) || input.BeforeSnapshotHash != cloudAgentCanvasHash(before) {
		return nil
	}
	// A first cloud write can fill absent title/projectId metadata. The
	// scoped write contract only admits nodes and edges. Never capture or
	// invert those unrelated server-authored fields.
	graph := func(doc map[string]any) map[string]any {
		return map[string]any{"nodes": doc["nodes"], "connections": doc["connections"]}
	}
	inverse := canvas.DiffCanvasDocuments(graph(after), graph(before))
	if len(inverse) == 0 || len(inverse) > 499 {
		return nil
	}
	ids, ok := agentUndoNodeIDs(inverse)
	if !ok {
		return nil
	}
	undo := &cloudAgentTargetUndo{StepID: input.StepID, Binding: scope.Binding, AfterHash: input.AfterSnapshotHash, NodeIDs: ids, Inverse: inverse}
	undo.BeforeStamp, undo.EdgeOrder = agentUndoProjection(before, ids)
	undo.AfterStamp, _ = agentUndoProjection(after, ids)
	if raw, err := json.Marshal(undo); err != nil || len(raw) > agentTargetUndoLimit {
		return nil
	}
	copy := *state
	copy.TargetUndo = undo
	if raw, err := cloudAgentCheckpointJSON(&copy); err != nil || len(raw) > cloudAgentStateJSONLimit-(32<<10) {
		return nil
	}
	return undo
}

// Newly added incident edges and edits to either endpoint make the local
// inverse stale. Edits to other nodes and the viewport remain untouched.
func (u *cloudAgentTargetUndo) undoOperations(doc map[string]any) ([]canvas.CanvasOperation, error) {
	stale := creationConflict("操作目标、引用关系或绑定已变化，无法局部撤销")
	if u == nil || len(u.Inverse) == 0 {
		return nil, stale
	}
	ids, ok := agentUndoNodeIDs(u.Inverse)
	if !ok || !slices.Equal(ids, u.NodeIDs) {
		return nil, stale
	}
	if stamp, _ := agentUndoProjection(doc, ids); stamp != u.AfterStamp {
		return nil, stale
	}
	nodes := creationMaps(doc["nodes"])
	removeEdges := map[string]bool{}
	var addedEdges []string
	for _, op := range u.Inverse {
		switch op.Type {
		case "remove_node":
			if agentRemovalProtected(cloudAgentNodeByID(nodes, op.ID)) {
				return nil, stale
			}
			for _, node := range nodes {
				if stringField(node, "id") != op.ID && agentCanvasHasReference(node, op.ID) && !slices.Contains(ids, stringField(node, "id")) {
					return nil, stale
				}
			}
			for key, value := range doc {
				if key != "nodes" && key != "connections" && agentCanvasHasReference(value, op.ID) {
					return nil, stale
				}
			}
		case "remove_connection":
			removeEdges[op.ID] = true
		case "create_connection":
			var edge map[string]any
			if json.Unmarshal(op.Connection, &edge) != nil {
				return nil, stale
			}
			addedEdges = append(addedEdges, stringField(edge, "id"))
		}
	}
	ops := slices.Clone(u.Inverse)
	if len(addedEdges) == 0 {
		return ops, nil
	}
	// Only reorder incident edges. Construct the full operation from today's
	// graph, rather than restoring an old order of unrelated connections.
	order := []string{}
	for _, edge := range creationMaps(doc["connections"]) {
		if id := stringField(edge, "id"); !removeEdges[id] {
			order = append(order, id)
		}
	}
	order = append(order, addedEdges...)
	restored := slices.Clone(order)
	touched := map[string]bool{}
	for _, id := range u.EdgeOrder {
		touched[id] = true
	}
	next := 0
	for i, id := range order {
		if touched[id] {
			if next >= len(u.EdgeOrder) {
				return nil, stale
			}
			restored[i] = u.EdgeOrder[next]
			next++
		}
	}
	if next != len(u.EdgeOrder) {
		return nil, stale
	}
	if !slices.Equal(restored, order) {
		ops = append(ops, canvas.CanvasOperation{Type: "reorder_connections", ConnectionIDs: restored, ExpectedConnectionIDs: order})
	}
	return ops, nil
}

func applyAgentTargetUndo(repo *repository.Repository, state *cloudAgentRuntime, mutation *model.CloudAgentCanvasMutation, project *model.CanvasProject, current map[string]any, expected string) (string, error) {
	u := state.TargetUndo
	if u == nil || u.StepID != mutation.StepID || u.AfterHash != mutation.AfterSnapshotHash || expected != u.AfterHash ||
		u.Binding != agentTargetBinding(project) || state.Request.TargetScope == nil || u.Binding != state.Request.TargetScope.Binding ||
		project.ID != state.Request.CanvasID || project.UserID != mutation.UserID {
		return "", creationConflict("局部撤销已过期，请重新核对画布")
	}
	ops, err := u.undoOperations(current)
	if err != nil {
		return "", err
	}
	req := canvas.CanvasOperationsRequest{MutationID: "agent-undo:" + mutation.ID, BaseRevision: &project.Revision, Operations: ops, TrustedServerMutation: true}
	if _, err = canvas.New(repo, nil).ApplyUserCanvasOperations(project.UserID, project.ID, req); err != nil {
		return "", err
	}
	after, err := repo.CanvasProjectForUser(project.UserID, project.ID)
	if err != nil {
		return "", err
	}
	restored, err := creationDocument(after.PayloadJSON)
	if err != nil {
		return "", err
	}
	if err := verifyAgentCanvasOperations(ops, restored); err != nil {
		return "", err
	}
	stamp, _ := agentUndoProjection(restored, u.NodeIDs)
	if stamp != u.BeforeStamp {
		return "", creationConflict("局部撤销后目标与原记录不一致")
	}
	u.UndoneHash = cloudAgentCanvasHash(restored)
	u.Inverse = nil
	// A pending model call must not reapply the operation the user just
	// undid, even if another edit later recreates the original target.
	state.Request.TargetScope.Digest = ""
	cloudAgentInvalidateReadCache(state)
	return u.UndoneHash, nil
}
