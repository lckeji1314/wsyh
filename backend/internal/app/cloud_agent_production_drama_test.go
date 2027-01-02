package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestCloudAgentProductionDramaWindow(t *testing.T) {
	for _, count := range []int{3, 10, 20} {
		t.Run(itoa(count), func(t *testing.T) {
			const uid = "usr-drama"
			s, fake := newDramaTestService(t)
			board := createProductionStressBoard(t, s, fake, uid, count, 1, DramaMediaManual)
			episodes, err := s.repo.DramaEpisodes(board.Project.ID)
			if err != nil || len(episodes) != count {
				t.Fatalf("episodes %d err %v", len(episodes), err)
			}
			scope, err := freezeDirectorScope("director", directorStartRequest{EpisodeLimit: 1}, episodes)
			if err != nil {
				t.Fatal(err)
			}
			first := episodes[0]
			grant := &dramaApproval{ID: "agdr-test", StartedAt: time.Now(), Cap: 100, ProjectLimit: 100, Director: &scope}
			row := mustDramaProduction(t, s, board.Project.ID)
			stored, err := readStoredDramaSettings(row.SettingsJSON)
			if err != nil {
				t.Fatal(err)
			}
			stored.Approval = grant
			encoded, err := stored.encode()
			if err != nil {
				t.Fatal(err)
			}
			if err = s.repo.UpdateDramaProduction(board.Project.ID, map[string]any{"settings_json": encoded}); err != nil {
				t.Fatal(err)
			}
			runDramaTicks(t, s, board.Project.ID, 4)
			current, err := s.repo.DramaEpisodes(board.Project.ID)
			if err != nil {
				t.Fatal(err)
			}
			for i, ep := range current {
				if i == 0 {
					if ep.ShotCount != 2 {
						t.Fatalf("approved storyboard did not materialize (%d shots, %s, %s)", ep.ShotCount, ep.Stage, ep.Error)
					}
					continue
				}
				if ep.ShotCount != 0 || ep.Stage != model.DramaEpisodeQueued {
					t.Fatalf("unapproved episode %d changed: %s", ep.Number, ep.Stage)
				}
			}
			if len(fake.requests) > 0 {
				t.Fatalf("unexpected paid dispatch: %d", len(fake.requests))
			}
			pending, err := s.repo.DramaJobsByStatus(board.Project.ID, model.DramaJobRunning, model.DramaJobQueued)
			if err != nil {
				t.Fatal(err)
			}
			for _, job := range pending {
				if job.EpisodeID != "" && job.EpisodeID != first.ID {
					t.Fatal("work escaped first episode")
				}
			}
			if err := checkDirectorDispatch(s.repo, grant, &model.DramaJob{ProjectID: board.Project.ID, EpisodeID: current[1].ID, Kind: model.DramaJobSegmentVideo}); !errors.Is(err, errDramaApprovalChanged) {
				t.Fatalf("future episode accepted: %v", err)
			}
			if err := checkDirectorDispatch(s.repo, grant, &model.DramaJob{ProjectID: board.Project.ID, EpisodeID: first.ID, Kind: model.DramaJobScript, AutoRetry: 1}); !errors.Is(err, errDramaApprovalChanged) {
				t.Fatalf("paid retry accepted: %v", err)
			}
			if err := checkDirectorDispatch(s.repo, grant, &model.DramaJob{ProjectID: board.Project.ID, Kind: model.DramaJobCastImage, CastID: "other"}); !errors.Is(err, errDramaApprovalChanged) {
				t.Fatalf("unrelated cast accepted: %v", err)
			}
			current[0].ID = "replacement"
			if _, err := scope.selectEpisodes(current); !errors.Is(err, errDramaApprovalChanged) {
				t.Fatalf("replaced episode accepted: %v", err)
			}
		})
	}
}

func TestCloudAgentProductionDramaReadAndConsent(t *testing.T) {
	s, fake := newDramaTestService(t)
	const uid = "usr-drama"
	board := createProductionStressBoard(t, s, fake, uid, 3, 1, DramaMediaManual)
	state := &cloudAgentRuntime{Request: CloudAgentRequest{Production: &AgentProductionIntent{ID: "director", ProjectID: board.Project.ID}}}
	a := productionAction{Domain: "drama", Action: "summary", ProductionID: "director", ProjectID: board.Project.ID, UserID: uid, State: state, Mode: "read", Params: json.RawMessage(`{"limit":2}`)}
	result, err := s.productionDrama(t.Context(), a)
	if err != nil {
		t.Fatal(err)
	}
	view := result.Data.(map[string]any)
	if view["more"] != true || len(view["episodes"].([]map[string]any)) != 2 {
		t.Fatalf("unbounded responses: %v", view)
	}
	other := a
	other.UserID = "usr-other"
	if _, err = s.productionDrama(t.Context(), other); err == nil {
		t.Fatal("cross-owner read")
	}
	other = a
	other.ProjectID = "another"
	if _, err = s.productionDrama(t.Context(), other); err == nil {
		t.Fatal("cross-project read")
	}
	a.Action = "episode"
	a.ObjectID = board.Episodes[0].ID
	if _, err = s.productionDrama(t.Context(), a); err != nil {
		t.Fatal(err)
	}
	a.Action = "start"
	a.ObjectID = ""
	if _, err = s.productionDrama(t.Context(), a); err == nil {
		t.Fatal("start allowed on read path")
	}
	a.Mode = "execute"
	if _, err = s.productionDrama(t.Context(), a); err == nil {
		t.Fatal("missing approval accepted")
	}
	eps, err := s.repo.DramaEpisodes(board.Project.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []directorStartRequest{{}, {EpisodeLimit: 101}, {EpisodeIDs: []string{"missing"}}, {EpisodeIDs: []string{eps[0].ID, eps[0].ID}}, {EpisodeLimit: 1, EpisodeIDs: []string{eps[0].ID}}} {
		if _, err := freezeDirectorScope("director", bad, eps); err == nil {
			t.Fatal("invalid range", bad)
		}
	}
	subset, err := freezeDirectorScope("director", directorStartRequest{EpisodeIDs: []string{eps[2].ID}}, eps)
	if err != nil || !subset.includes(3, eps[2].ID) || subset.includes(1, eps[0].ID) {
		t.Fatal("targeted episode lost", err)
	}
	if len(fake.requests) != 0 {
		t.Fatal("unexpected vendor call")
	}
}

func TestCloudAgentProductionDramaLegacyApproval(t *testing.T) {
	for _, spec := range []struct {
		name   string
		args   string
		reject bool
	}{
		{"drama_project_create", `{"title":"样片","sourceText":"第一章","sourceFormat":"novel","start":true}`, true},
		{"drama_project_create", `{"title":"样片","sourceText":"第一章","sourceFormat":"novel"}`, false},
		{"drama_adopt_canvas_media", `{"nodeId":"n","cascade":true}`, true},
		{"drama_adopt_canvas_media", `{"nodeId":"n"}`, false},
	} {
		var c cloudAgentCall
		c.Function.Name = spec.name
		c.Function.Arguments = spec.args
		if err := validateDirectorDramaLegacyCall(c); (err != nil) != spec.reject {
			t.Errorf("%s invalid approval gate: %v", spec.name, err)
		}
	}
	var scope *directorDramaScope
	if scope.valid() {
		t.Fatal("nil scope is not valid")
	}
	if _, err := readStoredDramaSettings(`{"_externalApproval":{"id":"agdr-old","startedAt":"2026-01-01T00:00:00Z","capMicrocredits":100,"projectLimitMicrocredits":100}}`); err == nil {
		t.Fatal("missing scope accepted")
	}
	if _, err := readStoredDramaSettings(`{"_externalApproval":{"id":"legacy","startedAt":"2026-01-01T00:00:00Z","capMicrocredits":100,"projectLimitMicrocredits":100}}`); err != nil {
		t.Fatal("legacy grant refused", err)
	}
}

func TestCloudAgentProductionDramaSampleEvidence(t *testing.T) {
	const user = "usr-drama"
	s, fake := newDramaTestService(t)
	p := createTestDrama(t, s, DramaReviewSample).Project.ID
	runDramaTicks(t, s, p, 24)
	summary, err := s.DramaSummary(user, p)
	if err != nil || len(summary.Episodes) < 2 {
		t.Fatalf("episodes %v", err)
	}
	first := summary.Episodes[0]
	final := saveTestDramaFinal(t, s, fake, p, first)
	a := dramaDirectorTestAction(t, s, fake.db, user, p, first.ID)
	a.Action = "approve_sample"
	row := mustDramaProduction(t, s, p)
	stored, err := readStoredDramaSettings(row.SettingsJSON)
	if err != nil {
		t.Fatal(err)
	}
	stored.Approval = &dramaApproval{ID: "agdr-sample", Cap: 100, ProjectLimit: 100, StartedAt: time.Now(), Director: &directorDramaScope{ProductionID: a.ProductionID, EpisodeLimit: 1, Episodes: map[int]string{1: first.ID}}}
	encoded, err := stored.encode()
	if err != nil {
		t.Fatal(err)
	}
	if err = s.repo.UpdateDramaProduction(p, map[string]any{"settings_json": encoded}); err != nil {
		t.Fatal(err)
	}
	review := testDramaReviewInput(t, s, user, p, first.ID)
	if review.FinalResourceID != final.FinalResourceID {
		t.Fatal("sample identity lost")
	}
	a.Params, err = json.Marshal(directorReviewRequest{Revision: review.Revision, ReviewSnapshot: review.ReviewSnapshot, FinalResourceID: review.FinalResourceID})
	if err != nil {
		t.Fatal(err)
	}
	quote, err := s.productionDrama(t.Context(), a)
	if err != nil || quote.Version == "" || quote.Pending || quote.QuoteMicrocredits != 0 {
		t.Fatalf("sample preview: %+v %v", quote, err)
	}
	approved := approveDramaDirectorTestAction(t, s, a, quote)
	edited := approved
	edited.Params = []byte("{}")
	if _, err = s.productionDrama(t.Context(), edited); err == nil {
		t.Fatal("missing approval evidence accepted")
	}
	before := len(fake.requests)
	result, err := s.productionDrama(t.Context(), approved)
	if err != nil || result.ReceiptRef != first.ID || len(fake.requests) != before {
		t.Fatalf("unverified sample or charged on review: %+v %v", result, err)
	}
	latest, err := s.repo.DramaProduction(p)
	if err != nil || !latest.SampleApproved || latest.SampleResourceID != final.FinalResourceID {
		t.Fatalf("sample not adopted: %v", err)
	}
	runDramaTicks(t, s, p, 1)
	if latest := mustDramaProduction(t, s, p); latest.Status != model.DramaStatusPaused {
		t.Fatalf("first episode consent released later episodes: %s", latest.Status)
	}
}

// A loopback speech provider supplies a deterministic WAV. The three voice
// orders, timeline tasks, FFmpeg files, adoptions and shot history are real.
func TestCloudAgentProductionDramaThreeEpisodeDelivery(t *testing.T) {
	requireFFmpegTools(t)
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	const user = "user"
	t.Setenv("REDIS_URL", "")
	base, db, _, _ := creationTestService(t)
	// The worker needs the real cancellation registry, route executor and
	// plugin runtime; the creation-only fixture deliberately omits them.
	s := New(base.repo, base.dataDir)
	t.Cleanup(func() {
		if err := s.Close(); err != nil {
			t.Error(err)
		}
	})
	var calls atomic.Int32
	vendor := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !strings.HasSuffix(r.URL.Path, "/audio/speech") {
			http.Error(w, "unexpected request", 400)
			return
		}
		var in struct {
			Input string `json:"input"`
		}
		if json.NewDecoder(r.Body).Decode(&in) != nil || !strings.Contains(in.Input, "集") {
			http.Error(w, "missing dialogue", 400)
			return
		}
		calls.Add(1)
		w.Header().Set("Content-Type", "audio/wav")
		_, _ = w.Write(voiceTestWAV(1))
	}))
	defer vendor.Close()
	if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": vendor.URL, "api_key": "local-fixture"}).Error; err != nil {
		t.Fatal(err)
	}
	p := model.Project{ID: newID(), UserID: user, Name: "三集联调", Type: "short-drama", Status: model.ProjectStatusActive, AspectRatio: "9:16"}
	settings := DramaSettings{MediaMode: DramaMediaAuto, ReviewMode: DramaReviewAuto, Models: fakeDramaModels}
	settings.AspectRatio = "9:16"
	prod := model.DramaProduction{ProjectID: p.ID, UserID: user, Status: model.DramaStatusRunning, Stage: model.DramaStageProduce, PlanDone: true, SettingsJSON: encodeDramaSettings(settings), BudgetMicrocredits: 1000}
	actor := model.DramaCast{ID: newID(), ProjectID: p.ID, Name: "小林", Kind: "character", Locked: true, Appearance: "黑西服"}
	for _, entry := range []any{
		&p, &prod, &actor,
		&model.ChannelModel{ID: "voice-model", ChannelID: "channel", ModelKey: "voice-test", Capability: "audio", Protocol: model.ChannelInterfaceOpenAIAudio, BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true},
		&model.ChannelModelPriceTier{ID: "voice-tier", ChannelModelID: "voice-model", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, PriceConfigured: true, Enabled: true},
	} {
		if err := db.Create(entry).Error; err != nil {
			t.Fatal(err)
		}
	}
	a := dramaDirectorTestAction(t, s, db, user, p.ID, "")
	next := func(name string, params map[string]any) (productionAction, productionResult) {
		t.Helper()
		a.Mode, a.Action, a.OperationKey, a.StepID = "prepare", name, newID(), newID()
		if params == nil {
			params = map[string]any{}
		}
		data, err := json.Marshal(params)
		if err != nil {
			t.Fatal(err)
		}
		a.Params = data
		prepared, err := s.productionDrama(t.Context(), a)
		if err != nil {
			t.Fatalf("%s prepare: %v", name, err)
		}
		approved := approveDramaDirectorTestAction(t, s, a, prepared)
		result, err := s.productionDrama(t.Context(), approved)
		if err != nil {
			t.Fatalf("%s execute: %v", name, err)
		}
		return approved, result
	}
	var episodes []model.DramaEpisode
	var shotIDs []string
	for n := 1; n <= 3; n++ {
		ep := model.DramaEpisode{ID: newID(), ProjectID: p.ID, Number: n, Stage: model.DramaEpisodeRender, Revision: 2, ShotCount: 1, DurationMs: 1000}
		scene := model.DramaCast{ID: newID(), ProjectID: p.ID, Name: "场景" + itoa(n), Kind: "scene", Locked: true}
		clip := seedLocalVideoResource(t, s, user, 144, 256, nil)
		shot := model.DramaShot{ID: newID(), ProjectID: p.ID, EpisodeID: ep.ID, Scene: scene.Name, SceneCastID: scene.ID, CastIDsJSON: `["` + actor.ID + `"]`, Dialogue: "第" + itoa(n) + "集。", Speaker: "旁白", Action: "开门", DurationMs: 1000}
		seg := model.DramaSegment{ID: newID(), ProjectID: p.ID, EpisodeID: ep.ID, VideoResourceID: clip.ID, VideoSeconds: 1, VideoStatus: model.DramaMediaReady, TailFrameResourceID: "tail-" + itoa(n)}
		for _, entry := range []any{&ep, &scene, &shot, &seg} {
			if err := db.Create(entry).Error; err != nil {
				t.Fatal(err)
			}
		}
		a.ObjectID = ep.ID
		voice, batch := next("voice_batch", map[string]any{"channelId": "channel", "modelKey": "voice-test", "lines": []any{map[string]any{"lineId": shot.ID + ":0", "startMs": 0}}})
		if !batch.Pending || batch.QuoteMicrocredits != 100 {
			t.Fatalf("batch %d %+v", n, batch)
		}
		s.tickDramaVoiceBatches(t.Context())
		if err := s.ProcessNextTask(); err != nil {
			t.Fatal(err)
		}
		s.tickDramaVoiceBatches(t.Context())
		audio, err := s.pollProductionDrama(t.Context(), voice)
		if err != nil || audio.Pending || audio.ReceiptRef == "" {
			t.Fatalf("speech result %d %+v %v", n, audio, err)
		}
		lines, err := s.repo.DramaVoiceBatchRows(user, p.ID, batch.NativeJobID)
		if err != nil || len(lines) != 1 || lines[0].ResourceID == "" || lines[0].DurationMs <= 0 {
			t.Fatalf("voice %d %+v %v", n, lines, err)
		}
		_, take := next("voice_adopt", map[string]any{"batchId": batch.NativeJobID, "operationId": lines[0].OperationID, "adopted": true})
		if take.ReceiptRef != lines[0].ResourceID {
			t.Fatal("wrong voice take")
		}
		op, started := next("render_start", nil)
		// A lost response must point to the exact same in-flight render.
		replay, err := s.productionDrama(t.Context(), op)
		if err != nil || !started.Pending || started.TaskID == "" || replay.TaskID != started.TaskID {
			t.Fatalf("render recovery %d %v", n, err)
		}
		if err = s.ProcessNextTask(); err != nil {
			t.Fatal(err)
		}
		candidate, err := s.pollProductionDrama(t.Context(), op)
		if err != nil || candidate.Pending || candidate.ReceiptRef == "" || candidate.Data.(map[string]any)["voiceCount"] != 1 {
			t.Fatalf("media %d %+v %v", n, candidate, err)
		}
		_, adopted := next("render_adopt", nil)
		final, err := s.repo.DramaEpisode(p.ID, ep.ID)
		if err != nil || adopted.ReceiptRef != candidate.ReceiptRef || final.FinalResourceID != candidate.ReceiptRef || final.FinalStale || !strings.Contains(final.SubtitleSRT, shot.Dialogue) {
			t.Fatalf("delivery %d %v", n, err)
		}
		file, err := s.repo.ResourceForUser(user, final.FinalResourceID)
		if err != nil || file.Kind != "video" || file.DurationMs <= 0 || file.Size <= 0 {
			t.Fatalf("invalid episode %d %v", n, err)
		}
		episodes = append(episodes, *final)
		shotIDs = append(shotIDs, shot.ID)
	}
	var count int64
	if err := db.Model(&model.BillingOrder{}).Where("user_id = ? AND status = ?", user, model.BillingStatusSettled).Count(&count).Error; err != nil || count != 3 || calls.Load() != 3 {
		t.Fatalf("settlements %d calls %d err %v", count, calls.Load(), err)
	}
	id := episodes[1].ID
	history, err := s.DramaHistory(user, p.ID, id, "")
	if err != nil {
		t.Fatal(err)
	}
	saved, err := s.WriteDramaHistory(user, p.ID, id, "", DramaHistoryRequest{Revision: &history.Revision, BaseHash: history.BaseHash, Label: "第二集原镜头"})
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Model(&model.DramaShot{}).Where("id = ?", shotIDs[1]).Update("action", "关门").Error; err != nil {
		t.Fatal(err)
	}
	changed, err := s.DramaHistory(user, p.ID, id, "")
	if err != nil {
		t.Fatal(err)
	}
	req := DramaHistoryRequest{Revision: &changed.Revision, BaseHash: changed.BaseHash, SourceShotID: shotIDs[1], TargetShotID: shotIDs[1]}
	if _, err = s.WriteDramaHistory(user, p.ID, id, saved.ID, req); err != nil {
		t.Fatal(err)
	}
	restored, err := s.repo.DramaShot(p.ID, shotIDs[1])
	if err != nil || restored.Action != "开门" {
		t.Fatalf("shot not restored: %v", err)
	}
	for i, expected := range episodes {
		after, err := s.repo.DramaEpisode(p.ID, expected.ID)
		if err != nil || after.FinalResourceID != expected.FinalResourceID || i != 1 && after.Revision != expected.Revision {
			t.Fatalf("delivery %d changed after scoped restoration: %v", i+1, err)
		}
	}
}

// Test the actual scheduler and reservation transaction without making a
// provider request. The second window has a fresh approval and keeps the
// original order for the first episode.
func TestCloudAgentProductionDramaTwentyEpisodeBudgetResume(t *testing.T) {
	const user = "usr-drama"
	s, fake := newDramaTestService(t)
	board := createProductionStressBoard(t, s, fake, user, 20, 1, DramaMediaManual)
	id := board.Project.ID
	if err := fake.db.Create(&model.CreditAccount{UserID: user, AvailableMicrocredits: 1000}).Error; err != nil {
		t.Fatal(err)
	}
	a := dramaDirectorTestAction(t, s, fake.db, user, id, "")
	a.Action = "start"
	authorize := func(limit int, cap int64) string {
		t.Helper()
		a.OperationKey, a.StepID = newID(), newID()
		a.Params, _ = json.Marshal(directorStartRequest{EpisodeLimit: limit, MaxMicrocredits: cap})
		key := "agdr-" + creationHash([]string{a.UserID, a.ProjectID, a.OperationKey})
		ep, err := s.repo.DramaEpisodes(id)
		if err != nil {
			t.Fatal(err)
		}
		scope, err := freezeDirectorScope(a.ProductionID, directorStartRequest{EpisodeLimit: limit}, ep)
		if err != nil {
			t.Fatal(err)
		}
		row := mustDramaProduction(t, s, id)
		stored, err := readStoredDramaSettings(row.SettingsJSON)
		if err != nil {
			t.Fatal(err)
		}
		usage, err := s.repo.DramaApprovalUsage(user, id, key, "")
		if err != nil {
			t.Fatal(err)
		}
		grant, err := newDramaApproval(key, cap, 1000, usage.ProjectMicrocredits)
		if err != nil {
			t.Fatal(err)
		}
		grant.Director = &scope
		stored.Approval = grant
		encoded, err := stored.encode()
		if err != nil {
			t.Fatal(err)
		}
		op := approveDramaDirectorTestAction(t, s, a, productionResult{NativeJobID: key, QuoteMicrocredits: cap, Version: creationHash(scope)})
		if err := s.linkProductionJob(op, key); err != nil {
			t.Fatal(err)
		}
		if err = s.repo.UpdateDramaProduction(id, map[string]any{"settings_json": encoded, "status": model.DramaStatusRunning}); err != nil {
			t.Fatal(err)
		}
		runDramaTicks(t, s, id, 3)
		return key
	}
	first := authorize(1, 100)
	submit := func(operation string, index int, amount int64, want error) string {
		t.Helper()
		job := model.DramaJob{ID: newID(), ProjectID: id, EpisodeID: board.Episodes[index].ID, Status: model.DramaJobQueued, Kind: model.DramaJobScript}
		if err := s.repo.CreateDramaJobs([]model.DramaJob{job}); err != nil {
			t.Fatal(err)
		}
		task := &model.Task{ID: newID(), UserID: user, ProjectID: id, Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: "{}", ApprovalID: operation}
		order := &model.BillingOrder{ID: newID(), UserID: user, TaskID: task.ID, IdempotencyKey: task.ID, Status: model.BillingStatusReserved, Capability: "text", BillingMode: "fixed_request", AmountMicrocredits: amount, ReservedAmountMicrocredits: amount}
		if _, err := s.persistDramaTask(&job, task, order); !errors.Is(err, want) {
			t.Fatalf("episode %d submit %v expected %v", index+1, err, want)
		}
		if want != nil {
			var count int64
			if err := fake.db.Model(&model.BillingOrder{}).Where("id = ?", order.ID).Count(&count).Error; err != nil || count != 0 {
				t.Fatalf("rejected operation reserved %d orders %v", count, err)
			}
			// Drop only the rejected probe without editing the episode itself.
			job.Status = model.DramaJobCanceled
			if err := s.repo.BindDramaJobTask(&job, model.DramaJobQueued, ""); err != nil {
				t.Fatal(err)
			}
		}
		return order.ID
	}
	original := submit(first, 0, 100, nil)
	submit(first, 0, 1, errDramaApprovalBudget)
	submit(first, 1, 10, errDramaApprovalChanged)
	if _, err := s.SetDramaRunning(user, id, false); err != nil {
		t.Fatal(err)
	}
	second := authorize(3, 200)
	submit(second, 1, 100, nil)
	submit(second, 2, 100, nil)
	submit(second, 3, 100, errDramaApprovalChanged)
	if first == second {
		t.Fatal("budget extension reused the old approval")
	}
	orders, err := s.repo.BillingOrder(original)
	if err != nil || orders.Status != model.BillingStatusReserved || orders.AmountMicrocredits != 100 {
		t.Fatalf("original reserve lost: %v", err)
	}
	ep, err := s.repo.DramaEpisodes(id)
	if err != nil || len(ep) != 20 {
		t.Fatal("episode count", err)
	}
	for i, row := range ep {
		if i >= 3 && (row.Stage != model.DramaEpisodeQueued || row.ShotCount > 0) {
			t.Fatalf("episode %d escaped window", i+1)
		}
	}
	var count int64
	if err := fake.db.Model(&model.BillingOrder{}).Where("user_id = ?", user).Count(&count).Error; err != nil || count != 3 {
		t.Fatalf("order count: %d, %v", count, err)
	}
}

func TestCloudAgentProductionDramaDraftBinding(t *testing.T) {
	s, _, p := productionViewFixture(t)
	_, state := agentInterjectionState(t, s, p.RootRunID)
	state.RuntimeRunID = p.RootRunID
	call := cloudAgentStoryboardCall(t, "drama_project_create", "first", map[string]any{"title": "本轮短剧", "sourceText": "第一章 初遇\n街灯亮起。", "sourceFormat": "novel"})
	var id string
	err := s.repo.Transaction(func(tx *repository.Repository) error {
		result, err := applyCloudAgentDramaProjectCreate(tx, "user", &CloudAgentPageContext{Kind: "workspace", PageID: "newDrama"}, call, s)
		if err != nil {
			return err
		}
		id = stringValue(result.(map[string]any)["projectId"])
		if err = s.bindDirectorDramaDraft(tx, "user", &state, call, result); err == nil {
			return errors.New("missing approval")
		}
		state.Approval = &cloudAgentApproval{ID: "approved", Decision: "approve", Call: call}
		state.Decisions = map[string]string{"approved": "approve"}
		return s.bindDirectorDramaDraft(tx, "user", &state, call, result)
	})
	if err != nil {
		t.Fatal(err)
	}
	if !s.directorDramaProjectAllowed("user", p.ID, id) || s.directorDramaProjectAllowed("peer", p.ID, id) || s.directorDramaProjectAllowed("user", "other", id) || s.directorDramaProjectAllowed("user", p.ID, "another") {
		t.Fatal("director draft binding invalid")
	}
	a := productionAction{UserID: "user", Domain: "drama", ProjectID: id, ProductionID: p.ID, State: &state, Mode: "read", Action: "summary"}
	if _, err = s.productionDrama(t.Context(), a); err != nil {
		t.Fatal(err)
	}
}
