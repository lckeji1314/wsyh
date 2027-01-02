package app

import (
	"errors"
	"slices"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestDramaPreflightGatesOnlyMatchingRevision(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project
	userID := project.UserID
	ep := model.DramaEpisode{ID: newID(), ProjectID: project.ID, Number: 1, Stage: model.DramaEpisodeVideo, ShotCount: 2}
	seg := model.DramaSegment{ID: newID(), ProjectID: project.ID, EpisodeID: ep.ID, Revision: 3, PromptStatus: model.DramaMediaReady, VideoPrompt: "林晚推开门，走进客厅。", VideoStatus: model.DramaMediaQueued}
	casts := []model.DramaCast{
		{ID: "lin", ProjectID: project.ID, Kind: "character", Name: "林晚", ImageStatus: model.DramaMediaReady, ImageResourceID: fake.resource(userID, "image", "image/png")},
		{ID: "rain", ProjectID: project.ID, Kind: "character", Name: "林晚", ParentID: "lin", LookName: "雨衣", ImageStatus: model.DramaMediaReady, ImageResourceID: fake.resource(userID, "image", "image/png")},
	}
	shots := []model.DramaShot{
		{ID: newID(), EpisodeID: ep.ID, ProjectID: project.ID, Position: 0, Scene: "客厅", CastIDsJSON: `["lin"]`, Action: "林晚推开门", DurationMs: 2000},
		{ID: newID(), EpisodeID: ep.ID, ProjectID: project.ID, Position: 1, Scene: "客厅", CastIDsJSON: `["lin"]`, LookCastIDsJSON: `["rain"]`, Action: "她走进客厅", DurationMs: 3000},
	}
	job := model.DramaJob{ID: newID(), EpisodeID: ep.ID, ProjectID: project.ID, Kind: model.DramaJobSegmentVideo, Status: model.DramaJobQueued, ShotID: seg.ID, PayloadJSON: encodeDramaRevision(seg.Revision)}
	for _, value := range []any{&ep, &seg, &casts, &shots, &job} {
		if err := fake.db.Create(value).Error; err != nil {
			t.Fatal(err)
		}
	}
	checkReq := DramaPreflightRequest{EpisodeID: ep.ID, SegmentID: seg.ID}
	check := func() DramaSegmentPreflight {
		t.Helper()
		view, err := svc.DramaPreflight(userID, project.ID, checkReq)
		if err != nil || len(view.Segments) != 1 {
			t.Fatalf("read preflight: %+v, %v", view, err)
		}
		return view.Segments[0]
	}
	getRun := func() *dramaRun {
		t.Helper()
		p, err := svc.repo.DramaProduction(project.ID)
		if err != nil {
			t.Fatal(err)
		}
		r := &dramaRun{s: svc, project: &project, production: p, settings: parseDramaSettings(p.SettingsJSON)}
		if err := r.loadCasts(); err != nil {
			t.Fatal(err)
		}
		return r
	}
	got := check()
	if got.Status != "blocked" || !slices.ContainsFunc(got.Issues, func(item DramaPreflightIssue) bool {
		return item.Code == "multiple_looks_lin" && item.ShotID == shots[1].ID && item.Waivable
	}) {
		t.Fatalf("missing look change evidence: %+v", got)
	}
	if _, _, err := getRun().submitSegmentVideo(&job); !errors.Is(err, errDramaVideoWaiting) || len(fake.requests) != 0 {
		t.Fatalf("blocked request was dispatched: requests=%d err=%v", len(fake.requests), err)
	}
	waive := true
	decision := ReviewDramaPreflightRequest{DramaPreflightRequest: checkReq, Fingerprint: got.Fingerprint, Code: "multiple_looks_lin", ShotID: shots[1].ID, Waive: &waive, Reason: "剧情需要在门前换装"}
	if _, err := svc.ReviewDramaPreflight("another-user", project.ID, decision); err == nil {
		t.Fatal("foreign user accepted")
	}
	if _, err := svc.ReviewDramaPreflight(userID, project.ID, decision); err != nil {
		t.Fatal(err)
	}
	accepted := check()
	if accepted.Status == "blocked" {
		t.Fatalf("review did not release this exact shot: %+v", accepted)
	}
	if _, err := svc.ReviewDramaPreflight(userID, project.ID, decision); err == nil {
		t.Fatal("duplicate review must conflict")
	}
	waive = false
	if _, err := svc.ReviewDramaPreflight(userID, project.ID, decision); err != nil {
		t.Fatal(err)
	}
	if err := verifyDramaPreflight(svc.repo, project.ID, ep.ID, seg.ID, accepted.guard); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("withdrawn review still valid at dispatch: %v", err)
	}
	waive = true
	if _, err := svc.ReviewDramaPreflight(userID, project.ID, decision); err != nil {
		t.Fatal(err)
	}
	task, skip, err := getRun().submitSegmentVideo(&job)
	if err != nil || skip || task == nil || len(fake.requests) != 1 {
		t.Fatalf("expected one approved request: %v, %v", skip, err)
	}
	if err := svc.repo.Transaction(func(tx *repository.Repository) error { return bindDramaPreflight(tx, &job, task.ID) }); err != nil {
		t.Fatal(err)
	}
	history, err := svc.DramaDependencies(userID, project.ID, ep.ID, seg.ID)
	if err != nil || len(history.Snapshots) != 1 || history.Snapshots[0].TaskID != task.ID || history.Snapshots[0].Fingerprint != accepted.Fingerprint {
		t.Fatalf("dependency history: %+v %v", history, err)
	}
	if !slices.ContainsFunc(history.Snapshots[0].Dependencies, func(row model.DramaDependencySnapshot) bool {
		return row.Kind == "image" && row.ResourceID == casts[1].ImageResourceID
	}) {
		t.Fatalf("missing actual image dependency: %+v", history)
	}
	if _, err := svc.DramaDependencies("other-user", project.ID, ep.ID, seg.ID); err == nil {
		t.Fatal("foreign history was visible")
	}
	if _, err := svc.DramaDependencies(userID, project.ID, newID(), seg.ID); err == nil {
		t.Fatal("history accepted a different episode")
	}
	if err := fake.db.Model(&casts[1]).Update("image_resource_id", fake.resource(userID, "image", "image/png")).Error; err != nil {
		t.Fatal(err)
	}
	if err := verifyDramaPreflight(svc.repo, project.ID, ep.ID, seg.ID, job.Preflight); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("late swap bypassed final check: %v", err)
	}
	if check().Status != "blocked" {
		t.Fatal("swapped image reused a stale waiver")
	}
	waive = false
	if _, err := svc.ReviewDramaPreflight(userID, project.ID, decision); err == nil {
		t.Fatal("stale snapshot accepted")
	}
}

func TestDramaPreflightAutomaticVoiceAndExplicitOptOut(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project
	cast := model.DramaCast{ID: newID(), ProjectID: project.ID, Kind: "character", Name: "林晚", AliasesJSON: `["晚晚"]`, VoiceSampleResourceID: fake.resource(project.UserID, "audio", "audio/wav")}
	ep := model.DramaEpisode{ID: newID(), ProjectID: project.ID, Number: 1}
	if err := fake.db.Create(&ep).Error; err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Create(&cast).Error; err != nil {
		t.Fatal(err)
	}
	for i, mode := range []string{"", "[]", "", ""} {
		seg := model.DramaSegment{ID: newID(), ProjectID: project.ID, EpisodeID: ep.ID, SegmentIndex: i, AudioCastIDsJSON: mode, VideoStatus: model.DramaMediaReady, VideoResourceID: newID()}
		shot := model.DramaShot{ID: newID(), ProjectID: project.ID, EpisodeID: ep.ID, SegmentIndex: i, Position: i, Speaker: "晚晚（画外音）", Dialogue: "回家。"}
		if err := fake.db.Create(&seg).Error; err != nil {
			t.Fatal(err)
		}
		if err := fake.db.Create(&shot).Error; err != nil {
			t.Fatal(err)
		}
		if i >= 2 {
			take := model.DramaTake{ID: newID(), ProjectID: project.ID, OwnerID: seg.ID, ResourceID: seg.VideoResourceID, TaskID: newID(), Kind: "video"}
			if err := fake.db.Create(&take).Error; err != nil {
				t.Fatal(err)
			}
			row := model.DramaDependencySnapshot{ID: newID(), ProjectID: project.ID, UserID: project.UserID, EpisodeID: ep.ID, SegmentID: seg.ID, TaskID: take.TaskID, Kind: "shot", ShotID: shot.ID}
			if i == 3 {
				row.Kind, row.CastID, row.ResourceID = "audio", cast.ID, cast.VoiceSampleResourceID
			}
			if err := svc.repo.SaveDramaDependencies([]model.DramaDependencySnapshot{row}); err != nil {
				t.Fatal(err)
			}
		}
	}
	got, err := svc.repo.DramaShotsReferencingCast(project.ID, cast.ID)
	if err != nil || len(got) != 2 || got[0].SegmentIndex != 0 || got[1].SegmentIndex != 3 {
		t.Fatalf("expected legacy alias and actual sent voice only: %+v, %v", got, err)
	}
}

func TestDramaPreflightCannotWaiveBrokenBindings(t *testing.T) {
	view := DramaSegmentPreflight{}
	view.inspectLooks(dramaSegmentDraft{shots: []model.DramaShot{{ID: "shot", CastIDsJSON: `["missing"]`}}}, model.DramaSegment{}, DramaSegmentRequest{}, nil)
	view.classify()
	if view.Status != "blocked" || len(view.Issues) != 1 || view.Issues[0].Waivable || !strings.Contains(view.Issues[0].Evidence, "missing") {
		t.Fatalf("invalid binding should be a hard block: %+v", view)
	}
}
