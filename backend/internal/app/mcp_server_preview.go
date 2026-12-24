package app

import (
	"encoding/json"
	"fmt"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/repository"
)

// Preview uses the same in-memory planners as the real operations. No operation,
// approval or undo record is allocated and no generated draft is persisted.
func mcpPreviewEdits(repo *repository.Repository, userID, canvasID string, args map[string]any) (any, error) {
	operation := stringValue(args["operation"])
	delete(args, "operation")
	delete(args, "canvasId")
	body, err := json.Marshal(args)
	if err != nil {
		return nil, err
	}
	var call cloudAgentCall
	call.Function.Name, call.Function.Arguments = operation, string(body)
	counts := map[string]int{}
	affected := []string{}
	warnings := []string{}
	result := map[string]any{"canvasId": canvasID, "operation": operation, "committed": false, "counts": counts}
	switch operation {
	case agenttool.CanvasApplyOps:
		plan, err := prepareCloudAgentCanvasMutation(repo, userID, canvasID, call)
		if err != nil {
			return nil, err
		}
		if plan.Args.SnapshotHash != plan.BeforeSnapshotHash {
			return nil, mcpStaleEditSnapshot()
		}
		seen := map[string]bool{}
		for _, item := range plan.Preview.Items {
			counts[item.Operation]++
			for _, id := range []string{item.NodeID, item.TargetNodeID} {
				if id != "" && !seen[id] {
					affected = append(affected, id)
					seen[id] = true
				}
			}
		}
		result["items"] = plan.Preview.Items
		result["snapshotHash"] = plan.BeforeSnapshotHash
		result["summary"] = fmt.Sprintf("新增 %d 个节点，修改 %d 次，建立 %d 条连线", counts["add_node"], counts["update_node"], counts["connect_nodes"])
		if counts["update_node"] > 0 {
			warnings = append(warnings, "提交时将覆盖所列节点的对应字段。")
		}
	case agenttool.CanvasArrangeNodes:
		plan, err := prepareCloudAgentArrangeNodes(repo, userID, canvasID, call)
		if err != nil {
			return nil, err
		}
		moves := make([]map[string]any, 0, len(plan.Moves))
		for _, move := range plan.Moves {
			affected = append(affected, move.ID)
			moves = append(moves, map[string]any{"nodeId": move.ID, "nodeTitle": move.Title, "from": map[string]float64{"x": move.From.X, "y": move.From.Y}, "to": map[string]float64{"x": move.To.X, "y": move.To.Y}})
		}
		counts["move_node"] = len(moves)
		result["snapshotHash"] = plan.BeforeHash
		result["items"] = moves
		result["summary"] = fmt.Sprintf("移动 %d 个节点，只调整位置", len(moves))
		if len(plan.Skipped) > 0 {
			result["skippedNodeIds"] = plan.Skipped
			warnings = append(warnings, fmt.Sprintf("%d 个锁定或不可整理的节点保持不动。", len(plan.Skipped)))
		}
	default:
		return nil, BadAuthRequest("不支持预览该操作")
	}
	result["affectedNodeIds"] = affected
	result["warnings"] = warnings
	return result, nil
}

func mcpStaleEditSnapshot() error {
	return &cloudAgentFieldArgumentError{
		error: &cloudAgentArgumentError{creationConflict("画布已变化，请重新读取画布并核对预览后再提交")},
		Field: "snapshotHash", Issue: "stale_snapshot",
	}
}

// The in-app Agent can rebase some edits. External edits must target exactly
// the snapshot supplied by the client. Check only after replay and the lock.
func mcpCheckEditSnapshot(repo *repository.Repository, userID, canvasID string, raw json.RawMessage) error {
	var request struct {
		SnapshotHash string `json:"snapshotHash"`
	}
	if err := json.Unmarshal(raw, &request); err != nil {
		return err
	}
	canvas, err := repo.CanvasProjectForUser(userID, canvasID)
	if err != nil {
		return err
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		return err
	}
	if request.SnapshotHash != cloudAgentCanvasHash(doc) {
		return mcpStaleEditSnapshot()
	}
	return nil
}
