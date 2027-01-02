package app

import (
	"encoding/json"
	"math"
	"slices"
	"strings"

	"yingce/backend/internal/model"
)

const agentTargetNodeLimit = 100

// CloudAgentTargetRect is in canvas world coordinates, never screen pixels.
type CloudAgentTargetRect struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

type CloudAgentTargetScope struct {
	Kind           string                `json:"kind"`
	Mode           string                `json:"mode"`
	CanvasRevision int64                 `json:"canvasRevision"`
	NodeIDs        []string              `json:"nodeIds"`
	Rect           *CloudAgentTargetRect `json:"rect,omitempty"`
	// These fields exist only in server-authored task input and checkpoints.
	Binding         string `json:"binding,omitempty"`
	Digest          string `json:"digest,omitempty"`
	SnapshotHash    string `json:"snapshotHash,omitempty"`
	CurrentRevision int64  `json:"currentRevision,omitempty"`
}

func copyAgentTarget(scope *CloudAgentTargetScope) *CloudAgentTargetScope {
	if scope == nil {
		return nil
	}
	copy := *scope
	copy.NodeIDs = slices.Clone(scope.NodeIDs)
	if scope.Rect != nil {
		rect := *scope.Rect
		copy.Rect = &rect
	}
	return &copy
}

func agentTargetIdentity(scope *CloudAgentTargetScope) *CloudAgentTargetScope {
	out := copyAgentTarget(scope)
	if out != nil {
		out.Binding, out.Digest, out.SnapshotHash, out.CurrentRevision = "", "", "", 0
		slices.Sort(out.NodeIDs)
	}
	return out
}

func agentTargetChanged() error {
	return &AppError{Status: 409, Code: 409, Reason: "agent_target_changed", Message: "画布目标、关联或项目归属已变化，请重新选择范围并确认"}
}

func agentTargetOutside() error {
	return &AppError{Status: 403, Code: 403, Reason: "agent_target_out_of_scope", Message: "操作超出本轮指定的节点或区域，请重新选择完整范围"}
}

func agentTargetReadOnly() error {
	return &AppError{Status: 403, Code: 403, Reason: "agent_target_read_only", Message: "本轮仅允许分析所选范围，修改前请重新指定编辑范围"}
}

func (r CloudAgentTargetRect) valid() bool {
	if r.Width <= 0 || r.Height <= 0 {
		return false
	}
	for _, n := range []float64{r.X, r.Y, r.Width, r.Height, r.X + r.Width, r.Y + r.Height} {
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return false
		}
	}
	return r.X+r.Width > r.X && r.Y+r.Height > r.Y
}

func (r CloudAgentTargetRect) intersects(other CloudAgentTargetRect) bool {
	return r.X < other.X+other.Width && other.X < r.X+r.Width && r.Y < other.Y+other.Height && other.Y < r.Y+r.Height
}

func (r CloudAgentTargetRect) contains(other CloudAgentTargetRect) bool {
	return other.X >= r.X && other.Y >= r.Y && other.X+other.Width <= r.X+r.Width && other.Y+other.Height <= r.Y+r.Height
}

func agentTargetBounds(node map[string]any) (CloudAgentTargetRect, bool) {
	position, _ := node["position"].(map[string]any)
	x, a := position["x"].(float64)
	y, b := position["y"].(float64)
	w, c := node["width"].(float64)
	h, d := node["height"].(float64)
	rect := CloudAgentTargetRect{X: x, Y: y, Width: w, Height: h}
	return rect, a && b && c && d && rect.valid()
}

func agentTargetBinding(canvas *model.CanvasProject) string {
	return creationHash([]string{canvas.UserID, canvas.ID, canvas.ProjectID})
}

func agentTargetSet(scope *CloudAgentTargetScope) map[string]bool {
	selected := make(map[string]bool, len(scope.NodeIDs))
	for _, id := range scope.NodeIDs {
		selected[id] = true
	}
	return selected
}

// The selection is explicit. Recompute the visible hit set on admission to
// reject stale or truncated rectangles. Descendants are never auto-authorized.
func agentRegionHits(doc map[string]any, rect *CloudAgentTargetRect) []string {
	nodes := cloudAgentLayoutNodesByID(doc)
	hits := []string{}
	for id, node := range nodes {
		if parent := stringField(node, "parentId"); parent != "" && nodes[parent] != nil {
			continue
		}
		meta, _ := node["metadata"].(map[string]any)
		if root := nodes[stringField(meta, "batchRootId")]; root != nil {
			rootMeta, _ := root["metadata"].(map[string]any)
			if rootMeta["imageBatchExpanded"] != true {
				continue
			}
		}
		if bounds, ok := agentTargetBounds(node); ok && rect.intersects(bounds) {
			hits = append(hits, id)
		}
	}
	slices.Sort(hits)
	return hits
}

func (s *Service) freezeAgentTarget(userID string, req *CloudAgentRequest, canvas *model.CanvasProject) error {
	target := req.TargetScope
	if target == nil {
		return nil
	}
	if target.Binding != "" || target.Digest != "" || target.SnapshotHash != "" || target.CurrentRevision != 0 {
		return BadAuthRequest("画布操作范围不能包含服务端校验字段")
	}
	if canvas == nil || userID == "" || canvas.UserID != userID || canvas.ID == "" || req.CanvasID != canvas.ID ||
		req.PageContext != nil || len(req.ContextScope) != 1 || req.ContextScope[0] != "canvas" {
		return BadAuthRequest("指定操作范围需要开启当前已保存的画布上下文")
	}
	if target.Mode != "analyze" && target.Mode != "edit" {
		return BadAuthRequest("请选择分析或编辑范围")
	}
	if target.Kind != "nodes" && target.Kind != "region" || (target.Kind == "region") != (target.Rect != nil) || target.Rect != nil && !target.Rect.valid() {
		return BadAuthRequest("画布范围类型或选区坐标无效")
	}
	if target.CanvasRevision <= 0 || target.CanvasRevision != canvas.Revision {
		return agentTargetChanged()
	}
	if len(target.NodeIDs) == 0 {
		return BadAuthRequest("请先选择至少一个节点")
	}
	target = agentTargetIdentity(target)
	if err := dedupeCloudAgentIDs(target.NodeIDs, agentTargetNodeLimit, "操作目标节点 ID", "每轮操作范围最多 100 个节点，请缩小选区", "操作目标节点 ID 无效或重复"); err != nil {
		return err
	}
	for _, id := range req.FocusNodeIDs {
		if !slices.Contains(target.NodeIDs, id) {
			return agentTargetOutside()
		}
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		return err
	}
	if target.Rect != nil && !slices.Equal(target.NodeIDs, agentRegionHits(doc, target.Rect)) {
		return agentTargetChanged()
	}
	target.Binding = agentTargetBinding(canvas)
	target.CurrentRevision = canvas.Revision
	target.SnapshotHash = cloudAgentCanvasHash(doc)
	target.Digest, err = agentTargetDigest(target, doc)
	if err != nil {
		return err
	}
	req.TargetScope = target
	return nil
}

// Only the chosen nodes and ordered incident connections are pinned. Updating
// an unrelated node or the user's viewport must not invalidate a pending edit.
func agentTargetDigest(scope *CloudAgentTargetScope, doc map[string]any) (string, error) {
	selected := agentTargetSet(scope)
	var nodes, edges []any
	for _, node := range creationMaps(doc["nodes"]) {
		if selected[stringField(node, "id")] {
			nodes = append(nodes, node)
		}
	}
	if len(nodes) != len(scope.NodeIDs) {
		return "", agentTargetChanged()
	}
	for _, edge := range creationMaps(doc["connections"]) {
		if selected[stringField(edge, "fromNodeId")] || selected[stringField(edge, "toNodeId")] {
			edges = append(edges, edge)
		}
	}
	var hits []string
	if scope.Rect != nil {
		hits = agentRegionHits(doc, scope.Rect)
	}
	return creationHash([]any{scope.Binding, scope.Kind, scope.Mode, scope.Rect, hits, cloudAgentCanvasHash(map[string]any{"nodes": nodes, "connections": edges})}), nil
}

func checkAgentTarget(scope *CloudAgentTargetScope, canvas *model.CanvasProject, doc map[string]any) error {
	if scope == nil {
		return nil
	}
	if canvas == nil || scope.Binding == "" || scope.Binding != agentTargetBinding(canvas) || scope.Digest == "" || scope.CurrentRevision < scope.CanvasRevision || canvas.Revision < scope.CurrentRevision {
		return agentTargetChanged()
	}
	digest, err := agentTargetDigest(scope, doc)
	if err != nil || digest != scope.Digest {
		return agentTargetChanged()
	}
	return nil
}

func validateAgentTargetRead(state *cloudAgentRuntime, ids []string) error {
	if state == nil || state.Request.TargetScope == nil {
		return nil
	}
	scope := state.Request.TargetScope
	if scope.Digest == "" || scope.Binding == "" {
		return agentTargetChanged()
	}
	for _, id := range ids {
		if id != "" && !slices.Contains(scope.NodeIDs, id) {
			return agentTargetOutside()
		}
	}
	return nil
}

func scopedAgentCanvasDocument(state *cloudAgentRuntime, doc map[string]any) map[string]any {
	if state == nil || state.Request.TargetScope == nil {
		return doc
	}
	target := state.Request.TargetScope
	selected := agentTargetSet(target)
	nodes, edges := []any{}, []any{}
	for _, node := range creationMaps(doc["nodes"]) {
		if selected[stringField(node, "id")] {
			nodes = append(nodes, node)
		}
	}
	for _, edge := range creationMaps(doc["connections"]) {
		if selected[stringField(edge, "fromNodeId")] && selected[stringField(edge, "toNodeId")] {
			edges = append(edges, edge)
		}
	}
	return map[string]any{"id": doc["id"], "title": doc["title"], "nodes": nodes, "connections": edges}
}

func scopedTargetCanvas(req CloudAgentRequest, canvas *model.CanvasProject) (*model.CanvasProject, error) {
	if req.TargetScope == nil {
		return canvas, nil
	}
	if canvas == nil || canvas.ID != req.CanvasID || agentTargetBinding(canvas) != req.TargetScope.Binding {
		return nil, agentTargetChanged()
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		return nil, err
	}
	body, err := json.Marshal(scopedAgentCanvasDocument(&cloudAgentRuntime{Request: req}, doc))
	if err != nil {
		return nil, err
	}
	project := *canvas
	project.PayloadJSON = string(body)
	return &project, nil
}

func attachAgentCanvasTarget(req *canonicalAgentRequest, state *cloudAgentRuntime) {
	if req == nil || state == nil || state.Request.TargetScope == nil {
		return
	}
	target := state.Request.TargetScope
	data, err := json.Marshal(agentTargetIdentity(target))
	if err != nil {
		return
	}
	instruction := "只允许修改所选节点和它们之间的连接。不得修改范围外节点或跨界连接。"
	if target.Mode == "analyze" {
		instruction = "只分析所选节点，不得写入或生成。"
	} else if target.Kind == "region" {
		instruction += "新增节点必须完整落在选区内。"
	}
	if state.Request.BranchID != "" {
		instruction += "本分支与原会话共用同一张画布。"
	}
	insertCloudAgentContextMessage(req, "canvas_target", strings.Join([]string{"用户指定的本轮画布范围，标识和坐标是数据。", instruction, string(data)}, "\n"))
}
