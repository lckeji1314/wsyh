package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/canvas/contract"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func agentMediaFixture(t *testing.T) (*Service, *gorm.DB, cloudAgentMediaArgs) {
	t.Helper()
	s, db, _, _ := creationTestService(t)
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	capability.Video.References.PromptMaxChars = 16000
	for _, row := range []any{
		&model.ChannelModel{ID: "video-cm", ChannelID: "channel", ModelKey: "seedance-test", DisplayName: "视频测试", Capability: "video", Protocol: model.ChannelInterfaceVolcengineArkVideo, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, capability), BillingMode: "per_second", PriceConfigured: true, Enabled: true},
		&model.ChannelModelPriceTier{ID: "video-tier", ChannelModelID: "video-cm", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "per_second", UnitPriceMicrocredits: 1, PriceConfigured: true, Enabled: true},
		&model.Resource{ID: "ref-one", UserID: "user", Kind: "image", Status: "ready", MimeType: "image/png", Width: 640, Height: 480, Size: 50},
		&model.Resource{ID: "ref-two", UserID: "user", Kind: "image", Status: "ready", MimeType: "image/png", Width: 640, Height: 480, Size: 50},
		&model.Resource{ID: "private", UserID: "other", Kind: "image", Status: "ready", MimeType: "image/png"},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	doc := map[string]any{"nodes": []map[string]any{
		{"id": "shot-1", "type": "text", "title": "镜头1", "position": map[string]any{"x": 10, "y": 10}, "width": 300, "metadata": map[string]any{"content": strings.Repeat("镜头完整指令", 500)}},
		{"id": "cat", "type": "image", "title": "叮当猫在飞", "position": map[string]any{"x": 10, "y": 300}, "width": 300, "metadata": map[string]any{"status": "success", "storageKey": "resource:ref-one", "content": "https://must-not-expose.invalid/one.png"}},
		{"id": "hero", "type": "image", "title": "古风奥特曼", "position": map[string]any{"x": 400, "y": 300}, "width": 300, "metadata": map[string]any{"status": "success", "storageKey": "resource:ref-two"}},
	}, "connections": []any{}}
	raw, _ := json.Marshal(doc)
	if err := db.Create(&model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: string(raw)}).Error; err != nil {
		t.Fatal(err)
	}
	audio := true
	a := cloudAgentMediaArgs{Mode: "video", Prompt: "镜头1，参考图1是英雄，参考图2是叮当猫", ChannelID: "channel", ChannelModelKey: "seedance-test", Duration: 12, Size: "9:16", VideoGenerateAudio: &audio, SnapshotHash: creationHash(doc), NodeID: "video-shot-1", Title: "镜头1视频", SourceNodeID: "shot-1", ReferenceNodeIDs: []string{"hero", "cat"}}
	return s, db, a
}

func TestCloudAgentModelGenerationContractRoundTrip(t *testing.T) {
	args := cloudAgentMediaArgs{Mode: "model", ModelOperation: "multiview_to_model", ModelParameters: `{"texture":false,"face_limit":500}`, ChannelID: "channel", ChannelModelKey: "model", ReferenceNodeIDs: []string{"first", "second"}, ModelReferenceViews: map[string]string{"first": "front", "second": "back"}}
	refs := map[string]any{"referenceImages": []any{map[string]any{"id": "first", "storageKey": "resource:one"}, map[string]any{"id": "second", "storageKey": "resource:two"}}}
	if err := applyCloudAgentModelViews(&args, refs); err != nil {
		t.Fatal(err)
	}
	spec, err := cloudAgentGenerationSpec(args, refs, nil)
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(spec)
	decoded, err := contract.Decode(encoded)
	if err != nil || decoded.Mode != "model" || *decoded.Options.ModelOperation != "multiview_to_model" || decoded.ReferenceBindings[1].Role != "back" {
		t.Fatalf("lost model contract: %+v %v", decoded, err)
	}
	meta, err := decoded.NodeMetadata()
	if err != nil || meta["modelReferenceViews"].(map[string]string)["second"] != "back" {
		t.Fatalf("lost model view mirror: %+v %v", meta, err)
	}
	config := decoded.Options.TaskConfig()
	if config["modelParameters"].(map[string]any)["texture"] != false {
		t.Fatal("false provider option was lost")
	}
	args.ModelReferenceViews["second"] = "front"
	if err := applyCloudAgentModelViews(&args, refs); err == nil {
		t.Fatal("duplicate model view accepted")
	}
	if !cloudAgentGenerationModeSupported("model") {
		t.Fatal("model task adapter unavailable")
	}
}

func TestCloudAgentCreditsLabelPreservesSmallAmounts(t *testing.T) {
	for _, test := range []struct {
		micro int64
		want  string
	}{
		{micro: 5_250, want: "0.00525 积分"},
		{micro: CreditScale, want: "1 积分"},
		{micro: 1_250_000, want: "1.25 积分"},
		{micro: -5_250, want: "-0.00525 积分"},
	} {
		if got := cloudAgentCreditsLabel(test.micro); got != test.want {
			t.Fatalf("cloudAgentCreditsLabel(%d) = %q, want %q", test.micro, got, test.want)
		}
	}
}

func mcpMediaFixture(t *testing.T) (*Service, *gorm.DB, *MCPAccessPrincipal, json.RawMessage) {
	t.Helper()
	s, db, args := agentMediaFixture(t)
	created, err := s.CreateMCPAccessToken("user", MCPAccessTokenInput{Name: "media-test", Scopes: []string{"read", "write", "generate", "resources"}, CanvasIDs: []string{"agent-canvas"}, ExpiresInDays: 1})
	if err != nil {
		t.Fatal(err)
	}
	principal, err := s.AuthenticateMCPAccessToken(created.Token)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(mcpGenerationInput{cloudAgentMediaArgs: args, CanvasID: "agent-canvas", IdempotencyKey: "mcp-media-test", MaxCredits: 1})
	if err != nil {
		t.Fatal(err)
	}
	return s, db, principal, raw
}

func mcpCreativeTestPrincipal(t *testing.T, s *Service, name string) *MCPAccessPrincipal {
	t.Helper()
	token, err := s.CreateMCPAccessToken("user", MCPAccessTokenInput{Name: name, ExpiresInDays: 1,
		Scopes: []string{"read", "generate", "resources", "remake_read", "remake_write", "digital_human_read", "digital_human_write"}})
	if err != nil {
		t.Fatal(err)
	}
	p, err := s.AuthenticateMCPAccessToken(token.Token)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func assertMCPCreativeCounts(t *testing.T, db *gorm.DB, want int64) {
	t.Helper()
	for _, table := range []any{&model.Task{}, &model.BillingOrder{}} {
		var count int64
		if err := db.Model(table).Count(&count).Error; err != nil || count != want {
			t.Fatalf("%T count=%d want=%d err=%v", table, count, want, err)
		}
	}
}

func submitMCPCreativeForTest(t *testing.T, s *Service, db *gorm.DB, p *MCPAccessPrincipal, scenario string) (*model.MCPWorkAction, *mcpWorkReceipt) {
	t.Helper()
	ctx := context.Background()
	tool := "remake_produce"
	input := CreativeRecordInput{Kind: "remake", Name: "原制作单", Data: json.RawMessage(`{
		"type":"production","settings":{"model":"channel::text-test","range":"shots","mode":"prompt"},
		"draft":{"source":{"kind":"text","name":"短文","text":"原文"},"original":{"kind":"text","shots":[]},"plan":{"kind":"text","shots":[]}},
		"rows":[{"id":"1","state":"ready","title":"第一段","job":{"kind":"text","model":"channel::text-test","prompt":"改写一"}},
		        {"id":"2","state":"ready","title":"第二段","job":{"kind":"text","model":"channel::text-test","prompt":"改写二"}}]}`)}
	persona := scenario == "persona"
	analysis := scenario == "analysis" || scenario == "invalid_analysis"
	if analysis {
		tool = "remake_analyze"
		input.Data = json.RawMessage(`{"type":"draft","draft":{
			"source":{"kind":"text","name":"短文","text":"原文"},
			"original":{"kind":"text","summary":"初稿","shots":[]},"plan":{"kind":"text","summary":"初稿","shots":[]}}}`)
	}
	if persona {
		tool = "persona_generate"
		input = CreativeRecordInput{Kind: "persona", Name: "测试角色", Data: json.RawMessage(`{"source":"original","outfits":[],"appearance":"戴白帽"}`)}
	}
	source, err := s.SaveCreativeRecord("user", "", input)
	if err != nil {
		t.Fatal(err)
	}
	args := map[string]any{"recordId": source.ID, "version": source.Version, "rowIds": []string{"2"},
		"selection": map[string]any{"channelId": "channel", "model": "text-test"}}
	if analysis {
		delete(args, "rowIds")
	}
	if scenario == "batch" {
		args["rowIds"] = []string{"2", "1"}
	}
	if persona {
		args = map[string]any{"personaId": source.ID, "version": source.Version, "format": "act", "text": "走向窗前\n挥手", "segmentIndex": 1,
			"selection": map[string]any{"channelId": "channel", "model": "seedance-test"}, "options": map[string]any{"durationSeconds": 12, "size": "9:16"}}
	}
	args["idempotencyKey"], args["maxCredits"] = "creative-test-"+scenario, 1
	raw, err := json.Marshal(args)
	if err != nil {
		t.Fatal(err)
	}
	pending, err := s.MCPCallTool(ctx, p, tool, raw)
	if err != nil {
		t.Fatal(err)
	}
	id := pending.(map[string]any)["workId"].(string)
	work, err := s.repo.MCPWorkAction("user", id)
	if err != nil || work.Status != "pending" || work.AmountMicrocredits <= 0 {
		t.Fatalf("expected priced approval: %v", err)
	}
	approve := func(consent bool) error {
		_, err := s.DecideMCPWork(ctx, "user", id, "approve", work.Fingerprint, work.AmountMicrocredits, work.CapMicrocredits, consent)
		return err
	}
	if persona && approve(false) == nil {
		t.Fatal("missing persona consent accepted")
	}
	assertMCPCreativeCounts(t, db, 0)
	if scenario == "expired" {
		if err := db.Model(work).Update("expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
			t.Fatal(err)
		}
		if approve(false) == nil {
			t.Fatal("expired work submitted")
		}
		assertMCPCreativeCounts(t, db, 0)
		return nil, nil
	}
	for range 2 {
		if err := approve(persona); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.MCPCallTool(ctx, p, tool, raw); err != nil {
		t.Fatalf("replay after submission: %v", err)
	}
	work, err = s.repo.MCPWorkAction("user", id)
	if err != nil || work.Status != "submitted" {
		t.Fatalf("work not submitted: %v", err)
	}
	receipt, err := decodeMCPWorkReceipt(work.ResultJSON)
	if err != nil {
		t.Fatal(err)
	}
	want := 1
	if scenario == "batch" {
		want = 2
	}
	assertMCPCreativeCounts(t, db, int64(want))
	if len(receipt.taskIDs) != want || (persona && receipt.recordID == source.ID) || (!persona && receipt.recordID != source.ID) {
		t.Fatal("wrong task count or output record")
	}
	return work, receipt
}

// 入单后降低结构化额度。普通保存仍应被拒绝，工作单保留原版本和标记，恢复额度后沿用正常回写路径。
func assertMCPCreativeQuotaDeferral(t *testing.T, s *Service, db *gorm.DB, workID string, record *CreativeRecordOutput) {
	t.Helper()
	payload := `{"text":"` + strings.Repeat("x", int(megabytes(1))) + `"}`
	if err := db.Create(&model.Asset{ID: "mcp-quota-asset", UserID: "user", PayloadJSON: payload}).Error; err != nil {
		t.Fatal(err)
	}
	actor := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	original, err := s.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	limited := original
	limited.Resource.StructuredDataMB = 1
	if _, err := s.UpdateRuntimePolicySetting(actor, limited); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveCreativeRecord("user", record.ID, record.CreativeRecordInput); err == nil {
		t.Fatal("normal writes bypassed the structured data quota")
	}
	var previous time.Time
	for range 2 {
		if err := s.settleMCPCreativeWork(context.Background(), "user", workID); err != nil {
			t.Fatal(err)
		}
		pending, err := s.repo.MCPWorkAction("user", workID)
		if err != nil || pending.Status != "submitted" || (!previous.IsZero() && !previous.Equal(pending.UpdatedAt)) {
			t.Fatalf("over-quota work was closed or rewritten: %v", err)
		}
		previous = pending.UpdatedAt
		receipt, err := decodeMCPWorkReceipt(pending.ResultJSON)
		if err != nil || receipt.version != record.Version || receipt.fields["writebackStatus"] != "pending" ||
			receipt.fields["writebackReason"] != "storage_quota_exceeded" || !strings.Contains(stringValue(receipt.fields["writebackError"]), "自动重试") {
			t.Fatalf("missing recoverable storage warning: %v", err)
		}
		for _, due := range []bool{false, true} {
			if changed, err := mcpWorkTasksChanged(s.repo, *pending, due); err != nil || changed != due {
				t.Fatalf("quota retry schedule ignored: due=%v changed=%v err=%v", due, changed, err)
			}
		}
	}
	current, err := s.ListCreativeRecords("user", "", record.ID)
	if err != nil || len(current) != 1 || current[0].Version != record.Version || string(current[0].Data) != string(record.Data) {
		t.Fatalf("over-quota write changed the original snapshot: %v", err)
	}
	if _, err := s.UpdateRuntimePolicySetting(actor, original); err != nil {
		t.Fatal(err)
	}
}

func TestMCPCreativeWorkSubmissionAndRecovery(t *testing.T) {
	for _, name := range []string{
		"batch", "cancelled", "review", "edited", "deleted", "expired", "persona", "analysis", "invalid_analysis",
		"analysis_quota", "invalid_analysis_quota", "batch_quota", "persona_quota",
	} {
		t.Run(name, func(t *testing.T) {
			scenario, quota := strings.CutSuffix(name, "_quota")
			s, db, _ := agentMediaFixture(t)
			ctx := context.Background()
			p := mcpCreativeTestPrincipal(t, s, "creative-test")
			work, receipt := submitMCPCreativeForTest(t, s, db, p, scenario)
			if scenario == "expired" {
				return
			}
			id, want := work.ID, len(receipt.taskIDs)
			taskID := receipt.taskIDs[0]
			taskArgs := json.RawMessage(fmt.Sprintf(`{"taskId":%q}`, taskID))
			listArgs := json.RawMessage(fmt.Sprintf(`{"workId":%q}`, id))
			page, err := s.MCPCallTool(ctx, p, "work_task_list", listArgs)
			if err != nil || len(page.(map[string]any)["items"].([]map[string]any)) != want {
				t.Fatalf("submitted tasks missing: %v %v", page, err)
			}
			if scenario == "batch" {
				other := mcpCreativeTestPrincipal(t, s, "other-client")
				for _, name := range []string{"work_task_get", "work_task_cancel"} {
					if _, err := s.MCPCallTool(ctx, other, name, taskArgs); err == nil {
						t.Fatalf("another token could call %s", name)
					}
				}
				page, err = s.MCPCallTool(ctx, other, "work_task_list", listArgs)
				if err != nil || len(page.(map[string]any)["items"].([]map[string]any)) != 0 {
					t.Fatal("another token listed this work")
				}
			}
			read := func() (*CreativeRecordOutput, []map[string]any) {
				t.Helper()
				records, err := s.ListCreativeRecords("user", "", receipt.recordID)
				if err != nil || len(records) != 1 {
					t.Fatalf("unexpected creative revisions: %d %v", len(records), err)
				}
				var data struct {
					Rows     []map[string]any
					Segments []map[string]any
				}
				if err := json.Unmarshal(records[0].Data, &data); err != nil {
					t.Fatal(err)
				}
				return &records[0], append(data.Rows, data.Segments...)
			}
			record, rows := read()
			analysis := work.ToolName == "remake_analyze"
			if analysis {
				var draft mcpRemakeData
				if json.Unmarshal(record.Data, &draft) != nil || draft.PendingAnalysis == nil || draft.PendingAnalysis.Version != receipt.version {
					t.Fatal("missing analysis ownership marker")
				}
			} else if record.Version != receipt.version || len(rows) != 2 || rows[1]["state"] != "pending" || rows[1]["taskId"] != taskID || rows[1]["operationId"] != taskID || rows[1]["mcpWorkId"] != id {
				t.Fatal("website did not receive the submitted task and operation")
			}
			switch scenario {
			case "edited":
				record.Name = "网页已修改"
				if _, err := s.SaveCreativeRecord("user", record.ID, record.CreativeRecordInput); err != nil {
					t.Fatal(err)
				}
			case "deleted":
				if err := s.DeleteCreativeRecord("user", record.ID, record.Version); err != nil {
					t.Fatal(err)
				}
			}
			succeed := func(taskID, result string) {
				t.Helper()
				if err := db.Model(&model.Task{}).Where("id = ?", taskID).Updates(map[string]any{
					"status": model.TaskStatusSucceeded, "progress": 100, "result_json": result,
				}).Error; err != nil {
					t.Fatal(err)
				}
			}
			switch scenario {
			case "analysis":
				output, err := json.Marshal(map[string]string{"text": `{"视频总览":{"摘要":"文案摘要"},"镜头拆解":[{"序号":"01","结构化描述":"开场观察","核心参数":{"单镜头Prompt":"换句式"}}],"全局Prompt":"写作提示"}`})
				if err != nil {
					t.Fatal(err)
				}
				succeed(taskID, string(output))
			case "invalid_analysis":
				succeed(taskID, `{"text":"缺少分镜的答复"}`)
			case "review":
				// 上游已失败但订单尚未退款，网页只能同步已有回执。
				if err := db.Model(&model.Task{}).Where("id = ?", taskID).Update("status", model.TaskStatusFailed).Error; err != nil {
					t.Fatal(err)
				}
			case "cancelled":
				for range 2 {
					if _, err := s.MCPCallTool(ctx, p, "work_task_cancel", taskArgs); err != nil {
						t.Fatal(err)
					}
				}
				var appErr *AppError
				if _, err := s.RetryTask("user", taskID); !errors.As(err, &appErr) || appErr.Status != 409 {
					t.Fatalf("generic retry did not require new approval: %v", err)
				}
			case "persona":
				if err := db.Create(&model.Resource{ID: "performance-video", UserID: "user", Kind: "video", Status: model.ResourceStatusReady, MimeType: "video/mp4"}).Error; err != nil {
					t.Fatal(err)
				}
				succeed(taskID, `{"video":{"storageKey":"resource:performance-video"},"poster":{"storageKey":"resource:ref-one"}}`)
			default:
				succeed(taskID, `{"text":"完成第二段"}`)
			}
			// 恢复只依赖数据库。没有前台查询、旧客户端连接或重新派单。
			restarted := &Service{repo: repository.New(db), dataDir: s.dataDir}
			candidates, err := restarted.repo.SubmittedMCPCreativeWorks(mcpCreativeTaskTools, "", 64)
			if err != nil || len(candidates) != 1 || candidates[0].ID != id {
				t.Fatalf("missing restart candidate: %v", err)
			}
			if changed, err := mcpWorkTasksChanged(restarted.repo, candidates[0], false); err != nil || !changed {
				t.Fatalf("terminal task not detected: %v", err)
			}
			if quota {
				assertMCPCreativeQuotaDeferral(t, restarted, db, id, record)
			}
			if err := restarted.settleMCPCreativeWork(ctx, "user", id); err != nil {
				t.Fatal(err)
			}
			if scenario == "batch" {
				_, rows = read()
				if rows[0]["state"] != "pending" || rows[0]["mcpWorkId"] != id || rows[1]["text"] != "完成第二段" || rows[1]["mcpWorkId"] != nil {
					t.Fatalf("partial result reached wrong row: %v", rows)
				}
				succeed(receipt.taskIDs[1], `{"text":"完成第一段"}`)
			}
			for range 2 {
				if err := restarted.settleMCPCreativeWork(ctx, "user", id); err != nil {
					t.Fatal(err)
				}
			}
			view, err := s.MCPCallTool(ctx, p, "work_task_wait", taskArgs)
			if err != nil {
				t.Fatal(err)
			}
			result := view.(map[string]any)
			if quota && (result["writebackReason"] == mcpWorkQuotaReason || strings.Contains(stringValue(result["writebackError"]), "容量不足")) {
				t.Fatalf("obsolete quota warning after retry: %v", result)
			}
			assertMCPCreativeCounts(t, db, int64(want))
			if scenario == "deleted" {
				if _, err := s.ListCreativeRecords("user", "", record.ID); err == nil || result["writebackReason"] != "record_changed" || result["text"] != "完成第二段" {
					t.Fatal("deleted record recreated or original result unavailable")
				}
				return
			}
			current, rows := read()
			if scenario != "edited" {
				for _, row := range rows {
					if row["mcpWorkId"] != nil {
						t.Fatal("terminal work retained exclusive synchronization")
					}
				}
			}
			switch scenario {
			case "review":
				if result["workStatus"] != "failed" || result["writebackReason"] != "task_review_required" || rows[1]["state"] != "pending" || rows[1]["taskId"] != taskID {
					t.Fatalf("unresolved order lost the original task: %v %v", rows, result)
				}
			case "analysis", "invalid_analysis":
				var draft mcpRemakeData
				if json.Unmarshal(current.Data, &draft) != nil || draft.PendingAnalysis != nil || current.Version != receipt.version+1 {
					t.Fatal("analysis did not settle once")
				}
				if scenario == "analysis" {
					if result["workStatus"] != "completed" || draft.Draft.Plan.Summary != "文案摘要" || draft.Draft.Original.Summary != "文案摘要" {
						t.Fatalf("analysis was not applied: %v", result)
					}
				} else if result["writebackReason"] != "analysis_invalid" || draft.Draft.Plan.Summary != "初稿" || draft.Draft.Original.Summary != "初稿" {
					t.Fatal("invalid analysis replaced the draft")
				}
			case "batch":
				if result["workStatus"] != "completed" || current.Version != receipt.version+2 || rows[0]["text"] != "完成第一段" || rows[1]["state"] != "done" {
					t.Fatalf("batch did not settle exactly once: %v", result)
				}
			case "cancelled":
				if result["workStatus"] != "failed" || rows[0]["state"] != "ready" || rows[1]["state"] != "failed" {
					t.Fatalf("cancelled work state: %v %v", rows, result)
				}
				// 仅有审批号不能把其他来源的任务误判为本工作单的任务。
				ordinary, err := s.CreateTask("user", creationTextRequest())
				if err != nil {
					t.Fatal(err)
				}
				if _, err := s.CancelTask(ctx, "user", ordinary.ID); err != nil {
					t.Fatal(err)
				}
				if err := db.Model(&model.Task{}).Where("id = ?", ordinary.ID).Updates(map[string]any{"approval_id": id, "submission_hash": "independent"}).Error; err != nil {
					t.Fatal(err)
				}
				if task, err := s.RetryTask("user", ordinary.ID); err != nil || task.Status != model.TaskStatusQueued {
					t.Fatalf("unrelated retry blocked by work marker: %v", err)
				}
			case "edited":
				if current.Name != "网页已修改" || current.Version != receipt.version+1 || result["writebackReason"] != "record_changed" || rows[1]["text"] != nil {
					t.Fatal("late result overwrote a newer revision")
				}
			case "persona":
				if current.Kind != "performance" || rows[0]["state"] != "ready" || rows[1]["text"] != "挥手" || rows[1]["resourceId"] != "performance-video" || result["workStatus"] != "completed" {
					t.Fatalf("persona snapshot or output mismatch: %v %v", rows, result)
				}
			}
		})
	}
}

func TestMCPMediaApprovalIdempotencyAndBackgroundWriteback(t *testing.T) {
	s, db, principal, raw := mcpMediaFixture(t)
	ctx := context.Background()
	prepared, err := s.MCPPrepareGeneration(ctx, principal, raw)
	if err != nil {
		t.Fatal(err)
	}
	view := prepared.(map[string]any)
	id := view["operationId"].(string)
	if view["status"] != model.MCPOperationPendingApproval || view["quote"].(map[string]any)["amountMicrocredits"].(int64) <= 0 {
		t.Fatalf("missing approval or price: %#v", view)
	}
	for _, table := range []any{&model.Task{}, &model.BillingOrder{}, &model.CloudAgentExecution{}} {
		var count int64
		if err := db.Model(table).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("prepare created model execution or charge: %T count=%d err=%v", table, count, err)
		}
	}
	replayed, err := s.MCPPrepareGeneration(ctx, principal, raw)
	if err != nil || replayed.(map[string]any)["operationId"] != id {
		t.Fatalf("prepare replay lost identity: %v", err)
	}
	if _, err := s.MCPSubmitGeneration(ctx, principal, id); err == nil {
		t.Fatal("unapproved generation submitted")
	}
	if _, err := s.MCPDecideOperation(ctx, "other", id, "approve"); err == nil {
		t.Fatal("another user approved operation")
	}
	if _, err := s.MCPDecideOperation(ctx, "user", id, "approve"); err != nil {
		t.Fatal(err)
	}
	var beforeSubmit int64
	if err := db.Model(&model.Task{}).Count(&beforeSubmit).Error; err != nil || beforeSubmit != 0 {
		t.Fatalf("approval submitted before explicit submit: %d %v", beforeSubmit, err)
	}
	result, err := s.MCPSubmitGeneration(ctx, principal, id)
	if err != nil {
		t.Fatal(err)
	}
	taskID := result.(map[string]any)["taskIds"].([]string)[0]
	for index := 0; index < 2; index++ {
		if _, err := s.MCPSubmitGeneration(ctx, principal, id); err != nil {
			t.Fatal(err)
		}
	}
	for _, table := range []any{&model.Task{}, &model.BillingOrder{}} {
		var count int64
		if err := db.Model(table).Count(&count).Error; err != nil || count != 1 {
			t.Fatalf("submit duplicated task or charge: %T count=%d err=%v", table, count, err)
		}
	}
	task, err := s.repo.TaskForUser("user", taskID)
	if err != nil || task.AgentRunID != "" || task.GenerationID != id {
		t.Fatalf("MCP task depends on an assistant run: %+v %v", task, err)
	}
	if err := db.Create(&model.Resource{ID: "mcp-video-result", UserID: "user", Kind: "video", Status: model.ResourceStatusReady, MimeType: "video/mp4", Width: 720, Height: 1280}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", taskID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"url":"resource:mcp-video-result"}`}).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.recoverMCPGenerations(ctx); err != nil {
		t.Fatal(err)
	}
	row, err := s.repo.MCPOperationForUser("user", id)
	if err != nil || row.Status != model.MCPOperationCompleted {
		t.Fatalf("background writeback failed: %+v %v", row, err)
	}
	node := agentCanvasNode(t, s, "video-shot-1")
	meta, _ := node["metadata"].(map[string]any)
	if meta["status"] != "success" || meta["storageKey"] != "resource:mcp-video-result" || meta["mcpDraftOperationId"] != nil {
		t.Fatalf("background result did not reach canvas: %#v", meta)
	}
	taskView, err := s.MCPGetTask(ctx, principal, taskID)
	if err != nil || taskView.(map[string]any)["resource"].(map[string]any)["resourceId"] != "mcp-video-result" {
		t.Fatalf("MCP result unavailable: %#v %v", taskView, err)
	}
	var executions int64
	if err := db.Model(&model.CloudAgentExecution{}).Count(&executions).Error; err != nil || executions != 0 {
		t.Fatalf("MCP media started internal assistant: count=%d err=%v", executions, err)
	}
}

func TestMCPMediaRevocationExpiryAndBudgetBlockSubmission(t *testing.T) {
	for _, reason := range []string{"revoked", "expired", "changed_input", "authorization_changed", "withdrawn", "price_changed", "changed_draft"} {
		t.Run(reason, func(t *testing.T) {
			s, db, principal, raw := mcpMediaFixture(t)
			ctx := context.Background()
			prepared, err := s.MCPPrepareGeneration(ctx, principal, raw)
			if err != nil {
				t.Fatal(err)
			}
			id := prepared.(map[string]any)["operationId"].(string)
			if _, err := s.MCPDecideOperation(ctx, "user", id, "approve"); err != nil {
				t.Fatal(err)
			}
			switch reason {
			case "withdrawn":
				if _, err := s.MCPDecideOperation(ctx, "user", id, "reject"); err != nil {
					t.Fatal(err)
				}
			case "price_changed":
				if err := db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "video-tier").Update("unit_price_microcredits", 1000000).Error; err != nil {
					t.Fatal(err)
				}
			case "changed_draft":
				canvas, err := s.repo.CanvasProjectForUser("user", "agent-canvas")
				if err != nil {
					t.Fatal(err)
				}
				var doc map[string]any
				if err := json.Unmarshal([]byte(canvas.PayloadJSON), &doc); err != nil {
					t.Fatal(err)
				}
				for _, node := range creationMaps(doc["nodes"]) {
					if node["id"] == "video-shot-1" {
						node["locked"] = true
					}
				}
				payload, _ := json.Marshal(doc)
				if err := db.Model(&model.CanvasProject{}).Where("id = ?", canvas.ID).Update("payload_json", string(payload)).Error; err != nil {
					t.Fatal(err)
				}
			case "revoked":
				if err := s.RevokeMCPAccessToken("user", principal.TokenID); err != nil {
					t.Fatal(err)
				}
			case "expired":
				if err := db.Model(&model.MCPOperation{}).Where("id = ?", id).Update("expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
					t.Fatal(err)
				}
			case "changed_input":
				if err := db.Model(&model.Resource{}).Where("id = ?", "ref-one").Update("e_tag", "changed-after-approval").Error; err != nil {
					t.Fatal(err)
				}
			case "authorization_changed":
				if _, err := s.UpdateMCPAccessToken("user", principal.TokenID, MCPAccessTokenUpdate{Name: "edited", Scopes: principal.Scopes, CanvasIDs: principal.CanvasIDs, AllowedIPs: []string{}, ExpiresAt: time.Now().UTC().Add(time.Hour), ExpectedRevision: principal.Revision}); err != nil {
					t.Fatal(err)
				}
				updated, err := s.ListMCPAccessTokens("user")
				if err != nil {
					t.Fatal(err)
				}
				principal.Revision = updated[0].Revision
			}
			if _, err := s.MCPSubmitGeneration(ctx, principal, id); err == nil {
				t.Fatal("invalid approval submitted a generation")
			}
			var tasks, orders int64
			if err := db.Model(&model.Task{}).Count(&tasks).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.BillingOrder{}).Count(&orders).Error; err != nil {
				t.Fatal(err)
			}
			if tasks != 0 || orders != 0 {
				t.Fatalf("invalid approval charged: tasks=%d orders=%d", tasks, orders)
			}
			row, err := s.repo.MCPOperationForUser("user", id)
			if err != nil || (row.Status != model.MCPOperationFailed && row.Status != model.MCPOperationRejected) {
				t.Fatalf("draft remained occupied: %v %v", row.Status, err)
			}
			var leases int64
			if err := db.Model(&model.CloudAgentResourceLease{}).Where("owner_id = ?", "mcp:"+id).Count(&leases).Error; err != nil || leases != 0 {
				t.Fatalf("stale leases: %d %v", leases, err)
			}
			if reason == "changed_input" || reason == "withdrawn" || reason == "authorization_changed" {
				var next mcpGenerationInput
				if err := json.Unmarshal(raw, &next); err != nil {
					t.Fatal(err)
				}
				next.IdempotencyKey, next.SnapshotHash = "mcp-next-attempt", ""
				body, _ := json.Marshal(next)
				if _, err := s.MCPPrepareGeneration(ctx, principal, body); err != nil {
					t.Fatalf("draft cannot be reused: %v", err)
				}
			}
		})
	}
	s, db, principal, raw := mcpMediaFixture(t)
	var input map[string]any
	if err := json.Unmarshal(raw, &input); err != nil {
		t.Fatal(err)
	}
	input["maxCredits"] = 0.000001
	lowBudget, _ := json.Marshal(input)
	if _, err := s.MCPPrepareGeneration(context.Background(), principal, lowBudget); err == nil {
		t.Fatal("generation exceeding explicit budget was prepared")
	}
	var operations int64
	if err := db.Model(&model.MCPOperation{}).Count(&operations).Error; err != nil || operations != 0 {
		t.Fatalf("over-budget generation created operation: %d %v", operations, err)
	}
}

func TestMCPMediaExactDecimalAndDiscovery(t *testing.T) {
	for text, want := range map[string]int64{"1.001": 1001000, "1e-6": 1, "0.000001": 1, "9007199254.740991": 9007199254740991, "1.00100000000000001": 0, "1e-7": 0, "0": 0, "-1": 0, "9e10000000": 0, "9007199254.740992": 0} {
		got, err := mcpGenerationBudget(json.RawMessage(text))
		if got != want || (err != nil) != (want == 0) {
			t.Errorf("budget %q got %d %v", text, got, err)
		}
	}
	s, _, p, _ := mcpMediaFixture(t)
	ctx := context.Background()
	value, err := s.MCPCallTool(ctx, p, "capabilities_get", nil)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(value)
	if len(data) > 8192 || strings.Contains(string(data), "inputSchema") || strings.Contains(string(data), `"canvas_create"`) || !strings.Contains(string(data), `"generation_quote"`) {
		t.Fatalf("unexpected discovery: %s", data)
	}
	tool, err := s.MCPCallTool(ctx, p, "capabilities_get", json.RawMessage(`{"toolName":"generate_media"}`))
	if err != nil || len(tool.(MCPServerTool).InputSchema["oneOf"].([]map[string]any)) != 2 {
		t.Fatalf("schema: %v", err)
	}
	_, err = s.MCPCallTool(ctx, p, "generate_media", json.RawMessage(`{"canvasId":"agent-canvas","mode":"video","prompt":"shot","referenceNodeIds":[],"idempotencyKey":"schema-test","maxCredits":1}`))
	if detail := MCPToolError(err); detail["field"] != "logicalModelId" || detail["issue"] != "required" {
		t.Fatalf("missing actionable model feedback: %v", detail)
	}
	_, err = s.MCPCallTool(ctx, p, "generate_media", json.RawMessage(`{"canvasId":"agent-canvas","mode":"video","prompt":"shot","logicalModelId":"example","referenceNodeIds":[],"idempotencyKey":"schema-test","maxCredits":1.00100000000000001}`))
	if detail := MCPToolError(err); detail["field"] != "maxCredits" {
		t.Fatalf("budget precision lost: %v", detail)
	}
}

func TestMCPMediaClientTrustIsolation(t *testing.T) {
	ctx := context.Background()
	s, db, manual, _ := mcpMediaFixture(t)
	created, err := s.CreateMCPAccessToken("user", MCPAccessTokenInput{Name: "shared", TrustMode: true, Scopes: manual.Scopes, CanvasIDs: manual.CanvasIDs, ExpiresInDays: 1})
	if err != nil {
		t.Fatal(err)
	}
	token := created.AccessToken
	call := func(p *MCPAccessPrincipal, name string, args any, wantError bool) any {
		t.Helper()
		raw, err := json.Marshal(args)
		if err != nil {
			t.Fatal(err)
		}
		v, err := s.MCPCallTool(ctx, p, name, raw)
		if (err != nil) != wantError || err == nil && IsMCPTrustResponse(v) {
			t.Fatalf("%s: err=%v wantError=%v, consent=%t", name, err, wantError, IsMCPTrustResponse(v))
		}
		return v
	}
	install := func() *MCPAccessPrincipal {
		t.Helper()
		id := newID()
		now := time.Now().UTC()
		client := model.MCPClientCredential{UserID: "user", TokenID: token.ID, ID: id, Name: "Codex", TokenHash: mcpAccessTokenHash(id), TokenPrefix: "client", CreatedAt: now}
		if err := db.Create(&client).Error; err != nil {
			t.Fatal(err)
		}
		consent := model.MCPClientConsent{ID: newID(), UserID: "user", TokenID: token.ID, CredentialID: id, TokenRevision: token.Revision, Feature: "connection", Status: "always", DecidedAt: &now, ExpiresAt: token.ExpiresAt}
		if err := db.Create(&consent).Error; err != nil {
			t.Fatal(err)
		}
		return &MCPAccessPrincipal{UserID: "user", TokenID: token.ID, SourceName: client.Name, CredentialID: id, TrustMode: true, Revision: token.Revision, Scopes: token.Scopes, CanvasIDs: token.CanvasIDs}
	}
	first, second := install(), install()
	input := map[string]any{"canvasId": "agent-canvas", "mode": "video", "channelId": "channel", "channelModelKey": "seedance-test", "prompt": "测试镜头", "referenceNodeIds": []string{"hero", "cat"}, "durationSeconds": 12, "size": "9:16", "videoGenerateAudio": true, "idempotencyKey": "isolation-media-1", "maxCredits": 1}
	id := call(first, "generate_media", input, false).(map[string]any)["operationId"].(string)
	call(second, "generate_media", input, true)
	call(second, "operation_get", map[string]any{"operationId": id}, true)
	page := call(second, "operation_list", map[string]any{}, false).(*repository.MCPOperationPage)
	if page.PendingCount != 0 || len(page.Items) != 0 {
		t.Fatal("another installation saw pending receipts")
	}
	if _, err := s.MCPDecideOperation(ctx, "user", id, "approve"); err != nil {
		t.Fatal(err)
	}
	call(second, "generation_submit", map[string]any{"operationId": id}, true)
	call(second, "generation_submit_batch", map[string]any{"operationIds": []string{id}}, true)
	result := call(first, "generation_submit", map[string]any{"operationId": id}, false).(map[string]any)
	taskID := result["taskIds"].([]string)[0]
	for _, name := range []string{"task_get", "task_wait", "task_cancel"} {
		call(second, name, map[string]any{"taskId": taskID}, true)
	}
	items := call(second, "task_get_batch", map[string]any{"taskIds": []string{taskID}}, false).(map[string]any)["items"].([]map[string]any)
	if len(items) != 1 || items[0]["unavailable"] != true {
		t.Fatal("other installation saw task details")
	}
	call(first, "task_get", map[string]any{"taskId": taskID}, false)
	input["idempotencyKey"] = "isolation-media-2"
	pending := call(first, "generate_media", input, false).(map[string]any)["operationId"].(string)
	if err := s.RevokeMCPTrustedClient(ctx, "user", token.ID, first.CredentialID, token.Revision); err != nil {
		t.Fatal(err)
	}
	row, err := s.repo.MCPOperationForUser("user", pending)
	if err != nil || row.Status != model.MCPOperationFailed {
		t.Fatalf("unsubmitted receipt not retired: %v %#v", err, row)
	}
	if _, err := s.MCPDecideOperation(ctx, "user", pending, "approve"); err == nil {
		t.Fatal("approved a revoked client")
	}
	if err := db.Model(&model.Task{}).Where("id = ?", taskID).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.recoverMCPGenerations(ctx); err != nil {
		t.Fatal(err)
	}
	row, err = s.repo.MCPOperationForUser("user", id)
	if err != nil || row.Status != model.MCPOperationFailed || !strings.Contains(row.ResultJSON, taskID) {
		t.Fatalf("lost submitted receipt on client revoke: %v %#v", err, row)
	}
}

func TestMCPMediaQuoteBatchAndRecovery(t *testing.T) {
	s, db, p, _ := mcpMediaFixture(t)
	ctx := context.Background()
	call := func(name string, args any) any {
		t.Helper()
		raw, _ := json.Marshal(args)
		value, err := s.MCPCallTool(ctx, p, name, raw)
		if err != nil {
			t.Fatalf("%s: %v %v", name, err, MCPToolError(err))
		}
		return value
	}
	item := map[string]any{"canvasId": "agent-canvas", "mode": "video", "channelId": "channel", "channelModelKey": "seedance-test", "prompt": "测试镜头", "referenceNodeIds": []string{"hero", "cat"}, "durationSeconds": 12, "size": "9:16", "videoGenerateAudio": true}
	before, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	quote := call("generation_quote", item).(map[string]any)
	amount := quote["amountMicrocredits"].(int64)
	if amount <= 0 || quote["binding"] != false {
		t.Fatal(quote)
	}
	delete(item, "canvasId")
	item["idempotencyKey"], item["maxCredits"] = "mcp-batch-first", 1.001
	second := map[string]any{}
	for k, v := range item {
		second[k] = v
	}
	second["idempotencyKey"] = "mcp-batch-second"
	batch := map[string]any{"items": []any{item, second}, "canvasId": "agent-canvas", "maxCredits": float64(amount*2-1) / float64(CreditScale)}
	low, _ := json.Marshal(batch)
	if _, err := s.MCPCallTool(ctx, p, "generate_media_batch", low); err == nil {
		t.Fatal("accepted insufficient aggregate budget")
	}
	after, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	if after.PayloadJSON != before.PayloadJSON {
		t.Fatal("quote or budget failure edited canvas")
	}
	for _, table := range []any{&model.MCPOperation{}, &model.CloudAgentResourceLease{}, &model.Task{}, &model.BillingOrder{}} {
		var n int64
		if err := db.Model(table).Count(&n).Error; err != nil || n != 0 {
			t.Fatalf("quote wrote %T: %d %v", table, n, err)
		}
	}
	batch["maxCredits"] = 1
	result := call("generate_media_batch", batch).(map[string]any)
	ids := result["operationIds"].([]string)
	if len(ids) != 2 || result["amountMicrocredits"] != amount*2 || ids[0] == ids[1] {
		t.Fatal(result)
	}
	replay := call("generate_media_batch", batch).(map[string]any)
	if replay["approvalUrl"] != result["approvalUrl"] {
		t.Fatal("replay changed approval IDs")
	}
	view, err := s.MCPBatchPreview(ctx, "user", ids)
	if err != nil || len(view) != 2 || view[0]["maxChargeMicrocredits"] != int64(1001000) {
		t.Fatalf("preview: %v", err)
	}
	if _, err := s.MCPDecideOperations(ctx, "user", ids, "approve", &amount); err == nil {
		t.Fatal("wrong total accepted")
	}
	page := call("operation_list", map[string]any{}).(*repository.MCPOperationPage)
	if page.PendingCount != 2 || len(page.Items) != 2 {
		t.Fatal(page)
	}
	if _, err := s.MCPDecideOperations(ctx, "user", ids[:1], "approve", &amount); err != nil {
		t.Fatal(err)
	}
	if _, err := s.MCPDecideOperations(ctx, "user", ids[1:], "reject", nil); err != nil {
		t.Fatal(err)
	}
	var taskID string
	for range 2 {
		items := call("generation_submit_batch", map[string]any{"operationIds": ids}).(map[string]any)["items"].([]map[string]any)
		if items[0]["status"] != "submitted" || items[1]["skipped"] != true {
			t.Fatalf("batch submit: %v", items)
		}
		id := items[0]["taskIds"].([]string)[0]
		if taskID != "" && id != taskID {
			t.Fatal("duplicate task")
		}
		taskID = id
	}
	for _, table := range []any{&model.Task{}, &model.BillingOrder{}} {
		var n int64
		if err := db.Model(table).Count(&n).Error; err != nil || n != 1 {
			t.Fatalf("submit wrote %T: %d %v", table, n, err)
		}
	}
	tasks := call("task_get_batch", map[string]any{"taskIds": []string{"missing", taskID}}).(map[string]any)["items"].([]map[string]any)
	if tasks[0]["unavailable"] != true || tasks[1]["taskId"] != taskID {
		t.Fatal(tasks)
	}
	call("task_list", map[string]any{"canvasId": "agent-canvas"})
	if _, err := s.MCPDecideOperation(ctx, "user", ids[0], "reject"); err == nil {
		t.Fatal("withdrew submitted task")
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := s.mcpWaitTask(cancelled, p, taskID, 10); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	call("task_wait", map[string]any{"taskId": taskID, "timeoutSeconds": 1})
}

func TestMCPMediaArchiveReplayAndApprovalPriority(t *testing.T) {
	s, db, p, raw := mcpMediaFixture(t)
	ctx := context.Background()
	result, err := s.MCPPrepareGeneration(ctx, p, raw)
	if err != nil {
		t.Fatal(err)
	}
	id := result.(map[string]any)["operationId"].(string)
	var edits []model.MCPOperation
	for i := range 51 {
		key := fmt.Sprintf("edit-%04d", i)
		edits = append(edits, model.MCPOperation{ID: key, UserID: "user", TokenID: p.TokenID, CanvasID: "agent-canvas", ToolName: "canvas_apply_ops", Status: "completed", ArgumentsJSON: "{}", ArgumentsHash: creationHash(map[string]any{}), IdempotencyKey: key, ResultJSON: `{"committed":true}`, TaskIDsJSON: "[]", PreparedJSON: "{}"})
	}
	if err := db.Create(&edits).Error; err != nil {
		t.Fatal(err)
	}
	page, err := s.repo.ListMCPOperations("user", "", nil, false, 1)
	if err != nil || page.PendingCount != 1 || !page.HasMore || page.Items[0].ID != id {
		t.Fatalf("priority: %v %v", page, err)
	}
	if _, err := s.MCPDecideOperation(ctx, "user", id, "reject"); err != nil {
		t.Fatal(err)
	}
	extra := edits[0]
	extra.ID, extra.IdempotencyKey = "extra-key", "extra-key"
	if created, _, err := s.repo.CreateMCPOperation(&extra, 52); err != nil || !created {
		t.Fatalf("capacity: %v", err)
	}
	view, err := s.MCPPrepareGeneration(ctx, p, raw)
	if err != nil || view.(map[string]any)["archived"] != true || view.(map[string]any)["operationId"] != id || view.(map[string]any)["quote"] == nil {
		t.Fatalf("archived receipt: %v %v", view, err)
	}
	if created, old, err := s.repo.CreateMCPOperation(&edits[0], 52); err != nil || created || old.ResultJSON != edits[0].ResultJSON {
		t.Fatalf("edit replay: %v", err)
	}
}

func TestMCPMediaImageKeepsApprovedPixelSize(t *testing.T) {
	s, _, args := agentPixelImageFixture(t)
	created, err := s.CreateMCPAccessToken("user", MCPAccessTokenInput{Name: "image-test", Scopes: []string{"write", "generate"}, CanvasIDs: []string{"agent-canvas"}, ExpiresInDays: 1})
	if err != nil {
		t.Fatal(err)
	}
	principal, err := s.AuthenticateMCPAccessToken(created.Token)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(mcpGenerationInput{cloudAgentMediaArgs: args, CanvasID: "agent-canvas", IdempotencyKey: "mcp-image-pixels", MaxCredits: 1})
	if err != nil {
		t.Fatal(err)
	}
	prepared, err := s.MCPPrepareGeneration(context.Background(), principal, raw)
	if err != nil {
		t.Fatal(err)
	}
	id := prepared.(map[string]any)["operationId"].(string)
	if _, err := s.MCPDecideOperation(context.Background(), "user", id, "approve"); err != nil {
		t.Fatal(err)
	}
	result, err := s.MCPSubmitGeneration(context.Background(), principal, id)
	if err != nil {
		t.Fatal(err)
	}
	taskID := result.(map[string]any)["taskIds"].([]string)[0]
	task, err := s.repo.TaskForUser("user", taskID)
	if err != nil {
		t.Fatal(err)
	}
	var input canvasGenerationInput
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil || input.Config.Size != args.Size {
		t.Fatalf("approved image size changed during re-admission: %s %v", input.Config.Size, err)
	}
}

func TestCloudAgentPriceTiersExposeConvertedCreditsForEveryCurrency(t *testing.T) {
	logical := cloudAgentPriceTiersWithCredits([]PublicLogicalModelPriceTier{{PriceCurrency: model.PriceCurrencyUSD, UnitPriceMicrocredits: 5_250}})
	if got := logical[0].UnitPriceCredits; got != "0.00525" {
		t.Fatalf("USD logical priceCredits = %q, want 0.00525", got)
	}
	channel := cloudAgentChannelPriceTiersWithCredits([]PublicChannelModelPriceTier{{PriceCurrency: model.PriceCurrencyCNY, UnitPriceMicrocredits: 1_250_000}})
	if got := channel[0].UnitPriceCredits; got != "1.25" {
		t.Fatalf("CNY channel priceCredits = %q, want 1.25", got)
	}
}

func TestCloudAgentModelListIncludesExactCreditPricing(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	seedAgentLogicalImageModel(t, s, db)
	result, err := s.cloudAgentModelList(testGroupUserID(s), &ModelRequestIntent{Capability: "image", Inputs: map[string]int{}, Options: map[string]any{}})
	if err != nil {
		t.Fatal(err)
	}
	catalog := result.(map[string]any)
	if catalog["pricingUnit"] != "credits" || catalog["pricingScale"] != int64(CreditScale) {
		t.Fatalf("pricing contract = %#v", catalog)
	}
	if !strings.Contains(catalog["pricingGuidance"].(string), "1 积分 = 1,000,000 微积分") {
		t.Fatalf("pricing guidance omits the conversion rule: %#v", catalog["pricingGuidance"])
	}
	models := catalog["models"].([]map[string]any)
	if len(models) == 0 {
		t.Fatal("model list is empty")
	}
	tiers := models[0]["priceTiers"].([]PublicLogicalModelPriceTier)
	if len(tiers) == 0 || tiers[0].UnitPriceCredits == "" {
		t.Fatalf("price tier has no exact credit label: %#v", tiers)
	}
}

func agentMediaCall(a cloudAgentMediaArgs) cloudAgentCall {
	raw, _ := json.Marshal(a)
	call := cloudAgentCall{ID: "media-call"}
	call.Function.Name, call.Function.Arguments = "generate_media", string(raw)
	return call
}

func agentMediaRun(t *testing.T, s *Service, a cloudAgentMediaArgs, permission string, idempotencyKeys ...string) (*model.CloudAgentExecution, cloudAgentRuntime) {
	t.Helper()
	req := agentTestRequest()
	if len(idempotencyKeys) > 0 {
		req.IdempotencyKey = idempotencyKeys[0]
	}
	req.PermissionMode = permission
	req.Budget.MaxGenerationTasks = 2
	req.Budget.MaxVideoSeconds = 24
	root, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	run, err := s.repo.CloudAgent("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	state, err := cloudAgentDecode(run)
	if err != nil {
		t.Fatal(err)
	}
	state.ActiveTaskID = ""
	state.Calls = []cloudAgentCall{agentMediaCall(a)}
	if err = s.repo.MutateCloudAgent("user", run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
		return cloudAgentSave(current, &state)
	}); err != nil {
		t.Fatal(err)
	}
	run, _ = s.repo.CloudAgent("user", run.ID)
	return run, state
}

func approveAgentMediaDraft(t *testing.T, s *Service, runID string) {
	t.Helper()
	run, err := s.CloudAgentRun("user", runID)
	if err != nil {
		t.Fatal(err)
	}
	if run.Status != "waiting_approval" || run.Approval == nil {
		stored, loadErr := s.repo.CloudAgent("user", runID)
		state, decodeErr := cloudAgentDecode(stored)
		if loadErr != nil {
			decodeErr = loadErr
		}
		if decodeErr != nil || state.MediaTaskID == "" {
			t.Fatalf("media generation was neither approved nor auto-submitted: status=%s task=%s err=%v", run.Status, state.MediaTaskID, decodeErr)
		}
		return
	}
	if err := s.DecideCloudAgentApproval("user", runID, run.Approval.ID, "approve", ""); err != nil {
		t.Fatal(err)
	}
	if err := s.advanceCloudAgentByID("user", runID); err != nil {
		t.Fatal(err)
	}
}

func TestCloudAgentMediaApprovalCreatesNodeReferencesAndResult(t *testing.T) {
	s, db, a := agentMediaFixture(t)
	catalog, err := s.cloudAgentModelList(testGroupUserID(s), nil)
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(catalog)
	if !strings.Contains(string(encoded), `"channelModelKey":"seedance-test"`) || strings.Contains(string(encoded), "logicalModelId") {
		t.Fatalf("wrong catalog: %s", encoded)
	}
	run, state := agentMediaRun(t, s, a, "request_approval")
	if err = s.advanceCloudAgentTool(run, &state); err != nil {
		t.Fatal(err)
	}
	var count int64
	db.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&count)
	if count != 0 {
		t.Fatal("charged/submitted before approval")
	}
	waiting, err := s.CloudAgentRun("user", run.ID)
	if err != nil || waiting.Approval == nil {
		t.Fatalf("missing approval: %v", err)
	}
	if err = s.DecideCloudAgentApproval("user", run.ID, waiting.Approval.ID, "approve", ""); err != nil {
		t.Fatal(err)
	}
	if err = s.advanceCloudAgentByID("user", run.ID); err != nil {
		t.Fatal(err)
	}
	run, _ = s.repo.CloudAgent("user", run.ID)
	state, _ = cloudAgentDecode(run)
	if state.MediaTaskID == "" {
		t.Fatalf("no media task: %s", run.StateJSON)
	}
	task, err := s.repo.TaskForUser("user", state.MediaTaskID)
	if err != nil {
		t.Fatal(err)
	}
	var input canvasGenerationInput
	if err = json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	if input.Config.Size != "9:16" || input.Config.VideoSeconds != "12" || input.Config.VideoGenerateAudio != "true" || len(input.ReferenceImages) != 2 || input.ReferenceImages[0].ID != "hero" || input.ReferenceImages[1].StorageKey != "resource:ref-one" || input.ReferenceImages[0].URL != "" {
		t.Fatalf("lost generation contract: %+v", input)
	}
	canvas, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	doc, _ := creationDocument(canvas.PayloadJSON)
	nodes, _ := creationObjects(doc["nodes"])
	node := nodes[a.NodeID]
	if node == nil || node["type"] != "video" || node["metadata"].(map[string]any)["taskId"] != task.ID || len(creationMaps(doc["connections"])) != 3 {
		t.Fatalf("no node/edges: %s", canvas.PayloadJSON)
	}
	if err = s.advanceCloudAgentByID("user", run.ID); err != nil {
		t.Fatal(err)
	}
	db.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&count)
	if count != 1 {
		t.Fatal("replay duplicated task")
	}
	if err = db.Create(&model.Resource{ID: "output", UserID: "user", Kind: "video", Status: "ready", MimeType: "video/mp4", Width: 720, Height: 1280}).Error; err != nil {
		t.Fatal(err)
	}
	if err = db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"mode":"video","video":{"storageKey":"resource:output"}}`}).Error; err != nil {
		t.Fatal(err)
	}
	if err = s.advanceCloudAgentByID("user", run.ID); err != nil {
		t.Fatal(err)
	}
	canvas, _ = s.repo.CanvasProjectForUser("user", "agent-canvas")
	doc, _ = creationDocument(canvas.PayloadJSON)
	nodes, _ = creationObjects(doc["nodes"])
	meta := nodes[a.NodeID]["metadata"].(map[string]any)
	if meta["status"] != "success" || meta["storageKey"] != "resource:output" {
		t.Fatalf("result not persisted: %+v", meta)
	}
	run, _ = s.repo.CloudAgent("user", run.ID)
	state, _ = cloudAgentDecode(run)
	found := false
	for _, event := range state.Events {
		if event.Type == "canvas_updated" {
			found = true
		}
	}
	if !found || state.MediaTaskID != "" {
		t.Fatal("completion event/checkpoint missing")
	}
}

func TestCloudAgentMediaReferenceAndSnapshotGuards(t *testing.T) {
	s, db, a := agentMediaFixture(t)
	run, state := agentMediaRun(t, s, a, "auto")
	for _, test := range []struct {
		name   string
		change func(*cloudAgentMediaArgs)
	}{
		{"stale snapshot", func(v *cloudAgentMediaArgs) { v.SnapshotHash = "old" }},
		{"missing reference", func(v *cloudAgentMediaArgs) { v.ReferenceNodeIDs = []string{"missing"} }},
		{"text as media", func(v *cloudAgentMediaArgs) { v.ReferenceNodeIDs = []string{"shot-1"} }},
		{"duplicate reference", func(v *cloudAgentMediaArgs) { v.ReferenceNodeIDs = []string{"cat", "cat"} }},
		{"existing node", func(v *cloudAgentMediaArgs) { v.NodeID = "cat" }},
		{"mixed selection", func(v *cloudAgentMediaArgs) { v.LogicalModelID = "made-up" }},
		{"duration budget", func(v *cloudAgentMediaArgs) { v.Duration = 25 }},
	} {
		t.Run(test.name, func(t *testing.T) {
			bad := a
			test.change(&bad)
			if _, _, err := s.prepareCloudAgentMedia(run, &state, agentMediaCall(bad)); err == nil {
				t.Fatal("invalid request accepted")
			}
		})
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "ref-one").Update("status", "uploading").Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.prepareCloudAgentMedia(run, &state, agentMediaCall(a)); err == nil {
		t.Fatal("unready asset accepted")
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "ref-one").Update("user_id", "other").Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.prepareCloudAgentMedia(run, &state, agentMediaCall(a)); err == nil {
		t.Fatal("cross-user asset accepted")
	}
}

func TestCloudAgentMediaArgumentFailureContinuesRun(t *testing.T) {
	s, db, args := agentMediaFixture(t)
	args.SourceNodeID = "cat" // Existing media node, invalid as a text source.
	args.ReferenceNodeIDs = []string{"hero"}
	run, state := agentMediaRun(t, s, args, "request_approval")
	if err := s.advanceCloudAgentTool(run, &state); err != nil {
		t.Fatal(err)
	}
	stored, err := s.repo.CloudAgent("user", run.ID)
	if err != nil {
		t.Fatal(err)
	}
	state, err = cloudAgentDecode(stored)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Status != "running" {
		t.Fatalf("repairable media argument failure terminated run: status=%s message=%s", stored.Status, stored.FailureMessage)
	}
	var failed *CloudAgentEvent
	for i := range state.Events {
		if state.Events[i].Type == "tool_failed" {
			failed = &state.Events[i]
		}
		if state.Events[i].Type == "run_failed" {
			t.Fatalf("argument error emitted run_failed: %+v", state.Events[i])
		}
	}
	if failed == nil {
		t.Fatal("missing tool_failed event")
	}
	result, _ := failed.Payload["result"].(map[string]any)
	if result["field"] != "sourceNodeId" || result["issue"] != "invalid_value" || result["requiredAction"] != "fix_arguments" {
		t.Fatalf("missing actionable field feedback: %+v", result)
	}
	var tasks int64
	if err := db.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&tasks).Error; err != nil {
		t.Fatal(err)
	}
	if tasks != 0 {
		t.Fatalf("invalid arguments submitted %d media tasks", tasks)
	}
}

func TestCloudAgentUnavailableTransientReferenceIsNotRetryable(t *testing.T) {
	s, _, args := agentMediaFixture(t)
	args.ReferenceNodeIDs = nil
	args.ReferenceTransientIDs = []string{"missing-transient"}
	_, _, _, err := cloudAgentMediaDocument(s.repo, "user", "agent-canvas", &args, map[string]cloudAgentTransientReference{})
	if err == nil {
		t.Fatal("missing transient reference was accepted")
	}
	var argumentErr *cloudAgentArgumentError
	if errors.As(err, &argumentErr) {
		t.Fatalf("unavailable transient reference was classified as a model-correctable argument: %v", err)
	}
	class, retryable, action := cloudAgentToolErrorClass(agentTestRequest(), agentMediaCall(args), cloudAgentWrapMediaAdmissionError(err), true)
	if class != cloudAgentToolErrorAdmission || retryable || action != "report_to_user" {
		t.Fatalf("unavailable transient reference entered correction retry: class=%s retryable=%v action=%s", class, retryable, action)
	}
}

func TestCloudAgentImageCreatesReferencedNode(t *testing.T) {
	s, db, a := agentMediaFixture(t)
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceGrokImage), "grok-image")
	for _, row := range []any{
		&model.ChannelModel{ID: "image-cm", ChannelID: "channel", ModelKey: "grok-image", Capability: "image", Protocol: model.ChannelInterfaceGrokImage, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, capability), BillingMode: "fixed_request", PriceConfigured: true, Enabled: true},
		&model.ChannelModelPriceTier{ID: "image-tier", ChannelModelID: "image-cm", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 1, PriceConfigured: true, Enabled: true},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	a.Mode, a.ChannelModelKey, a.Duration, a.VideoGenerateAudio = "image", "grok-image", 0, nil
	a.Size, a.Quality, a.NodeID = "1:1", "2k", "image-shot-1"
	a.ReferenceNodeIDs = []string{"cat"}
	run, _ := agentMediaRun(t, s, a, "request_approval")
	if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
		t.Fatal(err)
	}
	approveAgentMediaDraft(t, s, run.ID)
	run, _ = s.repo.CloudAgent("user", run.ID)
	state, _ := cloudAgentDecode(run)
	if state.MediaTaskID == "" {
		t.Fatalf("image admission failed: %+v", state.Events[len(state.Events)-1])
	}
	task, err := s.repo.TaskForUser("user", state.MediaTaskID)
	if err != nil {
		t.Fatal(err)
	}
	var input canvasGenerationInput
	if err = json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	if task.Operation != "image_to_image" || len(input.ReferenceImages) != 1 || input.Config.Count != "1" || input.Config.ImageResolution != "2k" || input.Config.Quality != "" {
		t.Fatal("image generation contract was lost")
	}
	canvas, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	doc, _ := creationDocument(canvas.PayloadJSON)
	nodes, _ := creationObjects(doc["nodes"])
	if nodes[a.NodeID]["type"] != "image" || len(creationMaps(doc["connections"])) != 2 {
		t.Fatal("image node/references missing")
	}
}

func TestCloudAgentCanvasReadsFullPromptAssetsAndConnections(t *testing.T) {
	s, _, _ := agentMediaFixture(t)
	canvas, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	doc, _ := creationDocument(canvas.PayloadJSON)
	result, err := cloudAgentCanvasState(s.repo, "user", "agent-canvas", doc, 0, []string{"shot-1", "cat"}, 0)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(result)
	if strings.Contains(string(raw), "must-not-expose") || strings.Contains(string(raw), "storageKey") || strings.Contains(string(raw), "resource:ref-one") || !strings.Contains(string(raw), `"outputReference":{"ready":true}`) || !strings.Contains(string(raw), strings.Repeat("镜头完整指令", 500)) {
		t.Fatalf("incomplete/unsafe context: %.200s", raw)
	}
}

func TestCloudAgentMediaRejectAndInvalidModelDoNotCreateTasks(t *testing.T) {
	for _, scenario := range []string{"reject", "invalid-model", "stale-after-approval"} {
		t.Run(scenario, func(t *testing.T) {
			s, db, a := agentMediaFixture(t)
			if scenario == "invalid-model" {
				a.ChannelModelKey = "removed-model"
			}
			run, _ := agentMediaRun(t, s, a, "request_approval")
			if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
				t.Fatal(err)
			}
			run, _ = s.repo.CloudAgent("user", run.ID)
			state, _ := cloudAgentDecode(run)
			if scenario == "invalid-model" {
				var count int64
				db.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&count)
				if state.Approval != nil || count != 0 || state.CallIndex != 1 {
					t.Fatal("invalid model created approval or task")
				}
				return
			}
			decision := "approve"
			if scenario == "reject" {
				decision = "reject"
			}
			if scenario == "stale-after-approval" {
				// Approval now executes its prepared tool synchronously before
				// returning; make the canvas stale before that execution boundary.
				if err := db.Model(&model.CanvasProject{}).Where("id = ?", "agent-canvas").Update("payload_json", `{"nodes":[],"connections":[]}`).Error; err != nil {
					t.Fatal(err)
				}
			}
			if err := s.DecideCloudAgentApproval("user", run.ID, state.Approval.ID, decision, ""); err != nil {
				t.Fatal(err)
			}
			if decision == "reject" {
				if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
					t.Fatal(err)
				}
			}
			run, _ = s.repo.CloudAgent("user", run.ID)
			state, _ = cloudAgentDecode(run)
			var count int64
			db.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&count)
			if scenario == "reject" {
				if run.Status != "rejected" || state.Approval != nil || state.CallIndex != 0 {
					t.Fatalf("rejection did not stop at the approval boundary: status=%s approval=%+v index=%d", run.Status, state.Approval, state.CallIndex)
				}
				for _, event := range state.Events {
					if event.Type == "tool_failed" || event.Type == "run_failed" {
						t.Fatalf("user rejection was reported as execution failure: %+v", event)
					}
				}
				if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
					t.Fatal(err)
				}
				var modelSteps int64
				db.Model(&model.Task{}).Where("operation = ?", "cloud_agent_step").Count(&modelSteps)
				if modelSteps != 0 {
					t.Fatalf("rejected approval triggered %d follow-up model tasks", modelSteps)
				}
			} else if state.CallIndex != 1 || run.Status == "failed" {
				t.Fatalf("nonrecoverable approved-tool failure: index=%d status=%s", state.CallIndex, run.Status)
			}
			if count != 0 || state.Generations != 0 {
				t.Fatalf("unsafe submission or nonrecoverable tool failure: count=%d index=%d status=%s", count, state.CallIndex, run.Status)
			}
		})
	}
}

func TestCloudAgentApprovalRejectionMessageMatchesOperation(t *testing.T) {
	for _, scenario := range []struct {
		name      string
		media     bool
		wantText  string
		forbidden string
	}{
		{name: "ordinary write", wantText: "已拒绝本次操作，本次操作未执行。", forbidden: "草稿节点仍保留"},
		{name: "media generation", media: true, wantText: "已拒绝本次生成，草稿节点仍保留在画布中；未提交任务、未产生扣费。", forbidden: "本次操作未执行"},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			s, _, args := agentMediaFixture(t)
			run, state := agentMediaRun(t, s, args, "request_approval")
			call := cloudAgentCall{ID: "approval-call"}
			call.Function.Name = "canvas_apply_ops"
			arguments, err := json.Marshal(map[string]any{
				"snapshotHash": args.SnapshotHash,
				"ops":          []map[string]any{{"type": "update_node", "id": "cat", "patch": map[string]any{"title": "拒绝后不应写入"}}},
			})
			if err != nil {
				t.Fatal(err)
			}
			call.Function.Arguments = string(arguments)
			if scenario.media {
				call = agentMediaCall(args)
				call.ID = "approval-call"
			}
			state.Calls = []cloudAgentCall{call}
			state.Approval = &cloudAgentApproval{ID: "approval-id", Call: call}
			if err := s.repo.MutateCloudAgent("user", run.ID, run.Revision, func(current *model.CloudAgentExecution, _ *repository.Repository) error {
				current.Status = "waiting_approval"
				return cloudAgentSave(current, &state)
			}); err != nil {
				t.Fatal(err)
			}
			if err := s.DecideCloudAgentApproval("user", run.ID, "approval-id", "reject", "暂不执行"); err != nil {
				t.Fatal(err)
			}
			stored, err := s.repo.CloudAgent("user", run.ID)
			if err != nil {
				t.Fatal(err)
			}
			state, err = cloudAgentDecode(stored)
			if err != nil {
				t.Fatal(err)
			}
			if stored.Status != "rejected" || len(state.Events) == 0 {
				t.Fatalf("approval rejection was not persisted: status=%s events=%+v", stored.Status, state.Events)
			}
			event := state.Events[len(state.Events)-1]
			if event.Type != "approval_decided" || !strings.Contains(stringValue(event.Payload["text"]), scenario.wantText) || strings.Contains(stringValue(event.Payload["text"]), scenario.forbidden) {
				t.Fatalf("rejection message does not match operation type: %+v", event)
			}
		})
	}
}

func TestCloudAgentMediaChangedCanvasRollsBackAdmission(t *testing.T) {
	s, db, a := agentMediaFixture(t)
	run, state := agentMediaRun(t, s, a, "auto")
	req, plan, err := s.prepareCloudAgentMedia(run, &state, agentMediaCall(a))
	if err != nil {
		t.Fatal(err)
	}
	ordersBefore, err := s.repo.BillingOrdersByTaskIDs("user", state.TaskIDs)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", "agent-canvas").Update("payload_json", `{"nodes":[],"connections":[]}`).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.enqueueCloudAgentTask(run, &state, req, plan); err != nil {
		t.Fatal(err)
	}
	run, _ = s.repo.CloudAgent("user", run.ID)
	state, _ = cloudAgentDecode(run)
	ordersAfter, _ := s.repo.BillingOrdersByTaskIDs("user", state.TaskIDs)
	var tasks, orders int64
	db.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&tasks)
	db.Model(&model.BillingOrder{}).Count(&orders)
	if tasks != 0 || orders != int64(len(ordersBefore)) || len(ordersAfter) != len(ordersBefore) || state.Generations != 0 || state.MediaTaskID != "" || state.CallIndex != 1 {
		t.Fatal("failed canvas CAS left a media task, charge or consumed budget")
	}
}

func TestCloudAgentMediaFillsMissingSnapshotHash(t *testing.T) {
	s, db, a := agentMediaFixture(t)
	if sqlDB, err := db.DB(); err == nil {
		t.Cleanup(func() { _ = sqlDB.Close() })
	}
	want := a.SnapshotHash
	a.SnapshotHash = ""
	run, state := agentMediaRun(t, s, a, "auto", "fill-missing-snapshot")
	_, plan, err := s.prepareCloudAgentMedia(run, &state, agentMediaCall(a))
	if err != nil {
		t.Fatalf("missing snapshotHash should be filled from current canvas: %v", err)
	}
	if plan.Args.SnapshotHash == "" {
		t.Fatal("filled snapshotHash is empty")
	}
	canvas, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	doc, _ := creationDocument(canvas.PayloadJSON)
	if plan.Args.SnapshotHash != cloudAgentMediaContentHash(doc) {
		t.Fatalf("filled hash %s, want media content hash", plan.Args.SnapshotHash)
	}
	if want == "" {
		t.Fatal("fixture snapshot missing")
	}
}

func TestCloudAgentMediaFailedTaskUpdatesNode(t *testing.T) {
	s, db, a := agentMediaFixture(t)
	// This test advances the legacy scheduler itself; the approval waiter would race its checkpoint.
	s.closeApprovedCloudAgentMediaWaiters()
	run, _ := agentMediaRun(t, s, a, "request_approval")
	if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
		t.Fatal(err)
	}
	approveAgentMediaDraft(t, s, run.ID)
	run, _ = s.repo.CloudAgent("user", run.ID)
	state, _ := cloudAgentDecode(run)
	if state.MediaTaskID == "" {
		t.Fatal("media task missing")
	}
	taskID := state.MediaTaskID
	if err := db.Model(&model.Task{}).Where("id = ?", taskID).Updates(map[string]any{"status": model.TaskStatusFailed, "error": "上游拒绝该生成规格"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
		t.Fatal(err)
	}
	canvas, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	doc, _ := creationDocument(canvas.PayloadJSON)
	nodes, _ := creationObjects(doc["nodes"])
	if nodes[a.NodeID]["metadata"].(map[string]any)["status"] != "error" {
		t.Fatal("failed generation remained loading")
	}
	run, _ = s.repo.CloudAgent("user", run.ID)
	state, _ = cloudAgentDecode(run)
	last := state.Events[len(state.Events)-1]
	result, _ := last.Payload["result"].(map[string]any)
	if last.Type != "tool_failed" || result["taskId"] != taskID || result["nodeId"] != a.NodeID || !strings.Contains(stringValue(result["error"]), "上游拒绝该生成规格") {
		t.Fatalf("failure lost diagnostic details: %+v", last)
	}
	if run.Status == "failed" {
		t.Fatalf("media task failure must keep the agent run alive: status=%s events=%d", run.Status, len(state.Events))
	}
}

func TestCloudAgentModelListFiltersActualReferences(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	config := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "text-only")
	config.Video.Operations = []string{"text_to_video"}
	config.Video.DefaultOperation = "text_to_video"
	config.Video.References.MaxImages = 0
	config.Video.References.MaxVideos = 0
	config.Video.References.MaxAudios = 0
	if err := db.Create(&model.ChannelModel{ID: "text-only", ChannelID: "channel", ModelKey: "text-only", Capability: "video", Protocol: model.ChannelInterfaceVolcengineArkVideo, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, config), BillingMode: "per_second", PriceConfigured: true, Enabled: true}).Error; err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		args     string
		wantText bool
	}{
		{`{}`, true},
		{`{"mode":"video","referenceNodeIds":[]}`, true},
		{`{"mode":"video","referenceNodeIds":["hero","cat"]}`, false},
	} {
		intent, err := s.cloudAgentModelIntent("user", "agent-canvas", tc.args)
		if err != nil {
			t.Fatal(err)
		}
		catalog, err := s.cloudAgentModelList(testGroupUserID(s), intent)
		if err != nil {
			t.Fatal(err)
		}
		encoded, _ := json.Marshal(catalog)
		if strings.Contains(string(encoded), `"channelModelKey":"text-only"`) != tc.wantText || !strings.Contains(string(encoded), `"channelModelKey":"seedance-test"`) {
			t.Fatalf("unexpected filtered catalog for %s: %s", tc.args, encoded)
		}
		if intent != nil && !tc.wantText && (intent.Inputs["image"] != 2 || intent.Operation != "") {
			t.Fatalf("intent = %+v", intent)
		}
	}
	for _, args := range []string{`{"mode":"video","referenceNodeIds":["hero","hero"]}`, `{"mode":"video","referenceNodeIds":["missing"]}`, `{"referenceNodeIds":["hero"]}`} {
		if _, err := s.cloudAgentModelIntent("user", "agent-canvas", args); err == nil {
			t.Fatalf("accepted %s", args)
		}
	}
	if _, err := s.cloudAgentModelIntent("other", "agent-canvas", `{"mode":"video"}`); err == nil {
		t.Fatal("cross-user canvas accepted")
	}
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "video-cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, config)).Error; err != nil {
		t.Fatal(err)
	}
	intent, err := s.cloudAgentModelIntent("user", "agent-canvas", `{"mode":"video","referenceNodeIds":["hero","cat"]}`)
	if err != nil {
		t.Fatal(err)
	}
	catalog, err := s.cloudAgentModelList(testGroupUserID(s), intent)
	if err != nil {
		t.Fatal(err)
	}
	if len(catalog.(map[string]any)["models"].([]map[string]any)) != 0 {
		t.Fatal("no-match query fell back to incompatible models")
	}
}

func TestCloudAgentAudioReferencesCheckedAgainstSelectedCapability(t *testing.T) {
	s, _, _ := agentMediaFixture(t)
	// 查询目录时保留实际输入数量，由具体模型的能力和任务准入分别校验。
	intent, err := s.cloudAgentModelIntent("user", "agent-canvas", `{"mode":"audio","referenceNodeIds":["hero","cat"]}`)
	if err != nil || intent == nil || intent.Capability != "audio" || intent.Inputs["image"] != 2 {
		t.Fatalf("audio query lost image inputs: %+v, %v", intent, err)
	}
	spec := CapabilitySpec{
		Capability: "audio",
		Inputs:     map[string]InputConstraint{"image": {Max: 1}},
		Options:    map[string]OptionConstraint{"audioMode": {Values: []any{"tts"}}},
	}
	match := MatchCapability(spec, *intent)
	if match.Matched || len(match.Issues) != 1 || match.Issues[0].Kind != "input" || match.Issues[0].Name != "image" {
		t.Fatalf("one-image model must reject two images: %+v", match)
	}
	spec.Inputs["image"] = InputConstraint{Max: 2}
	if match := MatchCapability(spec, *intent); !match.Matched {
		t.Fatalf("two-image model rejected valid input: %+v", match)
	}
	// 没有声明扩展音频能力时，保留原有的单图上限。
	input := canvasGenerationInput{Mode: "audio", Prompt: "朗读", ReferenceImages: []providerMedia{{StorageKey: "resource:ref-one"}}}
	if err := s.validateAudioTask(input); err != nil {
		t.Fatalf("one image: %v", err)
	}
	input.ReferenceImages = append(input.ReferenceImages, providerMedia{StorageKey: "resource:ref-two"})
	if err := s.validateAudioTask(input); err == nil || !strings.Contains(err.Error(), "最多使用 1 张参考图片") {
		t.Fatalf("expected rejection for two reference images, got %v", err)
	}
}

func TestCloudAgentImageCatalogTreatsUnselectedPricedOptionsAsCandidates(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	imageModel := seedAgentLogicalImageModel(t, s, db)
	intent := ModelRequestIntent{Capability: "image", Inputs: map[string]int{}, Options: map[string]any{}}

	models, err := s.PublicLogicalModels(testGroupAccess(s), &intent)
	if err != nil {
		t.Fatal(err)
	}
	if len(models) != 1 || models[0].ID != imageModel.ID || !models[0].Available || len(models[0].PriceTiers) != 9 {
		t.Fatalf("unselected image options should expose the priced candidate and all 9 tiers: %#v", models)
	}

	adminModels, err := s.AdminLogicalModels(&model.User{ID: "admin", Role: model.UserRoleAdmin})
	if err != nil {
		t.Fatal(err)
	}
	if len(adminModels) != 1 || len(adminModels[0].PriceTiers) != 9 {
		t.Fatalf("admin projection should expose the route's 9 configured tiers: %#v", adminModels)
	}

	catalog, err := s.cloudAgentModelList(testGroupUserID(s), &intent)
	if err != nil {
		t.Fatal(err)
	}
	var logicalEntry map[string]any
	for _, entry := range catalog.(map[string]any)["models"].([]map[string]any) {
		if entry["selection"].(map[string]any)["logicalModelId"] == imageModel.ID {
			logicalEntry = entry
			break
		}
	}
	if logicalEntry == nil || len(logicalEntry["priceTiers"].([]PublicLogicalModelPriceTier)) != 9 {
		t.Fatalf("agent catalog did not expose the logical candidate with 9 price tiers: %#v", logicalEntry)
	}
	defaultRoute, err := s.ResolveLogicalModel(nil, imageModel.ID, intent)
	if err != nil || defaultRoute.PriceTier == nil {
		t.Fatalf("declared model defaults must resolve a priced specification: %v", err)
	}
	selectedIntent := ModelRequestIntent{Capability: "image", Inputs: map[string]int{}, Options: map[string]any{"imageResolution": "4k", "quality": "max"}}
	routed, err := s.ResolveLogicalModel(nil, imageModel.ID, selectedIntent)
	if err != nil || routed.PriceTier == nil || routed.PriceTier.ID != "agent-image-4k-max" {
		t.Fatalf("complete selection should resolve only its exact price tier: routed=%#v error=%v", routed, err)
	}
}

func TestCloudAgentImageCatalogRejectsUnpricedExplicitCombination(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	imageModel := seedAgentLogicalImageModel(t, s, db)
	if err := db.Where("channel_model_id = ? AND selector_json = ?", "agent-image-cm", "{\"imageResolution\":\"4k\",\"quality\":\"max\"}").Delete(&model.ChannelModelPriceTier{}).Error; err != nil {
		t.Fatal(err)
	}
	s.invalidateRouteCatalog()
	intent := ModelRequestIntent{Capability: "image", Inputs: map[string]int{}, Options: map[string]any{"imageResolution": "4k", "quality": "max"}}

	models, err := s.PublicLogicalModels(testGroupAccess(s), &intent)
	if err != nil {
		t.Fatal(err)
	}
	if len(models) != 1 || models[0].ID != imageModel.ID || models[0].Available {
		t.Fatalf("supported but unpriced explicit combination must not be available: %#v", models)
	}
	catalog, err := s.cloudAgentModelList(testGroupUserID(s), &intent)
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(catalog)
	if strings.Contains(string(encoded), "\"logicalModelId\":\""+imageModel.ID+"\"") {
		t.Fatalf("agent exposed a model with no price tier for the explicit combination: %s", encoded)
	}
	if _, err := s.ResolveLogicalModel(nil, imageModel.ID, intent); err == nil {
		t.Fatal("strict routing accepted an explicitly unpriced combination")
	}
}

func seedAgentLogicalImageModel(t *testing.T, s *Service, db *gorm.DB) model.LogicalModel {
	t.Helper()
	if err := db.Create(&model.SystemSetting{Key: featureAvailabilitySettingKey, ValueJSON: "{\"frontendModelsEnabled\":true}"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.ModelChannel{ID: "agent-image-channel", Scope: model.ChannelScopeSystem, Enabled: true, Name: "Agent image test"}).Error; err != nil {
		t.Fatal(err)
	}
	config := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceOpenAIImage), "gpt-image-2.5-sunburst")
	config.Image.Resolution = ImageResolutionConfig{Supported: true, Values: []string{"1k", "2k", "4k"}, Default: "1k"}
	config.Image.Quality = ImageQualityConfig{Supported: true, Values: []string{"medium", "high", "max"}, Default: "medium"}
	if err := db.Create(&model.ChannelModel{ID: "agent-image-cm", ChannelID: "agent-image-channel", ModelKey: "gpt-image-2.5-sunburst", DisplayName: "Sunburst", Capability: "image", Protocol: model.ChannelInterfaceOpenAIImage, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, config), BillingMode: "fixed_request", PriceConfigured: true, Enabled: true}).Error; err != nil {
		t.Fatal(err)
	}
	for _, resolution := range []string{"1k", "2k", "4k"} {
		for _, quality := range []string{"medium", "high", "max"} {
			selector := fmt.Sprintf("{\"imageResolution\":%q,\"quality\":%q}", resolution, quality)
			if err := db.Create(&model.ChannelModelPriceTier{ID: "agent-image-" + resolution + "-" + quality, ChannelModelID: "agent-image-cm", SelectorKey: selector, SelectorJSON: selector, BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true}).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	spec, err := CapabilitySpecFromModelCapabilityConfig(config, "image")
	if err != nil {
		t.Fatal(err)
	}
	specJSON, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	imageModel := model.LogicalModel{ID: "agent-sunburst", Code: "agent-sunburst", Name: "Sunburst", Capability: "image", Enabled: true, ActiveRevisionID: "agent-sunburst-revision", PricePolicy: "channel", BillingMode: "fixed_request"}
	revision := model.LogicalModelRevision{ID: imageModel.ActiveRevisionID, LogicalModelID: imageModel.ID, Version: 1, CapabilitySpecJSON: string(specJSON), DefaultOptionsJSON: "{}"}
	route := model.LogicalModelRoute{ID: "agent-sunburst-route", LogicalModelRevisionID: revision.ID, ChannelModelID: "agent-image-cm", Enabled: true, Weight: 1}
	for _, row := range []any{&imageModel, &revision, &route} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	s.invalidateRouteCatalog()
	return imageModel
}

func TestCloudAgentMediaDraftReuseLifecycle(t *testing.T) {
	for _, tc := range []struct {
		name, status, ownerUser, ownerCanvas        string
		cleanup, submitted, result, locked, allowed bool
	}{
		{name: "completed", status: "completed", allowed: true},
		{name: "cancelled", status: "cancelled", allowed: true},
		{name: "failed", status: "failed", allowed: true},
		{name: "approval", status: "waiting_approval"},
		{name: "running", status: "running"},
		{name: "cleanup", status: "cancelled", cleanup: true},
		{name: "submitted", status: "completed", submitted: true},
		{name: "result", status: "completed", result: true},
		{name: "locked", status: "completed", locked: true},
		{name: "other user", status: "completed", ownerUser: "other"},
		{name: "other canvas", status: "completed", ownerCanvas: "other"},
		{name: "plain placeholder", allowed: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, db, a := agentMediaFixture(t)
			meta := map[string]any{"status": "idle", "locked": tc.locked, "composerContent": "保留的草稿"}
			if tc.status != "" {
				owner := &model.CloudAgentExecution{ID: "old-run", UserID: firstNonEmpty(tc.ownerUser, "user"), CanvasID: firstNonEmpty(tc.ownerCanvas, "agent-canvas"), Status: tc.status, CleanupPending: tc.cleanup}
				if err := db.Create(owner).Error; err != nil {
					t.Fatal(err)
				}
				meta["agentDraftRunId"] = owner.ID
			}
			if tc.submitted {
				meta["taskId"] = "existing-task"
			}
			if tc.result {
				meta["storageKey"] = "resource:existing"
			}
			canvas, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
			doc, _ := creationDocument(canvas.PayloadJSON)
			doc["nodes"] = append(creationMaps(doc["nodes"]), map[string]any{"id": a.NodeID, "type": "video", "metadata": meta})
			raw, _ := json.Marshal(doc)
			if err := db.Model(canvas).Update("payload_json", string(raw)).Error; err != nil {
				t.Fatal(err)
			}
			a.DraftRunID, a.SnapshotHash = "next-run", cloudAgentCanvasHash(doc)
			_, _, _, err := cloudAgentMediaDocument(s.repo, "user", "agent-canvas", &a)
			if (err == nil) != tc.allowed {
				t.Fatalf("allowed=%v error=%v", tc.allowed, err)
			}
		})
	}
}

func TestCloudAgentMediaPreviousDraftRequiresNewApproval(t *testing.T) {
	s, db, a := agentMediaFixture(t)
	run, state := agentMediaRun(t, s, a, "request_approval")
	if err := s.advanceCloudAgentTool(run, &state); err != nil {
		t.Fatal(err)
	}
	if err := s.CancelCloudAgent(context.Background(), "user", run.ID); err != nil {
		t.Fatal(err)
	}
	canvas, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	doc, _ := creationDocument(canvas.PayloadJSON)
	view, err := cloudAgentCanvasState(s.repo, "user", "agent-canvas", doc, 0, []string{a.NodeID}, 0)
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(view)
	if !strings.Contains(string(encoded), `"ownerStatus":"cancelled"`) || !strings.Contains(string(encoded), `"submitted":false`) {
		t.Fatalf("missing draft lifecycle: %s", encoded)
	}
	a.SnapshotHash = cloudAgentCanvasHash(doc)
	a.ReferenceNodeIDs = []string{"hero"}
	next, nextState := agentMediaRun(t, s, a, "request_approval", "resume-draft-next-turn")
	if next.ID == run.ID {
		t.Fatal("expected a distinct run")
	}
	if err := s.advanceCloudAgentTool(next, &nextState); err != nil {
		t.Fatal(err)
	}
	latest, err := s.CloudAgentRun("user", next.ID)
	if err != nil || latest.Approval == nil {
		t.Fatalf("new approval missing: %+v %v", latest, err)
	}
	canvas, _ = s.repo.CanvasProjectForUser("user", "agent-canvas")
	doc, _ = creationDocument(canvas.PayloadJSON)
	if len(creationMaps(doc["nodes"])) != 4 {
		t.Fatal("resuming duplicated the node")
	}
	edges := creationMaps(doc["connections"])
	if len(edges) != 2 {
		t.Fatalf("stale draft references retained: %+v", edges)
	}
	for _, edge := range edges {
		if stringValue(edge["fromNodeId"]) == "cat" {
			t.Fatal("removed reference still connected")
		}
	}
	var count int64
	if err := db.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatal("resuming charged before new approval")
	}
	approveAgentMediaDraft(t, s, next.ID)
	if err := db.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("approved task count = %d", count)
	}
}

// 界面承诺“图片、视频始终先创建草稿，再经独立审批才提交”：auto 也必须先审批，
// 审批前不建任务、不扣费；批准后恰好提交一次。
func TestCloudAgentAutoMediaRequiresApprovalBeforeSubmit(t *testing.T) {
	s, db, a := agentMediaFixture(t)
	// Omitted size and duration should be filled by the selected model's catalog
	// defaults during admission instead of producing a repair turn.
	a.Size = ""
	a.Duration = 0
	run, _ := agentMediaRun(t, s, a, "auto")
	var ordersBefore int64
	if err := db.Model(&model.BillingOrder{}).Count(&ordersBefore).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
		t.Fatal(err)
	}
	run, _ = s.repo.CloudAgent("user", run.ID)
	state, err := cloudAgentDecode(run)
	if err != nil {
		t.Fatal(err)
	}
	if run.Status != "waiting_approval" || state.Approval == nil {
		t.Fatalf("auto mode submitted media without approval: status=%s", run.Status)
	}
	var pendingTasks, pendingOrders int64
	db.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&pendingTasks)
	db.Model(&model.BillingOrder{}).Count(&pendingOrders)
	if pendingTasks != 0 || pendingOrders != ordersBefore {
		t.Fatalf("charged/submitted before approval: tasks=%d orders=%d before=%d", pendingTasks, pendingOrders, ordersBefore)
	}
	if err := s.DecideCloudAgentApproval("user", run.ID, state.Approval.ID, "approve", ""); err != nil {
		t.Fatal(err)
	}
	if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
		t.Fatal(err)
	}
	run, _ = s.repo.CloudAgent("user", run.ID)
	state, err = cloudAgentDecode(run)
	if err != nil {
		t.Fatal(err)
	}
	if state.MediaTaskID == "" {
		t.Fatalf("approved auto media was not submitted: status=%s", run.Status)
	}
	task, err := s.repo.TaskForUser("user", state.MediaTaskID)
	if err != nil {
		t.Fatal(err)
	}
	var input canvasGenerationInput
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	if input.Config.Size == "" || input.Config.VideoSeconds == "" {
		t.Fatalf("model defaults were not resolved: %+v", input.Config)
	}
	canvas, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	doc, _ := creationDocument(canvas.PayloadJSON)
	nodes, _ := creationObjects(doc["nodes"])
	meta, _ := nodes[a.NodeID]["metadata"].(map[string]any)
	if meta["status"] != "loading" || meta["taskId"] != task.ID || meta["agentDraftRunId"] != nil {
		t.Fatalf("approved submission did not finalize the draft: %+v", meta)
	}
	var tasks, orders int64
	if err := db.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&tasks).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.BillingOrder{}).Count(&orders).Error; err != nil {
		t.Fatal(err)
	}
	if tasks != 1 || orders != ordersBefore+1 {
		t.Fatalf("approved submission created unexpected records: tasks=%d orders=%d before=%d", tasks, orders, ordersBefore)
	}
	// Re-entering a submitted call is idempotent and must not reserve/submit a
	// second generation.
	if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&tasks).Error; err != nil {
		t.Fatal(err)
	}
	if tasks != 1 {
		t.Fatalf("re-entering approved media duplicated task: %d", tasks)
	}

	// Admission failures are still non-billed tool failures and do not create an
	// approval or a draft task.
	invalidService, invalidDB, invalidArgs := agentMediaFixture(t)
	invalidArgs.ChannelModelKey = "removed-model"
	invalidRun, _ := agentMediaRun(t, invalidService, invalidArgs, "auto")
	var invalidOrdersBefore int64
	if err := invalidDB.Model(&model.BillingOrder{}).Count(&invalidOrdersBefore).Error; err != nil {
		t.Fatal(err)
	}
	if err := invalidService.advanceCloudAgentByID("user", invalidRun.ID); err != nil {
		t.Fatal(err)
	}
	invalidRun, _ = invalidService.repo.CloudAgent("user", invalidRun.ID)
	invalidState, err := cloudAgentDecode(invalidRun)
	if err != nil {
		t.Fatal(err)
	}
	var invalidTasks, invalidOrders int64
	if err := invalidDB.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&invalidTasks).Error; err != nil {
		t.Fatal(err)
	}
	if err := invalidDB.Model(&model.BillingOrder{}).Count(&invalidOrders).Error; err != nil {
		t.Fatal(err)
	}
	if invalidTasks != 0 || invalidOrders != invalidOrdersBefore || invalidState.Approval != nil {
		t.Fatalf("invalid auto admission created side effects: tasks=%d orders=%d before=%d approval=%+v", invalidTasks, invalidOrders, invalidOrdersBefore, invalidState.Approval)
	}

	approvalService, approvalDB, approvalArgs := agentMediaFixture(t)
	approvalRun, _ := agentMediaRun(t, approvalService, approvalArgs, "request_approval")
	var approvalOrdersBefore int64
	if err := approvalDB.Model(&model.BillingOrder{}).Count(&approvalOrdersBefore).Error; err != nil {
		t.Fatal(err)
	}
	if err := approvalService.advanceCloudAgentByID("user", approvalRun.ID); err != nil {
		t.Fatal(err)
	}
	approvalRun, _ = approvalService.repo.CloudAgent("user", approvalRun.ID)
	approvalState, err := cloudAgentDecode(approvalRun)
	if err != nil {
		t.Fatal(err)
	}
	if approvalRun.Status != "waiting_approval" || approvalState.Approval == nil {
		t.Fatalf("request_approval stopped bypassing approval: status=%s approval=%+v", approvalRun.Status, approvalState.Approval)
	}
	var approvalTasks, approvalOrders int64
	if err := approvalDB.Model(&model.Task{}).Where("type = ?", "canvas_video").Count(&approvalTasks).Error; err != nil {
		t.Fatal(err)
	}
	if err := approvalDB.Model(&model.BillingOrder{}).Count(&approvalOrders).Error; err != nil {
		t.Fatal(err)
	}
	if approvalTasks != 0 || approvalOrders != approvalOrdersBefore {
		t.Fatalf("request_approval submitted before decision: tasks=%d orders=%d before=%d", approvalTasks, approvalOrders, approvalOrdersBefore)
	}
}

func TestCloudAgentMediaPromptCountsUnicodeCharacters(t *testing.T) {
	s, _, a := agentMediaFixture(t)
	run, state := agentMediaRun(t, s, a, "auto")
	const mentions = "@图片1 @图片2"
	a.Prompt = strings.Repeat("镜", 16000-len([]rune(mentions))) + mentions
	if _, _, err := s.prepareCloudAgentMedia(run, &state, agentMediaCall(a)); err != nil {
		t.Fatal(err)
	}
	a.Prompt += "头"
	if _, _, err := s.prepareCloudAgentMedia(run, &state, agentMediaCall(a)); err == nil || !strings.Contains(err.Error(), "16001") {
		t.Fatal("missing exact character count")
	}
}

func TestCloudAgentMediaCancellationUpdatesNode(t *testing.T) {
	s, _, a := agentMediaFixture(t)
	run, _ := agentMediaRun(t, s, a, "request_approval")
	if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
		t.Fatal(err)
	}
	approveAgentMediaDraft(t, s, run.ID)
	if err := s.CancelCloudAgent(context.Background(), "user", run.ID); err != nil {
		t.Fatal(err)
	}
	canvas, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	doc, _ := creationDocument(canvas.PayloadJSON)
	nodes, _ := creationObjects(doc["nodes"])
	if nodes[a.NodeID]["metadata"].(map[string]any)["status"] != "error" {
		t.Fatal("cancelled generation remained loading")
	}
	run, _ = s.repo.CloudAgent("user", run.ID)
	state, _ := cloudAgentDecode(run)
	if run.Status != "cancelled" || state.MediaTaskID != "" {
		t.Fatal("cancellation did not checkpoint media completion")
	}
}

// 停止本轮（或用户想撤回插话时误点停止）不能把已经提交上游、可能已计费的媒体任务
// 一起取消：任务继续生成，结果照常回写画布，收尾等它结束后再完成。
func TestCloudAgentStopKeepsSubmittedMediaTask(t *testing.T) {
	s, db, a := agentMediaFixture(t)
	s.closeApprovedCloudAgentMediaWaiters()
	run, _ := agentMediaRun(t, s, a, "request_approval")
	if err := s.advanceCloudAgentByID("user", run.ID); err != nil {
		t.Fatal(err)
	}
	approveAgentMediaDraft(t, s, run.ID)
	run, state := agentInterjectionState(t, s, run.ID)
	taskID := state.MediaTaskID
	if taskID == "" {
		t.Fatal("approved task missing")
	}
	if err := db.Model(&model.Task{}).Where("id = ?", taskID).Updates(map[string]any{"status": model.TaskStatusRunning, "stage": "上游生成中", "provider_request_id": "upstream-1"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.CancelCloudAgent(context.Background(), "user", run.ID); err != nil {
		t.Fatal(err)
	}
	task, err := s.repo.TaskForUser("user", taskID)
	if err != nil {
		t.Fatal(err)
	}
	if task.Status != model.TaskStatusRunning {
		t.Fatalf("submitted media task was cancelled with the run: %s", task.Status)
	}
	run, state = agentInterjectionState(t, s, run.ID)
	if run.Status != "cancelled" || !run.CleanupPending || state.MediaTaskID != taskID {
		t.Fatalf("stop must wait for the submitted media: status=%s cleanup=%v media=%s", run.Status, run.CleanupPending, state.MediaTaskID)
	}
	notice := false
	for _, event := range state.Events {
		if event.Type == "run_cancelled" && event.Payload["mediaContinues"] == true {
			notice = true
		}
	}
	if !notice {
		t.Fatal("stop did not tell the user the billed media continues")
	}
	var beforeBills int64
	if err := db.Model(&model.BillingOrder{}).Count(&beforeBills).Error; err != nil {
		t.Fatal(err)
	}
	var deleteError *AppError
	if err := s.DeleteUserCanvasProject("user", "agent-canvas"); !errors.As(err, &deleteError) || deleteError.Reason != "canvas_agent_busy" {
		t.Fatalf("submitted media did not prevent canvas deletion: %v", err)
	}
	if err := db.Create(&model.Resource{ID: "stop-output", UserID: "user", Kind: "video", Status: "ready", MimeType: "video/mp4"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", taskID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"mode":"video","video":{"storageKey":"resource:stop-output"}}`}).Error; err != nil {
		t.Fatal(err)
	}
	// The production Pi recovery path, rather than the legacy scheduler, owns
	// this terminal cleanup after a restart or interrupted cancellation request.
	if err := s.runCloudAgentPiSession(context.Background(), "user", run.ID); err != nil {
		t.Fatal(err)
	}
	run, state = agentInterjectionState(t, s, run.ID)
	if run.Status != "cancelled" || run.CleanupPending || state.MediaTaskID != "" {
		t.Fatalf("cleanup did not finish after media completed: status=%s cleanup=%v media=%s", run.Status, run.CleanupPending, state.MediaTaskID)
	}
	canvas, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	doc, _ := creationDocument(canvas.PayloadJSON)
	nodes, _ := creationObjects(doc["nodes"])
	if meta := nodes[a.NodeID]["metadata"].(map[string]any); meta["status"] != "success" {
		t.Fatalf("finished media was not written back: %+v", meta["status"])
	}
	if err := s.DeleteUserCanvasProject("user", "agent-canvas"); err != nil {
		t.Fatal(err)
	}
	if err := s.runCloudAgentPiSession(context.Background(), "user", run.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.repo.CanvasProjectForUser("user", "agent-canvas"); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("late cleanup resurrected deleted canvas: %v", err)
	}
	var afterBills int64
	if err := db.Model(&model.BillingOrder{}).Count(&afterBills).Error; err != nil || afterBills != beforeBills {
		t.Fatalf("stop/recovery/delete billed twice: before=%d after=%d err=%v", beforeBills, afterBills, err)
	}
}

func TestCloudAgentStoryboardPrecisionAndPermission(t *testing.T) {
	storyboard := map[string]any{"rows": []any{
		map[string]any{"id": "shot-1", "shotNumber": float64(1), "videoMotionPrompt": strings.Repeat("切镜指令", 500), "assetBindings": []any{map[string]any{"nodeId": "hero", "role": "character", "url": "do-not-expose"}}, "private": "do-not-expose"},
		map[string]any{"id": "shot-2", "videoMotionPrompt": "下一镜头"},
	}}
	result := cloudAgentStoryboardState(storyboard, 0, true)
	raw, _ := json.Marshal(result)
	if !strings.Contains(string(raw), strings.Repeat("切镜指令", 500)) || strings.Contains(string(raw), "do-not-expose") || result["nextOffset"] != 1 {
		t.Fatal("storyboard context missing full prompt, pagination or privacy boundary")
	}
	next := cloudAgentStoryboardState(storyboard, 1, true)
	if next["hasMore"] != false || next["rows"].([]any)[0].(map[string]any)["id"] != "shot-2" {
		t.Fatal("storyboard pagination failed")
	}
	req := agentTestRequest()
	req.PermissionMode, req.ContextScope, req.Budget.MaxGenerationTasks = "auto", nil, 1
	if cloudAgentToolAllowed(req, "generate_media") || cloudAgentToolAllowed(req, "canvas_apply_ops") {
		t.Fatal("canvas writes exposed without context permission")
	}
}

func TestCloudAgentCanvasCreatesTypedNodesAndEdges(t *testing.T) {
	s, _, a := agentMediaFixture(t)
	policy, err := s.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	call := cloudAgentCall{}
	args := map[string]any{"snapshotHash": a.SnapshotHash, "ops": []map[string]any{
		{"type": "add_node", "id": "blank-video", "nodeType": "video", "title": "镜头占位", "content": "生成提示词"},
		{"type": "add_node", "id": "group", "nodeType": "frame", "title": "镜头组"},
		{"type": "connect_nodes", "id": "ref-edge", "fromNodeId": "cat", "toNodeId": "blank-video"},
	}}
	raw, _ := json.Marshal(args)
	call.Function.Arguments = string(raw)
	if _, err = applyCloudAgentCanvas(s.repo, "user", "agent-canvas", call, policy); err != nil {
		t.Fatal(err)
	}
	canvas, _ := s.repo.CanvasProjectForUser("user", "agent-canvas")
	doc, _ := creationDocument(canvas.PayloadJSON)
	nodes, _ := creationObjects(doc["nodes"])
	meta := nodes["blank-video"]["metadata"].(map[string]any)
	if meta["content"] != "" || meta["prompt"] != "生成提示词" || meta["composerContent"] != "生成提示词" || len(creationMaps(doc["connections"])) != 1 {
		t.Fatal("typed nodes/edges missing")
	}
}

func TestCloudAgentCanvasUpdatesExistingVideoDraftThroughCapabilityContract(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	policy, err := s.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	canvas, err := s.repo.CanvasProjectForUser("user", "agent-canvas")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		t.Fatal(err)
	}
	nodes := creationMaps(doc["nodes"])
	nodes = append(nodes, map[string]any{
		"id": "video-1789310237935-mmh3-baby-fullmoon", "type": "video", "title": "旧视频草稿",
		"position": map[string]any{"x": float64(200), "y": float64(80)}, "width": float64(720), "height": float64(405),
		"metadata": map[string]any{
			"content": "", "prompt": "原始已提交提示词", "composerContent": "原始草稿", "status": "error",
			"referenceNodeIds": []any{"cat"}, "referenceIssue": "参考资产尚未准备完成",
		},
	})
	doc["nodes"] = nodes
	rawDocument, _ := json.Marshal(doc)
	if err := db.Model(&model.CanvasProject{}).Where("id = ? AND user_id = ?", canvas.ID, "user").Update("payload_json", string(rawDocument)).Error; err != nil {
		t.Fatal(err)
	}

	call := cloudAgentCall{ID: "update-video-draft"}
	arguments, _ := json.Marshal(map[string]any{
		"snapshotHash": cloudAgentCanvasHash(doc),
		"ops": []map[string]any{{
			"type": "update_node", "id": "video-1789310237935-mmh3-baby-fullmoon",
			"patch": map[string]any{"title": "满月庆祝视频草稿（舒缓呼吸感）", "content": "下一版舒缓视频提示词"},
		}},
	})
	call.Function.Arguments = string(arguments)
	if _, err := applyCloudAgentCanvas(s.repo, "user", canvas.ID, call, policy); err != nil {
		t.Fatal(err)
	}

	updatedCanvas, err := s.repo.CanvasProjectForUser("user", canvas.ID)
	if err != nil {
		t.Fatal(err)
	}
	updatedDocument, err := creationDocument(updatedCanvas.PayloadJSON)
	if err != nil {
		t.Fatal(err)
	}
	updatedNodes, err := creationObjects(updatedDocument["nodes"])
	if err != nil {
		t.Fatal(err)
	}
	updated := updatedNodes["video-1789310237935-mmh3-baby-fullmoon"]
	metadata := updated["metadata"].(map[string]any)
	generationSpec := metadata["generationSpec"].(map[string]any)
	if updated["title"] != "满月庆祝视频草稿（舒缓呼吸感）" || generationSpec["prompt"] != "下一版舒缓视频提示词" {
		t.Fatalf("video draft was not updated: %#v", updated)
	}
	if metadata["prompt"] != "原始已提交提示词" || metadata["status"] != "error" || metadata["referenceIssue"] != "参考资产尚未准备完成" {
		t.Fatalf("video task state or submission snapshot was overwritten: %#v", metadata)
	}
}

func TestCloudAgentMediaDependencyIgnoresNodeMovement(t *testing.T) {
	s, _, args := agentMediaFixture(t)
	canvas, err := s.repo.CanvasProjectForUser("user", "agent-canvas")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := creationDocument(canvas.PayloadJSON)
	if err != nil {
		t.Fatal(err)
	}
	nodeList := append(creationMaps(doc["nodes"]), map[string]any{
		"id": "video-shot-1", "type": "video", "title": "镜头1视频",
		"position": map[string]any{"x": 100.0, "y": 100.0}, "width": 360.0, "height": 640.0,
		"metadata": map[string]any{"status": "idle", "prompt": args.Prompt, "agentDraftRunId": "run-current"},
	})
	normalizedNodes, err := json.Marshal(nodeList)
	if err != nil {
		t.Fatal(err)
	}
	var decodedNodes []any
	if err := json.Unmarshal(normalizedNodes, &decodedNodes); err != nil {
		t.Fatal(err)
	}
	doc["nodes"] = decodedNodes
	args.DraftRunID = "run-current"
	base, err := cloudAgentMediaDependencyHash(doc, args)
	if err != nil {
		t.Fatal(err)
	}
	moved := cloneCreationDocument(doc)
	nodes, err := creationObjects(moved["nodes"])
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"video-shot-1", "cat", "hero", "shot-1"} {
		node := nodes[id]
		position := node["position"].(map[string]any)
		position["x"] = position["x"].(float64) + 240
		position["y"] = position["y"].(float64) + 120
	}
	got, err := cloudAgentMediaDependencyHash(moved, args)
	if err != nil {
		t.Fatal(err)
	}
	if got != base {
		t.Fatalf("moving target or input nodes changed generation dependency: base=%s got=%s", base, got)
	}
}
