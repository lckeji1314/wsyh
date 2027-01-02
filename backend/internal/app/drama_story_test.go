package app

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

func TestDramaStoryFactLifecycleAndIsolation(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewEvery).Project.ID
	const user = "usr-drama"
	ep := model.DramaEpisode{ID: "ep-a", ProjectID: project, Number: 1, Revision: 1, Title: "旧时光", ShotCount: 1}
	sh := model.DramaShot{ID: "shot-a", EpisodeID: ep.ID, ProjectID: project, Scene: "街头", CastIDsJSON: `["lead"]`, LookCastIDsJSON: `["coat"]`}
	for _, row := range []any{
		&ep, &sh,
		&model.DramaCast{ID: "lead", ProjectID: project, Name: "林晚", Kind: "character"},
		&model.DramaCast{ID: "coat", ProjectID: project, Name: "林晚", Kind: "character", ParentID: "lead", LookName: "风衣"},
	} {
		if err := fake.db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	get := func() DramaStoryBoard {
		t.Helper()
		board, err := svc.DramaStoryFacts(user, project, ep.ID)
		if err != nil {
			t.Fatal(err)
		}
		return board
	}
	board := get()
	if len(board.Facts) != 2 || board.Facts[0].ID != "" || board.Facts[0].Origin != "derived" || board.Facts[0].SourceHash == "" {
		t.Fatalf("expected two traceable candidates: %+v", board)
	}
	req := DramaStoryFactRequest{EpisodeID: ep.ID, ShotID: sh.ID, SubjectID: "lead", Predicate: "look", Value: "风衣", StoryOrder: 1, Status: "confirmed", SourceHash: board.Facts[0].SourceHash}
	saved, err := svc.WriteDramaStoryFact(user, project, "", req)
	if err != nil || saved.Revision != 1 || saved.ID == "" || saved.SourceStale {
		t.Fatalf("save: %+v %v", saved, err)
	}
	duplicate, err := svc.WriteDramaStoryFact(user, project, "", req)
	if err != nil || duplicate.ID != saved.ID {
		t.Fatalf("duplicate submission: %+v %v", duplicate, err)
	}
	if _, err := svc.DramaStoryHistory("someone-else", project, saved.ID); err == nil {
		t.Fatal("other user should not see history")
	}
	req.ExpectedRevision, req.Value = &saved.Revision, "黑色风衣"
	corrected, err := svc.WriteDramaStoryFact(user, project, saved.ID, req)
	if err != nil || corrected.Revision != 2 {
		t.Fatalf("correction: %+v %v", corrected, err)
	}
	var conflict *AppError
	if _, err = svc.WriteDramaStoryFact(user, project, saved.ID, req); !errors.As(err, &conflict) || conflict.Status != 409 {
		t.Fatalf("stale edit must conflict: %v", err)
	}
	history, err := svc.DramaStoryHistory(user, project, saved.ID)
	if err != nil || len(history.Facts) != 2 || history.Facts[1].Value != "风衣" || history.Facts[0].Value != "黑色风衣" {
		t.Fatalf("missing history: %+v %v", history, err)
	}
	if err := fake.db.Model(&sh).Update("dialogue", "天黑了").Error; err != nil {
		t.Fatal(err)
	}
	stale := get()
	if !stale.Facts[0].SourceStale || stale.Facts[0].CurrentSourceHash == req.SourceHash || len(stale.Issues) == 0 {
		t.Fatalf("stale evidence not detected: %+v", stale)
	}
	req.ExpectedRevision = &corrected.Revision
	if _, err := svc.WriteDramaStoryFact(user, project, saved.ID, req); !errors.As(err, &conflict) || conflict.Status != 409 {
		t.Fatalf("stale source must conflict: %v", err)
	}
	req.SourceHash = stale.Facts[0].CurrentSourceHash
	rebased, err := svc.WriteDramaStoryFact(user, project, saved.ID, req)
	if err != nil || rebased.SourceStale || rebased.Revision != 3 {
		t.Fatalf("rebind: %+v %v", rebased, err)
	}
	req.ExpectedRevision, req.SubjectID = &rebased.Revision, "not-owned"
	if _, err := svc.WriteDramaStoryFact(user, project, saved.ID, req); err == nil {
		t.Fatal("foreign cast accepted")
	}
	if err := fake.db.Delete(&sh).Error; err != nil {
		t.Fatal(err)
	}
	req.Status = "withdrawn"
	withdrawn, err := svc.WriteDramaStoryFact(user, project, saved.ID, req)
	if err != nil || withdrawn.Status != "withdrawn" || withdrawn.SubjectID != saved.SubjectID || !withdrawn.SourceStale {
		t.Fatalf("withdrawal lost evidence: %+v %v", withdrawn, err)
	}
	if len(fake.requests) != 0 {
		t.Fatalf("review unexpectedly submitted %d tasks", len(fake.requests))
	}
}

func TestDramaStoryCrossEpisodePreflightAndRelevantCast(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewEvery).Project.ID
	var casts []model.DramaCast
	for i := range 35 {
		casts = append(casts, model.DramaCast{ID: fmt.Sprintf("c%d", i), ProjectID: project, Kind: "character", Name: fmt.Sprintf("配角%d", i)})
	}
	casts = append(casts, model.DramaCast{ID: "lead", ProjectID: project, Kind: "character", Name: "林晚", AliasesJSON: `["阿晚"]`})
	if err := fake.db.Create(&casts).Error; err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 3; i++ {
		ep := model.DramaEpisode{ID: fmt.Sprintf("ep-%d", i), ProjectID: project, Number: i, Revision: 1, Title: "身份", ShotCount: 1}
		if err := fake.db.Create(&ep).Error; err != nil {
			t.Fatal(err)
		}
	}
	revision := int64(1)
	add := func(ep string, order int, predicate, subject, topic, value string) DramaStoryFactView {
		t.Helper()
		row, err := svc.WriteDramaStoryFact("usr-drama", project, "", DramaStoryFactRequest{
			EpisodeID: ep, ExpectedEpisodeRevision: &revision, SubjectID: subject, Predicate: predicate, Topic: topic, Value: value, StoryOrder: order, Status: "confirmed",
		})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	late := add("ep-2", 2, "knowledge", "lead", "兄长身份", "知情")
	audience := add("ep-2", 2, "audience", "", "兄长身份", "已揭示")
	add("ep-3", 1, "timeline", "", "", "闪回")
	snapshot, err := svc.loadDramaStorySnapshot(project, "ep-3")
	if err != nil {
		t.Fatal(err)
	}
	shot := model.DramaShot{ID: "shot", EpisodeID: "ep-3", Speaker: "阿晚", Dialogue: "我知道兄长身份。"}
	findings, versions := snapshot.preflight([]model.DramaShot{shot})
	if len(findings) != 1 || findings[0].Code != "story_knowledge_early" || findings[0].Blocking || versions[late.ID] != 1 || versions[audience.ID] != 1 {
		t.Fatalf("wrong scope: %+v %+v", findings, versions)
	}
	if ctx := snapshot.segmentContext([]model.DramaShot{shot}); !strings.Contains(ctx, "观众知情") || strings.Contains(ctx, "角色知情") {
		t.Fatalf("knowledge leaked into flashback: %s", ctx)
	}
	run := &dramaRun{s: svc, project: &model.Project{ID: project}, casts: casts}
	scope, _, err := run.storyScope(snapshot.episode, []production.Chapter{{Text: "阿晚回忆往事。"}})
	if err != nil || !slices.ContainsFunc(scope.casts, func(c model.DramaCast) bool { return c.ID == "lead" }) || len(scope.casts) != 1 {
		t.Fatalf("irrelevant cast displaced the lead: %+v %v", scope, err)
	}
	other := add("ep-1", 1, "state", "c5", "", "受伤")
	focused, err := svc.loadDramaStorySnapshot(project, "ep-3", shot)
	if err != nil || focused.byID[other.ID].ID != "" {
		t.Fatalf("included unrelated actor: %v", err)
	}
	scoped, scopedIDs := focused.preflight([]model.DramaShot{shot})
	if preflightDigest(scoped, scopedIDs) != preflightDigest(findings, versions) {
		t.Fatalf("transaction and episode disagree: %+v %+v", scopedIDs, scoped)
	}
}

func TestDramaStoryInvalidatesOnlyAdoptedDependencies(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewEvery).Project.ID
	const user = "usr-drama"
	ep := model.DramaEpisode{ID: "story-source", ProjectID: project, Number: 1, Revision: 1, Title: "来源"}
	linked := model.DramaEpisode{ID: "story-linked", ProjectID: project, Number: 2, Revision: 1, Stage: model.DramaEpisodeDone, FinalResourceID: "final"}
	if err := fake.db.Create(&[]model.DramaEpisode{ep, linked}).Error; err != nil {
		t.Fatal(err)
	}
	req := DramaStoryFactRequest{EpisodeID: ep.ID, Predicate: "season", Value: "秋", StoryOrder: 1, Status: "confirmed", ExpectedEpisodeRevision: &ep.Revision}
	fact, err := svc.WriteDramaStoryFact(user, project, "", req)
	if err != nil {
		t.Fatal(err)
	}
	for i, label := range []string{"historical", "adopted"} {
		task := label + "-task"
		resource := label + "-resource"
		seg := model.DramaSegment{ID: label, ProjectID: project, EpisodeID: linked.ID, SegmentIndex: i, Revision: 1, VideoResourceID: resource, VideoStatus: model.DramaMediaReady}
		if i == 0 {
			seg.VideoResourceID = "independent"
		}
		for _, row := range []any{
			&seg,
			&model.DramaTake{ID: label + "-take", ProjectID: project, OwnerID: label, TaskID: task, Kind: "video", ResourceID: resource},
			&model.DramaDependencySnapshot{ID: label + "-dep", UserID: user, ProjectID: project, EpisodeID: linked.ID, SegmentID: label, TaskID: task, Kind: "fact", FactID: fact.ID, InputRevision: 1, Revision: 1},
		} {
			if err := fake.db.Create(row).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	verify := func(want bool) {
		t.Helper()
		ready, err := dramaRenderStoryCurrent(svc.repo, user, project, linked.ID)
		if err != nil || ready != want {
			t.Fatalf("render proof ready=%t, want %t: %v", ready, want, err)
		}
	}
	verify(true)
	if err := fake.db.Model(&ep).Update("title", "新来源").Error; err != nil {
		t.Fatal(err)
	}
	verify(false)
	req.ExpectedRevision, req.Value = &fact.Revision, "冬"
	if _, err := svc.WriteDramaStoryFact(user, project, fact.ID, req); err != nil {
		t.Fatal(err)
	}
	verify(false)
	segments, err := svc.repo.DramaSegments(linked.ID)
	if err != nil || len(segments) != 2 || segments[0].VideoStatus != model.DramaMediaReady || segments[1].VideoStatus != model.DramaMediaStale || segments[1].VideoResourceID != "adopted-resource" {
		t.Fatalf("affected wrong videos: %+v %v", segments, err)
	}
	updated, err := svc.repo.DramaEpisode(project, linked.ID)
	if err != nil || !updated.FinalStale || updated.FinalResourceID != "final" || updated.Revision <= linked.Revision || len(fake.requests) != 0 {
		t.Fatalf("unexpected lost result or new task: %+v %v", updated, err)
	}
}
