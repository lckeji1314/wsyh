package app

import (
	"errors"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

func testDramaReviewInput(t *testing.T, s *Service, userID, projectID, episodeID string) ApproveDramaEpisodeRequest {
	t.Helper()
	detail, err := s.DramaEpisodeDetail(userID, projectID, episodeID)
	if err != nil {
		t.Fatal(err)
	}
	request := ApproveDramaEpisodeRequest{Revision: &detail.Episode.Revision, ReviewSnapshot: detail.ReviewSnapshot}
	if detail.Episode.Stage == model.DramaEpisodeDone {
		request.FinalResourceID = detail.Episode.FinalResourceID
	}
	return request
}

func testDramaChapterStamp(t *testing.T, s *Service, projectID, chapterID string) *time.Time {
	t.Helper()
	chapter, err := s.repo.ProjectUnit(projectID, chapterID)
	if err != nil {
		t.Fatal(err)
	}
	return &chapter.UpdatedAt
}

func testDramaShotStamp(t *testing.T, s *Service, projectID, shotID string) *time.Time {
	t.Helper()
	shot, err := s.repo.DramaShot(projectID, shotID)
	if err != nil {
		t.Fatal(err)
	}
	return &shot.UpdatedAt
}

func TestDramaReviewRejectsChangedPromptWithoutEpisodeRevisionBump(t *testing.T) {
	s, fake := newDramaTestService(t)
	const owner = "usr-drama"
	project := createTestDrama(t, s, DramaReviewEvery).Project.ID
	runDramaTicks(t, s, project, 24)
	ep, err := s.repo.DramaEpisodeByNumber(project, 1)
	if err != nil {
		t.Fatal(err)
	}
	req := testDramaReviewInput(t, s, owner, project, ep.ID)
	if req.ReviewSnapshot == "" {
		t.Fatal("missing episode review snapshot")
	}
	_, err = s.ApproveDramaEpisode(owner, project, ep.ID, ApproveDramaEpisodeRequest{Revision: req.Revision})
	assertSkillRuntimeStatus(t, err, 400)
	segments, err := s.repo.DramaSegments(ep.ID)
	if err != nil || len(segments) == 0 {
		t.Fatalf("segments: %v", err)
	}
	if err := s.repo.UpdateDramaSegmentFields(segments[0].ID, map[string]any{"video_prompt": "另一标签页的提示词"}); err != nil {
		t.Fatal(err)
	}
	_, err = s.ApproveDramaEpisode(owner, project, ep.ID, req)
	assertSkillRuntimeStatus(t, err, 409)
	runDramaTicks(t, s, project, 2)
	if fake.byKind["video"] != 0 {
		t.Fatal("stale confirmation released videos")
	}
	current := testDramaReviewInput(t, s, owner, project, ep.ID)
	if *current.Revision != *req.Revision || current.ReviewSnapshot == req.ReviewSnapshot {
		t.Fatal("prompt edit did not invalidate the reviewed content")
	}
	if _, err = s.ApproveDramaEpisode(owner, project, ep.ID, current); err != nil {
		t.Fatal(err)
	}
	_, err = s.ApproveDramaEpisode(owner, project, ep.ID, current)
	assertSkillRuntimeStatus(t, err, 409)
}

func TestDramaSampleApprovalBindsFinalAndRechecksBeforeDispatch(t *testing.T) {
	s, fake := newDramaTestService(t)
	const owner = "usr-drama"
	project := createTestDrama(t, s, DramaReviewSample).Project.ID
	runDramaTicks(t, s, project, 24)
	summary, err := s.DramaSummary(owner, project)
	if err != nil || len(summary.Episodes) < 2 {
		t.Fatalf("summary: %v", err)
	}
	row := summary.Episodes[0]
	first := saveTestDramaFinal(t, s, fake, project, row)
	review := testDramaReviewInput(t, s, owner, project, row.ID)
	wrong := review
	wrong.FinalResourceID = "different-resource"
	_, err = s.ApproveDramaEpisode(owner, project, row.ID, wrong)
	assertSkillRuntimeStatus(t, err, 409)
	if _, err = s.ApproveDramaEpisode(owner, project, row.ID, review); err != nil {
		t.Fatal(err)
	}
	approved, err := s.repo.DramaProduction(project)
	if err != nil || !approved.SampleApproved || approved.SampleResourceID != first.FinalResourceID {
		t.Fatalf("sample binding: %+v %v", approved, err)
	}
	job := &model.DramaJob{ProjectID: project, EpisodeID: summary.Episodes[1].ID, Kind: model.DramaJobSegmentVideo}
	settings := parseDramaSettings(approved.SettingsJSON)
	if err := checkDramaSampleDispatch(s.repo, approved, job, settings); err != nil {
		t.Fatal(err)
	}
	row.Revision = first.Revision
	saveTestDramaFinal(t, s, fake, project, row)
	if err := checkDramaSampleDispatch(s.repo, approved, job, settings); !errors.Is(err, errDramaVideoWaiting) {
		t.Fatalf("old in-memory approval authorized dispatch after replacement: %v", err)
	}
	_, err = s.ApproveDramaEpisode(owner, project, row.ID, review)
	assertSkillRuntimeStatus(t, err, 409)
	summary, err = s.DramaSummary(owner, project)
	if err != nil || summary.Production.SampleApproved {
		t.Fatalf("new final inherited stale approval: %v", err)
	}
	runDramaTicks(t, s, project, 2)
	if fake.byKind["video"] != 2 {
		t.Fatal("replacement sample must remain gated")
	}
	current := testDramaReviewInput(t, s, owner, project, row.ID)
	if _, err := s.ApproveDramaEpisode(owner, project, row.ID, current); err != nil {
		t.Fatal(err)
	}
	inserted, err := s.AddDramaEpisode(owner, project, AddDramaEpisodeRequest{
		AnchorEpisodeID: row.ID, Position: "before", SourceFormat: "script", Text: "序章。她看向门外。",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteDramaEpisode(owner, project, inserted.Episode.ID, ""); err != nil {
		t.Fatal(err)
	}
	// 恢复原来的集序不等于恢复当时批准的制作范围。
	restored, err := s.repo.DramaProduction(project)
	if err != nil || restored.SampleApproved || restored.SampleEpisodeID != "" || restored.SampleResourceID != "" {
		t.Fatalf("reordering restored old sample grant: %+v %v", restored, err)
	}
}

func TestDramaEditRequiresCurrentChapterAndShotVersion(t *testing.T) {
	s, _ := newDramaTestService(t)
	const owner = "usr-drama"
	project := createTestDrama(t, s, DramaReviewEvery).Project.ID
	runDramaTicks(t, s, project, 24)
	ep, err := s.repo.DramaEpisodeByNumber(project, 1)
	if err != nil {
		t.Fatal(err)
	}
	detail, err := s.DramaEpisodeDetail(owner, project, ep.ID)
	if err != nil || len(detail.Chapters) == 0 || len(detail.Shots) == 0 {
		t.Fatalf("detail: %v", err)
	}
	ref, shot := detail.Chapters[0], detail.Shots[0]
	first, stale := "先保存的人工稿", "另一个窗口的旧稿"
	_, err = s.UpdateDramaChapter(owner, project, ref.ID, UpdateDramaChapterRequest{Text: &first})
	assertSkillRuntimeStatus(t, err, 400)
	saved, err := s.UpdateDramaChapter(owner, project, ref.ID, UpdateDramaChapterRequest{Text: &first, ExpectedUpdatedAt: &ref.UpdatedAt})
	if err != nil || !saved.UpdatedAt.Equal(*testDramaChapterStamp(t, s, project, ref.ID)) {
		t.Fatalf("chapter save: %v", err)
	}
	_, err = s.UpdateDramaChapter(owner, project, ref.ID, UpdateDramaChapterRequest{Text: &stale, ExpectedUpdatedAt: &ref.UpdatedAt})
	assertSkillRuntimeStatus(t, err, 409)
	_, err = s.UpdateDramaShot(owner, project, shot.ID, UpdateDramaShotRequest{Action: &first})
	assertSkillRuntimeStatus(t, err, 400)
	updated, err := s.UpdateDramaShot(owner, project, shot.ID, UpdateDramaShotRequest{Action: &first, ExpectedUpdatedAt: &shot.UpdatedAt})
	if err != nil || !updated.UpdatedAt.Equal(*testDramaShotStamp(t, s, project, shot.ID)) {
		t.Fatalf("shot save: %v", err)
	}
	_, err = s.UpdateDramaShot(owner, project, shot.ID, UpdateDramaShotRequest{Action: &stale, ExpectedUpdatedAt: &shot.UpdatedAt})
	assertSkillRuntimeStatus(t, err, 409)
	chapter, err := s.repo.ProjectUnit(project, ref.ID)
	if err != nil || chapter.SourceText != first {
		t.Fatalf("old page overwrote chapter: %v", err)
	}
	current, err := s.repo.DramaShot(project, shot.ID)
	if err != nil || current.Action != first {
		t.Fatalf("old page overwrote shot: %v", err)
	}
}
