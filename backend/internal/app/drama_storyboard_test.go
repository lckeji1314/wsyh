package app

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

func TestDramaStoryboardDefaultsForStoredAndNewProjects(t *testing.T) {
	old := parseDramaSettings(`{"storyboard":{"segmentSeconds":30}}`).Storyboard
	if old.SegmentMode != production.SegmentFixed || old.SegmentSeconds != 30 || old.Pacing != production.PacingRapid || old.Dialogue != production.DialogueDense || old.CameraMotion != 3 || old.ShotTarget(30) != 15 {
		t.Fatalf("previously saved project with missing fields: %+v", old)
	}
	fresh := parseDramaSettings(encodeDramaSettings(DramaSettings{})).Storyboard
	if fresh.SegmentMode != production.SegmentRange || fresh.SegmentMinSeconds != 8 || fresh.SegmentMaxSeconds != 15 || fresh.ShotTarget(30) != 7 || fresh.Pacing != production.PacingRelaxed || fresh.Dialogue != production.DialogueStandard || fresh.CameraMotion != 5 {
		t.Fatalf("new project after storing and reading: %+v", fresh)
	}
	chosen := parseDramaSettings(`{"storyboard":{"pacing":"fast","dialogue":"sparse","cameraMotion":1}}`).Storyboard
	if chosen.Pacing != production.PacingFast || chosen.Dialogue != production.DialogueSparse || chosen.CameraMotion != 1 {
		t.Fatalf("explicit project choices: %+v", chosen)
	}
}

func TestDramaOversizedWriterDraftKeepsItsEnding(t *testing.T) {
	for _, modelLimit := range []int{0, 24000, 6000} {
		limit, err := segmentPromptBudget(dramaVideoProfile{PromptMaxChars: modelLimit}, DramaSegmentRequest{Header: "甲乙"})
		want := dramaMaxSegmentPromptRunes
		if modelLimit == 6000 {
			want = 5996
		}
		if err != nil || limit != want {
			t.Fatalf("model limit %d: budget %d, want %d, err %v", modelLimit, limit, want, err)
		}
	}
	svc, _ := newDramaTestService(t)
	owner := createTestDramaWithMedia(t, svc, DramaReviewAuto, DramaMediaManual).Project
	project := owner.ID
	runDramaTicks(t, svc, project, 20)
	episodes, err := svc.repo.DramaEpisodes(project)
	if err != nil || len(episodes) == 0 {
		t.Fatalf("episodes: %v, %v", episodes, err)
	}
	rows, err := svc.repo.DramaSegments(episodes[0].ID)
	if err != nil || len(rows) == 0 {
		t.Fatalf("segments: %v, %v", rows, err)
	}
	segment := rows[0]
	if err := svc.repo.UpdateDramaSegmentFields(segment.ID, map[string]any{"prompt_status": model.DramaMediaRunning}); err != nil {
		t.Fatal(err)
	}
	text := strings.Repeat("字", dramaMaxSegmentPromptRunes) + "最后一句"
	result, _ := json.Marshal(map[string]string{"text": text})
	payload, _ := json.Marshal(dramaRevisionPayload{Revision: segment.Revision, Condensed: dramaPromptCondenseAttempts})
	run := &dramaRun{s: svc, project: &owner}
	err = run.applySegmentPrompt(&model.DramaJob{ProjectID: project, EpisodeID: segment.EpisodeID, ShotID: segment.ID, Kind: model.DramaJobSegmentPrompt, PayloadJSON: string(payload)}, &model.Task{ResultJSON: string(result)})
	var issue *dramaTextOutputIssue
	if !errors.As(err, &issue) || !issue.condenseExhausted {
		t.Fatalf("oversized draft did not fail explicitly: %v", err)
	}
	stored, err := svc.repo.DramaSegment(project, segment.ID)
	if err != nil || stored.VideoPrompt != text || dramaPromptReady(*stored) {
		t.Fatalf("unusable draft must stay available in full: %v", err)
	}
}

func TestDramaRecognizedStoryboardErrorStopsTranscription(t *testing.T) {
	svc, fake := newDramaTestService(t)
	summary, err := svc.CreateDrama("usr-drama", CreateDramaRequest{Name: "双声列", SourceFormat: "storyboard", Start: true, Settings: DramaSettings{Models: fakeDramaModels}, Chapters: []DramaChapterInput{{Title: "原表", Text: "动作\t对白\t旁白\n推门\t甲：我回来了\t那天下着雨"}}})
	if err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, summary.Project.ID, 12)
	detail, err := svc.DramaEpisodeDetail("usr-drama", summary.Project.ID, summary.Episodes[0].ID)
	if err != nil || len(detail.Shots) != 0 || !strings.Contains(detail.Episode.Error, "第 2 行") || fake.byKind["script"] != 0 {
		t.Fatalf("invalid board must stop at the source row: shots=%d error=%q tasks=%v err=%v", len(detail.Shots), detail.Episode.Error, fake.byKind, err)
	}
	corrected := "动作\t对白\t旁白\n推门\t甲：我回来了\t—\n窗外落雨\t—\t那天下着雨"
	if _, err := svc.UpdateDramaChapter("usr-drama", summary.Project.ID, detail.Chapters[0].ID, UpdateDramaChapterRequest{ExpectedUpdatedAt: testDramaChapterStamp(t, svc, summary.Project.ID, detail.Chapters[0].ID), Text: &corrected}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RescriptDramaEpisode("usr-drama", summary.Project.ID, detail.Episode.ID); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, summary.Project.ID, 8)
	detail, err = svc.DramaEpisodeDetail("usr-drama", summary.Project.ID, detail.Episode.ID)
	if err != nil || len(detail.Shots) != 2 || detail.Shots[1].Speaker != "旁白" || detail.DialogueCheck == nil || detail.DialogueCheck.SourceLines != 2 || detail.DialogueCheck.MissingCount != 0 || fake.byKind["script"] != 0 {
		t.Fatalf("corrected source did not import both lines: %+v, %v", detail.DialogueCheck, err)
	}
}

func TestDramaNovelDialogueAuditsSelectedLinesAndTheirSpeakers(t *testing.T) {
	service, _ := newDramaTestService(t)
	episode := model.DramaEpisode{ID: "episode", SourceFormat: production.SourceNovel}
	chapters := []model.ProjectUnit{{SourceText: "甲说：“此句可略。”\n小乙：“开门，雨停了。”\n天边露出晨光。\n甲：守住桥头。"}}
	casts := []model.DramaCast{{ID: "a", Kind: "character", Name: "甲"}, {ID: "b", Kind: "character", Name: "乙", AliasesJSON: `["小乙"]`}}
	shots := []model.DramaShot{{Speaker: "旁白", Dialogue: "天边露出晨光。"}, {Speaker: "乙", Dialogue: "开门"}, {Speaker: "乙", Dialogue: "雨停了。"}, {Action: "门开"}, {Speaker: "甲", Dialogue: "守住桥头。"}}
	check, err := service.dramaDialogueCheck("project", &episode, chapters, shots, casts)
	if err != nil || check == nil || check.SourceLines != 4 || check.MissingCount != 0 {
		t.Fatalf("selected novel excerpts with authorized speakers should match: %+v, %v", check, err)
	}
	shots[4].Speaker = "乙"
	shots = append(shots, model.DramaShot{Speaker: "乙", Dialogue: "平白添出来的一句。"}, model.DramaShot{Speaker: "乙", Dialogue: "雨停了。"})
	check, err = service.dramaDialogueCheck("project", &episode, chapters, shots, casts)
	want := []string{"乙：守住桥头。", "乙：平白添出来的一句。", "乙：雨停了。"}
	if err != nil || check == nil || check.SourceLines != 6 || check.MissingCount != len(want) || !slices.Equal(check.Missing, want) {
		t.Fatalf("misattributed, invented and repeated excerpts must be reported: %+v, %v", check, err)
	}
}

func TestDramaSegmentEditInvalidatesDescendantsAndRejectsLateResult(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	runDramaTicks(t, svc, project, 24)
	summary, _ := svc.DramaSummary("usr-drama", project)
	episode := summary.Episodes[0].ID
	saveTestDramaFinal(t, svc, fake, project, summary.Episodes[0])
	detail, err := svc.DramaEpisodeDetail("usr-drama", project, episode)
	if err != nil {
		t.Fatal(err)
	}
	segment := detail.Segments[0]
	rows, _ := svc.repo.DramaSegments(episode)
	old := rows[0]
	var takes int64
	fake.db.Model(&model.DramaTake{}).Where("owner_id = ? AND kind = ?", segment.ID, "video").Count(&takes)
	if takes != 1 {
		t.Fatalf("segment history: %d", takes)
	}
	custom := "用户精确修改的剧情段提示词"
	if err := svc.UpdateDramaSegment("usr-drama", project, episode, segment.Index, UpdateDramaSegmentRequest{VideoPromptOverride: &custom}); err != nil {
		t.Fatal(err)
	}
	rows, _ = svc.repo.DramaSegments(episode)
	if rows[0].Revision <= old.Revision || rows[0].VideoStatus != "stale" || rows[1].VideoStatus != "stale" {
		t.Fatalf("must invalidate own media and downstream tail consumers: %+v", rows)
	}
	payload, _ := json.Marshal(dramaRevisionPayload{Revision: old.Revision, Seconds: 5})
	lateID := fake.resource("usr-drama", "video", "video/mp4")
	task := &model.Task{ID: "late-video", ResultJSON: `{"mode":"video","video":{"resourceId":"` + lateID + `"}}`, Prompt: "old prompt"}
	run := &dramaRun{s: svc, project: &summary.Project}
	if err := run.applySegmentVideo(&model.DramaJob{ShotID: old.ID, PayloadJSON: string(payload)}, task); err != nil {
		t.Fatal(err)
	}
	rows, _ = svc.repo.DramaSegments(episode)
	if rows[0].VideoResourceID != old.VideoResourceID {
		t.Fatal("late result overwrote new intent")
	}
	history, err := svc.repo.DramaTakes(project, old.ID, "video", 10)
	if err != nil || len(history) != 2 || history[0].ResourceID != lateID {
		t.Fatalf("late video missing from history: %+v, %v", history, err)
	}
	before := fake.byKind["video"]
	runDramaTicks(t, svc, project, 4)
	if fake.byKind["video"] != before {
		t.Fatal("editing must not silently regenerate paid media")
	}
	updated, err := svc.DramaEpisodeDetail("usr-drama", project, episode)
	if err != nil {
		t.Fatal(err)
	}
	if !updated.Segments[0].Custom || updated.Segments[0].VideoPrompt != custom || !updated.Episode.FinalStale {
		t.Fatalf("override: %+v", updated)
	}
	if err := svc.UpdateDramaSegment("other", project, episode, 0, UpdateDramaSegmentRequest{VideoPromptOverride: &custom}); err == nil {
		t.Fatal("ownership")
	}
	if _, err := svc.GenerateDramaSegments("usr-drama", project, episode, GenerateDramaSegmentsRequest{Segments: []int{999}}); err == nil {
		t.Fatal("unknown segment")
	}
}

func TestParallelVideoEditDoesNotCascadeStaleLaterSegments(t *testing.T) {
	svc, _ := newDramaTestService(t)
	settings := DramaSettings{ReviewMode: DramaReviewAuto, MediaMode: DramaMediaAuto, Concurrency: 16, Models: fakeDramaModels, VideoContinuity: DramaContinuityParallel}
	settings.EpisodeSeconds = 60
	settings.Storyboard.SegmentMode, settings.Storyboard.SegmentSeconds = production.SegmentFixed, 5
	summary, err := svc.CreateDrama("usr-drama", CreateDramaRequest{Name: "并行编辑", Start: true, Settings: settings, Chapters: []DramaChapterInput{
		{Title: "第一章", Text: "甲……"}, {Title: "第二章", Text: "乙……"}, {Title: "第三章", Text: "丙……"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	project := summary.Project.ID
	runDramaTicks(t, svc, project, 24)
	summary, _ = svc.DramaSummary("usr-drama", project)
	episode := summary.Episodes[0].ID
	rows, err := svc.repo.DramaSegments(episode)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) < 2 || rows[0].VideoStatus != model.DramaMediaReady || rows[1].VideoStatus != model.DramaMediaReady {
		t.Fatalf("need two ready segments under parallel continuity: %+v", rows)
	}
	laterStatus, laterRevision := rows[1].VideoStatus, rows[1].Revision
	custom := "并行模式只改本段提示词"
	if err := svc.UpdateDramaSegment("usr-drama", project, episode, rows[0].SegmentIndex, UpdateDramaSegmentRequest{VideoPromptOverride: &custom}); err != nil {
		t.Fatal(err)
	}
	rows, err = svc.repo.DramaSegments(episode)
	if err != nil {
		t.Fatal(err)
	}
	if rows[0].VideoStatus != model.DramaMediaStale {
		t.Fatalf("edited segment must go stale: %+v", rows[0])
	}
	if rows[1].VideoStatus != laterStatus || rows[1].Revision != laterRevision {
		t.Fatalf("parallel continuity must not cascade-stale later segments: got %+v want status=%s revision=%d", rows[1], laterStatus, laterRevision)
	}
}

func TestParallelVideoRegenerateDoesNotCascadeStaleLaterSegments(t *testing.T) {
	svc, _ := newDramaTestService(t)
	settings := DramaSettings{ReviewMode: DramaReviewAuto, MediaMode: DramaMediaAuto, Concurrency: 16, Models: fakeDramaModels, VideoContinuity: DramaContinuityParallel}
	settings.EpisodeSeconds = 60
	settings.Storyboard.SegmentMode, settings.Storyboard.SegmentSeconds = production.SegmentFixed, 5
	summary, err := svc.CreateDrama("usr-drama", CreateDramaRequest{Name: "并行重生成", Start: true, Settings: settings, Chapters: []DramaChapterInput{
		{Title: "第一章", Text: "甲……"}, {Title: "第二章", Text: "乙……"}, {Title: "第三章", Text: "丙……"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	project := summary.Project.ID
	runDramaTicks(t, svc, project, 24)
	summary, _ = svc.DramaSummary("usr-drama", project)
	episode := summary.Episodes[0].ID
	rows, err := svc.repo.DramaSegments(episode)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) < 2 || rows[0].VideoStatus != model.DramaMediaReady || rows[1].VideoStatus != model.DramaMediaReady {
		t.Fatalf("need two ready segments under parallel continuity: %+v", rows)
	}
	laterStatus, laterRevision := rows[1].VideoStatus, rows[1].Revision
	if _, err := svc.GenerateDramaSegments("usr-drama", project, episode, GenerateDramaSegmentsRequest{Segments: []int{rows[0].SegmentIndex}}); err != nil {
		t.Fatal(err)
	}
	rows, err = svc.repo.DramaSegments(episode)
	if err != nil {
		t.Fatal(err)
	}
	if rows[0].VideoStatus != model.DramaMediaQueued {
		t.Fatalf("regenerated segment must be queued: %+v", rows[0])
	}
	if rows[1].VideoStatus != laterStatus || rows[1].Revision != laterRevision {
		t.Fatalf("parallel regenerate must not cascade-stale later segments: got %+v want status=%s revision=%d", rows[1], laterStatus, laterRevision)
	}
}

func TestDramaShotScriptEditAndPromptRewrite(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDramaWithMedia(t, svc, DramaReviewEvery, DramaMediaManual).Project.ID
	runDramaTicks(t, svc, project, 20)
	summary, _ := svc.DramaSummary("usr-drama", project)
	episode := summary.Episodes[0].ID
	detail, err := svc.DramaEpisodeDetail("usr-drama", project, episode)
	if err != nil {
		t.Fatal(err)
	}
	if detail.ScriptJob == nil || detail.Segments[0].PromptJob == nil || detail.Segments[0].Request.Seconds == 0 {
		t.Fatalf("missing request preview/jobs: %+v", detail)
	}
	camera := "缓慢推近"
	duration := 4.0
	if _, err := svc.UpdateDramaShot("usr-drama", project, detail.Shots[0].ID, UpdateDramaShotRequest{ExpectedUpdatedAt: testDramaShotStamp(t, svc, project, detail.Shots[0].ID), Camera: &camera, DurationSeconds: &duration}); err != nil {
		t.Fatal(err)
	}
	detail, err = svc.DramaEpisodeDetail("usr-drama", project, episode)
	if err != nil {
		t.Fatal(err)
	}
	if detail.Segments[0].PromptStatus != model.DramaPromptConflict || detail.Shots[0].Camera != camera {
		t.Fatalf("shot edit must invalidate prompt: %+v", detail)
	}
	if _, err := svc.ApproveDramaEpisode("usr-drama", project, episode, testDramaReviewInput(t, svc, "usr-drama", project, episode)); err == nil {
		t.Fatal("stale prompts cannot be approved")
	}
	if _, err := svc.RequestDramaSegmentPrompts("usr-drama", project, episode, GenerateDramaSegmentsRequest{Segments: []int{0}}); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, project, 4)
	detail, err = svc.DramaEpisodeDetail("usr-drama", project, episode)
	if err != nil {
		t.Fatal(err)
	}
	if detail.Segments[0].PromptStatus != "ready" || fake.byKind["video"] != 0 {
		t.Fatalf("prompt rewrite must remain text-only: %+v", detail.Segments)
	}
	tooLong := 100.0
	if _, err := svc.UpdateDramaShot("usr-drama", project, detail.Shots[0].ID, UpdateDramaShotRequest{ExpectedUpdatedAt: testDramaShotStamp(t, svc, project, detail.Shots[0].ID), DurationSeconds: &tooLong}); err == nil {
		t.Fatal("duration limit")
	}
}

func TestDramaMergeShotNarration(t *testing.T) {
	narration := model.DramaShot{Dialogue: "天亮了。", DurationMs: 2000}
	actor := model.DramaShot{Speaker: "小林", Dialogue: "出发！", DurationMs: 2000}
	if _, err := mergeDramaShots(narration, actor, nil); err == nil {
		t.Fatal("merged narration into character dialogue")
	}
	actor.Dialogue = ""
	for _, pair := range [][2]model.DramaShot{{narration, actor}, {actor, narration}} {
		shot, err := mergeDramaShots(pair[0], pair[1], nil)
		if err != nil || shot.Speaker != "" || shot.Dialogue != narration.Dialogue {
			t.Fatalf("narration reassigned to actor: %+v %v", shot, err)
		}
	}
}

func TestDramaPromptImportDoesNotQueueNewTextWork(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := newDramaMaterialProject(t, svc, "只导入镜头提示词")
	scene := createDramaMaterial(t, svc, project, "scene", "雨巷")
	ep := model.DramaEpisode{ID: newID(), ProjectID: project, Number: 1, ShotCount: 3, Stage: model.DramaEpisodeReview}
	if err := fake.db.Create(&ep).Error; err != nil {
		t.Fatal(err)
	}
	settings := DramaSettings{Models: fakeDramaModels, VideoContinuity: DramaContinuityScene}
	if err := svc.repo.UpdateDramaProduction(project, map[string]any{"settings_json": encodeDramaSettings(settings)}); err != nil {
		t.Fatal(err)
	}
	var shots []model.DramaShot
	for i, status := range []string{"", model.DramaMediaQueued, ""} {
		shots = append(shots, model.DramaShot{ID: newID(), ProjectID: project, EpisodeID: ep.ID, Position: i, SegmentIndex: i, Scene: scene.Name, SceneCastID: scene.ID, DurationMs: 2500})
		seg := model.DramaSegment{ID: newID(), ProjectID: project, EpisodeID: ep.ID, SegmentIndex: i, PromptStatus: status}
		if err := fake.db.Create(&seg).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := fake.db.Create(&shots).Error; err != nil {
		t.Fatal(err)
	}
	image := "雨中远景"
	req := DramaPromptImportRequest{Revision: &ep.Revision, Shots: []DramaPromptImportShot{{ID: shots[0].ID, ExpectedUpdatedAt: shots[0].UpdatedAt, ImagePrompt: &image}}}
	preview, err := svc.ImportDramaPrompts("usr-drama", project, ep.ID, req)
	if err != nil {
		t.Fatal(err)
	}
	req.Confirmation = preview.Confirmation
	if _, err := svc.ImportDramaPrompts("usr-drama", project, ep.ID, req); err != nil {
		t.Fatal(err)
	}
	pending, err := svc.repo.PendingDramaSegments(project, nil, 10)
	if err != nil || len(pending) != 0 {
		t.Fatalf("import left segments eligible for automatic prompt generation: %+v, %v", pending, err)
	}
	appearance := "雨后湿润的青石板路"
	if _, err := svc.UpdateDramaCast("usr-drama", project, scene.ID, UpdateDramaCastRequest{Appearance: &appearance}); err != nil {
		t.Fatal(err)
	}
	if pending, err := svc.repo.PendingDramaSegments(project, nil, 10); err != nil || len(pending) != 0 {
		t.Fatalf("importing cast details reactivated draft segments: %+v, %v", pending, err)
	}
}

func TestDramaPromptImportPreviewAndAtomicApply(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := newDramaMaterialProject(t, svc, "资产包提示词")
	episode := model.DramaEpisode{ID: newID(), ProjectID: project, Number: 1, ShotCount: 4, Stage: model.DramaEpisodeDone, Approved: true, MediaReleased: true, FinalResourceID: fake.resource("usr-drama", "video", "video/mp4")}
	if err := fake.db.Create(&episode).Error; err != nil {
		t.Fatal(err)
	}
	var shots []model.DramaShot
	var segments []model.DramaSegment
	for i, scene := range []string{"街道", "街道", "街道", "教室"} {
		shots = append(shots, model.DramaShot{ID: newID(), ProjectID: project, EpisodeID: episode.ID, Position: i, SegmentIndex: i, Scene: scene, DurationMs: 3000, ImagePrompt: "旧画面"})
		segments = append(segments, model.DramaSegment{
			ID: newID(), ProjectID: project, EpisodeID: episode.ID, SegmentIndex: i, Revision: 7,
			VideoPromptOverride: "原手写稿", PromptStatus: model.DramaMediaReady, VideoStatus: model.DramaMediaReady,
			VideoResourceID: fake.resource("usr-drama", "video", "video/mp4"), ReferenceCastIDsJSON: "[]",
		})
	}
	if err := fake.db.Create(&shots).Error; err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Create(&segments).Error; err != nil {
		t.Fatal(err)
	}
	image := "雨中的街道"
	req := DramaPromptImportRequest{
		Revision: &episode.Revision,
		Shots:    []DramaPromptImportShot{{ID: shots[0].ID, ExpectedUpdatedAt: shots[0].UpdatedAt, ImagePrompt: &image}},
		Segments: []DramaPromptImportSegment{
			{Index: &segments[0].SegmentIndex, ExpectedRevision: &segments[0].Revision, VideoPrompt: "雨中走近"},
			{Index: &segments[1].SegmentIndex, ExpectedRevision: &segments[1].Revision, VideoPrompt: "推开门"},
		},
	}
	run := func() (*DramaPromptImportResult, error) {
		return svc.ImportDramaPrompts("usr-drama", project, episode.ID, req)
	}
	setMode := func(mode string) {
		t.Helper()
		settings := DramaSettings{Models: fakeDramaModels, VideoContinuity: mode, MediaMode: DramaMediaManual}
		if err := svc.repo.UpdateDramaProduction(project, map[string]any{"settings_json": encodeDramaSettings(settings)}); err != nil {
			t.Fatal(err)
		}
	}
	expectConflict := func() {
		t.Helper()
		var conflict *AppError
		if _, err := run(); !errors.As(err, &conflict) || conflict.Status != 409 {
			t.Fatalf("expected import conflict, got %v", err)
		}
	}
	setMode(DramaContinuityParallel)
	parallel, err := run()
	if err != nil || parallel.Applied || len(parallel.Segments) != 4 || parallel.Segments[2].TailChanged {
		t.Fatalf("parallel preview: %+v %v", parallel, err)
	}
	setMode(DramaContinuityScene)
	req.Confirmation = parallel.Confirmation
	expectConflict()
	req.Confirmation = ""
	queued := model.DramaJob{ID: newID(), ProjectID: project, EpisodeID: episode.ID, ShotID: segments[1].ID, Kind: model.DramaJobSegmentVideo, Status: model.DramaJobQueued}
	if err := fake.db.Create(&queued).Error; err != nil {
		t.Fatal(err)
	}
	preview, err := run()
	if err != nil || preview.Confirmation == "" || !preview.Segments[0].Changed || !preview.Segments[0].Manual || !preview.Segments[1].Changed || !preview.Segments[2].TailChanged || preview.Segments[3].TailChanged {
		t.Fatalf("scene preview: %+v %v", preview, err)
	}
	req.Confirmation = preview.Confirmation
	if err := svc.repo.UpdateDramaSegmentFields(segments[2].ID, map[string]any{"video_prompt_override": "另一窗口的改动", "revision": 8}); err != nil {
		t.Fatal(err)
	}
	expectConflict()
	before, err := svc.repo.DramaShot(project, shots[0].ID)
	if err != nil || before.ImagePrompt != "旧画面" {
		t.Fatalf("preview or stale submission changed a shot: %+v %v", before, err)
	}
	req.Confirmation = ""
	preview, err = run()
	if err != nil {
		t.Fatal(err)
	}
	req.Confirmation = preview.Confirmation
	if fake.db.Dialector.Name() == "sqlite" {
		if err := fake.db.Exec("CREATE TRIGGER fail_import_review BEFORE UPDATE OF history_media_held ON drama_episodes BEGIN SELECT RAISE(ABORT, 'review write failed'); END").Error; err != nil {
			t.Fatal(err)
		}
		if _, err := run(); err == nil {
			t.Fatal("import succeeded despite failing to hold media")
		}
		if err := fake.db.Exec("DROP TRIGGER fail_import_review").Error; err != nil {
			t.Fatal(err)
		}
		versions, err := svc.repo.DramaRevisions(project, model.DramaHistoryBoard, episode.ID)
		if err != nil || len(versions) != 0 {
			t.Fatalf("failed import left a version: %+v %v", versions, err)
		}
	}
	applied, err := run()
	if err != nil || !applied.Applied {
		t.Fatalf("import: %+v %v", applied, err)
	}
	expectConflict()
	after, err := svc.repo.DramaShot(project, shots[0].ID)
	if err != nil || after.ImagePrompt != image {
		t.Fatalf("shot not imported: %+v %v", after, err)
	}
	rows, err := svc.repo.DramaSegments(episode.ID)
	if err != nil || len(rows) != 4 || rows[0].VideoPromptOverride != "雨中走近" || rows[1].VideoPromptOverride != "推开门" || rows[2].VideoPromptOverride != "另一窗口的改动" || !dramaPromptReady(rows[0]) {
		t.Fatalf("prompt changes: %+v %v", rows, err)
	}
	for i, rev := range []int64{8, 8, 9, 7} {
		if rows[i].Revision != rev || (rows[i].VideoStatus == model.DramaMediaStale) != (i < 3) || rows[i].ReferenceCastIDsJSON != "[]" || rows[i].VideoResourceID != segments[i].VideoResourceID {
			t.Fatalf("unexpected impact on segment %d: %+v", i, rows[i])
		}
	}
	saved, err := svc.repo.DramaEpisode(project, episode.ID)
	if err != nil || !saved.FinalStale || saved.Approved || saved.MediaReleased || !saved.HistoryMediaHeld || !saved.RewriteReviewRequired || saved.Revision != episode.Revision+1 {
		t.Fatalf("missing review barrier: %+v %v", saved, err)
	}
	job, err := svc.repo.DramaJob(project, queued.ID)
	if err != nil || job.Status != model.DramaJobCanceled {
		t.Fatalf("queued job: %+v %v", job, err)
	}
	history, err := svc.repo.DramaRevisions(project, model.DramaHistoryBoard, episode.ID)
	if err != nil || len(history) != 1 {
		t.Fatalf("history: %+v %v", history, err)
	}
}

func TestDramaArrangePreviewAndAtomicApply(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := newDramaMaterialProject(t, svc, "分镜编排")
	settings := DramaSettings{Models: fakeDramaModels, MediaMode: DramaMediaManual, VideoContinuity: DramaContinuityScene, ReferenceLimit: 1}
	if err := svc.repo.UpdateDramaProduction(project, map[string]any{"settings_json": encodeDramaSettings(settings)}); err != nil {
		t.Fatal(err)
	}
	hero := createDramaMaterial(t, svc, project, "character", "白泽")
	prop := createDramaMaterial(t, svc, project, "prop", "铜铃")
	episode := model.DramaEpisode{ID: newID(), ProjectID: project, Number: 1, ShotCount: 3, DurationMs: 15000, Stage: model.DramaEpisodeDone, Approved: true}
	if err := fake.db.Create(&episode).Error; err != nil {
		t.Fatal(err)
	}
	var segments []model.DramaSegment
	var shots []model.DramaShot
	for i, scene := range []string{"门前", "门前", "楼上"} {
		segments = append(segments, model.DramaSegment{
			ID: newID(), ProjectID: project, EpisodeID: episode.ID, SegmentIndex: i,
			VideoPromptOverride: "参考图1出现", PromptStatus: model.DramaMediaReady, VideoStatus: model.DramaMediaReady,
			VideoResourceID: fake.resource("usr-drama", "video", "video/mp4"), TailFrameResourceID: fake.resource("usr-drama", "image", "image/png"),
		})
		shots = append(shots, model.DramaShot{
			ID: newID(), ProjectID: project, EpisodeID: episode.ID, SegmentIndex: i, Position: i, DurationMs: 5000,
			Scene: scene, Dialogue: "出发。回来！", Action: "抬头转身", SourceQuote: "原文不变", SourceNumber: "1a",
			CastIDsJSON: encodeStringList([]string{hero.ID}), PropIDsJSON: encodeStringList([]string{prop.ID}),
		})
	}
	if err := fake.db.Create(&shots).Error; err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Create(&segments).Error; err != nil {
		t.Fatal(err)
	}
	group := func(source int, keys ...string) DramaArrangeGroup {
		return DramaArrangeGroup{SourceID: segments[source].ID, ShotIDs: keys}
	}
	run := func(req DramaArrangeRequest) (*DramaArrangement, error) {
		return svc.ArrangeDramaShots("usr-drama", project, episode.ID, req)
	}
	first, second, third := shots[0].ID, shots[1].ID, shots[2].ID
	for _, invalid := range [][]DramaArrangeGroup{
		{group(0, first, second)}, {group(0, first, first, third)}, {group(0, first, second, third)},
		{group(0, first), group(1, second), {SourceID: "foreign", ShotIDs: []string{third}}},
	} {
		if _, err := run(DramaArrangeRequest{Revision: &episode.Revision, Segments: invalid}); err == nil {
			t.Fatal("accepted missing, duplicated, overlong or foreign grouping")
		}
	}
	request := DramaArrangeRequest{
		Revision: &episode.Revision,
		Edits:    []DramaArrangeEdit{{Kind: "split", ShotID: first, NewID: "b", AtMs: 2100, DialogueAt: 3, ActionAt: 2}},
		Segments: []DramaArrangeGroup{group(0, first), group(0, "b"), group(1, second), group(2, third)},
	}
	if _, err := svc.ArrangeDramaShots("other", project, episode.ID, request); err == nil {
		t.Fatal("foreign project")
	}
	preview, err := run(request)
	if err != nil || preview.Applied || len(preview.ShotIDs) != 0 || preview.Confirmation == "" || len(preview.Segments) != 4 || !preview.Segments[2].TailChanged || preview.Segments[3].TailChanged || preview.Segments[0].Capacity != 1 || len(preview.Warnings) == 0 {
		t.Fatalf("preview: %+v %v", preview, err)
	}
	request.Confirmation = "outdated"
	if _, err := run(request); err == nil {
		t.Fatal("accepted wrong confirmation")
	}
	if current, err := svc.repo.DramaShots(episode.ID); err != nil || len(current) != 3 || current[0].Dialogue != shots[0].Dialogue {
		t.Fatal("preview mutated episode")
	}
	request.Confirmation = preview.Confirmation
	result, err := run(request)
	if err != nil || !result.Applied || len(result.ShotIDs) != 4 {
		t.Fatalf("apply: %+v %v", result, err)
	}
	if _, err := run(request); err == nil {
		t.Fatal("accepted stale revision")
	}
	saved, err := svc.repo.DramaShots(episode.ID)
	if err != nil || len(saved) != 4 || saved[0].ID != first || saved[0].Dialogue != "出发。" || saved[1].Dialogue != "回来！" ||
		saved[1].SourceQuote != shots[0].SourceQuote || saved[1].SourceNumber != "1a" || saved[1].CastIDsJSON != shots[0].CastIDsJSON ||
		saved[1].Action != "转身" || saved[1].DurationMs != 2900 || saved[1].Position != 1 {
		t.Fatalf("split lost timing, bindings or source: %+v %v", saved, err)
	}
	for i, shot := range saved {
		if result.ShotIDs[i] != shot.ID {
			t.Fatalf("incorrect persisted shot mapping at %d: %v", i, result.ShotIDs)
		}
	}
	rows, err := svc.repo.DramaSegments(episode.ID)
	if err != nil || len(rows) != 4 || rows[0].VideoPromptOverride != segments[0].VideoPromptOverride || rows[0].PromptStatus != model.DramaPromptConflict ||
		rows[1].ID == rows[0].ID || rows[1].VideoResourceID != "" || rows[1].VideoStatus != "" || rows[2].VideoStatus != model.DramaMediaStale || rows[2].PromptStatus != model.DramaMediaReady ||
		rows[3].ID != segments[2].ID || rows[3].VideoStatus != model.DramaMediaReady || rows[3].VideoResourceID != segments[2].VideoResourceID {
		t.Fatalf("incorrect tail or prompt protection: %+v %v", rows, err)
	}
	ep, err := svc.repo.DramaEpisode(project, episode.ID)
	if err != nil || ep.ShotCount != 4 || ep.DurationMs != 15000 || !ep.FinalStale || ep.Approved || len(fake.requests) != 0 {
		t.Fatalf("incorrect episode after arrange: %+v %v", ep, err)
	}
	history, err := svc.repo.DramaRevisions(project, model.DramaHistoryBoard, episode.ID)
	if err != nil || len(history) != 1 || history[0].ShotCount != 3 {
		t.Fatalf("missing pre-edit history: %+v %v", history, err)
	}
	request = DramaArrangeRequest{
		Revision: &ep.Revision,
		Edits:    []DramaArrangeEdit{{Kind: "merge", ShotID: first, OtherID: saved[1].ID}},
		Segments: []DramaArrangeGroup{group(2, third), group(0, first, second)},
	}
	preview, err = run(request)
	if err != nil || preview.Retired != 2 || preview.Segments[1].DurationMs != 10000 {
		t.Fatalf("merge preview: %+v %v", preview, err)
	}
	request.Confirmation = preview.Confirmation
	if _, err := run(request); err != nil {
		t.Fatal(err)
	}
	saved, err = svc.repo.DramaShots(episode.ID)
	if err != nil || len(saved) != 3 || saved[0].ID != third || saved[1].ID != first || saved[1].DurationMs != 5000 || saved[2].SegmentIndex != 1 || len(fake.requests) != 0 {
		t.Fatalf("move and merge failed: %+v %v", saved, err)
	}
}

func TestDramaSceneTailPromptEditStopsAtCut(t *testing.T) {
	svc, _ := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	runDramaTicks(t, svc, project, 24)
	summary, err := svc.DramaSummary("usr-drama", project)
	if err != nil {
		t.Fatal(err)
	}
	settings := summary.Production.Settings
	settings.VideoContinuity = DramaContinuityScene
	if err := svc.repo.UpdateDramaProduction(project, map[string]any{"settings_json": encodeDramaSettings(settings)}); err != nil {
		t.Fatal(err)
	}
	episode := summary.Episodes[0].ID
	rows, err := svc.repo.DramaSegments(episode)
	if err != nil || len(rows) != 2 || !dramaSegmentVideoDone(rows[1]) {
		t.Fatalf("missing second scene: %v %v", rows, err)
	}
	prompt := "大厅里，主角转过身。"
	if err := svc.UpdateDramaSegment("usr-drama", project, episode, 0, UpdateDramaSegmentRequest{VideoPromptOverride: &prompt}); err != nil {
		t.Fatal(err)
	}
	current, err := svc.repo.DramaSegments(episode)
	if err != nil || current[0].VideoStatus != model.DramaMediaStale || current[1].Revision != rows[1].Revision || !dramaSegmentVideoDone(current[1]) {
		t.Fatalf("editing the hall should not affect the mountain scene: %v %v", current, err)
	}
}

func TestDramaShotPromptUsesVisibleCastAndOffscreenSpeaker(t *testing.T) {
	casts := map[string]model.DramaCast{
		"hero":  {ID: "hero", Kind: "character", Name: "阿岚"},
		"coat":  {ID: "coat", Kind: "character", Name: "阿岚", ParentID: "hero", LookName: "雨衣"},
		"voice": {ID: "voice", Kind: "character", Name: "小林", VoiceSampleResourceID: "audio"},
		"prop":  {ID: "prop", Kind: "prop", Name: "铜铃"},
		"room":  {ID: "room", Kind: "scene", Name: "门廊"},
	}
	shots := []model.DramaShot{
		{Position: 0, DurationMs: 2000, CastIDsJSON: `["hero"]`, SceneCastID: "room", Speaker: "小林（画外音）", Dialogue: "回来。"},
		{Position: 1, DurationMs: 3000, CastIDsJSON: `["hero"]`, LookCastIDsJSON: `["coat"]`, PropIDsJSON: `["prop"]`, Speaker: "阿岚", Dialogue: "好。"},
	}
	draft := buildDramaSegmentDrafts(DramaSettings{}, dramaBibleMeta{}, shots, casts, nil)[0]
	prompt := production.SegmentWriterPrompt(draft.input, "", nil)
	for _, text := range []string{"本镜场景：门廊", "本镜出镜：阿岚（默认造型）", "本镜画外声源：小林（画外音）", "本镜出镜：阿岚·雨衣", "本镜关联道具：铜铃"} {
		if !strings.Contains(prompt, text) {
			t.Fatalf("writer missing %q: %s", text, prompt)
		}
	}
	voices, err := dramaSegmentAudioSpeakers(shots, casts, dramaSpeakerIndex(casts), "")
	if err != nil || len(voices) != 1 || voices[0].ID != "voice" || draft.input.Shots[1].OffscreenSpeaker {
		t.Fatalf("unexpected audio binding: %v %v", voices, err)
	}
}

func TestDramaShotAssetBindingsKeepSpeakerAndPromptReferences(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := newDramaMaterialProject(t, svc, "分镜出场")
	hero := createDramaMaterial(t, svc, project, "character", "林逸")
	other := createDramaMaterial(t, svc, project, "character", "小江")
	prop := createDramaMaterial(t, svc, project, "prop", "银铃")
	scene := createDramaMaterial(t, svc, project, "scene", "客栈")
	foreign := createDramaMaterial(t, svc, newDramaMaterialProject(t, svc, "另一个作品"), "character", "林逸")
	look := func(name string) string {
		result, err := svc.AddDramaCastLook("usr-drama", project, hero.ID, DramaCastLookRequest{LookName: name, Appearance: name})
		if err != nil {
			t.Fatal(err)
		}
		return result["look"].(model.DramaCast).ID
	}
	first, second := look("长袍"), look("短衫")
	episode := model.DramaEpisode{ID: newID(), ProjectID: project, Number: 1, Stage: model.DramaEpisodeReview}
	segment := model.DramaSegment{ID: newID(), ProjectID: project, EpisodeID: episode.ID, PromptStatus: model.DramaMediaReady, VideoPromptOverride: "参考图1握着参考图2。"}
	shot := model.DramaShot{
		ID: newID(), ProjectID: project, EpisodeID: episode.ID, Speaker: "旁白", Dialogue: "只听一声脆响。", DurationMs: 5000,
		CastIDsJSON: encodeStringList([]string{hero.ID}), PropIDsJSON: encodeStringList([]string{prop.ID}),
	}
	for _, row := range []any{&episode, &segment, &shot} {
		if err := fake.db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	update := func(patch UpdateDramaShotRequest) (model.DramaShot, error) {
		patch.ExpectedUpdatedAt = testDramaShotStamp(t, svc, project, shot.ID)
		return svc.UpdateDramaShot("usr-drama", project, shot.ID, patch)
	}
	for _, patch := range []UpdateDramaShotRequest{
		{CastIDs: &[]string{foreign.ID}}, {CastIDs: &[]string{first}}, {CastIDs: &[]string{hero.ID, hero.ID}},
		{SceneCastID: &prop.ID}, {PropIDs: &[]string{hero.ID}}, {LookCastIDs: &[]string{first, second}},
		{CastIDs: &[]string{other.ID}, LookCastIDs: &[]string{first}},
		{SceneCastID: &scene.ID, PropIDs: &[]string{}}, // 正文仍引用银铃，不得静默换成客栈。
	} {
		if _, err := update(patch); err == nil {
			t.Fatalf("invalid asset binding accepted: %+v", patch)
		}
	}
	if current, err := svc.repo.DramaSegment(project, segment.ID); err != nil || current.Revision != segment.Revision {
		t.Fatalf("failed binding must leave segment unchanged: %+v %v", current, err)
	}
	patch := UpdateDramaShotRequest{CastIDs: &[]string{other.ID, hero.ID}, LookCastIDs: &[]string{first}, SceneCastID: &scene.ID}
	saved, err := update(patch)
	if err != nil || saved.Speaker != shot.Speaker || saved.Scene != scene.Name || saved.SceneCastID != scene.ID || saved.LookCastIDsJSON != encodeStringList([]string{first}) {
		t.Fatalf("binding changed speaker or dropped scene/look: %+v %v", saved, err)
	}
	current, err := svc.repo.DramaSegment(project, segment.ID)
	if err != nil || current.VideoPromptOverride != "参考图2握着参考图3。" || current.PromptStatus != model.DramaPromptConflict || dramaPromptReady(*current) {
		t.Fatalf("manual references lost after cast change: %+v %v", current, err)
	}
	if _, err := update(patch); err != nil {
		t.Fatal(err)
	}
	if repeated, err := svc.repo.DramaSegment(project, segment.ID); err != nil || repeated.Revision != current.Revision {
		t.Fatalf("unchanged assets invalidated segment: %+v %v", repeated, err)
	}
	manual, prompt := []string{prop.ID}, "参考图1响了。"
	if err := svc.UpdateDramaSegment("usr-drama", project, episode.ID, 0, UpdateDramaSegmentRequest{ReferenceCastIDs: &manual, VideoPromptOverride: &prompt}); err != nil {
		t.Fatal(err)
	}
	saved, err = update(UpdateDramaShotRequest{CastIDs: &[]string{other.ID}, PropIDs: &[]string{}, SceneCastID: ptr("")})
	if err != nil || saved.SceneCastID != "" || saved.Scene != scene.Name || saved.PropIDsJSON != "[]" || saved.LookCastIDsJSON != "[]" || saved.Speaker != shot.Speaker {
		t.Fatalf("unlink must preserve scene text and speaker and remove orphan look: %+v %v", saved, err)
	}
	current, err = svc.repo.DramaSegment(project, segment.ID)
	if err != nil || current.ReferenceCastIDsJSON != encodeStringList(manual) || current.VideoPromptOverride != prompt || len(fake.requests) != 0 {
		t.Fatalf("explicit segment reference was overwritten: %+v %v", current, err)
	}
}

func TestDramaRequestPreviewEqualsSubmission(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDramaWithMedia(t, svc, DramaReviewAuto, DramaMediaManual).Project.ID
	runDramaTicks(t, svc, project, 20)
	summary, _ := svc.DramaSummary("usr-drama", project)
	episode := summary.Episodes[0].ID
	// Generate only reference images first, then inspect the same inputs that video submission will use.
	if _, err := svc.ReleaseDramaMedia("usr-drama", project, ReleaseDramaMediaRequest{Target: "assets"}); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, project, 5)
	detail, err := svc.DramaEpisodeDetail("usr-drama", project, episode)
	if err != nil {
		t.Fatal(err)
	}
	preview := detail.Segments[0]
	kinds := []string{}
	for _, ref := range preview.Request.References {
		kinds = append(kinds, ref.Kind+":"+ref.Name)
		if !ref.Sent || ref.ResourceID == "" {
			t.Fatalf("ready reference images must be sent: %+v", ref)
		}
	}
	if strings.Join(kinds, ",") != "character:萧炎,character:纳兰嫣然,prop:退婚书,scene:萧家大厅" {
		t.Fatalf("references must list characters, props, then scenes: %v", kinds)
	}
	if !strings.Contains(preview.Request.Header, "参考图3：退婚书") {
		t.Fatalf("prop reference must be named in the request header: %q", preview.Request.Header)
	}
	if _, err := svc.ReleaseDramaMedia("usr-drama", project, ReleaseDramaMediaRequest{Target: "episodes", EpisodeIDs: []string{episode}}); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, svc, project, 12)
	var actual *CreateTaskRequest
	for i := range fake.requests {
		if fake.requests[i].Type == "canvas_video" {
			actual = &fake.requests[i]
			break
		}
	}
	if actual == nil {
		t.Fatal("video not submitted")
	}
	if actual.Operation != preview.Request.Operation || actual.Prompt != preview.Request.Header+"\n\n"+preview.VideoPrompt || actual.Input["config"].(map[string]any)["videoSeconds"] != itoa(preview.Request.Seconds) {
		t.Fatalf("preview mismatch: %+v %+v", preview, actual)
	}
}

func TestDramaLatePromptDoesNotOverwriteEditedShot(t *testing.T) {
	svc, _ := newDramaTestService(t)
	project := createTestDramaWithMedia(t, svc, DramaReviewAuto, DramaMediaManual).Project.ID
	runDramaTicks(t, svc, project, 20)
	summary, _ := svc.DramaSummary("usr-drama", project)
	episode := summary.Episodes[0].ID
	rows, _ := svc.repo.DramaSegments(episode)
	segment := rows[0]
	shots, _ := svc.repo.DramaShots(episode)
	dialogue := "新的台词"
	if _, err := svc.UpdateDramaShot("usr-drama", project, shots[0].ID, UpdateDramaShotRequest{ExpectedUpdatedAt: testDramaShotStamp(t, svc, project, shots[0].ID), Dialogue: &dialogue}); err != nil {
		t.Fatal(err)
	}
	text := "第1段视频提示词正文，旧的台词与场面信息。角色动作、机位、环境和声音都已经过时。继续写足长度以便通过基本内容检查。"
	result, _ := json.Marshal(map[string]any{"text": text})
	run := &dramaRun{s: svc, project: &summary.Project}
	payload, _ := json.Marshal(dramaRevisionPayload{Revision: segment.Revision, Seconds: 5})
	if err := run.applySegmentPrompt(&model.DramaJob{ShotID: segment.ID, PayloadJSON: string(payload)}, &model.Task{ID: "late", ResultJSON: string(result), CreatedAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	rows, _ = svc.repo.DramaSegments(episode)
	if rows[0].VideoPrompt == text || rows[0].PromptStatus != model.DramaMediaReady || !strings.Contains(rows[0].VideoPrompt, dialogue) {
		t.Fatalf("late prompt overwrote edited script: %+v", rows[0])
	}
}

func TestDramaSettingsRejectUnreadablePromptSkill(t *testing.T) {
	svc, _ := newDramaTestService(t)
	summary := createTestDrama(t, svc, DramaReviewAuto)
	settings := summary.Production.Settings
	settings.PromptSkill = &DramaSkillRef{SkillID: "missing-skill", SkillName: "不存在的技能"}
	_, err := svc.UpdateDramaSettings("usr-drama", summary.Project.ID, UpdateDramaSettingsRequest{Settings: &settings})
	assertSkillRuntimeStatus(t, err, 403)
	settings.PromptSkill = &DramaSkillRef{}
	if _, err := svc.UpdateDramaSettings("usr-drama", summary.Project.ID, UpdateDramaSettingsRequest{Settings: &settings}); err != nil {
		t.Fatalf("an empty skill ref clears the selection: %v", err)
	}
}
