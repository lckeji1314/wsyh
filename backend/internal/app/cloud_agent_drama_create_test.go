package app

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
)

func TestCloudAgentDramaProjectCreateSplitsGeneratedNovel(t *testing.T) {
	call := cloudAgentStoryboardCall(t, agenttool.DramaProjectCreate, "create-novel", map[string]any{
		"title":        "雷种归来",
		"sourceText":   "第一章 雷种\n少年在雨夜醒来。\n\n第二章 旧账\n他走进城门。",
		"sourceFormat": "novel",
	})
	args, err := parseCloudAgentDramaProjectCreate(call)
	if err != nil {
		t.Fatal(err)
	}
	request := cloudAgentDramaProjectCreateRequest(args, DramaRecommendedSettingsPreset{})
	if len(request.Chapters) != 2 || request.Chapters[0].Title != "第一章 雷种" || request.Chapters[1].Title != "第二章 旧账" {
		t.Fatalf("chapters = %#v", request.Chapters)
	}
	if request.Start || request.Draft == nil || request.Settings.EpisodeMode != DramaEpisodeModeChapter {
		t.Fatalf("request defaults = %#v", request)
	}
}

func TestCloudAgentDramaProjectCreateWritesShortDrama(t *testing.T) {
	service, _, _, _ := creationTestService(t)
	call := cloudAgentStoryboardCall(t, agenttool.DramaProjectCreate, "create-project", map[string]any{
		"title":        "雷种归来",
		"sourceText":   "第一章 雷种\n少年在雨夜醒来。\n\n第二章 旧账\n他走进城门。",
		"sourceFormat": "novel",
	})
	result, err := applyCloudAgentDramaProjectCreate(service.repo, "user", &CloudAgentPageContext{Kind: "workspace", PageID: "newDrama"}, call, service)
	if err != nil {
		t.Fatal(err)
	}
	values := result.(map[string]any)
	projectID, ok := values["projectId"].(string)
	if !ok || projectID == "" {
		t.Fatalf("result = %#v", result)
	}
	summary, err := service.DramaSummary("user", projectID)
	if err != nil {
		t.Fatal(err)
	}
	if summary.Project.Name != "雷种归来" || summary.Project.SourceType != "novel" || summary.Production.ChapterCount != 2 {
		t.Fatalf("summary = %#v", summary)
	}
	if summary.Production.Settings.EpisodeSeconds != 85 || summary.Production.Settings.Storyboard.CameraMotion != 3 {
		t.Fatalf("agent creation missed platform defaults: %+v", summary.Production.Settings)
	}
	if summary.Production.Status != "draft" || summary.Production.HasDraftForm == false {
		t.Fatalf("production = %#v", summary.Production)
	}
	if destination, ok := values["destination"].(CloudAgentPageContext); !ok || destination.ProjectID != projectID || destination.View != "overview" {
		t.Fatalf("destination = %#v", values["destination"])
	}
	if _, err := json.Marshal(result); err != nil {
		t.Fatal(err)
	}
}

func TestCloudAgentDramaProjectCreateIsAvailableFromWorkspaceSurfaces(t *testing.T) {
	for _, pageID := range []string{"newDrama", "home", "projects", "channels", "storage"} {
		req := CloudAgentRequest{PermissionMode: "auto", PageContext: &CloudAgentPageContext{Kind: "workspace", PageID: pageID}}
		allowed := cloudAgentToolAllowed(req, agenttool.DramaProjectCreate)
		if !allowed {
			t.Fatalf("page %s exposed drama project create = %t", pageID, allowed)
		}
	}
	if !cloudAgentToolAllowed(CloudAgentRequest{PermissionMode: "auto", CanvasID: "canvas"}, agenttool.DramaProjectCreate) {
		t.Fatal("canvas-bound agent could not create a drama project")
	}
	readOnly := CloudAgentRequest{PermissionMode: "read_only", PageContext: &CloudAgentPageContext{Kind: "workspace", PageID: "newDrama"}}
	if cloudAgentToolAllowed(readOnly, agenttool.DramaProjectCreate) {
		t.Fatal("read-only new drama page exposed project creation")
	}
}

func TestCloudAgentDramaProjectCreateRejectsDramaPageAtExecution(t *testing.T) {
	service, db, _, _ := creationTestService(t)
	call := cloudAgentStoryboardCall(t, agenttool.DramaProjectCreate, "forged-page", map[string]any{
		"title":        "不应创建",
		"sourceText":   "第一章 正文",
		"sourceFormat": "novel",
	})
	if _, err := applyCloudAgentDramaProjectCreate(service.repo, "user", &CloudAgentPageContext{Kind: "drama", ProjectID: "not-a-workspace"}, call, service); err == nil {
		t.Fatal("drama page was accepted")
	}
	var count int64
	if err := db.Table("projects").Where("user_id = ? AND name = ?", "user", "不应创建").Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("forged page left %d project rows", count)
	}
}

func TestMCPDramaDraftQuoteSelectionAndIdempotency(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	token, err := s.CreateMCPAccessToken("user", MCPAccessTokenInput{Name: "drama-test", Scopes: []string{"drama_read", "drama_write"}, ExpiresInDays: 1})
	if err != nil {
		t.Fatal(err)
	}
	p, err := s.AuthenticateMCPAccessToken(token.Token)
	if err != nil {
		t.Fatal(err)
	}
	const source = "第一章 归来\n下雨了。\n第二章 长夜\n灯亮了。\n第三章 清晨\n雨停了。\n第四章 出发\n一起走。"
	args := map[string]any{"name": "雨后", "sourceText": source, "inputFormat": "novel", "stylePrompt": "水墨",
		"selectedChapters": []int{0, 2, 3}, "chaptersPerEpisode": 2, "budgetMicrocredits": 1500000}
	selection := map[string]any{"channelId": "channel", "model": "text-test"}
	args["settings"] = map[string]any{"models": map[string]any{"text": selection}}
	call := func(name string) (any, error) {
		body, e := json.Marshal(args)
		if e != nil {
			t.Fatal(e)
		}
		return s.MCPCallTool(t.Context(), p, name, body)
	}
	quote, err := call("drama_quote")
	if err != nil {
		t.Fatal(err)
	}
	details := quote.(map[string]any)
	if details["chapterCount"] != 3 || details["estimate"].(DramaEstimate).Episodes != 2 {
		t.Fatalf("quote lost gaps between selected chapters: %#v", details)
	}
	if modelChoice := details["models"].(DramaModels).Text; modelChoice.ChannelID != "channel" || modelChoice.ModelKey != "text-test" {
		t.Fatalf("quote ignored catalog selection: %+v", modelChoice)
	}
	selection["modelKey"] = "other"
	if _, err := call("drama_quote"); err == nil {
		t.Fatal("quote accepted mixed catalog and native model fields")
	}
	delete(selection, "modelKey")
	args["idempotencyKey"] = "drama-create-draft"
	for range 2 {
		if _, err := call("drama_create"); err != nil {
			t.Fatal(err)
		}
	}
	var projects []model.Project
	if err := db.Where("user_id = ?", "user").Find(&projects).Error; err != nil || len(projects) != 1 {
		t.Fatalf("expected one draft project: %d, %v", len(projects), err)
	}
	id := projects[0].ID
	draft, err := s.DramaDraft("user", id)
	if err != nil || draft.Form.SourceText != source || draft.ChapterCount != 4 || len(draft.SelectedChapters) != 3 || draft.SelectedChapters[1] != 2 ||
		draft.Settings.StylePrompt != "水墨" || draft.Settings.MediaMode != DramaMediaManual || draft.Settings.EpisodeSeconds != 85 || draft.BudgetMicrocredits != 1500000 {
		t.Fatalf("draft form/settings were not preserved: %+v, %v", draft, err)
	}
	args["name"] = "changed"
	if _, err := call("drama_create"); err == nil {
		t.Fatal("accepted a different request under the same key")
	}
	args["idempotencyKey"], args["autoStart"], args["maxCredits"] = "drama-request-start", true, 1
	if _, err := call("drama_create"); err == nil {
		t.Fatal("drama_write without generate requested paid creation")
	}
	before, err := mcpDramaSnapshot(s.repo, "user", id)
	if err != nil || before == "" {
		t.Fatal(err)
	}
	if _, err := mcpDramaSnapshot(s.repo, "other", id); err == nil {
		t.Fatal("snapshot was available across accounts")
	}
	if err := db.Model(&model.DramaEpisode{}).Where("project_id = ? AND number = ?", id, 1).Update("title", "新的集名").Error; err != nil {
		t.Fatal(err)
	}
	after, err := mcpDramaSnapshot(s.repo, "user", id)
	if err != nil || before == after {
		t.Fatalf("episode change did not invalidate approval: %v", err)
	}
	// 不依赖更新时间戳或字数发生变化，原文、设置和作业范围必须分别参与校验。
	changed := func(label string) {
		t.Helper()
		next, e := mcpDramaSnapshot(s.repo, "user", id)
		if e != nil || next == after {
			t.Fatalf("%s did not invalidate approval: %v", label, e)
		}
		after = next
	}
	if err := db.Model(&model.ProjectUnit{}).Where("project_id = ? AND position = ?", id, 0).UpdateColumn("source_text", "下雪了。").Error; err != nil {
		t.Fatal(err)
	}
	changed("source text")
	if err := db.Model(&model.DramaProduction{}).Where("project_id = ?", id).UpdateColumn("settings_json", `{"mediaMode":"auto"}`).Error; err != nil {
		t.Fatal(err)
	}
	changed("settings")
	job := model.DramaJob{ID: newID(), ProjectID: id, Kind: model.DramaJobBible, Status: model.DramaJobFailed, PayloadJSON: `{"revision":1}`}
	if err := db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	changed("new failure")
	if err := db.Model(&job).UpdateColumn("payload_json", `{"revision":2}`).Error; err != nil {
		t.Fatal(err)
	}
	changed("retry payload")
}

func TestBridgeDramaRequestsUseEditableDraftAndExactLimit(t *testing.T) {
	for _, body := range []string{`{"maxCredits":0.0000001}`, `{"maxCredits":1.00000000000000001}`, `{"maxCredits":"1"}`, `{"maxCredits":null}`} {
		var create BridgeDramaPayload
		var action BridgeDramaActionRequest
		if json.Unmarshal([]byte(body), &create) == nil || json.Unmarshal([]byte(body), &action) == nil {
			t.Fatalf("accepted inexact or invalid limit %s", body)
		}
	}
	for _, body := range []string{`{"action":"retry","scope":null}`, `{"action":"retry","scope":" "}`, `{"action":"retry","scope":"unknown"}`} {
		var action BridgeDramaActionRequest
		if json.Unmarshal([]byte(body), &action) == nil {
			t.Fatalf("accepted an invalid explicit retry scope %s", body)
		}
	}
	s, userID := newBridgeTestService(t, true)
	dev := pairTestBridgeDevice(t, s, userID)
	var args BridgeDramaPayload
	if err := json.Unmarshal([]byte(`{"name":"夜车","sourceText":"第1集 出发\n站台亮起灯光。\n第2集 抵达\n旅客下车。","inputFormat":"script","stylePrompt":"电影感","autoStart":false,"idempotencyKey":"bridge-drama-draft"}`), &args); err != nil {
		t.Fatal(err)
	}
	if _, err := s.BridgeCreateDrama(t.Context(), dev, args); err != nil {
		t.Fatal(err)
	}
	page, err := s.BridgeListDramas(dev, "draft", 1, 10)
	if err != nil {
		t.Fatal(err)
	}
	rows := page["items"].([]DramaListItem)
	if len(rows) != 1 || rows[0].Project.SourceType != "script" || rows[0].EpisodeCount != 2 || !rows[0].HasDraftForm {
		t.Fatalf("expected editable script draft: %#v", rows)
	}
	id := rows[0].Project.ID
	for _, action := range []string{"start", "retry"} {
		if _, err := s.BridgeDramaAction(t.Context(), dev, id, BridgeDramaActionRequest{Action: action}); err == nil {
			t.Fatalf("%s allowed without a key or credit limit", action)
		}
	}
	if _, err := s.DramaDraft(userID, id); err != nil {
		t.Fatalf("rejected action changed draft: %v", err)
	}
}

func TestMCPDramaAutoStartRequiresWebsiteApproval(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	seedAgentLogicalImageModel(t, s, db)
	token, err := s.CreateMCPAccessToken("user", MCPAccessTokenInput{Name: "drama-approval", Scopes: []string{"drama_read", "drama_write", "generate"}, ExpiresInDays: 1})
	if err != nil {
		t.Fatal(err)
	}
	p, err := s.AuthenticateMCPAccessToken(token.Token)
	if err != nil {
		t.Fatal(err)
	}
	raw := json.RawMessage(`{"name":"清晨","sourceText":"第一章 启程\n小镇醒来。","autoStart":true,"idempotencyKey":"approval-drama-test","maxCredits":0.000123}`)
	if _, err := s.MCPCallTool(t.Context(), p, "drama_create", raw); err != nil {
		t.Fatal(err)
	}
	row, err := s.repo.MCPWorkByKey("user", "mcp", p.TokenID, "approval-drama-test")
	if err != nil || row.Status != "pending" || row.CapMicrocredits != 123 || row.TargetID != "" {
		t.Fatalf("expected pending approval with exact limit: %v, %v", row, err)
	}
	var args map[string]any
	if err := json.Unmarshal(raw, &args); err != nil {
		t.Fatal(err)
	}
	if _, err := s.executeDramaWork(t.Context(), row, args); err == nil {
		t.Fatal("pending approval was allowed to execute")
	}
	var count int64
	for _, table := range []any{&model.Project{}, &model.Task{}, &model.BillingOrder{}} {
		if err := db.Model(table).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("unapproved request created %d %T records: %v", count, table, err)
		}
	}
	if _, err := s.DecideMCPWork(t.Context(), "user", row.ID, "approve", row.Fingerprint, row.AmountMicrocredits, row.CapMicrocredits+1, false); err == nil {
		t.Fatal("website accepted a different credit limit")
	}
	for range 2 {
		if _, err := s.DecideMCPWork(t.Context(), "user", row.ID, "approve", row.Fingerprint, row.AmountMicrocredits, row.CapMicrocredits, false); err != nil {
			t.Fatal(err)
		}
	}
	var productions []model.DramaProduction
	if err := db.Find(&productions).Error; err != nil || len(productions) != 1 || productions[0].Status != model.DramaStatusRunning {
		t.Fatalf("approval did not start exactly one project: %d, %v", len(productions), err)
	}
	stored, err := readStoredDramaSettings(productions[0].SettingsJSON)
	if err != nil || stored.Approval == nil || stored.Approval.ID != row.ID || stored.Approval.Cap != 123 {
		t.Fatalf("approval did not bind the approved limit: %+v, %v", stored.Approval, err)
	}
	id := productions[0].ProjectID
	pause, _ := json.Marshal(map[string]any{"projectId": id, "idempotencyKey": "pause-after-approval"})
	if _, err := s.MCPCallTool(t.Context(), p, "drama_pause", pause); err != nil {
		t.Fatal(err)
	}
	resume, _ := json.Marshal(map[string]any{"projectId": id, "idempotencyKey": "resume-after-pause", "maxCredits": 1})
	if _, err := s.MCPCallTool(t.Context(), p, "drama_start", resume); err != nil {
		t.Fatal(err)
	}
	approval, err := s.repo.MCPWorkByKey("user", "mcp", p.TokenID, "resume-after-pause")
	if err != nil || approval.Status != "pending" {
		t.Fatalf("resume not pending: %v", err)
	}
	paused, err := s.repo.DramaProduction(id)
	if err != nil {
		t.Fatal(err)
	}
	tick := time.Now().UTC()
	paused.LastTickAt = &tick
	if err := s.repo.SaveDramaProductionProgress(paused, paused.Status, false); err != nil {
		t.Fatal(err)
	}
	approvalArgs, err := workArguments(approval)
	if err != nil {
		t.Fatal(err)
	}
	check, err := s.describeDramaWork(t.Context(), "user", "drama_start", approvalArgs)
	if err != nil || check.Fingerprint != approval.Fingerprint {
		t.Fatalf("scheduler heartbeat alone invalidated approval: %v", err)
	}
	if err := db.Model(&model.DramaEpisode{}).Where("project_id = ?", id).Update("title", "修订后的集名").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.DecideMCPWork(t.Context(), "user", approval.ID, "approve", approval.Fingerprint, approval.AmountMicrocredits, approval.CapMicrocredits, false); err == nil {
		t.Fatal("approved a stale project")
	}
	if current, err := s.repo.DramaProduction(id); err != nil || current.Status != model.DramaStatusPaused {
		t.Fatalf("stale approval resumed production: %v", err)
	}
}

func TestMCPDramaDisabledBillingBlocksOnlyPaidWork(t *testing.T) {
	s, _, _, _ := creationTestService(t)
	features := defaultFeatureAvailability()
	features.CreditsEnabled = false
	saveAdmissionFeatures(t, s, features)
	args := map[string]any{"name": "清晨", "sourceText": "小镇醒来。"}
	quote, err := s.externalDramaQuote("user", args)
	if err != nil {
		t.Fatal(err)
	}
	view := quote.(map[string]any)
	if view["creditsEnabled"] != false || view["estimate"].(DramaEstimate).Priced {
		t.Fatalf("disabled billing returned a payable estimate: %+v", view)
	}
	draft, err := s.planExternalDramaCreation("user", args)
	if err != nil {
		t.Fatal(err)
	}
	result, err := s.CreateDrama("user", *draft.request)
	if err != nil {
		t.Fatal(err)
	}
	id := result.Project.ID
	if spec, err := s.describeDramaWork(t.Context(), "user", "drama_pause", map[string]any{"projectId": id}); err != nil || !spec.Direct {
		t.Fatalf("disabled billing prevented pause: %v", err)
	}
	for tool, fields := range map[string]map[string]any{
		"drama_create": {"name": "清晨二", "sourceText": "小镇醒来。", "start": true, "maxCredits": 1},
		"drama_start":  {"projectId": id, "maxCredits": 1},
		"drama_retry":  {"projectId": id, "scope": "all", "maxCredits": 1},
	} {
		if _, err := s.describeDramaWork(t.Context(), "user", tool, fields); err == nil || !strings.Contains(err.Error(), "未启用积分计费") {
			t.Fatalf("%s should explain the disabled billing requirement: %v", tool, err)
		}
	}
}
