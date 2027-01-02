package app

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

const agentTargetTestDocument = `{"nodes":[{"id":"a","type":"text","title":"目标","position":{"x":10,"y":15},"width":300,"height":180,"metadata":{"content":"可见内容"}},{"id":"b","type":"text","title":"其它","position":{"x":1700,"y":20},"width":280,"height":180,"metadata":{"content":"不应随选区展示"}}],"connections":[],"viewport":{"x":27,"y":60,"zoom":1.5}}`

func agentTargetTestFixture(t *testing.T) (*Service, *model.CanvasProject, *cloudAgentRuntime) {
	t.Helper()
	s, db, _, _ := creationTestService(t)
	canvas := &model.CanvasProject{ID: "agent-canvas", UserID: "user", Title: "范围", PayloadJSON: agentTargetTestDocument}
	if err := db.Create(canvas).Error; err != nil {
		t.Fatal(err)
	}
	req := agentTestRequest()
	req.PermissionMode = "request_approval"
	req.TargetScope = &CloudAgentTargetScope{Kind: "region", Mode: "edit", CanvasRevision: canvas.Revision, NodeIDs: []string{"a"}, Rect: &CloudAgentTargetRect{Width: 1500, Height: 700}}
	if err := s.freezeAgentTarget("user", &req, canvas); err != nil {
		t.Fatal(err)
	}
	return s, canvas, &cloudAgentRuntime{Request: req}
}

func TestCloudAgentTargetAdmissionAndReadIsolation(t *testing.T) {
	s, canvas, state := agentTargetTestFixture(t)
	target := state.Request.TargetScope
	if target.Digest == "" || target.Binding == "" || target.CurrentRevision != canvas.Revision {
		t.Fatal("missing server baseline")
	}
	for _, bad := range []func(*CloudAgentTargetScope){
		func(t *CloudAgentTargetScope) { t.NodeIDs = []string{"a", "a"} },
		func(t *CloudAgentTargetScope) { t.NodeIDs = []string{"b"} },
		func(t *CloudAgentTargetScope) { t.NodeIDs = nil },
		func(t *CloudAgentTargetScope) { t.NodeIDs = make([]string, 101) },
		func(t *CloudAgentTargetScope) { t.Rect.Width = 0 },
		func(t *CloudAgentTargetScope) { t.Rect.Width = 10 },
		func(t *CloudAgentTargetScope) { t.CanvasRevision++ },
		func(t *CloudAgentTargetScope) { t.Kind = "nodes" },
		func(t *CloudAgentTargetScope) { t.Mode = "auto" },
		func(t *CloudAgentTargetScope) { t.Digest = "forged" },
		func(t *CloudAgentTargetScope) { t.SnapshotHash = "forged" },
		func(t *CloudAgentTargetScope) { t.CurrentRevision = 42 },
		func(t *CloudAgentTargetScope) { t.Binding = "other" },
	} {
		req := state.Request
		req.TargetScope = agentTargetIdentity(target)
		bad(req.TargetScope)
		if err := s.freezeAgentTarget("user", &req, canvas); err == nil {
			t.Fatalf("admitted invalid scope: %+v", req.TargetScope)
		}
	}
	full, _ := creationDocument(canvas.PayloadJSON)
	call := cloudAgentCall{ID: "read"}
	call.Function.Name, call.Function.Arguments = "canvas_get_state", "{}"
	result, err := cloudAgentHandleCanvasGetState(s.repo, "user", state, call)
	if err != nil {
		t.Fatal(err)
	}
	view := result.(map[string]any)
	body, _ := json.Marshal(view)
	if strings.Contains(string(body), "不应随选区展示") || len(creationMaps(view["nodes"])) != 1 || view["snapshotHash"] != cloudAgentCanvasHash(full) || view["mediaSnapshotHash"] != cloudAgentMediaContentHash(full) {
		t.Fatalf("unexpected scoped projection: %s", body)
	}
	other := *state
	other.Request.TargetScope = nil
	if cloudAgentReadCacheKeyForState(s.repo, "user", state, call) == cloudAgentReadCacheKeyForState(s.repo, "user", &other, call) {
		t.Fatal("read cache reused outside target")
	}
	call.Function.Arguments = `{"nodeIds":["b"]}`
	if _, err := cloudAgentHandleCanvasGetState(s.repo, "user", state, call); err == nil {
		t.Fatal("read an outside node")
	}
	call.Function.Arguments = `{"nodeId":"b"}`
	if _, err := cloudAgentHandleCanvasReadText(s.repo, "user", state, call); err == nil {
		t.Fatal("read outside text")
	}
	for name, input := range map[string]string{
		"preflight": `{"mode":"image","items":[{"nodeId":"b"}]}`,
		"model":     `{"mode":"image","referenceNodeIds":["b"]}`,
		"overlay":   `{"nodeId":"b","annotations":[{"label":"outside","x":0.2,"y":0.1}]}`,
	} {
		call.Function.Arguments = input
		switch name {
		case "preflight":
			_, err = cloudAgentHandleCanvasPreflight(s.repo, "user", state, call, s)
		case "model":
			_, err = cloudAgentHandleModelList(s.repo, "user", state, call, s)
		case "overlay":
			_, err = cloudAgentRenderImageAnnotations(s.repo, "user", state, call, s)
		}
		if e, ok := err.(*AppError); !ok || e.Reason != "agent_target_out_of_scope" {
			t.Fatalf("%s accessed an unselected node: %v", name, err)
		}
	}
	req := state.Request
	req.TargetScope = agentTargetIdentity(target)
	req.TargetScope.Mode = "analyze"
	if err := s.freezeAgentTarget("user", &req, canvas); err != nil {
		t.Fatal(err)
	}
	if _, err := bindAgentCanvasTarget(s.repo, "user", &cloudAgentRuntime{Request: req}); err == nil {
		t.Fatal("analysis acquired a write scope")
	}
}

func TestCloudAgentTargetLayoutPreviewOnlyUsesChosenNodes(t *testing.T) {
	s, _, _ := agentMediaFixture(t)
	req := agentTestRequest()
	canvas, err := s.repo.CanvasProjectForUser("user", req.CanvasID)
	if err != nil {
		t.Fatal(err)
	}
	req.PermissionMode = "request_approval"
	req.TargetScope = &CloudAgentTargetScope{Kind: "nodes", Mode: "edit", CanvasRevision: canvas.Revision, NodeIDs: []string{"hero", "cat"}}
	if err := s.freezeAgentTarget("user", &req, canvas); err != nil {
		t.Fatal(err)
	}
	scoped := repoForAgentTarget(s.repo, &cloudAgentRuntime{Request: req})
	preview := func(args cloudAgentArrangeArgs) (*cloudAgentArrangePlan, error) {
		args.SnapshotHash = req.TargetScope.SnapshotHash
		args.DryRun = true
		args.Mode = "grid"
		raw, err := json.Marshal(args)
		if err != nil {
			t.Fatal(err)
		}
		call := cloudAgentCall{ID: "layout"}
		call.Function.Name, call.Function.Arguments = "canvas_arrange_nodes", string(raw)
		return prepareCloudAgentArrangeNodes(scoped, "user", req.CanvasID, call)
	}
	plan, err := preview(cloudAgentArrangeArgs{})
	if err != nil {
		t.Fatal(err)
	}
	if _, outside := plan.Positions["shot-1"]; outside || len(plan.Positions) != 2 {
		t.Fatalf("implicit layout changed unselected nodes: %+v", plan.Positions)
	}
	for _, args := range []cloudAgentArrangeArgs{
		{NodeIDs: []string{"hero", "shot-1"}},
		{Groups: []cloudAgentArrangeGroup{{NodeIDs: []string{"hero", "cat", "shot-1"}}}},
	} {
		if _, err := preview(args); err == nil {
			t.Fatal("out-of-scope dry run succeeded")
		}
	}
}

func TestCloudAgentTargetStructuredPreviewRejectsOutsideIDs(t *testing.T) {
	s, canvas, state := agentTargetTestFixture(t)
	scoped := repoForAgentTarget(s.repo, state)
	for _, tc := range []struct {
		table bool
		args  string
	}{
		{false, `{"snapshotHash":"current","nodeId":"b","action":"append","patch":{"dialogue":"越界"}}`},
		{false, `{"snapshotHash":"current","nodeId":"a","action":"bind_outputs","rowId":"row1","linkedNodeIds":["b"]}`},
		{true, `{"snapshotHash":"current","nodeId":"b","action":"append","patch":{"prompt":"越界"}}`},
		{true, `{"snapshotHash":"current","nodeId":"a","action":"append","patch":{"inputNodeIds":["b"]}}`},
	} {
		call := cloudAgentCall{ID: "structured"}
		call.Function.Arguments = strings.Replace(tc.args, "current", state.Request.TargetScope.SnapshotHash, 1)
		var err error
		if tc.table {
			_, err = prepareCloudAgentBatchTableEdit(scoped, "user", canvas.ID, call)
		} else {
			_, err = prepareCloudAgentStoryboardEdit(scoped, "user", canvas.ID, call)
		}
		if e, ok := err.(*AppError); !ok || e.Reason != "agent_target_out_of_scope" {
			t.Fatalf("unexpected structured preview authorization: %v", err)
		}
	}
}

func TestCloudAgentTargetRebasesOnlyUnrelatedEdits(t *testing.T) {
	s, original, state := agentTargetTestFixture(t)
	update := *original
	update.PayloadJSON = strings.Replace(update.PayloadJSON, "不应随选区展示", "用户在其他区域的新内容", 1)
	if err := s.repo.UpsertCanvasProject(&update); err != nil {
		t.Fatal(err)
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	call := cloudAgentCall{ID: "approved"}
	call.Function.Name = "canvas_apply_ops"
	call.Function.Arguments = `{"snapshotHash":"` + state.Request.TargetScope.SnapshotHash + `","ops":[{"type":"update_node","id":"a","patch":{"title":"已处理"}}]}`
	if _, err := applyCloudAgentCanvas(repoForAgentTarget(s.repo, state), "user", original.ID, call, policy); err != nil {
		t.Fatalf("unrelated change blocked approved edit: %v", err)
	}
	persisted, err := s.repo.CanvasProjectForUser("user", original.ID)
	if err != nil || !strings.Contains(persisted.PayloadJSON, "用户在其他区域的新内容") || !strings.Contains(persisted.PayloadJSON, "已处理") {
		t.Fatalf("unexpected persisted graph: %+v %v", persisted, err)
	}
}

func TestCloudAgentTargetGuardFreezesEdgesAndReferences(t *testing.T) {
	_, canvas, state := agentTargetTestFixture(t)
	scope := state.Request.TargetScope
	before, _ := creationDocument(canvas.PayloadJSON)
	for name, mutate := range map[string]func(map[string]any){
		"outside change": func(doc map[string]any) { cloudAgentLayoutNodesByID(doc)["b"]["title"] = "outside" },
		"edge": func(doc map[string]any) {
			doc["connections"] = []any{map[string]any{"id": "link", "fromNodeId": "a", "toNodeId": "b"}}
		},
		"implicit reference": func(doc map[string]any) {
			cloudAgentLayoutNodesByID(doc)["a"]["metadata"].(map[string]any)["videoStartFrameNodeId"] = "b"
		},
		"outside movement": func(doc map[string]any) {
			cloudAgentLayoutNodesByID(doc)["a"]["position"] = map[string]any{"x": 1450.0, "y": 15.0}
		},
		"viewport":    func(doc map[string]any) { doc["viewport"] = map[string]any{"zoom": 2.0} },
		"global edit": func(doc map[string]any) { doc["previsScenes"] = []any{} },
	} {
		after, _ := creationDocument(canvas.PayloadJSON)
		mutate(after)
		if err := validateAgentTargetDelta(scope, before, after); err == nil {
			t.Fatalf("%s escaped the guard", name)
		}
	}
	after, _ := creationDocument(canvas.PayloadJSON)
	cloudAgentLayoutNodesByID(after)["b"]["title"] = "外部合法修改"
	if err := checkAgentTarget(scope, canvas, after); err != nil {
		t.Fatalf("unrelated edit invalidated target: %v", err)
	}
	after["connections"] = []any{map[string]any{"id": "edge", "fromNodeId": "b", "toNodeId": "a"}}
	if err := checkAgentTarget(scope, canvas, after); err == nil {
		t.Fatal("incoming edge changed without invalidation")
	}
	if err := checkAgentMediaTargets(scope, cloudAgentMediaArgs{NodeID: "a", ReferenceNodeIDs: []string{"b"}}, creationMaps(before["nodes"])); err == nil {
		t.Fatal("media reference escaped target")
	}
}

func TestCloudAgentTargetSaveAndStaleBranch(t *testing.T) {
	s, canvas, state := agentTargetTestFixture(t)
	policy, err := s.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	stale := *state
	stale.Request.TargetScope = copyAgentTarget(state.Request.TargetScope)
	before := state.Request.TargetScope.Digest
	scoped := repoForAgentTarget(s.repo, state)
	doc, _ := creationDocument(canvas.PayloadJSON)
	cloudAgentLayoutNodesByID(doc)["a"]["title"] = "本次修改"
	if err := saveCloudAgentDocument(scoped, canvas, doc, policy); err != nil {
		t.Fatal(err)
	}
	if state.Request.TargetScope.Digest == before || state.Request.TargetScope.CurrentRevision != canvas.Revision {
		t.Fatal("own receipt did not advance baseline")
	}
	if _, err := bindAgentCanvasTarget(s.repo, "user", &stale); err == nil {
		t.Fatal("stale branch accepted a newer target")
	}
	invalid, _ := creationDocument(canvas.PayloadJSON)
	cloudAgentLayoutNodesByID(invalid)["b"]["title"] = "非法越界"
	if err := saveCloudAgentDocument(scoped, canvas, invalid, policy); err == nil {
		t.Fatal("out-of-scope write persisted")
	}
	if _, err := applyCloudAgentCanvasPlan(doc, []agentCanvasOp{{Type: "add_node", ID: "new", NodeType: "text"}}); err != nil {
		t.Fatal(err)
	}
	if err := placeAgentTargetAdditions(state.Request.TargetScope, doc, []agentCanvasOp{{Type: "add_node", ID: "new"}}); err != nil {
		t.Fatal(err)
	}
	if err := saveCloudAgentDocument(scoped, canvas, doc, policy); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(state.Request.TargetScope.NodeIDs, "new") {
		t.Fatal("own addition missing from new baseline")
	}
	current, err := s.repo.CanvasProjectForUser("user", canvas.ID)
	if err != nil {
		t.Fatal(err)
	}
	stored, _ := creationDocument(current.PayloadJSON)
	byID := cloudAgentLayoutNodesByID(stored)
	if byID["a"]["title"] != "本次修改" || byID["b"]["title"] != "其它" || byID["new"] == nil || stored["viewport"].(map[string]any)["zoom"] != 1.5 {
		t.Fatalf("unexpected writeback: %+v", stored)
	}
}

// 线上复现：Agent 读完分镜准备改第三镜，用户在画布上删掉一个无关节点，
// Agent 的修改被整画布哈希判为"画布已变化"，整轮失败。
// 分镜/批量表的版本只看目标节点本身：无关节点的增删改不影响；目标节点被改才拒绝。
func TestCloudAgentStoryboardEditSurvivesUnrelatedCanvasChanges(t *testing.T) {
	s, canvas := cloudAgentStoryboardFixture(t)
	rows := createCloudAgentStoryboardForTest(t, s, canvas)
	policy, err := s.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}

	// 用户在画布上加一个无关节点。
	stored, err := s.repo.CanvasProjectForUser("user", canvas.ID)
	if err != nil {
		t.Fatal(err)
	}
	doc, _ := creationDocument(stored.PayloadJSON)
	doc["nodes"] = append(creationMaps(doc["nodes"]), map[string]any{"id": "scratch", "type": "text", "metadata": map[string]any{"content": "随手记"}})
	raw, _ := json.Marshal(doc)
	before := stored.PayloadJSON
	stored.PayloadJSON = string(raw)
	if err := saveCreationCanvasWithHistory(s.repo, stored, before); err != nil {
		t.Fatal(err)
	}

	// Agent 用生产读工具读取分镜，拿到的版本号。
	state := &cloudAgentRuntime{Request: CloudAgentRequest{CanvasID: canvas.ID}}
	read := cloudAgentCall{ID: "read"}
	read.Function.Name = "canvas_read_storyboard"
	read.Function.Arguments = `{"nodeId":"storyboard-1"}`
	view, err := cloudAgentReadTool(s.repo, "user", state, read)
	if err != nil {
		t.Fatal(err)
	}
	readHash, _ := view.(map[string]any)["snapshotHash"].(string)
	if readHash == "" {
		t.Fatal("storyboard read returned no snapshotHash")
	}

	// 用户删掉那个无关节点（与截图里的操作一致）。
	stored, _ = s.repo.CanvasProjectForUser("user", canvas.ID)
	doc, _ = creationDocument(stored.PayloadJSON)
	kept := []map[string]any{}
	for _, node := range creationMaps(doc["nodes"]) {
		if stringValue(node["id"]) != "scratch" {
			kept = append(kept, node)
		}
	}
	doc["nodes"] = kept
	raw, _ = json.Marshal(doc)
	before = stored.PayloadJSON
	stored.PayloadJSON = string(raw)
	if err := saveCreationCanvasWithHistory(s.repo, stored, before); err != nil {
		t.Fatal(err)
	}

	edit := cloudAgentStoryboardCall(t, "canvas_edit_storyboard", "edit-after-unrelated-delete", map[string]any{
		"snapshotHash": readHash, "nodeId": "storyboard-1", "action": "update", "rowId": stringValue(rows[0]["id"]),
		"patch": map[string]any{"dialogue": "差两文！"},
	})
	result, err := applyCloudAgentStoryboardMutation(s.repo, "user", canvas.ID, edit, policy)
	if err != nil {
		t.Fatalf("unrelated node deletion must not block the storyboard edit: %v", err)
	}
	after, _ := s.repo.CanvasProjectForUser("user", canvas.ID)
	if !strings.Contains(after.PayloadJSON, "差两文！") {
		t.Fatal("edit was not written")
	}

	// 返回的新版本号可以直接用于下一次修改（同一轮连续改多镜）。
	nextHash, _ := result.(map[string]any)["snapshotHash"].(string)
	next := cloudAgentStoryboardCall(t, "canvas_edit_storyboard", "next-edit", map[string]any{
		"snapshotHash": nextHash, "nodeId": "storyboard-1", "action": "update", "rowId": stringValue(rows[1]["id"]),
		"patch": map[string]any{"dialogue": "拍铜板报价"},
	})
	if _, err := applyCloudAgentStoryboardMutation(s.repo, "user", canvas.ID, next, policy); err != nil {
		t.Fatalf("follow-up edit with returned version failed: %v", err)
	}

	// 目标分镜本身被别处改过：旧版本号必须被拒绝，不能覆盖用户的修改。
	if _, err := applyCloudAgentStoryboardMutation(s.repo, "user", canvas.ID, edit, policy); err == nil || !strings.Contains(err.Error(), "被修改过") {
		t.Fatalf("stale version of the same storyboard must be rejected: %v", err)
	}
}
