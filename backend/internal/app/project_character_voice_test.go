package app

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func approvePersonaTest(t *testing.T, s *Service, a productionAction, quote productionResult) productionAction {
	t.Helper()
	p := productionPayload{Action: a, Prepared: quote, AuthorizationRevision: 1}
	body, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	a.Binding = &model.AgentProductionBinding{ID: "approved-" + a.StepID, UserID: a.UserID, ProductionID: a.ProductionID, RunID: a.RunID, OperationKey: a.OperationKey, ApprovalID: "approve-" + a.StepID, StepID: a.StepID, Domain: a.Domain, Action: a.Action, NativeJobID: quote.NativeJobID, InputDigest: productionInputDigest(p), ObjectID: a.ObjectID, ProjectID: a.ProjectID, ObjectVersion: quote.Version, PayloadJSON: string(body), AuthorizedMicrocredits: quote.QuoteMicrocredits}
	a.ApprovalID, a.Mode = a.Binding.ApprovalID, "execute"
	if err = s.repo.Transaction(func(tx *repository.Repository) error { return reserveProductionAction(tx, a.Binding) }); err != nil {
		t.Fatal(err)
	}
	return a
}

func TestAgentProductionPersonaSpeech(t *testing.T) {
	s, db, head := budgetProductionFixture(t, 1000)
	for _, item := range []any{
		&model.ChannelModel{ID: "voice-model", ChannelID: "channel", ModelKey: "voice-test", Capability: "audio", Protocol: model.ChannelInterfaceOpenAIAudio, BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true},
		&model.ChannelModelPriceTier{ID: "voice-tier", ChannelModelID: "voice-model", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true},
	} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	person, err := s.SaveCreativeRecord("user", "", CreativeRecordInput{Kind: "persona", Name: "小美", Data: json.RawMessage(`{"source":"authorized","consent":true,"voiceModel":"channel::voice-test","presetVoice":"alloy","voiceLocked":true,"outfits":[]}`)})
	if err != nil {
		t.Fatal(err)
	}
	req := CloudAgentRequest{ProfessionalSources: []AgentMemorySource{{Type: "persona", ID: person.ID}}}
	if err = s.validateAgentProfessionalSources("user", &req); err != nil {
		t.Fatal(err)
	}
	i := 0
	a := productionAction{Mode: "read", UserID: "user", Domain: "persona", Action: "voice", State: &cloudAgentRuntime{Request: req}, SourceIndex: &i, ProductionID: head.ID, StepID: "speech", RunID: head.RootRunID, OperationKey: "speech-first"}
	read, err := s.productionPersona(t.Context(), a)
	if err != nil || read.Data.(map[string]any)["available"] != true {
		t.Fatalf("voice read: %+v, %v", read, err)
	}
	a.Action, a.Mode, a.Params = "speech", "prepare", json.RawMessage(`{"text":"请看瓶身设计。"}`)
	quote, err := s.productionPersona(t.Context(), a)
	if err != nil || quote.QuoteMicrocredits != 100 {
		t.Fatalf("voice quote: %+v %v", quote, err)
	}
	a = approvePersonaTest(t, s, a, quote)
	for range 2 {
		accepted, err := s.productionPersona(t.Context(), a)
		if err != nil || accepted.TaskID != quote.NativeJobID || !accepted.Pending || accepted.OrderID == "" {
			t.Fatalf("voice receipt: %+v %v", accepted, err)
		}
	}
	var count int64
	if err := db.Model(&model.BillingOrder{}).Where("task_id = ?", quote.NativeJobID).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("wrong order count: %d %v", count, err)
	}
}

func TestAgentProductionPersonaSeries(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	s.legacyCloudAgentRootTask = false
	if err := db.AutoMigrate(&model.AgentProduction{}, &model.AgentProductionBinding{}, &model.VideoSeries{}, &model.VideoSeriesResource{}); err != nil {
		t.Fatal(err)
	}
	actor, err := s.SaveCreativeRecord("user", "", CreativeRecordInput{Kind: "persona", Name: "林一", Data: json.RawMessage(`{"source":"authorized","consent":true,"imageResourceId":"ref-one","outfits":[{"id":"look","name":"雨衣","imageResourceId":"ref-one"}]}`)})
	if err != nil {
		t.Fatal(err)
	}
	req := agentTestRequest()
	req.PermissionMode = "request_approval"
	req.ProfessionalSources = []AgentMemorySource{{Type: "persona", ID: actor.ID, SubID: "look"}}
	root, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	_, st := agentInterjectionState(t, s, root.ID)
	index := 0
	head := &model.AgentProduction{ID: "prod-actor", UserID: "user", RootRunID: root.ID, ConversationID: root.ID, Kind: "test", ScopeDigest: "scope", GoalJSON: "{}", WindowJSON: "{}", BudgetLimitMicrocredits: 10000}
	if err := s.repo.CreateAgentProduction(head); err != nil {
		t.Fatal(err)
	}
	params := productionPersonaParams{Plan: &VideoSeriesPlan{
		Source: "digital-human", Title: "雨衣展示", Mode: "independent", Model: "seedance-test", ChannelID: "channel", Ratio: "9:16", PersonaID: actor.ID, PersonaVersion: actor.Version, TotalSeconds: 12, Merge: true,
		Parts: []VideoSeriesPart{{Prompt: "展示衣领上的雨滴", Seconds: 12, UseMs: 12000, References: []VideoSeriesReference{{Kind: "image", ResourceID: "ref-one"}}}},
	}}
	raw, err := json.Marshal(params)
	if err != nil {
		t.Fatal(err)
	}
	a := productionAction{Domain: "persona", Action: "series", StepID: "clip-1", SourceIndex: &index, Params: raw, Mode: "prepare", UserID: "user", RunID: root.ID, ProductionID: head.ID, OperationKey: "direct-1", State: &st}
	quote, err := s.productionPersona(t.Context(), a)
	if err != nil || quote.NativeJobID == "" || quote.QuoteMicrocredits <= 0 {
		t.Fatalf("quote=%+v err=%v", quote, err)
	}
	again, err := s.productionPersona(t.Context(), a)
	if err != nil || again.Version != quote.Version || again.NativeJobID != quote.NativeJobID {
		t.Fatalf("non-deterministic quote: %v", err)
	}
	var count int64
	if err := db.Model(&model.VideoSeries{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("quote submitted native job %d: %v", count, err)
	}
	invalid := a
	invalid.Mode = "execute"
	if _, err := s.productionPersona(t.Context(), invalid); err == nil {
		t.Fatal("accepted missing approval")
	}
	invalid = a
	invalid.UserID = "other"
	if _, err := s.productionPersona(t.Context(), invalid); err == nil {
		t.Fatal("cross-user quote")
	}
	a = approvePersonaTest(t, s, a, quote)
	for range 2 {
		started, err := s.productionPersona(t.Context(), a)
		if err != nil || !started.Pending || started.NativeJobID != quote.NativeJobID {
			t.Fatalf("submit or replay %+v %v", started, err)
		}
	}
	row, err := s.repo.VideoSeries("user", quote.NativeJobID)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(head).Update("pause_requested", true).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.tickVideoSeries(row); err != nil {
		t.Fatal(err)
	}
	paused, err := s.GetVideoSeries("user", row.ID)
	if err != nil || paused.Status != "running" || paused.State.Parts[0].TaskID != "" {
		t.Fatalf("pause invalidated the series or submitted a task: %+v %v", paused, err)
	}
	if err := db.Model(head).Update("pause_requested", false).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(row).Update("lease_until", time.Now().UTC().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	row, err = s.repo.VideoSeries("user", row.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.tickVideoSeries(row); err != nil {
		t.Fatal(err)
	}
	view, err := s.GetVideoSeries("user", row.ID)
	if err != nil {
		t.Fatal(err)
	}
	if view.Status != "running" || view.State.Parts[0].TaskID == "" {
		t.Fatalf("no dispatch: %s / %s", view.Status, view.State.Error)
	}
	task, order, err := s.repo.TaskWithBillingForUser("user", view.State.Parts[0].TaskID)
	if err != nil || order == nil || task.BillingOrderID != order.ID || order.AmountMicrocredits != quote.QuoteMicrocredits {
		t.Fatalf("wrong series billing: %v", err)
	}
	if err := db.Model(&model.VideoSeries{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("duplicated native jobs: %d, %v", count, err)
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "ref-one").Update("ETag", "changed").Error; err != nil {
		t.Fatal(err)
	}
	a.Mode = "prepare"
	if _, err := s.productionPersona(t.Context(), a); err == nil {
		t.Fatal("stale portrait accepted")
	}
}

func TestAgentProductionPersonaBoundInputs(t *testing.T) {
	index := 0
	a := productionAction{UserID: "user", State: &cloudAgentRuntime{}, Mode: "prepare", Domain: "persona", Action: "series", SourceIndex: &index}
	for _, raw := range []string{`{"plan":{"narration":{"consent":true}}}`, `{"consent":true,"plan":{}}`, `{"plan":{"baseResourceId":"unbound"}}`} {
		a.Params = json.RawMessage(raw)
		if _, err := parseProductionPersona(a); err == nil {
			t.Errorf("untrusted source accepted: %s", raw)
		}
	}
	refs := productionSeriesSources{actor: &professionalBinding{source: AgentMemorySource{ID: "actor", ResourceID: "portrait"}, version: "2"}, product: &professionalBinding{source: AgentMemorySource{ID: "product", ResourceID: "shampoo"}}}
	p := VideoSeriesPlan{ProjectID: "product", Source: "ecommerce", PersonaID: "actor", PersonaVersion: 2, Parts: []VideoSeriesPart{{References: []VideoSeriesReference{{Kind: "image", ResourceID: "portrait"}, {Kind: "image", ResourceID: "shampoo"}}}}}
	if err := refs.checkPlan(&p, false); err != nil {
		t.Fatal(err)
	}
	p.Parts[0].References[1].ResourceID = "wrong-sku"
	if err := refs.checkPlan(&p, false); err == nil {
		t.Fatal("a different SKU was accepted")
	}
	p.Parts[0].References[1].ResourceID = "shampoo"
	p.PersonaVersion = 1
	if err := refs.checkPlan(&p, false); err == nil {
		t.Fatal("stale actor was accepted")
	}
}

func TestIsSupportedVoiceSampleMimeType(t *testing.T) {
	for _, mime := range []string{
		"audio/mpeg", "audio/mp3", "audio/x-mpeg", " AUDIO/MPEG ",
		"audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave", "audio/x-pn-wav",
		"audio/mp4", "audio/x-m4a", "audio/m4a", "audio/aac", "audio/aacp",
		"audio/flac", "audio/x-flac", "audio/ogg", "application/ogg", "audio/opus", "audio/webm",
		"audio/ogg; codecs=opus", "audio/webm;codecs=opus",
	} {
		if !isSupportedVoiceSampleMimeType(mime) {
			t.Fatalf("isSupportedVoiceSampleMimeType(%q) = false, want true", mime)
		}
	}
	for _, mime := range []string{"audio/aiff", "audio/amr", "audio/x-ms-wma", "video/mp4", "application/octet-stream", ""} {
		if isSupportedVoiceSampleMimeType(mime) {
			t.Fatalf("isSupportedVoiceSampleMimeType(%q) = true, want false", mime)
		}
	}
}

func TestBindProjectCharacterVoiceWithSampleResource(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+newID()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(
		&model.Project{}, &model.Asset{}, &model.AssetVersion{}, &model.AssetRepresentation{}, &model.ProjectAssetLink{},
		&model.CharacterVoiceBinding{}, &model.VoiceProfile{}, &model.Resource{}, &model.Shot{}, &model.ShotAssetReference{},
	); err != nil {
		t.Fatal(err)
	}

	now := time.Now()
	project := model.Project{ID: "project-voice", UserID: "user-voice", Name: "声音绑定测试", Status: model.ProjectStatusActive, Revision: 1, CreatedAt: now, UpdatedAt: now}
	asset := model.Asset{ID: "character-voice", UserID: project.UserID, Kind: "entity", Category: model.AssetCategoryCharacter, Status: model.AssetVersionStatusConfirmed, PrimaryVersionID: "character-voice-v1", Title: "张振天"}
	asset.PayloadJSON = `{"id":"character-voice","kind":"entity","category":"character","status":"confirmed","primaryVersionId":"character-voice-v1","title":"张振天","data":{"definition":{}}}`
	version := model.AssetVersion{ID: asset.PrimaryVersionID, AssetID: asset.ID, Version: 1, Status: model.AssetVersionStatusConfirmed, DefinitionJSON: `{}`,
		CreatedAt: now, UpdatedAt: now}
	link := model.ProjectAssetLink{ID: "project-character-voice-link", ProjectID: project.ID, AssetID: asset.ID, CreatedAt: now}
	resource := model.Resource{ID: "voice-sample", UserID: project.UserID, Kind: "audio", Status: model.ResourceStatusReady, MimeType: "audio/wav", ObjectKey: "voice-sample.wav", CreatedAt: now, UpdatedAt: now}
	for _, value := range []any{&project, &asset, &version, &link, &resource} {
		if err := db.Create(value).Error; err != nil {
			t.Fatal(err)
		}
	}

	result, err := (&Service{repo: repository.New(db)}).BindProjectCharacterVoice(project.UserID, project.ID, asset.ID, BindCharacterVoiceRequest{SampleResourceID: resource.ID, VoiceName: "张振天原声"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Character.Voice == nil || result.Character.Voice.Profile.SampleResourceID != resource.ID {
		t.Fatalf("voice binding = %+v, want sample resource %q", result.Character, resource.ID)
	}
}

func TestMCPPersonaConsentAndVersion(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+newID()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sql, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sql.Close() })
	if err := db.AutoMigrate(&model.Resource{}, &model.CreativeRecord{}, &model.CreativeRevision{}); err != nil {
		t.Fatal(err)
	}
	svc := &Service{repo: repository.New(db)}
	const owner = "persona-owner"
	for _, r := range []model.Resource{
		{ID: "look", UserID: owner, Kind: "image", Status: model.ResourceStatusReady},
		{ID: "motion", UserID: owner, Kind: "video", Status: model.ResourceStatusReady},
		{ID: "voice", UserID: owner, Kind: "audio", DurationMs: 5001, Status: model.ResourceStatusReady},
		{ID: "foreign", UserID: "other", Kind: "audio", Status: model.ResourceStatusReady},
	} {
		if err := db.Create(&r).Error; err != nil {
			t.Fatal(err)
		}
	}
	profile := map[string]any{
		"outfits":         []any{map[string]any{"name": "雨衣", "imageResourceId": "look"}},
		"imageResourceId": "look", "motionResourceId": "motion", "sampleResourceId": "voice", "speed": 1.25,
	}
	args := map[string]any{"name": "林一", "profile": profile}
	spec, err := svc.describePersonaWork(t.Context(), owner, "persona_save", args)
	if err != nil || !spec.PersonConsent || spec.Direct {
		t.Fatalf("missing confirmation: %+v, %v", spec, err)
	}
	again, err := svc.describePersonaWork(t.Context(), owner, "persona_save", args)
	if err != nil || spec.Fingerprint == "" || spec.Fingerprint != again.Fingerprint {
		t.Fatalf("unstable approval: %v", err)
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "look").Update("size", 1024).Error; err != nil {
		t.Fatal(err)
	}
	changed, err := svc.describePersonaWork(t.Context(), owner, "persona_save", args)
	if err != nil || changed.Fingerprint == spec.Fingerprint {
		t.Fatalf("approval ignored changed image: %v", err)
	}
	pending := &model.MCPWorkAction{UserID: owner, ToolName: "persona_save", Status: "pending", Fingerprint: spec.Fingerprint}
	if _, err := svc.executePersonaWork(t.Context(), pending, args); err == nil {
		t.Fatal("pending work executed")
	}
	for key, value := range map[string]any{"consent": true, "audioConsent": true, "motionResourceId": "voice", "sampleResourceId": "foreign", "imageResourceId": "missing"} {
		old := profile[key]
		profile[key] = value
		if _, err := svc.describePersonaWork(t.Context(), owner, "persona_save", args); err == nil {
			t.Fatalf("invalid %s accepted", key)
		}
		if old == nil {
			delete(profile, key)
		} else {
			profile[key] = old
		}
	}
	person, err := svc.mcpPersonaDraft(t.Context(), owner, "persona_save", args)
	if err != nil || person.Consent || person.Speed != "1.25" {
		t.Fatalf("unexpected draft: %+v, %v", person, err)
	}
	// 模拟已在网页确认并保存的第二版，不能用旧版本或其他账号发起新制作。
	person.Consent = true
	raw, err := json.Marshal(person.mcpPersonaData)
	if err != nil {
		t.Fatal(err)
	}
	row := model.CreativeRecord{ID: "person", UserID: owner, Kind: "persona", Version: 2}
	revision := model.CreativeRevision{RecordID: row.ID, UserID: owner, Name: person.Name, Version: 2, DataJSON: string(raw)}
	if err := db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&revision).Error; err != nil {
		t.Fatal(err)
	}
	ref := map[string]any{"personaId": row.ID, "version": float64(2)}
	got, err := svc.mcpPersonaCurrent(t.Context(), owner, ref)
	if err != nil || got.ImageID != "look" || got.Version != 2 {
		t.Fatalf("read persona: %+v, %v", got, err)
	}
	if _, err := svc.mcpPersonaCurrent(t.Context(), "other", ref); err == nil {
		t.Fatal("foreign persona visible")
	}
	ref["version"] = float64(1)
	if _, err := svc.mcpPersonaCurrent(t.Context(), owner, ref); err == nil {
		t.Fatal("stale version accepted")
	}

	plan := &mcpPersonaPlan{Person: got, Format: "drive", Model: "channel::video"}
	video := &VideoCapabilityConfig{References: VideoReferenceConfig{MaxAudios: 1}, Duration: VideoDurationConfig{Selection: "enum", Values: []int{10, 5, 8}}}
	drive := map[string]any{"tracks": []any{map[string]any{"audioResourceId": "voice"}}}
	if err := svc.mcpPersonaDrive(t.Context(), owner, plan, video, drive); err != nil {
		t.Fatal(err)
	}
	if len(plan.Segments) != 1 || plan.Segments[0].RequestedSeconds != "8" || plan.AudioConsent {
		t.Fatalf("incorrect drive preview: %+v", plan)
	}
	input, err := plan.record()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := creativeResourceIDs(input); err != nil {
		t.Fatal(err)
	}
	var snapshot mcpPersonaPlan
	if json.Unmarshal(input.Data, &snapshot) != nil || !snapshot.AudioConsent || snapshot.Person.Version != 2 || len(snapshot.Segments) != 1 || snapshot.Segments[0].AudioID != "voice" {
		t.Fatal("wrong performance snapshot")
	}
}

func TestMCPPersonaCharacterAndVoiceSelection(t *testing.T) {
	person := mcpPersona{}
	person.importCharacter(CharacterAssetSummary{Asset: ProjectAssetSummary{ID: "actor", Title: "小晴"}, Character: CharacterCardSummary{
		VersionID: "v2", Definition: map[string]any{"role": "侦探", "outfits": []any{
			map[string]any{"resourceId": "not-in-version", "name": "旧版"},
			map[string]any{"resourceId": "portrait", "name": "外套", "clothing": "白色"},
		}},
		Representations: []CharacterRepresentationSummary{{ResourceID: "portrait", MediaType: "image", Role: "primary"}},
		Voice:           &CharacterVoiceSummary{Profile: VoiceProfileSummary{Language: "普通话", SampleResourceID: "sample"}, Instructions: "轻声"},
	}})
	if person.CharacterVersionID != "v2" || person.SampleID != "sample" || person.VoiceID != "" || person.Consent || !person.requiresConsent() || len(person.Outfits) != 1 || person.ImageID != "portrait" {
		t.Fatalf("wrong imported profile: %+v", person)
	}
	view := mcpPersonaVoiceView{Model: "speech", Managed: true, System: map[string]string{"preset": "预设"}, Profiles: []mcpPersonaVoice{{ID: "profile:mine"}}}
	person.VoiceModel, person.VoiceID = view.Model, "profile:mine"
	if err := view.check(person); err != nil {
		t.Fatal(err)
	}
	view.Profiles = nil
	person.PresetVoice = "preset"
	if err := view.check(person); err == nil {
		t.Fatal("missing profile silently replaced")
	}
	person.VoiceID, person.PresetVoice = "", "retired"
	if err := view.check(person); err == nil {
		t.Fatal("retired preset silently replaced")
	}
	person.PresetVoice, person.VoiceModel = "preset", "old-model"
	if err := view.check(person); err == nil {
		t.Fatal("stale voice model accepted")
	}
	person.VoiceModel, person.VoiceID, person.PresetVoice = view.Model, "manual-123", ""
	if err := view.check(person); err == nil {
		t.Fatal("managed channel accepted an arbitrary voice")
	}
	view.Managed = false
	if err := view.check(person); err != nil {
		t.Fatal(err)
	}
}

func TestMCPPersonaSegmentsAndFormats(t *testing.T) {
	p := mcpPersonaPlan{Format: "speak", Seconds: "2", Person: mcpPersona{Name: "小晴"}}
	if err := p.split("你好，今天出发。归来再会。\n\n第三段", true); err != nil {
		t.Fatal(err)
	}
	if len(p.Segments) != 3 || p.Segments[0].Text != "你好，今天出发。" || p.Segments[2].Text != "第三段" {
		t.Fatalf("unexpected speech segments: %+v", p.Segments)
	}
	for format, want := range map[string]string{"image": "单人定妆照", "act": "结束自然停稳", "silent": "无对白", "speak": "台词：原句", "drive": "不添加台词", "audio": "原句"} {
		p.Format = format
		prompt := p.brief("原句")
		if !strings.Contains(prompt, want) || (format == "audio" && prompt != "原句") || (format == "drive" && strings.Contains(prompt, "原句")) {
			t.Errorf("%s: %s", format, prompt)
		}
	}
	span := VideoDurationConfig{Selection: "range", Min: 3, Max: 10, Step: 2}
	for ms, want := range map[int64]int{1: 3, 3000: 3, 3001: 5, 9000: 9, 9001: 0} {
		if got := mcpPersonaDriveSeconds(span, ms); got != want {
			t.Errorf("%d ms got %d, want %d", ms, got, want)
		}
	}
}

func narrationTestJSON(t *testing.T, value any) string {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// 模拟用户在另一窗口撤回了刚完成核价的源计划，旧窗口不得再写入派生报价。
func TestNarrationRetakeRejectsWithdrawalBeforeSave(t *testing.T) {
	s, db := newNarrationTestService(t)
	const user = "narration-user"
	p := narrationTestPlan(5, 5)
	bindNarrationTestMaster(t, s, user, p)
	state := VideoSeriesState{Parts: []VideoSeriesPartState{{Status: "done", TaskID: "original"}}}
	source := &model.VideoSeries{ID: newID(), UserID: user, Source: p.Source, Version: 1, Status: "done",
		PlanJSON: narrationTestJSON(t, p), StateJSON: narrationTestJSON(t, state)}
	if err := s.repo.CreateVideoSeries(source); err != nil {
		t.Fatal(err)
	}
	quote := *source
	quote.ID, quote.Status = newID(), "quoted"
	quote.StateJSON = narrationTestJSON(t, VideoSeriesState{Parts: []VideoSeriesPartState{{Status: "waiting"}}})
	after, err := s.ControlVideoSeries(user, source.ID, "revoke", source.Version)
	if err != nil || !after.State.ConsentWithdrawn || after.Version == source.Version {
		t.Fatalf("revoke: %+v, %v", after, err)
	}
	for _, version := range []int64{source.Version, after.Version} {
		if err := s.createNarrationRetakeQuote(source.ID, version, &quote); err == nil {
			t.Fatalf("retake accepted after withdrawal, version %d", version)
		}
	}
	var count int64
	if err := db.Model(&model.VideoSeries{}).Where("user_id = ?", user).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("expected only the source, got %d rows: %v", count, err)
	}
}

// 同一份排队任务在 worker 领取、取得渠道槽位、发起新请求时均需有效授权。
// 不使用真实网络，也不依靠等待调度 tick 模拟过期。
func TestNarrationDispatchAfterPause(t *testing.T) {
	requireFFmpegTools(t)
	s, db := newNarrationTestService(t)
	const user = "narration-user"
	if err := db.Create(&model.User{ID: user, Username: user, Status: model.UserStatusActive}).Error; err != nil {
		t.Fatal(err)
	}
	for _, action := range []string{"expire", "revoke"} {
		t.Run(action, func(t *testing.T) {
			p := narrationTestPlan(5, 5)
			p.Narration.ValidUntil = time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
			bindNarrationTestMaster(t, s, user, p)
			row := &model.VideoSeries{ID: newID(), UserID: user, Source: p.Source, Version: 1, Status: "running", PlanJSON: narrationTestJSON(t, p)}
			task := model.Task{ID: newID(), UserID: user, Type: "canvas_video", Model: p.Model, Status: model.TaskStatusQueued, ApprovalID: narrationTaskPrefix + row.ID}
			if err := db.Create(&task).Error; err != nil {
				t.Fatal(err)
			}
			row.StateJSON = narrationTestJSON(t, VideoSeriesState{BatchEnds: []int{1}, Parts: []VideoSeriesPartState{{
				Status: "running", TaskID: task.ID, ModelBinding: videoSeriesBinding(&task, nil),
			}}})
			if err := s.repo.CreateVideoSeries(row); err != nil {
				t.Fatal(err)
			}
			paused, err := s.ControlVideoSeries(user, row.ID, "pause", row.Version)
			if err != nil || paused.Status != "paused" {
				t.Fatalf("pause: %v, %v", paused, err)
			}
			if err := s.authorizeNarrationDispatch(&task); err != nil {
				t.Fatalf("paused but still authorized: %v", err)
			}
			req, err := http.NewRequestWithContext(s.withNarrationDispatch(t.Context(), &task), http.MethodPost, "https://example.invalid/create", nil)
			if err != nil {
				t.Fatal(err)
			}
			if err := checkNarrationOutbound(req, "upload"); err != nil {
				t.Fatalf("authorized upload: %v", err)
			}
			if action == "expire" {
				// 只回拨截止时间并同步绑定，确保拒绝原因不是媒体指纹不匹配。
				p.Narration.ValidUntil = time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
				p.Narration.Binding, err = s.narrationBinding(user, p)
				if err != nil {
					t.Fatal(err)
				}
				if err = db.Model(row).Update("plan_json", narrationTestJSON(t, p)).Error; err != nil {
					t.Fatal(err)
				}
			} else {
				view, err := s.ControlVideoSeries(user, row.ID, "revoke", paused.Version)
				if err != nil || !view.State.ConsentWithdrawn {
					t.Fatalf("revoke: %v, %v", view, err)
				}
				if _, err := s.ControlVideoSeries(user, row.ID, "requote", view.Version); err == nil {
					t.Fatal("withdrawn plan was repriced")
				}
			}
			if s.authorizeNarrationDispatch(&task) == nil {
				t.Fatal("worker accepted an unauthorized queued task")
			}
			for _, kind := range []string{"upload", "create"} {
				if err := checkNarrationOutbound(req, kind); err == nil {
					t.Fatalf("external %s allowed after %s", kind, action)
				}
			}
			if err := checkNarrationOutbound(req, "poll"); err != nil {
				t.Fatalf("receipt reconciliation must remain possible: %v", err)
			}
		})
	}
}

func TestNarrationRetryRequiresConfirmedFailureAndFullRefund(t *testing.T) {
	s, db := newNarrationTestService(t)
	const user = "narration-user"
	p := narrationTestPlan(10, 5)
	bindNarrationTestMaster(t, s, user, p)
	row := &model.VideoSeries{ID: newID(), UserID: user, Source: p.Source, Version: 1, Status: "failed", PlanJSON: narrationTestJSON(t, p)}
	task := model.Task{ID: newID(), UserID: user, Type: "canvas_video", Status: model.TaskStatusFailed,
		ApprovalID: narrationTaskPrefix + row.ID, ProviderRequestID: "remote", BillingOrderID: newID(), AuthorizedChargeMicrocredits: 5}
	order := model.BillingOrder{ID: task.BillingOrderID, UserID: user, TaskID: task.ID, IdempotencyKey: newID(),
		ProviderRequestID: task.ProviderRequestID, Capability: "video", ChannelID: p.ChannelID, Status: model.BillingStatusRefunded,
		AmountMicrocredits: 5, ReservedAmountMicrocredits: 5, RefundedAmountMicrocredits: 5}
	log := model.ApiCallLog{ID: newID(), UserID: user, TaskID: task.ID, ChannelID: order.ChannelID, BillingOrderID: order.ID,
		Source: "backend-task", Capability: "video", RequestKind: "create", Method: http.MethodPost, StatusCode: 200,
		Status: model.ApiCallStatusFailed, ProviderRequestID: task.ProviderRequestID, ProviderStatus: "failed", PollCount: 1}
	for _, item := range []any{&task, &order, &log} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	state := VideoSeriesState{Parts: []VideoSeriesPartState{{Status: "done", TaskID: "retained"}, {Status: "failed", TaskID: task.ID}}}
	row.StateJSON = narrationTestJSON(t, state)
	if err := s.repo.CreateVideoSeries(row); err != nil {
		t.Fatal(err)
	}
	check := func(label string, allow bool) {
		t.Helper()
		ok, err := s.seriesPartRetryable(row, &task)
		if err != nil || ok != allow {
			t.Fatalf("%s: retryable=%v, err=%v", label, ok, err)
		}
	}
	check("confirmed failure with refund", true)
	for _, status := range []string{"processing", "succeeded", "unknown"} {
		if err := db.Model(&log).Update("provider_status", status).Error; err != nil {
			t.Fatal(err)
		}
		check(status, false)
	}
	if err := db.Model(&log).Update("provider_status", "failed").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&order).Update("refunded_amount_microcredits", 4).Error; err != nil {
		t.Fatal(err)
	}
	check("partial refund", false)
	if err := db.Model(&order).Update("refunded_amount_microcredits", 5).Error; err != nil {
		t.Fatal(err)
	}
	task.MediaRecoveryJSON = "{}"
	check("recoverable media", false)
	task.MediaRecoveryJSON = ""
	task.ProviderRequestID = "different"
	check("wrong receipt", false)
	task.ProviderRequestID = log.ProviderRequestID
	if _, err := s.RetryTask(user, task.ID); err == nil || !strings.Contains(err.Error(), "数字人长视频记录") {
		t.Fatalf("ordinary retry must point back to the plan, got %v", err)
	}
	if err := s.reconcileSeriesRetry(row, &state); err != nil || state.Parts[1].TaskID != "" || state.Parts[0].TaskID != "retained" {
		t.Fatalf("only the failed part can be released: %+v, %v", state, err)
	}
	// 旧版任务没有服务端 ApprovalID，重核后仍需阻止通用入口重试原回执。
	state.PreviousTaskIDs = []string{task.ID}
	if err := writeVideoSeries(s.repo, row, state); err != nil {
		t.Fatal(err)
	}
	task.ApprovalID = ""
	task.InputJSON = narrationTestJSON(t, map[string]any{"metadata": map[string]any{"source": p.Source, "clientOperationId": task.ID}})
	if managed, err := s.isNarrationTask(&task); err != nil || !managed {
		t.Fatalf("lost old receipt: %v, %v", managed, err)
	}
}
