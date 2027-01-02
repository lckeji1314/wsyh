package app

import (
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/canvas"
	"yingce/backend/internal/repository"
)

// Verify the approved operations against a freshly loaded document, not against
// the outgoing request. Unrelated edits accepted by the canvas merger are kept.
func verifyAgentCanvasOperations(operations []canvas.CanvasOperation, actual map[string]any) error {
	stale := creationConflict("画布回读与本次变更不一致，未确认交付，请重新读取目标")
	nodes, err := agentDeliveryObjects(actual["nodes"])
	if err != nil {
		return err
	}
	edges, err := agentDeliveryObjects(actual["connections"])
	if err != nil {
		return err
	}
	for _, op := range operations {
		switch op.Type {
		case "create_node":
			var desired map[string]any
			if json.Unmarshal(op.Node, &desired) != nil || !agentDeliveredObject(nodes[stringValue(desired["id"])], desired) {
				return stale
			}
		case "patch_node":
			node := nodes[op.ID]
			if node == nil {
				return stale
			}
			for path, expected := range op.Patch {
				if path == "updatedAt" {
					continue
				}
				value, ok := agentCanvasProperty(node, path)
				if !ok || !agentDeliveredValue(value, expected) {
					return stale
				}
			}
		case "remove_node":
			if nodes[op.ID] != nil {
				return stale
			}
			for _, edge := range edges {
				if stringValue(edge["fromNodeId"]) == op.ID || stringValue(edge["toNodeId"]) == op.ID {
					return stale
				}
			}
		case "create_connection", "update_connection":
			var desired map[string]any
			if json.Unmarshal(op.Connection, &desired) != nil {
				return stale
			}
			id := stringValue(desired["id"])
			if op.Type == "update_connection" && id != op.ID || !agentDeliveredObject(edges[id], desired) ||
				nodes[stringValue(desired["fromNodeId"])] == nil || nodes[stringValue(desired["toNodeId"])] == nil {
				return stale
			}
		case "remove_connection":
			if edges[op.ID] != nil {
				return stale
			}
		case "reorder_connections":
			ids := make([]string, 0, len(edges))
			for _, edge := range creationMaps(actual["connections"]) {
				ids = append(ids, stringValue(edge["id"]))
			}
			if !slices.Equal(ids, op.ConnectionIDs) {
				return stale
			}
		case "set_field":
			if !agentDeliveredValue(actual[op.Field], op.Value) {
				return stale
			}
		default:
			return stale
		}
	}
	return nil
}

func agentDeliveryObjects(value any) (map[string]map[string]any, error) {
	objects := creationMaps(value)
	switch raw := value.(type) {
	case []any:
		if len(raw) != len(objects) {
			return nil, creationConflict("画布回读中存在无效对象")
		}
	case nil, []map[string]any:
	default:
		return nil, creationConflict("画布回读格式不完整")
	}
	byID := make(map[string]map[string]any, len(objects))
	for _, item := range objects {
		id, _ := item["id"].(string)
		if id == "" || byID[id] != nil {
			return nil, creationConflict("画布回读缺少真实对象标识或标识重复")
		}
		byID[id] = item
	}
	return byID, nil
}

func agentCanvasProperty(node map[string]any, path string) (any, bool) {
	var value any = node
	for _, part := range strings.Split(path, ".") {
		object, ok := value.(map[string]any)
		if !ok {
			return nil, false
		}
		value = object[part]
	}
	return value, true
}

func agentDeliveredValue(value any, expected json.RawMessage) bool {
	var decoded any
	return json.Unmarshal(expected, &decoded) == nil && reflect.DeepEqual(value, decoded)
}

func agentDeliveredObject(actual, expected map[string]any) bool {
	if actual == nil || expected == nil {
		return false
	}
	// updatedAt belongs to the server's write bookkeeping, not the requested content.
	for k, v := range expected {
		if k == "updatedAt" {
			continue
		}
		if current, ok := actual[k]; !ok || !reflect.DeepEqual(current, v) {
			return false
		}
	}
	for k := range actual {
		if _, ok := expected[k]; !ok && k != "updatedAt" {
			return false
		}
	}
	return true
}

func forceAgentCanvasApproval(call cloudAgentCall, targets ...*CloudAgentTargetScope) bool {
	precise := len(targets) > 0 && targets[0] != nil && targets[0].Mode == "edit"
	switch call.Function.Name {
	case agenttool.CanvasArrangeNodes:
		return precise
	case agenttool.CanvasEditStoryboard, agenttool.CanvasEditBatchTable:
		if !precise {
			return false
		}
		var args struct {
			Action string         `json:"action"`
			Patch  map[string]any `json:"patch"`
		}
		if json.Unmarshal([]byte(call.Function.Arguments), &args) != nil {
			return true
		}
		_, changesRefs := args.Patch["inputNodeIds"]
		_, changesContinuity := args.Patch["continueFromPrevious"]
		return args.Action != "update" || len(args.Patch) != 1 || changesRefs || changesContinuity
	case agenttool.CanvasApplyOps:
	default:
		return false
	}
	args, err := decodeCloudAgentCanvasArgs(call.Function.Arguments)
	if err != nil {
		return false
	}
	for _, op := range args.Ops {
		if op.Type == "remove_node" || op.Type == "disconnect_nodes" || precise && (op.Type == "connect_nodes" || len(args.Ops) > 1 || len(op.Patch) > 1) {
			return true
		}
	}
	return false
}

func validateAgentRemovalBatch(ops []agentCanvasOp, scope *CloudAgentTargetScope) error {
	destructive := false
	for _, op := range ops {
		if op.Type != "remove_node" && op.Type != "disconnect_nodes" {
			continue
		}
		if scope == nil || scope.Digest == "" || scope.Binding == "" {
			return agentTargetOutside()
		}
		if scope.Mode != "edit" {
			return agentTargetReadOnly()
		}
		if op.NodeType != "" || op.Title != nil || op.Content != nil || op.Patch != nil || op.X != nil || op.Y != nil ||
			op.FromNodeID != "" || op.ToNodeID != "" || op.FromHandleID != "" || op.ToHandleID != "" {
			return BadAuthRequest("移除节点或断开连线时只接受操作类型和原始 ID")
		}
		destructive = true
	}
	if destructive {
		for _, op := range ops {
			if op.Type != "remove_node" && op.Type != "disconnect_nodes" {
				return BadAuthRequest("移除和断连必须独立预览，不能与新增或修改混合提交")
			}
		}
	}
	return nil
}

func checkAgentRemovalSources(repo *repository.Repository, userID, canvasID string, doc map[string]any, scope *CloudAgentTargetScope, ops []agentCanvasOp) error {
	if err := validateAgentRemovalBatch(ops, scope); err != nil {
		return err
	}
	if len(ops) == 0 || (ops[0].Type != "remove_node" && ops[0].Type != "disconnect_nodes") {
		return nil
	}
	nodes, err := agentDeliveryObjects(doc["nodes"])
	if err != nil {
		return err
	}
	edges, err := agentDeliveryObjects(doc["connections"])
	if err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, op := range ops {
		ids := []string{op.ID}
		if op.Type == "disconnect_nodes" {
			edge := edges[op.ID]
			ids = []string{stringField(edge, "fromNodeId"), stringField(edge, "toNodeId")}
		}
		for _, id := range ids {
			if !slices.Contains(scope.NodeIDs, id) || nodes[id] == nil {
				return agentTargetOutside()
			}
			if seen[id] {
				continue
			}
			seen[id] = true
			meta, _ := nodes[id]["metadata"].(map[string]any)
			for _, key := range []string{"taskId", "generationTaskId"} {
				if taskID := stringField(meta, key); taskID != "" {
					task, err := repo.TaskForUser(userID, taskID)
					if err != nil || task.ProjectID != canvasID || !cloudAgentTaskTerminal(task.Status) {
						return creationConflict("关联任务尚未结束或状态无法核实，请保留原节点")
					}
				}
			}
			if draft := stringField(meta, "agentDraftRunId"); draft != "" && stringField(meta, "taskId") == "" && stringField(meta, "generationTaskId") == "" {
				owner, err := repo.CloudAgent(userID, draft)
				if err != nil || owner.CanvasID != canvasID || !cloudAgentRunTerminal(owner.Status) || owner.CleanupPending {
					return creationConflict("生成草稿尚未收尾，无法移除或断开")
				}
			}
		}
	}
	return nil
}

func agentRemovalProtected(node map[string]any) bool {
	meta, _ := node["metadata"].(map[string]any)
	if node == nil || node["locked"] == true || meta["locked"] == true {
		return true
	}
	for _, key := range []string{"status", "taskStatus"} {
		switch strings.ToLower(stringField(meta, key)) {
		case "loading", "pending", "queued", "running", "processing", "generating", "uploading", "waiting_approval", "submitting", "cancelling":
			return true
		}
	}
	return false
}

// Structured node references can outlive a visible edge. Never break a row,
// frame, group, or scene binding by treating it as an ordinary graph edge.
func agentCanvasHasReference(value any, id string) bool {
	switch v := value.(type) {
	case map[string]any:
		for key, child := range v {
			k := strings.ToLower(key)
			if strings.HasSuffix(k, "nodeid") || k == "parentid" || k == "groupid" || k == "batchrootid" || k == "sourceid" || k == "targetid" {
				if raw, ok := child.(string); ok && raw == id {
					return true
				}
			}
			if strings.HasSuffix(k, "nodeids") || k == "memberids" || k == "children" {
				if slices.Contains(stringIDs(child), id) {
					return true
				}
			}
			if agentCanvasHasReference(child, id) {
				return true
			}
		}
	case []any:
		for _, item := range v {
			if agentCanvasHasReference(item, id) {
				return true
			}
		}
	case []map[string]any:
		for _, item := range v {
			if agentCanvasHasReference(item, id) {
				return true
			}
		}
	case string:
		return strings.Contains(v, "@[node:"+id+"]")
	}
	return false
}

func agentCanvasRemove(doc map[string]any, scope *CloudAgentTargetScope, op agentCanvasOp, nodes, edges *[]map[string]any) (cloudAgentApprovalPreviewItem, error) {
	item := cloudAgentApprovalPreviewItem{Operation: op.Type}
	if scope == nil || scope.Mode != "edit" {
		return item, agentTargetOutside()
	}
	if op.Type == "remove_node" {
		i := cloudAgentNodeIndex(*nodes, op.ID)
		if i < 0 || !slices.Contains(scope.NodeIDs, op.ID) {
			return item, agentTargetOutside()
		}
		node := (*nodes)[i]
		descriptor, supported := cloudAgentNodeCapabilityForNode(node)
		if !supported || agentRemovalProtected(node) {
			return item, creationConflict("目标节点受保护、已锁定或仍有任务执行中")
		}
		for _, edge := range *edges {
			if stringField(edge, "fromNodeId") == op.ID || stringField(edge, "toNodeId") == op.ID {
				return item, creationConflict("节点仍有关联连线，请明确选择并先断开连线")
			}
		}
		for _, other := range *nodes {
			if stringField(other, "id") != op.ID && agentCanvasHasReference(other, op.ID) {
				return item, creationConflict("其他节点仍引用该节点，请先核对并解除绑定")
			}
		}
		for key, value := range doc {
			if key != "nodes" && key != "connections" && agentCanvasHasReference(value, op.ID) {
				return item, creationConflict("画布业务对象仍引用该节点，无法移除")
			}
		}
		item.NodeID, item.NodeTitle = op.ID, cloudAgentApprovalNodeTitle(node, descriptor.Label)
		item.NodeType, item.NodeTypeLabel = descriptor.Type, descriptor.Label
		item.Summary = fmt.Sprintf("移除%s《%s》，保留原始素材", descriptor.Label, item.NodeTitle)
		*nodes = slices.Delete(*nodes, i, i+1)
		return item, nil
	}
	i := cloudAgentNodeIndex(*edges, op.ID)
	if i < 0 {
		return item, creationConflict("指定连线已不存在，请重新读取画布")
	}
	edge := (*edges)[i]
	from, to := stringField(edge, "fromNodeId"), stringField(edge, "toNodeId")
	if !slices.Contains(scope.NodeIDs, from) || !slices.Contains(scope.NodeIDs, to) {
		return item, agentTargetOutside()
	}
	a, b := cloudAgentNodeByID(*nodes, from), cloudAgentNodeByID(*nodes, to)
	if edge["locked"] == true || agentRemovalProtected(a) || agentRemovalProtected(b) {
		return item, creationConflict("连线端点已锁定或仍有任务执行中")
	}
	if stringField(edge, "fromHandleId") != "" || stringField(edge, "toHandleId") != "" || agentCanvasHasReference(a, to) || agentCanvasHasReference(b, from) {
		return item, creationConflict("此连线包含结构化引用或分镜绑定，请先从对应业务入口处理")
	}
	item.NodeID, item.TargetNodeID = from, to
	item.NodeTitle, item.TargetNodeTitle = cloudAgentApprovalNodeTitle(a, "节点"), cloudAgentApprovalNodeTitle(b, "节点")
	item.NodeType, item.TargetNodeType = stringField(a, "type"), stringField(b, "type")
	item.Summary = fmt.Sprintf("断开《%s》→《%s》的连线", item.NodeTitle, item.TargetNodeTitle)
	*edges = slices.Delete(*edges, i, i+1)
	return item, nil
}

func agentCanvasPatchDetails(node, patch map[string]any) []string {
	position, _ := node["position"].(map[string]any)
	var details []string
	for _, field := range []struct{ key, label string }{{"x", "横坐标"}, {"y", "纵坐标"}, {"width", "宽度"}, {"height", "高度"}} {
		if next, ok := patch[field.key].(float64); ok {
			before := node[field.key]
			if field.key == "x" || field.key == "y" {
				before = position[field.key]
			}
			if prev, ok := before.(float64); ok {
				details = append(details, fmt.Sprintf("%s %g → %g", field.label, prev, next))
			} else {
				details = append(details, fmt.Sprintf("%s设为 %g", field.label, next))
			}
		}
	}
	if body, ok := patch["content"].(string); ok {
		details = append(details, fmt.Sprintf("新正文共 %d 字", len([]rune(body))))
	}
	return details
}

func includeAgentCanvasPlacement(items []cloudAgentApprovalPreviewItem, nodes []map[string]any) {
	for i := range items {
		if items[i].Operation != "add_node" {
			continue
		}
		node := cloudAgentNodeByID(nodes, items[i].NodeID)
		pos, _ := node["position"].(map[string]any)
		x, okX := pos["x"].(float64)
		y, okY := pos["y"].(float64)
		if okX && okY {
			items[i].Details = append(items[i].Details, fmt.Sprintf("位置 (%g, %g)", x, y))
		}
	}
}
