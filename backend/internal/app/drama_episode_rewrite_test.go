package app

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

const rewriteTestOwner = "usr-drama"

type episodeRewriteFixture struct {
	service *Service
	backend *fakeDramaBackend
	project string
	episode DramaEpisodeDetail
	sibling DramaEpisodeDetail
	script  *DramaRewriteStep
	prompt  *DramaRewriteStep
}

func newEpisodeRewriteFixture(t *testing.T) episodeRewriteFixture {
	t.Helper()
	service, backend := newDramaTestService(t)
	service.dataDir = t.TempDir()
	projectID := createTestDrama(t, service, DramaReviewAuto).Project.ID
	runDramaTicks(t, service, projectID, 30)
	summary, err := service.DramaSummary(rewriteTestOwner, projectID)
	if err != nil || len(summary.Episodes) != 2 {
		t.Fatalf("prepare two episodes: %d, %v", len(summary.Episodes), err)
	}
	fixture := episodeRewriteFixture{service: service, backend: backend, project: projectID}
	fixture.episode = fixture.detail(t, summary.Episodes[0].ID)
	fixture.sibling = fixture.detail(t, summary.Episodes[1].ID)
	if len(fixture.episode.Segments) < 2 || len(fixture.episode.Shots) == 0 || fixture.episode.Episode.Stage != model.DramaEpisodeRender || fixture.sibling.Episode.Stage != model.DramaEpisodeRender {
		t.Fatalf("expected completed media on both episodes: %s / %s", fixture.episode.Episode.Stage, fixture.sibling.Episode.Stage)
	}
	skillAdministratorFixture(t, backend.db, rewriteTestOwner)
	channel := model.ModelChannel{ID: "rewrite-channel", Scope: model.ChannelScopeSystem, Enabled: true, Name: "集级重写测试"}
	if err := backend.db.Create(&channel).Error; err != nil {
		t.Fatal(err)
	}
	makeStep := func(key, method string) *DramaRewriteStep {
		t.Helper()
		entry := model.ChannelModel{ID: key, ChannelID: channel.ID, ModelKey: key, ProviderModelKey: key, DisplayName: key, Capability: "text", Protocol: model.ChannelInterfaceChatCompletion, Enabled: true}
		profile, err := json.Marshal(DefaultModelCapabilityConfigForModel(string(entry.Protocol), key))
		if err != nil {
			t.Fatal(err)
		}
		entry.CapabilityConfigJSON = string(profile)
		if err := backend.db.Create(&entry).Error; err != nil {
			t.Fatal(err)
		}
		tier := newSelectionPriceTier("tier-"+key, "{}", key, "fixed_request")
		tier.ChannelModelID = entry.ID
		if err := backend.db.Create(&tier).Error; err != nil {
			t.Fatal(err)
		}
		skill, err := service.CreateSkill(rewriteTestOwner, SkillMutationRequest{SkillName: key, Description: method, Instruction: "# " + key + "\n\n" + method, Tag: "drama", IsPrivate: true})
		if err != nil {
			t.Fatal(err)
		}
		return &DramaRewriteStep{Model: DramaModelChoice{ChannelID: channel.ID, ModelKey: key}, Skill: &DramaSkillRef{SkillID: skill.SkillID, Path: "SKILL.md"}}
	}
	fixture.script = makeStep("rewrite-script", "用水纹转场设计分镜")
	fixture.prompt = makeStep("rewrite-prompt", "用足音标记镜内节拍")
	return fixture
}

func (fixture episodeRewriteFixture) detail(t *testing.T, episodeID string) DramaEpisodeDetail {
	t.Helper()
	detail, err := fixture.service.DramaEpisodeDetail(rewriteTestOwner, fixture.project, episodeID)
	if err != nil {
		t.Fatal(err)
	}
	return detail
}

func (fixture episodeRewriteFixture) adoptStoryboard(t *testing.T, before DramaEpisodeDetail) {
	t.Helper()
	waiting := fixture.detail(t, before.Episode.ID)
	candidate := waiting.StoryboardCandidate
	if candidate == nil || len(candidate.Shots) == 0 || !reflect.DeepEqual(waiting.Shots, before.Shots) || len(waiting.Segments) != len(before.Segments) || waiting.Segments[0].ID != before.Segments[0].ID {
		t.Fatalf("expected a separate storyboard preview before adoption: stage=%s error=%s", waiting.Episode.Stage, waiting.Episode.Error)
	}
	adopted, err := fixture.service.ApproveDramaEpisode(rewriteTestOwner, fixture.project, before.Episode.ID, ApproveDramaEpisodeRequest{StoryboardDecision: "accept", Revision: &waiting.Episode.Revision})
	if err != nil || adopted.StoryboardCandidate != nil || len(adopted.Shots) != len(candidate.Shots) || adopted.Shots[0].ID != candidate.Shots[0].ID || !adopted.Episode.RewriteReviewRequired {
		t.Fatalf("adoption should install the selected storyboard and still require review: %v", err)
	}
}

func TestDramaHistoryIndependentSourceAndBoard(t *testing.T) {
	f := newEpisodeRewriteFixture(t)
	s, ep := f.service, f.episode.Episode
	chapterID := f.episode.Chapters[0].ID
	history := func(chapter string) DramaHistoryView {
		t.Helper()
		view, err := s.DramaHistory(rewriteTestOwner, f.project, ep.ID, chapter)
		if err != nil {
			t.Fatal(err)
		}
		return view
	}
	source := history(chapterID)
	update := "新版原文，一切从这里开始。"
	if _, err := s.UpdateDramaChapter(rewriteTestOwner, f.project, chapterID, UpdateDramaChapterRequest{ExpectedUpdatedAt: testDramaChapterStamp(t, s, f.project, chapterID), Text: &update}); err != nil {
		t.Fatal(err)
	}
	changed := history(chapterID)
	if len(changed.Versions) != 1 || changed.Current.SourceText != update || len(history("").Versions) != 0 {
		t.Fatal("source save changed the storyboard or missed its checkpoint")
	}
	req := DramaHistoryRequest{ChapterID: chapterID, Revision: &source.Revision, BaseHash: source.BaseHash}
	restore := func(id string, request DramaHistoryRequest) error {
		_, err := s.WriteDramaHistory(rewriteTestOwner, f.project, ep.ID, id, request)
		return err
	}
	if err := restore(changed.Versions[0].ID, req); err == nil {
		t.Fatal("stale chapter was overwritten")
	}
	req.BaseHash = changed.BaseHash
	if err := restore(changed.Versions[0].ID, req); err != nil {
		t.Fatal(err)
	}
	reverted := history(chapterID)
	if reverted.BaseHash != source.BaseHash || len(reverted.Versions) != 3 {
		t.Fatal("source restore should be reversible")
	}
	if _, err := s.DramaHistory("other-user", f.project, ep.ID, chapterID); err == nil {
		t.Fatal("other user read source history")
	}
	board := history("")
	req = DramaHistoryRequest{Revision: &board.Revision, BaseHash: board.BaseHash, Label: "导演审稿"}
	for range 2 {
		if err := restore("", req); err != nil {
			t.Fatal(err)
		}
	}
	saved := history("")
	if len(saved.Versions) != 1 || saved.Versions[0].Label != req.Label {
		t.Fatal("identical snapshots were not deduplicated")
	}
	id := saved.Versions[0].ID
	if _, err := s.DramaHistoryDetail(rewriteTestOwner, f.project, f.sibling.Episode.ID, "", id); err == nil {
		t.Fatal("history escaped the episode")
	}
	first := board.Current.Shots[0]
	segment := board.Current.Segments[0]
	if protected, err := s.repo.HasDramaHistoryReferences([]string{segment.VideoResourceID}); err != nil || !protected {
		t.Fatalf("missing historical video reference: %v", err)
	}
	if err := f.backend.db.Model(&model.DramaShot{}).Where("id = ?", first.ID).Update("action", "新动作").Error; err != nil {
		t.Fatal(err)
	}
	if err := restore(id, req); err == nil {
		t.Fatal("stale shot accepted")
	}
	req.BaseHash = history("").BaseHash
	req.SourceShotID, req.TargetShotID = first.ID, first.ID
	if err := restore(id, req); err != nil {
		t.Fatal(err)
	}
	after := history("")
	if after.Current.Shots[0].Action != first.Action || after.Current.Segments[0].ID != segment.ID || after.Current.Segments[0].PromptStatus != model.DramaPromptConflict {
		t.Fatal("single restore lost identity or review barrier")
	}
	req = DramaHistoryRequest{Revision: &after.Revision, BaseHash: after.BaseHash}
	if err := restore(after.Versions[1].ID, req); err != nil {
		t.Fatal(err)
	}
	full := history("")
	if full.Current.Shots[0].Action != "新动作" || full.Current.Segments[0].VideoResourceID != segment.VideoResourceID || full.Current.Segments[0].VideoStatus != model.DramaMediaStale {
		t.Fatal("full restore lost the saved media or script")
	}
	detail := f.detail(t, ep.ID)
	if !detail.Episode.RewriteReviewRequired || !detail.Episode.HistoryMediaHeld || detail.Episode.MediaReleased || detail.Episode.Approved {
		t.Fatal("restore released paid tasks")
	}
	if jobs, err := s.repo.ActiveDramaEpisodeJobs(f.project, ep.ID, -1); err != nil || len(jobs) != 0 {
		t.Fatalf("restore created jobs: %v %v", jobs, err)
	}
	for _, seg := range detail.Segments {
		if err := s.UpdateDramaSegment(rewriteTestOwner, f.project, ep.ID, seg.Index, UpdateDramaSegmentRequest{VideoPromptOverride: &seg.VideoPrompt}); err != nil {
			t.Fatal(err)
		}
	}
	current := f.detail(t, ep.ID)
	_, err := s.ApproveDramaEpisode(rewriteTestOwner, f.project, ep.ID, ApproveDramaEpisodeRequest{})
	assertSkillRuntimeStatus(t, err, 400)
	_, err = s.ApproveDramaEpisode(rewriteTestOwner, f.project, ep.ID, ApproveDramaEpisodeRequest{Revision: &detail.Episode.Revision})
	assertSkillRuntimeStatus(t, err, 409)
	calls := len(f.backend.requests)
	approved, err := s.ApproveDramaEpisode(rewriteTestOwner, f.project, ep.ID, ApproveDramaEpisodeRequest{Revision: &current.Episode.Revision})
	if err != nil || !approved.Episode.HistoryMediaHeld || !approved.Episode.Approved || approved.Episode.RewriteReviewRequired || approved.Episode.MediaReleased {
		t.Fatalf("history approval should keep media held: %+v %v", approved.Episode, err)
	}
	runDramaTicks(t, s, f.project, 5)
	if len(f.backend.requests) != calls || f.detail(t, ep.ID).Segments[0].VideoResourceID != segment.VideoResourceID {
		t.Fatal("approving history generated new media or removed the archived video")
	}
	generate := GenerateDramaSegmentsRequest{Segments: []int{0}, OnlySelected: true, ExpectedRevision: &approved.Episode.Revision}
	beforeVideo := f.backend.byKind["video"]
	if _, err := s.GenerateDramaSegments(rewriteTestOwner, f.project, ep.ID, generate); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, s, f.project, 8)
	partial := f.detail(t, ep.ID)
	if f.backend.byKind["video"] != beforeVideo+1 || !partial.Episode.HistoryMediaHeld || partial.Segments[1].VideoResourceID != approved.Segments[1].VideoResourceID {
		t.Fatal("selective regeneration should only submit the chosen segment")
	}
	if _, err := s.GenerateDramaSegments(rewriteTestOwner, f.project, ep.ID, generate); err == nil {
		t.Fatal("old confirmation generated the same selection twice")
	}
	generate.ExpectedRevision = &partial.Episode.Revision
	generate.Segments = nil
	for _, seg := range partial.Segments {
		generate.Segments = append(generate.Segments, seg.Index)
	}
	if _, err := s.GenerateDramaSegments(rewriteTestOwner, f.project, ep.ID, generate); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, s, f.project, 20)
	done := f.detail(t, ep.ID)
	if f.backend.byKind["video"] != beforeVideo+1+len(generate.Segments) || done.Episode.HistoryMediaHeld || done.Episode.Stage != model.DramaEpisodeRender {
		t.Fatalf("full remake failed to return to editing: %+v", done.Episode)
	}
}

func TestDramaHistoryShotPreservesManualReferenceIdentity(t *testing.T) {
	f := newEpisodeRewriteFixture(t)
	s, shot := f.service, f.episode.Shots[0]
	ids := decodeStringList(shot.CastIDsJSON)
	if len(ids) < 2 {
		t.Fatal("fixture must have two characters on screen")
	}
	history := func() DramaHistoryView {
		t.Helper()
		view, err := s.DramaHistory(rewriteTestOwner, f.project, shot.EpisodeID, "")
		if err != nil {
			t.Fatal(err)
		}
		return view
	}
	setActors := func(actors ...string) {
		t.Helper()
		if err := f.backend.db.Model(&model.DramaShot{}).Where("id = ?", shot.ID).Update("cast_ids_json", encodeStringList(actors)).Error; err != nil {
			t.Fatal(err)
		}
	}
	save := func() string {
		t.Helper()
		view := history()
		saved, err := s.WriteDramaHistory(rewriteTestOwner, f.project, shot.EpisodeID, "", DramaHistoryRequest{Revision: &view.Revision, BaseHash: view.BaseHash, Label: "镜头设定"})
		if err != nil {
			t.Fatal(err)
		}
		return saved.ID
	}
	setActors(ids[1], ids[0])
	reordered := save()
	setActors(ids[1])
	removed := save()
	setActors(ids[0], ids[1])
	if err := s.repo.UpdateDramaSegmentFields(f.episode.Segments[0].ID, map[string]any{
		"reference_cast_ids_json": "", "reference_order_json": "", "video_prompt_override": "参考图1回头，参考图2进门。",
	}); err != nil {
		t.Fatal(err)
	}
	current := history()
	request := DramaHistoryRequest{Revision: &current.Revision, BaseHash: current.BaseHash, SourceShotID: shot.ID, TargetShotID: shot.ID}
	if _, err := s.WriteDramaHistory(rewriteTestOwner, f.project, shot.EpisodeID, removed, request); err == nil || !strings.Contains(err.Error(), "参考图1") {
		t.Fatalf("removing a referenced actor should identify the conflicting token: %v", err)
	}
	if after := history(); after.BaseHash != current.BaseHash || after.Revision != current.Revision || len(after.Versions) != len(current.Versions) {
		t.Fatal("a rejected restore changed the board or saved a partial version")
	}
	if _, err := s.WriteDramaHistory(rewriteTestOwner, f.project, shot.EpisodeID, reordered, request); err != nil {
		t.Fatal(err)
	}
	if after := history().Current.Segments[0]; after.VideoPromptOverride != "参考图2回头，参考图1进门。" || after.PromptStatus != model.DramaPromptConflict {
		t.Fatalf("restore did not remap the handwritten prompt atomically: %+v", after)
	}
}

func TestDramaEpisodeRewriteUsesSelectedModelsAndSkills(t *testing.T) {
	for _, scope := range []string{"storyboard_and_prompts", "prompts"} {
		t.Run(scope, func(t *testing.T) {
			fixture := newEpisodeRewriteFixture(t)
			service, projectID := fixture.service, fixture.project
			episodeID := fixture.episode.Episode.ID
			manual := "手写版本保留这一句，并把镜头停在门边。"
			if scope == "prompts" {
				if err := service.UpdateDramaSegment(rewriteTestOwner, projectID, episodeID, 0, UpdateDramaSegmentRequest{VideoPromptOverride: &manual}); err != nil {
					t.Fatal(err)
				}
			}
			before := fixture.detail(t, episodeID)
			productionBefore, err := service.repo.DramaProduction(projectID)
			if err != nil {
				t.Fatal(err)
			}
			req := RewriteDramaEpisodeRequest{Scope: scope, Revision: &before.Episode.Revision, Prompt: fixture.prompt}
			if scope == "storyboard_and_prompts" {
				req.Script = fixture.script
			}
			requestsAtStart := len(fixture.backend.requests)
			queued, err := service.RewriteDramaEpisode(rewriteTestOwner, projectID, episodeID, req)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(queued.Shots, before.Shots) || queued.Segments[0].VideoResourceID != before.Segments[0].VideoResourceID || !queued.Episode.RewriteReviewRequired {
				t.Fatal("queuing replaced the current media or storyboard before a new result")
			}
			if req.Script != nil {
				runDramaTicks(t, service, projectID, 4)
				fixture.adoptStoryboard(t, before)
			}
			runDramaTicks(t, service, projectID, 12)
			after := fixture.detail(t, episodeID)
			scriptCalls, promptCalls := 0, 0
			for _, task := range fixture.backend.requests[requestsAtStart:] {
				config, ok := task.Input["config"].(map[string]any)
				if task.Type != "canvas_text" || !ok || config["channelId"] != "rewrite-channel" || task.ProjectID != projectID {
					t.Fatalf("unexpected task before review: type=%s model=%s project=%s", task.Type, task.Model, task.ProjectID)
				}
				switch task.Model {
				case fixture.script.Model.ModelKey:
					scriptCalls++
					if !strings.Contains(task.Prompt, "用水纹转场设计分镜") || strings.Contains(task.Prompt, "用足音标记镜内节拍") {
						t.Fatal("script task did not receive its selected skill")
					}
				case fixture.prompt.Model.ModelKey:
					promptCalls++
					if !strings.Contains(task.Prompt, "用足音标记镜内节拍") || strings.Contains(task.Prompt, "用水纹转场设计分镜") {
						t.Fatal("prompt task did not receive its selected skill")
					}
				default:
					t.Fatalf("wrong text model: %s", task.Model)
				}
			}
			if promptCalls != len(after.Segments) || promptCalls == 0 {
				t.Fatalf("prompt calls %d, segments %d", promptCalls, len(after.Segments))
			}
			if scope == "prompts" {
				if scriptCalls != 0 || !reflect.DeepEqual(after.Shots, before.Shots) || len(after.Segments) != len(before.Segments) {
					t.Fatal("prompt-only rewrite altered the storyboard")
				}
				for index, segment := range after.Segments {
					if segment.ID != before.Segments[index].ID || segment.VideoResourceID != before.Segments[index].VideoResourceID {
						t.Fatal("prompt-only rewrite removed a segment or its video")
					}
				}
				if current := after.Segments[0]; !current.Custom || current.VideoPrompt != manual || current.Generated == "" || current.PromptStatus != model.DramaPromptReview {
					t.Fatalf("AI candidate displaced a handwritten prompt: %+v", current)
				}
				if err := service.UpdateDramaSegment(rewriteTestOwner, projectID, episodeID, 0, UpdateDramaSegmentRequest{VideoPromptOverride: &manual}); err != nil {
					t.Fatal(err)
				}
				runDramaTicks(t, service, projectID, 5)
				after = fixture.detail(t, episodeID)
			} else if scriptCalls != 1 || len(after.Shots) == 0 || before.Shots[0].ID == after.Shots[0].ID {
				t.Fatal("successful storyboard rewrite did not replace the shots exactly once")
			}
			productionAfter, err := service.repo.DramaProduction(projectID)
			if err != nil || productionAfter.SettingsJSON != productionBefore.SettingsJSON {
				t.Fatalf("project settings changed: %v", err)
			}
			sibling := fixture.detail(t, fixture.sibling.Episode.ID)
			if !reflect.DeepEqual(sibling.Shots, fixture.sibling.Shots) || !reflect.DeepEqual(sibling.Segments, fixture.sibling.Segments) || sibling.Episode.Revision != fixture.sibling.Episode.Revision {
				t.Fatal("episode rewrite affected a sibling episode")
			}
			if after.Episode.Stage != model.DramaEpisodeReview || !after.Episode.RewriteReviewRequired || after.Episode.Approved {
				t.Fatalf("auto production did not stop at episode review: %+v", after.Episode)
			}
			videoCalls := fixture.backend.byKind["video"]
			if _, err := service.ApproveDramaEpisode(rewriteTestOwner, projectID, episodeID, testDramaReviewInput(t, service, rewriteTestOwner, projectID, episodeID)); err != nil {
				t.Fatal(err)
			}
			runDramaTicks(t, service, projectID, 10)
			if fixture.backend.byKind["video"] <= videoCalls {
				t.Fatal("explicit episode approval did not resume video generation")
			}
		})
	}
}

func TestDramaEpisodeRewriteRejectsInvalidScopesAndConcurrentChanges(t *testing.T) {
	fixture := newEpisodeRewriteFixture(t)
	service, projectID, episodeID := fixture.service, fixture.project, fixture.episode.Episode.ID
	revision := fixture.episode.Episode.Revision
	for _, req := range []RewriteDramaEpisodeRequest{
		{Scope: "unknown", Revision: &revision, Prompt: fixture.prompt},
		{Scope: "prompts", Prompt: fixture.prompt},
		{Scope: "prompts", Revision: &revision, Script: fixture.script, Prompt: fixture.prompt},
		{Scope: "storyboard_and_prompts", Revision: &revision, Prompt: fixture.prompt},
		{Scope: "prompts", Revision: &revision, Prompt: &DramaRewriteStep{Model: fakeDramaModels.Video}},
	} {
		_, err := service.RewriteDramaEpisode(rewriteTestOwner, projectID, episodeID, req)
		assertSkillRuntimeStatus(t, err, 400)
	}
	req := RewriteDramaEpisodeRequest{Scope: "storyboard_and_prompts", Revision: &revision, Script: fixture.script, Prompt: fixture.prompt}
	if _, err := service.RewriteDramaEpisode("other-owner", projectID, episodeID, req); err == nil {
		t.Fatal("non-owner could rewrite the episode")
	}
	queued, err := service.RewriteDramaEpisode(rewriteTestOwner, projectID, episodeID, req)
	if err != nil {
		t.Fatal(err)
	}
	var conflict *AppError
	if _, err := service.RewriteDramaEpisode(rewriteTestOwner, projectID, episodeID, req); !errors.As(err, &conflict) || conflict.Reason != "drama_episode_revision_conflict" {
		t.Fatalf("stale request: %v", err)
	}
	req.Revision = &queued.Episode.Revision
	if _, err := service.RewriteDramaEpisode(rewriteTestOwner, projectID, episodeID, req); !errors.As(err, &conflict) || conflict.Reason != "drama_episode_busy" {
		t.Fatalf("busy request: %v", err)
	}
	start := len(fixture.backend.requests)
	runDramaTicks(t, service, projectID, 1)
	if len(fixture.backend.requests) != start+1 || fixture.backend.requests[start].Model != fixture.script.Model.ModelKey {
		t.Fatal("rewrite was not submitted before the competing edit")
	}
	action := "她把桌上的信折好。"
	shotID := fixture.episode.Shots[0].ID
	_, err = service.UpdateDramaShot(rewriteTestOwner, projectID, shotID, UpdateDramaShotRequest{ExpectedUpdatedAt: testDramaShotStamp(t, service, projectID, shotID), Action: &action})
	assertSkillRuntimeStatus(t, err, 409)
	runDramaTicks(t, service, projectID, 8)
	after := fixture.detail(t, episodeID)
	if after.StoryboardCandidate == nil || !reflect.DeepEqual(after.Shots, fixture.episode.Shots) || len(fixture.backend.requests) != start+1 {
		t.Fatal("competing edit lost the candidate, altered the original or dispatched dependent work")
	}
	_, err = service.UpdateDramaShot(rewriteTestOwner, projectID, shotID, UpdateDramaShotRequest{ExpectedUpdatedAt: testDramaShotStamp(t, service, projectID, shotID), Action: &action})
	assertSkillRuntimeStatus(t, err, 409)
	err = service.UpdateDramaSegment(rewriteTestOwner, projectID, episodeID, 0, UpdateDramaSegmentRequest{VideoPromptOverride: &action})
	assertSkillRuntimeStatus(t, err, 409)
	_, err = service.InsertDramaShot(rewriteTestOwner, projectID, shotID, InsertDramaShotRequest{Position: "after"})
	assertSkillRuntimeStatus(t, err, 409)
	_, err = service.ScheduleDramaShotDeletion(rewriteTestOwner, projectID, shotID)
	assertSkillRuntimeStatus(t, err, 409)
	if _, err = service.ApproveDramaEpisode(rewriteTestOwner, projectID, episodeID, ApproveDramaEpisodeRequest{StoryboardDecision: "discard", Revision: &after.Episode.Revision}); err != nil {
		t.Fatal(err)
	}
	if _, err = service.UpdateDramaShot(rewriteTestOwner, projectID, shotID, UpdateDramaShotRequest{ExpectedUpdatedAt: testDramaShotStamp(t, service, projectID, shotID), Action: &action}); err != nil || fixture.detail(t, episodeID).Shots[0].Action != action {
		t.Fatalf("discarding candidate did not restore editing: %v", err)
	}
}

func TestDramaEpisodeCanUseExistingPromptsAfterFailedRewrite(t *testing.T) {
	fixture := newEpisodeRewriteFixture(t)
	service, projectID, episode := fixture.service, fixture.project, fixture.episode.Episode
	row, err := service.repo.DramaProduction(projectID)
	if err != nil {
		t.Fatal(err)
	}
	settings := parseDramaSettings(row.SettingsJSON)
	settings.MediaMode, settings.ReviewMode = DramaMediaManual, DramaReviewEvery
	encoded, err := json.Marshal(settings)
	if err != nil {
		t.Fatal(err)
	}
	if err := service.repo.UpdateDramaProduction(projectID, map[string]any{"settings_json": string(encoded)}); err != nil {
		t.Fatal(err)
	}
	queued, err := service.RewriteDramaEpisode(rewriteTestOwner, projectID, episode.ID, RewriteDramaEpisodeRequest{
		Scope: "storyboard_and_prompts", Revision: &episode.Revision, Script: fixture.script, Prompt: fixture.prompt,
	})
	if err != nil {
		t.Fatal(err)
	}
	req := ApproveDramaEpisodeRequest{UseExistingPrompts: true, Revision: &queued.Episode.Revision}
	_, err = service.ApproveDramaEpisode(rewriteTestOwner, projectID, episode.ID, req)
	assertSkillRuntimeStatus(t, err, 400)
	job, err := service.repo.LatestDramaJob(projectID, model.DramaJobScript, episode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := service.repo.UpdateDramaJobStatus(projectID, job.ID, model.DramaJobFailed, "自动重写后仍未通过"); err != nil {
		t.Fatal(err)
	}
	if err := service.repo.UpdateDramaEpisodeUser(episode.ID, map[string]any{"error": "", "media_released": false}); err != nil {
		t.Fatal(err)
	}
	segments, err := service.repo.DramaSegments(episode.ID)
	if err != nil {
		t.Fatal(err)
	}
	pending := segments[1]
	if err := service.repo.UpdateDramaSegmentFields(pending.ID, map[string]any{"video_status": "", "video_resource_id": "", "tail_frame_resource_id": ""}); err != nil {
		t.Fatal(err)
	}
	_, err = service.ApproveDramaEpisode(rewriteTestOwner, projectID, episode.ID, req)
	assertSkillRuntimeStatus(t, err, 409)
	current := fixture.detail(t, episode.ID).Episode
	req.Revision = &current.Revision
	if _, err := service.ApproveDramaEpisode("other-owner", projectID, episode.ID, req); err == nil {
		t.Fatal("non-owner could confirm the existing prompts")
	}
	_, err = service.ApproveDramaEpisode(rewriteTestOwner, projectID, episode.ID, ApproveDramaEpisodeRequest{})
	assertSkillRuntimeStatus(t, err, 400)
	promptJob := episodeRewriteJob(&current, model.DramaJobSegmentPrompt, pending.ID, pending.Revision, &dramaRewriteSteps{Prompt: fixture.prompt}, 0, "prompt in progress")
	if err := service.repo.CreateDramaJobs([]model.DramaJob{promptJob}); err != nil {
		t.Fatal(err)
	}
	_, err = service.ApproveDramaEpisode(rewriteTestOwner, projectID, episode.ID, req)
	assertSkillRuntimeStatus(t, err, 400)
	if err := service.repo.UpdateDramaJobStatus(projectID, promptJob.ID, model.DramaJobCanceled, promptJob.Error); err != nil {
		t.Fatal(err)
	}
	if err := service.repo.UpdateDramaSegmentFields(pending.ID, map[string]any{"prompt_status": model.DramaPromptConflict}); err != nil {
		t.Fatal(err)
	}
	_, err = service.ApproveDramaEpisode(rewriteTestOwner, projectID, episode.ID, req)
	assertSkillRuntimeStatus(t, err, 400)
	if err := service.repo.UpdateDramaSegmentFields(pending.ID, map[string]any{"prompt_status": model.DramaMediaReady}); err != nil {
		t.Fatal(err)
	}
	before, err := service.repo.DramaSegments(episode.ID)
	if err != nil {
		t.Fatal(err)
	}
	approved, err := service.ApproveDramaEpisode(rewriteTestOwner, projectID, episode.ID, req)
	if err != nil {
		t.Fatal(err)
	}
	if result := approved.Episode; result.Stage != model.DramaEpisodeReview || !result.Approved || result.RewriteReviewRequired || result.MediaReleased || result.Error != "" {
		t.Fatalf("expected recovered manual episode: %+v", result)
	}
	if !reflect.DeepEqual(approved.Shots, fixture.episode.Shots) || approved.ScriptJob == nil || approved.ScriptJob.Status != model.DramaJobFailed {
		t.Fatal("recovering the old prompts changed the storyboard or erased the failed job")
	}
	after, err := service.repo.DramaSegments(episode.ID)
	if err != nil || !reflect.DeepEqual(before, after) || after[0].VideoResourceID == "" {
		t.Fatalf("recovering the old prompts changed the existing segments: %v", err)
	}
	videoCalls := fixture.backend.byKind["video"]
	runDramaTicks(t, service, projectID, 3)
	if fixture.backend.byKind["video"] != videoCalls {
		t.Fatal("confirmation started video generation while manual media was held")
	}
	if _, err := service.GenerateDramaSegments(rewriteTestOwner, projectID, episode.ID, GenerateDramaSegmentsRequest{Segments: []int{pending.SegmentIndex}}); err != nil {
		t.Fatalf("manual video generation remained blocked after confirmation: %v", err)
	}
	runDramaTicks(t, service, projectID, 5)
	if fixture.backend.byKind["video"] != videoCalls+1 {
		t.Fatal("the explicit video request did not generate the remaining segment")
	}
}

func TestDramaEpisodeRewriteFailedScriptKeepsPreviousBoard(t *testing.T) {
	fixture := newEpisodeRewriteFixture(t)
	original := fixture.episode
	rejected := 0
	fixture.backend.fail = func(task CreateTaskRequest) bool {
		if task.Model != fixture.script.Model.ModelKey {
			return false
		}
		rejected++
		return true
	}
	beforeRequests := len(fixture.backend.requests)
	_, err := fixture.service.RewriteDramaEpisode(rewriteTestOwner, fixture.project, original.Episode.ID, RewriteDramaEpisodeRequest{
		Scope: "storyboard_and_prompts", Revision: &original.Episode.Revision, Script: fixture.script, Prompt: fixture.prompt,
	})
	if err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, fixture.service, fixture.project, 8)
	after := fixture.detail(t, original.Episode.ID)
	if rejected == 0 || after.ScriptJob == nil || after.ScriptJob.Status != model.DramaJobFailed || after.ScriptJob.Error == "" {
		t.Fatal("upstream rejection was not recorded on the script job")
	}
	if !reflect.DeepEqual(after.Shots, original.Shots) || !reflect.DeepEqual(after.Segments, original.Segments) || len(fixture.backend.requests) != beforeRequests {
		t.Fatal("failed script replaced the existing storyboard, media or submitted follow-up tasks")
	}
}

func TestDramaEpisodeRescriptWaitsForDecision(t *testing.T) {
	fixture := newEpisodeRewriteFixture(t)
	service, projectID, before := fixture.service, fixture.project, fixture.episode
	id := before.Episode.ID
	start := len(fixture.backend.requests)
	queued, err := service.RescriptDramaEpisode(rewriteTestOwner, projectID, id)
	if err != nil || !reflect.DeepEqual(queued.Shots, before.Shots) || queued.StoryboardCandidate != nil {
		t.Fatalf("rescript should leave the old storyboard visible: %v", err)
	}
	runDramaTicks(t, service, projectID, 10)
	waiting := fixture.detail(t, id)
	if waiting.StoryboardCandidate == nil || !reflect.DeepEqual(waiting.Segments, before.Segments) || len(fixture.backend.requests) != start+1 {
		t.Fatalf("preview should leave segments intact and only request the script: %d requests, %s", len(fixture.backend.requests)-start, waiting.Episode.Error)
	}
	summary, err := service.DramaSummary(rewriteTestOwner, projectID)
	if err != nil || len(summary.Inbox) == 0 || summary.Inbox[0].ID != "storyboard:"+id {
		t.Fatalf("missing comparison in inbox: %+v, %v", summary.Inbox, err)
	}
	if _, err := service.RescriptDramaEpisode(rewriteTestOwner, projectID, id); err == nil {
		t.Fatal("rescript must not overwrite a pending candidate")
	}
	if _, err := service.ApproveDramaEpisode(rewriteTestOwner, projectID, id, ApproveDramaEpisodeRequest{StoryboardDecision: "accept", Revision: &before.Episode.Revision}); err == nil {
		t.Fatal("accepted a stale decision")
	}
	decision := ApproveDramaEpisodeRequest{StoryboardDecision: "discard", Revision: &waiting.Episode.Revision}
	if _, err := service.ApproveDramaEpisode("other-owner", projectID, id, decision); err == nil {
		t.Fatal("accepted a decision from another user")
	}
	after, err := service.ApproveDramaEpisode(rewriteTestOwner, projectID, id, decision)
	if err != nil || after.StoryboardCandidate != nil || after.Episode.Stage != before.Episode.Stage || after.Episode.RewriteReviewRequired || !reflect.DeepEqual(after.Shots, before.Shots) || !reflect.DeepEqual(after.Segments, before.Segments) {
		t.Fatalf("discard should restore the previous workflow without touching media: %v", err)
	}
	if _, err := service.ApproveDramaEpisode(rewriteTestOwner, projectID, id, decision); err == nil {
		t.Fatal("discard could be applied twice")
	}
	fixture.backend.fail = func(task CreateTaskRequest) bool { return task.Type == "canvas_text" }
	if _, err := service.RescriptDramaEpisode(rewriteTestOwner, projectID, id); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, service, projectID, 8)
	failed := fixture.detail(t, id)
	if !failed.CanDiscardStoryboard || failed.StoryboardCandidate != nil || failed.ScriptJob == nil || failed.ScriptJob.Status != model.DramaJobFailed || !reflect.DeepEqual(failed.Shots, before.Shots) || !reflect.DeepEqual(failed.Segments, before.Segments) {
		t.Fatal("a failed rescript must keep the storyboard and all its media")
	}
	decision.Revision = &failed.Episode.Revision
	restored, err := service.ApproveDramaEpisode(rewriteTestOwner, projectID, id, decision)
	if err != nil || restored.CanDiscardStoryboard || restored.Episode.Stage != before.Episode.Stage || restored.Episode.RewriteReviewRequired || !reflect.DeepEqual(restored.Segments, before.Segments) {
		t.Fatalf("failed rescript should release the original board: %v", err)
	}
	again, err := service.RescriptDramaEpisode(rewriteTestOwner, projectID, id)
	if err != nil || again.ScriptJob == nil {
		t.Fatalf("queue another rescript: %v", err)
	}
	if _, err := service.CancelDramaJob(rewriteTestOwner, projectID, again.ScriptJob.ID); err != nil {
		t.Fatal(err)
	}
	cancelled := fixture.detail(t, id)
	if cancelled.Episode.Stage != before.Episode.Stage || cancelled.Episode.RewriteReviewRequired || !reflect.DeepEqual(cancelled.Segments, before.Segments) {
		t.Fatal("cancel must release the original storyboard")
	}
}

func TestDramaEpisodeRescriptPassthrough(t *testing.T) {
	fixture := newEpisodeRewriteFixture(t)
	service, projectID := fixture.service, fixture.project
	id := fixture.episode.Episode.ID
	chapter := fixture.episode.Chapters[0].ID
	if err := fixture.backend.db.Model(&model.DramaEpisode{}).Where("id = ?", id).Updates(map[string]any{
		"source_format": production.SourceStoryboard, "passthrough": true, "chapter_ids_json": encodeStringList([]string{chapter}), "source_windows_json": "",
	}).Error; err != nil {
		t.Fatal(err)
	}
	text := `[{"scene":"纸伞铺","action":"她抬手","durationSeconds":3,"videoPrompt":"镜头推进"}]`
	if _, err := service.UpdateDramaChapter(rewriteTestOwner, projectID, chapter, UpdateDramaChapterRequest{ExpectedUpdatedAt: testDramaChapterStamp(t, service, projectID, chapter), Text: &text}); err != nil {
		t.Fatal(err)
	}
	before := fixture.detail(t, id)
	start := len(fixture.backend.requests)
	if _, err := service.RescriptDramaEpisode(rewriteTestOwner, projectID, id); err != nil {
		t.Fatal(err)
	}
	scene := model.DramaCast{ID: newID(), ProjectID: projectID, Kind: "scene", Name: "纸伞铺"}
	if err := service.repo.CreateDramaCasts([]model.DramaCast{scene}); err != nil {
		t.Fatal(err)
	}
	fixture.adoptStoryboard(t, before)
	after := fixture.detail(t, id)
	if after.Shots[0].SceneCastID != scene.ID {
		t.Fatal("adoption must reuse assets added while comparing")
	}
	if after.Episode.Stage != model.DramaEpisodeReview || len(after.Segments) != 1 || after.Segments[0].VideoPrompt != "镜头推进" || len(fixture.backend.requests) != start {
		t.Fatalf("import should preserve authored prompts without using a text model: %s", after.Episode.Stage)
	}
}

func TestDramaEpisodeRewriteKeepsExecutableTimingBeyondTarget(t *testing.T) {
	fixture := newEpisodeRewriteFixture(t)
	service, projectID, episodeID := fixture.service, fixture.project, fixture.episode.Episode.ID
	row, err := service.repo.DramaProduction(projectID)
	if err != nil {
		t.Fatal(err)
	}
	settings := parseDramaSettings(row.SettingsJSON)
	settings.EpisodeSeconds = 120
	settings.Storyboard.SegmentMode, settings.Storyboard.SegmentMinSeconds, settings.Storyboard.SegmentMaxSeconds = production.SegmentRange, 27, 30
	video := dramaVideoFixture()
	video.Duration = VideoDurationConfig{Selection: "range", Min: 27, Max: 30, Step: 1, Default: 27}
	setDramaVideoCapability(t, service, fixture.backend, video)
	if err := service.repo.UpdateDramaProduction(projectID, map[string]any{"settings_json": encodeDramaSettings(settings), "status": model.DramaStatusPaused}); err != nil {
		t.Fatal(err)
	}
	before := fixture.detail(t, episodeID)
	result := func(count int, dialogue string, seconds float64) string {
		shots := make([]production.ScriptShot, count)
		for index := range shots {
			shots[index] = production.ScriptShot{Scene: "后山", Action: "少年抬头", Dialogue: dialogue, DurationSeconds: seconds}
		}
		script, err := json.Marshal(map[string]any{"shots": shots})
		if err != nil {
			t.Fatal(err)
		}
		output, err := json.Marshal(map[string]string{"text": string(script)})
		if err != nil {
			t.Fatal(err)
		}
		return string(output)
	}
	modelResult := result(73, "快把守在桥头的人叫回来吧", 2.7)
	var scriptTasks []string
	promptCalls := 0
	service.dramaTaskHook = func(userID string, req CreateTaskRequest, timeline *renderProject) (*model.Task, error) {
		task, err := fixture.backend.submit(userID, req, timeline)
		if err != nil {
			return nil, err
		}
		switch req.Model {
		case fixture.script.Model.ModelKey:
			scriptTasks = append(scriptTasks, task.ID)
			task.ResultJSON = modelResult
			err = fixture.backend.db.Model(task).Update("result_json", modelResult).Error
		case fixture.prompt.Model.ModelKey:
			promptCalls++
		}
		return task, err
	}
	_, err = service.RewriteDramaEpisode(rewriteTestOwner, projectID, episodeID, RewriteDramaEpisodeRequest{Scope: "storyboard_and_prompts", Revision: &before.Episode.Revision, Script: fixture.script, Prompt: fixture.prompt})
	if err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, service, projectID, 4)
	fixture.adoptStoryboard(t, before)
	runDramaTicks(t, service, projectID, 12)
	after := fixture.detail(t, episodeID)
	if len(scriptTasks) != 1 || len(after.Shots) != 73 || after.Episode.Stage != model.DramaEpisodeReview || after.Episode.Error != "" || promptCalls != len(after.Segments) || reflect.DeepEqual(after.Shots, before.Shots) {
		t.Fatalf("executable over-budget rewrite should replace the board and continue: scripts=%d shots=%d stage=%s prompts=%d segments=%d error=%q", len(scriptTasks), len(after.Shots), after.Episode.Stage, promptCalls, len(after.Segments), after.Episode.Error)
	}
	job, err := service.repo.LatestDramaJob(projectID, model.DramaJobScript, episodeID)
	if err != nil || job.TaskID != scriptTasks[0] || job.Status != model.DramaJobSucceeded || !dramaAttemptRecorded(job, scriptTasks[0]) {
		t.Fatalf("successful over-budget result must remain bound to its paid task: %+v %v", job, err)
	}
}

func TestDramaEpisodeRewriteDoesNotResubmitForSceneRounding(t *testing.T) {
	for _, test := range []struct {
		name       string
		sceneSizes []int
		request    int
	}{
		{"within allowance", []int{7, 9, 9, 9, 11}, 130},
		{"requires a shorter model slot", []int{7, 7, 7, 8, 8, 8}, 150},
	} {
		t.Run(test.name, func(t *testing.T) {
			fixture := newEpisodeRewriteFixture(t)
			service, projectID, episodeID := fixture.service, fixture.project, fixture.episode.Episode.ID
			row, err := service.repo.DramaProduction(projectID)
			if err != nil {
				t.Fatal(err)
			}
			settings := parseDramaSettings(row.SettingsJSON)
			settings.EpisodeSeconds = 120
			settings.Storyboard.Pacing = production.PacingRapid
			settings.Storyboard.SegmentMode = production.SegmentAuto
			video := dramaVideoFixture()
			video.Duration = VideoDurationConfig{Selection: "range", Min: 25, Max: 30, Step: 1, Default: 25}
			setDramaVideoCapability(t, service, fixture.backend, video)
			if err := service.repo.UpdateDramaProduction(projectID, map[string]any{"settings_json": encodeDramaSettings(settings), "status": model.DramaStatusPaused}); err != nil {
				t.Fatal(err)
			}

			sceneNames := []string{"桥头", "城门", "南街", "客栈", "院中", "书房"}
			var shots []production.ScriptShot
			for index, size := range test.sceneSizes {
				seconds := 2.65
				if index == 0 {
					seconds = 2.6
				}
				for range size {
					shots = append(shots, production.ScriptShot{Scene: sceneNames[index], Action: "少年停下脚步", DurationSeconds: seconds})
				}
			}
			text, err := json.Marshal(map[string]any{"shots": shots})
			if err != nil {
				t.Fatal(err)
			}
			result, err := json.Marshal(map[string]string{"text": string(text)})
			if err != nil {
				t.Fatal(err)
			}
			var scriptTasks []string
			promptCalls := 0
			service.dramaTaskHook = func(userID string, req CreateTaskRequest, timeline *renderProject) (*model.Task, error) {
				task, err := fixture.backend.submit(userID, req, timeline)
				if err != nil {
					return nil, err
				}
				switch req.Model {
				case fixture.script.Model.ModelKey:
					scriptTasks = append(scriptTasks, task.ID)
					task.ResultJSON = string(result)
					err = fixture.backend.db.Model(task).Update("result_json", task.ResultJSON).Error
				case fixture.prompt.Model.ModelKey:
					promptCalls++
				}
				return task, err
			}
			before := fixture.detail(t, episodeID)
			if _, err := service.RewriteDramaEpisode(rewriteTestOwner, projectID, episodeID, RewriteDramaEpisodeRequest{
				Scope: "storyboard_and_prompts", Revision: &before.Episode.Revision, Script: fixture.script, Prompt: fixture.prompt,
			}); err != nil {
				t.Fatal(err)
			}
			runDramaTicks(t, service, projectID, 4)
			fixture.adoptStoryboard(t, before)
			runDramaTicks(t, service, projectID, 16)
			after := fixture.detail(t, episodeID)
			if len(scriptTasks) != 1 {
				t.Fatalf("scene rounding should submit one storyboard request, got %d", len(scriptTasks))
			}
			if after.Episode.DurationMs != 118900 || len(after.Shots) != 45 || after.Episode.Stage != model.DramaEpisodeReview || promptCalls != len(test.sceneSizes) {
				t.Fatalf("the original draft should advance to review: %d ms, %d shots, %s, %d prompt calls", after.Episode.DurationMs, len(after.Shots), after.Episode.Stage, promptCalls)
			}
			var requestedSeconds int
			for _, segment := range after.Segments {
				requestedSeconds += segment.Request.Seconds
			}
			if requestedSeconds != test.request {
				t.Fatalf("model requests total %d seconds, want %d", requestedSeconds, test.request)
			}
		})
	}
}

func TestDramaEpisodeRewriteOnInactiveProductionOnlySchedulesRequestedText(t *testing.T) {
	for _, scenario := range []struct{ status, scope string }{
		{model.DramaStatusPaused, "storyboard_and_prompts"},
		{model.DramaStatusPaused, "prompts"},
		{model.DramaStatusCompleted, "prompts"},
	} {
		t.Run(scenario.status+"/"+scenario.scope, func(t *testing.T) {
			fixture := newEpisodeRewriteFixture(t)
			service, projectID := fixture.service, fixture.project
			original := fixture.episode.Episode
			first, waiting := fixture.episode.Segments[0], fixture.episode.Segments[1]
			ordinary := []model.DramaJob{
				{ID: newID(), ProjectID: projectID, EpisodeID: fixture.sibling.Episode.ID, ShotID: fixture.sibling.Segments[0].ID, Kind: model.DramaJobSegmentPrompt, Status: model.DramaJobQueued},
				{ID: newID(), ProjectID: projectID, EpisodeID: fixture.sibling.Episode.ID, ShotID: fixture.sibling.Segments[1].ID, Kind: model.DramaJobSegmentVideo, Status: model.DramaJobQueued},
			}
			superseded := []model.DramaJob{
				{ID: newID(), ProjectID: projectID, EpisodeID: original.ID, ShotID: first.ID, Kind: model.DramaJobSegmentPrompt, Status: model.DramaJobQueued},
				{ID: newID(), ProjectID: projectID, EpisodeID: original.ID, ShotID: first.ID, Kind: model.DramaJobSegmentVideo, Status: model.DramaJobQueued},
			}
			if err := service.repo.CreateDramaJobs(append(ordinary, superseded...)); err != nil {
				t.Fatal(err)
			}
			if err := service.repo.UpdateDramaSegmentFields(first.ID, map[string]any{"prompt_status": model.DramaMediaQueued, "video_status": model.DramaMediaQueued}); err != nil {
				t.Fatal(err)
			}
			if err := fixture.backend.db.Where("project_id = ? AND episode_id = ? AND shot_id = ?", projectID, original.ID, waiting.ID).Delete(&model.DramaJob{}).Error; err != nil {
				t.Fatal(err)
			}
			if err := service.repo.UpdateDramaSegmentFields(waiting.ID, map[string]any{"video_status": model.DramaMediaQueued, "video_resource_id": "", "video_seconds": 0, "tail_frame_resource_id": ""}); err != nil {
				t.Fatal(err)
			}
			if err := service.repo.UpdateDramaProduction(projectID, map[string]any{"status": scenario.status}); err != nil {
				t.Fatal(err)
			}
			pending := fixture.detail(t, original.ID).Segments[1]
			if pending.VideoStatus != model.DramaMediaQueued || pending.VideoJob != nil || pending.VideoWait == "" {
				t.Fatalf("expected the queued card with a wait reason and no job: %+v", pending)
			}
			siblingBefore, err := service.repo.DramaSegments(fixture.sibling.Episode.ID)
			if err != nil {
				t.Fatal(err)
			}
			req := RewriteDramaEpisodeRequest{Scope: scenario.scope, Revision: &original.Revision, Prompt: fixture.prompt}
			if scenario.scope == "storyboard_and_prompts" {
				req.Script = fixture.script
				if err := fixture.backend.db.Model(&model.DramaCast{}).Where("project_id = ? AND name = ?", projectID, "后山").Update("name", "旧山道").Error; err != nil {
					t.Fatal(err)
				}
			}
			start := len(fixture.backend.requests)
			if _, err := service.RewriteDramaEpisode(rewriteTestOwner, projectID, original.ID, req); err != nil {
				t.Fatal(err)
			}
			if req.Script != nil {
				runDramaTicks(t, service, projectID, 4)
				for _, job := range superseded {
					stored, err := service.repo.DramaJob(projectID, job.ID)
					if err != nil || stored.Status != model.DramaJobQueued || stored.TaskID != "" {
						t.Fatalf("the old job must wait for the decision: %+v, %v", stored, err)
					}
				}
				fixture.adoptStoryboard(t, fixture.episode)
			}
			for _, job := range superseded {
				stored, err := service.repo.DramaJob(projectID, job.ID)
				if err != nil || stored.Status != model.DramaJobCanceled || stored.TaskID != "" {
					t.Fatalf("old unsubmitted job was not retired: %+v, %v", stored, err)
				}
			}
			for round := 0; round < 15; round++ {
				candidates, err := service.repo.RunningDramaProductions(20)
				if err != nil {
					t.Fatal(err)
				}
				if len(candidates) == 0 {
					if round == 0 {
						t.Fatal("scheduler did not discover an explicit rewrite on the inactive production")
					}
					break
				}
				if len(candidates) != 1 || candidates[0].ProjectID != projectID || candidates[0].Status != scenario.status {
					t.Fatalf("rewrite changed the production status: %+v", candidates)
				}
				if err := service.tickDrama(&candidates[0]); err != nil {
					t.Fatal(err)
				}
			}
			after := fixture.detail(t, original.ID)
			if after.Episode.Stage != model.DramaEpisodeReview || !after.Episode.RewriteReviewRequired || len(after.Segments) < 2 {
				t.Fatalf("single-episode text rewrite did not reach review: %s, %d segments", after.Episode.Stage, len(after.Segments))
			}
			for _, segment := range after.Segments {
				if segment.VideoStatus == model.DramaMediaQueued || segment.VideoStatus == model.DramaMediaRunning || segment.PromptStatus != model.DramaMediaReady {
					t.Fatalf("rewrite did not supersede old video demand before review: %+v", segment)
				}
			}
			expected := map[string]int{fixture.prompt.Model.ModelKey: len(after.Segments)}
			if req.Script != nil {
				expected[fixture.script.Model.ModelKey] = 1
				assets, err := service.repo.LatestDramaJob(projectID, model.DramaJobCastExtract, original.ID)
				if err != nil || assets.Status != model.DramaJobSucceeded || !assets.RunWhilePaused {
					t.Fatalf("new location text must finish within this episode's rewrite: %+v, %v", assets, err)
				}
				expected[fakeDramaModels.textFor(DramaStepBible).ModelKey]++
			}
			actual := map[string]int{}
			for _, task := range fixture.backend.requests[start:] {
				if task.Type != "canvas_text" {
					t.Fatalf("unexpected media generation before review: %s", task.Type)
				}
				actual[task.Model]++
			}
			if !reflect.DeepEqual(actual, expected) {
				t.Fatalf("submitted %v, expected %v", actual, expected)
			}
			approved, err := service.ApproveDramaEpisode(rewriteTestOwner, projectID, original.ID, testDramaReviewInput(t, service, rewriteTestOwner, projectID, original.ID))
			if err != nil || !approved.Episode.Approved || approved.Episode.RewriteReviewRequired {
				t.Fatalf("could not approve the rewrite independently: %v", err)
			}
			row, err := service.repo.DramaProduction(projectID)
			if err != nil || row.Status != scenario.status {
				t.Fatalf("approving one episode resumed the entire production: %+v, %v", row, err)
			}
			siblingAfter, err := service.repo.DramaSegments(fixture.sibling.Episode.ID)
			if err != nil || !reflect.DeepEqual(siblingAfter, siblingBefore) {
				t.Fatalf("sibling segment state changed during rewrite: %v", err)
			}
			for _, job := range ordinary {
				stored, err := service.repo.DramaJob(projectID, job.ID)
				if err != nil || stored.Status != model.DramaJobQueued || stored.TaskID != "" {
					t.Fatalf("unrelated queued job was consumed: %+v, %v", stored, err)
				}
			}
		})
	}
	for _, jobStatus := range []string{model.DramaJobQueued, model.DramaJobRunning} {
		t.Run("dispatched_video/"+jobStatus, func(t *testing.T) {
			fixture := newEpisodeRewriteFixture(t)
			service, projectID, episode := fixture.service, fixture.project, fixture.episode.Episode
			if err := service.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusPaused}); err != nil {
				t.Fatal(err)
			}
			task := model.Task{ID: newID(), UserID: rewriteTestOwner, ProjectID: projectID, Type: "canvas_video", Status: model.TaskStatusRunning}
			if err := fixture.backend.db.Create(&task).Error; err != nil {
				t.Fatal(err)
			}
			jobs := []model.DramaJob{
				{ID: newID(), ProjectID: projectID, EpisodeID: episode.ID, ShotID: fixture.episode.Segments[0].ID, Kind: model.DramaJobSegmentPrompt, Status: model.DramaJobQueued},
				{ID: newID(), ProjectID: projectID, EpisodeID: episode.ID, ShotID: fixture.episode.Segments[1].ID, Kind: model.DramaJobSegmentVideo, Status: jobStatus, TaskID: task.ID},
			}
			if err := service.repo.CreateDramaJobs(jobs); err != nil {
				t.Fatal(err)
			}
			req := RewriteDramaEpisodeRequest{Scope: "prompts", Revision: &episode.Revision, Prompt: fixture.prompt}
			_, err := service.RewriteDramaEpisode(rewriteTestOwner, projectID, episode.ID, req)
			var conflict *AppError
			if !errors.As(err, &conflict) || conflict.Status != 409 || conflict.Reason != "drama_episode_busy" {
				t.Fatalf("rewriting during an already dispatched video: %v", err)
			}
			for _, job := range jobs {
				stored, err := service.repo.DramaJob(projectID, job.ID)
				if err != nil || stored.Status != job.Status || stored.TaskID != job.TaskID {
					t.Fatalf("rejected rewrite changed a queued or dispatched job: %+v, %v", stored, err)
				}
			}
		})
	}
}
