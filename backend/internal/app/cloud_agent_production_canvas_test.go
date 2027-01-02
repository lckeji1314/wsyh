package app

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

func TestCloudAgentProductionCanvasInventory(t *testing.T) {
	for _, count := range []int{500, 1000} {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			s, db, _, _ := creationTestService(t)
			nodes := make([]map[string]any, 0, count)
			tasks := make([]model.Task, 0, 52)
			for i := 0; i < count; i++ {
				id := fmt.Sprintf("n-%04d", i)
				node := layoutNode(id, "video", float64(i*320), 0)
				if i < 52 {
					taskID := "task-" + id
					node["metadata"].(map[string]any)["taskId"] = taskID
					task := model.Task{ID: taskID, UserID: "user", ProjectID: "agent-canvas", Type: "canvas_video", InputJSON: "{}", Status: model.TaskStatusFailed}
					if i == 50 {
						task.ProjectID = "other-canvas"
					}
					if i == 51 {
						task.UserID = "peer"
					}
					tasks = append(tasks, task)
				}
				nodes = append(nodes, node)
			}
			doc := map[string]any{"nodes": nodes, "connections": []any{map[string]any{"id": "edge", "fromNodeId": "n-0000", "toNodeId": "n-0001"}}}
			raw, err := json.Marshal(doc)
			if err != nil {
				t.Fatal(err)
			}
			if err := db.Create(&model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: string(raw)}).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.CreateInBatches(&tasks, 5).Error; err != nil {
				t.Fatal(err)
			}
			reads := 0
			if err := db.Callback().Query().After("gorm:query").Register("production:task_reads", func(tx *gorm.DB) {
				if tx.Statement.Table == "tasks" {
					reads++
				}
			}); err != nil {
				t.Fatal(err)
			}
			a := productionAction{Domain: "canvas", Action: "inventory", Mode: "read", State: &cloudAgentRuntime{Request: agentTestRequest()}, UserID: "user", ProductionID: "work"}
			a.State.Request.Production = &AgentProductionIntent{ID: a.ProductionID, Kind: "canvas"}
			first, err := s.productionCanvas(t.Context(), a)
			if err != nil {
				t.Fatal(err)
			}
			view := first.Data.(map[string]any)
			items := view["nodes"].([]map[string]any)
			byStatus := view["byTaskStatus"].(map[string]int)
			if reads != 2 || view["totalNodes"] != count || view["nextOffset"] != 40 || len(items) != 40 ||
				byStatus["failed"] != 50 || byStatus["unavailable"] != 2 || items[0]["outputs"] != 1 || items[1]["inputs"] != 1 {
				t.Fatalf("invalid status projection: reads=%d items=%d byStatus=%v", reads, len(items), byStatus)
			}
			a.Params = json.RawMessage(`{"offset":40}`)
			if _, err := s.productionCanvas(t.Context(), a); err == nil {
				t.Fatal("unpinned continuation")
			}
			a.Version = first.Version
			second, err := s.productionCanvas(t.Context(), a)
			if err != nil {
				t.Fatal(err)
			}
			body, _ := json.Marshal(second.Data)
			if second.Version != first.Version || strings.Contains(string(body), "task-n-005") {
				t.Fatal("cross-project or cross-user receipt leaked")
			}
			a.State.Request.BranchID = "another-branch"
			if _, err := s.productionCanvas(t.Context(), a); err == nil {
				t.Fatal("accepted another branch's cursor")
			}
			a.State.Request.BranchID = ""
			call := cloudAgentCall{ID: "status"}
			call.Function.Name, call.Function.Arguments = "canvas_get_state", `{"nodeIds":["n-0000","n-0001"]}`
			reads = 0
			if _, err := cloudAgentReadToolCached(s.repo, "user", a.State, call, s); err != nil || reads != 1 {
				t.Fatalf("page must batch task lookups: reads=%d err=%v", reads, err)
			}
			if err := db.Model(&tasks[0]).UpdateColumn("status", model.TaskStatusSucceeded).Error; err != nil {
				t.Fatal(err)
			}
			if _, err := s.productionCanvas(t.Context(), a); err == nil {
				t.Fatal("stale task manifest accepted")
			}
			value, err := cloudAgentReadToolCached(s.repo, "user", a.State, call, s)
			if err != nil {
				t.Fatal(err)
			}
			body, _ = json.Marshal(value)
			if !strings.Contains(string(body), `"taskStatus":"succeeded"`) {
				t.Fatal("reused old task receipt after status changed")
			}
			a.Version = ""
			a.Params = json.RawMessage(`{"taskStatus":"failed","nodeType":"video"}`)
			filtered, err := s.productionCanvas(t.Context(), a)
			if err != nil || filtered.Data.(map[string]any)["matched"] != 49 {
				t.Fatalf("filtered inventory failed: %v", err)
			}
		})
	}
}

func TestCloudAgentProductionCanvasScopedFrame(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	s.legacyCloudAgentRootTask = false
	if err := db.AutoMigrate(&model.AgentProduction{}, &model.AgentProductionBinding{}); err != nil {
		t.Fatal(err)
	}
	task := &model.Task{ID: "source-job", UserID: "user", ProjectID: "agent-canvas", Type: "canvas_video", InputJSON: "{}", Status: model.TaskStatusFailed}
	if err := db.Create(task).Error; err != nil {
		t.Fatal(err)
	}
	nodes := []map[string]any{layoutNode("a", "video", 100, 100, map[string]any{"taskId": task.ID}), layoutNode("b", "video", 440, 100), layoutNode("c", "text", 1600, 100)}
	doc := map[string]any{"nodes": nodes, "connections": []any{}, "viewport": map[string]any{"x": 29, "y": 50, "zoom": 1.25}}
	raw, _ := json.Marshal(doc)
	project := &model.CanvasProject{ID: "agent-canvas", UserID: "user", Revision: 1, PayloadJSON: string(raw)}
	if err := db.Create(project).Error; err != nil {
		t.Fatal(err)
	}
	req := agentTestRequest()
	req.PermissionMode = "request_approval"
	req.Production = &AgentProductionIntent{Kind: "canvas", Goal: "在选区归组", MaxCredits: 1}
	req.TargetScope = &CloudAgentTargetScope{Mode: "edit", Kind: "region", NodeIDs: []string{"a", "b"}, CanvasRevision: project.Revision, Rect: &CloudAgentTargetRect{Width: 1000, Height: 500}}
	root, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	run, state := agentInterjectionState(t, s, root.ID)
	a := productionAction{Domain: "canvas", Action: "inventory", Mode: "read", UserID: "user", State: &state, RunID: run.ID, StepID: "frame-step", ProductionID: state.Request.Production.ID, OperationKey: "stable-frame-op"}
	visible, err := s.productionCanvas(t.Context(), a)
	if err != nil || visible.Data.(map[string]any)["matched"] != 2 {
		t.Fatalf("scoped inventory: %v", err)
	}
	a.Mode, a.Action = "prepare", "frame"
	a.Version = visible.Data.(map[string]any)["snapshotHash"].(string)
	for _, bad := range []string{
		`{"title":"目标","nodeIds":["a","c"]}`,
		`{"title":"目标","nodeIds":["a","a"]}`,
		`{"title":"目标","nodeIds":["a"],"parentId":"c"}`,
		`{"frameId":"c","nodeIds":["a"]}`,
	} {
		a.Params = json.RawMessage(bad)
		if _, err := s.productionCanvas(t.Context(), a); err == nil {
			t.Fatalf("invalid grouping accepted: %s", bad)
		}
	}
	a.Params = json.RawMessage(`{"title":"待核验片段","nodeIds":["a","b"]}`)
	prepared, err := s.productionCanvas(t.Context(), a)
	if err != nil || len(prepared.Data.(cloudAgentApprovalPreview).Items) != 3 {
		t.Fatalf("frame preview: %v", err)
	}
	header, err := s.repo.AgentProduction("user", a.ProductionID, false)
	if err != nil {
		t.Fatal(err)
	}
	a.ApprovalID = "frame-approval"
	preparation := productionPayload{Action: a, Prepared: prepared, AuthorizationRevision: header.AuthorizationRevision}
	payload, _ := json.Marshal(preparation)
	a.Binding = &model.AgentProductionBinding{ID: "frame-binding", UserID: "user", ProductionID: header.ID, RunID: run.ID, StepID: a.StepID,
		OperationKey: a.OperationKey, Domain: a.Domain, Action: a.Action, ApprovalID: a.ApprovalID, InputDigest: productionInputDigest(preparation), ObjectVersion: a.Version, PayloadJSON: string(payload)}
	if err := s.repo.CreateAgentProductionBinding(a.Binding); err != nil {
		t.Fatal(err)
	}
	a.Mode = "execute"
	if _, err := s.productionCanvas(t.Context(), a); err == nil {
		t.Fatal("frame committed without durable approval")
	}
	call := cloudAgentCall{ID: "frame-call"}
	call.Function.Name = "production_control"
	encoded, _ := json.Marshal(a)
	call.Function.Arguments = string(encoded)
	state.Calls, state.CallIndex = []cloudAgentCall{call}, 0
	state.Approval = &cloudAgentApproval{ID: a.ApprovalID, Call: call, CallHash: cloudAgentApprovalCallHash(call), Decision: "approve"}
	state.Decisions = map[string]string{a.ApprovalID: "approve"}
	run.Status = "running"
	approvalPauseSaveState(t, s, db, run, &state)
	wrong := a
	wrong.Params = json.RawMessage(`{"title":"其他","nodeIds":["a"]}`)
	if _, err := s.productionCanvas(t.Context(), wrong); err == nil {
		t.Fatal("changed approval parameters were executed")
	}
	if err := db.Model(task).UpdateColumn("status", model.TaskStatusSucceeded).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.productionCanvas(t.Context(), a); err == nil {
		t.Fatal("member task changed after preview but write was allowed")
	}
	if err := db.Model(task).UpdateColumn("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	receipt, err := s.productionCanvas(t.Context(), a)
	if err != nil || receipt.ReceiptRef == "" || a.Binding.ReceiptRef != receipt.ReceiptRef {
		t.Fatalf("approved frame failed: %v", err)
	}
	if _, err := s.productionCanvas(t.Context(), a); err == nil {
		t.Fatal("same approved frame was written twice")
	}
	read := func() map[string]any {
		t.Helper()
		current, err := s.repo.CanvasProjectForUser("user", project.ID)
		if err != nil {
			t.Fatal(err)
		}
		loaded, err := creationDocument(current.PayloadJSON)
		if err != nil {
			t.Fatal(err)
		}
		return loaded
	}
	grouped := read()
	index := cloudAgentLayoutNodesByID(grouped)
	persisted, err := decodeProductionPayload(a.Binding)
	if err != nil || persisted.Result.ReceiptRef != receipt.ReceiptRef || persisted.Result.Version != receipt.Version {
		t.Fatalf("production receipt did not survive recovery: %v", err)
	}
	id := stringField(receipt.Data.(map[string]any), "frameId")
	if len(index) != 4 || index[id]["type"] != "frame" || index["a"]["parentId"] != id || index["b"]["parentId"] != id ||
		index["c"]["parentId"] != nil || !jsonValuesEqual(doc["viewport"], grouped["viewport"]) {
		t.Fatal("grouping changed unrelated nodes or viewport")
	}
	if _, err := s.UndoCloudAgentCanvas("user", run.ID, a.Binding.ID, receipt.Version, "撤销分组"); err != nil {
		t.Fatal(err)
	}
	undone := cloudAgentLayoutNodesByID(read())
	if len(undone) != 3 || undone["a"]["parentId"] != nil || undone["b"]["parentId"] != nil {
		t.Fatal("local inverse did not restore membership")
	}
}
