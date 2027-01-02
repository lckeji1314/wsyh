package app

import (
	"encoding/json"
	"fmt"
	"runtime"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

// 用相同的两个固定 ID 互换故事顺序，模拟升级前保留的矛盾数据。经真实排产捕获交给模型替身的请求。
func TestDramaStoryScheduledPromptRespectsTimeline(t *testing.T) {
	for _, test := range []struct {
		name    string
		orders  []int
		anchor  int
		blocked bool
		present bool
	}{
		{"1_then_3", []int{1, 3}, 0, true, false},
		{"3_then_1", []int{3, 1}, 0, true, false},
		{"later_flashback", []int{1}, 1, false, true},
		{"flashback", []int{1}, 0, false, false},
		{"present", []int{3}, 0, false, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			svc, fake := newDramaTestService(t)
			project := createTestDramaWithMedia(t, svc, DramaReviewEvery, DramaMediaManual).Project
			if err := svc.repo.UpdateDramaProduction(project.ID, map[string]any{"stage": model.DramaStageProduce, "plan_done": true}); err != nil {
				t.Fatal(err)
			}
			ep := model.DramaEpisode{ID: "ep3", Number: 3, ProjectID: project.ID, Title: "路口", Stage: model.DramaEpisodePrompts, Revision: 1, ShotCount: 2}
			prior := model.DramaEpisode{ID: "ep2", Number: 2, ProjectID: project.ID, Title: "线索", Stage: model.DramaEpisodeDone, Revision: 1}
			actors := []model.DramaCast{
				{ID: "lin", ProjectID: project.ID, Name: "林晚", Kind: "character", ImageStatus: model.DramaMediaDraft},
				{ID: "ring", ProjectID: project.ID, Name: "戒指", Kind: "prop", ImageStatus: model.DramaMediaDraft},
			}
			shots := []model.DramaShot{}
			segments := []model.DramaSegment{}
			for i := 0; i < 2; i++ {
				shots = append(shots, model.DramaShot{ID: fmt.Sprintf("shot%d", i), Position: i, ProjectID: project.ID, EpisodeID: ep.ID, SegmentIndex: i, Scene: "路口", Action: "林晚看向戒指", CastIDsJSON: `["lin"]`, PropIDsJSON: `["ring"]`, DurationMs: 5000})
				segments = append(segments, model.DramaSegment{ID: fmt.Sprintf("seg%d", i), ProjectID: project.ID, EpisodeID: ep.ID, SegmentIndex: i, Revision: 1})
			}
			segments[1].PromptStatus = model.DramaMediaReady
			segments[1].VideoPrompt = "看向戒指。"
			for _, row := range []any{&prior, &ep, &actors, &shots, &segments} {
				if err := fake.db.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			for _, row := range []struct {
				who, what, topic, value string
				order                   int
			}{
				{"lin", "knowledge", "暗号", "知情甲证", 2},
				{"lin", "state", "", "受伤甲证", 2},
				{"ring", "owner", "", "持有旧证", 1},
				{"ring", "owner", "", "持有新证", 2},
				{"", "audience", "暗号", "已向观众揭示", 2},
			} {
				if _, err := svc.WriteDramaStoryFact(project.UserID, project.ID, "", DramaStoryFactRequest{EpisodeID: prior.ID, ExpectedEpisodeRevision: &prior.Revision, SubjectID: row.who, Predicate: row.what, Topic: row.topic, StoryOrder: row.order, Status: "confirmed", Value: row.value}); err != nil {
					t.Fatal(err)
				}
			}
			source := storySources{episodes: map[string]model.DramaEpisode{ep.ID: ep}, shots: map[string]model.DramaShot{}}
			for _, shot := range shots {
				source.shots[shot.ID] = shot
			}
			for i, n := range test.orders {
				fact := model.DramaStoryFact{ProjectID: project.ID, EpisodeID: ep.ID, ShotID: shots[test.anchor].ID, ID: fmt.Sprintf("mark-%d", i), Predicate: "timeline", Status: "confirmed", StoryOrder: n, Origin: "human", Revision: 1, Value: map[int]string{1: "回忆锚点", 3: "现实锚点"}[n]}
				if !source.bind(&fact) {
					t.Fatal("invalid source")
				}
				if err := svc.repo.SaveDramaStoryFact(fact); err != nil {
					t.Fatal(err)
				}
			}
			runDramaTicks(t, svc, project.ID, 1)
			if test.blocked {
				if len(fake.requests) != 0 {
					t.Fatalf("ambiguous chronology submitted %d tasks", len(fake.requests))
				}
				return
			}
			if len(fake.requests) != 1 || fake.requests[0].Type != "canvas_text" {
				t.Fatalf("unexpected submitted requests %d %+v", len(fake.requests), fake.byKind)
			}
			p := fake.requests[0].Prompt
			for _, value := range []string{"知情甲证", "受伤甲证", "持有新证"} {
				if strings.Contains(p, value) != test.present {
					t.Errorf("unexpected %q visibility", value)
				}
			}
			if !strings.Contains(p, "已向观众揭示") || strings.Contains(p, "持有旧证") == test.present {
				t.Error("wrong audience or prop timeline")
			}
			if test.anchor == 1 {
				r := dramaRun{s: svc, project: &project, casts: actors}
				_, opening, err := r.storyScope(ep, []production.Chapter{{Text: "林晚看向戒指"}})
				if err != nil {
					t.Fatal(err)
				}
				if strings.Contains(p, "回忆锚点") || strings.Contains(opening, "回忆锚点") {
					t.Error("future flashback leaked into episode opening or previous shot")
				}
			}
		})
	}
}

// 统计调度到生成任务边界的输入。字节数来自序列化请求，Token 取项目计费估算，
// 通过测试替身采集，实际供应商的计费量另计。耗时仅记录，输入边界单独校验。
func TestDramaStoryLongSourceRequestCost(t *testing.T) {
	const section = 10000
	for _, size := range []int{30000, 300000, 1000000, 3000000} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			svc, fake := newDramaTestService(t)
			chapters := make([]DramaChapterInput, size/section)
			for i := range chapters {
				lead := fmt.Sprintf("章节证据%04d", i+1)
				chapters[i] = DramaChapterInput{Title: fmt.Sprintf("第%d章", i+1), Text: lead + strings.Repeat("曜", section-utf8.RuneCountInString(lead))}
			}
			settings := DramaSettings{EpisodeMode: DramaEpisodeModeAuto, Models: fakeDramaModels, MediaMode: DramaMediaManual}
			settings.EpisodeSeconds = 60
			settings.Storyboard.SegmentMode, settings.Storyboard.SegmentSeconds = production.SegmentFixed, 5
			summary, err := svc.CreateDrama("usr-drama", CreateDramaRequest{Name: "长卷", Start: true, Settings: settings, Chapters: chapters})
			if err != nil {
				t.Fatal(err)
			}
			id := summary.Project.ID
			p, err := svc.repo.DramaProduction(id)
			if err != nil {
				t.Fatal(err)
			}
			r := dramaRun{s: svc, project: &summary.Project, production: p, settings: parseDramaSettings(p.SettingsJSON)}
			if err = r.loadCasts(); err != nil {
				t.Fatal(err)
			}
			units, err := svc.repo.DramaChapterSummaries(id)
			if err != nil || len(units) != len(chapters) {
				t.Fatalf("chapters=%d, err=%v", len(units), err)
			}
			episode := model.DramaEpisode{ID: newID(), ProjectID: id, Number: 1, Stage: model.DramaEpisodeScript, Revision: 1, ChapterIDsJSON: encodeStringList([]string{units[0].ID}), SourceFormat: production.SourceNovel}
			if err = fake.db.Create(&episode).Error; err != nil {
				t.Fatal(err)
			}
			var queries, rows, chapterRows int64
			const key = "test:drama_long_source_reads"
			if err := fake.db.Callback().Query().After("gorm:query").Register(key, func(q *gorm.DB) {
				queries++
				rows += max(q.RowsAffected, 0)
				if q.Statement.Table == "project_units" {
					chapterRows += max(q.RowsAffected, 0)
				}
			}); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = fake.db.Callback().Query().Remove(key) })
			submit := func(job model.DramaJob, sourceBudget, chapterLimit int) string {
				t.Helper()
				queries, rows, chapterRows = 0, 0, 0
				job.ProjectID, job.ID, job.Status = id, newID(), model.DramaJobQueued
				calls := len(fake.requests)
				var before, after runtime.MemStats
				runtime.ReadMemStats(&before)
				start := time.Now()
				task, skip, err := r.submit(&job)
				elapsed := time.Since(start)
				runtime.ReadMemStats(&after)
				if err != nil || skip || task == nil || len(fake.requests) != calls+1 {
					t.Fatalf("%s: skip=%v calls=%d err=%v", job.Kind, skip, len(fake.requests)-calls, err)
				}
				req := fake.requests[calls]
				data, err := json.Marshal(req)
				if err != nil {
					t.Fatal(err)
				}
				source := strings.Count(req.Prompt, "曜")
				t.Logf("novel=%d stage=%s prompt_runes=%d source_markers=%d request_bytes=%d estimated_input_tokens=%d sql_queries=%d sql_rows=%d chapter_rows=%d alloc_bytes=%d elapsed=%s", size, job.Kind, utf8.RuneCountInString(req.Prompt), source, len(data), estimateTaskTokens(req.Input).InputTokens, queries, rows, chapterRows, after.TotalAlloc-before.TotalAlloc, elapsed)
				if source > sourceBudget || (sourceBudget > 0 && !strings.Contains(req.Prompt, "章节证据0001")) {
					t.Fatalf("%s: unexpected chapter coverage (%d)", job.Kind, source)
				}
				if chapterLimit > 0 && chapterRows > int64(chapterLimit) {
					t.Fatalf("%s read %d chapters, expected at most %d", job.Kind, chapterRows, chapterLimit)
				}
				return req.Prompt
			}
			submit(model.DramaJob{Kind: model.DramaJobBible}, dramaBibleSampleRunes, 0)
			plan := submit(model.DramaJob{Kind: model.DramaJobPlan, PayloadJSON: `{"start":0,"end":3}`}, dramaPlanBatchRunes, 3)
			if !strings.Contains(plan, "章节证据0003") || strings.Contains(plan, "章节证据0004") {
				t.Fatal("plan exceeded or omitted requested chapters")
			}
			script := submit(model.DramaJob{Kind: model.DramaJobScript, EpisodeID: episode.ID}, section, 1)
			if strings.Contains(script, "章节证据0002") {
				t.Fatal("unrelated chapter leaked into script")
			}
			seg := model.DramaSegment{ID: newID(), ProjectID: id, EpisodeID: episode.ID, Revision: 1}
			sh := model.DramaShot{ID: newID(), ProjectID: id, EpisodeID: episode.ID, Scene: "河岸", Action: "船靠岸", DurationMs: 5000}
			if err = fake.db.Create(&sh).Error; err != nil {
				t.Fatal(err)
			}
			if err = fake.db.Create(&seg).Error; err != nil {
				t.Fatal(err)
			}
			if err = svc.repo.UpdateDramaEpisodeUser(episode.ID, map[string]any{"stage": model.DramaEpisodePrompts, "shot_count": 1}); err != nil {
				t.Fatal(err)
			}
			text := submit(model.DramaJob{Kind: model.DramaJobSegmentPrompt, EpisodeID: episode.ID, ShotID: seg.ID}, 0, 0)
			if strings.Contains(text, "章节证据") {
				t.Fatal("novel leaked into segment prompt")
			}
		})
	}
}

// 范围查询在 SQL 参数边界可能改变读取策略。无论取回多少行，不能扩大写作时角色的知情范围。
func TestDramaStoryContextSubjectBoundary(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDramaWithMedia(t, svc, DramaReviewEvery, DramaMediaManual).Project
	prior := model.DramaEpisode{ID: "before", ProjectID: project.ID, Number: 1, Title: "线索来源", Revision: 1}
	ep := model.DramaEpisode{ID: "current", ProjectID: project.ID, Number: 2, Revision: 1, Title: "新场"}
	if err := fake.db.Create(&[]model.DramaEpisode{prior, ep}).Error; err != nil {
		t.Fatal(err)
	}
	src := storySources{episodes: map[string]model.DramaEpisode{prior.ID: prior}}
	var ids []string
	var casts []model.DramaCast
	var facts []model.DramaStoryFact
	add := func(subject, topic, value, status string, order int) {
		f := model.DramaStoryFact{ID: fmt.Sprintf("fact%04d", len(facts)), EpisodeID: prior.ID, ProjectID: project.ID, SubjectID: subject, Predicate: "knowledge", Topic: topic, StoryOrder: order, Status: status, Value: value, Origin: "human", Revision: 1}
		if !src.bind(&f) {
			t.Fatal("failed to bind valid story source")
		}
		facts = append(facts, f)
	}
	for i := range 802 {
		id := fmt.Sprintf("cast%04d", i)
		ids = append(ids, id)
		casts = append(casts, model.DramaCast{ID: id, ProjectID: project.ID, Kind: "character", Name: fmt.Sprintf("人物%04d", i)})
	}
	add(ids[801], "无关主题", "无关证据", "confirmed", 1)
	add(ids[800], "群戏边界", "第801人独立事实", "confirmed", 1)
	add(ids[0], "待核对", "候选证据", "candidate", 1)
	add(ids[0], "不采用", "撤回证据", "withdrawn", 1)
	add(ids[0], "未来", "未来证据", "confirmed", 5)
	add(ids[0], "已修改", "过期证据", "confirmed", 1)
	facts[len(facts)-1].SourceHash = "obsolete"
	for i := range 40 {
		add(ids[0], fmt.Sprintf("线索%02d", i), "有效证据"+strings.Repeat("线", 93)+"末字", "confirmed", 1)
	}
	if err := fake.db.CreateInBatches(&casts, 10).Error; err != nil {
		t.Fatal(err)
	}
	if err := fake.db.CreateInBatches(&facts, 20).Error; err != nil {
		t.Fatal(err)
	}
	run := &dramaRun{s: svc, project: &project, casts: casts}
	for _, n := range []int{800, 801} {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			start := time.Now()
			rows, err := svc.repo.DramaStoryFactsInScope(project.ID, ep.ID, ids[:n])
			if err != nil {
				t.Fatal(err)
			}
			foundLast := false
			for _, row := range rows {
				if row.SubjectID == ids[801] {
					t.Fatal("unrelated evidence loaded at SQL parameter boundary")
				}
				if row.SubjectID == ids[800] {
					foundLast = true
				}
			}
			if foundLast != (n == 801) {
				t.Fatal("batch boundary did not respect selected subjects")
			}
			var names strings.Builder
			for _, c := range casts[:n] {
				names.WriteString(c.Name + " ")
			}
			focused, ctx, err := run.storyScope(ep, []production.Chapter{{Text: names.String()}})
			if err != nil || len(focused.casts) != n {
				t.Fatalf("subject selection failed: %v", err)
			}
			shots := []model.DramaShot{{ID: "scene", ProjectID: project.ID, EpisodeID: ep.ID, CastIDsJSON: encodeStringList(ids[:n])}}
			snapshot, err := svc.loadDramaStorySnapshot(project.ID, ep.ID, shots...)
			if err != nil {
				t.Fatal(err)
			}
			segment := snapshot.segmentContext(shots)
			t.Logf("subjects=%d read_facts=%d script_block=%d segment_block=%d elapsed=%s", n, len(rows), utf8.RuneCountInString(ctx), utf8.RuneCountInString(segment), time.Since(start))
			for limit, block := range map[int]string{2400: ctx, 900: segment} {
				if utf8.RuneCountInString(block) > limit || !strings.Contains(block, "有效证据") || strings.Count(block, "末字") != strings.Count(block, "有效证据") {
					t.Fatalf("budget %d omitted or split current records", limit)
				}
				for _, forbidden := range []string{"无关证据", "候选证据", "撤回证据", "过期证据", "未来证据"} {
					if strings.Contains(block, forbidden) {
						t.Errorf("budget %d leaked %s", limit, forbidden)
					}
				}
			}
		})
	}
}
