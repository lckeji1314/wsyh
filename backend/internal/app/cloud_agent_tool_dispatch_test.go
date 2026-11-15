package app

import (
	"encoding/json"
	"fmt"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
)

func TestCloudAgentToolTableMatchesRuntimeDispatch(t *testing.T) {
	registry := cloudAgentRegistry()
	names := registry.Names()
	sortedNames := append([]string(nil), names...)
	sort.Strings(sortedNames)
	if !reflect.DeepEqual(sortedNames, agenttool.Names()) {
		t.Fatalf("schema/executor/policy registry mismatch: %v != %v", sortedNames, agenttool.Names())
	}
	for _, name := range names {
		binding, exists := registry.Lookup(name)
		if !exists || !json.Valid(binding.Definition.Parameters) {
			t.Fatalf("missing execution definition for %s", name)
		}
		h := binding.Handler
		p := agenttool.Of(name)
		switch {
		case p.Kind == agenttool.KindGeneration:
			if h.Pipeline != cloudAgentToolNovel {
				t.Errorf("%s must use novel approval pipeline", name)
			}
		case p.Media():
			if h.Pipeline != cloudAgentToolMedia {
				t.Errorf("%s must use media approval pipeline", name)
			}
		case p.Vision:
			if h.Pipeline != cloudAgentToolVision {
				t.Errorf("%s must use vision pipeline", name)
			}
		case p.Write():
			if h.Write == nil || h.Preview == nil {
				t.Errorf("%s requires both execution and approval preview", name)
			}
		default:
			if h.Read == nil {
				t.Errorf("%s has no direct handler", name)
			}
		}
	}
}

func TestCloudAgentAdvertisedToolsMatchAuthorization(t *testing.T) {
	for _, permission := range []string{"read_only", "request_approval", "auto"} {
		for _, canvas := range []bool{false, true} {
			for _, skills := range []bool{false, true} {
				for _, vision := range []bool{false, true} {
					t.Run(fmt.Sprintf("%s/canvas=%t/skills=%t/vision=%t", permission, canvas, skills, vision), func(t *testing.T) {
						req := CloudAgentRequest{PermissionMode: permission, VisionEnabled: vision}
						if canvas {
							req.ContextScope = []string{"canvas"}
						}
						if skills {
							req.SkillsEnabled = true
							req.MemoryMode = "auto"
						}
						advertised := map[string]bool{}
						for _, definition := range cloudAgentTools(req) {
							function := definition["function"].(map[string]any)
							advertised[function["name"].(string)] = true
						}
						for _, name := range append(CloudAgentSupportedToolNames(), "unknown_tool") {
							if cloudAgentToolAllowed(req, name) != advertised[name] {
								t.Errorf("%s advertisement differs from execution authorization", name)
							}
						}
					})
				}
			}
		}
	}
}

func TestCloudAgentNovelReviewDetailsStayReadOnlyAndVersioned(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	sqlDB.SetMaxIdleConns(1)
	chapter := &model.NovelChapter{ID: newID(), ProjectID: project.ID, Number: 1, Title: "第一章", Content: "正文🙂与人物线索", Revision: 1}
	if err := db.Create(chapter).Error; err != nil {
		t.Fatal(err)
	}
	auditTask := seedNovelReviewTask(t, db, project.ID, model.TaskStatusSucceeded, time.Now())
	storyTask := seedNovelReviewTask(t, db, project.ID, model.TaskStatusSucceeded, time.Now())
	report := &model.NovelAuditReport{ID: newID(), ProjectID: project.ID, ChapterID: chapter.ID, TaskID: auditTask.ID, RequestID: newID(), RequestHash: "PRIVATE_HASH", SourceRevision: 1, SourceContentHash: novelStoryContentHash(chapter.Content), SourceChapterNumber: 1, Revision: 2, Status: "ready", Checks: []string{"style"}, PlanSources: []model.NovelAuditPlanSource{}, Issues: []model.NovelAuditIssue{{ID: "issue", Check: "style", Severity: "low", Title: "文风建议", Description: "待作者判断", Status: "open", Evidence: []model.NovelAuditEvidence{{Source: "current", SourceID: chapter.ID, Quote: chapter.Content, Match: "exact"}}}}}
	analysis := &model.NovelStoryAnalysis{ID: newID(), ProjectID: project.ID, ChapterID: chapter.ID, TaskID: storyTask.ID, RequestID: newID(), RequestHash: "PRIVATE_HASH", SourceRevision: 1, SourceContentHash: novelStoryContentHash(chapter.Content), Revision: 3, Status: "ready", Items: []model.NovelStoryItem{{ID: "item", Category: "event", Title: "人物线索", Content: "角色得到线索🙂", Basis: "inference"}}}
	for _, row := range []any{report, analysis} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	state := &cloudAgentRuntime{Request: CloudAgentRequest{NovelProjectID: project.ID, NovelChapterID: chapter.ID, PermissionMode: "read_only", ContextScope: []string{"novel"}}}
	read := func(args map[string]any) (map[string]any, error) {
		t.Helper()
		var before, after int64
		if err := db.Raw("SELECT total_changes()").Scan(&before).Error; err != nil {
			t.Fatal(err)
		}
		raw, err := json.Marshal(args)
		if err != nil {
			t.Fatal(err)
		}
		call := cloudAgentCall{}
		call.Function.Name, call.Function.Arguments = agenttool.GetNovelReview, string(raw)
		value, readErr := cloudAgentHandleNovelRead(svc.repo, "novel-user", state, call, svc)
		if err := db.Raw("SELECT total_changes()").Scan(&after).Error; err != nil || before != after {
			t.Fatal("detail read wrote or reconciled records", before, after, err)
		}
		if readErr != nil {
			return nil, readErr
		}
		encoded, err := json.Marshal(value)
		if err != nil || strings.Contains(string(encoded), "PRIVATE_REVIEW_") || strings.Contains(string(encoded), "PRIVATE_HASH") {
			t.Fatal("detail read exposed task payload or request hash", err)
		}
		return value.(map[string]any), nil
	}
	for _, tc := range []struct {
		field, id, kind, view, content string
		revision                       int64
	}{
		{"reportId", report.ID, "audit", "body", "文风建议", report.Revision},
		{"analysisId", analysis.ID, "story", "story", "角色得到线索🙂", analysis.Revision},
	} {
		full, err := read(map[string]any{tc.field: tc.id, "maxChars": 8000})
		if err != nil || !strings.Contains(full["text"].(string), tc.content) || full["kind"] != tc.kind || full["stale"] != false {
			t.Fatal("detail content or projection mismatch", tc.kind, full, err)
		}
		sources := full["sources"].([]cloudAgentNovelCitation)
		if len(sources) != 1 || sources[0].Source.Kind != tc.kind || sources[0].Source.ID != tc.id || sources[0].Source.Target.View != tc.view || sources[0].Source.Target.ChapterID != chapter.ID {
			t.Fatal("detail source cannot navigate to its record", sources)
		}
		var joined strings.Builder
		offset := 0
		for {
			page, err := read(map[string]any{tc.field: tc.id, "maxChars": 53, "offset": offset, "revision": tc.revision})
			if err != nil {
				t.Fatal(err)
			}
			joined.WriteString(page["text"].(string))
			next, _ := page["nextOffset"].(*int)
			if next == nil {
				break
			}
			offset = *next
		}
		if joined.String() != full["text"] || !json.Valid([]byte(joined.String())) {
			t.Fatal("character pages changed or cut the saved JSON content")
		}
		for _, bad := range []map[string]any{
			{tc.field: tc.id, "offset": 1}, {tc.field: tc.id, "revision": tc.revision + 1},
			{tc.field: tc.id, "maxChars": 8001}, {tc.field: tc.id, "offset": -1},
			{tc.field: tc.id, "kind": ""}, {tc.field: tc.id, "state": ""},
			{tc.field: tc.id, "chapterId": ""}, {tc.field: tc.id, "limit": 0},
		} {
			if _, err := read(bad); err == nil {
				t.Fatal("invalid detail arguments accepted", bad)
			}
		}
	}
	for _, bad := range []map[string]any{{"reportId": report.ID, "analysisId": analysis.ID}, {"reportId": nil}, {"analysisId": ""}, {"revision": 2}, {"maxChars": 100}} {
		if _, err := read(bad); err == nil {
			t.Fatal("mixed or unbound detail arguments accepted", bad)
		}
	}
	beforeReview, err := read(map[string]any{"analysisId": analysis.ID, "maxChars": 8000})
	if err != nil || beforeReview["reviewed"] != false {
		t.Fatal("unreviewed story masquerades as reviewed", err)
	}
	if err := db.Model(analysis).Update("reviewed_revision", analysis.Revision).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(chapter).Updates(map[string]any{"content": "作者的新正文", "revision": 2}).Error; err != nil {
		t.Fatal(err)
	}
	afterReview, err := read(map[string]any{"analysisId": analysis.ID, "maxChars": 8000, "revision": analysis.Revision})
	if err != nil || afterReview["reviewed"] != true || afterReview["stale"] != true || afterReview["text"] != beforeReview["text"] || *afterReview["sourceAvailable"].(*bool) {
		t.Fatal("live review/stale flags altered saved content or hid missing source", afterReview, err)
	}
	if err := db.Model(report).Update("status", "generating").Error; err != nil {
		t.Fatal(err)
	}
	unsynced, err := read(map[string]any{"reportId": report.ID})
	if err != nil || unsynced["status"] != "generating" || unsynced["syncRequired"] != true || unsynced["stale"] != true {
		t.Fatal("read silently reconciled a terminal task", unsynced, err)
	}
	other, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range []map[string]any{{"reportId": report.ID}, {"analysisId": analysis.ID}} {
		raw, _ := json.Marshal(args)
		if _, err := svc.cloudAgentNovelReview("novel-user", other.ID, string(raw)); err == nil {
			t.Fatal("detail read crossed the bound project")
		}
		if _, err := svc.cloudAgentNovelReview("other-user", project.ID, string(raw)); err == nil {
			t.Fatal("detail read crossed the project owner")
		}
	}
}
