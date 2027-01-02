package app

import (
	"errors"
	"fmt"
	"testing"

	"yingce/backend/internal/model"
)

// 段 1 在现实，段 2–3 可以进入回忆，段 4 回归现实，段 5 切至另一场。
type timelineEditFixture struct {
	service *Service
	fake    *fakeDramaBackend
	ep      model.DramaEpisode
	shots   []model.DramaShot
}

func TestDramaTimelinePostgresContendedSegment(t *testing.T) {
	_, db := newProjectNameConflictPostgresService(t)
	s, db, _, _ := creationTestServiceOnDatabase(t, db)
	// 同一作品的分镜正在被编辑，事实写入必须整体回滚，释放作品锁。
	p := model.Project{ID: newID(), UserID: "user", Name: "并发编辑", Status: model.ProjectStatusActive, Type: "short-drama"}
	row := model.DramaProduction{ProjectID: p.ID, UserID: p.UserID, Status: model.DramaStatusPaused,
		Stage: model.DramaStageProduce, SettingsJSON: encodeDramaSettings(DramaSettings{Models: fakeDramaModels})}
	ep := model.DramaEpisode{ID: newID(), ProjectID: p.ID, Number: 2, Revision: 5, Title: "回忆", Stage: model.DramaEpisodePrompts, ShotCount: 1}
	shot := model.DramaShot{ID: newID(), ProjectID: p.ID, EpisodeID: ep.ID, Scene: "站台", DurationMs: 5000}
	seg := model.DramaSegment{ID: newID(), ProjectID: p.ID, EpisodeID: ep.ID, Revision: 2, VideoPrompt: "保留原稿", PromptStatus: model.DramaMediaReady}
	for _, item := range []any{&p, &row, &ep, &shot, &seg} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	req := DramaStoryFactRequest{EpisodeID: ep.ID, ShotID: shot.ID, Predicate: "timeline", Status: "confirmed", Value: "回忆", StoryOrder: 1, ExpectedEpisodeRevision: &ep.Revision}
	edit := db.Begin()
	if edit.Error != nil {
		t.Fatal(edit.Error)
	}
	defer edit.Rollback()
	if err := edit.Exec("SELECT id FROM drama_segments WHERE id = ? FOR UPDATE", seg.ID).Error; err != nil {
		t.Fatal(err)
	}
	_, err := s.WriteDramaStoryFact(p.UserID, p.ID, "", req)
	var conflict *AppError
	if !errors.As(err, &conflict) || conflict.Status != 409 || conflict.Reason != "drama_fact_changed" {
		t.Fatalf("expected recoverable edit conflict: %v", err)
	}
	if err := edit.Commit().Error; err != nil {
		t.Fatal(err)
	}
	if facts, err := s.repo.DramaStoryFacts(p.ID, false); err != nil || len(facts) != 0 {
		t.Fatalf("contended edit leaked facts: %v %v", facts, err)
	}
	if _, err := s.WriteDramaStoryFact(p.UserID, p.ID, "", req); err != nil {
		t.Fatal(err)
	}
	if got, err := s.repo.DramaSegment(p.ID, seg.ID); err != nil || got.Revision != seg.Revision+1 || got.VideoPrompt != seg.VideoPrompt {
		t.Fatalf("expected one revision with draft intact: %+v %v", got, err)
	}
}

func newTimelineEditFixture(t *testing.T, mode string) *timelineEditFixture {
	t.Helper()
	s, fake := newDramaTestService(t)
	p := model.Project{ID: newID(), UserID: "usr-drama", Name: "时钟", Status: model.ProjectStatusActive, Type: "short-drama"}
	row := model.DramaProduction{ProjectID: p.ID, UserID: p.UserID, Status: model.DramaStatusRunning, Stage: model.DramaStageProduce, PlanDone: true,
		SettingsJSON: encodeDramaSettings(DramaSettings{VideoContinuity: mode, ReviewMode: DramaReviewAuto, MediaMode: DramaMediaAuto, Concurrency: 4, Models: fakeDramaModels})}
	ep := model.DramaEpisode{ID: newID(), ProjectID: p.ID, Number: 1, Revision: 5, Title: "陷入回忆", Stage: model.DramaEpisodeDone, ShotCount: 5,
		FinalResourceID: "original-master", Approved: true, ReviewSnapshot: "seen"}
	row.SampleApproved, row.SampleEpisodeID, row.SampleEpisodeRevision, row.SampleResourceID = true, ep.ID, ep.Revision, ep.FinalResourceID
	var shots []model.DramaShot
	for i, scene := range []string{"车站", "车站", "车站", "车站", "花园"} {
		shots = append(shots, model.DramaShot{ID: newID(), ProjectID: p.ID, EpisodeID: ep.ID, Position: i, SegmentIndex: i, Scene: scene, Action: "远眺", DurationMs: 5000})
	}
	for _, record := range []any{&p, &row, &ep, &shots} {
		if err := fake.db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	return &timelineEditFixture{s, fake, ep, shots}
}

func (f *timelineEditFixture) req(n, order int, value string) DramaStoryFactRequest {
	req := DramaStoryFactRequest{EpisodeID: f.ep.ID, Predicate: "timeline", Value: value, StoryOrder: order, Status: "confirmed", ExpectedEpisodeRevision: &f.ep.Revision}
	if n != 0 {
		req.ShotID = f.shots[n-1].ID
	}
	return req
}

// 在旧库中已经存在的两条确认可以通过历史快照复核，但不能靠重新提交旧 API 造数。
func (f *timelineEditFixture) seed(t *testing.T, n, order int, label string) model.DramaStoryFact {
	t.Helper()
	req := f.req(n, order, label)
	row := model.DramaStoryFact{ID: newID(), ProjectID: f.ep.ProjectID, EpisodeID: f.ep.ID, ShotID: req.ShotID, Predicate: req.Predicate, Value: label,
		StoryOrder: order, Status: req.Status, Origin: "human", Revision: 1}
	src := storySources{episodes: map[string]model.DramaEpisode{f.ep.ID: f.ep}, shots: map[string]model.DramaShot{}}
	if n != 0 {
		src.shots[req.ShotID] = f.shots[n-1]
	}
	if !src.bind(&row) {
		t.Fatal("missing evidence")
	}
	if err := f.service.repo.SaveDramaStoryFact(row); err != nil {
		t.Fatal(err)
	}
	return row
}

func (f *timelineEditFixture) addMedia(t *testing.T) []model.DramaSegment {
	t.Helper()
	var segments []model.DramaSegment
	for i := range f.shots {
		seg := model.DramaSegment{ID: newID(), ProjectID: f.ep.ProjectID, EpisodeID: f.ep.ID, SegmentIndex: i, Revision: 1,
			VideoResourceID: fmt.Sprintf("clip-%d", i), TailFrameResourceID: fmt.Sprintf("tail-%d", i), VideoStatus: model.DramaMediaReady,
			VideoPrompt: "月台", PromptStatus: model.DramaMediaReady, PromptSeconds: 5, VideoSeconds: 5}
		segments = append(segments, seg)
	}
	if err := f.fake.db.Create(&segments).Error; err != nil {
		t.Fatal(err)
	}
	return segments
}

func (f *timelineEditFixture) verifySegments(t *testing.T, old []model.DramaSegment, changed map[int]bool) {
	t.Helper()
	rows, err := f.service.repo.DramaSegments(f.ep.ID)
	if err != nil || len(rows) != len(old) {
		t.Fatalf("segments: %v, %v", rows, err)
	}
	for i, row := range rows {
		wantChanged := changed[i+1]
		if (row.VideoStatus == model.DramaMediaStale) != wantChanged || (row.Revision > old[i].Revision) != wantChanged ||
			row.VideoResourceID != old[i].VideoResourceID || row.VideoPrompt != old[i].VideoPrompt || row.VideoPromptOverride != old[i].VideoPromptOverride {
			t.Fatalf("wrong invalidation for shot %d: before=%+v after=%+v", i+1, old[i], row)
		}
	}
	if len(f.fake.requests) != 0 {
		t.Fatalf("fact edit made %d model requests", len(f.fake.requests))
	}
}

func TestDramaTimelineRejectsConflictingConfirmation(t *testing.T) {
	for _, n := range []int{0, 2} {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			f := newTimelineEditFixture(t, DramaContinuityParallel)
			first := f.seed(t, n, 1, "回忆")
			media := f.addMedia(t)
			write := func(id string, q DramaStoryFactRequest) (DramaStoryFactView, error) {
				return f.service.WriteDramaStoryFact("usr-drama", f.ep.ProjectID, id, q)
			}
			expectConflict := func(id string, q DramaStoryFactRequest) {
				t.Helper()
				_, err := write(id, q)
				var appErr *AppError
				if !errors.As(err, &appErr) || appErr.Status != 409 || appErr.Reason != "drama_timeline_conflict" {
					t.Fatalf("wanted explicit timeline conflict, got %v", err)
				}
			}
			q := f.req(n, 3, "回忆")
			q.Topic = "另一主题"
			expectConflict("", q)
			expectConflict("", f.req(n, 1, "现实"))
			q.Status = "candidate"
			saved, err := write("", q)
			if err != nil || saved.Status != "candidate" {
				t.Fatalf("saving candidate: %v %+v", err, saved)
			}
			q.ExpectedRevision, q.Status = &saved.Revision, "confirmed"
			expectConflict(saved.ID, q)
			history, err := f.service.DramaStoryHistory("usr-drama", f.ep.ProjectID, saved.ID)
			if err != nil || len(history.Facts) != 1 || history.Facts[0].Status != "candidate" {
				t.Fatalf("rejection wrote history: %v %+v", err, history)
			}
			q = f.req(n, 1, " 回忆 ")
			again, err := write("", q)
			if err != nil || again.ID != first.ID {
				t.Fatalf("duplicate confirmation: %v %+v", err, again)
			}
			q.Topic = "补充说明"
			if _, err = write("", q); err != nil {
				t.Fatalf("equivalent time rejected: %v", err)
			}
			f.verifySegments(t, media, nil)
		})
	}
}

func TestDramaTimelineLegacyConflictAndWithdrawal(t *testing.T) {
	f := newTimelineEditFixture(t, DramaContinuityParallel)
	f.seed(t, 2, 1, "回忆")
	second := f.seed(t, 2, 3, "现实")
	f.seed(t, 4, 3, "现实")
	media := f.addMedia(t)
	current, err := dramaRenderStoryCurrent(f.service.repo, "usr-drama", f.ep.ProjectID, f.ep.ID)
	if err != nil || current {
		t.Fatalf("legacy conflict without a saved dependency was renderable: %t %v", current, err)
	}
	req := DramaStoryFactRequest{Status: "withdrawn", ExpectedRevision: &second.Revision, Reason: "本段为回忆"}
	if _, err := f.service.WriteDramaStoryFact("usr-drama", f.ep.ProjectID, second.ID, req); err != nil {
		t.Fatal(err)
	}
	history, err := f.service.DramaStoryHistory("usr-drama", f.ep.ProjectID, second.ID)
	if err != nil || len(history.Facts) != 2 || history.Facts[0].Status != "withdrawn" || history.Facts[1].Status != "confirmed" {
		t.Fatalf("missing withdrawal history: %v %+v", err, history)
	}
	f.verifySegments(t, media, map[int]bool{2: true, 3: true})
}

func TestDramaTimelineNewAnchorHoldsDependentTasks(t *testing.T) {
	f := newTimelineEditFixture(t, DramaContinuityParallel)
	f.seed(t, 4, 3, "现实")
	media := f.addMedia(t)
	media[1].VideoPromptOverride = "用户手稿"
	media[1].VideoStatus = model.DramaMediaQueued
	media[2].PromptStatus = model.DramaMediaRunning
	for _, seg := range media[1:3] {
		if err := f.fake.db.Save(&seg).Error; err != nil {
			t.Fatal(err)
		}
	}
	job := model.DramaJob{ID: newID(), ProjectID: f.ep.ProjectID, EpisodeID: f.ep.ID, ShotID: media[1].ID, Kind: model.DramaJobSegmentVideo, Status: model.DramaJobQueued}
	if err := f.fake.db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.WriteDramaStoryFact("usr-drama", f.ep.ProjectID, "", f.req(2, 1, "回忆")); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, f.service, f.ep.ProjectID, 2)
	f.verifySegments(t, media, map[int]bool{2: true, 3: true})
	removed, err := f.service.repo.DramaJob(f.ep.ProjectID, job.ID)
	if err != nil || removed.Status != model.DramaJobCanceled {
		t.Fatalf("old queued job retained: %+v %v", removed, err)
	}
	ep, err := f.service.repo.DramaEpisode(f.ep.ProjectID, f.ep.ID)
	if err != nil || ep.FinalResourceID != f.ep.FinalResourceID || !ep.FinalStale || ep.Approved || ep.ReviewSnapshot != "" || ep.Revision <= f.ep.Revision {
		t.Fatalf("old approval still active: %+v %v", ep, err)
	}
	if mustDramaProduction(t, f.service, f.ep.ProjectID).SampleApproved {
		t.Fatal("sample approval survived changed inputs")
	}
}

func TestDramaTimelineChangesOnlyResolvedRange(t *testing.T) {
	for _, tc := range []struct {
		mode string
		want map[int]bool
	}{
		{DramaContinuityParallel, map[int]bool{2: true}},
		{DramaContinuityScene, map[int]bool{2: true, 3: true, 4: true}},
		{DramaContinuityTailFrame, map[int]bool{2: true, 3: true, 4: true, 5: true}},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			f := newTimelineEditFixture(t, tc.mode)
			first := f.seed(t, 2, 1, "回忆")
			f.seed(t, 4, 3, "现实")
			media := f.addMedia(t)
			q := f.req(3, 1, "回忆")
			q.ExpectedRevision = &first.Revision
			if _, err := f.service.WriteDramaStoryFact("usr-drama", f.ep.ProjectID, first.ID, q); err != nil {
				t.Fatal(err)
			}
			f.verifySegments(t, media, tc.want)
		})
	}
}

func (f *timelineEditFixture) bind(t *testing.T, seg model.DramaSegment, deps ...model.DramaDependencySnapshot) {
	t.Helper()
	task := newID()
	take := model.DramaTake{ID: newID(), ProjectID: f.ep.ProjectID, OwnerID: seg.ID, Kind: "video", TaskID: task, ResourceID: seg.VideoResourceID}
	if err := f.fake.db.Create(&take).Error; err != nil {
		t.Fatal(err)
	}
	for i := range deps {
		d := &deps[i]
		d.ID, d.UserID, d.ProjectID, d.EpisodeID = newID(), "usr-drama", f.ep.ProjectID, f.ep.ID
		d.TaskID, d.Position, d.SegmentID, d.Revision = task, i, seg.ID, seg.Revision
	}
	if err := f.service.repo.SaveDramaDependencies(deps); err != nil {
		t.Fatal(err)
	}
}

func TestDramaTimelineActualTailWinsAndSupersededEvidenceDoesNotBlock(t *testing.T) {
	f := newTimelineEditFixture(t, DramaContinuityTailFrame)
	early := f.seed(t, 2, 1, "回忆")
	late := f.seed(t, 4, 3, "现实")
	media := f.addMedia(t)
	// 旧版第 4 段保存了前面所有标注，但首帧来自独立关键帧。撤回第 2 镜不应影响它。
	f.bind(t, media[3],
		model.DramaDependencySnapshot{Kind: "fact", FactID: early.ID, InputRevision: 1},
		model.DramaDependencySnapshot{Kind: "fact", FactID: late.ID, InputRevision: 1},
		model.DramaDependencySnapshot{Kind: "first_frame", ResourceID: "independent-keyframe"},
	)
	if _, err := f.service.WriteDramaStoryFact("usr-drama", f.ep.ProjectID, early.ID, DramaStoryFactRequest{Status: "withdrawn", ExpectedRevision: &early.Revision}); err != nil {
		t.Fatal(err)
	}
	f.verifySegments(t, media, map[int]bool{2: true, 3: true})
	current := func(want bool) {
		t.Helper()
		if got, err := dramaRenderStoryCurrent(f.service.repo, "usr-drama", f.ep.ProjectID, f.ep.ID); got != want || err != nil {
			t.Fatalf("render story dependencies: %t, want %t, %v", got, want, err)
		}
	}
	current(true)
	if err := f.fake.db.Model(&f.shots[3]).Update("action", "回头").Error; err != nil {
		t.Fatal(err)
	}
	current(false)
}

func TestDramaTimelineStaleSourceAndDeliveryGuards(t *testing.T) {
	f := newTimelineEditFixture(t, DramaContinuityParallel)
	first := f.seed(t, 2, 1, "回忆")
	f.seed(t, 2, 3, "现实")
	f.seed(t, 4, 3, "现实")
	media := f.addMedia(t)
	for i, seg := range media {
		q := DramaRetakeDraft{EpisodeID: f.ep.ID, SegmentID: seg.ID, SourceResourceID: seg.VideoResourceID, ExpectedRevision: &seg.Revision}
		_, _, err := retakeSegment(f.service.repo, "usr-drama", f.ep.ProjectID, q)
		var problem *AppError
		if i == 1 || i == 2 {
			if !errors.As(err, &problem) || problem.Reason != "drama_timeline_conflict" {
				t.Fatalf("ambiguous segment %d not blocked: %v", i+1, err)
			}
		} else if err != nil {
			t.Fatalf("independent segment %d: %v", i+1, err)
		}
	}
	final := f.fake.resource("usr-drama", "video", "video/mp4")
	if err := f.fake.db.Model(&model.Resource{}).Where("id = ?", final).Update("duration_ms", 25000).Error; err != nil {
		t.Fatal(err)
	}
	_, err := f.service.SaveDramaFinal("usr-drama", f.ep.ProjectID, f.ep.ID, SaveDramaFinalRequest{ResourceID: final, Revision: &f.ep.Revision})
	var problem *AppError
	if !errors.As(err, &problem) || problem.Reason != "drama_story_changed" {
		t.Fatalf("manual delivery allowed unresolved timing: %v", err)
	}
	if err := f.fake.db.Model(&f.shots[1]).Update("action", "返回现实").Error; err != nil {
		t.Fatal(err)
	}
	board, err := f.service.DramaStoryFacts("usr-drama", f.ep.ProjectID, f.ep.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, issue := range board.Issues {
		if issue.Code == "story_timeline_conflict" {
			t.Fatal("expired sources conflicted with each other")
		}
	}
	req := f.req(2, 3, "现实")
	if _, err := f.service.WriteDramaStoryFact("usr-drama", f.ep.ProjectID, "", req); err != nil {
		t.Fatalf("stale markers prevented new confirmation: %v", err)
	}
	history, err := f.service.DramaStoryHistory("usr-drama", f.ep.ProjectID, first.ID)
	if err != nil || len(history.Facts) != 1 || !history.Facts[0].SourceStale {
		t.Fatalf("old evidence lost: %+v %v", history, err)
	}
	f.verifySegments(t, media, map[int]bool{2: true, 3: true})
}
