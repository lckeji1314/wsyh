package app

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
)

func TestCloudAgentMediaCleanupUsesPersistedTaskTarget(t *testing.T) {
	for _, scenario := range []string{"known target", "unknown target", "lost scope"} {
		t.Run(scenario, func(t *testing.T) {
			missingTarget := scenario == "unknown target"
			s, db, args := agentMediaFixture(t)
			// This test drives terminal cleanup directly; a live approval waiter
			// would race its deliberately damaged transcript and revision.
			s.closeApprovedCloudAgentMediaWaiters()
			run, _ := agentMediaRun(t, s, args, "request_approval")
			if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
				t.Fatal(err)
			}
			approveAgentMediaDraft(t, s, run.ID)
			run, state := agentInterjectionState(t, s, run.ID)
			updates := map[string]any{"status": model.TaskStatusFailed, "error": "上游超时"}
			if missingTarget {
				updates["input_json"] = `{}`
			}
			if err := db.Model(&model.Task{}).Where("id = ?", state.MediaTaskID).Updates(updates).Error; err != nil {
				t.Fatal(err)
			}
			if scenario == "lost scope" {
				task, initial, err := s.cloudAgentTask("user", run.ID)
				if err != nil {
					t.Fatal(err)
				}
				initial.Request.TargetScope = &CloudAgentTargetScope{Kind: "nodes", Mode: "edit", NodeIDs: []string{args.NodeID}, CanvasRevision: 1}
				raw, err := json.Marshal(map[string]any{"cloudAgent": initial})
				if err != nil {
					t.Fatal(err)
				}
				if err := db.Model(task).Update("input_json", string(raw)).Error; err != nil {
					t.Fatal(err)
				}
			}
			if err := db.Model(&model.CloudAgentExecution{}).Where("id = ?", run.ID).Updates(map[string]any{"status": "failed", "cleanup_pending": true, "state_json": `{`}).Error; err != nil {
				t.Fatal(err)
			}
			run, err := s.repo.CloudAgent("user", run.ID)
			if err != nil {
				t.Fatal(err)
			}
			if err := s.finishCloudAgentCleanup(context.Background(), run); err != nil {
				t.Fatal(err)
			}
			run, err = s.repo.CloudAgent("user", run.ID)
			if err != nil {
				t.Fatal(err)
			}
			if run.CleanupPending || run.MediaTaskID != "" {
				t.Fatal("cleanup checkpoint did not finish")
			}
			canvas, err := s.repo.CanvasProjectForUser("user", state.Request.CanvasID)
			if err != nil {
				t.Fatal(err)
			}
			doc, err := creationDocument(canvas.PayloadJSON)
			if err != nil {
				t.Fatal(err)
			}
			nodes, _ := creationObjects(doc["nodes"])
			meta := nodes[args.NodeID]["metadata"].(map[string]any)
			if scenario == "lost scope" {
				if meta["status"] != "loading" || !strings.Contains(run.FailureMessage, "无法复核原操作目标") {
					t.Fatal("damaged scoped checkpoint was treated as a whole-canvas grant")
				}
				return
			}
			if missingTarget {
				if meta["status"] != "loading" || !strings.Contains(run.FailureMessage, "缺少有效的目标节点") {
					t.Fatal("unknown target must not be guessed from a copied task ID")
				}
			} else if meta["status"] != "error" {
				t.Fatal("known target did not receive terminal status")
			}
		})
	}
}

func TestCloudAgentMediaCompletionKeepsGenerationAndWritebackFailures(t *testing.T) {
	for _, test := range []struct {
		name   string
		status model.TaskStatus
		err    string
		change string
		reason string
	}{
		{"failed task and deleted node", model.TaskStatusFailed, "上游拒绝该生成规格", "delete", "target_node_missing"},
		{"failed task and replaced binding", model.TaskStatusFailed, "上游请求超时", "rebind", "task_binding_changed"},
		{"successful task and deleted node", model.TaskStatusSucceeded, "", "delete", "target_node_missing"},
		{"successful task without resource", model.TaskStatusSucceeded, "", "", "result_resource_unavailable"},
		{"long task error remains readable", model.TaskStatusFailed, strings.Repeat("上游拒绝该生成规格", 40), "delete", "target_node_missing"},
		{"private task error remains redacted", model.TaskStatusFailed, "upstream https://private.invalid/?token=private-value", "delete", "target_node_missing"},
	} {
		t.Run(test.name, func(t *testing.T) {
			s, db, args := agentMediaFixture(t)
			// Completion is advanced explicitly below, without a competing waiter.
			s.closeApprovedCloudAgentMediaWaiters()
			run, _ := agentMediaRun(t, s, args, "request_approval")
			if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
				t.Fatal(err)
			}
			approveAgentMediaDraft(t, s, run.ID)
			run, state := agentInterjectionState(t, s, run.ID)
			taskID := state.MediaTaskID
			if taskID == "" {
				t.Fatal("media task missing")
			}
			if err := db.Model(&model.Task{}).Where("id = ?", taskID).Updates(map[string]any{"status": test.status, "error": test.err, "result_json": `{}`}).Error; err != nil {
				t.Fatal(err)
			}
			canvas, err := s.repo.CanvasProjectForUser("user", state.Request.CanvasID)
			if err != nil {
				t.Fatal(err)
			}
			doc, err := creationDocument(canvas.PayloadJSON)
			if err != nil {
				t.Fatal(err)
			}
			nodes := creationMaps(doc["nodes"])
			updated := make([]map[string]any, 0, len(nodes))
			for _, node := range nodes {
				if stringValue(node["id"]) == args.NodeID {
					if test.change == "delete" {
						continue
					}
					if test.change == "rebind" {
						node["metadata"].(map[string]any)["taskId"] = "replacement-task"
					}
				}
				updated = append(updated, node)
			}
			// A copied task ID on another node must not redirect the writeback.
			if test.change == "rebind" {
				updated = append(updated, map[string]any{"id": "different-node", "type": "video", "metadata": map[string]any{"taskId": taskID, "content": "keep-existing", "status": "success"}})
			}
			doc["nodes"] = updated
			before, err := json.Marshal(doc)
			if err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.CanvasProject{}).Where("id = ?", canvas.ID).Update("payload_json", string(before)).Error; err != nil {
				t.Fatal(err)
			}
			if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
				t.Fatal(err)
			}
			run, state = agentInterjectionState(t, s, run.ID)
			last := state.Events[len(state.Events)-1]
			result, _ := last.Payload["result"].(map[string]any)
			if last.Type != "tool_failed" || result["status"] != string(test.status) || result["writebackReason"] != test.reason || result["targetNodeId"] != args.NodeID || result["taskId"] != taskID || result["taskSubmitted"] != true {
				t.Fatalf("completion lost distinct outcome or target: %+v", result)
			}
			message := stringValue(result["error"])
			if run.Status != "failed" || run.FailureMessage != message || message == "工具执行失败，请检查输入或稍后重试" || state.MediaTaskID != "" {
				t.Fatalf("terminal failure was not checkpointed with its diagnostic: status=%s message=%q", run.Status, run.FailureMessage)
			}
			if test.status == model.TaskStatusFailed {
				if stringValue(result["generationError"]) == "" || !strings.Contains(message, stringValue(result["generationError"])) || strings.Contains(message, "任务已成功") {
					t.Fatal("writeback masked generation failure")
				}
			} else if result["generationError"] != nil || !strings.Contains(message, "媒体任务已成功") {
				t.Fatal("successful generation reported as failed")
			}
			serialized, _ := json.Marshal(last.Payload)
			if strings.Contains(string(serialized), "private-value") || strings.Contains(string(serialized), "private.invalid") {
				t.Fatal("provider credentials leaked into Agent events")
			}
			failure := state.Events[len(state.Events)-2]
			if failure.Type != "run_failed" || failure.Payload["reason"] != test.reason || failure.Payload["generationStatus"] != string(test.status) {
				t.Fatal("run failure lost structured causes")
			}
			if test.change != "" {
				after, err := s.repo.CanvasProjectForUser("user", canvas.ID)
				if err != nil {
					t.Fatal(err)
				}
				if after.PayloadJSON != string(before) {
					t.Fatal("missing or rebound target modified another node")
				}
			}
			if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
				t.Fatal(err)
			}
			var count int64
			if err := db.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&count).Error; err != nil {
				t.Fatal(err)
			}
			if count != 1 {
				t.Fatal("completion failure resubmitted billable media")
			}
		})
	}
}

func TestCloudAgentCapabilityGuidePublishesConnectionContracts(t *testing.T) {
	guide := cloudAgentCapabilityGuide()
	for _, nodeType := range []string{"script", "text", "image", "video"} {
		descriptor, ok := cloudAgentNodeCapabilityForType(nodeType)
		if !ok {
			t.Fatalf("missing capability %s", nodeType)
		}
		found := false
		for _, line := range strings.Split(guide, "\n") {
			if !strings.Contains(line, "（"+nodeType+"）：") {
				continue
			}
			_, raw, ok := strings.Cut(line, " 连线能力：")
			if !ok {
				t.Fatalf("connection contract missing for %s", nodeType)
			}
			var contract map[string]any
			if err := json.Unmarshal([]byte(raw), &contract); err != nil {
				t.Fatal(err)
			}
			if contract["canSource"] != descriptor.Connection.CanSource || contract["canTarget"] != descriptor.Connection.CanTarget || contract["inputKind"] != descriptor.InputKind {
				t.Fatalf("guide differs from execution registry for %s", nodeType)
			}
			found = true
		}
		if !found {
			t.Fatalf("node %s missing from guide", nodeType)
		}
	}
}

func agentDeliveryMediaFixture(t *testing.T, s *Service, db *gorm.DB, mode, raw string) (*model.CloudAgentExecution, *model.Task) {
	t.Helper()
	run := &model.CloudAgentExecution{ID: "media-check", UserID: "user", CanvasID: "agent-canvas"}
	task := &model.Task{ID: "generated", AgentRunID: run.ID, UserID: run.UserID, ProjectID: run.CanvasID, Type: "canvas_" + mode, ResultJSON: raw, Status: model.TaskStatusSucceeded}
	if err := db.Create(task).Error; err != nil {
		t.Fatal(err)
	}
	descriptor, _ := cloudAgentNodeCapabilityForType(mode)
	meta := descriptor.Metadata("draft")
	meta["taskId"], meta["status"] = task.ID, "loading"
	doc := map[string]any{"nodes": []any{map[string]any{"id": "target", "type": mode, "title": "result", "metadata": meta}}, "connections": []any{}}
	body, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", run.CanvasID).Update("payload_json", string(body)).Error; err != nil {
		t.Fatal(err)
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := completeCloudAgentMediaNode(s.repo, run.UserID, run.CanvasID, "target", task, policy); err != nil {
		t.Fatal(err)
	}
	return run, task
}

func TestCloudAgentDeliveryMediaChecksEveryOutputAndCurrentBinding(t *testing.T) {
	s, db, _ := cloudAgentVisionFixture(t)
	run, task := agentDeliveryMediaFixture(t, s, db, "image", `{"images":[{"storageKey":"resource:ref-one"},{"storageKey":"resource:ref-two"}]}`)
	probe := s.probeAgentDelivery(task)
	got := verifyAgentMediaDelivery(s.repo, run, task, "target", probe)
	if got.Status != "verified" || got.ResourceID != "ref-one" || got.OutputIndex == nil || *got.OutputIndex != 0 || got.OutputCount != 2 || got.StructureValid == nil || !*got.StructureValid || got.SourceVersion == "" {
		t.Fatalf("stored images: %+v", got)
	}
	foreign := *run
	foreign.UserID = "other"
	if got := verifyAgentMediaDelivery(s.repo, &foreign, task, "target", probe); got.Status == "verified" || got.ResourceID != "" {
		t.Fatalf("cross-owner evidence: %+v", got)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("InputJSON", `{"metadata":{"nodeId":"another"}}`).Error; err != nil {
		t.Fatal(err)
	}
	if stale := verifyAgentMediaDelivery(s.repo, run, task, "target", probe); stale.Reason != "task_binding_changed" {
		t.Fatalf("ignored original target: %+v", stale)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("InputJSON", "").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "ref-two").Update("ETag", "new-output").Error; err != nil {
		t.Fatal(err)
	}
	if got := verifyAgentMediaDelivery(s.repo, run, task, "target", probe); got.Reason != "resource_changed" {
		t.Fatalf("replaced secondary image accepted: %+v", got)
	}
	if err := os.Remove(s.resourceObjectPath("ref-two.png")); err != nil {
		t.Fatal(err)
	}
	if got := verifyAgentMediaDelivery(s.repo, run, task, "target", s.probeAgentDelivery(task)); got.Status != "partial" || got.Reason != "file_missing" {
		t.Fatalf("missing secondary file accepted: %+v", got)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("route_run", task.RouteRun+1).Error; err != nil {
		t.Fatal(err)
	}
	if got := verifyAgentMediaDelivery(s.repo, run, task, "target", probe); got.Reason != "task_mismatch" {
		t.Fatalf("old task generation accepted: %+v", got)
	}
}

func TestCloudAgentDeliveryMediaRejectsUntrustedEvidence(t *testing.T) {
	s, db, png := cloudAgentVisionFixture(t)
	for _, raw := range []string{
		`{"metadata":{"storageKey":"resource:ref-one"}}`,
		`{"images":[{"url":"https://example.invalid/ref-one.png"}]}`,
		`{"images":[{"resourceId":"ref-two","storageKey":"resource:ref-one"}]}`,
		`{"images":[{"storageKey":"resource:private"}]}`,
	} {
		task := &model.Task{ID: "denied", UserID: "user", Status: model.TaskStatusSucceeded, Type: "canvas_image", ResultJSON: raw}
		if got := s.probeAgentDelivery(task); got.status != "failed" {
			t.Fatalf("trusted unbound media: %+v", got)
		}
	}
	run, task := agentDeliveryMediaFixture(t, s, db, "image", `{"images":[{"storageKey":"resource:ref-one"}]}`)
	if err := db.Model(&model.Resource{}).Where("id = ?", "ref-one").Update("MimeType", "image/jpeg").Error; err != nil {
		t.Fatal(err)
	}
	if got := s.probeAgentDelivery(task); got.reason != "image_type_mismatch" {
		t.Fatalf("mislabeled image: %+v", got)
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "ref-one").Update("MimeType", "image/png").Error; err != nil {
		t.Fatal(err)
	}
	// Preserve valid dimensions and byte count, but damage the image stream.
	png[len(png)-1] ^= 0xff
	if err := os.WriteFile(s.resourceObjectPath("ref-one.png"), png, 0o600); err != nil {
		t.Fatal(err)
	}
	got := verifyAgentMediaDelivery(s.repo, run, task, "target", s.probeAgentDelivery(task))
	if got.Reason != "invalid_image" || got.StructureValid == nil || *got.StructureValid {
		t.Fatalf("damaged image accepted: %+v", got)
	}
}

func TestCloudAgentDeliveryMediaVideoAndText(t *testing.T) {
	t.Run("transcript", func(t *testing.T) {
		s, db, _ := agentMediaFixture(t)
		run, task := agentDeliveryMediaFixture(t, s, db, "audio", `{"mode":"audio","output":"text","text":"字幕正文"}`)
		got := verifyAgentMediaDelivery(s.repo, run, task, "target", s.probeAgentDelivery(task))
		if got.Status != "verified" || got.ResourceID != "" || got.OutputCount != 0 {
			t.Fatalf("transcript writeback: %+v", got)
		}
	})
	t.Run("video", func(t *testing.T) {
		requireFFmpegTools(t)
		s, db, _ := agentMediaFixture(t)
		video := seedLocalVideoResource(t, s, "user", 320, 240, nil)
		run, task := agentDeliveryMediaFixture(t, s, db, "video", `{"video":{"storageKey":"resource:`+video.ID+`"}}`)
		got := verifyAgentMediaDelivery(s.repo, run, task, "target", s.probeAgentDelivery(task))
		if got.Status != "verified" || got.DurationMS < 900 || got.DurationMS > 1100 {
			t.Fatalf("missing media probe: %+v", got)
		}
		canvas, err := s.repo.CanvasProjectForUser(run.UserID, run.CanvasID)
		if err != nil {
			t.Fatal(err)
		}
		doc, err := creationDocument(canvas.PayloadJSON)
		if err != nil {
			t.Fatal(err)
		}
		meta := cloudAgentLayoutNodesByID(doc)["target"]["metadata"].(map[string]any)
		meta["seconds"] = 1
		meta["generationSpec"].(map[string]any)["options"] = map[string]any{"durationSeconds": 12}
		updated, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		if err := db.Model(&model.CanvasProject{}).Where("id = ?", run.CanvasID).Update("payload_json", string(updated)).Error; err != nil {
			t.Fatal(err)
		}
		if got := verifyAgentMediaDelivery(s.repo, run, task, "target", s.probeAgentDelivery(task)); got.Reason != "duration_mismatch" {
			t.Fatalf("flat mirror overrode the original duration contract: %+v", got)
		}
		if err := db.Model(&model.CanvasProject{}).Where("id = ?", run.CanvasID).Update("payload_json", canvas.PayloadJSON).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Model(&model.Resource{}).Where("id = ?", video.ID).Update("DurationMs", 20000).Error; err != nil {
			t.Fatal(err)
		}
		got = verifyAgentMediaDelivery(s.repo, run, task, "target", s.probeAgentDelivery(task))
		if got.Reason != "duration_mismatch" {
			t.Fatalf("stale video duration: %+v", got)
		}
		t.Setenv("PATH", t.TempDir())
		got = verifyAgentMediaDelivery(s.repo, run, task, "target", s.probeAgentDelivery(task))
		if got.Status != "unknown" || got.Reason != "duration_unavailable" {
			t.Fatalf("missing ffprobe must not certify or reject video: %+v", got)
		}
	})
}

func TestCloudAgentModelAndAudioResultWriteback(t *testing.T) {
	for _, mode := range []string{"model", "audio"} {
		t.Run(mode, func(t *testing.T) {
			s, db, _ := agentMediaFixture(t)
			task := &model.Task{ID: "media-output", UserID: "user", Type: "canvas_" + mode, Status: model.TaskStatusSucceeded}
			descriptor, _ := cloudAgentNodeCapabilityForType(mode)
			meta := descriptor.Metadata("draft")
			meta["taskId"], meta["status"] = task.ID, "loading"
			doc := map[string]any{"nodes": []any{map[string]any{"id": "target", "type": mode, "title": "result", "metadata": meta}}, "connections": []any{}}
			raw, _ := json.Marshal(doc)
			if err := db.Model(&model.CanvasProject{}).Where("id = ?", "agent-canvas").Update("payload_json", string(raw)).Error; err != nil {
				t.Fatal(err)
			}
			if mode == "model" {
				resource := &model.Resource{ID: "model-output", UserID: "user", Kind: "model", Status: model.ResourceStatusReady, MimeType: "model/gltf-binary", Size: 42}
				if err := db.Create(resource).Error; err != nil {
					t.Fatal(err)
				}
				asset := &model.Asset{ID: generationMediaAssetID(task.ID, 0), UserID: "user", Kind: "model", PayloadJSON: `{"kind":"model","data":{"storageKey":"resource:model-output","fileName":"model.glb","mimeType":"model/gltf-binary","bytes":42}}`}
				if err := db.Create(asset).Error; err != nil {
					t.Fatal(err)
				}
				task.ResultJSON = `{"mode":"model","models":[{"storageKey":"resource:model-output"}],"metadata":{"storageKey":"resource:wrong-source"}}`
			} else {
				task.ResultJSON = `{"mode":"audio","output":"text","text":"transcription"}`
			}
			policy, err := s.RuntimePolicy()
			if err != nil {
				t.Fatal(err)
			}
			for attempt := 0; attempt < 2; attempt++ {
				if _, err := completeCloudAgentMediaNode(s.repo, "user", "agent-canvas", "target", task, policy); err != nil {
					t.Fatal(err)
				}
			}
			canvas, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
			stored, _ := creationDocument(canvas.PayloadJSON)
			nodes, _ := creationObjects(stored["nodes"])
			result := nodes["target"]["metadata"].(map[string]any)
			if result["status"] != "success" {
				t.Fatalf("not completed: %+v", result)
			}
			if mode == "model" && (result["storageKey"] != "resource:model-output" || result["fileName"] != "model.glb" || result["assetId"] != generationMediaAssetID(task.ID, 0)) {
				t.Fatalf("model identity lost: %+v", result)
			}
			if mode == "audio" && (nodes["target"]["type"] != "text" || result["content"] != "transcription" || result["generationMode"] != "audio") {
				t.Fatalf("transcription lost: %+v", result)
			}
		})
	}
}
