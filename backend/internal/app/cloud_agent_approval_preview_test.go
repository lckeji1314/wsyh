package app

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func stringPtr(value string) *string { return &value }

func cloudAgentCaptureMutationPreview() (cloudAgentMutationRecorder, func() (cloudAgentApprovalPreview, bool)) {
	var captured cloudAgentApprovalPreview
	var seen bool
	recorder := func(_ *repository.Repository, input cloudAgentMutationInput) error {
		if input.Preview == nil {
			return errors.New("mutation preview is missing")
		}
		captured, seen = *input.Preview, true
		return nil
	}
	return recorder, func() (cloudAgentApprovalPreview, bool) { return captured, seen }
}

func assertCloudAgentAppliedPreview(t testing.TB, preview cloudAgentApprovalPreview, summary string) {
	t.Helper()
	if len(preview.Items) == 0 || preview.Status != "applied" || preview.Title != "画布修改已写入" ||
		(summary != "" && !strings.Contains(preview.Description, summary)) || strings.Contains(preview.Description, "批准后才会写入") {
		t.Fatalf("write preview does not describe a completed operation: %+v", preview)
	}
}

func TestCloudAgentAppliedPreviewUsesSpecializedItemSummaries(t *testing.T) {
	preview := cloudAgentApprovalPreview{
		Title:       "确认修改分镜脚本",
		Description: "Agent 准备修改分镜脚本。批准后才会写入画布。",
		Items: []cloudAgentApprovalPreviewItem{
			{Operation: "edit_storyboard", Summary: "修改《追逐戏》第 1 镜景别为近景"},
			{Operation: "previs_apply_patch", Summary: "为演员甲添加挥手动作"},
		},
	}

	applied := cloudAgentCanvasAppliedPreview(preview)
	assertCloudAgentAppliedPreview(t, applied, "修改《追逐戏》第 1 镜景别为近景")
	if !strings.Contains(applied.Description, "为演员甲添加挥手动作") {
		t.Fatalf("applied preview lost additional operation summaries: %+v", applied)
	}
	if preview.Status != "" || !strings.Contains(preview.Description, "批准后才会写入") {
		t.Fatalf("preparing the preview mutated the approval version: %+v", preview)
	}
}

func TestCloudAgentMediaSubmittedPreviewUsesSubmittedStage(t *testing.T) {
	approval := cloudAgentMediaApprovalPreview(&cloudAgentMediaPlan{Args: cloudAgentMediaArgs{Mode: "video", Title: "雨夜追逐"}}, "")
	submitted := cloudAgentMediaSubmittedPreview(approval)
	if submitted.Status != "submitted" || submitted.Title != "生成任务已提交" || !strings.Contains(submitted.Description, "生成任务已提交") ||
		!strings.Contains(submitted.Description, "生成结果尚未完成") || strings.Contains(submitted.Description, "尚未提交生成") {
		t.Fatalf("submitted media preview reports the wrong stage: %+v", submitted)
	}
	if !strings.Contains(approval.Description, "尚未提交生成") || approval.Status != "" {
		t.Fatalf("draft approval preview changed its waiting semantics: %+v", approval)
	}
}

func TestCloudAgentCanvasApprovalPreviewDescribesUpdateTargetAndFields(t *testing.T) {
	doc, err := creationDocument(`{"nodes":[{"id":"video-1","type":"video","title":"满月庆祝视频草稿","metadata":{"content":"已提交结果","prompt":"private prompt","status":"succeeded"}}],"connections":[]}`)
	if err != nil {
		t.Fatal(err)
	}
	newTitle := "满月庆祝视频草稿（舒缓呼吸感）"
	newPrompt := "private next prompt"
	items, err := applyCloudAgentCanvasPlan(doc, []agentCanvasOp{{
		Type: "update_node", ID: "video-1", Patch: map[string]any{"title": newTitle, "content": newPrompt},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 {
		t.Fatalf("expected one preview item, got %d", len(items))
	}
	item := items[0]
	if item.NodeTitle != "满月庆祝视频草稿" || item.NodeType != "video" || item.NodeTypeLabel != "视频" {
		t.Fatalf("preview lost target identity: %+v", item)
	}
	if item.ResultTitle != newTitle || strings.Join(item.Fields, "、") != "节点名称、提示词" {
		t.Fatalf("preview lost changed fields: %+v", item)
	}
	raw, _ := json.Marshal(item)
	if strings.Contains(string(raw), "private") {
		t.Fatalf("preview exposed private content or internal id: %s", raw)
	}
	metadata := doc["nodes"].([]map[string]any)[0]["metadata"].(map[string]any)
	generationSpec := metadata["generationSpec"].(map[string]any)
	if metadata["content"] != "已提交结果" || metadata["prompt"] != "private prompt" || generationSpec["prompt"] != newPrompt {
		t.Fatalf("preview mutated media result incorrectly: %+v", metadata)
	}
}

func TestCloudAgentStoryboardConnectionsUseRowHandlesAndPersistBindings(t *testing.T) {
	doc, err := creationDocument(`{"nodes":[{"id":"script-1","type":"script","title":"分镜","metadata":{"storyboard":{"rows":[{"id":"row-1","shotNumber":1,"durationSeconds":5,"assetBindings":[],"imageNodeId":""}],"referenceNodeIds":[]}}},{"id":"image-1","type":"image","title":"环境图","metadata":{"content":"ready","assetCategory":"environment"}},{"id":"video-1","type":"video","title":"镜头视频","metadata":{}}],"connections":[]}`)
	if err != nil {
		t.Fatal(err)
	}
	items, err := applyCloudAgentCanvasPlan(doc, []agentCanvasOp{
		{Type: "update_node", ID: "script-1", Patch: map[string]any{"title": "夜雨分镜", "x": 120.0, "y": 240.0}},
		{Type: "connect_nodes", ID: "edge-asset", FromNodeID: "image-1", ToNodeID: "script-1", ToHandleID: "row:row-1"},
		{Type: "connect_nodes", ID: "edge-output", FromNodeID: "script-1", ToNodeID: "video-1", FromHandleID: "row:row-1"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 3 || len(items[1].Details) != 1 || !strings.Contains(items[1].Details[0], "row-1") {
		t.Fatalf("row handle was not reflected in approval preview: %+v", items)
	}
	connections := creationMaps(doc["connections"])
	if len(connections) != 2 || stringValue(connections[0]["toHandleId"]) != "row:row-1" || stringValue(connections[1]["fromHandleId"]) != "row:row-1" {
		t.Fatalf("row handles were not persisted: %+v", connections)
	}
	script := cloudAgentNodeByID(creationMaps(doc["nodes"]), "script-1")
	if script["title"] != "夜雨分镜" {
		t.Fatalf("script title update was not applied: %#v", script)
	}
	position := script["position"].(map[string]any)
	if position["x"] != 120.0 || position["y"] != 240.0 {
		t.Fatalf("script position update was not applied: %#v", position)
	}
	metadata := script["metadata"].(map[string]any)
	storyboard := metadata["storyboard"].(map[string]any)
	row := creationMaps(storyboard["rows"])[0]
	if stringValue(row["imageNodeId"]) != "" {
		t.Fatalf("asset connection should not be treated as storyboard output: %#v", row)
	}
	bindings := creationMaps(row["assetBindings"])
	if len(bindings) != 1 || stringValue(bindings[0]["nodeId"]) != "image-1" || stringValue(bindings[0]["role"]) != "environment" {
		t.Fatalf("row asset binding was not persisted: %#v", row)
	}
}

func TestCloudAgentCanvasApprovalPreviewDescribesConnectionsAndMixedOperations(t *testing.T) {
	doc, err := creationDocument(`{"nodes":[{"id":"image-1","type":"image","title":"参考图"},{"id":"video-1","type":"video","title":"视频镜头"}],"connections":[]}`)
	if err != nil {
		t.Fatal(err)
	}
	items, err := applyCloudAgentCanvasPlan(doc, []agentCanvasOp{
		{Type: "add_node", ID: "text-1", NodeType: "text", Title: stringPtr("镜头备注"), Content: stringPtr("private body")},
		{Type: "update_node", ID: "video-1", Patch: map[string]any{"title": "视频镜头新版"}},
		{Type: "connect_nodes", ID: "edge-1", FromNodeID: "image-1", ToNodeID: "video-1"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 3 {
		t.Fatalf("expected mixed preview items, got %d", len(items))
	}
	if !strings.Contains(items[0].Summary, "新增文本") || !strings.Contains(items[1].Summary, "节点名称") {
		t.Fatalf("mixed preview summaries are incomplete: %+v", items)
	}
	if !strings.Contains(items[2].Summary, "参考图") || !strings.Contains(items[2].Summary, "视频镜头") {
		t.Fatalf("connection preview omitted endpoints: %+v", items[2])
	}
	preview := cloudAgentCanvasApprovalPreview(items)
	if !strings.Contains(preview.Description, "新增 1 个节点") || !strings.Contains(preview.Description, "修改 1 个节点") || !strings.Contains(preview.Description, "建立 1 条引用连线") {
		t.Fatalf("preview description omitted operation counts: %s", preview.Description)
	}
}

func TestCloudAgentCanvasApprovalPreviewRejectsUnknownTargetInsteadOfFallingBack(t *testing.T) {
	doc, err := creationDocument(`{"nodes":[],"connections":[]}`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = applyCloudAgentCanvasPlan(doc, []agentCanvasOp{{
		Type: "update_node", ID: "missing", Patch: map[string]any{"title": "不能静默写入"},
	}})
	if err == nil || !strings.Contains(err.Error(), "只能更新现有") {
		t.Fatalf("unknown target was not rejected: %v", err)
	}
	// 不存在的节点 ID 是可恢复的参数错误，不能把整轮 Agent 判为失败。
	var fieldErr *cloudAgentFieldArgumentError
	if !errors.As(err, &fieldErr) || fieldErr.Field != "ops[0].id" || fieldErr.Issue != "not_found" {
		t.Fatalf("unknown target should be a repairable field error on ops[0].id, got %v", err)
	}
	var argumentErr *cloudAgentArgumentError
	if !errors.As(err, &argumentErr) {
		t.Fatalf("unknown target should unwrap to cloudAgentArgumentError, got %v", err)
	}
}

// 漏 patch 必须是**可恢复的参数错误**：运行期会把它当工具结果回给模型重试，
// 而不是把整轮判死；未知操作类型（例如删除）仍按准入失败终止。
func TestCloudAgentCanvasApprovalPreviewTreatsInvalidConnectionEndpointsAsArgumentErrors(t *testing.T) {
	for _, tc := range []struct {
		name, from, to, field string
	}{
		{"missing source", "missing", "image-1", "ops[0].fromNodeId"},
		{"missing target", "image-1", "missing", "ops[0].toNodeId"},
		{"self connection", "image-1", "image-1", "ops[0].toNodeId"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			doc, err := creationDocument(`{"nodes":[{"id":"image-1","type":"image","title":"参考图"}],"connections":[]}`)
			if err != nil {
				t.Fatal(err)
			}
			_, err = applyCloudAgentCanvasPlan(doc, []agentCanvasOp{{Type: "connect_nodes", ID: "edge-1", FromNodeID: tc.from, ToNodeID: tc.to}})
			var fieldErr *cloudAgentFieldArgumentError
			if !errors.As(err, &fieldErr) || fieldErr.Field != tc.field {
				t.Fatalf("expected repairable field error %q, got %v", tc.field, err)
			}
		})
	}
}

func TestCloudAgentCanvasApprovalPreviewTreatsMissingPatchAsArgumentError(t *testing.T) {
	doc, err := creationDocument(`{"nodes":[{"id":"image-1","type":"image","title":"参考图"}],"connections":[]}`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = applyCloudAgentCanvasPlan(doc, []agentCanvasOp{{Type: "update_node", ID: "image-1"}})
	var argumentErr *cloudAgentArgumentError
	if !errors.As(err, &argumentErr) {
		t.Fatalf("漏 patch 应当是可恢复的参数错误，实际：%v", err)
	}

	_, err = applyCloudAgentCanvasPlan(doc, []agentCanvasOp{{Type: "delete_node", ID: "image-1"}})
	if err == nil {
		t.Fatal("未知画布写操作必须仍然报错")
	}
	if errors.As(err, &argumentErr) {
		t.Fatalf("未知画布写操作不能被当成可恢复的参数错误：%v", err)
	}
}

func TestCloudAgentTargetRemoveRequiresExactEndpointsAndApproval(t *testing.T) {
	const raw = `{"nodes":[{"id":"a","type":"text","title":"A"},{"id":"b","type":"text","title":"B"},{"id":"outside","type":"text","title":"C"}],"connections":[{"id":"line","fromNodeId":"a","toNodeId":"b"}]}`
	scope := &CloudAgentTargetScope{Kind: "nodes", Mode: "edit", NodeIDs: []string{"a", "b"}, Digest: "guard", Binding: "owner"}
	disconnect := agentCanvasOp{Type: "disconnect_nodes", ID: "line"}
	remove := agentCanvasOp{Type: "remove_node", ID: "a"}
	call := cloudAgentCall{ID: "remove-call"}
	call.Function.Name = "canvas_apply_ops"
	for _, op := range []agentCanvasOp{disconnect, remove} {
		payload, _ := json.Marshal(agentCanvasArgs{SnapshotHash: "current", Ops: []agentCanvasOp{op}})
		call.Function.Arguments = string(payload)
		if !forceAgentCanvasApproval(call, scope) || !forceAgentCanvasApproval(call) {
			t.Fatal("destructive changes must await approval")
		}
	}
	for _, scenario := range []string{"no-scope", "outside", "cross-edge", "read-only", "locked", "running", "linked", "handle", "frame", "mention", "operation-mix", "extra-field", "allow"} {
		t.Run(scenario, func(t *testing.T) {
			doc, err := creationDocument(raw)
			if err != nil {
				t.Fatal(err)
			}
			target := copyAgentTarget(scope)
			ops := []agentCanvasOp{disconnect, remove}
			nodes := creationMaps(doc["nodes"])
			switch scenario {
			case "no-scope":
				target = nil
			case "outside":
				ops = []agentCanvasOp{{Type: "remove_node", ID: "outside"}}
			case "cross-edge":
				target.NodeIDs = []string{"a"}
			case "read-only":
				target.Mode = "analyze"
			case "locked":
				nodes[1]["metadata"] = map[string]any{"locked": true}
			case "running":
				nodes[0]["metadata"] = map[string]any{"taskStatus": "running"}
			case "linked":
				ops = []agentCanvasOp{remove}
			case "handle":
				creationMaps(doc["connections"])[0]["toHandleId"] = "row:1"
			case "frame":
				nodes[1]["metadata"] = map[string]any{"generationSpec": map[string]any{"videoStartFrameNodeId": "a"}}
			case "mention":
				nodes[2]["metadata"] = map[string]any{"content": "前图 @[node:a]"}
			case "operation-mix":
				ops = append(ops, agentCanvasOp{ID: "a", Type: "add_node", NodeType: "text"})
			case "extra-field":
				ops[1].NodeType = "image"
			}
			items, err := applyCloudAgentCanvasPlan(doc, ops, target)
			if scenario != "allow" {
				if err == nil {
					t.Fatal("unsafe removal succeeded")
				}
				return
			}
			if err != nil || len(items) != 2 || len(creationMaps(doc["nodes"])) != 2 || len(creationMaps(doc["connections"])) != 0 {
				t.Fatalf("remove: %+v %v", items, err)
			}
			if items[0].Operation != "disconnect_nodes" || items[0].NodeID != "a" || items[0].TargetNodeID != "b" || !strings.Contains(items[1].Summary, "保留原始素材") {
				t.Fatalf("missing impact preview: %+v", items)
			}
		})
	}
}

func TestCloudAgentTargetRebasesOnlyFrozenApprovedGraph(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	project, err := s.repo.CanvasProjectForUser("user", "agent-canvas")
	if err != nil {
		t.Fatal(err)
	}
	doc, _ := creationDocument(project.PayloadJSON)
	doc["connections"] = []any{map[string]any{"id": "line", "fromNodeId": "cat", "toNodeId": "hero"}}
	save := func() {
		t.Helper()
		body, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		project.PayloadJSON = string(body)
		project.Revision++
		if err := db.Model(&model.CanvasProject{}).Where("id = ?", project.ID).Updates(map[string]any{"revision": project.Revision, "payload_json": project.PayloadJSON}).Error; err != nil {
			t.Fatal(err)
		}
	}
	save()
	req := agentTestRequest()
	req.PermissionMode = "request_approval"
	req.TargetScope = &CloudAgentTargetScope{Kind: "nodes", Mode: "edit", NodeIDs: []string{"cat", "hero"}, CanvasRevision: project.Revision}
	if err := s.freezeAgentTarget("user", &req, project); err != nil {
		t.Fatal(err)
	}
	repo := repoForAgentTarget(s.repo, &cloudAgentRuntime{Request: req})
	makeCall := func(ops []map[string]any) cloudAgentCall {
		raw, _ := json.Marshal(map[string]any{"snapshotHash": req.TargetScope.SnapshotHash, "ops": ops})
		call := cloudAgentCall{ID: "target-batch"}
		call.Function.Name = "canvas_apply_ops"
		call.Function.Arguments = string(raw)
		return call
	}
	calls := []cloudAgentCall{
		makeCall([]map[string]any{{"type": "update_node", "id": "cat", "patch": map[string]any{"title": "新版一"}}, {"type": "update_node", "id": "hero", "patch": map[string]any{"title": "新版二"}}}),
		makeCall([]map[string]any{{"type": "disconnect_nodes", "id": "line"}}),
	}
	var previews []string
	for _, call := range calls {
		plan, err := prepareCloudAgentCanvasMutation(repo, "user", project.ID, call)
		if err != nil {
			t.Fatal(err)
		}
		previews = append(previews, creationHash(plan.Preview))
	}
	cloudAgentNodeByID(creationMaps(doc["nodes"]), "shot-1")["title"] = "范围外独立编辑"
	save()
	for i, call := range calls {
		if _, err := prepareCloudAgentCanvasMutation(s.repo, "user", project.ID, call); err == nil {
			t.Fatal("unscoped call accepted stale approval")
		}
		plan, err := prepareCloudAgentCanvasMutation(repo, "user", project.ID, call)
		if err != nil || creationHash(plan.Preview) != previews[i] || cloudAgentNodeByID(creationMaps(plan.Document["nodes"]), "shot-1")["title"] != "范围外独立编辑" {
			t.Fatalf("rebase changed the approved operation: %v", err)
		}
		forged := call
		forged.Function.Arguments = strings.ReplaceAll(call.Function.Arguments, req.TargetScope.SnapshotHash, strings.Repeat("1", 64))
		if _, err := prepareCloudAgentCanvasMutation(repo, "user", project.ID, forged); err == nil {
			t.Fatal("unrecognized hash accepted")
		}
	}
	cloudAgentNodeByID(creationMaps(doc["nodes"]), "cat")["title"] = "目标已变更"
	save()
	for _, call := range calls {
		if _, err := prepareCloudAgentCanvasMutation(repo, "user", project.ID, call); err == nil {
			t.Fatal("stale target accepted")
		}
	}
}

func TestCloudAgentTargetComplexWritesRequireFreshApproval(t *testing.T) {
	scope := &CloudAgentTargetScope{Mode: "edit"}
	for _, test := range []struct {
		name string
		raw  string
		want bool
	}{
		{"canvas_arrange_nodes", `{}`, true},
		{"canvas_edit_storyboard", `{"action":"update","patch":{"dialogue":"kept private","durationSeconds":3}}`, true},
		{"canvas_edit_storyboard", `{"action":"remove","rowId":"row-1"}`, true},
		{"canvas_edit_storyboard", `{"action":"update","patch":{"dialogue":"kept private"}}`, false},
		{"canvas_edit_batch_table", `{"action":"update","patch":{"inputNodeIds":["x"]}}`, true},
		{"canvas_edit_batch_table", `{"action":"update","patch":{"prompt":"kept private","enabled":false}}`, true},
		{"canvas_edit_batch_table", `{"action":"remove_reference_column"}`, true},
		{"canvas_apply_ops", `{"snapshotHash":"current","ops":[{"id":"e","type":"connect_nodes","fromNodeId":"x","toNodeId":"y"}]}`, true},
	} {
		call := cloudAgentCall{ID: "scoped-write"}
		call.Function.Name, call.Function.Arguments = test.name, test.raw
		if got := forceAgentCanvasApproval(call, scope); got != test.want || forceAgentCanvasApproval(call) {
			t.Fatalf("%s forced=%v, want %v", test.name, got, test.want)
		}
		preview := cloudAgentApprovalPreview{Items: []cloudAgentApprovalPreviewItem{{}}}
		enrichTargetApprovalPreview(&preview, scope, call)
		if test.want && strings.HasPrefix(test.name, "canvas_edit_") && len(preview.Items[0].Details) == 0 {
			t.Fatalf("missing details for %s", test.raw)
		}
		body, _ := json.Marshal(preview)
		if strings.Contains(string(body), "kept private") {
			t.Fatal("preview included private content")
		}
	}
}

func TestCloudAgentTargetCompoundDiffKeepsSensitiveContentPrivate(t *testing.T) {
	doc, err := creationDocument(`{"nodes":[{"id":"lead","type":"text","position":{"x":4,"y":5},"metadata":{"content":"private"}}]}`)
	if err != nil {
		t.Fatal(err)
	}
	op := agentCanvasOp{Type: "update_node", ID: "lead", Patch: map[string]any{"x": 17.0, "content": "private prompt"}}
	call := cloudAgentCall{ID: "move"}
	call.Function.Name = "canvas_apply_ops"
	payload, _ := json.Marshal(agentCanvasArgs{SnapshotHash: "x", Ops: []agentCanvasOp{op}})
	call.Function.Arguments = string(payload)
	if forceAgentCanvasApproval(call) || !forceAgentCanvasApproval(call, &CloudAgentTargetScope{Mode: "edit"}) {
		t.Fatal("compound preview did not respect the precise edit boundary")
	}
	items, err := applyCloudAgentCanvasPlan(doc, []agentCanvasOp{op})
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(items)
	if strings.Contains(string(raw), "private") || !strings.Contains(string(raw), "4 → 17") {
		t.Fatalf("unexpected diff %s", raw)
	}
}
