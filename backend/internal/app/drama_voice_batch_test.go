package app

import (
	"context"
	"encoding/json"
	"testing"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

func dramaDirectorTestAction(t *testing.T, s *Service, db *gorm.DB, user, project, episode string) productionAction {
	t.Helper()
	if err := db.AutoMigrate(&model.AgentProduction{}, &model.AgentProductionBinding{}); err != nil {
		t.Fatal(err)
	}
	head := &model.AgentProduction{ID: newID(), UserID: user, RootRunID: "director-root", ConversationID: "director-root", Kind: "drama",
		ScopeDigest: "drama-scope", GoalJSON: "{}", WindowJSON: "{}", BudgetLimitMicrocredits: 1000}
	if err := s.repo.CreateAgentProduction(head); err != nil {
		t.Fatal(err)
	}
	state := &cloudAgentRuntime{Request: CloudAgentRequest{Production: &AgentProductionIntent{ID: head.ID, ProjectID: project, Kind: "drama"}}}
	return productionAction{Domain: "drama", UserID: user, RunID: head.RootRunID, StepID: "director", ProjectID: project, ObjectID: episode,
		ProductionID: head.ID, State: state, OperationKey: newID(), Mode: "prepare", Params: json.RawMessage("{}")}
}

func approveDramaDirectorTestAction(t *testing.T, s *Service, a productionAction, quote productionResult) productionAction {
	t.Helper()
	payload := productionPayload{Action: a, Prepared: quote, AuthorizationRevision: 1}
	data, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	a.Mode, a.ApprovalID = "execute", newID()
	a.Binding = &model.AgentProductionBinding{ID: newID(), UserID: a.UserID, RunID: a.RunID, StepID: a.StepID, ProductionID: a.ProductionID,
		ProjectID: a.ProjectID, ObjectID: a.ObjectID, OperationKey: a.OperationKey, Domain: a.Domain, Action: a.Action, ApprovalID: a.ApprovalID,
		ObjectVersion: quote.Version, NativeJobID: quote.NativeJobID, AuthorizedMicrocredits: quote.QuoteMicrocredits,
		InputDigest: productionInputDigest(payload), PayloadJSON: string(data)}
	if err := s.repo.Transaction(func(tx *repository.Repository) error { return reserveProductionAction(tx, a.Binding) }); err != nil {
		t.Fatal(err)
	}
	return a
}

func TestCloudAgentProductionDramaVoiceBatch(t *testing.T) {
	s, db, project, req := dramaVoiceBatchFixture(t)
	a := dramaDirectorTestAction(t, s, db, "user", project, req.EpisodeID)
	a.Mode, a.Action = "read", "voice_list"
	read, err := s.productionDramaVoice(t.Context(), a)
	if err != nil || read.Version == "" || read.Data.(map[string]any)["lineCount"] != 2 {
		t.Fatalf("current dialogue unavailable: %v %+v", err, read)
	}
	foreign := a
	foreign.UserID = "other"
	if _, err := s.productionDramaVoice(t.Context(), foreign); err == nil {
		t.Fatal("foreign episode visible")
	}
	a.Mode, a.Action, a.Version = "prepare", "voice_batch", read.Version
	a.Params = json.RawMessage(`{"channelId":"channel","modelKey":"voice-test","lines":[{"lineId":"other:0","startMs":0}]}`)
	if _, err := s.productionDramaVoice(t.Context(), a); err == nil {
		t.Fatal("unbound line accepted")
	}
	a.Params = json.RawMessage(`{"channelId":"channel","modelKey":"voice-test","lines":[{"lineId":"` + req.Lines[0].LineID + `","startMs":0}]}`)
	quote, err := s.productionDramaVoice(t.Context(), a)
	if err != nil || quote.QuoteMicrocredits != 100 || quote.NativeJobID == "" {
		t.Fatalf("quote: %+v %v", quote, err)
	}
	var count int64
	if err := db.Model(&model.DramaVoiceBatchLine{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("quote published voice lines %d: %v", count, err)
	}
	execute := approveDramaDirectorTestAction(t, s, a, quote)
	rejected := execute
	rejected.Params = json.RawMessage(`{"channelId":"channel","modelKey":"voice-test","lines":[{"lineId":"` + req.Lines[1].LineID + `","startMs":0}]}`)
	if _, err := s.productionDramaVoice(t.Context(), rejected); err == nil {
		t.Fatal("changed approval accepted")
	}
	started, err := s.productionDramaVoice(t.Context(), execute)
	if err != nil || !started.Pending || started.NativeJobID != quote.NativeJobID {
		t.Fatalf("submit: %+v %v", started, err)
	}
	s.tickDramaVoiceBatches(t.Context())
	replayed, err := s.productionDramaVoice(t.Context(), execute)
	if err != nil || replayed.TaskID == "" || replayed.OrderID == "" || !replayed.Pending {
		t.Fatalf("replay: %+v %v", replayed, err)
	}
	s.tickDramaVoiceBatches(t.Context())
	if err := db.Model(&model.BillingOrder{}).Where("task_id = ?", replayed.TaskID).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("duplicate reservations %d: %v", count, err)
	}
	line, err := s.repo.DramaVoiceBatchRows("user", project, quote.NativeJobID)
	if err != nil || len(line) != 1 || line[0].Text != req.Lines[0].Text {
		t.Fatalf("wrong voice source: %+v %v", line, err)
	}
	audio := model.Resource{ID: newID(), UserID: "user", Kind: "audio", MimeType: "audio/mpeg", Size: 20, DurationMs: 750, Status: model.ResourceStatusReady}
	if err := db.Create(&audio).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", replayed.TaskID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"audio":{"resourceId":"` + audio.ID + `"}}`}).Error; err != nil {
		t.Fatal(err)
	}
	s.tickDramaVoiceBatches(t.Context())
	done, err := s.pollProductionDramaVoice(t.Context(), execute)
	if err != nil || done.Pending || done.ReceiptRef != quote.NativeJobID {
		t.Fatalf("poll: %+v %v", done, err)
	}
	a.Action, a.OperationKey = "voice_adopt", newID()
	a.Params = json.RawMessage(`{"batchId":"` + quote.NativeJobID + `","operationId":"` + line[0].OperationID + `","adopted":true}`)
	adopt, err := s.productionDramaVoice(t.Context(), a)
	if err != nil {
		t.Fatal(err)
	}
	adoption := approveDramaDirectorTestAction(t, s, a, adopt)
	applied, err := s.productionDramaVoice(t.Context(), adoption)
	if err != nil || applied.ReceiptRef != audio.ID {
		t.Fatalf("adopt: %+v %v", applied, err)
	}
	ep, err := s.repo.DramaEpisode(project, req.EpisodeID)
	if err != nil || !ep.FinalStale || ep.FinalResourceID != "previous-final" {
		t.Fatalf("lost previous final: %v", err)
	}
	if recovered, err := s.pollProductionDramaVoice(t.Context(), adoption); err != nil || recovered.ReceiptRef != audio.ID {
		t.Fatalf("lost adoption receipt: %+v %v", recovered, err)
	}
	// The second sentence is quoted and approved independently. Cancellation
	// can only withdraw the pending line; it cannot cancel the first order.
	a.Action, a.OperationKey, a.Version = "voice_batch", newID(), ""
	a.Params = json.RawMessage(`{"channelId":"channel","modelKey":"voice-test","lines":[{"lineId":"` + req.Lines[1].LineID + `","startMs":1000}]}`)
	next, err := s.productionDramaVoice(t.Context(), a)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.productionDramaVoice(t.Context(), approveDramaDirectorTestAction(t, s, a, next)); err != nil {
		t.Fatal(err)
	}
	a.Action, a.OperationKey = "voice_cancel", newID()
	a.Params = json.RawMessage(`{"batchId":"` + next.NativeJobID + `"}`)
	stop, err := s.productionDramaVoice(t.Context(), a)
	if err != nil {
		t.Fatal(err)
	}
	cancellation := approveDramaDirectorTestAction(t, s, a, stop)
	if _, err = s.productionDramaVoice(t.Context(), cancellation); err != nil {
		t.Fatal(err)
	}
	if observed, err := s.pollProductionDramaVoice(t.Context(), cancellation); err != nil || observed.ReceiptRef != next.NativeJobID {
		t.Fatalf("cancel: %+v %v", observed, err)
	}
	s.tickDramaVoiceBatches(t.Context())
	if err := db.Model(&model.Task{}).Where("project_id = ?", project).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("bought a cancelled line: %d %v", count, err)
	}
}

func TestDramaVoiceBatchSourceSentenceIsolation(t *testing.T) {
	shot := model.DramaShot{Dialogue: "甲：你来了？！等一等。 乙：我知道。\n旁白：次日。"}
	parts := dramaVoiceSentences(shot, production.NewCastIndex())
	if len(parts) != 4 || parts[0].Text != "你来了？！" || parts[1].Speaker != "甲" || parts[1].Text != "等一等。" ||
		parts[2].Speaker != "乙" || parts[2].Text != "我知道。" || parts[3].Speaker != "旁白" {
		t.Fatalf("dialogue alignment: %+v", parts)
	}
	s, db, project, req := dramaVoiceBatchFixture(t)
	first := req.Lines[0]
	before, err := dramaVoiceSources(s.repo, project, req.EpisodeID)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.DramaShot{}).Where("id = ?", first.ShotID).Update("dialogue", first.Text+"补充一句。").Error; err != nil {
		t.Fatal(err)
	}
	after, err := dramaVoiceSources(s.repo, project, req.EpisodeID, first.ShotID)
	if err != nil || after[first.LineID] == "" || before[first.LineID] != after[first.LineID] || after[first.ShotID+":1"] == "" {
		t.Fatalf("sibling line invalidated: %+v %v", after, err)
	}
}

// 只创建持久任务与真实预占，不启动模型 Worker。结果由本地测试显式写入。
func dramaVoiceBatchFixture(t *testing.T) (*Service, *gorm.DB, string, DramaVoiceBatchRequest) {
	t.Helper()
	s, db, _, _ := creationTestService(t)
	p := model.Project{ID: newID(), UserID: "user", Name: "后台逐句测试", Type: "short-drama", Status: model.ProjectStatusActive}
	ep := model.DramaEpisode{ID: newID(), ProjectID: p.ID, Number: 1, Stage: model.DramaEpisodeDone, Revision: 3, FinalResourceID: "previous-final"}
	rows := []any{
		&p, &ep, &model.DramaProduction{ProjectID: p.ID, UserID: "user", BudgetMicrocredits: 1000, Status: model.DramaStatusRunning,
			Stage: model.DramaStageProduce, SettingsJSON: encodeDramaSettings(DramaSettings{MediaMode: DramaMediaManual, Models: fakeDramaModels})},
		&model.ChannelModel{ID: "voice-model", ChannelID: "channel", ModelKey: "voice-test", Capability: "audio", Protocol: model.ChannelInterfaceOpenAIAudio, BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true},
		&model.ChannelModelPriceTier{ID: "voice-tier", ChannelModelID: "voice-model", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true},
	}
	req := DramaVoiceBatchRequest{OperationID: newID(), EpisodeID: ep.ID, ExpectedRevision: &ep.Revision}
	for n, line := range []string{"第一句。", "另一句。"} {
		id := newID()
		shot := model.DramaShot{ID: newID(), ProjectID: p.ID, EpisodeID: ep.ID, Dialogue: line, Speaker: "旁白", DurationMs: 1000, Position: n}
		rows = append(rows, &shot)
		signature, _ := json.Marshal([]any{line, "voice-test", "", "1", "", "{}", nil})
		start := int64(n * 1000)
		req.Lines = append(req.Lines, DramaVoiceBatchInput{
			LineID: shot.ID + ":0", ShotID: shot.ID, OperationID: id, Model: "voice-test", Text: line, Signature: string(signature), StartMs: &start,
			Task: CreateTaskRequest{
				ProjectID: p.ID, Type: "canvas_audio", Operation: "audio", Prompt: line, Model: "voice-test", IdempotencyKey: id,
				Input: map[string]any{
					"mode": "audio", "prompt": line,
					"config":   map[string]any{"channelId": "channel", "model": "voice-test", "audioMode": "tts"},
					"metadata": map[string]any{"source": "drama-voice", "episodeId": ep.ID, "lineId": shot.ID + ":0", "shotId": shot.ID, "clientOperationId": id},
				},
			},
		})
	}
	for _, row := range rows {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	quote, err := s.EstimateDramaVoiceBatch("user", p.ID, req)
	if err != nil || len(quote.Lines) != 2 || quote.TotalMicrocredits != 200 {
		t.Fatalf("estimate: %+v %v", quote, err)
	}
	req.QuoteRevision, req.MaxMicrocredits = quote.QuoteRevision, &quote.TotalMicrocredits
	return s, db, p.ID, req
}

func TestDramaVoiceBatchRechecksPriceAndCancel(t *testing.T) {
	s, db, project, req := dramaVoiceBatchFixture(t)
	if _, err := s.CreateDramaVoiceBatch("other", project, req); err == nil {
		t.Fatal("foreign user submitted")
	}
	unconfirmed := req
	unconfirmed.MaxMicrocredits = nil
	if _, err := s.CreateDramaVoiceBatch("user", project, unconfirmed); err == nil {
		t.Fatal("no approval")
	}
	view, err := s.CreateDramaVoiceBatch("user", project, req)
	if err != nil || len(view.Lines) != 2 {
		t.Fatalf("batch: %+v %v", view, err)
	}
	if _, err := s.CreateDramaVoiceBatch("user", project, req); err != nil {
		t.Fatal("idempotent confirmation failed", err)
	}
	changed := req
	changed.QuoteRevision = "other"
	if _, err := s.CreateDramaVoiceBatch("user", project, changed); err == nil {
		t.Fatal("changed approval reused")
	}
	work, err := s.repo.DramaVoiceLineWork([]string{"pending"}, 2)
	if err != nil || len(work) != 2 {
		t.Fatalf("work: %v, count=%d", err, len(work))
	}
	if err := db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "voice-tier").Update("unit_price_microcredits", 160).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.dispatchDramaVoiceLine(work[0]); err != nil {
		t.Fatal(err)
	}
	view, err = s.CancelDramaVoiceBatch("user", project, view.Lines[0].BatchID)
	if err != nil || len(view.Lines) != 2 || view.Lines[0].Status != "failed" || view.Lines[1].Status != "cancelled" {
		t.Fatalf("price + cancel: %+v %v", view, err)
	}
	s.tickDramaVoiceBatches(context.Background())
	var count int64
	if err := db.Model(&model.Task{}).Where("project_id = ?", project).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("unapproved tasks: %d %v", count, err)
	}
}

func TestDramaVoiceBatchPersistsAndProtectsManualSelection(t *testing.T) {
	s, db, project, req := dramaVoiceBatchFixture(t)
	if _, err := s.CreateDramaVoiceBatch("user", project, req); err != nil {
		t.Fatal(err)
	}
	// 模拟浏览器已离开，新服务仅凭数据库和同一设置密钥派发；再运行一次不应重复购买。
	resumed := &Service{repo: s.repo, dataDir: s.dataDir, disablePiRuntime: true}
	resumed.tickDramaVoiceBatches(context.Background())
	resumed.tickDramaVoiceBatches(context.Background())
	rows, err := resumed.DramaVoiceBatchList("user", project, req.EpisodeID)
	if err != nil || len(rows.Lines) != 2 {
		t.Fatalf("list: %+v %v", rows, err)
	}
	item := rows.Lines[0]
	if item.Status != "queued" || item.TaskID != item.ID {
		t.Fatalf("not queued: %+v", item)
	}
	count := int64(0)
	if err := db.Model(&model.BillingOrder{}).Where("task_id = ?", item.TaskID).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("reservations: %d %v", count, err)
	}
	res := model.Resource{ID: newID(), UserID: "user", Kind: "audio", MimeType: "audio/mpeg", Size: 30, DurationMs: 800, Status: model.ResourceStatusReady}
	if err := db.Create(&res).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", item.TaskID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"audio":{"resourceId":"` + res.ID + `"}}`}).Error; err != nil {
		t.Fatal(err)
	}
	resumed.tickDramaVoiceBatches(context.Background())
	adopt, previous := true, ""
	choice := DramaVoiceAdoption{ExpectedRevision: req.ExpectedRevision, Adopted: &adopt, PreviousOperationID: &previous, OperationID: item.OperationID}
	if _, err := resumed.AdoptDramaVoiceLine("user", project, item.BatchID, choice); err != nil {
		t.Fatal(err)
	}
	if _, err := resumed.AdoptDramaVoiceLine("user", project, item.BatchID, choice); err == nil {
		t.Fatal("stale version adopted")
	}
	ep, err := resumed.repo.DramaEpisode(project, req.EpisodeID)
	if err != nil || !ep.FinalStale || ep.Revision != *req.ExpectedRevision+1 {
		t.Fatalf("episode not invalidated: %+v %v", ep, err)
	}
	voices, err := dramaRenderVoices(resumed.repo, "user", project, req.EpisodeID)
	if err != nil || len(voices) != 1 || voices[0].Stale || voices[0].ResourceID != res.ID {
		t.Fatalf("adopted voice: %+v %v", voices, err)
	}
	// 换批次号和逐句操作号也不能重购已完成且未过期的原句。
	repeat := req
	repeat.OperationID, repeat.ExpectedRevision = newID(), &ep.Revision
	repeat.Lines = repeat.Lines[:1]
	repeat.Lines[0].OperationID = newID()
	repeat.Lines[0].Task.IdempotencyKey = repeat.Lines[0].OperationID
	repeat.Lines[0].Task.Input["metadata"].(map[string]any)["clientOperationId"] = repeat.Lines[0].OperationID
	quote, err := resumed.EstimateDramaVoiceBatch("user", project, repeat)
	if err != nil {
		t.Fatal(err)
	}
	repeat.QuoteRevision, repeat.MaxMicrocredits = quote.QuoteRevision, &quote.TotalMicrocredits
	if _, err := resumed.CreateDramaVoiceBatch("user", project, repeat); err == nil {
		t.Fatal("repurchased a current take")
	}
	if err := db.Model(&model.DramaShot{}).Where("id = ?", item.ShotID).Update("dialogue", "修改台词").Error; err != nil {
		t.Fatal(err)
	}
	voices, err = dramaRenderVoices(resumed.repo, "user", project, req.EpisodeID)
	if err != nil || len(voices) != 1 || !voices[0].Stale {
		t.Fatalf("edited voice remained valid: %+v %v", voices, err)
	}
}

func TestDramaVoiceBatchRejectsUnrelatedInputs(t *testing.T) {
	s, _, project, req := dramaVoiceBatchFixture(t)
	item := req.Lines[0]
	item.LineID = "foreign:0"
	if _, err := validateDramaVoiceInput(project, req.EpisodeID, item); err == nil {
		t.Fatal("line from a different shot")
	}
	item = req.Lines[0]
	item.Task.Input["replay"] = true
	if _, err := s.EstimateDramaVoiceBatch("user", project, req); err == nil {
		t.Fatal("text replay accepted as audio")
	}
	delete(item.Task.Input, "replay")
	item.Task.Input["config"].(map[string]any)["apiKey"] = "not-a-credential"
	if _, err := s.EstimateDramaVoiceBatch("user", project, req); err == nil {
		t.Fatal("credential persisted")
	}
	if _, err := s.DramaVoiceBatchList("foreign", project, req.EpisodeID); err == nil {
		t.Fatal("foreign batch read")
	}
}

func TestDramaVoiceBatchIsolatesAnEditedLineAndBudgetChange(t *testing.T) {
	s, db, project, req := dramaVoiceBatchFixture(t)
	if _, err := s.CreateDramaVoiceBatch("user", project, req); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.DramaShot{}).Where("id = ?", req.Lines[0].ShotID).Update("dialogue", "手工修改").Error; err != nil {
		t.Fatal(err)
	}
	s.tickDramaVoiceBatches(context.Background())
	view, err := s.DramaVoiceBatchList("user", project, req.EpisodeID)
	if err != nil || len(view.Lines) != 2 || view.Lines[0].Status != "failed" || !view.Lines[0].Stale || view.Lines[1].Status != "queued" {
		t.Fatalf("isolated stale line: %+v %v", view, err)
	}
	// 即使客户端在审批前估出足额，实际派发仍需在锁内比较本次最大扣款。
	s, db, project, req = dramaVoiceBatchFixture(t)
	if _, err := s.CreateDramaVoiceBatch("user", project, req); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.DramaProduction{}).Where("project_id = ?", project).Update("budget_microcredits", 80).Error; err != nil {
		t.Fatal(err)
	}
	s.tickDramaVoiceBatches(context.Background())
	var count int64
	if err := db.Model(&model.Task{}).Where("project_id = ?", project).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("over-budget submissions: %d %v", count, err)
	}
}

func TestDramaVoiceBatchHoldsOnlyAmbiguousUnsentLines(t *testing.T) {
	s, db, project, req := dramaVoiceBatchFixture(t)
	if _, err := s.CreateDramaVoiceBatch("user", project, req); err != nil {
		t.Fatal(err)
	}
	ep, err := s.repo.DramaEpisode(project, req.EpisodeID)
	if err != nil {
		t.Fatal(err)
	}
	shots, err := s.repo.DramaShots(ep.ID)
	if err != nil || len(shots) != 2 {
		t.Fatalf("shots: %v, %v", shots, err)
	}
	// 模拟已有批次在服务重启时遇到旧库的同镜冲突。第二镜已有独立现实标注。
	f := timelineEditFixture{service: s, ep: *ep, shots: shots}
	f.seed(t, 1, 1, "回忆")
	f.seed(t, 1, 3, "现实")
	f.seed(t, 2, 3, "回到现实")
	if _, err := s.EstimateDramaVoiceBatch("user", project, req); err == nil {
		t.Fatal("ambiguous lines must not receive a new quote")
	}
	s.tickDramaVoiceBatches(context.Background())
	s.tickDramaVoiceBatches(context.Background())
	view, err := s.DramaVoiceBatchList("user", project, ep.ID)
	if err != nil || len(view.Lines) != 2 || view.Lines[0].Status != "failed" || view.Lines[0].TaskID != "" || view.Lines[1].Status != "queued" {
		t.Fatalf("wrong scope: %+v %v", view.Lines, err)
	}
	var count int64
	if err := db.Model(&model.Task{}).Where("project_id = ?", project).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("expected only one authorized submission, got %d, %v", count, err)
	}
}
