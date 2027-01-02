package app

import (
	"encoding/json"
	"errors"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestUndoCloudAgentCanvasRestoresLatestMutationAndIsIdempotent(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	canvas := model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: `{"nodes":[]}`}
	if err := db.Create(&canvas).Error; err != nil {
		t.Fatal(err)
	}
	run, err := s.CreateCloudAgentRun("user", agentTestRequest(), "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.CloudAgentRun("user", run.ID); err != nil {
		t.Fatal(err)
	}
	execution, err := s.repo.CloudAgent("user", run.ID)
	if err != nil {
		t.Fatal(err)
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		t.Fatal(err)
	}
	beforeHash := cloudAgentCanvasHash(doc)
	call := cloudAgentCall{ID: "canvas-call-1"}
	args, _ := json.Marshal(map[string]any{
		"snapshotHash": beforeHash,
		"ops":          []map[string]any{{"type": "add_node", "id": "note-1", "nodeType": "text", "title": "临时节点", "content": "待撤销", "x": 10, "y": 20}},
	})
	call.Function.Arguments = string(args)
	if err := s.repo.MutateCloudAgent("user", run.ID, execution.Revision, func(current *model.CloudAgentExecution, repo *repository.Repository) error {
		_, err := applyCloudAgentCanvas(repo, "user", "agent-canvas", call, policy, cloudAgentMutationRecorderForRun(run.ID))
		return err
	}); err != nil {
		t.Fatal(err)
	}
	mutated, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	mutatedDoc, _ := creationDocument(mutated.PayloadJSON)
	afterHash := cloudAgentCanvasHash(mutatedDoc)
	if afterHash == beforeHash {
		t.Fatal("canvas mutation did not change snapshot")
	}
	result, err := s.UndoCloudAgentCanvas("user", run.ID, call.ID, afterHash, "用户撤销")
	if err != nil {
		t.Fatal(err)
	}
	if result["accepted"] != true || result["snapshotHash"] != beforeHash {
		t.Fatalf("unexpected undo result: %+v", result)
	}
	restored, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	restoredDoc, err := creationDocument(restored.PayloadJSON)
	if err != nil || cloudAgentCanvasHash(restoredDoc) != beforeHash {
		t.Fatal("undo did not restore the semantic before snapshot")
	}
	result, err = s.UndoCloudAgentCanvas("user", run.ID, call.ID, afterHash, "重复原请求")
	if err != nil || result["accepted"] != true {
		t.Fatalf("undo should be idempotent: result=%+v err=%v", result, err)
	}
	mutation, err := s.repo.LatestCloudAgentCanvasMutation("user", run.ID)
	if err != nil || mutation.Status != "undone" {
		t.Fatalf("mutation was not marked undone: %+v %v", mutation, err)
	}
}

func TestUndoCloudAgentCanvasRejectsChangedCanvasAndSubmittedTask(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	canvas := model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: `{"nodes":[]}`}
	if err := db.Create(&canvas).Error; err != nil {
		t.Fatal(err)
	}
	run, err := s.CreateCloudAgentRun("user", agentTestRequest(), "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.CloudAgentRun("user", run.ID); err != nil {
		t.Fatal(err)
	}
	execution, err := s.repo.CloudAgent("user", run.ID)
	if err != nil {
		t.Fatal(err)
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	doc, _ := creationDocument(canvas.PayloadJSON)
	beforeHash := cloudAgentCanvasHash(doc)
	call := cloudAgentCall{ID: "canvas-call-2"}
	args, _ := json.Marshal(map[string]any{"snapshotHash": beforeHash, "ops": []map[string]any{{"type": "add_node", "id": "note-2", "nodeType": "text", "title": "节点", "content": "内容"}}})
	call.Function.Arguments = string(args)
	if err := s.repo.MutateCloudAgent("user", run.ID, execution.Revision, func(current *model.CloudAgentExecution, repo *repository.Repository) error {
		_, err := applyCloudAgentCanvas(repo, "user", "agent-canvas", call, policy, cloudAgentMutationRecorderForRun(run.ID))
		return err
	}); err != nil {
		t.Fatal(err)
	}
	changed, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	changedDoc, _ := creationDocument(changed.PayloadJSON)
	afterHash := cloudAgentCanvasHash(changedDoc)
	// A user edit after the Agent mutation must make the compare-and-restore fail.
	changed.PayloadJSON = `{"nodes":[{"id":"user-node","type":"text","title":"用户编辑","metadata":{"content":"后来修改"}}]}`
	if err := saveCreationCanvasWithHistory(s.repo, changed, changed.PayloadJSON); err == nil {
		t.Fatal("test setup unexpectedly saved with the new value as previous snapshot")
	}
	latest, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	previous := latest.PayloadJSON
	latest.PayloadJSON = `{"nodes":[{"id":"user-node","type":"text","title":"用户编辑","metadata":{"content":"后来修改"}}]}`
	if err := saveCreationCanvasWithHistory(s.repo, latest, previous); err != nil {
		t.Fatal(err)
	}
	_, err = s.UndoCloudAgentCanvas("user", run.ID, call.ID, afterHash, "冲突")
	var appErr *AppError
	if !errors.As(err, &appErr) || appErr.Status != 409 {
		t.Fatalf("changed canvas should return conflict, got %v", err)
	}
}

func TestCloudAgentTargetUndoPreservesUnrelatedEdits(t *testing.T) {
	for _, scenario := range []string{"apply", "changed", "new-link", "moved-project", "delete"} {
		t.Run(scenario, func(t *testing.T) {
			s, db, _, _ := creationTestService(t)
			s.legacyCloudAgentRootTask = false
			project := model.CanvasProject{ID: "agent-canvas", UserID: "user", Revision: 1, PayloadJSON: `{"nodes":[{"id":"a","type":"text","title":"原名","metadata":{"content":"原稿"}},{"id":"b","type":"text","title":"用户草稿"}],"connections":[]}`}
			if err := db.Create(&project).Error; err != nil {
				t.Fatal(err)
			}
			req := agentTestRequest()
			req.PermissionMode = "auto"
			req.TargetScope = &CloudAgentTargetScope{Kind: "nodes", Mode: "edit", NodeIDs: []string{"a"}, CanvasRevision: project.Revision}
			root, err := s.CreateCloudAgentRun("user", req, "")
			if err != nil {
				t.Fatal(err)
			}
			run, state := agentInterjectionState(t, s, root.ID)
			before, _ := creationDocument(project.PayloadJSON)
			op := map[string]any{"type": "update_node", "id": "a", "patch": map[string]any{"title": "新版"}}
			if scenario == "delete" {
				op = map[string]any{"type": "remove_node", "id": "a"}
			}
			raw, _ := json.Marshal(map[string]any{"snapshotHash": cloudAgentCanvasHash(before), "ops": []any{op}})
			call := cloudAgentCall{ID: "exact-edit"}
			call.Function.Name = "canvas_apply_ops"
			call.Function.Arguments = string(raw)
			state.Calls = []cloudAgentCall{call}
			if err = s.advanceCloudAgentTool(run, &state); err != nil {
				t.Fatal(err)
			}
			run, state = agentInterjectionState(t, s, root.ID)
			if scenario == "delete" {
				if state.Approval == nil || run.Status != "waiting_approval" || state.TargetUndo != nil {
					t.Fatalf("unapproved removal: status=%s", run.Status)
				}
				if err := s.DecideCloudAgentApproval("user", root.ID, state.Approval.ID, "approve", "确认移除"); err != nil {
					t.Fatal(err)
				}
				run, state = agentInterjectionState(t, s, root.ID)
				if state.TargetUndo == nil {
					if err := s.advanceCloudAgentTool(run, &state); err != nil {
						t.Fatal(err)
					}
					run, state = agentInterjectionState(t, s, root.ID)
				}
			}
			if state.TargetUndo == nil || state.TargetUndo.StepID != call.ID {
				t.Fatalf("missing local inverse for %s, status=%s events=%+v", scenario, run.Status, state.Events)
			}
			afterHash := state.TargetUndo.AfterHash
			if scenario == "apply" {
				policy, err := s.RuntimePolicy()
				if err != nil {
					t.Fatal(err)
				}
				events := len(state.Events)
				noop := call
				noop.ID = "same-value"
				args, _ := json.Marshal(map[string]any{"snapshotHash": afterHash, "ops": []any{op}})
				noop.Function.Arguments = string(args)
				result, err := applyCloudAgentCanvas(repoForAgentTarget(s.repo, &state), "user", project.ID, noop, policy, cloudAgentCanvasEventRecorder(run.ID, &state))
				if err != nil {
					t.Fatal(err)
				}
				fields := result.(map[string]any)
				if fields["committed"] != false || fields["skipped"] != true || fields["unchanged"] != true || len(state.Events) != events || state.TargetUndo == nil || state.TargetUndo.StepID != call.ID {
					t.Fatal("a no-op reported a new write or replaced the last inverse")
				}
				head, err := s.repo.LatestCloudAgentCanvasMutation("user", run.ID)
				if err != nil || head.StepID != call.ID {
					t.Fatalf("empty mutation evicted previous step: %v", err)
				}
			}
			var verified bool
			for _, e := range state.Events {
				if e.Type == "canvas_updated" && e.Payload["callId"] == call.ID {
					verified = e.Payload["deliveryVerified"] == true && e.Payload["preserveViewport"] == true && e.Payload["snapshotHash"] == afterHash && e.Payload["undo"] != nil
				}
			}
			if !verified {
				t.Fatal("missing post-commit verification or viewport guard")
			}
			current, err := s.repo.CanvasProjectForUser("user", project.ID)
			if err != nil {
				t.Fatal(err)
			}
			doc, _ := creationDocument(current.PayloadJSON)
			nodes := creationMaps(doc["nodes"])
			cloudAgentNodeByID(nodes, "b")["title"] = "用户后来改的名称"
			doc["viewport"] = map[string]any{"zoom": 1.75, "x": 204, "y": 103}
			switch scenario {
			case "changed":
				cloudAgentNodeByID(nodes, "a")["title"] = "用户最新工作"
			case "new-link":
				doc["connections"] = []any{map[string]any{"id": "new", "fromNodeId": "a", "toNodeId": "b"}}
			case "moved-project":
				current.ProjectID = "different-project"
			}
			updated, _ := json.Marshal(doc)
			if err := db.Model(&model.CanvasProject{}).Where("id = ?", project.ID).Updates(map[string]any{"payload_json": string(updated), "project_id": current.ProjectID, "revision": current.Revision + 1}).Error; err != nil {
				t.Fatal(err)
			}
			result, err := s.UndoCloudAgentCanvas("user", run.ID, call.ID, afterHash, "撤销局部动作")
			if scenario != "apply" && scenario != "delete" {
				var appErr *AppError
				if !errors.As(err, &appErr) || appErr.Status != 409 {
					t.Fatalf("unsafe local undo: %+v %v", result, err)
				}
				return
			}
			if err != nil || result["accepted"] != true {
				t.Fatalf("undo failed: %+v %v", result, err)
			}
			stored, err := s.repo.CanvasProjectForUser("user", project.ID)
			if err != nil {
				t.Fatal(err)
			}
			restored, _ := creationDocument(stored.PayloadJSON)
			actual := creationMaps(restored["nodes"])
			if cloudAgentNodeByID(actual, "a")["title"] != "原名" || cloudAgentNodeByID(actual, "b")["title"] != "用户后来改的名称" ||
				!jsonValuesEqual(restored["viewport"], doc["viewport"]) || result["snapshotHash"] != cloudAgentCanvasHash(restored) {
				t.Fatal("local undo failed to preserve a later edit or the current viewport")
			}
			again, err := s.UndoCloudAgentCanvas("user", run.ID, call.ID, afterHash, "重复操作")
			if err != nil || again["snapshotHash"] != result["snapshotHash"] {
				t.Fatalf("undo replay: %+v %v", again, err)
			}
		})
	}
}
