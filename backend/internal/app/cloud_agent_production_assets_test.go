package app

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestCloudAgentProductionReworkBindingFence(t *testing.T) {
	s, _, head := budgetProductionFixture(t, 100)
	a := productionAction{
		Mode: "execute", UserID: head.UserID, RunID: head.RootRunID, ProductionID: head.ID, ProjectID: "episode-project", ObjectID: "seg",
		StepID: "repair", Domain: "rework", Action: "create", OperationKey: "submit-original", ApprovalID: "approved",
		Version: "quote", Params: []byte(`{"fromMs":0,"toMs":2000}`), State: &cloudAgentRuntime{},
	}
	a.State.Request.Production = &AgentProductionIntent{ID: head.ID, ProjectID: a.ProjectID}
	payload := productionPayload{Action: a, Prepared: productionResult{Version: a.Version, QuoteMicrocredits: 25}, AuthorizationRevision: head.AuthorizationRevision}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	a.Binding = &model.AgentProductionBinding{
		ID: "rework-bind", UserID: a.UserID, RunID: a.RunID, ProductionID: a.ProductionID, StepID: a.StepID, OperationKey: a.OperationKey,
		Domain: a.Domain, Action: a.Action, ProjectID: a.ProjectID, ObjectID: a.ObjectID, ObjectVersion: a.Version, ApprovalID: a.ApprovalID,
		InputDigest: productionInputDigest(payload), PayloadJSON: string(raw), AuthorizedMicrocredits: 25,
	}
	if err := s.repo.Transaction(func(tx *repository.Repository) error { return reserveProductionAction(tx, a.Binding) }); err != nil {
		t.Fatal(err)
	}
	check := func(op productionAction) error {
		return s.repo.Transaction(func(tx *repository.Repository) error { return checkProductionReworkWrite(t.Context(), tx, op) })
	}
	if err := check(a); err != nil {
		t.Fatal(err)
	}
	for _, mutate := range []func(*productionAction){
		func(b *productionAction) { b.Params = []byte(`{"fromMs":0,"toMs":3000}`) },
		func(b *productionAction) { b.ApprovalID = "foreign" },
		func(b *productionAction) { b.UserID = "peer" },
		func(b *productionAction) { b.Binding.AuthorizedMicrocredits++ },
		func(b *productionAction) { b.Binding.ObjectVersion = "new-quote" },
		func(b *productionAction) { b.Mode = "read" },
	} {
		b, binding := a, *a.Binding
		b.Binding = &binding
		mutate(&b)
		if err := check(b); err == nil {
			t.Fatal("a changed operation reused the original approval")
		}
	}
	if op := productionRetakeOperation(a.UserID, a.ProductionID, a.OperationKey); !validRetakeOperation(op) ||
		op == productionRetakeOperation("different", a.ProductionID, a.OperationKey) ||
		op == productionRetakeOperation(a.UserID, "different", a.OperationKey) {
		t.Fatal("operation identity was invalid or shared across users/projects")
	}
}

func TestCloudAgentProductionRetakeAdoptAndRecover(t *testing.T) {
	s, fake := newDramaTestService(t)
	if err := fake.db.AutoMigrate(&model.AgentProduction{}, &model.AgentProductionBinding{}); err != nil {
		t.Fatal(err)
	}
	const user = "usr-drama"
	id := createTestDrama(t, s, DramaReviewAuto).Project.ID
	ep := model.DramaEpisode{ID: "ep", ProjectID: id, Number: 1, Stage: model.DramaEpisodeDone, Revision: 1}
	seg := model.DramaSegment{ID: "seg", EpisodeID: ep.ID, ProjectID: id, Revision: 3, VideoStatus: model.DramaMediaReady, VideoResourceID: fake.resource(user, "video", "video/mp4"), VideoSeconds: 4}
	for _, record := range []any{&ep, &seg} {
		if err := fake.db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	row := model.DramaRetake{
		ID: "candidate", UserID: user, ProjectID: id, EpisodeID: ep.ID, SegmentID: seg.ID, Revision: seg.Revision,
		SourceResourceID: seg.VideoResourceID, FromMs: 100, ToMs: 1200, SourceDurationMs: 4000,
		PatchResourceID: fake.resource(user, "video", "video/mp4"), ResourceID: fake.resource(user, "video", "video/mp4"),
		Status: "ready", OperationID: "original-cut", RequestHash: "request", RenderTaskID: "render",
	}
	if ok, err := s.repo.InsertDramaRetake(&row); err != nil || !ok {
		t.Fatal("candidate", err)
	}
	a := productionAction{UserID: user, ProductionID: "director", RunID: "turn", StepID: "adopt", ProjectID: id, Domain: "rework", Mode: "read", Action: "list", ObjectID: seg.ID,
		State: &cloudAgentRuntime{Request: CloudAgentRequest{Production: &AgentProductionIntent{ID: "director", Kind: "drama", ProjectID: id}}}}
	h := &model.AgentProduction{ID: a.ProductionID, UserID: user, RootRunID: a.RunID, ConversationID: a.RunID, Kind: "drama", ScopeDigest: productionScope(a.State.Request), GoalJSON: "{}", WindowJSON: "{}", BudgetLimitMicrocredits: 100}
	if err := s.repo.CreateAgentProduction(h); err != nil {
		t.Fatal(err)
	}
	view, err := s.productionRework(t.Context(), a)
	if err != nil || view.Version == "" {
		t.Fatal("candidate list", err)
	}
	a.Mode, a.Action, a.ObjectID, a.OperationKey = "prepare", "adopt", row.ID, "choose-cut"
	a.Params, err = json.Marshal(AdoptDramaRetakeRequest{ExpectedRevision: &seg.Revision, SourceResourceID: row.SourceResourceID, ResourceID: row.ResourceID})
	if err != nil {
		t.Fatal(err)
	}
	preview, err := s.productionRework(t.Context(), a)
	if err != nil || preview.Version == "" || preview.ReceiptRef != "" {
		t.Fatal("adoption preview", err)
	}
	a.Mode = "execute"
	if _, err := s.productionRework(t.Context(), a); err == nil {
		t.Fatal("unapproved candidate replaced the original")
	}
	a.ApprovalID = "approval"
	p := productionPayload{Action: a, Prepared: preview, AuthorizationRevision: h.AuthorizationRevision}
	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	a.Binding = &model.AgentProductionBinding{ID: "adopt", UserID: user, ProductionID: h.ID, RunID: a.RunID, StepID: a.StepID,
		OperationKey: a.OperationKey, Domain: a.Domain, Action: a.Action, ProjectID: id, ObjectID: a.ObjectID, ObjectVersion: preview.Version,
		InputDigest: productionInputDigest(p), ApprovalID: a.ApprovalID, PayloadJSON: string(raw)}
	if err := s.repo.Transaction(func(tx *repository.Repository) error { return reserveProductionAction(tx, a.Binding) }); err != nil {
		t.Fatal(err)
	}
	// The resource ID is unchanged. The approved bytes are not.
	if err := fake.db.Model(&model.Resource{}).Where("id = ?", row.ResourceID).UpdateColumn("ETag", "replaced").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.productionRework(t.Context(), a); err == nil {
		t.Fatal("a replaced candidate reused an earlier approval")
	}
	if err := fake.db.Model(&model.Resource{}).Where("id = ?", row.ResourceID).UpdateColumn("ETag", "").Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		got, err := s.productionRework(t.Context(), a)
		if err != nil || got.ReceiptRef != row.ID || got.Pending || got.Data.(map[string]any)["adopted"] != true {
			t.Fatal("adoption did not read the native result", got, err)
		}
	}
	takes, err := s.repo.DramaTakes(id, seg.ID, "video", 10)
	if err != nil || len(takes) != 2 || len(fake.requests) != 0 {
		t.Fatal("duplicate take, lost original or undesired purchase", err)
	}
}

func TestCloudAgentProductionAssetsBatchOrderReferences(t *testing.T) {
	s, db, h := budgetProductionFixture(t, 100)
	if err := db.AutoMigrate(&model.TaskResourceReference{}, &model.Resource{}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"sku-image", "output-a", "output-b"} {
		if err := db.Create(&model.Resource{ID: id, UserID: h.UserID, Kind: "image", Status: model.ResourceStatusReady}).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"a", "b"} {
		task := &model.Task{ID: "task-" + id, UserID: h.UserID, BillingOrderID: "order-" + id, Type: "canvas_image", Status: model.TaskStatusSucceeded}
		if err := db.Create(task).Error; err != nil {
			t.Fatal(err)
		}
		refs := []model.TaskResourceReference{
			{TaskID: task.ID, Role: model.TaskResourceInput, ResourceID: "sku-image"},
			{TaskID: task.ID, Role: model.TaskResourceResult, ResourceID: "output-" + id},
		}
		if err := db.Create(&refs).Error; err != nil {
			t.Fatal(err)
		}
		b := budgetDecision(id, 10)
		b.TaskID, b.OrderID = task.ID, task.BillingOrderID
		if id == "a" {
			if err := s.repo.CreateAgentProductionBinding(b); err != nil {
				t.Fatal(err)
			}
		}
		link := productionBudgetEntry(b, "allocation", "order-link-"+id, 10)
		link.TaskID, link.OrderID = task.ID, task.BillingOrderID
		if err := s.repo.CreateAgentProductionBinding(&link); err != nil {
			t.Fatal(err)
		}
	}
	lookup := func(user, production string, n int) {
		t.Helper()
		rows, err := s.repo.AgentProductionResourceLinks(user, production, "sku-image", 10)
		if err != nil || len(rows) != n {
			t.Fatalf("incorrect batch attribution: %+v %v", rows, err)
		}
		for _, row := range rows {
			if row.ResourceID != "output-a" && row.ResourceID != "output-b" {
				t.Fatalf("unknown result: %+v", row)
			}
		}
	}
	lookup(h.UserID, h.ID, 2)
	lookup("other", h.ID, 0)
	lookup(h.UserID, "other", 0)
	if err := db.Model(&model.Task{}).Where("id = ?", "task-b").UpdateColumn("billing_order_id", "new-order").Error; err != nil {
		t.Fatal(err)
	}
	lookup(h.UserID, h.ID, 1)
}

func TestCloudAgentProductionAssetsSelectiveHistory(t *testing.T) {
	s, db := newProjectAssetLinkTestService(t)
	if err := db.AutoMigrate(&model.ShotArtifact{}, &model.WorkflowInstance{}, &model.WorkflowStepInstance{}); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Millisecond)
	for _, record := range []any{
		&model.Project{ID: "p", Name: "A", UserID: "u", Status: model.ProjectStatusActive, Revision: 10},
		&model.Project{ID: "other", Name: "B", UserID: "u", Status: model.ProjectStatusActive},
		&model.Asset{ID: "a", UserID: "u", PrimaryVersionID: "draft", Category: model.AssetCategoryCharacter, Status: model.AssetVersionStatusDraft},
		&model.ProjectAssetLink{ID: "link", ProjectID: "p", AssetID: "a"},
		&model.ProjectAssetLink{ID: "link2", ProjectID: "other", AssetID: "a"},
		&model.AssetVersion{ID: "old", AssetID: "a", Status: model.AssetVersionStatusConfirmed, Version: 1},
		&model.AssetVersion{ID: "new", AssetID: "a", Status: model.AssetVersionStatusConfirmed, Version: 2, UpdatedAt: now},
		&model.AssetVersion{ID: "draft", AssetID: "a", Status: model.AssetVersionStatusDraft, Version: 3},
		&model.Shot{ID: "sh", ProjectID: "p", UnitID: "unit", Position: 1, CurrentRevisionID: "rev", Status: "draft"},
		&model.Shot{ID: "other-shot", ProjectID: "other", UnitID: "other-unit", CurrentRevisionID: "r2"},
		&model.Shot{ID: "locked", ProjectID: "p", UnitID: "unit", Position: 2, CurrentRevisionID: "rev3", Status: "approved"},
		&model.ShotAssetReference{ID: "link-a", ShotID: "sh", AssetVersionID: "old", Role: "reference", Status: "linked"},
		&model.ShotAssetReference{ID: "link-other", ShotID: "other-shot", AssetVersionID: "old", Role: "reference", Status: "linked"},
		&model.ShotAssetReference{ID: "link-locked", ShotID: "locked", AssetVersionID: "old", Role: "reference", Status: "linked"},
		&model.ShotArtifact{ID: "file", ProjectID: "p", UnitID: "unit", ShotID: "sh", RevisionID: "rev", Type: "video", Selected: true, ResourceID: "video", Status: "ready"},
		&model.Resource{ID: "video", UserID: "u", Kind: "video", Status: model.ResourceStatusReady},
	} {
		if err := db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	a := productionAction{Mode: "read", Action: "impact", Domain: "assets", ProductionID: "prod", ProjectID: "p", UserID: "u", ObjectID: "a", Params: []byte(`{"kind":"project","limit":1}`), State: &cloudAgentRuntime{Request: CloudAgentRequest{Production: &AgentProductionIntent{ID: "prod", ProjectID: "p"}}}}
	historyReq := a
	historyReq.Action = "read"
	historyResult, err := s.productionAssets(t.Context(), historyReq)
	if err != nil {
		t.Fatal(err)
	}
	history := historyResult.Data.(map[string]any)["confirmedHistory"].([]map[string]any)
	if len(history) != 1 || history[0]["versionId"] != "old" {
		t.Fatalf("history must only include older confirmed versions: %v", history)
	}
	result, err := s.productionAssets(t.Context(), a)
	if err != nil {
		t.Fatal(err)
	}
	data := result.Data.(map[string]any)
	row := data["items"].([]map[string]any)[0]
	if result.Version == "" || data["total"] != 2 || data["confirmedVersionId"] != "new" || row["referenceId"] != "link-a" || row["resourceId"] != "video" || row["protected"] != true || row["versionDiffers"] != true {
		t.Fatalf("incorrect impact %+v", data)
	}
	next := a
	next.Params = []byte(`{"kind":"project","limit":1,"offset":1}`)
	if _, err := s.productionAssets(t.Context(), next); err == nil {
		t.Fatal("unversioned second page permitted")
	}
	next.Version = result.Version
	second, err := s.productionAssets(t.Context(), next)
	if err != nil || second.Data.(map[string]any)["items"].([]map[string]any)[0]["referenceId"] != "link-locked" {
		t.Fatalf("second page %v, %v", second, err)
	}
	for _, invalid := range []productionAction{func() productionAction { v := a; v.UserID = "peer"; return v }(), func() productionAction { v := a; v.ProjectID = "other"; return v }(), func() productionAction { v := a; v.Mode = "execute"; return v }()} {
		if _, err := s.productionAssets(t.Context(), invalid); err == nil {
			t.Fatal("invalid impact request accepted")
		}
	}
	change := func(old, new string, restore ...string) error {
		return s.repo.AdoptProductionShotAsset("u", "p", "sh", "rev", "link-a", old, new, now, restore...)
	}
	expectConflict := func(err error) {
		t.Helper()
		if !errors.Is(err, repository.ErrProjectAssetVersionChanged) {
			t.Fatalf("expected binding conflict, got %v", err)
		}
	}
	expectConflict(change("old", "new"))
	expectConflict(s.repo.AdoptProductionShotAsset("u", "p", "locked", "rev3", "link-locked", "old", "new", now))
	if err := db.Model(&model.ShotArtifact{}).Where("id = ?", "file").Updates(map[string]any{"selected": false, "status": "running"}).Error; err != nil {
		t.Fatal(err)
	}
	expectConflict(change("old", "new"))
	if err := db.Model(&model.ShotArtifact{}).Where("id = ?", "file").Update("status", "ready").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.productionAssets(t.Context(), next); err == nil {
		t.Fatal("stale impact page reused")
	}
	expectConflict(change("old", "draft"))
	if err := change("old", "new"); err != nil {
		t.Fatal(err)
	}
	if err := change("old", "new"); err != nil {
		t.Fatalf("replay: %v", err)
	}
	var candidate model.ShotArtifact
	if err := db.First(&candidate, "id = ?", "file").Error; err != nil || candidate.Status != "stale" || candidate.ResourceID != "video" {
		t.Fatalf("candidate changed %v", err)
	}
	previous, err := s.repo.AgentShotAssetReference("u", "other", "other-shot", "link-other")
	if err != nil || previous.AssetVersionID != "old" {
		t.Fatalf("cross-project write: %+v %v", previous, err)
	}
	pr, err := s.repo.ProjectForUser("u", "p")
	if err != nil || pr.Revision != 11 {
		t.Fatalf("duplicate version bump: %+v %v", pr, err)
	}
	expectConflict(change("new", "old"))
	expectConflict(change("new", "old", "new", now.Add(time.Minute).Format(time.RFC3339Nano)))
	expectConflict(change("new", "draft", "new", now.Format(time.RFC3339Nano)))
	if err := change("new", "old", "new", now.Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
}

func TestCloudAgentProductionAssetsLookAndTail(t *testing.T) {
	s, db := newProjectAssetLinkTestService(t)
	if err := db.AutoMigrate(&model.SystemSetting{}, &model.DramaProduction{}, &model.DramaCast{}, &model.DramaEpisode{}, &model.DramaShot{}, &model.DramaSegment{}, &model.DramaTake{}, &model.DramaJob{}, &model.DramaDependencySnapshot{}); err != nil {
		t.Fatal(err)
	}
	for _, record := range []any{
		&model.Project{ID: "p", Name: "P", Type: "short-drama", UserID: "u", Status: model.ProjectStatusActive},
		&model.DramaProduction{ProjectID: "p", UserID: "u", Revision: 3},
		&model.DramaCast{ID: "hero", ProjectID: "p", Name: "甲", Kind: "character", Revision: 1},
		&model.DramaCast{ID: "suit", ProjectID: "p", Name: "西装", ParentID: "hero", Kind: "character", Locked: true, Revision: 2},
		&model.DramaEpisode{ID: "ep", ProjectID: "p", Number: 1, Approved: true, Revision: 1},
		&model.DramaShot{ID: "close", ProjectID: "p", EpisodeID: "ep", SegmentIndex: 1, Position: 1, CastIDsJSON: `["hero"]`, LookCastIDsJSON: `["suit"]`},
		&model.DramaShot{ID: "other", ProjectID: "p", EpisodeID: "ep", SegmentIndex: 2, Position: 2, CastIDsJSON: `["hero"]`},
		&model.DramaShot{ID: "unrelated", ProjectID: "p", EpisodeID: "ep", SegmentIndex: 3, Position: 3, CastIDsJSON: `["suit2"]`},
		&model.DramaSegment{ID: "a", ProjectID: "p", EpisodeID: "ep", SegmentIndex: 1, Revision: 1, VideoResourceID: "clip1", TailFrameResourceID: "tail"},
		&model.DramaSegment{ID: "b", ProjectID: "p", EpisodeID: "ep", SegmentIndex: 2, Revision: 1, VideoResourceID: "clip2", TailFrameResourceID: "unused"},
		&model.DramaSegment{ID: "c", ProjectID: "p", EpisodeID: "ep", SegmentIndex: 3, Revision: 1, VideoResourceID: "clip3"},
		&model.DramaTake{ID: "take2", ProjectID: "p", Kind: "video", OwnerID: "b", TaskID: "t2", ResourceID: "clip2"},
		&model.DramaTake{ID: "take3", ProjectID: "p", Kind: "video", OwnerID: "c", TaskID: "t3", ResourceID: "rejected"},
		&model.DramaDependencySnapshot{ID: "d2", UserID: "u", ProjectID: "p", EpisodeID: "ep", SegmentID: "b", TaskID: "t2", Kind: "first_frame", ResourceID: "tail"},
		&model.DramaDependencySnapshot{ID: "d3", UserID: "u", ProjectID: "p", EpisodeID: "ep", SegmentID: "c", TaskID: "t3", Kind: "first_frame", ResourceID: "unused"},
	} {
		if err := db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	a := productionAction{Mode: "read", Action: "impact", Domain: "assets", ProductionID: "prod", ProjectID: "p", UserID: "u", ObjectID: "suit", Params: []byte(`{"kind":"drama","facet":"appearance"}`), State: &cloudAgentRuntime{Request: CloudAgentRequest{Production: &AgentProductionIntent{ID: "prod", ProjectID: "p"}}}}
	read := func() []map[string]any {
		t.Helper()
		r, err := s.productionAssets(t.Context(), a)
		if err != nil {
			t.Fatal(err)
		}
		return r.Data.(map[string]any)["items"].([]map[string]any)
	}
	if rows := read(); len(rows) != 2 || rows[0]["shotId"] != "close" || rows[0]["protected"] != true || rows[1]["dependsOnSegmentId"] != "a" || rows[1]["evidence"] != "tail_frame" {
		t.Fatalf("unrelated or obsolete dependency: %+v", rows)
	}
	a.ObjectID = "hero"
	if rows := read(); len(rows) != 1 || rows[0]["shotId"] != "other" {
		t.Fatalf("base outfit superseded: %+v", rows)
	}
}
