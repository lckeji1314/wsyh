package app

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

func TestDramaScriptFirstAppearanceAndExplicitLookOverride(t *testing.T) {
	svc, _, project, episode, hero := setupLateAssetDrama(t, DramaMediaManual)
	run := lateAssetRun(svc, project, mustDramaProduction(t, svc, project.ID))
	defaultLook := model.DramaCast{
		ID: newID(), ProjectID: project.ID, Kind: "character", Name: hero.Name, ParentID: hero.ID,
		LookName: "工装", Appearance: "蓝色帆布工装", LookFromChapter: 1, LookToChapter: 3,
	}
	if err := svc.repo.CreateDramaCasts([]model.DramaCast{defaultLook}); err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.UpdateDramaCastFields(hero.ID, map[string]any{"aliases_json": encodeStringList([]string{"周师傅"})}); err != nil {
		t.Fatal(err)
	}
	parsed := production.ScriptParseResult{
		Cast: []production.ScriptCast{
			{Kind: "character", Name: "张维民", Appearance: "黑色中山装"},
			{Kind: "look", Name: "张维民", Look: "出差", Appearance: "浅灰色长风衣"},
			{Kind: "look", Name: "周师傅", Look: "宴会", Appearance: "棕色西服"},
		},
		Shots: []production.ScriptShot{
			{Characters: []string{"张维民"}, Looks: production.LookChoices{"张维民": "出差"}, Action: "下车"},
			{Characters: []string{"张维民"}, Looks: production.LookChoices{"张维民": "出差"}, Action: "走进屋内"},
			{Characters: []string{"周师傅"}, Looks: production.LookChoices{hero.Name: "宴会"}, Action: "起身相迎"},
			{Characters: []string{hero.Name}, Action: "回忆昨天在工厂的场景"},
		},
	}
	if err := run.applyScriptShots(episode, parsed, false, nil); err != nil {
		t.Fatal(err)
	}
	shots, err := svc.repo.DramaShots(episode.ID)
	if err != nil || len(shots) != len(parsed.Shots) {
		t.Fatalf("saved shots: %+v, %v", shots, err)
	}
	for index, want := range []string{"出差", "出差", "宴会", "工装"} {
		ids, looks := decodeStringList(shots[index].CastIDsJSON), decodeStringList(shots[index].LookCastIDsJSON)
		if len(ids) != 1 || len(looks) != 1 {
			t.Fatalf("shot %d should bind a character and one look: %v %v", index, ids, looks)
		}
		look, err := svc.repo.DramaCast(project.ID, looks[0])
		if err != nil || look.ParentID != ids[0] || look.LookName != want {
			t.Fatalf("shot %d should use %s: %+v, %v", index, want, look, err)
		}
	}
	if shots[0].LookCastIDsJSON != shots[1].LookCastIDsJSON || shots[3].LookCastIDsJSON != encodeStringList([]string{defaultLook.ID}) {
		t.Fatal("same outfit must reuse its ID and the unspecified shot must retain its chapter default")
	}
}

func TestDramaLateAssetRespectsManualAndLockedFields(t *testing.T) {
	svc, _, project, episode, _ := setupLateAssetDrama(t, DramaMediaManual)
	run := lateAssetRun(svc, project, mustDramaProduction(t, svc, project.ID))
	created := []model.DramaCast{
		{ID: newID(), ProjectID: project.ID, Kind: "character", Name: "张维民"},
		{ID: newID(), ProjectID: project.ID, Kind: "character", Name: "王琳"},
		{ID: newID(), ProjectID: project.ID, Kind: "prop", Name: "铜壳收音机"},
	}
	if err := svc.repo.CreateDramaCasts(created); err != nil {
		t.Fatal(err)
	}
	job := lateAssetExtractJob(episode, created)
	if job == nil {
		t.Fatal("missing cast extract job")
	}
	if err := svc.repo.UpdateDramaCastFields(created[2].ID, map[string]any{"locked": true}); err != nil {
		t.Fatal(err)
	}
	if task, skip, err := run.submitCastExtract(job, nil); err != nil || skip || task == nil || strings.Contains(job.PayloadJSON, created[2].ID) {
		t.Fatalf("locked prop must be excluded from submission and late writes: %+v, %v", job, err)
	}
	if err := svc.repo.UpdateDramaCastFields(created[2].ID, map[string]any{"locked": false}); err != nil {
		t.Fatal(err)
	}
	aliases := encodeStringList([]string{"张先生"})
	if err := svc.repo.UpdateDramaCastFields(created[0].ID, map[string]any{
		"appearance": "短发", "role": "配角", "voice_instructions": "低沉", "aliases_json": aliases,
	}); err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.UpdateDramaCastFields(created[1].ID, map[string]any{"locked": true}); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(map[string]string{"text": `{"characters":[{"name":"张维民","description":"电工","appearance":"长发","voice":"高亢","role":"主角","aliases":["老张"]},{"name":"王琳","appearance":"金发","description":"商人","looks":[{"name":"宴会","appearance":"黑裙"}]}],"props":[{"name":"铜壳收音机","appearance":"黑色塑料外壳"}]}`})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := run.applyCastExtract(job, &model.Task{ResultJSON: string(raw)}); err != nil {
			t.Fatal(err)
		}
	}
	first, err := svc.repo.DramaCast(project.ID, created[0].ID)
	if err != nil || first.Appearance != "短发" || first.Role != "配角" || first.VoiceInstructions != "低沉" || first.AliasesJSON != aliases || first.Description != "电工" {
		t.Fatalf("only the missing description may be filled: %+v, %v", first, err)
	}
	locked, err := svc.repo.DramaCast(project.ID, created[1].ID)
	if err != nil || !locked.Locked || locked.Appearance != "" || locked.Description != "" {
		t.Fatalf("late extraction changed locked character: %+v, %v", locked, err)
	}
	prop, err := svc.repo.DramaCast(project.ID, created[2].ID)
	if err != nil || prop.Locked || prop.Appearance != "" {
		t.Fatalf("late extraction changed a prop outside the submitted targets: %+v, %v", prop, err)
	}
	casts, err := svc.repo.DramaCasts(project.ID)
	if err != nil || len(dramaLooksForCharacter(casts, locked.ID)) != 0 {
		t.Fatalf("late extraction created a look for a locked character: %v", err)
	}
	if task, skip, err := run.submitCastExtract(job, nil); err != nil || !skip || task != nil {
		t.Fatalf("locked or already filled targets must not be purchased again: %v, %v, %v", task, skip, err)
	}
}

func TestDramaFirstScriptProtectsChapterEditedBeforeTaskCreation(t *testing.T) {
	svc, upstream, project, episode, _ := setupLateAssetDrama(t, DramaMediaManual)
	run := lateAssetRun(svc, project, mustDramaProduction(t, svc, project.ID))
	if err := svc.repo.UpdateDramaEpisodeUser(episode.ID, map[string]any{"stage": model.DramaEpisodeScript}); err != nil {
		t.Fatal(err)
	}
	job := &model.DramaJob{ID: newID(), Kind: model.DramaJobScript, ProjectID: project.ID, EpisodeID: episode.ID}
	task, skip, err := run.submit(job)
	if err != nil || skip || task == nil || !strings.Contains(job.PayloadJSON, "scriptSourceHash") {
		t.Fatalf("script source not captured: %+v, %v, %v", job, skip, err)
	}
	calls := len(upstream.requests)
	// 模拟读完正文后、任务建档前完成的人工编辑。仅比较 task.CreatedAt 会漏掉它。
	chapter := decodeStringList(episode.ChapterIDsJSON)[0]
	editTime := time.Now().Add(time.Second)
	if err := upstream.db.Model(&model.ProjectUnit{}).Where("project_id = ? AND id = ?", project.ID, chapter).
		Updates(map[string]any{"source_text": "人工修改后的章节", "updated_at": editTime}).Error; err != nil {
		t.Fatal(err)
	}
	task.CreatedAt = editTime.Add(time.Second)
	var issue *dramaResultIssue
	if err := run.applyScript(job, task); !errors.As(err, &issue) || !strings.Contains(issue.Error(), "原文已修改") {
		t.Fatalf("superseded first draft must be held for review: %v", err)
	}
	shots, err := svc.repo.DramaShots(episode.ID)
	if err != nil || len(shots) != 0 {
		t.Fatalf("superseded draft was applied: %+v, %v", shots, err)
	}
	if _, _, err := run.submit(job); err == nil || len(upstream.requests) != calls {
		t.Fatalf("automatic retry re-purchased an outdated draft: %v, %d calls", err, len(upstream.requests))
	}
}
