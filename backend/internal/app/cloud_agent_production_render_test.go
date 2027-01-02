package app

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestCloudAgentProductionRenderRejectsInvalidCuts(t *testing.T) {
	for _, tc := range []struct{ name, raw string }{
		{"unsupported", `{"durationMs":1000,"width":180,"height":320,"clips":[{"taskId":"a","durationMs":1000,"resourceId":"fake"}]}`},
		{"gap", `{"durationMs":1100,"width":180,"height":320,"clips":[{"durationMs":1000}]}`},
		{"overlap", `{"durationMs":1000,"width":180,"height":320,"clips":[{"durationMs":1000}],"subtitles":[{"durationMs":500,"text":"a"},{"startMs":490,"durationMs":10,"text":"b"}]}`},
		{"audio beyond end", `{"durationMs":1000,"width":180,"height":320,"clips":[{"durationMs":1000}],"audio":[{"startMs":900,"durationMs":101}]}`},
		{"odd portrait", `{"durationMs":1000,"width":181,"height":320,"clips":[{"durationMs":1000}]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := readProductionCut([]byte(tc.raw)); err == nil {
				t.Fatal("invalid timeline accepted")
			}
		})
	}
	if err := checkProductionRenderSources(renderPlan{Segments: []renderSegment{{Kind: "video", DurationMs: 1100, Source: &renderSource{DurationMs: 500}}}}); err == nil {
		t.Fatal("short video would be padded")
	}
}

// Exercise the real task, quota, FFmpeg, resource, restart and adoption paths.
// The two input videos are local fixtures, not paid model results.
func TestCloudAgentProductionRenderMixedReceipt(t *testing.T) {
	requireFFmpegTools(t)
	s, db := newNarrationTestService(t)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	marshal := func(x any) string { v, e := json.Marshal(x); must(e); return string(v) }
	must(db.AutoMigrate(&model.AgentProduction{}, &model.AgentProductionBinding{}, &model.VideoSeries{}))
	const user = "render-owner"
	must(db.Create(&model.User{ID: user, Username: user, Role: model.UserRoleUser, Status: model.UserStatusActive}).Error)
	must(db.Create(&model.CanvasProject{ID: "canvas-render", UserID: user, PayloadJSON: `{"nodes":[]}`}).Error)
	h := &model.AgentProduction{ID: "production-render", UserID: user, ConversationID: "conversation", RootRunID: "root", Kind: "advert", ScopeDigest: "scope", GoalJSON: "{}", WindowJSON: "{}"}
	must(s.repo.CreateAgentProduction(h))
	original := seedLocalVideoResource(t, s, user, 180, 320, nil)
	second := seedLocalVideoResource(t, s, user, 320, 180, nil)
	must(db.Create(&model.Task{UserID: user, ID: "product", Type: "canvas_video", ProjectID: "canvas-render", Status: model.TaskStatusSucceeded, ResultJSON: fmt.Sprintf(`{"videos":[{"resourceId":"unselected"},{"resourceId":%q}]}`, original.ID)}).Error)
	must(db.Create(&model.Task{UserID: user, ID: "presenter", Type: "canvas_video", Status: model.TaskStatusSucceeded, ResultJSON: fmt.Sprintf(`{"video":{"resourceId":%q}}`, second.ID)}).Error)
	series := &model.VideoSeries{ID: "human-series", UserID: user, Source: "digital-human", Status: "done", Version: 1,
		PlanJSON:  marshal(VideoSeriesPlan{Source: "digital-human", Parts: []VideoSeriesPart{{Seconds: 1}}}),
		StateJSON: marshal(VideoSeriesState{Parts: []VideoSeriesPartState{{TaskID: "presenter", ResourceID: second.ID, Status: "done"}}})}
	must(db.Create(series).Error)
	signed := productionPayload{Action: productionAction{Domain: "persona", Action: "series", StepID: "host"}, Prepared: productionResult{Version: "series-cut", NativeJobID: series.ID}, AuthorizationRevision: h.AuthorizationRevision}
	source := &model.AgentProductionBinding{ID: "human-binding", UserID: user, ProductionID: h.ID, RunID: "root", StepID: "host", Domain: "persona", Action: "series", OperationKey: "create-series", ObjectVersion: signed.Prepared.Version, InputDigest: productionInputDigest(signed), PayloadJSON: marshal(signed), ApprovalID: "human-approval", NativeJobID: series.ID}
	must(s.repo.Transaction(func(tx *repository.Repository) error { return reserveProductionAction(tx, source) }))
	source.ReceiptRef = second.ID
	signed.Result = productionResult{Version: fmt.Sprint(series.Version), NativeJobID: series.ID, ReceiptRef: source.ReceiptRef}
	source.PayloadJSON = marshal(signed)
	must(s.repo.SaveAgentProductionBinding(source, source.Revision))
	state := &cloudAgentRuntime{Request: CloudAgentRequest{CanvasID: "canvas-render"}}
	action := productionAction{UserID: user, Domain: "render", Action: "compose", Mode: "prepare", RunID: "root", ProductionID: h.ID, ProjectID: "canvas-render", State: state, StepID: "compose",
		Params: json.RawMessage(`{"width":180,"height":320,"durationMs":2000,"clips":[{"taskId":"product","outputIndex":1,"durationMs":1000},{"bindingId":"human-binding","partIndex":0,"durationMs":1000}],"subtitles":[{"durationMs":1000,"text":"商品特写"}]}`)}
	ctx := t.Context()
	prepare := func(a *productionAction) {
		quote, err := s.productionRender(ctx, *a)
		must(err)
		if quote.Version == "" || quote.Pending || quote.TaskID != "" {
			t.Fatalf("unexpected preview: %+v", quote)
		}
		a.Mode, a.OperationKey, a.ApprovalID = "execute", "op-"+a.Action, "approval-"+a.Action
		approved := productionPayload{Action: *a, Prepared: quote, AuthorizationRevision: h.AuthorizationRevision}
		b := &model.AgentProductionBinding{ID: "binding-" + a.Action, UserID: user, ProductionID: h.ID, RunID: a.RunID, StepID: a.StepID, OperationKey: a.OperationKey, Domain: a.Domain, Action: a.Action, ProjectID: a.ProjectID,
			ObjectID: a.ObjectID, ObjectVersion: quote.Version, InputDigest: productionInputDigest(approved), ApprovalID: a.ApprovalID, PayloadJSON: marshal(approved)}
		must(s.repo.Transaction(func(tx *repository.Repository) error { return reserveProductionAction(tx, b) }))
		a.Binding = b
	}
	wrong := action
	wrong.Mode = "execute"
	if _, err := s.productionRender(ctx, wrong); err == nil {
		t.Fatal("unapproved render")
	}
	wrong = action
	wrong.UserID = "other-user"
	if _, err := s.productionRender(ctx, wrong); err == nil {
		t.Fatal("cross-user read")
	}
	prepare(&action)
	submitted, err := s.productionRender(ctx, action)
	must(err)
	if !submitted.Pending || submitted.TaskID == "" {
		t.Fatal("missing queued task")
	}
	again, err := s.productionRender(ctx, action)
	must(err)
	if again.TaskID != submitted.TaskID {
		t.Fatal("duplicate task")
	}
	action.Binding.TaskID, action.Binding.NativeJobID = submitted.TaskID, submitted.NativeJobID
	must(s.repo.SaveAgentProductionBinding(action.Binding, action.Binding.Revision))
	task, err := s.repo.ClaimNextTask("render-worker", time.Minute)
	must(err)
	if task == nil || task.ID != submitted.TaskID || task.BillingOrderID != "" || strings.Contains(task.InputJSON, "unselected") {
		t.Fatal("wrong inputs or a duplicate order")
	}
	must(newTaskWorkerCoordinator(s).processTimelineRender(task, ctx))
	if task.Status != model.TaskStatusSucceeded {
		t.Fatalf("render failed: %s", task.Error)
	}
	restored := &Service{repo: repository.New(db), dataDir: s.dataDir}
	done, err := restored.pollProductionRender(ctx, action)
	must(err)
	if done.ReceiptRef == "" || done.Pending || done.Version == "" {
		t.Fatal("missing saved receipt")
	}
	var result timelineRenderOutput
	must(json.Unmarshal([]byte(task.ResultJSON), &result))
	if result.ResourceID != done.ReceiptRef || !strings.Contains(result.SubtitleSRT, "商品特写") || result.DurationMs != 2000 || result.Width != 180 || result.Height != 320 {
		t.Fatalf("incomplete movie result: %+v", result)
	}
	head, err := s.repo.AgentProduction(user, h.ID, false)
	must(err)
	if head.SelectedOutputBindingID != "" {
		t.Fatal("candidate auto-adopted")
	}
	adopt := productionAction{UserID: user, Domain: "render", Action: "adopt", Mode: "prepare", StepID: "adopt", RunID: "root", ProductionID: h.ID, ProjectID: action.ProjectID, ObjectID: action.Binding.ID, Version: done.Version, State: state}
	prepare(&adopt)
	decision, err := s.productionRender(ctx, adopt)
	must(err)
	if decision.ReceiptRef != done.ReceiptRef {
		t.Fatal("wrong adopted result")
	}
	head, err = s.repo.AgentProduction(user, h.ID, false)
	must(err)
	if head.SelectedOutputBindingID != action.Binding.ID {
		t.Fatal("adoption not durable")
	}
	_, err = s.productionRender(ctx, adopt)
	must(err)
	if next, e := s.repo.AgentProduction(user, h.ID, false); e != nil || next.ControlRevision != head.ControlRevision {
		t.Fatal("adoption replay changed the selected revision")
	}
	must(db.Model(series).Update("version", 2).Error)
	if _, err = s.productionRender(ctx, adopt); err == nil {
		t.Fatal("stale authorization reused")
	}
	if _, err = s.pollProductionRender(ctx, action); err == nil {
		t.Fatal("stale movie presented as verified")
	}
}

// Only the host clip supplied in place of a paid provider is synthetic.
// Exercise real SKU selection, grants, native video-series scheduling, the
// reserved order, canvas evidence, the FFmpeg worker and separate adoption.
func TestCloudAgentProductionRenderAd30Seconds(t *testing.T) {
	requireFFmpegTools(t)
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	raw := func(value any) json.RawMessage { v, err := json.Marshal(value); must(err); return v }
	s, db, shop, image := qualityServiceFixture(t)
	s.legacyCloudAgentRootTask = false
	must(db.AutoMigrate(&model.AgentProduction{}, &model.AgentProductionBinding{}, &model.VideoSeries{}, &model.VideoSeriesResource{}))
	capability := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceVolcengineArkVideo), "seedance-test")
	capability.Video.References.PromptMaxChars = 16000
	must(db.Create(&model.ChannelModel{ID: "video-cm", ChannelID: "channel", ModelKey: "seedance-test", DisplayName: "视频测试", Capability: "video", Protocol: model.ChannelInterfaceVolcengineArkVideo, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, capability), BillingMode: "per_second", PriceConfigured: true, Enabled: true}).Error)
	must(db.Create(&model.ChannelModelPriceTier{ID: "video-tier", ChannelModelID: "video-cm", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "per_second", UnitPriceMicrocredits: 1, PriceConfigured: true, Enabled: true}).Error)
	textModelTestResource(t, s, db, "actor-image", textModelTestNoisyPNG(t, 180, 320, false))
	actor, err := s.SaveCreativeRecord("user", "", CreativeRecordInput{Kind: "persona", Name: "小美", Data: json.RawMessage(`{"source":"authorized","consent":true,"imageResourceId":"actor-image","outfits":[{"id":"look","name":"蓝衣","imageResourceId":"actor-image"}]}`)})
	must(err)
	shot := layoutNode("pack", "image", 0, 0)
	shot["metadata"].(map[string]any)["taskId"] = "closing-pack"
	doc := string(raw(map[string]any{"nodes": []any{shot}, "connections": []any{}}))
	must(db.Create(&model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: doc}).Error)
	must(db.Create(&model.Task{UserID: "user", ID: "closing-pack", ProjectID: "agent-canvas", Type: "canvas_image", Status: model.TaskStatusSucceeded, InputJSON: "{}", ResultJSON: `{"images":[{"resourceId":"variant"}]}`}).Error)
	req := agentTestRequest()
	req.PermissionMode = "request_approval"
	req.ProfessionalSources = []AgentMemorySource{{Type: "ecommerce", ID: shop.ID, SubID: "blue"}, {Type: "persona", ID: actor.ID, SubID: "look"}}
	root, err := s.CreateCloudAgentRun("user", req, "")
	must(err)
	_, state := agentInterjectionState(t, s, root.ID)
	head := &model.AgentProduction{ID: "ad30", UserID: "user", RootRunID: root.ID, ConversationID: root.ID, Kind: "ad", ScopeDigest: "ad-30", GoalJSON: "{}", WindowJSON: "{}", BudgetLimitMicrocredits: 100 * CreditScale}
	must(s.repo.CreateAgentProduction(head))
	state.Request.Production = &AgentProductionIntent{ID: head.ID, Kind: "ad", MaxCredits: 100}
	action := func(domain, name, id string) productionAction {
		return productionAction{Domain: domain, Action: name, UserID: "user", State: &state, Mode: "prepare", ProductionID: head.ID, RunID: root.ID, OperationKey: "ad-" + id, StepID: id}
	}
	bind := func(a productionAction, out productionResult) {
		t.Helper()
		payload, e := decodeProductionPayload(a.Binding)
		must(e)
		payload.Result = out
		a.Binding.TaskID, a.Binding.NativeJobID, a.Binding.ReceiptRef = out.TaskID, out.NativeJobID, out.ReceiptRef
		a.Binding.PayloadJSON = string(raw(payload))
		must(s.repo.SaveAgentProductionBinding(a.Binding, a.Binding.Revision))
	}
	canvas := action("canvas", "inventory", "inventory")
	canvas.Mode = "read"
	inv, err := s.productionCanvas(ctx, canvas)
	must(err)
	nodes := inv.Data.(map[string]any)["nodes"].([]map[string]any)
	if len(nodes) != 1 || nodes[0]["taskId"] != "closing-pack" || nodes[0]["taskStatus"] != "succeeded" {
		t.Fatalf("missing canvas source: %+v", nodes)
	}
	zero, one := 0, 1
	product := action("ecommerce", "adopt", "sku")
	product.SourceIndex, product.ProjectID = &zero, shop.ID
	product.Params = raw(commerceAdoptParams{ImageID: image.ImageID, TaskID: image.TaskID, OutputIndex: &zero, ResourceID: "finished", Original: true})
	quote, err := s.productionEcommerce(ctx, product)
	must(err)
	product = approvePersonaTest(t, s, product, quote)
	pack, err := s.productionEcommerce(ctx, product)
	must(err)
	if pack.ReceiptRef != "finished" {
		t.Fatal("wrong adopted product")
	}
	bind(product, pack)
	presenter := action("persona", "series", "speaker")
	presenter.SourceIndex = &one
	presenter.Params = raw(productionPersonaParams{Plan: &VideoSeriesPlan{Source: "digital-human", Title: "水壶讲解", Mode: "independent", Model: "seedance-test", ChannelID: "channel", Ratio: "9:16", PersonaID: actor.ID, PersonaVersion: actor.Version, TotalSeconds: 12,
		Parts: []VideoSeriesPart{{Prompt: "讲解蓝色水壶", Seconds: 12, UseMs: 12000, References: []VideoSeriesReference{{Kind: "image", ResourceID: "actor-image"}}}}}})
	quote, err = s.productionPersona(ctx, presenter)
	must(err)
	if quote.QuoteMicrocredits <= 0 {
		t.Fatal("missing video quote")
	}
	presenter = approvePersonaTest(t, s, presenter, quote)
	host, err := s.productionPersona(ctx, presenter)
	must(err)
	if !host.Pending {
		t.Fatal("video was never submitted")
	}
	progress := func() {
		t.Helper()
		must(db.Model(&model.VideoSeries{}).Where("id=?", host.NativeJobID).UpdateColumn("lease_until", time.Now().UTC().Add(-time.Second)).Error)
		row, e := s.repo.VideoSeries("user", host.NativeJobID)
		must(e)
		must(s.tickVideoSeries(row))
	}
	progress()
	v, err := s.GetVideoSeries("user", host.NativeJobID)
	must(err)
	if len(v.State.Parts) != 1 || v.State.Parts[0].TaskID == "" {
		t.Fatalf("native series not dispatched: %s", v.State.Error)
	}
	video, order, err := s.repo.TaskWithBillingForUser("user", v.State.Parts[0].TaskID)
	must(err)
	if order == nil || order.AmountMicrocredits != quote.QuoteMicrocredits {
		t.Fatal("video lost its approved amount")
	}
	path := s.resourceObjectPath("ad-host.mp4")
	command := hideCommandWindow(exec.CommandContext(ctx, "ffmpeg", "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "color=blue:s=90x160:d=12:r=5", "-threads", "1", "-pix_fmt", "yuv420p", path))
	if output, e := command.CombinedOutput(); e != nil {
		t.Fatalf("provider fixture: %v %s", e, output)
	}
	file, err := os.Stat(path)
	must(err)
	must(s.repo.CreateResource(&model.Resource{ID: "ad-host", UserID: "user", Kind: "video", Provider: "local", Status: model.ResourceStatusReady, ObjectKey: "ad-host.mp4", MimeType: "video/mp4", DurationMs: 12000, Size: file.Size()}))
	must(s.repo.MarkBillingRunning(video.BillingOrderID))
	video.Status, video.ResultJSON = model.TaskStatusSucceeded, `{"video":{"resourceId":"ad-host"}}`
	must(s.repo.SaveTaskCompletion(video, model.TaskStatusQueued, nil))
	must(s.repo.SettleBillingOrder(video.BillingOrderID, "local-ad-fixture"))
	progress()
	progress()
	ready, err := s.pollProductionPersona(ctx, presenter)
	must(err)
	if ready.Pending || ready.ReceiptRef != "ad-host" {
		t.Fatal("missing presenter receipt")
	}
	bind(presenter, ready)
	cut := action("render", "compose", "master")
	cut.ProjectID = shop.ID
	cut.Params = raw(productionRenderParams{Width: 180, Height: 320, DurationMs: 30000,
		Clips:     []productionRenderClip{{BindingID: product.Binding.ID, DurationMs: 9000}, {BindingID: presenter.Binding.ID, PartIndex: &zero, DurationMs: 12000}, {TaskID: "closing-pack", OutputIndex: &zero, DurationMs: 9000}},
		Subtitles: []productionRenderSubtitle{{StartMs: 9000, DurationMs: 12000, Text: "蓝色款，一升容量"}}})
	preview, err := s.productionRender(ctx, cut)
	must(err)
	cut = approvePersonaTest(t, s, cut, preview)
	submitted, err := s.productionRender(ctx, cut)
	must(err)
	bind(cut, submitted)
	job, err := s.repo.ClaimNextTask("ad-render-worker", time.Minute)
	must(err)
	if job == nil || job.ID != submitted.TaskID || job.BillingOrderID != "" {
		t.Fatal("wrong render task")
	}
	must(newTaskWorkerCoordinator(s).processTimelineRender(job, ctx))
	if job.Status != model.TaskStatusSucceeded {
		t.Fatalf("render status=%s error=%s", job.Status, job.Error)
	}
	result, err := s.pollProductionRender(ctx, cut)
	must(err)
	bind(cut, result)
	qc := action("quality", "technical", "technical")
	qc.Mode, qc.ObjectID = "read", result.ReceiptRef
	qc.Params = raw(productionTechnicalParams{BindingID: cut.Binding.ID, ExpectedDurationMS: 30000, RequireAudio: true})
	report, err := s.productionQuality(ctx, qc)
	must(err)
	tech := report.Data.(productionTechnicalReport)
	if tech.Status != "verified" || tech.DurationMS != 30000 || tech.SubtitleStatus != "timeline_verified" || tech.AudioStatus != "duration_verified" {
		t.Fatalf("technical check: %+v", tech)
	}
	selectFilm := action("render", "adopt", "select-film")
	selectFilm.ObjectID, selectFilm.Version = cut.Binding.ID, result.Version
	adoption, err := s.productionRender(ctx, selectFilm)
	must(err)
	selectFilm = approvePersonaTest(t, s, selectFilm, adoption)
	selected, err := s.productionRender(ctx, selectFilm)
	must(err)
	saved, err := s.repo.AgentProduction("user", head.ID, false)
	must(err)
	if saved.SelectedOutputBindingID != cut.Binding.ID || selected.ReceiptRef != result.ReceiptRef {
		t.Fatal("mixed film not adopted")
	}
	finalOrder, err := s.repo.BillingOrder(video.BillingOrderID)
	must(err)
	if finalOrder.Status != model.BillingStatusSettled || finalOrder.ActualAmountMicrocredits != quote.QuoteMicrocredits {
		t.Fatal("wrong presenter charge")
	}
	t.Logf("ad: product=blue, presenter=12s (local fixture), clips=3, verified=%dms, subtitles=%s, audio=%s, adopted=true, test microcredits=%d", tech.DurationMS, tech.SubtitleStatus, tech.AudioStatus, finalOrder.ActualAmountMicrocredits)
}
