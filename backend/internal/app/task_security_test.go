package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func seedNovelReviewTask(t *testing.T, db *gorm.DB, projectID string, status model.TaskStatus, at time.Time) *model.Task {
	t.Helper()
	task := &model.Task{ID: newID(), UserID: "novel-user", ProjectID: projectID, Type: "canvas_text", Status: status, Prompt: "PRIVATE_REVIEW_PROMPT", InputJSON: `{"apiKey":"PRIVATE_REVIEW_KEY"}`, ResultJSON: `{"text":"PRIVATE_REVIEW_OUTPUT"}`, CreatedAt: at, UpdatedAt: at}
	if err := db.Create(task).Error; err != nil {
		t.Fatal(err)
	}
	return task
}

func novelReviewTestEntries(view *NovelReviewView, kind string) []NovelReviewEntry {
	entries := []NovelReviewEntry{}
	if view == nil {
		return entries
	}
	for _, item := range view.Items {
		if item.Kind == kind {
			entries = append(entries, item.Entries...)
		}
	}
	return entries
}

func TestNovelReviewIsReadOnlyOwnedAndBatched(t *testing.T) {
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
	seed := func(number int) {
		t.Helper()
		at := time.Date(2026, 1, 1, 0, number, 0, 0, time.UTC)
		chapter := &model.NovelChapter{ID: newID(), ProjectID: project.ID, Number: number, Title: fmt.Sprintf("Chapter %d", number), Content: "PRIVATE_REVIEW_MANUSCRIPT", Revision: 1}
		if err := db.Create(chapter).Error; err != nil {
			t.Fatal(err)
		}
		candidateTask := seedNovelReviewTask(t, db, project.ID, model.TaskStatusSucceeded, at)
		storyTask := seedNovelReviewTask(t, db, project.ID, model.TaskStatusSucceeded, at)
		auditTask := seedNovelReviewTask(t, db, project.ID, model.TaskStatusSucceeded, at)
		for _, row := range []any{
			&model.NovelChapterCandidate{ID: newID(), ProjectID: project.ID, ChapterID: chapter.ID, TaskID: candidateTask.ID, RequestID: newID(), RequestHash: "hash", BaseRevision: 1, Revision: 1, Status: "generating", CreatedAt: at},
			&model.NovelStoryAnalysis{ID: newID(), ProjectID: project.ID, ChapterID: chapter.ID, TaskID: storyTask.ID, RequestID: newID(), RequestHash: "hash", SourceRevision: 1, SourceContentHash: novelStoryContentHash(chapter.Content), Revision: 1, Status: "generating", CreatedAt: at},
			&model.NovelAuditReport{ID: newID(), ProjectID: project.ID, ChapterID: chapter.ID, TaskID: auditTask.ID, RequestID: newID(), RequestHash: "hash", SourceRevision: 1, SourceContentHash: novelStoryContentHash(chapter.Content), SourceChapterNumber: number, Revision: 1, Status: "generating", CreatedAt: at},
		} {
			if err := db.Create(row).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	queries := 0
	if err := db.Callback().Query().After("gorm:query").Register("novel-review:queries", func(tx *gorm.DB) {
		queries++
		if tx.Statement.Table == "tasks" && strings.Contains(tx.Statement.SQL.String(), "SELECT *") {
			t.Error("review loaded sensitive task payloads")
		}
	}); err != nil {
		t.Fatal(err)
	}
	defer db.Callback().Query().Remove("novel-review:queries")
	read := func() (*NovelReviewView, int) {
		t.Helper()
		var before, after int64
		if err := db.Raw("SELECT total_changes()").Scan(&before).Error; err != nil {
			t.Fatal(err)
		}
		queries = 0
		view, err := svc.NovelReview("novel-user", project.ID)
		if err != nil {
			t.Fatal(err)
		}
		count := queries
		if err := db.Raw("SELECT total_changes()").Scan(&after).Error; err != nil {
			t.Fatal(err)
		}
		if before != after {
			t.Fatalf("read-only review performed database writes: %d -> %d", before, after)
		}
		encoded, err := json.Marshal(view)
		if err != nil || strings.Contains(string(encoded), "PRIVATE_REVIEW_") {
			t.Fatalf("review exposed source or task payload: %s, %v", encoded, err)
		}
		return view, count
	}
	seed(1)
	first, firstQueries := read()
	if len(first.Items) != 3 || first.Counts.AttentionTasks != 3 || first.Counts.ActiveTasks != 0 || first.Counts.CandidateRecords != 0 || first.Counts.StoryRecords != 0 || first.Counts.AuditOpenRecords != 0 {
		t.Fatalf("terminal tasks must remain awaiting synchronization: %+v", first.Counts)
	}
	for _, item := range first.Items {
		for _, entry := range item.Entries {
			if entry.State != "sync" || entry.Count != 0 || entry.Task == nil || entry.Task.Status != "succeeded" {
				t.Fatalf("completed task masquerades as ready product: %+v", entry)
			}
		}
	}
	for number := 2; number <= 25; number++ {
		seed(number)
	}
	view, manyQueries := read()
	if len(view.Items) != 75 || view.Counts.AttentionTasks != 75 || manyQueries > firstQueries+1 || manyQueries > 12 {
		t.Fatalf("multi-chapter review must use bounded batch reads: items=%d queries=%d -> %d counts=%+v", len(view.Items), firstQueries, manyQueries, view.Counts)
	}
	taskID := first.Items[0].Entries[0].Task.ID
	if err := db.Model(&model.Task{}).Where("id = ?", taskID).Update("status", model.TaskStatusRunning).Error; err != nil {
		t.Fatal(err)
	}
	view, _ = read()
	if view.Counts.ActiveTasks != 1 || view.Counts.AttentionTasks != 74 {
		t.Fatalf("active task was confused with pending author work: %+v", view.Counts)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", taskID).Updates(map[string]any{"status": model.TaskStatusCancelled, "provider_cancel_status": model.ProviderCancelStatusRequested}).Error; err != nil {
		t.Fatal(err)
	}
	view, _ = read()
	if view.Counts.ActiveTasks != 1 {
		t.Fatal("pending provider cancellation was presented as completed")
	}
	if err := db.Model(&model.Task{}).Where("id = ?", taskID).Update("provider_cancel_status", "").Error; err != nil {
		t.Fatal(err)
	}
	view, _ = read()
	if view.Counts.ActiveTasks != 0 || view.Counts.AttentionTasks != 74 || len(view.Items) != 74 {
		t.Fatalf("cancelled task stayed in the pending queue: %+v", view.Counts)
	}
	for _, userID := range []string{"other-user", ""} {
		if _, err := svc.NovelReview(userID, project.ID); err == nil {
			t.Fatalf("unauthorized user %q read project review", userID)
		}
	}
	if _, err := svc.NovelReview("novel-user", "missing-project"); err == nil {
		t.Fatal("missing project returned a successful empty review")
	}
	readFailure := errors.New("review snapshot unavailable")
	if err := db.Callback().Query().Before("gorm:query").Register("novel-review:read-failure", func(tx *gorm.DB) {
		if tx.Statement.Table == "novel_audit_reports" {
			tx.AddError(readFailure)
		}
	}); err != nil {
		t.Fatal(err)
	}
	defer db.Callback().Query().Remove("novel-review:read-failure")
	if view, err := svc.NovelReview("novel-user", project.ID); !errors.Is(err, readFailure) || view != nil {
		t.Fatalf("database failure became a misleading partial/empty review: %+v, %v", view, err)
	}
}

func TestNovelReviewReadyCandidatesAwaitingCancellationAreUnique(t *testing.T) {
	for _, kind := range []string{"chapter", "planning"} {
		t.Run(kind, func(t *testing.T) {
			task := &model.Task{ID: "task", Status: model.TaskStatusSucceeded, ProviderCancelStatus: model.ProviderCancelStatusRequested}
			p := &novelReviewProjection{items: map[string]*NovelReviewItem{}, tasks: map[string]*model.Task{task.ID: task}, taskSeen: map[string]bool{}, chapters: map[string]*model.NovelChapter{"chapter": {ID: "chapter", Revision: 1}}, nodes: map[string]*model.NovelPlanNode{"node": {ID: "node", Revision: 1}}}
			if kind == "chapter" {
				p.candidates([]model.NovelChapterCandidate{{ID: "candidate", ChapterID: "chapter", TaskID: task.ID, BatchID: "batch", Status: "ready", BaseRevision: 1}}, nil)
			} else {
				p.candidates(nil, []model.NovelPlanCandidate{{ID: "candidate", NodeID: "node", TaskID: task.ID, BatchID: "batch", Status: "ready", BaseRevision: 1}})
			}
			if p.view.Counts.ActiveTasks != 1 || p.view.Counts.CandidateRecords != 1 || len(p.items) != 1 {
				t.Fatalf("incorrect counters: %#v", p.view.Counts)
			}
			for _, item := range p.items {
				if len(item.Entries) != 1 || item.Entries[0].ID != "candidate" || item.Entries[0].State != "running" || item.Entries[0].Count != 1 {
					t.Fatalf("candidate duplicated or cancellation hidden: %#v", item.Entries)
				}
			}
		})
	}
}

func TestNovelReviewStoryUsesCurrentAuthorReviewWithoutCreatingOptionalWork(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Current", Content: "Current manuscript"})
	if err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{"", "No analysis was requested"} {
		if _, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: body}); err != nil {
			t.Fatal(err)
		}
	}
	view, err := svc.NovelReview("novel-user", project.ID)
	if err != nil || view.Items == nil || len(view.Items) != 0 || view.Counts.StoryRecords != 0 {
		t.Fatalf("unrequested analysis became mandatory work: %+v, %v", view, err)
	}
	seed := func(number int, body, status string, reviewed bool) *model.NovelStoryAnalysis {
		t.Helper()
		at := time.Date(2026, 1, 1, 0, number, 0, 0, time.UTC)
		taskStatus := model.TaskStatusSucceeded
		if status == "failed" {
			taskStatus = model.TaskStatusFailed
		}
		task := seedNovelReviewTask(t, db, project.ID, taskStatus, at)
		analysis := &model.NovelStoryAnalysis{ID: newID(), ProjectID: project.ID, ChapterID: chapter.ID, TaskID: task.ID, RequestID: newID(), RequestHash: "hash", SourceRevision: chapter.Revision, SourceContentHash: novelStoryContentHash(body), Revision: 1, Status: status, Items: []model.NovelStoryItem{{ID: newID(), Category: "event", Title: "Event", Content: body, Basis: "inference", Origin: "author"}}, CreatedAt: at, UpdatedAt: at}
		if reviewed {
			analysis.ReviewedRevision = analysis.Revision
		}
		if err := db.Create(analysis).Error; err != nil {
			t.Fatal(err)
		}
		return analysis
	}
	old := seed(1, "Earlier manuscript", "ready", false)
	current := seed(2, chapter.Content, "ready", true)
	failed := seed(3, chapter.Content, "failed", false)
	view, err = svc.NovelReview("novel-user", project.ID)
	if err != nil || view.Counts.StoryRecords != 0 || view.Counts.AttentionTasks != 1 {
		t.Fatalf("old/failed analyses displaced a reviewed current source: %+v, %v", view, err)
	}
	entries := novelReviewTestEntries(view, "story")
	if len(entries) != 1 || entries[0].Target.AnalysisID != failed.ID || entries[0].State != "failed" {
		t.Fatalf("failed attempt lost its separate status: %+v", entries)
	}
	unreviewed := seed(4, chapter.Content, "ready", false)
	view, err = svc.NovelReview("novel-user", project.ID)
	if err != nil || view.Counts.StoryRecords != 1 || view.Counts.AttentionTasks != 0 {
		t.Fatalf("new current analysis was hidden by old approval: %+v, %v", view, err)
	}
	entries = novelReviewTestEntries(view, "story")
	if len(entries) != 1 || entries[0].Target.AnalysisID != unreviewed.ID || entries[0].Historical || entries[0].State != "pending" || entries[0].Count != 1 {
		t.Fatalf("wrong story record selected: %+v (older %s, reviewed %s)", entries, old.ID, current.ID)
	}
	originalBody := chapter.Content
	if err := db.Model(chapter).Update("content", "Changed manuscript").Error; err != nil {
		t.Fatal(err)
	}
	view, err = svc.NovelReview("novel-user", project.ID)
	entries = novelReviewTestEntries(view, "story")
	if err != nil || view.Counts.StoryRecords != 1 || len(entries) != 1 || entries[0].Target.AnalysisID != unreviewed.ID || !entries[0].Historical || entries[0].State != "stale" {
		t.Fatalf("historical story records accumulated or vanished: %+v, %v", entries, err)
	}
	if err := db.Model(chapter).Update("content", "").Error; err != nil {
		t.Fatal(err)
	}
	view, err = svc.NovelReview("novel-user", project.ID)
	entries = novelReviewTestEntries(view, "story")
	if err != nil || view.Counts.StoryRecords != 1 || len(entries) != 1 || entries[0].Target.AnalysisID != unreviewed.ID || !entries[0].Historical || entries[0].State != "stale" {
		t.Fatalf("clearing the manuscript silently hid an existing analysis: %+v, %v", entries, err)
	}
	if err := db.Model(chapter).Update("content", originalBody).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(unreviewed).Update("reviewed_revision", unreviewed.Revision).Error; err != nil {
		t.Fatal(err)
	}
	invalid := seed(5, chapter.Content, "invalid", false)
	view, err = svc.NovelReview("novel-user", project.ID)
	entries = novelReviewTestEntries(view, "story")
	if err != nil || view.Counts.StoryRecords != 1 || view.Counts.AttentionTasks != 1 || len(entries) != 1 || entries[0].Target.AnalysisID != invalid.ID || entries[0].State != "pending" {
		t.Fatalf("invalid result was counted as usable story or duplicated: %+v, %v", view, err)
	}
	oldInvalid := seed(6, "Earlier manuscript", "invalid", false)
	view, err = svc.NovelReview("novel-user", project.ID)
	entries = novelReviewTestEntries(view, "story")
	if err != nil || view.Counts.StoryRecords != 0 || view.Counts.AttentionTasks != 1 || len(entries) != 1 || entries[0].Target.AnalysisID != oldInvalid.ID || entries[0].Count != 0 {
		t.Fatalf("old invalid output replaced currently reviewed story with mandatory work: %+v, %v", view, err)
	}
}

func TestNovelReviewCandidatesAndPlanningKeepCurrentAndHistoricalChoices(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Candidates", Content: "Current body"})
	if err != nil {
		t.Fatal(err)
	}
	parentDraft := model.NovelPlanDraft{Title: "Confirmed parent", Fields: map[string]string{"rules": "Updated rule"}}
	parent := &model.NovelPlanNode{ID: newID(), ProjectID: project.ID, Kind: "world", Revision: 2, ConfirmedRevision: 2, Draft: parentDraft, Confirmed: &parentDraft}
	childDraft := model.NovelPlanDraft{Title: "Outdated child", Fields: map[string]string{"events": "Planned event"}, ChapterID: chapter.ID, ReferenceIDs: []string{parent.ID}}
	child := &model.NovelPlanNode{ID: newID(), ProjectID: project.ID, Kind: "chapter", Revision: 1, ConfirmedRevision: 1, Draft: childDraft, Confirmed: &childDraft, UpstreamRefs: []model.NovelPlanReference{{NodeID: parent.ID, Revision: 1}}, ConfirmedUpstreamRefs: []model.NovelPlanReference{{NodeID: parent.ID, Revision: 1}}}
	draft := &model.NovelPlanNode{ID: newID(), ProjectID: project.ID, Kind: "world", Revision: 1, Draft: model.NovelPlanDraft{Title: "Unconfirmed draft", Fields: map[string]string{}}}
	for _, row := range []any{parent, child, draft} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	bodyCandidates := map[string]*model.NovelChapterCandidate{}
	for index, status := range []string{"ready", "ready", "adopted", "discarded", "failed"} {
		at := time.Date(2026, 1, 1, 0, index, 0, 0, time.UTC)
		taskStatus := model.TaskStatusSucceeded
		if status == "failed" {
			taskStatus = model.TaskStatusFailed
		}
		task := seedNovelReviewTask(t, db, project.ID, taskStatus, at)
		candidate := &model.NovelChapterCandidate{ID: newID(), ProjectID: project.ID, ChapterID: chapter.ID, TaskID: task.ID, RequestID: newID(), RequestHash: "hash", BaseRevision: chapter.Revision, Revision: 1, Status: status, CreatedAt: at, UpdatedAt: at}
		if index == 1 {
			candidate.BaseRevision = chapter.Revision - 1
		}
		if err := db.Create(candidate).Error; err != nil {
			t.Fatal(err)
		}
		bodyCandidates[fmt.Sprint(index)] = candidate
	}
	planCandidates := []*model.NovelPlanCandidate{}
	for index, status := range []string{"ready", "ready", "invalid"} {
		at := time.Date(2026, 1, 1, 1, index, 0, 0, time.UTC)
		task := seedNovelReviewTask(t, db, project.ID, model.TaskStatusSucceeded, at)
		candidate := &model.NovelPlanCandidate{ID: newID(), ProjectID: project.ID, NodeID: child.ID, TaskID: task.ID, RequestID: newID(), RequestHash: "hash", BaseRevision: child.Revision, Revision: 1, Status: status, CreatedAt: at, UpdatedAt: at, UpstreamRefs: []model.NovelPlanReference{{NodeID: parent.ID, Revision: parent.Revision}}}
		if index == 1 {
			candidate.UpstreamRefs[0].Revision--
		}
		if err := db.Create(candidate).Error; err != nil {
			t.Fatal(err)
		}
		planCandidates = append(planCandidates, candidate)
	}
	view, err := svc.NovelReview("novel-user", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if view.Counts.PlanningNodes != 2 || view.Counts.CandidateRecords != 4 || view.Counts.StaleCandidateRecords != 2 || view.Counts.AttentionTasks != 2 {
		t.Fatalf("candidate or planning counts mix history, tasks and choices: %+v", view.Counts)
	}
	planning := novelReviewTestEntries(view, "planning")
	if len(planning) != 2 || !slices.ContainsFunc(planning, func(entry NovelReviewEntry) bool { return entry.Target.NodeID == draft.ID && entry.State == "pending" }) || !slices.ContainsFunc(planning, func(entry NovelReviewEntry) bool { return entry.Target.NodeID == child.ID && entry.State == "stale" }) {
		t.Fatalf("unconfirmed and stale plans were not distinguished: %+v", planning)
	}
	if !slices.ContainsFunc(planning, func(entry NovelReviewEntry) bool {
		return entry.Target.NodeID == child.ID && entry.Target.ChapterID == chapter.ID && entry.Target.View == "planning"
	}) {
		t.Fatal("chapter plan lost its linked chapter target")
	}
	entries := novelReviewTestEntries(view, "candidates")
	for _, expectation := range []struct {
		id         string
		state      string
		historical bool
		count      int
	}{
		{bodyCandidates["0"].ID, "pending", false, 1}, {bodyCandidates["1"].ID, "stale", true, 1}, {bodyCandidates["4"].ID, "failed", false, 0},
		{planCandidates[0].ID, "pending", false, 1}, {planCandidates[1].ID, "stale", true, 1}, {planCandidates[2].ID, "pending", false, 0},
	} {
		if !slices.ContainsFunc(entries, func(entry NovelReviewEntry) bool {
			return entry.Target.CandidateID == expectation.id && entry.State == expectation.state && entry.Historical == expectation.historical && entry.Count == expectation.count
		}) {
			t.Fatalf("candidate disposition missing or misclassified: %+v in %+v", expectation, entries)
		}
	}
	if len(entries) != 6 || slices.ContainsFunc(entries, func(entry NovelReviewEntry) bool {
		return entry.Target.CandidateID == bodyCandidates["2"].ID || entry.Target.CandidateID == bodyCandidates["3"].ID
	}) {
		t.Fatalf("adopted/discarded candidates were revived as pending: %+v", entries)
	}
	for _, item := range view.Items {
		if item.Kind != "candidates" {
			continue
		}
		if item.Entries[0].State != "pending" || item.Entries[0].Count != 1 {
			t.Fatalf("latest task failure became the default over a ready candidate: %+v", item)
		}
		if item.NodeID == child.ID && (item.ChapterID != chapter.ID || item.Entries[0].Target.ChapterID != chapter.ID) {
			t.Fatal("planning candidate lost its linked chapter filter/target")
		}
	}
}

func TestNovelReviewAuditKeepsOpenRecordsAcrossChecksScopesAndSourceChanges(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Audit", Content: "Current manuscript"})
	if err != nil {
		t.Fatal(err)
	}
	plans := []*model.NovelPlanNode{}
	for _, title := range []string{"First scope", "Second scope", "Changed scope"} {
		draft := model.NovelPlanDraft{Title: title, Fields: map[string]string{"rules": title}}
		node := &model.NovelPlanNode{ID: newID(), ProjectID: project.ID, Kind: "world", Revision: 1, ConfirmedRevision: 1, Draft: draft, Confirmed: &draft}
		if err := db.Create(node).Error; err != nil {
			t.Fatal(err)
		}
		plans = append(plans, node)
	}
	seed := func(number int, check, body, status string, planIDs []string, dispositions ...string) *model.NovelAuditReport {
		t.Helper()
		at := time.Date(2026, 1, 1, 0, number, 0, 0, time.UTC)
		taskStatus := model.TaskStatusSucceeded
		if status == "failed" {
			taskStatus = model.TaskStatusFailed
		}
		task := seedNovelReviewTask(t, db, project.ID, taskStatus, at)
		sources, err := resolveNovelAuditPlans(svc.repo, project.ID, planIDs)
		if err != nil {
			t.Fatal(err)
		}
		report := &model.NovelAuditReport{ID: newID(), ProjectID: project.ID, ChapterID: chapter.ID, TaskID: task.ID, RequestID: newID(), RequestHash: "hash", SourceRevision: chapter.Revision, SourceContentHash: novelStoryContentHash(body), SourceChapterNumber: chapter.Number, Revision: 1, Status: status, Checks: []string{check}, PlanNodeIDs: planIDs, PlanSources: sources, StorySources: []model.NovelStorySource{}, Issues: []model.NovelAuditIssue{}, CreatedAt: at, UpdatedAt: at}
		for _, disposition := range dispositions {
			report.Issues = append(report.Issues, model.NovelAuditIssue{ID: newID(), Check: check, Title: "Suspected issue", Description: "Needs author review", Severity: "medium", Status: disposition})
		}
		report.Coverage = novelAuditCoverage(report)
		if err := db.Create(report).Error; err != nil {
			t.Fatal(err)
		}
		return report
	}
	first := seed(1, "knowledge", chapter.Content, "ready", []string{plans[0].ID}, "open", "open", "addressed", "dismissed")
	style := seed(2, "style", chapter.Content, "ready", []string{})
	second := seed(3, "knowledge", chapter.Content, "ready", []string{plans[1].ID}, "open")
	clean := seed(4, "knowledge", chapter.Content, "ready", []string{plans[0].ID})
	historical := seed(5, "knowledge", "Old manuscript", "ready", []string{}, "open")
	changed := seed(6, "knowledge", chapter.Content, "ready", []string{plans[2].ID}, "open")
	failed := seed(7, "style", chapter.Content, "failed", []string{})
	if err := db.Model(plans[2]).Updates(map[string]any{"revision": 2, "confirmed_revision": 2}).Error; err != nil {
		t.Fatal(err)
	}
	view, err := svc.NovelReview("novel-user", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if view.Counts.AuditOpenRecords != 3 || view.Counts.AuditHistoricalOpenRecords != 2 || view.Counts.AttentionTasks != 1 {
		t.Fatalf("new/partial audit cleared earlier open findings or counted handled issues: %+v", view.Counts)
	}
	entries := novelReviewTestEntries(view, "audit")
	if len(entries) != 5 {
		t.Fatalf("audit result, history and latest failure not grouped faithfully: %+v", entries)
	}
	if entries[0].Target.ReportID != second.ID || entries[len(entries)-1].Target.ReportID != failed.ID || !entries[0].CreatedAt.Equal(second.CreatedAt) {
		t.Fatalf("current actionable audit must precede historical results and failed attempts: %+v", entries)
	}
	for _, expected := range []struct {
		report     *model.NovelAuditReport
		count      int
		state      string
		historical bool
	}{
		{first, 2, "pending", false}, {second, 1, "pending", false}, {historical, 1, "stale", true}, {changed, 1, "stale", true}, {failed, 0, "failed", false},
	} {
		if !slices.ContainsFunc(entries, func(entry NovelReviewEntry) bool {
			return entry.Target.ReportID == expected.report.ID && entry.Count == expected.count && entry.State == expected.state && entry.Historical == expected.historical
		}) {
			t.Fatalf("report classification missing: report=%s count=%d state=%s in %+v", expected.report.ID, expected.count, expected.state, entries)
		}
	}
	if slices.ContainsFunc(entries, func(entry NovelReviewEntry) bool {
		return entry.Target.ReportID == style.ID || entry.Target.ReportID == clean.ID
	}) {
		t.Fatal("clean reports were counted as unresolved findings")
	}
	for _, item := range view.Items {
		if item.Kind == "audit" && (!slices.Contains(item.States, "pending") || !slices.Contains(item.States, "stale") || !slices.Contains(item.States, "failed")) {
			t.Fatalf("latest failure hid current or historical audit state: %+v", item)
		}
	}
	if err := db.Model(&model.NovelChapter{}).Where("id = ?", chapter.ID).Update("content", "A new manuscript").Error; err != nil {
		t.Fatal(err)
	}
	view, err = svc.NovelReview("novel-user", project.ID)
	if err != nil || view.Counts.AuditOpenRecords != 0 || view.Counts.AuditHistoricalOpenRecords != 5 {
		t.Fatalf("source change lost open history or retained current counts: %+v, %v", view, err)
	}
}

func TestNovelAuditRevisionUsesVerifiedIssueAndExistingCandidates(t *testing.T) {
	svc, db, request := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", request)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "秘密", Content: "开场😀。他已经知道秘密。另一个段落。"})
	if err != nil {
		t.Fatal(err)
	}
	audit := &model.NovelAuditReport{ID: newID(), ProjectID: project.ID, ChapterID: chapter.ID, TaskID: newID(), RequestID: newID(), RequestHash: "hash", SourceRevision: chapter.Revision, SourceContentHash: novelStoryContentHash(chapter.Content), SourceChapterNumber: chapter.Number, Revision: 1, Status: "ready", Checks: []string{"knowledge"}, PlanNodeIDs: []string{}, PlanSources: []model.NovelAuditPlanSource{}, StorySources: []model.NovelStorySource{}, Coverage: []model.NovelAuditCoverage{{Check: "knowledge", Status: "limited", Reason: "仅核对本章"}}}
	audit.Issues = []model.NovelAuditIssue{{Check: "knowledge", Severity: "medium", Title: "知情来源待核对", Description: "这句话需要核对知情来源。", Suggestion: "保留不确定的知情程度。", Evidence: []model.NovelAuditEvidence{{Source: "current", SourceID: chapter.ID, Quote: "他已经知道秘密。"}}}}
	if err := validateNovelAuditIssues(audit, chapter.Content, audit.Issues); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(audit).Error; err != nil {
		t.Fatal(err)
	}
	issue := audit.Issues[0]
	evidence := issue.Evidence[0]
	if evidence.From != 5 || evidence.To != 13 {
		t.Fatalf("UTF16 anchor incorrect: %+v", evidence)
	}
	operation := &model.NovelWritingOperation{Kind: "rewrite", ApplicationMode: "replace_selection", Selection: &model.NovelWritingSelection{From: evidence.From, To: evidence.To, Text: evidence.Quote}, Context: model.NovelWritingContext{CurrentChapter: true}, AuditRef: &model.NovelAuditRef{ReportID: audit.ID, IssueID: issue.ID}}
	preview, err := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, GenerateNovelChapterRequest{Revision: chapter.Revision, Config: request.Config, Operation: operation})
	if err != nil || !strings.Contains(preview.Prompt, issue.Suggestion) || !strings.Contains(preview.Prompt, "并非已经证实的矛盾") {
		t.Fatal("audit finding not included safely", err)
	}
	if !slices.ContainsFunc(preview.References, func(ref NovelWritingReference) bool {
		return ref.Kind == "audit" && ref.ID == audit.ID && ref.Revision == audit.Revision
	}) {
		t.Fatal("audit provenance missing")
	}
	copyOperation := func() *model.NovelWritingOperation {
		data, _ := json.Marshal(operation)
		var copy model.NovelWritingOperation
		_ = json.Unmarshal(data, &copy)
		return &copy
	}
	reject := func(op *model.NovelWritingOperation) {
		t.Helper()
		if _, _, err := resolveNovelAuditWritingIssue(svc.repo, project.ID, chapter, op); err == nil {
			t.Fatal("invalid audit revision accepted", op)
		}
	}
	bad := copyOperation()
	bad.AuditRef.IssueID = "other"
	reject(bad)
	bad = copyOperation()
	bad.AuditRef.ReportID = "foreign"
	reject(bad)
	bad = copyOperation()
	bad.Kind = "summarize"
	reject(bad)
	bad = copyOperation()
	bad.ApplicationMode = "replace_chapter"
	reject(bad)
	bad = copyOperation()
	bad.Selection = &model.NovelWritingSelection{From: 13, To: 19, Text: "另一个段落。"}
	reject(bad)
	bad = copyOperation()
	bad.Selection.From = 3
	reject(bad)
	if _, err := svc.PreviewNovelWriting("other-user", project.ID, chapter.ID, GenerateNovelChapterRequest{Revision: chapter.Revision, Config: request.Config, Operation: operation}); err == nil {
		t.Fatal("foreign author accessed audit revision")
	}
	storeIssues := func(items []model.NovelAuditIssue) {
		t.Helper()
		data, _ := json.Marshal(items)
		if err := db.Model(audit).Update("issues", string(data)).Error; err != nil {
			t.Fatal(err)
		}
	}
	audit.Issues[0].Status = "dismissed"
	storeIssues(audit.Issues)
	reject(operation)
	audit.Issues[0].Status = "open"
	audit.Issues[0].Evidence[0].Match = "missing"
	storeIssues(audit.Issues)
	reject(operation)
	audit.Issues[0].Evidence[0].Match = "exact"
	storeIssues(audit.Issues)
	otherChapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "另一章", Content: chapter.Content})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := resolveNovelAuditWritingIssue(svc.repo, project.ID, otherChapter, operation); err == nil {
		t.Fatal("audit reused on another chapter")
	}
	chapter, err = svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Revision: chapter.Revision, Title: "只改标题", Content: chapter.Content})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := resolveNovelAuditWritingIssue(svc.repo, project.ID, chapter, operation); err != nil {
		t.Fatal("title-only edit invalidated body evidence", err)
	}
	input := GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: "audit-revision", Config: request.Config, Operation: operation}
	generated, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if generated.Candidate.Operation.AuditRef.ReportID != audit.ID {
		t.Fatal("candidate lost audit provenance")
	}
	var taskInput struct {
		Metadata struct {
			AuditRef *model.NovelAuditRef `json:"auditRef"`
		} `json:"metadata"`
	}
	task, err := svc.repo.TaskForUser("novel-user", generated.Task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(task.InputJSON), &taskInput); err != nil || taskInput.Metadata.AuditRef == nil || taskInput.Metadata.AuditRef.ReportID != audit.ID {
		t.Fatal("task lost audit provenance", err)
	}
	if err := db.Model(generated.Candidate).Updates(map[string]any{"status": "ready", "content": "他或许猜到了秘密。"}).Error; err != nil {
		t.Fatal(err)
	}
	adoptInput := AdoptNovelCandidateRequest{Revision: generated.Candidate.Revision, ChapterRevision: chapter.Revision}
	audit.Issues[0].Status = "addressed"
	storeIssues(audit.Issues)
	if _, err := svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, generated.Candidate.ID, adoptInput); err == nil {
		t.Fatal("closed finding allowed candidate adoption")
	}
	audit.Issues[0].Status = "open"
	storeIssues(audit.Issues)
	adopted, err := svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, generated.Candidate.ID, adoptInput)
	if err != nil {
		t.Fatal(err)
	}
	if adopted.Chapter.Content != "开场😀。他或许猜到了秘密。另一个段落。" {
		t.Fatal("audit revision altered content outside the anchor", adopted.Chapter.Content)
	}
	if _, _, err := resolveNovelAuditWritingIssue(svc.repo, project.ID, adopted.Chapter, operation); err == nil {
		t.Fatal("old report accepted after body change")
	}
	stored, err := svc.repo.NovelAuditReport(project.ID, audit.ID)
	if err != nil || stored.Issues[0].Status != "open" {
		t.Fatal("adoption automatically resolved finding", err)
	}
	if _, err := svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, generated.Candidate.ID, adoptInput); err != nil {
		t.Fatal("adoption replay was not idempotent", err)
	}
}

func TestNovelStoryReferencesStayExplicitVersionedAndBeforeTarget(t *testing.T) {
	svc, db, request := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", request)
	if err != nil {
		t.Fatal(err)
	}
	addChapter := func(title string) *model.NovelChapter {
		t.Helper()
		chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: title, Content: "SOURCE_ORIGINAL_QUOTE_" + title})
		if err != nil {
			t.Fatal(err)
		}
		return chapter
	}
	before, target, future := addChapter("Before"), addChapter("Target"), addChapter("Future")
	addAnalysis := func(chapter *model.NovelChapter, projectID string) *model.NovelStoryAnalysis {
		t.Helper()
		analysis := &model.NovelStoryAnalysis{ID: newID(), ProjectID: projectID, ChapterID: chapter.ID, TaskID: newID(), RequestID: newID(), RequestHash: "hash", SourceRevision: chapter.Revision, SourceContentHash: novelStoryContentHash(chapter.Content), Revision: 1, ReviewedRevision: 1, Status: "ready", Items: []model.NovelStoryItem{
			{ID: newID(), Category: "knowledge", Title: "Only A knows", Content: "SELECTED_KNOWLEDGE", Basis: "fact", Origin: "ai", Evidence: []model.NovelStoryEvidence{{Quote: chapter.Content, From: 0, To: len(chapter.Content), Match: "exact"}}},
			{ID: newID(), Category: "foreshadow", Title: "Uncertain clue", Content: "SELECTED_INFERENCE", Basis: "inference", Origin: "author", Evidence: []model.NovelStoryEvidence{}},
		}}
		if err := db.Create(analysis).Error; err != nil {
			t.Fatal(err)
		}
		return analysis
	}
	analysis := addAnalysis(before, project.ID)
	refs := []model.NovelStoryRef{{AnalysisID: analysis.ID, Revision: 1}}
	operation := &model.NovelWritingOperation{Kind: "rewrite", ApplicationMode: "replace_chapter", Context: model.NovelWritingContext{CurrentChapter: true}}
	without, _, err := svc.novelWritingPrompt(project, target, request.Settings, operation)
	if err != nil || strings.Contains(without, "SELECTED_KNOWLEDGE") {
		t.Fatal("story state was inherited without author selection", err)
	}
	operation.Context.StoryRefs = refs
	preview, err := svc.PreviewNovelWriting("novel-user", project.ID, target.ID, GenerateNovelChapterRequest{Revision: target.Revision, Config: request.Config, Operation: operation})
	if err != nil {
		t.Fatal(err)
	}
	for _, required := range []string{"SELECTED_KNOWLEDGE", "SELECTED_INFERENCE", `"basis":"inference"`, "不可赋予其他人物"} {
		if !strings.Contains(preview.Prompt, required) {
			t.Fatal("missing story semantics", required)
		}
	}
	if strings.Contains(preview.Prompt, before.Content) || strings.Contains(preview.Prompt, analysis.Items[0].ID) {
		t.Fatal("unselected original evidence or internal IDs leaked into writing prompt")
	}
	sources := novelStorySources(preview.References)
	if len(sources) != 1 || len(sources[0].Items) != 2 {
		t.Fatal("missing frozen story sources")
	}
	if err := validateNovelStorySnapshot(svc.repo, project.ID, target, sources); err != nil {
		t.Fatal(err)
	}
	corrupt := append([]model.NovelStorySource{}, sources...)
	corrupt[0].Items = append([]model.NovelStoryItem{}, sources[0].Items...)
	corrupt[0].Items[0].Content = "changed snapshot"
	if err := validateNovelStorySnapshot(svc.repo, project.ID, target, corrupt); err == nil {
		t.Fatal("changed source snapshot accepted")
	}
	reject := func(selected []model.NovelStoryRef) {
		t.Helper()
		if _, _, err := resolveNovelStoryReferences(svc.repo, project.ID, target, selected); err == nil {
			t.Fatal("invalid story references accepted", selected)
		}
	}
	reject(append(append([]model.NovelStoryRef{}, refs...), refs[0]))
	otherSameChapter := addAnalysis(before, project.ID)
	reject([]model.NovelStoryRef{refs[0], {AnalysisID: otherSameChapter.ID, Revision: 1}})
	reject([]model.NovelStoryRef{{AnalysisID: addAnalysis(target, project.ID).ID, Revision: 1}})
	futureAnalysis := addAnalysis(future, project.ID)
	reject([]model.NovelStoryRef{{AnalysisID: futureAnalysis.ID, Revision: 1}})
	reject([]model.NovelStoryRef{{AnalysisID: addAnalysis(before, "foreign-project").ID, Revision: 1}})
	reject([]model.NovelStoryRef{{AnalysisID: analysis.ID, Revision: 2}})
	tooMany := make([]model.NovelStoryRef, 21)
	for i := range tooMany {
		tooMany[i] = refs[0]
	}
	reject(tooMany)
	if err := db.Model(analysis).Update("reviewed_revision", 0).Error; err != nil {
		t.Fatal(err)
	}
	reject(refs)
	if err := db.Model(analysis).Update("reviewed_revision", 1).Error; err != nil {
		t.Fatal(err)
	}
	summaryOperation := &model.NovelWritingOperation{Kind: "summarize", ApplicationMode: "summary", Context: model.NovelWritingContext{CurrentChapter: true, StoryRefs: refs}}
	if _, err := svc.PreviewNovelWriting("novel-user", project.ID, target.ID, GenerateNovelChapterRequest{Revision: target.Revision, Config: request.Config, Operation: summaryOperation}); err == nil {
		t.Fatal("summary accepted external story state")
	}
	before, err = svc.SaveNovelChapter("novel-user", project.ID, before.ID, SaveNovelChapterRequest{Revision: before.Revision, Title: "Title only", Content: before.Content})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := resolveNovelStoryReferences(svc.repo, project.ID, target, refs); err != nil {
		t.Fatal("title-only change invalidated facts", err)
	}
	before, err = svc.SaveNovelChapter("novel-user", project.ID, before.ID, SaveNovelChapterRequest{Revision: before.Revision, Title: before.Title, Content: "Different author manuscript"})
	if err != nil {
		t.Fatal(err)
	}
	reject(refs)
	if err := validateNovelStorySnapshot(svc.repo, project.ID, target, sources); err == nil {
		t.Fatal("changed manuscript accepted old snapshot")
	}
	before, err = svc.SaveNovelChapter("novel-user", project.ID, before.ID, SaveNovelChapterRequest{Revision: before.Revision, Title: before.Title, Content: analysis.Items[0].Evidence[0].Quote})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := resolveNovelStoryReferences(svc.repo, project.ID, target, refs); err != nil {
		t.Fatal("same manuscript content could not use confirmed analysis", err)
	}
	moveTo := 1
	future, err = svc.SaveNovelChapter("novel-user", project.ID, future.ID, SaveNovelChapterRequest{Revision: future.Revision, Title: future.Title, Content: future.Content, Number: &moveTo})
	if err != nil {
		t.Fatal(err)
	}
	target, err = svc.repo.GetNovelChapterByID(project.ID, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := resolveNovelStoryReferences(svc.repo, project.ID, target, []model.NovelStoryRef{{AnalysisID: futureAnalysis.ID, Revision: 1}}); err != nil {
		t.Fatal("reordered prior chapter was still treated as future", err)
	}
	generated, err := svc.GenerateNovelChapter("novel-user", project.ID, target.ID, GenerateNovelChapterRequest{Revision: target.Revision, RequestID: "story-reference-writing", Config: request.Config, Operation: operation})
	if err != nil || len(generated.Candidate.StorySources) != 1 {
		t.Fatal("generation did not freeze story sources", err)
	}
	task, err := svc.repo.Task(generated.Task.ID)
	if err != nil {
		t.Fatal(err)
	}
	var taskInput struct {
		Metadata struct {
			Sources []model.NovelStorySource `json:"storySources"`
		} `json:"metadata"`
	}
	if err := json.Unmarshal([]byte(task.InputJSON), &taskInput); err != nil || len(taskInput.Metadata.Sources) != 1 || taskInput.Metadata.Sources[0].AnalysisID != analysis.ID {
		t.Fatal("task lost source snapshot", err)
	}
	if err := db.Model(analysis).Update("revision", 2).Error; err != nil {
		t.Fatal(err)
	}
	persisted, err := svc.repo.NovelCandidate(project.ID, target.ID, generated.Candidate.ID)
	if err != nil || persisted.StorySources[0].Revision != 1 || persisted.StorySources[0].Items[0].Content != "SELECTED_KNOWLEDGE" {
		t.Fatal("later changes rewrote historical candidate sources", err)
	}
}

func TestNovelReferenceLearningPreservesAuthorsAndIsolatesStyle(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	imported := ImportNovelReferenceRequest{RequestID: "reference-import", Title: "SPOILER_BOOK_NAME", FileName: "book.txt"}
	if err := json.Unmarshal([]byte(`[{"number":3,"title":"Same title","content":"UNIQUE_PLOT murder at the lighthouse."},{"number":9,"title":"Same title","content":"UNIQUE_PLOT a secret heir."}]`), &imported.Chapters); err != nil {
		t.Fatal(err)
	}
	book, err := svc.ImportNovelReference("novel-user", project.ID, imported)
	if err != nil {
		t.Fatal(err)
	}
	replay, err := svc.ImportNovelReference("novel-user", project.ID, imported)
	if err != nil || replay.ID != book.ID {
		t.Fatal("import replay duplicated book", err)
	}
	if _, err := svc.ImportNovelReference("other-user", project.ID, imported); err == nil {
		t.Fatal("foreign import accepted")
	}
	view, err := svc.NovelReferenceBook("novel-user", project.ID, book.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Chapters) != 2 || view.Chapters[0].Number != 3 || view.Chapters[1].Number != 9 {
		t.Fatal("source numbers changed")
	}
	analyze := AnalyzeNovelReferenceRequest{RequestID: "reference-analysis", ChapterIDs: []string{view.Chapters[0].ID, view.Chapters[1].ID}, Kinds: []string{"chapter", "style"}, Mode: "missing", Config: req.Config, MaxOutputTokens: 2048}
	preview, err := svc.PreviewNovelReferenceAnalysis("novel-user", project.ID, book.ID, analyze)
	if err != nil || preview.TaskCount != 2 {
		t.Fatal("preview failed", err)
	}
	var count int64
	db.Model(&model.Task{}).Count(&count)
	if count != 0 {
		t.Fatal("preview created tasks")
	}
	response, err := svc.AnalyzeNovelReference("novel-user", project.ID, book.ID, analyze)
	if err != nil {
		t.Fatal(err)
	}
	repeated, err := svc.AnalyzeNovelReference("novel-user", project.ID, book.ID, analyze)
	if err != nil || repeated.Run.ID != response.Run.ID {
		t.Fatal("analysis replay duplicated tasks", err)
	}
	if err := svc.DeleteNovelProject("novel-user", project.ID); err == nil {
		t.Fatal("deleted active analysis")
	}
	if _, err := svc.RetryTask("novel-user", response.Tasks[0].ID); err == nil {
		t.Fatal("generic retry bypassed reference run")
	}
	output := []any{}
	for _, kind := range analyze.Kinds {
		fields := map[string]string{}
		for _, f := range novelReferenceSchema(kind).Fields {
			fields[f.Key] = "STYLE_MARKER " + f.Key
			if kind == "chapter" {
				fields[f.Key] = "UNIQUE_PLOT"
			}
		}
		output = append(output, map[string]any{"kind": kind, "title": "UNIQUE_PLOT title", "fields": fields, "evidence": []any{map[string]string{"quote": "UNIQUE_PLOT", "note": "source evidence"}}})
	}
	encoded, _ := json.Marshal(map[string]any{"entries": output})
	result, _ := json.Marshal(map[string]string{"text": string(encoded)})
	task, err := svc.repo.Task(response.Tasks[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(result)}).Error; err != nil {
		t.Fatal(err)
	}
	task.Status, task.ResultJSON = model.TaskStatusSucceeded, string(result)
	if err := svc.HandleTaskCompletion(*task); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", response.Tasks[1].ID).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	view, err = svc.NovelReferenceBook("novel-user", project.ID, book.ID)
	if err != nil {
		t.Fatal(err)
	}
	if view.Runs[0].Status != "partial" || view.Runs[0].Completed != 1 || view.Runs[0].Failed != 1 {
		t.Fatalf("partial progress incorrect %#v", view.Runs)
	}
	var styleID string
	for _, entry := range view.Entries {
		if entry.Kind == "style" && entry.Status == "ready" {
			styleID = entry.ID
		}
	}
	workspace, err := svc.NovelReferenceEntry("novel-user", project.ID, styleID)
	if err != nil {
		t.Fatal(err)
	}
	style := workspace.Entry
	if style.Evidence[0].Match != "exact" {
		t.Fatal("evidence was not verified")
	}
	refs := []model.NovelReferenceRef{{EntryID: style.ID, Revision: style.Revision, Mode: "style"}}
	if _, _, err := resolveNovelLearningReferences(svc.repo, project.ID, "direction", refs); err == nil {
		t.Fatal("unreviewed source accepted")
	}
	style, err = svc.ReviewNovelReferenceEntry("novel-user", project.ID, style.ID, NovelRevisionRequest{Revision: style.Revision})
	if err != nil {
		t.Fatal(err)
	}
	sources, prompt, err := resolveNovelLearningReferences(svc.repo, project.ID, "direction", refs)
	if err != nil || len(sources) != 1 || !strings.Contains(prompt, "STYLE_MARKER") || strings.Contains(prompt, "UNIQUE_PLOT") || strings.Contains(prompt, "SPOILER_BOOK_NAME") {
		t.Fatal("style prompt leaked plot or trace metadata", err, prompt)
	}
	node, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "direction", Draft: model.NovelPlanDraft{Title: "Own direction", Fields: map[string]string{"premise": "Own premise"}, ReferenceRefs: refs}})
	if err != nil {
		t.Fatal(err)
	}
	planned, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, GenerateNovelPlanRequest{Revision: node.Revision, RequestID: "plan-with-reference", Config: req.Config})
	if err != nil {
		t.Fatal(err)
	}
	if len(planned.Candidate.ReferenceSources) != 1 || planned.Candidate.ReferenceSources[0].SourceHash != style.SourceHash {
		t.Fatal("planning trace missing")
	}
	storedTask, _ := svc.repo.Task(planned.Task.ID)
	if len(novelTaskReferenceSources(storedTask)) != 1 || strings.Contains(storedTask.Prompt, "UNIQUE_PLOT") {
		t.Fatal("task reference snapshot or prompt invalid")
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Own chapter", Content: "Keep author prose"})
	if err != nil {
		t.Fatal(err)
	}
	op := &model.NovelWritingOperation{Kind: "rewrite", ApplicationMode: "replace_chapter", Context: model.NovelWritingContext{CurrentChapter: true, ReferenceRefs: refs}}
	body, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: "body-with-reference", Config: req.Config, Operation: op})
	if err != nil {
		t.Fatal(err)
	}
	if len(body.Candidate.ReferenceSources) != 1 {
		t.Fatal("writing trace missing")
	}
	style.Fields = maps.Clone(style.Fields)
	style.Fields["diction"] = "Author revision"
	changed, err := svc.SaveNovelReferenceEntry("novel-user", project.ID, style.ID, SaveNovelReferenceEntryRequest{Revision: style.Revision, Title: style.Title, Fields: style.Fields, Evidence: style.Evidence})
	if err != nil {
		t.Fatal(err)
	}
	if changed.ReviewedRevision != 0 {
		t.Fatal("changed source stayed reviewed")
	}
	if _, _, err := resolveNovelLearningReferences(svc.repo, project.ID, "direction", refs); err == nil {
		t.Fatal("stale source accepted")
	}
	if _, err := svc.SaveNovelReferenceEntry("novel-user", project.ID, style.ID, SaveNovelReferenceEntryRequest{Revision: style.Revision, Title: style.Title, Fields: style.Fields, Evidence: style.Evidence}); err == nil {
		t.Fatal("stale save accepted")
	}
	if err := svc.HandleTaskCompletion(*task); err != nil {
		t.Fatal(err)
	}
	saved, err := svc.NovelReferenceEntry("novel-user", project.ID, style.ID)
	if err != nil || saved.Entry.Fields["diction"] != "Author revision" || len(saved.Versions) != 1 {
		t.Fatal("callback overwrote author or lost history", err)
	}
	beforeRead, err := svc.repo.GetNovelProject("novel-user", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.NovelReferenceBook("novel-user", project.ID, book.ID); err != nil {
		t.Fatal(err)
	}
	afterRead, err := svc.repo.GetNovelProject("novel-user", project.ID)
	if err != nil || !beforeRead.UpdatedAt.Equal(afterRead.UpdatedAt) {
		t.Fatal("reading completed reference tasks changed project", err)
	}
	analyze.RequestID = "resume-missing"
	resumed, err := svc.AnalyzeNovelReference("novel-user", project.ID, book.ID, analyze)
	if err != nil || len(resumed.Tasks) != 1 {
		t.Fatal("resume did not skip completed chapter", err)
	}
	cancelled, err := svc.CancelNovelReferenceRun(context.Background(), "novel-user", project.ID, resumed.Run.ID)
	if err != nil || cancelled.Status != "cancelled" {
		t.Fatal("cancel failed", err)
	}
	// A stale success callback observes the persisted cancelled state.
	late := *resumed.Tasks[0]
	late.Status, late.ResultJSON = model.TaskStatusSucceeded, string(result)
	if err := svc.HandleTaskCompletion(late); err != nil {
		t.Fatal(err)
	}
	lateEntries, _ := svc.repo.NovelReferenceEntriesByTask(late.ID)
	if lateEntries[0].Status != "cancelled" {
		t.Fatal("late callback revived cancellation")
	}
	analyze.RequestID, analyze.Mode, analyze.ChapterIDs = "regenerate", "regenerate", []string{view.Chapters[0].ID}
	regenerated, err := svc.AnalyzeNovelReference("novel-user", project.ID, book.ID, analyze)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]string{"text": "```json\n" + string(encoded) + "\n```"})
	db.Model(&model.Task{}).Where("id = ?", regenerated.Tasks[0].ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(raw)})
	invalid, err := svc.NovelReferenceBook("novel-user", project.ID, book.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range invalid.Entries {
		if entry.RunID == regenerated.Run.ID && entry.Status != "invalid" {
			t.Fatal("malformed output was accepted")
		}
	}
	var before int64
	db.Model(&model.Task{}).Count(&before)
	repaired, err := svc.ReprocessNovelReferenceRun("novel-user", project.ID, regenerated.Run.ID)
	if err != nil || repaired.Status != "succeeded" {
		t.Fatal("postprocessing repair failed", err)
	}
	db.Model(&model.Task{}).Count(&count)
	if count != before {
		t.Fatal("reprocessing created billable task")
	}
	saved, _ = svc.NovelReferenceEntry("novel-user", project.ID, style.ID)
	if saved.Entry.Fields["diction"] != "Author revision" {
		t.Fatal("regenerate overwrote author")
	}
	for _, id := range []string{planned.Task.ID, body.Task.ID} {
		if _, err := svc.CancelTask(context.Background(), "novel-user", id); err != nil {
			t.Fatal(err)
		}
	}
	if err := svc.DeleteNovelProject("novel-user", project.ID); err != nil {
		t.Fatal(err)
	}
	for _, table := range []any{&model.NovelReferenceBook{}, &model.NovelReferenceChapter{}, &model.NovelReferenceRun{}, &model.NovelReferenceEntry{}, &model.NovelReferenceEntryVersion{}} {
		db.Model(table).Count(&count)
		if count != 0 {
			t.Fatalf("reference cleanup left %T", table)
		}
	}
}

func TestNovelReferenceStructureTracksCoverageEvidenceAndTransitiveChanges(t *testing.T) {
	svc, db, request := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", request)
	if err != nil {
		t.Fatal(err)
	}
	imported := ImportNovelReferenceRequest{RequestID: "structure-import", Title: "Imported excerpt"}
	if err := json.Unmarshal([]byte(`[{"number":7,"title":"A","content":"first quote RAW_BODY_NEVER_SUMMARIZED"},{"number":8,"title":"B","content":"second quote"},{"number":9,"title":"C","content":"third quote"}]`), &imported.Chapters); err != nil {
		t.Fatal(err)
	}
	book, err := svc.ImportNovelReference("novel-user", project.ID, imported)
	if err != nil {
		t.Fatal(err)
	}
	view, err := svc.NovelReferenceBook("novel-user", project.ID, book.ID)
	if err != nil {
		t.Fatal(err)
	}
	chapterIDs := []string{view.Chapters[0].ID, view.Chapters[1].ID, view.Chapters[2].ID}
	finish := func(taskID string, evidence []model.NovelReferenceEvidence, fenced bool) *model.NovelReferenceEntry {
		t.Helper()
		entries, err := svc.repo.NovelReferenceEntriesByTask(taskID)
		if err != nil || len(entries) != 1 {
			t.Fatal("missing analysis entry", err)
		}
		entry := entries[0]
		fields := map[string]string{}
		for _, field := range novelReferenceSchema(entry.Kind).Fields {
			fields[field.Key] = "Analysis " + field.Key
		}
		output, _ := json.Marshal(map[string]any{"entries": []any{map[string]any{"kind": entry.Kind, "title": entry.Title, "fields": fields, "evidence": evidence}}})
		text := string(output)
		if fenced {
			text = "```json\n" + text + "\n```"
		}
		result, _ := json.Marshal(map[string]string{"text": text})
		if err := db.Model(&model.Task{}).Where("id = ?", taskID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(result)}).Error; err != nil {
			t.Fatal(err)
		}
		got, err := svc.NovelReferenceEntry("novel-user", project.ID, entry.ID)
		if err != nil {
			t.Fatal(err)
		}
		if fenced {
			if got.Entry.Status != "invalid" {
				t.Fatal("fenced result accepted before reprocess")
			}
			var before, after int64
			db.Model(&model.Task{}).Count(&before)
			if _, err := svc.ReprocessNovelReferenceRun("novel-user", project.ID, entry.RunID); err != nil {
				t.Fatal(err)
			}
			db.Model(&model.Task{}).Count(&after)
			if before != after {
				t.Fatal("structure reprocess created a billable task")
			}
			got, err = svc.NovelReferenceEntry("novel-user", project.ID, entry.ID)
			if err != nil {
				t.Fatal(err)
			}
		}
		if got.Entry.Status != "ready" {
			t.Fatalf("analysis did not complete: %#v", got.Entry)
		}
		return got.Entry
	}
	review := func(entry *model.NovelReferenceEntry) *model.NovelReferenceEntry {
		t.Helper()
		got, err := svc.ReviewNovelReferenceEntry("novel-user", project.ID, entry.ID, NovelRevisionRequest{Revision: entry.Revision})
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	base, err := svc.AnalyzeNovelReference("novel-user", project.ID, book.ID, AnalyzeNovelReferenceRequest{RequestID: "structure-chapters", ChapterIDs: chapterIDs, Kinds: []string{"chapter"}, Mode: "missing", Config: request.Config})
	if err != nil {
		t.Fatal(err)
	}
	cards := []*model.NovelReferenceEntry{}
	for index, task := range base.Tasks {
		quote := []string{"first quote", "second quote", "third quote"}[index]
		cards = append(cards, review(finish(task.ID, []model.NovelReferenceEvidence{{Quote: quote, Note: "Source"}}, false)))
	}
	structureRequest := func(kind string, entries ...*model.NovelReferenceEntry) AnalyzeNovelReferenceRequest {
		refs := []model.NovelReferenceInputRef{}
		for _, entry := range entries {
			refs = append(refs, model.NovelReferenceInputRef{EntryID: entry.ID, Revision: entry.Revision})
		}
		return AnalyzeNovelReferenceRequest{RequestID: newID(), ChapterIDs: []string{}, Kinds: []string{}, Mode: "missing", Config: request.Config, Structure: &NovelReferenceStructureRequest{Kind: kind, Title: "Chosen structure", InputRefs: refs}}
	}
	generate := func(req AnalyzeNovelReferenceRequest) *NovelReferenceAnalysisResponse {
		t.Helper()
		preview, err := svc.PreviewNovelReferenceAnalysis("novel-user", project.ID, book.ID, req)
		if err != nil || preview.Stage != "structure" || preview.TaskCount != 1 || len(preview.Chapters) != 1 || preview.Chapters[0].Number != 0 || preview.Chapters[0].ChapterID != "" {
			t.Fatal("incorrect structure preview", preview, err)
		}
		generated, err := svc.AnalyzeNovelReference("novel-user", project.ID, book.ID, req)
		if err != nil || len(generated.Tasks) != 1 || generated.Run.Stage != "structure" {
			t.Fatal("incorrect structure run", generated, err)
		}
		replay, err := svc.AnalyzeNovelReference("novel-user", project.ID, book.ID, req)
		if err != nil || replay.Run.ID != generated.Run.ID {
			t.Fatal("structure replay duplicated tasks", err)
		}
		task, err := svc.repo.Task(generated.Tasks[0].ID)
		if err != nil || strings.Contains(task.Prompt, "RAW_BODY_NEVER_SUMMARIZED") {
			t.Fatal("structure analysis included unrequested original text", err)
		}
		return generated
	}
	reject := func(req AnalyzeNovelReferenceRequest) {
		t.Helper()
		var before, after int64
		db.Model(&model.Task{}).Count(&before)
		if _, err := svc.AnalyzeNovelReference("novel-user", project.ID, book.ID, req); err == nil {
			t.Fatal("invalid structure selection accepted")
		}
		db.Model(&model.Task{}).Count(&after)
		if before != after {
			t.Fatal("invalid selection created tasks")
		}
	}
	reject(structureRequest("unit", cards[0], cards[2]))
	reject(structureRequest("volume", cards[0]))
	reject(structureRequest("unit", cards[0], cards[0]))
	tooMany := structureRequest("unit", cards[0])
	for len(tooMany.Structure.InputRefs) < 21 {
		tooMany.Structure.InputRefs = append(tooMany.Structure.InputRefs, tooMany.Structure.InputRefs[0])
	}
	reject(tooMany)
	unitRequest := structureRequest("unit", cards[0], cards[1])
	unitRun := generate(unitRequest)
	unit := finish(unitRun.Tasks[0].ID, []model.NovelReferenceEvidence{{ChapterID: chapterIDs[1], Quote: "first quote", Note: "Wrong chapter"}}, false)
	if unit.Evidence[0].Match != "missing" || unit.Coverage.Mode != "derived" || len(unit.ChapterIDs) != 2 || len(unit.InputRefs) != 2 {
		t.Fatal("structure evidence or coverage incorrect")
	}
	if _, err := svc.ReviewNovelReferenceEntry("novel-user", project.ID, unit.ID, NovelRevisionRequest{Revision: unit.Revision}); err == nil {
		t.Fatal("quote from wrong source chapter was accepted")
	}
	unit.Evidence[0].ChapterID = chapterIDs[0]
	unit, err = svc.SaveNovelReferenceEntry("novel-user", project.ID, unit.ID, SaveNovelReferenceEntryRequest{Revision: unit.Revision, Title: "Author unit", Fields: unit.Fields, Evidence: unit.Evidence})
	if err != nil || unit.Evidence[0].Match != "exact" {
		t.Fatal("multi-chapter evidence could not be corrected", err)
	}
	unit = review(unit)
	history, err := svc.NovelReferenceEntry("novel-user", project.ID, unit.ID)
	if err != nil || len(history.Versions) != 1 || len(history.Versions[0].InputRefs) != 2 || len(history.Versions[0].ChapterIDs) != 2 {
		t.Fatal("structure author history lost provenance", err)
	}
	unitRequest.RequestID = newID()
	skipped, err := svc.PreviewNovelReferenceAnalysis("novel-user", project.ID, book.ID, unitRequest)
	if err != nil || skipped.TaskCount != 0 || len(skipped.SkippedChapterIDs) != 2 {
		t.Fatal("completed exact structure input was not skipped", err)
	}
	lastRun := generate(structureRequest("unit", cards[2]))
	lastUnit := review(finish(lastRun.Tasks[0].ID, nil, true))
	reject(structureRequest("book", unit))
	volumeRun := generate(structureRequest("volume", unit, lastUnit))
	volume := review(finish(volumeRun.Tasks[0].ID, nil, false))
	reject(structureRequest("book", volume, unit))
	bookRun := generate(structureRequest("book", volume))
	bookEntry := review(finish(bookRun.Tasks[0].ID, nil, false))
	if len(bookEntry.ChapterIDs) != 3 || bookEntry.Coverage.TotalCharacters != view.Chapters[0].WordCount+view.Chapters[1].WordCount+view.Chapters[2].WordCount {
		t.Fatal("book coverage invented or duplicated chapters")
	}
	pendingCharacters := generate(structureRequest("characters", cards[0], cards[1]))
	cards[0].Fields["summary"] = "Author changed source"
	changed, err := svc.SaveNovelReferenceEntry("novel-user", project.ID, cards[0].ID, SaveNovelReferenceEntryRequest{Revision: cards[0].Revision, Title: cards[0].Title, Fields: cards[0].Fields, Evidence: cards[0].Evidence})
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range []*model.NovelReferenceEntry{unit, volume, bookEntry} {
		got, err := svc.NovelReferenceEntry("novel-user", project.ID, entry.ID)
		if err != nil || !got.Entry.Stale {
			t.Fatal("transitive dependency change was not marked stale", entry.Kind, err)
		}
		if _, err := svc.ReviewNovelReferenceEntry("novel-user", project.ID, entry.ID, NovelRevisionRequest{Revision: entry.Revision}); err == nil {
			t.Fatal("stale analysis was reviewed")
		}
	}
	late := finish(pendingCharacters.Tasks[0].ID, nil, false)
	if !late.Stale {
		t.Fatal("completion after source change hid stale inputs")
	}
	unit, err = svc.SaveNovelReferenceEntry("novel-user", project.ID, unit.ID, SaveNovelReferenceEntryRequest{Revision: unit.Revision, Title: unit.Title, Fields: unit.Fields, Evidence: unit.Evidence})
	if err != nil || !unit.Stale {
		t.Fatal("saving author revision cleared stale response", err)
	}
	reject(structureRequest("unit", changed, cards[1]))
	changed = review(changed)
	regenerated := generate(structureRequest("unit", changed, cards[1]))
	if _, err := svc.CancelNovelReferenceRun(context.Background(), "novel-user", project.ID, regenerated.Run.ID); err != nil {
		t.Fatal(err)
	}
	for key := range changed.Fields {
		changed.Fields[key] = strings.Repeat("x", 9000)
	}
	changed, err = svc.SaveNovelReferenceEntry("novel-user", project.ID, changed.ID, SaveNovelReferenceEntryRequest{Revision: changed.Revision, Title: changed.Title, Fields: changed.Fields, Evidence: changed.Evidence})
	if err != nil {
		t.Fatal(err)
	}
	changed = review(changed)
	reject(structureRequest("unit", changed))
}

func TestNovelReferenceBatchBudgetIsSharedAndAtomic(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	db.Model(&model.SystemSetting{}).Where("key = ?", featureAvailabilitySettingKey).Update("value_json", `{"novelEnabled":true,"frontendModelsEnabled":false,"creditsEnabled":true}`)
	capability, _ := json.Marshal(DefaultModelCapabilityConfigForModel("chat-completion", "novel-text"))
	for _, row := range []any{&model.ModelChannel{ID: "paid-channel", Name: "Paid", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: "https://example.com", APIKey: "secret", APIFormat: "openai"}, &model.ChannelModel{ID: "paid-model", ChannelID: "paid-channel", ModelKey: "novel-text", Capability: "text", Protocol: "chat-completion", Enabled: true, PriceConfigured: true, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, CapabilityConfigJSON: string(capability)}, &model.ChannelModelPriceTier{ID: "paid-tier", ChannelModelID: "paid-model", SelectorKey: `{}`, SelectorJSON: `{}`, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, Enabled: true, PriceConfigured: true}, &model.CreditAccount{UserID: "novel-user", AvailableMicrocredits: 100}} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	req.Settings.Model.ChannelID = "paid-channel"
	req.Config = map[string]any{"channelId": "paid-channel", "model": "novel-text"}
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	imported := ImportNovelReferenceRequest{RequestID: "budget-import", Title: "Book"}
	json.Unmarshal([]byte(`[{"number":1,"title":"One","content":"One"},{"number":2,"title":"Two","content":"Two"}]`), &imported.Chapters)
	book, err := svc.ImportNovelReference("novel-user", project.ID, imported)
	if err != nil {
		t.Fatal(err)
	}
	view, _ := svc.NovelReferenceBook("novel-user", project.ID, book.ID)
	input := AnalyzeNovelReferenceRequest{RequestID: "budget-run", ChapterIDs: []string{view.Chapters[0].ID, view.Chapters[1].ID}, Kinds: []string{"style"}, Mode: "missing", Config: req.Config, BudgetMicrocredits: 19}
	if _, err := svc.AnalyzeNovelReference("novel-user", project.ID, book.ID, input); err == nil {
		t.Fatal("batch budget exceeded")
	}
	var count int64
	for _, row := range []any{&model.Task{}, &model.BillingOrder{}, &model.NovelReferenceRun{}} {
		db.Model(row).Count(&count)
		if count != 0 {
			t.Fatal("rejected batch wrote records")
		}
	}
	input.BudgetMicrocredits = 25
	generated, err := svc.AnalyzeNovelReference("novel-user", project.ID, book.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	total := int64(0)
	for _, task := range generated.Tasks {
		var order model.BillingOrder
		if err := db.First(&order, "task_id = ?", task.ID).Error; err != nil {
			t.Fatal(err)
		}
		if !order.ChargeLimitSet || order.ChargeLimitMicrocredits != task.AuthorizedChargeMicrocredits {
			t.Fatal("task budget mismatch")
		}
		total += order.ChargeLimitMicrocredits
	}
	if total != 25 {
		t.Fatalf("budget applied per task rather than shared: %d", total)
	}
	account, _ := svc.repo.CreditAccount("novel-user")
	if account.ReservedMicrocredits != 20 {
		t.Fatal("incorrect batch reserve")
	}
	if _, err := svc.AnalyzeNovelReference("novel-user", project.ID, book.ID, input); err != nil {
		t.Fatal(err)
	}
	account, _ = svc.repo.CreditAccount("novel-user")
	if account.ReservedMicrocredits != 20 {
		t.Fatal("replay charged twice")
	}
	if err := db.Model(&model.Task{}).Where("id = ?", generated.Tasks[0].ID).Updates(map[string]any{"status": model.TaskStatusRunning, "provider_request_id": "submitted-request"}).Error; err != nil {
		t.Fatal(err)
	}
	// Run cancellation reconciliation synchronously to assert the final fee state.
	svc.BeginDrain()
	cancelled, err := svc.CancelNovelReferenceRun(context.Background(), "novel-user", project.ID, generated.Run.ID)
	if err != nil || cancelled == nil || cancelled.Cancelled != 2 || cancelled.Status != "cancelled" {
		t.Fatalf("batch cancellation must stop submitted and queued text: %#v, %v", cancelled, err)
	}
	submitted, err := svc.repo.Task(generated.Tasks[0].ID)
	if err != nil || submitted.Status != model.TaskStatusCancelled || submitted.ProviderCancelStatus != model.ProviderCancelStatusUncertain {
		t.Fatalf("submitted text cancellation must retain uncertain provider cost: %#v, %v", submitted, err)
	}
	for index, status := range []model.BillingStatus{model.BillingStatusUncertain, model.BillingStatusRefunded} {
		var order model.BillingOrder
		if err := db.First(&order, "task_id = ?", generated.Tasks[index].ID).Error; err != nil || order.Status != status {
			t.Fatalf("cancellation billing for task %d = %s, want %s: %v", index, order.Status, status, err)
		}
	}
	queued, err := svc.repo.Task(generated.Tasks[1].ID)
	if err != nil || queued.Status != model.TaskStatusCancelled {
		t.Fatal("queued chapter kept running after batch cancellation", err)
	}
}

func TestNovelPlanningConfirmationDependenciesAndChapterIsolation(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	create := func(kind, title string, fields map[string]string, refs []string) *model.NovelPlanNode {
		t.Helper()
		node, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: kind, Draft: model.NovelPlanDraft{Title: title, Fields: fields, ReferenceIDs: refs}})
		if err != nil {
			t.Fatal(err)
		}
		return node
	}
	confirm := func(node *model.NovelPlanNode) *model.NovelPlanNode {
		t.Helper()
		got, err := svc.ConfirmNovelPlanNode("novel-user", project.ID, node.ID, ConfirmNovelPlanNodeRequest{Revision: node.Revision})
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	direction := confirm(create("direction", "Direction", map[string]string{"premise": "Premise"}, nil))
	planningProject, err := svc.repo.GetNovelProject("novel-user", project.ID)
	if err != nil || planningProject.Status != "planning" {
		t.Fatal("creating the first planning node did not advance the project")
	}
	if _, err := svc.SaveNovelDraft("novel-user", project.ID, req); err == nil {
		t.Fatal("planning project accepted an old draft settings write")
	}
	character := confirm(create("character", "Hero", map[string]string{"goal": "Find the key"}, []string{direction.ID}))
	unrelated := confirm(create("character", "Unrelated", map[string]string{"goal": "Stay home"}, nil))
	relationship := confirm(create("relationship", "Rivals", map[string]string{"relationship": "Opposing goals"}, []string{character.ID, unrelated.ID}))
	if len(relationship.Confirmed.ReferenceIDs) != 2 || relationship.Confirmed.ReferenceIDs[0] != character.ID {
		t.Fatal("relationship did not retain stable character IDs")
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Existing", Content: "Never overwrite this manuscript."})
	if err != nil {
		t.Fatal(err)
	}
	summary := "Saved summary"
	chapter, err = svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Revision: chapter.Revision, Title: chapter.Title, Content: chapter.Content, Summary: &summary})
	if err != nil {
		t.Fatal(err)
	}
	plan := create("chapter", "Chapter plan", map[string]string{"events": "Find the key at midnight", "forbidden": "Do not reveal the killer"}, []string{character.ID})
	draft := plan.Draft
	draft.ChapterID = chapter.ID
	plan, err = svc.SaveNovelPlanNode("novel-user", project.ID, plan.ID, SaveNovelPlanNodeRequest{Revision: plan.Revision, Draft: draft})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := svc.novelWritingPrompt(project, chapter, req.Settings, nil); err == nil {
		t.Fatal("unconfirmed linked plan entered prose prompt")
	}
	plan = confirm(plan)
	if _, err := svc.ApplyNovelPlanToChapter("other-user", project.ID, plan.ID, ApplyNovelPlanChapterRequest{Revision: plan.Revision, ChapterRevision: chapter.Revision}); err == nil {
		t.Fatal("foreign user applied plan")
	}
	if _, err := svc.ApplyNovelPlanToChapter("novel-user", project.ID, plan.ID, ApplyNovelPlanChapterRequest{Revision: plan.Revision, ChapterRevision: 99}); err == nil {
		t.Fatal("stale chapter revision accepted")
	}
	updated, err := svc.ApplyNovelPlanToChapter("novel-user", project.ID, plan.ID, ApplyNovelPlanChapterRequest{Revision: plan.Revision, ChapterRevision: chapter.Revision})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Content != chapter.Content || updated.Summary != summary || updated.SummaryRevision != updated.Revision || !strings.Contains(updated.Outline, "Find the key at midnight") || !strings.Contains(updated.Outline, character.ID) {
		t.Fatalf("chapter apply corrupted content or summary: %#v", updated)
	}
	prompt, refs, err := svc.novelWritingPrompt(project, updated, req.Settings, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(prompt, "Do not reveal the killer") || !strings.Contains(prompt, character.ID) || len(refs) < 3 {
		t.Fatal("linked planning not used in prose")
	}
	longDraft := plan.Draft
	longDraft.Fields = maps.Clone(plan.Draft.Fields)
	longDraft.Fields["events"] = strings.Repeat("字", 21000)
	longPlan, err := svc.SaveNovelPlanNode("novel-user", project.ID, plan.ID, SaveNovelPlanNodeRequest{Revision: plan.Revision, Draft: longDraft})
	if err != nil {
		t.Fatal(err)
	}
	longPlan = confirm(longPlan)
	if _, err := svc.ApplyNovelPlanToChapter("novel-user", project.ID, longPlan.ID, ApplyNovelPlanChapterRequest{Revision: longPlan.Revision, ChapterRevision: updated.Revision}); err == nil {
		t.Fatal("overlong outline accepted")
	}
	plan, err = svc.SaveNovelPlanNode("novel-user", project.ID, plan.ID, SaveNovelPlanNodeRequest{Revision: longPlan.Revision, Draft: plan.Draft})
	if err != nil {
		t.Fatal(err)
	}
	plan = confirm(plan)
	unchanged, err := svc.repo.GetNovelChapterByID(project.ID, chapter.ID)
	if err != nil || unchanged.Revision != updated.Revision || unchanged.Content != chapter.Content {
		t.Fatal("failed outline write mutated chapter")
	}
	unrelatedDraft := unrelated.Draft
	unrelatedDraft.Fields = map[string]string{"goal": "Changed elsewhere"}
	if _, err := svc.SaveNovelPlanNode("novel-user", project.ID, unrelated.ID, SaveNovelPlanNodeRequest{Revision: unrelated.Revision, Draft: unrelatedDraft}); err != nil {
		t.Fatal(err)
	}
	workspace, err := svc.NovelPlanWorkspace("novel-user", project.ID, plan.ID)
	if err != nil || len(workspace.Node.Issues) != 0 {
		t.Fatalf("unrelated change invalidated chapter: %#v %v", workspace, err)
	}
	changed := character.Draft
	changed.Fields = map[string]string{"goal": "Destroy the key"}
	character, err = svc.SaveNovelPlanNode("novel-user", project.ID, character.ID, SaveNovelPlanNodeRequest{Revision: character.Revision, Draft: changed})
	if err != nil {
		t.Fatal(err)
	}
	if character.Confirmed == nil || character.Confirmed.Fields["goal"] != "Find the key" {
		t.Fatal("editing destroyed confirmed snapshot")
	}
	if _, err := svc.SaveNovelPlanNode("novel-user", project.ID, character.ID, SaveNovelPlanNodeRequest{Revision: 1, Draft: changed}); err == nil {
		t.Fatal("stale save accepted")
	}
	workspace, err = svc.NovelPlanWorkspace("novel-user", project.ID, plan.ID)
	if err != nil || len(workspace.Node.Issues) == 0 {
		t.Fatal("referenced change was not reported")
	}
	if _, _, err := svc.novelWritingPrompt(project, updated, req.Settings, nil); err == nil {
		t.Fatal("changed dependency silently used")
	}
	cycle := direction.Draft
	cycle.ReferenceIDs = []string{plan.ID}
	if _, err := svc.SaveNovelPlanNode("novel-user", project.ID, direction.ID, SaveNovelPlanNodeRequest{Revision: direction.Revision, Draft: cycle}); err == nil {
		t.Fatal("reference cycle accepted")
	}
	versions, err := svc.repo.ListNovelPlanVersions(project.ID, character.ID)
	if err != nil || len(versions) == 0 {
		t.Fatal("plan history missing")
	}
	character, err = svc.RestoreNovelPlanVersion("novel-user", project.ID, character.ID, versions[0].ID, NovelRevisionRequest{Revision: character.Revision})
	if err != nil || character.Draft.Fields["goal"] != "Find the key" || character.ConfirmedRevision == character.Revision {
		t.Fatal("history restore did not remain a draft")
	}
	var count int64
	db.Model(&model.Task{}).Where("project_id = ?", project.ID).Count(&count)
	if count != 0 {
		t.Fatal("manual planning started generation")
	}
}

func TestNovelPlanningConcurrentSavePreservesOneHistoryEntry(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	node, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "direction", Draft: model.NovelPlanDraft{Title: "Original", Fields: map[string]string{"premise": "Original"}}})
	if err != nil {
		t.Fatal(err)
	}
	other := &Service{repo: repository.New(db), dataDir: svc.dataDir, coordinator: svc.coordinator}
	start := make(chan struct{})
	results := make(chan error, 2)
	var ready sync.WaitGroup
	ready.Add(2)
	for i, worker := range []*Service{svc, other} {
		go func(worker *Service, title string) {
			ready.Done()
			<-start
			draft := node.Draft
			draft.Title = title
			_, err := worker.SaveNovelPlanNode("novel-user", project.ID, node.ID, SaveNovelPlanNodeRequest{Revision: node.Revision, Draft: draft})
			results <- err
		}(worker, fmt.Sprintf("Edit %d", i))
	}
	ready.Wait()
	close(start)
	succeeded := 0
	for range 2 {
		if err := <-results; err == nil {
			succeeded++
		} else {
			assertNovelWorkspaceError(t, err, 409)
		}
	}
	workspace, err := svc.NovelPlanWorkspace("novel-user", project.ID, node.ID)
	if err != nil || succeeded != 1 || workspace.Node.Revision != 2 || len(workspace.Versions) != 1 || workspace.Versions[0].Draft.Title != "Original" {
		t.Fatalf("concurrent plan save corrupted revision/history: successes=%d workspace=%#v error=%v", succeeded, workspace, err)
	}
}

func novelPlanBatchTestModels(config map[string]any, count int) []NovelBatchModel {
	models := make([]NovelBatchModel, 0, count)
	for i := range count {
		key := fmt.Sprintf("novel-text-%d", i)
		copy := maps.Clone(config)
		copy["model"] = key
		models = append(models, NovelBatchModel{Model: NovelModelChoice{ChannelID: "personal-channel", ModelKey: key, Label: fmt.Sprintf("Model %d", i)}, Config: copy})
	}
	return models
}

func TestNovelPlanningBatchLifecycleAndReplay(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	upstream, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "world", Draft: model.NovelPlanDraft{Title: "World", Fields: map[string]string{"rules": "SHARED_WORLD"}}})
	if err != nil {
		t.Fatal(err)
	}
	node, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "direction", Draft: model.NovelPlanDraft{Title: "Original", Fields: map[string]string{"premise": "Original premise", "theme": "Keep theme"}, ReferenceIDs: []string{upstream.ID}}})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelPlanBatchRequest{Revision: node.Revision, RequestID: " batch-lifecycle ", Models: novelPlanBatchTestModels(req.Config, 3), Scope: []string{"premise"}, UseDraftRefs: []model.NovelPlanDraftRef{{ID: upstream.ID, Revision: upstream.Revision}}, MaxOutputTokens: 1024}
	preview, err := svc.PreviewNovelPlanBatch("novel-user", project.ID, node.ID, input)
	if err != nil || preview.TaskCount != 3 || len(preview.Models) != 3 || preview.EstimatedMicrocredits != nil || preview.BudgetSupported || !strings.Contains(preview.Prompt, "SHARED_WORLD") {
		t.Fatalf("bad personal batch preview: %#v %v", preview, err)
	}
	for _, row := range []any{&model.NovelPlanBatch{}, &model.NovelPlanCandidate{}, &model.Task{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("preview persisted %T: %d %v", row, count, err)
		}
	}
	result, err := svc.GenerateNovelPlanBatch("novel-user", project.ID, node.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if result.Batch.Status != "running" || result.Batch.ActiveCount != 3 || result.Batch.CandidateCount != 3 || len(result.Candidates) != 3 || len(result.Tasks) != 3 {
		t.Fatalf("incomplete admission: %#v", result.Batch)
	}
	for i, candidate := range result.Candidates {
		if candidate.BatchID != result.Batch.ID || candidate.BatchIndex != i || candidate.TaskID != result.Tasks[i].ID || candidate.ModelLabel != input.Models[i].Model.Label || candidate.BaseRevision != node.Revision || !slices.Equal(candidate.Scope, input.Scope) || len(candidate.UpstreamRefs) != 1 || candidate.UpstreamRefs[0].NodeID != upstream.ID {
			t.Fatal("batch membership or common source lost")
		}
		task, err := svc.repo.TaskForUser("novel-user", candidate.TaskID)
		if err != nil || task.Prompt != preview.Prompt || strings.Contains(task.InputJSON, "novel-draft-secret") || strings.Contains(result.Tasks[i].InputJSON, "config") {
			t.Fatal("model did not use shared prompt or exposed provider secrets", err)
		}
	}
	encoded, _ := json.Marshal(result)
	if !strings.Contains(string(encoded), `"batchIndex":0`) || strings.Contains(string(encoded), "novel-draft-secret") {
		t.Fatal("batch response lost zero index or exposed credentials")
	}
	if err := svc.DeleteNovelProject("novel-user", project.ID); err == nil {
		t.Fatal("deleted active batch")
	}
	_, err = svc.GenerateNovelPlan("novel-user", project.ID, node.ID, GenerateNovelPlanRequest{Revision: node.Revision, RequestID: "single-during-batch", Config: req.Config, UseDraftRefs: input.UseDraftRefs})
	if err == nil {
		t.Fatal("single task bypassed active batch")
	}
	if _, err := svc.CancelTask(context.Background(), "other-user", result.Tasks[2].ID); err == nil {
		t.Fatal("foreign user cancelled batch member")
	}
	if _, err := svc.CancelTask(context.Background(), "novel-user", result.Tasks[2].ID); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", result.Tasks[1].ID).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	completed, err := svc.repo.TaskForUser("novel-user", result.Tasks[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.saveTaskCompletionWithinStorageQuota(completed, []byte(`{"text":"{\"title\":\"Ignored\",\"fields\":{\"premise\":\"MODEL_ZERO_RESULT\"}}"}`), nil, false); err != nil {
		t.Fatal(err)
	}
	workspace, err := svc.NovelPlanWorkspace("novel-user", project.ID, node.ID)
	if err != nil || len(workspace.Batches) != 1 || workspace.Batches[0].Status != "partial" || workspace.Batches[0].CompletedCount != 1 || workspace.Batches[0].FailedCount != 1 || workspace.Batches[0].CancelledCount != 1 || workspace.Node.Draft.Fields["premise"] != "Original premise" {
		t.Fatalf("refresh failed to recover independent outcomes: %#v %v", workspace, err)
	}
	for _, candidate := range workspace.Candidates {
		if candidate.BatchIndex == 0 {
			continue
		}
		if _, err := svc.DiscardNovelPlanCandidate("novel-user", project.ID, node.ID, candidate.ID, NovelRevisionRequest{Revision: candidate.Revision}); err != nil {
			t.Fatal(err)
		}
	}
	workspace, err = svc.NovelPlanWorkspace("novel-user", project.ID, node.ID)
	if err != nil || workspace.Batches[0].FailedCount != 1 || workspace.Batches[0].CancelledCount != 1 || workspace.Batches[0].CompletedCount != 1 {
		t.Fatal("discarding failed/cancelled candidates changed outcomes", err)
	}
	source, err := svc.repo.NovelPlanCandidate(project.ID, node.ID, result.Candidates[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	adopted, err := svc.AdoptNovelPlanCandidate("novel-user", project.ID, node.ID, source.ID, AdoptNovelPlanCandidateRequest{Revision: source.Revision, NodeRevision: node.Revision})
	if err != nil || adopted.Node.Draft.Fields["premise"] != "MODEL_ZERO_RESULT" || adopted.Node.Draft.Fields["theme"] != "Keep theme" {
		t.Fatal("batch candidate could not use existing adoption", err)
	}
	replay, err := svc.GenerateNovelPlanBatch("novel-user", project.ID, node.ID, input)
	if err != nil || replay.Batch.ID != result.Batch.ID || replay.Batch.CompletedCount != 1 || len(replay.Tasks) != 3 {
		t.Fatal("whole batch did not replay after node changed", err)
	}
	for i := range replay.Candidates {
		if replay.Candidates[i].ID != result.Candidates[i].ID || replay.Tasks[i].ID != result.Tasks[i].ID {
			t.Fatal("replay changed member order or identity")
		}
	}
	changed := input
	changed.Models = slices.Clone(input.Models)
	changed.Models[0].Config = maps.Clone(changed.Models[0].Config)
	changed.Models[0].Config["apiKey"] = "different-secret"
	_, err = svc.GenerateNovelPlanBatch("novel-user", project.ID, node.ID, changed)
	assertNovelWorkspaceError(t, err, 400)
	_, err = svc.GenerateNovelPlanBatch("other-user", project.ID, node.ID, input)
	assertNovelWorkspaceError(t, err, 404)
	if err := svc.DeleteNovelProject("novel-user", project.ID); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{&model.NovelPlanBatch{}, &model.NovelPlanCandidate{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("project deletion left %T: %d %v", row, count, err)
		}
	}
}

func TestNovelPlanningBatchBudgetAndAtomicAdmission(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	if err := db.Model(&model.SystemSetting{}).Where("key = ?", featureAvailabilitySettingKey).Update("value_json", `{"novelEnabled":true,"customChannelsEnabled":true,"frontendModelsEnabled":false,"creditsEnabled":true}`).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.ModelChannel{ID: "paid-channel", Name: "Paid", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: "https://example.com", APIKey: "secret", APIFormat: "openai"}).Error; err != nil {
		t.Fatal(err)
	}
	models := []NovelBatchModel{}
	for i := range 2 {
		key, id := fmt.Sprintf("paid-text-%d", i), fmt.Sprintf("paid-model-%d", i)
		capability, _ := json.Marshal(DefaultModelCapabilityConfigForModel("chat-completion", key))
		for _, row := range []any{&model.ChannelModel{ID: id, ChannelID: "paid-channel", ModelKey: key, Capability: "text", Protocol: "chat-completion", Enabled: true, PriceConfigured: true, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, CapabilityConfigJSON: string(capability)}, &model.ChannelModelPriceTier{ID: fmt.Sprintf("tier-%d", i), ChannelModelID: id, SelectorKey: `{}`, SelectorJSON: `{}`, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, Enabled: true, PriceConfigured: true}} {
			if err := db.Create(row).Error; err != nil {
				t.Fatal(err)
			}
		}
		models = append(models, NovelBatchModel{Model: NovelModelChoice{ChannelID: "paid-channel", ModelKey: key}, Config: map[string]any{"channelId": "paid-channel", "model": key}})
	}
	if err := db.Create(&model.CreditAccount{UserID: "novel-user", AvailableMicrocredits: 100}).Error; err != nil {
		t.Fatal(err)
	}
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	node, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "direction", Draft: model.NovelPlanDraft{Title: "Original", Fields: map[string]string{"premise": "Original"}}})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelPlanBatchRequest{Revision: node.Revision, RequestID: "paid-batch", Models: models, BudgetMicrocredits: 19}
	preview, err := svc.PreviewNovelPlanBatch("novel-user", project.ID, node.ID, input)
	if err != nil || !preview.BudgetSupported || preview.EstimatedMicrocredits == nil || *preview.EstimatedMicrocredits != 20 {
		t.Fatalf("batch quote mismatch: %#v %v", preview, err)
	}
	if _, err := svc.GenerateNovelPlanBatch("novel-user", project.ID, node.ID, input); err == nil {
		t.Fatal("budget applied per member instead of whole batch")
	}
	mixed := input
	mixed.Models = []NovelBatchModel{models[0], novelPlanBatchTestModels(req.Config, 1)[0]}
	preview, err = svc.PreviewNovelPlanBatch("novel-user", project.ID, node.ID, mixed)
	if err != nil || preview.BudgetSupported || preview.EstimatedMicrocredits != nil || preview.BillingMode != "mixed" || preview.Models[0].EstimatedMicrocredits == nil || preview.Models[1].EstimatedMicrocredits != nil {
		t.Fatal("unquoted model presented as zero platform price", err)
	}
	if _, err := svc.GenerateNovelPlanBatch("novel-user", project.ID, node.ID, mixed); err == nil {
		t.Fatal("mixed unquoted batch accepted platform budget")
	}
	input.BudgetMicrocredits = 25
	callback := "test:reject_second_plan_batch_candidate"
	if err := db.Callback().Create().Before("gorm:create").Register(callback, func(tx *gorm.DB) {
		if candidate, ok := tx.Statement.Dest.(*model.NovelPlanCandidate); ok && candidate.BatchID != "" && candidate.BatchIndex == 1 {
			_ = tx.AddError(errors.New("injected second member failure"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.GenerateNovelPlanBatch("novel-user", project.ID, node.ID, input); err == nil {
		t.Fatal("injected admission failure ignored")
	}
	if err := db.Callback().Create().Remove(callback); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{&model.NovelPlanBatch{}, &model.NovelPlanCandidate{}, &model.Task{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("failed batch left %T: %d %v", row, count, err)
		}
	}
	account, err := svc.repo.CreditAccount("novel-user")
	if err != nil || account.AvailableMicrocredits != 100 || account.ReservedMicrocredits != 0 {
		t.Fatal("failed batch left reserved credits", err)
	}
	result, err := svc.GenerateNovelPlanBatch("novel-user", project.ID, node.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	var limits int64
	for _, task := range result.Tasks {
		var order model.BillingOrder
		if err := db.First(&order, "task_id = ?", task.ID).Error; err != nil || !order.ChargeLimitSet || order.ChargeLimitMicrocredits != task.AuthorizedChargeMicrocredits {
			t.Fatal("member charge limit mismatch", err)
		}
		limits += order.ChargeLimitMicrocredits
	}
	if limits != 25 {
		t.Fatalf("member caps exceeded total: %d", limits)
	}
	if _, err := svc.GenerateNovelPlanBatch("novel-user", project.ID, node.ID, input); err != nil {
		t.Fatal(err)
	}
	account, err = svc.repo.CreditAccount("novel-user")
	if err != nil || account.AvailableMicrocredits != 80 || account.ReservedMicrocredits != 20 {
		t.Fatal("replay charged more than the shared quote", err)
	}
}

func TestNovelPlanningBatchValidationAndSourceRace(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	upstream, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "world", Draft: model.NovelPlanDraft{Title: "World", Fields: map[string]string{"rules": "Original"}}})
	if err != nil {
		t.Fatal(err)
	}
	node, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "direction", Draft: model.NovelPlanDraft{Title: "Original", Fields: map[string]string{"premise": "Original"}, ReferenceIDs: []string{upstream.ID}}})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelPlanBatchRequest{Revision: node.Revision, RequestID: "invalid-batch", Models: novelPlanBatchTestModels(req.Config, 2), UseDraftRefs: []model.NovelPlanDraftRef{{ID: upstream.ID, Revision: upstream.Revision}}}
	for name, change := range map[string]func(*GenerateNovelPlanBatchRequest){
		"one-model":   func(r *GenerateNovelPlanBatchRequest) { r.Models = r.Models[:1] },
		"four-models": func(r *GenerateNovelPlanBatchRequest) { r.Models = novelPlanBatchTestModels(req.Config, 4) },
		"duplicate-with-label": func(r *GenerateNovelPlanBatchRequest) {
			r.Models[1] = r.Models[0]
			r.Models[1].Model.Label = "Different label"
		},
		"missing-model":       func(r *GenerateNovelPlanBatchRequest) { r.Models[1].Model = NovelModelChoice{} },
		"bad-config":          func(r *GenerateNovelPlanBatchRequest) { r.Models[1].Config = map[string]any{"model": "mismatch"} },
		"negative-budget":     func(r *GenerateNovelPlanBatchRequest) { r.BudgetMicrocredits = -1 },
		"personal-budget":     func(r *GenerateNovelPlanBatchRequest) { r.BudgetMicrocredits = 10 },
		"wrong-scope":         func(r *GenerateNovelPlanBatchRequest) { r.Scope = []string{"not-a-field"} },
		"no-draft-permission": func(r *GenerateNovelPlanBatchRequest) { r.UseDraftRefs = nil },
		"revision":            func(r *GenerateNovelPlanBatchRequest) { r.Revision++ },
	} {
		t.Run(name, func(t *testing.T) {
			invalid := input
			invalid.Models = slices.Clone(input.Models)
			change(&invalid)
			if _, err := svc.GenerateNovelPlanBatch("novel-user", project.ID, node.ID, invalid); err == nil {
				t.Fatal("invalid batch admitted")
			}
		})
	}
	mutated := false
	callback := "test:batch_upstream_changes_after_snapshot"
	if err := db.Callback().Query().After("gorm:query").Register(callback, func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*[]model.NovelPlanNode); !ok || mutated {
			return
		}
		mutated = true
		if err := db.Model(&model.NovelPlanNode{}).Where("id = ?", upstream.ID).UpdateColumn("revision", upstream.Revision+1).Error; err != nil {
			_ = tx.AddError(err)
		}
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Callback().Query().Remove(callback) })
	_, err = svc.GenerateNovelPlanBatch("novel-user", project.ID, node.ID, input)
	var conflict *AppError
	if !errors.As(err, &conflict) || conflict.Status != 409 || conflict.Reason != "novel_plan_conflict" {
		t.Fatalf("source change must conflict: %v", err)
	}
	if !mutated {
		t.Fatal("source race was not exercised")
	}
	for _, row := range []any{&model.NovelPlanBatch{}, &model.NovelPlanCandidate{}, &model.Task{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("rejected batch persisted %T: %d %v", row, count, err)
		}
	}
}

func TestNovelPlanningBatchInvalidOutcomeSurvivesDiscard(t *testing.T) {
	svc, _, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	node, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "direction", Draft: model.NovelPlanDraft{Title: "Original", Fields: map[string]string{"premise": "Original"}}})
	if err != nil {
		t.Fatal(err)
	}
	result, err := svc.GenerateNovelPlanBatch("novel-user", project.ID, node.ID, GenerateNovelPlanBatchRequest{Revision: node.Revision, RequestID: "invalid-output-batch", Models: novelPlanBatchTestModels(req.Config, 2)})
	if err != nil {
		t.Fatal(err)
	}
	for _, task := range result.Tasks {
		stored, err := svc.repo.TaskForUser("novel-user", task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if err := svc.saveTaskCompletionWithinStorageQuota(stored, []byte(`{"text":"not structured JSON"}`), nil, false); err != nil {
			t.Fatal(err)
		}
	}
	workspace, err := svc.NovelPlanWorkspace("novel-user", project.ID, node.ID)
	if err != nil || workspace.Batches[0].FailedCount != 2 {
		t.Fatal("invalid results counted as completed", err)
	}
	for i, candidate := range workspace.Candidates {
		if i == 0 {
			if _, err := svc.DiscardNovelPlanCandidate("novel-user", project.ID, node.ID, candidate.ID, NovelRevisionRequest{Revision: candidate.Revision}); err != nil {
				t.Fatal(err)
			}
		} else if _, err := svc.SaveNovelPlanCandidate("novel-user", project.ID, node.ID, candidate.ID, SaveNovelPlanCandidateRequest{Revision: candidate.Revision, Title: "Repaired", Fields: map[string]string{"premise": "Repaired premise"}}); err != nil {
			t.Fatal(err)
		}
	}
	workspace, err = svc.NovelPlanWorkspace("novel-user", project.ID, node.ID)
	if err != nil || workspace.Batches[0].FailedCount != 1 || workspace.Batches[0].CompletedCount != 1 || workspace.Batches[0].Status != "partial" {
		t.Fatal("discarded invalid or manually repaired outcome incorrect", err)
	}
}

func TestNovelPlanningBatchConcurrentReplay(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	node, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "direction", Draft: model.NovelPlanDraft{Title: "Original", Fields: map[string]string{"premise": "Original"}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.protectTaskSecrets(map[string]any{"config": map[string]any{"apiKey": "warm-up"}}); err != nil {
		t.Fatal(err)
	}
	other := &Service{repo: repository.New(db), dataDir: svc.dataDir, coordinator: svc.coordinator}
	input := GenerateNovelPlanBatchRequest{Revision: node.Revision, RequestID: "concurrent-batch", Models: novelPlanBatchTestModels(req.Config, 2)}
	type outcome struct {
		result *NovelPlanBatchResponse
		err    error
	}
	results := make(chan outcome, 2)
	start := make(chan struct{})
	for _, worker := range []*Service{svc, other} {
		go func(worker *Service) {
			<-start
			result, err := worker.GenerateNovelPlanBatch("novel-user", project.ID, node.ID, input)
			results <- outcome{result, err}
		}(worker)
	}
	close(start)
	first := <-results
	second := <-results
	if first.err != nil || second.err != nil || first.result.Batch.ID != second.result.Batch.ID || first.result.Candidates[0].ID != second.result.Candidates[0].ID || first.result.Candidates[1].ID != second.result.Candidates[1].ID {
		t.Fatal("concurrent requests did not replay the complete same batch", first.err, second.err)
	}
	for _, row := range []struct {
		model any
		count int64
	}{{&model.NovelPlanBatch{}, 1}, {&model.NovelPlanCandidate{}, 2}, {&model.Task{}, 2}} {
		var count int64
		if err := db.Model(row.model).Count(&count).Error; err != nil || count != row.count {
			t.Fatalf("concurrent admission duplicated %T: %d %v", row.model, count, err)
		}
	}
}

func TestNovelPlanningRefinementPreservesSourceAndReplays(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	node, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "direction", Draft: model.NovelPlanDraft{Title: "Original", Fields: map[string]string{"premise": "DRAFT_ONLY", "theme": "Keep theme"}}})
	if err != nil {
		t.Fatal(err)
	}
	task := seedNovelReviewTask(t, db, project.ID, model.TaskStatusSucceeded, time.Now().UTC())
	source := &model.NovelPlanCandidate{ID: newID(), ProjectID: project.ID, NodeID: node.ID, TaskID: task.ID, RequestID: "original-source", RequestHash: "source", BaseRevision: node.Revision, Revision: 3, Title: node.Draft.Title, Fields: map[string]string{"premise": "SOURCE_ONLY", "theme": "Keep theme"}, Scope: []string{"premise"}, UpstreamRefs: []model.NovelPlanReference{}, Status: "ready", ModelLabel: "Source model", Refinement: &model.NovelPlanRefinement{SourceCandidateID: "ancestor-not-copied"}, CreatedAt: task.CreatedAt}
	if err := db.Create(source).Error; err != nil {
		t.Fatal(err)
	}
	before := novelReferenceHash(source)
	input := GenerateNovelPlanRequest{Revision: node.Revision, RequestID: "refinement-one", Config: req.Config, SourceCandidate: &NovelPlanCandidateRef{ID: source.ID, Revision: source.Revision}, RefinementInstruction: "  强化危机但保留主题  "}
	preview, err := svc.PreviewNovelPlan("novel-user", project.ID, node.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(preview.Prompt, "SOURCE_ONLY") || strings.Contains(preview.Prompt, "DRAFT_ONLY") || !strings.Contains(preview.Prompt, "强化危机但保留主题") || !slices.ContainsFunc(preview.References, func(ref NovelWritingReference) bool {
		return ref.Kind == "candidate" && ref.ID == source.ID && ref.Revision == source.Revision
	}) {
		t.Fatal("refinement preview did not use the saved source candidate")
	}
	for name, change := range map[string]func(*GenerateNovelPlanRequest){
		"missing-source":    func(r *GenerateNovelPlanRequest) { r.SourceCandidate = nil },
		"empty-instruction": func(r *GenerateNovelPlanRequest) { r.RefinementInstruction = " \n " },
		"long-instruction":  func(r *GenerateNovelPlanRequest) { r.RefinementInstruction = strings.Repeat("文", 10001) },
		"wrong-revision": func(r *GenerateNovelPlanRequest) {
			r.SourceCandidate = &NovelPlanCandidateRef{ID: source.ID, Revision: source.Revision + 1}
		},
		"different-scope": func(r *GenerateNovelPlanRequest) { r.Scope = []string{"theme"} },
		"empty-scope":     func(r *GenerateNovelPlanRequest) { r.Scope = []string{} },
		"duplicate-scope": func(r *GenerateNovelPlanRequest) { r.Scope = []string{"premise", "premise"} },
		"invalid-budget":  func(r *GenerateNovelPlanRequest) { r.BudgetMicrocredits = 1 },
	} {
		t.Run(name, func(t *testing.T) {
			invalid := input
			change(&invalid)
			if _, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, invalid); err == nil {
				t.Fatal("invalid refinement accepted")
			}
		})
	}
	for _, status := range []string{"generating", "invalid", "adopted", "discarded", "failed", "cancelled"} {
		if err := db.Model(source).UpdateColumn("status", status).Error; err != nil {
			t.Fatal(err)
		}
		if _, err := svc.PreviewNovelPlan("novel-user", project.ID, node.ID, input); err == nil {
			t.Fatalf("source status %s accepted", status)
		}
	}
	if err := db.Model(source).UpdateColumn("status", "ready").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.GenerateNovelPlan("other-user", project.ID, node.ID, input); err == nil {
		t.Fatal("foreign author accepted")
	}
	other, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "direction", Draft: model.NovelPlanDraft{Title: "Other", Fields: map[string]string{"premise": "Other"}}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.GenerateNovelPlan("novel-user", project.ID, other.ID, input); err == nil {
		t.Fatal("foreign node source accepted")
	}
	var count int64
	if err := db.Model(&model.Task{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("preview or rejection created tasks: %d %v", count, err)
	}
	result, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	child := result.Candidate
	if child.ID == source.ID || child.TaskID == source.TaskID || !slices.Equal(child.Scope, source.Scope) || !maps.Equal(child.Fields, source.Fields) || child.Refinement == nil {
		t.Fatal("refinement did not create an independent scoped candidate")
	}
	snapshot := child.Refinement
	if snapshot.SourceCandidateID != source.ID || snapshot.SourceRevision != source.Revision || snapshot.BaseRevision != node.Revision || snapshot.Title != source.Title || snapshot.ModelLabel != source.ModelLabel || !snapshot.CreatedAt.Equal(source.CreatedAt) || snapshot.Instruction != "强化危机但保留主题" || len(snapshot.ContentHash) != 64 {
		t.Fatalf("source snapshot mismatch: %#v", snapshot)
	}
	encoded, _ := json.Marshal(snapshot)
	if strings.Contains(string(encoded), "ancestor-not-copied") || strings.Contains(string(encoded), "novel-draft-secret") {
		t.Fatal("snapshot copied ancestry or credentials")
	}
	stored, err := svc.repo.NovelPlanCandidate(project.ID, node.ID, source.ID)
	if err != nil || novelReferenceHash(stored) != before {
		t.Fatal("refinement modified the source candidate", err)
	}
	changed := maps.Clone(source.Fields)
	changed["premise"] = "PARENT_EDITED_LATER"
	parent, err := svc.SaveNovelPlanCandidate("novel-user", project.ID, node.ID, source.ID, SaveNovelPlanCandidateRequest{Revision: source.Revision, Title: source.Title, Fields: changed})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.DiscardNovelPlanCandidate("novel-user", project.ID, node.ID, parent.ID, NovelRevisionRequest{Revision: parent.Revision}); err != nil {
		t.Fatal(err)
	}
	replay, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, input)
	if err != nil || replay.Candidate.ID != child.ID || replay.Task.ID != result.Task.ID {
		t.Fatal("old nil-scope request did not replay after parent edit/discard", err)
	}
	changedRequest := input
	changedRequest.RefinementInstruction = "different instruction"
	if _, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, changedRequest); err == nil {
		t.Fatal("same id accepted different refinement")
	}
	changedRequest = input
	changedRequest.RequestID = "new-stale-request"
	if _, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, changedRequest); err == nil {
		t.Fatal("new request accepted stale parent")
	}
	output, _ := json.Marshal(map[string]string{"text": `{"title":"Ignored partial title","fields":{"premise":"REFINED_OUTPUT"}}`})
	if err := db.Model(&model.Task{}).Where("id = ?", result.Task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(output)}).Error; err != nil {
		t.Fatal(err)
	}
	completed, err := svc.repo.Task(result.Task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.HandleTaskCompletion(*completed); err != nil {
		t.Fatal(err)
	}
	child, err = svc.repo.NovelPlanCandidate(project.ID, node.ID, child.ID)
	if err != nil {
		t.Fatal(err)
	}
	if child.Status != "ready" || child.Title != source.Title || child.Fields["theme"] != "Keep theme" || child.Fields["premise"] != "REFINED_OUTPUT" || novelReferenceHash(child.Refinement) != novelReferenceHash(snapshot) {
		t.Fatal("completion lost scope or source snapshot")
	}
	unchangedNode, err := svc.repo.NovelPlanNode(project.ID, node.ID)
	if err != nil || unchangedNode.Revision != node.Revision || unchangedNode.Draft.Fields["premise"] != "DRAFT_ONLY" {
		t.Fatal("generation wrote the planning draft", err)
	}
	adoption, err := svc.AdoptNovelPlanCandidate("novel-user", project.ID, node.ID, child.ID, AdoptNovelPlanCandidateRequest{Revision: child.Revision, NodeRevision: node.Revision})
	if err != nil || adoption.Node.Draft.Fields["premise"] != "REFINED_OUTPUT" || adoption.Node.Confirmed != nil {
		t.Fatal("refinement adoption failed or auto-confirmed", err)
	}
	if err := db.Model(&model.Task{}).Count(&count).Error; err != nil || count != 2 {
		t.Fatalf("replay duplicated task: %d %v", count, err)
	}
}

func TestNovelPlanningRefinementRequiresOriginalReferences(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	upstream, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "world", Draft: model.NovelPlanDraft{Title: "World", Fields: map[string]string{"rules": "Original rules"}}})
	if err != nil {
		t.Fatal(err)
	}
	node, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "character", Draft: model.NovelPlanDraft{Title: "Hero", Fields: map[string]string{"goal": "Original goal"}, ReferenceIDs: []string{upstream.ID}}})
	if err != nil {
		t.Fatal(err)
	}
	task := seedNovelReviewTask(t, db, project.ID, model.TaskStatusSucceeded, time.Now().UTC())
	source := &model.NovelPlanCandidate{ID: newID(), ProjectID: project.ID, NodeID: node.ID, TaskID: task.ID, RequestID: "source-with-draft-ref", RequestHash: "source", BaseRevision: node.Revision, Revision: 1, Title: node.Draft.Title, Fields: maps.Clone(node.Draft.Fields), Scope: []string{"goal"}, UpstreamRefs: []model.NovelPlanReference{{NodeID: upstream.ID, Revision: upstream.Revision, Source: "draft"}}, Status: "ready"}
	if err := db.Create(source).Error; err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelPlanRequest{Revision: node.Revision, RequestID: "refine-source-refs", Config: req.Config, SourceCandidate: &NovelPlanCandidateRef{ID: source.ID, Revision: source.Revision}, RefinementInstruction: "Refine the goal", UseDraftRefs: []model.NovelPlanDraftRef{{ID: upstream.ID, Revision: upstream.Revision}}}
	if _, err := svc.PreviewNovelPlan("novel-user", project.ID, node.ID, input); err != nil {
		t.Fatal(err)
	}
	upstream, err = svc.ConfirmNovelPlanNode("novel-user", project.ID, upstream.ID, ConfirmNovelPlanNodeRequest{Revision: upstream.Revision})
	if err != nil {
		t.Fatal(err)
	}
	withoutPermission := input
	withoutPermission.UseDraftRefs = nil
	if _, err := svc.PreviewNovelPlan("novel-user", project.ID, node.ID, withoutPermission); err == nil {
		t.Fatal("silently changed source draft reference to confirmed")
	}
	if _, err := svc.PreviewNovelPlan("novel-user", project.ID, node.ID, input); err != nil {
		t.Fatal("exact draft permission rejected after same-version confirmation", err)
	}
	changed := upstream.Draft
	changed.Fields = map[string]string{"rules": "Changed rules"}
	upstream, err = svc.SaveNovelPlanNode("novel-user", project.ID, upstream.ID, SaveNovelPlanNodeRequest{Revision: upstream.Revision, Draft: changed})
	if err != nil {
		t.Fatal(err)
	}
	input.UseDraftRefs = []model.NovelPlanDraftRef{{ID: upstream.ID, Revision: upstream.Revision}}
	if _, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, input); err == nil {
		t.Fatal("accepted upgraded parent reference instead of frozen source")
	}
	var count int64
	if err := db.Model(&model.Task{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("invalid source reference created task: %d %v", count, err)
	}
}

func TestNovelPlanningRefinementRechecksBeforeAdmission(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	node, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "direction", Draft: model.NovelPlanDraft{Title: "Original", Fields: map[string]string{"premise": "Original"}}})
	if err != nil {
		t.Fatal(err)
	}
	task := seedNovelReviewTask(t, db, project.ID, model.TaskStatusSucceeded, time.Now().UTC())
	source := &model.NovelPlanCandidate{ID: newID(), ProjectID: project.ID, NodeID: node.ID, TaskID: task.ID, RequestID: "source-before-race", RequestHash: "source", BaseRevision: node.Revision, Revision: 1, Title: node.Draft.Title, Fields: maps.Clone(node.Draft.Fields), Status: "ready"}
	if err := db.Create(source).Error; err != nil {
		t.Fatal(err)
	}
	mutated := false
	callback := "test:novel_refinement_source_change"
	if err := db.Callback().Query().After("gorm:query").Register(callback, func(tx *gorm.DB) {
		candidate, ok := tx.Statement.Dest.(*model.NovelPlanCandidate)
		if !ok || candidate.ID != source.ID || mutated {
			return
		}
		mutated = true
		if err := db.Model(&model.NovelPlanCandidate{}).Where("id = ?", source.ID).UpdateColumn("revision", source.Revision+1).Error; err != nil {
			_ = tx.AddError(err)
		}
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Callback().Query().Remove(callback) })
	input := GenerateNovelPlanRequest{Revision: node.Revision, RequestID: "refinement-race", Config: req.Config, SourceCandidate: &NovelPlanCandidateRef{ID: source.ID, Revision: source.Revision}, RefinementInstruction: "Refine"}
	if _, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, input); err == nil || !mutated {
		t.Fatal("source changed after preparation was not rejected", err)
	}
	for _, table := range []any{&model.Task{}, &model.NovelPlanCandidate{}} {
		var count int64
		if err := db.Model(table).Count(&count).Error; err != nil || count != 1 {
			t.Fatalf("failed admission persisted %T: %d %v", table, count, err)
		}
	}
}

func TestNovelPlanningOneRunInstructionAndReferencesPreserveDraft(t *testing.T) {
	svc, db, request := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", request)
	if err != nil {
		t.Fatal(err)
	}
	book := &model.NovelReferenceBook{ID: newID(), ProjectID: project.ID, RequestID: newID(), RequestHash: "reference", Title: "Reference", Revision: 1}
	if err := db.Create(book).Error; err != nil {
		t.Fatal(err)
	}
	addStyle := func(label string) model.NovelReferenceRef {
		t.Helper()
		entry := &model.NovelReferenceEntry{ID: newID(), ProjectID: project.ID, BookID: book.ID, RunID: newID(), TaskID: newID(), Kind: "style", Title: label, Fields: map[string]string{}, Revision: 1, ReviewedRevision: 1, Status: "ready"}
		for _, field := range novelReferenceSchema("style").Fields {
			entry.Fields[field.Key] = label
		}
		if err := db.Create(entry).Error; err != nil {
			t.Fatal(err)
		}
		return model.NovelReferenceRef{EntryID: entry.ID, Revision: 1, Mode: "style"}
	}
	savedRef, selectedRef := addStyle("SAVED_STYLE"), addStyle("ONE_RUN_STYLE")
	node, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "direction", Draft: model.NovelPlanDraft{Title: "Direction", Instruction: "SAVED_GUIDANCE", Fields: map[string]string{"premise": "Original"}, ReferenceRefs: []model.NovelReferenceRef{savedRef}}})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelPlanRequest{Revision: node.Revision, RequestID: "one-run-plan", Config: request.Config, MaxOutputTokens: 512}
	preview, err := svc.PreviewNovelPlan("novel-user", project.ID, node.ID, input)
	if err != nil || !strings.Contains(preview.Prompt, "SAVED_STYLE") {
		t.Fatal("omitted reference selection did not use saved references", err)
	}
	empty := []model.NovelReferenceRef{}
	input.ReferenceRefs = &empty
	preview, err = svc.PreviewNovelPlan("novel-user", project.ID, node.ID, input)
	if err != nil || strings.Contains(preview.Prompt, "SAVED_STYLE") || len(preview.References) != 0 {
		t.Fatal("explicit empty selection inherited saved references", err)
	}
	selected := []model.NovelReferenceRef{selectedRef}
	input.ReferenceRefs, input.Instruction = &selected, "ONE_RUN_GUIDANCE"
	preview, err = svc.PreviewNovelPlan("novel-user", project.ID, node.ID, input)
	if err != nil || !strings.Contains(preview.Prompt, "ONE_RUN_STYLE") || strings.Contains(preview.Prompt, "SAVED_STYLE") || !strings.Contains(preview.Prompt, input.Instruction) || !strings.Contains(preview.Prompt, "SAVED_GUIDANCE") {
		t.Fatal("preview did not preserve saved guidance and isolate this run's selection", err)
	}
	tooLong := input
	tooLong.Instruction = strings.Repeat("字", 4001)
	if _, err := svc.PreviewNovelPlan("novel-user", project.ID, node.ID, tooLong); err == nil {
		t.Fatal("accepted an instruction over 4000 characters")
	}
	var count int64
	if err := db.Model(&model.Task{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("planning previews wrote tasks", count, err)
	}
	response, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Candidate.ReferenceSources) != 1 || response.Candidate.ReferenceSources[0].EntryID != selectedRef.EntryID {
		t.Fatal("candidate did not freeze the explicitly selected reference")
	}
	replayed, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, input)
	if err != nil || replayed.Task.ID != response.Task.ID {
		t.Fatal("matching planning request was not replayed", err)
	}
	changed := input
	changed.Instruction = "OTHER_GUIDANCE"
	if _, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, changed); err == nil {
		t.Fatal("request replay ignored changed instruction")
	}
	changed = input
	changed.ReferenceRefs = nil
	if _, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, changed); err == nil {
		t.Fatal("request replay ignored changed references")
	}
	stored, err := svc.repo.NovelPlanNode(project.ID, node.ID)
	if err != nil || stored.Revision != node.Revision || stored.Draft.Instruction != "SAVED_GUIDANCE" || !slices.Equal(stored.Draft.ReferenceRefs, []model.NovelReferenceRef{savedRef}) {
		t.Fatal("one-run inputs changed the saved planning draft", err)
	}
	if err := validateNovelPlanAdmission(svc.repo, "novel-user", project.ID, node.ID, changed, response.Candidate); err == nil || !strings.Contains(err.Error(), "拆书参考内容") {
		t.Fatal("admission did not compare the selected reference snapshot", err)
	}
	if err := db.Model(&model.NovelPlanCandidate{}).Where("id = ?", response.Candidate.ID).Update("status", "ready").Error; err != nil {
		t.Fatal(err)
	}
	refine := input
	refine.SourceCandidate = &NovelPlanCandidateRef{ID: response.Candidate.ID, Revision: response.Candidate.Revision}
	refine.RefinementInstruction = "Refine this candidate"
	if _, err := svc.PreviewNovelPlan("novel-user", project.ID, node.ID, refine); err != nil {
		t.Fatal("refinement rejected the original explicit references", err)
	}
	refine.ReferenceRefs = nil
	if _, err := svc.PreviewNovelPlan("novel-user", project.ID, node.ID, refine); err == nil {
		t.Fatal("refinement silently switched to the draft references")
	}
}

func TestNovelPlanningGenerationScopeIdempotencyAndCompletion(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	node, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "direction", Draft: model.NovelPlanDraft{Title: "Original", Fields: map[string]string{"premise": "Old premise", "theme": "Keep theme"}}})
	if err != nil {
		t.Fatal(err)
	}
	node, err = svc.ConfirmNovelPlanNode("novel-user", project.ID, node.ID, ConfirmNovelPlanNodeRequest{Revision: node.Revision})
	if err != nil {
		t.Fatal(err)
	}
	generate := GenerateNovelPlanRequest{Revision: node.Revision, RequestID: "planning-one", Model: &req.Settings.Model, Config: req.Config, Scope: []string{"premise"}, MaxOutputTokens: 1024}
	preview, err := svc.PreviewNovelPlan("novel-user", project.ID, node.ID, generate)
	if err != nil {
		t.Fatal(err)
	}
	if preview.BudgetSupported || !strings.Contains(preview.Prompt, "premise") || !strings.Contains(preview.Prompt, novelLanguageName(req.Settings.Language)) {
		t.Fatal("planning preview mismatch")
	}
	var count int64
	db.Model(&model.Task{}).Count(&count)
	if count != 0 {
		t.Fatal("preview created a task")
	}
	badBudget := generate
	badBudget.BudgetMicrocredits = 1
	if _, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, badBudget); err == nil {
		t.Fatal("personal budget silently ignored")
	}
	response, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, generate)
	if err != nil {
		t.Fatal(err)
	}
	replayed, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, generate)
	if err != nil || replayed.Task.ID != response.Task.ID {
		t.Fatal("generation replay created duplicate")
	}
	changedReq := generate
	changedReq.Scope = nil
	if _, err := svc.GenerateNovelPlan("novel-user", project.ID, node.ID, changedReq); err == nil {
		t.Fatal("same request id accepted different body")
	}
	if err := svc.DeleteNovelProject("novel-user", project.ID); err == nil {
		t.Fatal("deleted project with active planning task")
	}
	task, err := svc.repo.Task(response.Task.ID)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := svc.decryptTaskInputJSON(task.InputJSON)
	if err != nil {
		t.Fatal(err)
	}
	var input canvasGenerationInput
	if err := json.Unmarshal([]byte(raw), &input); err != nil {
		t.Fatal(err)
	}
	if input.TextOptions.MaxOutputTokens != 1024 || metadataString(input.Metadata, "source") != "novel_planning" {
		t.Fatal("planning task did not reuse text limits")
	}
	forged := CreateTaskRequest{Type: "canvas_text", Prompt: "forged", Input: map[string]any{"mode": "text", "metadata": map[string]any{"source": "novel_planning"}}}
	if _, err := svc.CreateTask("novel-user", forged); err == nil {
		t.Fatal("public task forged planning source")
	}
	finish := func(text string) {
		t.Helper()
		encoded, _ := json.Marshal(map[string]string{"text": text})
		if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(encoded)}).Error; err != nil {
			t.Fatal(err)
		}
		task.Status, task.ResultJSON = model.TaskStatusSucceeded, string(encoded)
		if err := svc.HandleTaskCompletion(*task); err != nil {
			t.Fatal(err)
		}
	}
	finish(`{"title":"Should not replace title","fields":{"premise":"New premise"}}`)
	workspace, err := svc.NovelPlanWorkspace("novel-user", project.ID, node.ID)
	if err != nil {
		t.Fatal(err)
	}
	candidate := workspace.Candidates[0]
	if candidate.Status != "ready" || candidate.Title != "Original" || candidate.Fields["theme"] != "Keep theme" || candidate.Fields["premise"] != "New premise" {
		t.Fatalf("scope merge incorrect %#v", candidate)
	}
	finish(`{"title":"Again","fields":{"premise":"Duplicate callback"}}`)
	badFields := maps.Clone(candidate.Fields)
	badFields["theme"] = "Forbidden edit"
	if _, err := svc.SaveNovelPlanCandidate("novel-user", project.ID, node.ID, candidate.ID, SaveNovelPlanCandidateRequest{Revision: candidate.Revision, Title: candidate.Title, Fields: badFields}); err == nil {
		t.Fatal("scope widened through candidate editing")
	}
	adoption, err := svc.AdoptNovelPlanCandidate("novel-user", project.ID, node.ID, candidate.ID, AdoptNovelPlanCandidateRequest{Revision: candidate.Revision, NodeRevision: node.Revision})
	if err != nil {
		t.Fatal(err)
	}
	if adoption.Node.Draft.Fields["premise"] != "New premise" || adoption.Node.Confirmed.Fields["premise"] != "Old premise" || adoption.Node.ConfirmedRevision == adoption.Node.Revision {
		t.Fatal("adoption auto-confirmed or duplicate callback overwrote")
	}
	generate.Revision, generate.RequestID = adoption.Node.Revision, "planning-invalid"
	response, err = svc.GenerateNovelPlan("novel-user", project.ID, node.ID, generate)
	if err != nil {
		t.Fatal(err)
	}
	task, err = svc.repo.Task(response.Task.ID)
	if err != nil {
		t.Fatal(err)
	}
	finish(`{"title":"Bad","fields":{"premise":"change","theme":"not allowed"},"parentId":"forged"}`)
	workspace, err = svc.NovelPlanWorkspace("novel-user", project.ID, node.ID)
	if err != nil {
		t.Fatal(err)
	}
	candidate = workspace.Candidates[0]
	if candidate.Status != "invalid" || candidate.Fields["premise"] != "New premise" {
		t.Fatal("invalid output entered plan")
	}
	fixed := maps.Clone(candidate.Fields)
	fixed["premise"] = "Manual repair"
	repaired, err := svc.SaveNovelPlanCandidate("novel-user", project.ID, node.ID, candidate.ID, SaveNovelPlanCandidateRequest{Revision: candidate.Revision, Title: candidate.Title, Fields: fixed})
	if err != nil || repaired.Status != "ready" {
		t.Fatal("invalid candidate cannot be repaired")
	}
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetryTask("novel-user", task.ID); err == nil {
		t.Fatal("general retry bypassed planning admission")
	}
	generate.RequestID = "cancelled-planning"
	response, err = svc.GenerateNovelPlan("novel-user", project.ID, node.ID, generate)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CancelTask(context.Background(), "novel-user", response.Task.ID); err != nil {
		t.Fatal(err)
	}
	cancelled, err := svc.repo.Task(response.Task.ID)
	if err != nil {
		t.Fatal(err)
	}
	late := *cancelled
	late.Status = model.TaskStatusSucceeded
	if err := svc.OnNovelPlanComplete(late, `{"title":"late","fields":{"premise":"late"}}`); err != nil {
		t.Fatal(err)
	}
	pending, err := svc.repo.NovelPlanCandidate(project.ID, node.ID, response.Candidate.ID)
	if err != nil || pending.Status != "generating" {
		t.Fatal("late completion revived a cancelled planning task")
	}
	generate.RequestID = "after-cancel"
	response, err = svc.GenerateNovelPlan("novel-user", project.ID, node.ID, generate)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CancelTask(context.Background(), "novel-user", response.Task.ID); err != nil {
		t.Fatal(err)
	}
	if err := svc.DeleteNovelProject("novel-user", project.ID); err != nil {
		t.Fatal(err)
	}
	for _, table := range []any{&model.NovelPlanNode{}, &model.NovelPlanCandidate{}, &model.NovelPlanVersion{}} {
		var remaining int64
		if err := db.Model(table).Where("project_id = ?", project.ID).Count(&remaining).Error; err != nil || remaining != 0 {
			t.Fatalf("deletion left %T rows: %d %v", table, remaining, err)
		}
	}
}

func TestNovelPlanningExplicitStaleDraftCanBeAdopted(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	create := func(kind, title, key string, refs []string) *model.NovelPlanNode {
		t.Helper()
		node, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: kind, Draft: model.NovelPlanDraft{Title: title, Fields: map[string]string{key: "Original"}, ReferenceIDs: refs}})
		if err != nil {
			t.Fatal(err)
		}
		node, err = svc.ConfirmNovelPlanNode("novel-user", project.ID, node.ID, ConfirmNovelPlanNodeRequest{Revision: node.Revision})
		if err != nil {
			t.Fatal(err)
		}
		return node
	}
	b := create("world", "World", "rules", nil)
	a := create("character", "Hero", "goal", []string{b.ID})
	c := create("chapter", "Chapter", "events", []string{a.ID})
	changed := b.Draft
	changed.Fields = map[string]string{"rules": "Revised world"}
	b, err = svc.SaveNovelPlanNode("novel-user", project.ID, b.ID, SaveNovelPlanNodeRequest{Revision: b.Revision, Draft: changed})
	if err != nil {
		t.Fatal(err)
	}
	b, err = svc.ConfirmNovelPlanNode("novel-user", project.ID, b.ID, ConfirmNovelPlanNodeRequest{Revision: b.Revision})
	if err != nil {
		t.Fatal(err)
	}
	request := GenerateNovelPlanRequest{Revision: c.Revision, RequestID: "stale-explicit", Model: &req.Settings.Model, Config: req.Config, Scope: []string{"events"}}
	if _, err := svc.GenerateNovelPlan("novel-user", project.ID, c.ID, request); err == nil {
		t.Fatal("stale reference accepted without permission")
	}
	request.UseDraftRefs = []model.NovelPlanDraftRef{{ID: a.ID, Revision: a.Revision + 1}}
	if _, err := svc.GenerateNovelPlan("novel-user", project.ID, c.ID, request); err == nil {
		t.Fatal("wrong revision permission accepted")
	}
	request.UseDraftRefs = []model.NovelPlanDraftRef{{ID: a.ID, Revision: a.Revision}}
	response, err := svc.GenerateNovelPlan("novel-user", project.ID, c.ID, request)
	if err != nil {
		t.Fatal(err)
	}
	complete := func(response *NovelPlanGenerationResponse) *model.NovelPlanCandidate {
		t.Helper()
		task, err := svc.repo.Task(response.Task.ID)
		if err != nil {
			t.Fatal(err)
		}
		encoded, _ := json.Marshal(map[string]string{"text": `{"title":"ignored","fields":{"events":"New scene"}}`})
		task.Status, task.ResultJSON = model.TaskStatusSucceeded, string(encoded)
		if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"status": task.Status, "result_json": task.ResultJSON}).Error; err != nil {
			t.Fatal(err)
		}
		if err := svc.HandleTaskCompletion(*task); err != nil {
			t.Fatal(err)
		}
		candidate, err := svc.repo.NovelPlanCandidate(project.ID, c.ID, response.Candidate.ID)
		if err != nil {
			t.Fatal(err)
		}
		return candidate
	}
	candidate := complete(response)
	adopted, err := svc.AdoptNovelPlanCandidate("novel-user", project.ID, c.ID, candidate.ID, AdoptNovelPlanCandidateRequest{Revision: candidate.Revision, NodeRevision: c.Revision})
	if err != nil {
		t.Fatalf("explicit stale draft could generate but not adopt: %v", err)
	}
	request.Revision, request.RequestID = adopted.Node.Revision, "stale-after-generation"
	response, err = svc.GenerateNovelPlan("novel-user", project.ID, c.ID, request)
	if err != nil {
		t.Fatal(err)
	}
	candidate = complete(response)
	changed = b.Draft
	changed.Fields = map[string]string{"rules": "Changed after generation"}
	if _, err := svc.SaveNovelPlanNode("novel-user", project.ID, b.ID, SaveNovelPlanNodeRequest{Revision: b.Revision, Draft: changed}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.AdoptNovelPlanCandidate("novel-user", project.ID, c.ID, candidate.ID, AdoptNovelPlanCandidateRequest{Revision: candidate.Revision, NodeRevision: adopted.Node.Revision}); err == nil {
		t.Fatal("post-generation dependency edit accepted")
	}
}

func TestNovelGenerationKeepsModelConfigAcrossChapters(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	for _, scenario := range []struct {
		name, mode string
		system     bool
	}{
		{name: "personal sequential", mode: "sequential"},
		{name: "system sequential", mode: "sequential", system: true},
		{name: "personal batch", mode: "batch"},
		{name: "system batch", mode: "batch", system: true},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			calls := 0
			upstreamModel := "novel-text"
			if scenario.system {
				upstreamModel = "provider-novel-alias"
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var request struct {
					Model string `json:"model"`
				}
				if err := json.NewDecoder(r.Body).Decode(&request); err != nil || request.Model != upstreamModel {
					t.Errorf("unexpected text model request: model=%q err=%v", request.Model, err)
				}
				if r.Header.Get("Authorization") != "Bearer novel-private-key" {
					t.Error("text request did not use the selected channel credential")
				}
				calls++
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"The story continues."}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`))
			}))
			defer server.Close()
			svc, db := newTimelineTaskTestService(t)
			svc.dataDir = channelTestDataDir(t)
			svc.coordinator = platform.NewCoordinatorWithRedis(nil, t.Name())
			ensureTestUsers(t, db, "novel-user")
			if err := db.Create(&model.SystemSetting{Key: featureAvailabilitySettingKey, ValueJSON: `{"novelEnabled":true,"customChannelsEnabled":true,"frontendModelsEnabled":false,"creditsEnabled":false}`}).Error; err != nil {
				t.Fatal(err)
			}
			choice := NovelModelChoice{ChannelID: "personal-channel", ModelKey: "novel-text"}
			config := map[string]any{"baseUrl": server.URL, "apiKey": "novel-private-key", "model": choice.ModelKey, "interfaceType": "chat-completion"}
			if scenario.system {
				choice.ChannelID = "system-channel"
				capability, _ := json.Marshal(DefaultModelCapabilityConfigForModel("chat-completion", choice.ModelKey))
				for _, row := range []any{
					&model.ModelChannel{ID: choice.ChannelID, Name: "Novel", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: server.URL, APIKey: "novel-private-key", APIFormat: "openai"},
					&model.ChannelModel{ID: "novel-channel-model", ChannelID: choice.ChannelID, ModelKey: choice.ModelKey, ProviderModelKey: upstreamModel, Capability: "text", Protocol: "chat-completion", Enabled: true, PriceConfigured: true, BillingMode: "fixed_request", CapabilityConfigJSON: string(capability)},
					&model.ChannelModelPriceTier{ID: "novel-price", ChannelModelID: "novel-channel-model", SelectorKey: `{}`, SelectorJSON: `{}`, BillingMode: "fixed_request", Enabled: true, PriceConfigured: true},
				} {
					if err := db.Create(row).Error; err != nil {
						t.Fatal(err)
					}
				}
				config = map[string]any{"channelId": choice.ChannelID, "model": choice.ModelKey}
			}
			project, err := svc.CreateNovelProject("novel-user", CreateNovelRequest{
				Name: "A story", Start: true, Config: config,
				Settings: NovelSettings{Language: "en-US", Model: choice, ChapterCount: 2, WordsPerChapter: 1000, GenerationMode: scenario.mode},
			})
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(project.SettingsJSON, "novel-private-key") || strings.Contains(project.SettingsJSON, server.URL) {
				t.Fatal("novel settings persisted provider credentials")
			}
			for number := 1; number <= 2; number++ {
				chapter, err := svc.repo.GetNovelChapter(project.ID, number)
				if err == nil && number == 2 && scenario.mode == "sequential" {
					if chapter.TaskID != "" {
						t.Fatal("completion automatically started the next chapter")
					}
					generation, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: newID(), Config: config})
					if err != nil {
						t.Fatal(err)
					}
					chapter.TaskID = generation.Task.ID
				}
				if err != nil || chapter.TaskID == "" {
					t.Fatalf("chapter %d has no task: %v", number, err)
				}
				task, err := svc.repo.TaskForUser("novel-user", chapter.TaskID)
				if err != nil {
					t.Fatal(err)
				}
				if task.Type != "canvas_text" || strings.Contains(task.InputJSON, "novel-private-key") {
					t.Fatal("novel task used the wrong execution type or persisted a plaintext credential")
				}
				if !strings.Contains(task.Prompt, "英语（English）") {
					t.Fatal("output language missing from chapter prompt")
				}
				result, _, err := svc.processTask(context.Background(), *task)
				if err != nil {
					t.Fatal(err)
				}
				encoded, _ := json.Marshal(result)
				if err := svc.saveTaskCompletionWithinStorageQuota(task, encoded, nil, false); err != nil {
					t.Fatal(err)
				}
				public := taskForOutput(*task)
				if strings.Contains(task.InputJSON, "novel-private-key") || strings.Contains(public.InputJSON, "config") {
					t.Fatal("completed task leaked provider configuration")
				}
				if err := svc.HandleTaskCompletion(*task); err != nil {
					t.Fatal(err)
				}
				workspace, err := svc.NovelChapterWorkspace("novel-user", project.ID, chapter.ID)
				if err != nil || workspace.Chapter.Content != "" || len(workspace.Candidates) != 1 || workspace.Candidates[0].Status != "ready" || workspace.Candidates[0].Content != "The story continues." {
					t.Fatalf("completion must remain an unadopted candidate: %#v, %v", workspace, err)
				}
			}
			stored, err := svc.repo.GetNovelProject("novel-user", project.ID)
			if err != nil || stored.Status != "writing" {
				t.Fatalf("unadopted candidates must keep the project in writing: %v", err)
			}
			if calls != 2 {
				t.Fatalf("provider calls=%d, want 2", calls)
			}
			if err := svc.RegenerateNovelChapter("novel-user", project.ID, 1, 0, nil); err != nil {
				t.Fatal(err)
			}
			chapter, _ := svc.repo.GetNovelChapter(project.ID, 1)
			task, err := svc.repo.TaskForUser("novel-user", chapter.TaskID)
			if err != nil {
				t.Fatal(err)
			}
			if _, _, err := svc.processTask(context.Background(), *task); err != nil {
				t.Fatal(err)
			}
			if calls != 3 {
				t.Fatalf("regeneration provider calls=%d, want 3", calls)
			}
		})
	}
}

func TestNovelCreationRejectsInvalidInputsBeforeWriting(t *testing.T) {
	svc, db := newTimelineTaskTestService(t)
	if err := db.Create(&model.SystemSetting{Key: featureAvailabilitySettingKey, ValueJSON: `{"novelEnabled":true}`}).Error; err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{"model", "language", "skill"} {
		req := CreateNovelRequest{Name: "Invalid novel", Start: true, Settings: NovelSettings{ChapterCount: 1, WordsPerChapter: 1000, GenerationMode: "sequential"}}
		if invalid == "language" {
			req.Settings.Language = "unsupported"
		}
		if invalid == "skill" {
			req.Settings.WritingSkill = &NovelSkillRef{}
		}
		if _, err := svc.CreateNovelProject("novel-user", req); err == nil {
			t.Fatalf("accepted invalid %s", invalid)
		}
	}
	for _, row := range []any{&model.NovelProject{}, &model.NovelChapter{}, &model.Task{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil {
			t.Fatal(err)
		}
		if count != 0 {
			t.Fatalf("invalid creation persisted %T records", row)
		}
	}
}

func TestNovelPromptRespectsOutputLanguageAndSkill(t *testing.T) {
	for _, language := range []string{"zh-CN", "en-US", "ja-JP", "ko-KR", "fr-FR", "de-DE"} {
		prompt := (&Service{}).buildNovelChapterPrompt(NovelSettings{Language: language, WordsPerChapter: 1000, StyleConfig: NovelStyleConfig{LanguageStyle: "literary", Perspective: "first"}}, 1, nil, "SKILL: preserve character motivation")
		if !strings.Contains(prompt, novelLanguageName(language)) || !strings.Contains(prompt, "SKILL: preserve character motivation") {
			t.Fatalf("language or selected skill missing for %s", language)
		}
		if language != "zh-CN" && strings.Contains(prompt, "文白结合") {
			t.Fatalf("Chinese-only style leaked into %s", language)
		}
	}
}

func newNovelDraftTestService(t *testing.T) (*Service, *gorm.DB, CreateNovelRequest) {
	t.Helper()
	svc, db := newTimelineTaskTestService(t)
	svc.dataDir = channelTestDataDir(t)
	svc.coordinator = platform.NewCoordinatorWithRedis(nil, t.Name())
	ensureTestUsers(t, db, "novel-user", "other-user")
	if err := db.Create(&model.SystemSetting{Key: featureAvailabilitySettingKey, ValueJSON: `{"novelEnabled":true,"customChannelsEnabled":true,"frontendModelsEnabled":false,"creditsEnabled":false}`}).Error; err != nil {
		t.Fatal(err)
	}
	return svc, db, CreateNovelRequest{
		Name: "Original draft", Genre: "Original genre", Synopsis: "Original synopsis",
		Settings: NovelSettings{Language: "zh-CN", ChapterCount: 2, WordsPerChapter: 1000, GenerationMode: "sequential", Model: NovelModelChoice{ChannelID: "personal-channel", ModelKey: "novel-text"}},
		Config:   map[string]any{"baseUrl": "https://example.com", "apiKey": "novel-draft-secret", "model": "novel-text", "interfaceType": "chat-completion"},
	}
}

func TestNovelSkillSizeDoesNotBlockWorkspaceSettings(t *testing.T) {
	for _, characters := range []int{14000, 50000} {
		t.Run(fmt.Sprint(characters), func(t *testing.T) {
			svc, db, req := newNovelDraftTestService(t)
			instruction := strings.Repeat("写", characters)
			skill, err := svc.CreateSkill("novel-user", SkillMutationRequest{SkillName: "长篇写作方法", Description: "小说技能长度验证", Instruction: instruction, Tag: "novel", IsPrivate: true})
			if err != nil {
				t.Fatal(err)
			}
			req.Settings.WritingSkill = &NovelSkillRef{SkillID: skill.SkillID}
			project, err := svc.CreateNovelProject("novel-user", req)
			if err != nil {
				t.Fatalf("skill length blocked workspace creation: %v", err)
			}
			chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "原稿内容。"})
			if err != nil {
				t.Fatal(err)
			}
			input := GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: newID(), Config: req.Config}
			preview, previewErr := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input)
			generation, generationErr := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, input)
			var expectedTasks int64
			if characters == 14000 {
				if previewErr != nil || preview == nil || !strings.Contains(preview.Prompt, instruction) || generationErr != nil || generation == nil {
					t.Fatalf("42KB skill failed or was truncated: preview=%v generation=%v", previewErr, generationErr)
				}
				expectedTasks = 1
				if _, err := svc.CancelTask(context.Background(), "novel-user", generation.Task.ID); err != nil {
					t.Fatal(err)
				}
			} else {
				for _, err := range []error{previewErr, generationErr} {
					if err == nil || !strings.Contains(err.Error(), "128000") {
						t.Fatalf("oversized skill was not rejected before generation: %v", err)
					}
				}
			}
			stored, _, err := svc.GetNovelProject("novel-user", project.ID)
			if err != nil {
				t.Fatalf("skill length blocked reopening workspace: %v", err)
			}
			_, err = svc.UpdateNovelSettings("novel-user", project.ID, UpdateNovelSettingsRequest{Name: req.Name, Genre: req.Genre, Synopsis: req.Synopsis, Settings: req.Settings, ExpectedUpdatedAt: stored.UpdatedAt})
			if err != nil {
				t.Fatalf("skill length blocked settings: %v", err)
			}
			if _, err := svc.NovelSkillPrompt("other-user", req.Settings.WritingSkill); err == nil {
				t.Fatal("private writing skill leaked to another user")
			}
			var taskCount int64
			if err := db.Model(&model.Task{}).Count(&taskCount).Error; err != nil || taskCount != expectedTasks {
				t.Fatalf("unexpected task admission: count=%d want=%d error=%v", taskCount, expectedTasks, err)
			}
		})
	}
}

func TestNovelInputAndOutputBudgetRejectsBeforeTaskAdmission(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	capability := DefaultModelCapabilityConfigForModel("chat-completion", "novel-text")
	capability.Text.ContextWindowTokens, capability.Text.MaxOutputTokens = 4096, 2048
	req.Config["capabilityConfig"] = capability
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: strings.Repeat("故事", 1500)})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: newID(), Config: req.Config, Operation: &model.NovelWritingOperation{Kind: "rewrite", ApplicationMode: "replace_chapter", Context: model.NovelWritingContext{CurrentChapter: true}}}
	_, previewErr := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input)
	_, generationErr := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, input)
	for _, err := range []error{previewErr, generationErr} {
		var appErr *AppError
		if !errors.As(err, &appErr) || appErr.Reason != "novel_context_limit_exceeded" {
			t.Fatalf("input and output context limit not checked: %v", err)
		}
	}
	for _, row := range []any{&model.Task{}, &model.NovelChapterCandidate{}, &model.BillingOrder{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("rejected context persisted %T count=%d error=%v", row, count, err)
		}
	}
}

func TestNovelDraftSavesAndStartsOriginalProject(t *testing.T) {
	for _, mode := range []string{"sequential", "batch"} {
		t.Run(mode, func(t *testing.T) {
			svc, db, req := newNovelDraftTestService(t)
			original, err := svc.CreateNovelProject("novel-user", req)
			if err != nil {
				t.Fatal(err)
			}
			req.Name, req.Genre, req.Synopsis = "Updated draft", "", "Updated synopsis"
			req.Settings.Language, req.Settings.GenerationMode = "en-US", mode
			updated, err := svc.SaveNovelDraft("novel-user", original.ID, req)
			if err != nil {
				t.Fatal(err)
			}
			if updated.ID != original.ID || !updated.CreatedAt.Equal(original.CreatedAt) || updated.Name != req.Name || updated.Genre != "" || updated.Synopsis != req.Synopsis || updated.Status != "draft" {
				t.Fatalf("draft identity or edited fields not preserved: %#v", updated)
			}
			var settings NovelSettings
			if err := json.Unmarshal([]byte(updated.SettingsJSON), &settings); err != nil || settings.Language != "en-US" || settings.GenerationMode != mode {
				t.Fatalf("settings not saved: %#v, %v", settings, err)
			}
			if strings.Contains(updated.SettingsJSON, "novel-draft-secret") {
				t.Fatal("draft settings contain credentials")
			}
			for _, invalid := range []string{"ownership", "language", "model", "feature"} {
				bad := req
				userID := "novel-user"
				switch invalid {
				case "ownership":
					userID = "other-user"
				case "language":
					bad.Settings.Language = "unsupported"
				case "model":
					bad.Start, bad.Settings.Model = true, NovelModelChoice{}
				case "feature":
					if err := db.Model(&model.SystemSetting{}).Where("key = ?", featureAvailabilitySettingKey).Update("value_json", `{"novelEnabled":false}`).Error; err != nil {
						t.Fatal(err)
					}
				}
				if _, err := svc.SaveNovelDraft(userID, original.ID, bad); err == nil {
					t.Fatalf("accepted invalid draft update: %s", invalid)
				}
				stored, err := svc.repo.GetNovelProject("novel-user", original.ID)
				if err != nil || stored.Name != updated.Name || stored.SettingsJSON != updated.SettingsJSON || stored.Status != "draft" {
					t.Fatalf("invalid %s changed draft: %#v, %v", invalid, stored, err)
				}
			}
			if err := db.Model(&model.SystemSetting{}).Where("key = ?", featureAvailabilitySettingKey).Update("value_json", `{"novelEnabled":true,"customChannelsEnabled":true,"frontendModelsEnabled":false,"creditsEnabled":false}`).Error; err != nil {
				t.Fatal(err)
			}
			req.Start = true
			started, err := svc.SaveNovelDraft("novel-user", original.ID, req)
			if err != nil || started.ID != original.ID || started.Status != "writing" {
				t.Fatalf("start original draft: %#v, %v", started, err)
			}
			for _, start := range []bool{true, false} {
				req.Start = start
				if _, err := svc.SaveNovelDraft("novel-user", original.ID, req); err == nil {
					t.Fatalf("accepted update after start, start=%v", start)
				}
			}
			chapters, err := svc.repo.ListNovelChapters(original.ID)
			if err != nil || len(chapters) != 2 {
				t.Fatalf("initial chapters: %#v, %v", chapters, err)
			}
			wantTasks := int64(1)
			if mode == "batch" {
				wantTasks = 2
			}
			for _, expected := range []struct {
				row   any
				count int64
			}{{&model.NovelProject{}, 1}, {&model.Task{}, wantTasks}} {
				var count int64
				if err := db.Model(expected.row).Count(&count).Error; err != nil || count != expected.count {
					t.Fatalf("%T count=%d, want %d: %v", expected.row, count, expected.count, err)
				}
			}
			for i, chapter := range chapters {
				if mode == "batch" || i == 0 {
					task, err := svc.repo.TaskForUser("novel-user", chapter.TaskID)
					if err != nil || task.ProjectID != original.ID || chapter.Status != "generating" || strings.Contains(task.InputJSON, "novel-draft-secret") {
						t.Fatalf("chapter task association or secret protection failed: %v", err)
					}
				} else if chapter.TaskID != "" || chapter.Status != "pending" {
					t.Fatalf("sequential chapter started early: %#v", chapter)
				}
			}
		})
	}
}

func TestNovelSettingsPreserveChaptersAndRejectStaleWrites(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Saved", Content: "Manuscript remains."})
	if err != nil {
		t.Fatal(err)
	}
	project, err = svc.repo.GetNovelProject("novel-user", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	input := UpdateNovelSettingsRequest{Name: "Updated work", Genre: "Mystery", Synopsis: "New synopsis", Settings: req.Settings, ExpectedUpdatedAt: project.UpdatedAt}
	input.Settings.Language = "en-US"
	clock := project.UpdatedAt
	db.NowFunc = func() time.Time { return clock }
	updated, err := svc.UpdateNovelSettings("novel-user", project.ID, input)
	if err != nil || updated.Name != input.Name || updated.Status != project.Status {
		t.Fatalf("settings update: %#v %v", updated, err)
	}
	if !updated.UpdatedAt.Equal(project.UpdatedAt.UTC().Truncate(time.Microsecond).Add(time.Microsecond)) {
		t.Fatalf("settings version did not advance within one clock tick: %v -> %v", project.UpdatedAt, updated.UpdatedAt)
	}
	stored, err := svc.repo.GetNovelChapterByID(project.ID, chapter.ID)
	if err != nil || stored.Revision != chapter.Revision || stored.Content != chapter.Content {
		t.Fatal("settings changed manuscript", err)
	}
	if _, err := svc.UpdateNovelSettings("novel-user", project.ID, input); err == nil {
		t.Fatal("stale settings overwritten")
	}
	input.ExpectedUpdatedAt = updated.UpdatedAt
	clock = clock.Add(-time.Hour)
	rolledBack, err := svc.UpdateNovelSettings("novel-user", project.ID, input)
	if err != nil || !rolledBack.UpdatedAt.Equal(updated.UpdatedAt.Add(time.Microsecond)) {
		t.Fatalf("clock rollback did not consume settings version: %#v %v", rolledBack, err)
	}
	input.ExpectedUpdatedAt = rolledBack.UpdatedAt
	if _, err := svc.UpdateNovelSettings("other-user", project.ID, input); err == nil {
		t.Fatal("foreign settings accepted")
	}
	var count int64
	if err := db.Model(&model.Task{}).Where("project_id = ?", project.ID).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("settings started generation", err)
	}
}

func TestNovelStoryInvalidItemPreservesCompleteExtraction(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "😀甲拿到了钥匙。"})
	if err != nil {
		t.Fatal(err)
	}
	generation, err := svc.GenerateNovelStoryAnalysis("novel-user", project.ID, chapter.ID, GenerateNovelStoryRequest{Revision: chapter.Revision, RequestID: newID(), Config: req.Config})
	if err != nil {
		t.Fatal(err)
	}
	items := make([]map[string]any, 21)
	for i := range items {
		category := "knowledge"
		if i%7 == 0 {
			category = "inference"
		}
		items[i] = map[string]any{"category": category, "basis": "fact", "title": fmt.Sprintf("记录 %d", i), "content": "甲持有钥匙。", "evidence": []map[string]string{{"quote": "甲拿到了钥匙。"}}}
	}
	output, _ := json.Marshal(map[string]any{"items": items})
	result, _ := json.Marshal(map[string]string{"text": string(output)})
	if err := db.Model(&model.Task{}).Where("id = ?", generation.Task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(result)}).Error; err != nil {
		t.Fatal(err)
	}
	view, err := svc.NovelStoryAnalysis("novel-user", project.ID, generation.Analysis.ID)
	if err != nil || view.Analysis.Status != "invalid" || len(view.Analysis.Items) != 21 {
		t.Fatalf("lost partially valid extraction: %#v %v", view, err)
	}
	if view.Analysis.Items[0].Category != "inference" || view.Analysis.Items[20].ID == "" || view.Analysis.Items[20].Evidence[0].From != 2 {
		t.Fatal("raw category, IDs or evidence lost")
	}
	if _, err := svc.ReviewNovelStoryAnalysis("novel-user", project.ID, generation.Analysis.ID, NovelRevisionRequest{Revision: view.Analysis.Revision}); err == nil {
		t.Fatal("invalid extraction was reviewed")
	}
	for i := range view.Analysis.Items {
		view.Analysis.Items[i].Category = "knowledge"
	}
	saved, err := svc.SaveNovelStoryAnalysis("novel-user", project.ID, generation.Analysis.ID, SaveNovelStoryAnalysisRequest{Revision: view.Analysis.Revision, Items: view.Analysis.Items})
	if err != nil || saved.Status != "ready" || len(saved.Items) != 21 {
		t.Fatal("corrected extraction not reusable", err)
	}
	if _, err := svc.ReviewNovelStoryAnalysis("novel-user", project.ID, saved.ID, NovelRevisionRequest{Revision: saved.Revision}); err != nil {
		t.Fatal(err)
	}
	var count int64
	if err := db.Model(&model.Task{}).Where("project_id = ?", project.ID).Count(&count).Error; err != nil || count != 1 {
		t.Fatal("correction submitted another paid task", err)
	}
}

func TestNovelDraftRejectsExistingGenerationRecords(t *testing.T) {
	for _, residual := range []string{"chapter", "task"} {
		t.Run(residual, func(t *testing.T) {
			svc, db, req := newNovelDraftTestService(t)
			original, err := svc.CreateNovelProject("novel-user", req)
			if err != nil {
				t.Fatal(err)
			}
			var row any = &model.NovelChapter{ID: "residual-chapter", ProjectID: original.ID, Number: 1, Status: "pending", Content: "Keep existing content"}
			if residual == "task" {
				row = &model.Task{ID: "residual-task", ProjectID: original.ID, UserID: "novel-user", Type: "canvas_text", Status: model.TaskStatusFailed}
			}
			if err := db.Create(row).Error; err != nil {
				t.Fatal(err)
			}
			req.Name = "Must not overwrite"
			for _, start := range []bool{false, true} {
				req.Start = start
				if _, err := svc.SaveNovelDraft("novel-user", original.ID, req); err == nil {
					t.Fatalf("accepted draft with existing %s, start=%v", residual, start)
				}
			}
			stored, err := svc.repo.GetNovelProject("novel-user", original.ID)
			if err != nil || stored.Name != original.Name || stored.SettingsJSON != original.SettingsJSON || stored.Status != "draft" {
				t.Fatalf("residual generation changed draft: %#v, %v", stored, err)
			}
			var count int64
			if err := db.Model(row).Count(&count).Error; err != nil || count != 1 {
				t.Fatalf("existing %s removed or duplicated: %d, %v", residual, count, err)
			}
		})
	}
}

func TestNovelDraftStartRollsBackBatch(t *testing.T) {
	for _, failure := range []string{"active limit", "credits"} {
		for _, existing := range []bool{true, false} {
			name := failure + "/new"
			if existing {
				name = failure + "/draft"
			}
			t.Run(name, func(t *testing.T) {
				svc, db, req := newNovelDraftTestService(t)
				if err := db.Model(&model.SystemSetting{}).Where("key = ?", featureAvailabilitySettingKey).Update("value_json", `{"novelEnabled":true,"frontendModelsEnabled":false,"creditsEnabled":true}`).Error; err != nil {
					t.Fatal(err)
				}
				capability, _ := json.Marshal(DefaultModelCapabilityConfigForModel("chat-completion", "novel-text"))
				for _, row := range []any{
					&model.ModelChannel{ID: "paid-channel", Name: "Paid", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: "https://example.com", APIKey: "novel-draft-secret", APIFormat: "openai"},
					&model.ChannelModel{ID: "paid-model", ChannelID: "paid-channel", ModelKey: "novel-text", Capability: "text", Protocol: "chat-completion", Enabled: true, PriceConfigured: true, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, CapabilityConfigJSON: string(capability)},
					&model.ChannelModelPriceTier{ID: "paid-tier", ChannelModelID: "paid-model", SelectorKey: `{}`, SelectorJSON: `{}`, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, Enabled: true, PriceConfigured: true},
					&model.CreditAccount{UserID: "novel-user", AvailableMicrocredits: 15},
				} {
					if err := db.Create(row).Error; err != nil {
						t.Fatal(err)
					}
				}
				if failure == "active limit" {
					policy := defaultRuntimePolicy()
					policy.Task.ActiveTaskLimit = 1
					encoded, _ := json.Marshal(policy)
					if err := db.Create(&model.SystemSetting{Key: runtimePolicySettingKey, ValueJSON: string(encoded)}).Error; err != nil {
						t.Fatal(err)
					}
				}
				req.Settings.Model.ChannelID = "paid-channel"
				req.Settings.GenerationMode = "batch"
				req.Config = map[string]any{"channelId": "paid-channel", "model": "novel-text"}
				var original *model.NovelProject
				if existing {
					var err error
					original, err = svc.CreateNovelProject("novel-user", req)
					if err != nil {
						t.Fatal(err)
					}
				}
				req.Start, req.Name, req.Settings.Language = true, "Must roll back", "en-US"
				var err error
				if existing {
					_, err = svc.SaveNovelDraft("novel-user", original.ID, req)
				} else {
					_, err = svc.CreateNovelProject("novel-user", req)
				}
				if err == nil {
					t.Fatal("batch unexpectedly succeeded")
				}
				wantError := "上限"
				if failure == "credits" {
					wantError = "积分不足"
				}
				if !strings.Contains(err.Error(), wantError) {
					t.Fatalf("unexpected start failure: %v", err)
				}
				for _, row := range []any{&model.NovelChapter{}, &model.Task{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}} {
					var count int64
					if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
						t.Fatalf("rollback left %T: %d, %v", row, count, err)
					}
				}
				account, err := svc.repo.CreditAccount("novel-user")
				if err != nil || account.AvailableMicrocredits != 15 || account.ReservedMicrocredits != 0 {
					t.Fatalf("credits not rolled back: %#v, %v", account, err)
				}
				var projectCount int64
				if err := db.Model(&model.NovelProject{}).Count(&projectCount).Error; err != nil {
					t.Fatal(err)
				}
				if existing {
					stored, err := svc.repo.GetNovelProject("novel-user", original.ID)
					if err != nil || projectCount != 1 || stored.Name != original.Name || stored.SettingsJSON != original.SettingsJSON || stored.Status != "draft" || !stored.UpdatedAt.Equal(original.UpdatedAt) {
						t.Fatalf("draft not restored: %#v, %v", stored, err)
					}
				} else if projectCount != 0 {
					t.Fatalf("failed create left %d projects", projectCount)
				}
			})
		}
	}
}

func TestNovelDraftConcurrentStartCreatesOneGeneration(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	original, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	// 两个 Service 不共享 storageMu，重复开始必须由数据库条件写拦住。
	other := &Service{repo: repository.New(db), dataDir: svc.dataDir, coordinator: svc.coordinator}
	if err := svc.protectTaskSecrets(map[string]any{"config": map[string]any{"apiKey": "warm-up"}}); err != nil {
		t.Fatal(err)
	}
	req.Start, req.Settings.GenerationMode = true, "batch"
	start := make(chan struct{})
	results := make(chan error, 2)
	var ready sync.WaitGroup
	ready.Add(2)
	for _, worker := range []*Service{svc, other} {
		go func(worker *Service) {
			ready.Done()
			<-start
			_, err := worker.SaveNovelDraft("novel-user", original.ID, req)
			results <- err
		}(worker)
	}
	ready.Wait()
	close(start)
	succeeded := 0
	for i := 0; i < 2; i++ {
		if err := <-results; err == nil {
			succeeded++
		}
	}
	if succeeded != 1 {
		t.Fatalf("concurrent successes=%d, want 1", succeeded)
	}
	for _, expected := range []struct {
		row   any
		count int64
	}{{&model.NovelProject{}, 1}, {&model.NovelChapter{}, 2}, {&model.Task{}, 2}} {
		var count int64
		if err := db.Model(expected.row).Count(&count).Error; err != nil || count != expected.count {
			t.Fatalf("%T count=%d, want %d: %v", expected.row, count, expected.count, err)
		}
	}
}

func TestNovelWorkspaceRevisionHistoryAndReordering(t *testing.T) {
	svc, _, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Original", Outline: "Original outline", Content: "初始正文"})
	if err != nil {
		t.Fatal(err)
	}
	if chapter.Revision != 1 || chapter.Number != 1 || chapter.WordCount != 4 {
		t.Fatalf("unexpected initial chapter: %#v", chapter)
	}
	edit := SaveNovelChapterRequest{Title: "Edited", Outline: "Edited outline", Content: "保存正文", Revision: chapter.Revision}
	saved, err := svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, edit)
	if err != nil || saved.Revision != 2 || saved.Content != edit.Content {
		t.Fatalf("save chapter: %#v %v", saved, err)
	}
	_, err = svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, edit)
	assertNovelWorkspaceError(t, err, 409)
	edit.Revision = 0
	_, err = svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, edit)
	assertNovelWorkspaceError(t, err, 400)
	workspace, err := svc.NovelChapterWorkspace("novel-user", project.ID, chapter.ID)
	if err != nil || len(workspace.Versions) != 1 || workspace.Versions[0].Content != chapter.Content || workspace.Versions[0].Outline != chapter.Outline || workspace.Versions[0].Revision != 1 {
		t.Fatalf("original manuscript not recoverable: %#v %v", workspace, err)
	}
	originalVersion := workspace.Versions[0]
	sibling, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Second"})
	if err != nil {
		t.Fatal(err)
	}
	second := 2
	edit.Revision, edit.Number = saved.Revision, &second
	reordered, err := svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, edit)
	if err != nil || reordered.Number != 2 || reordered.Revision != 3 {
		t.Fatalf("reorder: %#v %v", reordered, err)
	}
	other, err := svc.NovelChapterWorkspace("novel-user", project.ID, sibling.ID)
	if err != nil || other.Chapter.Number != 1 || other.Chapter.Revision != 2 {
		t.Fatalf("sibling order was not versioned: %#v %v", other, err)
	}
	_, err = svc.SaveNovelChapter("novel-user", project.ID, sibling.ID, SaveNovelChapterRequest{Revision: sibling.Revision, Content: "stale edit"})
	assertNovelWorkspaceError(t, err, 409)
	restored, err := svc.RestoreNovelChapterVersion("novel-user", project.ID, chapter.ID, originalVersion.ID, NovelRevisionRequest{Revision: reordered.Revision})
	if err != nil || restored.Revision != 4 || restored.Content != chapter.Content || restored.Outline != chapter.Outline || restored.Title != chapter.Title || restored.Number != 2 {
		t.Fatalf("restore must create a new version without restoring old ordering: %#v %v", restored, err)
	}
	_, err = svc.RestoreNovelChapterVersion("novel-user", project.ID, chapter.ID, originalVersion.ID, NovelRevisionRequest{Revision: reordered.Revision})
	assertNovelWorkspaceError(t, err, 409)
	_, err = svc.RestoreNovelChapterVersion("novel-user", project.ID, sibling.ID, originalVersion.ID, NovelRevisionRequest{Revision: other.Chapter.Revision})
	assertNovelWorkspaceError(t, err, 404)
	for _, readOrWrite := range []func() error{
		func() error { _, err := svc.NovelChapterWorkspace("other-user", project.ID, chapter.ID); return err },
		func() error {
			_, err := svc.CreateNovelChapter("other-user", project.ID, CreateNovelChapterRequest{})
			return err
		},
		func() error {
			_, err := svc.SaveNovelChapter("other-user", project.ID, chapter.ID, SaveNovelChapterRequest{Revision: restored.Revision})
			return err
		},
		func() error {
			_, err := svc.RestoreNovelChapterVersion("other-user", project.ID, chapter.ID, originalVersion.ID, NovelRevisionRequest{Revision: restored.Revision})
			return err
		},
	} {
		assertNovelWorkspaceError(t, readOrWrite(), 404)
	}
}

func assertNovelWorkspaceError(t *testing.T, err error, status int) {
	t.Helper()
	var appErr *AppError
	if !errors.As(err, &appErr) || appErr.Status != status {
		t.Fatalf("error=%v, want HTTP %d", err, status)
	}
	if status == 409 && appErr.Reason != "novel_revision_conflict" {
		t.Fatalf("unexpected conflict reason: %q", appErr.Reason)
	}
}

func TestNovelWritingSelectionsAndSummaryVersions(t *testing.T) {
	for _, selection := range []*model.NovelWritingSelection{
		{From: 1, To: 2, Text: ""}, {From: 2, To: 3, Text: ""}, {From: -1, To: 0}, {From: 0, To: 9}, {From: 3, To: 4, Text: "错"},
	} {
		if _, _, err := novelSelectionBytes("前😀后", selection); err == nil {
			t.Fatalf("accepted invalid UTF16 anchor: %#v", selection)
		}
	}
	for _, mode := range []string{"replace_selection", "insert", "append", "summary"} {
		t.Run(mode, func(t *testing.T) {
			svc, db, req := newNovelDraftTestService(t)
			project, err := svc.CreateNovelProject("novel-user", req)
			if err != nil {
				t.Fatal(err)
			}
			chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "前😀后"})
			if err != nil {
				t.Fatal(err)
			}
			op := &model.NovelWritingOperation{Kind: "rewrite", ApplicationMode: mode, Context: model.NovelWritingContext{CurrentChapter: true}, MaxOutputTokens: 512}
			want := "前😀后\n\n新"
			switch mode {
			case "replace_selection":
				op.Selection = &model.NovelWritingSelection{From: 1, To: 3, Text: "😀"}
				want = "前新后"
			case "insert":
				op.Kind = "complete"
				op.Selection = &model.NovelWritingSelection{From: 3, To: 3}
				want = "前😀新后"
			case "summary":
				op.Kind = "summarize"
				want = chapter.Content
			}
			input := GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: newID(), Config: req.Config, Operation: op}
			preview, err := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input)
			if err != nil || preview.BudgetSupported || preview.EstimatedMicrocredits != nil {
				t.Fatalf("preview: %#v, %v", preview, err)
			}
			var count int64
			if err := db.Model(&model.Task{}).Count(&count).Error; err != nil || count != 0 {
				t.Fatalf("preview created a task: %d %v", count, err)
			}
			generation, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, input)
			if err != nil {
				t.Fatal(err)
			}
			task, err := svc.repo.TaskForUser("novel-user", generation.Task.ID)
			if err != nil {
				t.Fatal(err)
			}
			if task.Prompt != preview.Prompt {
				t.Fatal("preview and submitted prompt differ")
			}
			var taskInput map[string]any
			if err := json.Unmarshal([]byte(task.InputJSON), &taskInput); err != nil {
				t.Fatal(err)
			}
			if maxOutputTokens(taskInput) != 512 {
				t.Fatalf("billing output estimate lost limit: %v", taskInput["maxOutputTokens"])
			}
			var providerInput canvasGenerationInput
			if err := json.Unmarshal([]byte(task.InputJSON), &providerInput); err != nil || providerInput.TextOptions.MaxOutputTokens != 512 {
				t.Fatalf("provider lost limit: %#v %v", providerInput.TextOptions, err)
			}
			replayed, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, input)
			if err != nil || replayed.Task.ID != task.ID {
				t.Fatalf("operation replay not idempotent: %v", err)
			}
			if err := svc.saveTaskCompletionWithinStorageQuota(task, []byte(`{"text":"新"}`), nil, false); err != nil {
				t.Fatal(err)
			}
			workspace, err := svc.NovelChapterWorkspace("novel-user", project.ID, chapter.ID)
			if err != nil {
				t.Fatal(err)
			}
			candidate := workspace.Candidates[0]
			if candidate.Operation == nil || candidate.Operation.ApplicationMode != mode {
				t.Fatalf("operation was not persisted: %#v", candidate)
			}
			adopted, err := svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, AdoptNovelCandidateRequest{Revision: candidate.Revision, ChapterRevision: chapter.Revision})
			if err != nil || adopted.Chapter.Content != want {
				t.Fatalf("incorrect placement: %#v, %v", adopted, err)
			}
			if mode == "summary" {
				if adopted.Chapter.Summary != "新" || adopted.Chapter.SummaryRevision != adopted.Chapter.Revision {
					t.Fatalf("summary source not current: %#v", adopted.Chapter)
				}
				titled, err := svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Title: "New title", Content: want, Revision: adopted.Chapter.Revision})
				if err != nil || titled.SummaryRevision != titled.Revision {
					t.Fatalf("title invalidated summary: %#v %v", titled, err)
				}
				edited, err := svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Content: "changed", Revision: titled.Revision})
				if err != nil || edited.SummaryRevision == edited.Revision {
					t.Fatalf("changed manuscript left summary fresh: %#v %v", edited, err)
				}
				manual := "人工摘要"
				saved, err := svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Content: edited.Content, Revision: edited.Revision, Summary: &manual})
				if err != nil || saved.Summary != manual || saved.SummaryRevision != saved.Revision {
					t.Fatalf("manual summary did not bind current revision: %#v %v", saved, err)
				}
			}
		})
	}
}

func TestNovelWritingOutputLimitReachesProvider(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	for _, modelLimit := range []int{0, 256, 65536, 262144} {
		t.Run(fmt.Sprint(modelLimit), func(t *testing.T) {
			expectedLimit := modelLimit
			if expectedLimit == 0 {
				expectedLimit = 16384
			}
			calls := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				if body["max_tokens"] != float64(expectedLimit) {
					t.Errorf("output limit not applied: %v", body["max_tokens"])
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"A completion."}}]}`))
			}))
			defer server.Close()
			svc, _, req := newNovelDraftTestService(t)
			req.Config["baseUrl"] = server.URL
			capability := DefaultModelCapabilityConfigForModel("chat-completion", "novel-text")
			capability.Text.MaxOutputTokens = modelLimit
			capability.Text.ContextWindowTokens = max(capability.Text.ContextWindowTokens, modelLimit*2)
			req.Config["capabilityConfig"] = capability
			project, err := svc.CreateNovelProject("novel-user", req)
			if err != nil {
				t.Fatal(err)
			}
			chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "Start."})
			if err != nil {
				t.Fatal(err)
			}
			generation, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: newID(), Config: req.Config, Operation: &model.NovelWritingOperation{Kind: "complete", ApplicationMode: "insert", Selection: &model.NovelWritingSelection{From: 6, To: 6}}})
			if err != nil {
				t.Fatal(err)
			}
			task, err := svc.repo.TaskForUser("novel-user", generation.Task.ID)
			if err != nil {
				t.Fatal(err)
			}
			raw, err := svc.decryptTaskInputJSON(task.InputJSON)
			if err != nil {
				t.Fatal(err)
			}
			var decoded map[string]any
			if err := json.Unmarshal([]byte(raw), &decoded); err != nil {
				t.Fatal(err)
			}
			if got := maxOutputTokens(decoded); got != int64(expectedLimit) {
				t.Fatalf("billing output limit=%d want=%d", got, expectedLimit)
			}
			result, _, err := svc.processTask(context.Background(), *task)
			if err != nil || result["text"] != "A completion." || calls != 1 {
				t.Fatalf("provider result=%#v calls=%d error=%v", result, calls, err)
			}
		})
	}
}

func TestNovelWritingClaudeBudgetRespectsOutputLimit(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	for _, scenario := range []struct {
		name     string
		limit    int
		thinking bool
		reject   bool
	}{
		{name: "thinking exceeds limit", limit: 512, thinking: true, reject: true},
		{name: "thinking fits limit", limit: 2048, thinking: true},
		{name: "thinking disabled", limit: 512},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			calls := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				if body["max_tokens"] != float64(scenario.limit) {
					t.Errorf("Claude raised output limit: %v", body["max_tokens"])
				}
				thinking, _ := body["thinking"].(map[string]any)
				if scenario.thinking && thinking["budget_tokens"] != float64(1024) {
					t.Errorf("Claude thinking budget changed: %#v", thinking)
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"A completion."}]}`))
			}))
			defer server.Close()
			svc, db, req := newNovelDraftTestService(t)
			req.Config["baseUrl"], req.Config["interfaceType"] = server.URL, "claude-api"
			capability := DefaultModelCapabilityConfigForModel("claude-api", "novel-text")
			capability.Text.MaxOutputTokens = 4096
			capability.Text.Thinking = legacyTextThinkingConfig("claude-api")
			if scenario.thinking {
				capability.Text.Thinking.Default = "medium"
			}
			req.Config["capabilityConfig"] = capability
			project, err := svc.CreateNovelProject("novel-user", req)
			if err != nil {
				t.Fatal(err)
			}
			chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "Start."})
			if err != nil {
				t.Fatal(err)
			}
			input := GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: newID(), Config: req.Config, Operation: &model.NovelWritingOperation{Kind: "complete", ApplicationMode: "insert", Selection: &model.NovelWritingSelection{From: 6, To: 6}, MaxOutputTokens: scenario.limit}}
			_, previewErr := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input)
			generation, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, input)
			if scenario.reject {
				for _, got := range []error{previewErr, err} {
					var appErr *AppError
					if !errors.As(got, &appErr) || appErr.Reason != "novel_output_limit_conflict" {
						t.Fatalf("expected output conflict, got %v", got)
					}
				}
				var taskCount int64
				if err := db.Model(&model.Task{}).Count(&taskCount).Error; err != nil || taskCount != 0 {
					t.Fatalf("rejected operation persisted tasks=%d: %v", taskCount, err)
				}
				raw, _ := json.Marshal(map[string]any{"mode": "text", "prompt": "Complete.", "config": req.Config, "metadata": map[string]any{"source": "novel"}, "textOptions": map[string]any{"maxOutputTokens": scenario.limit}})
				_, runtimeErr := svc.processCanvasGenerationTask(context.Background(), "novel-user", project.ID, "canvas_text", "", string(raw))
				var appErr *AppError
				if !errors.As(runtimeErr, &appErr) || appErr.Reason != "novel_output_limit_conflict" || calls != 0 {
					t.Fatalf("runtime output limit bypass: calls=%d error=%v", calls, runtimeErr)
				}
				return
			}
			if err != nil || previewErr != nil {
				t.Fatalf("generation=%v preview=%v", err, previewErr)
			}
			task, err := svc.repo.TaskForUser("novel-user", generation.Task.ID)
			if err != nil {
				t.Fatal(err)
			}
			result, _, err := svc.processTask(context.Background(), *task)
			if err != nil || result["text"] != "A completion." || calls != 1 {
				t.Fatalf("provider result=%#v calls=%d error=%v", result, calls, err)
			}
		})
	}
}

func TestNovelWritingRejectsChangedAnchorsAndForeignContext(t *testing.T) {
	svc, _, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	previous, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "Previous text"})
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "This text"})
	if err != nil {
		t.Fatal(err)
	}
	otherProject, err := svc.CreateNovelProject("other-user", req)
	if err != nil {
		t.Fatal(err)
	}
	foreign, err := svc.CreateNovelChapter("other-user", otherProject.ID, CreateNovelChapterRequest{Content: "Private secret"})
	if err != nil {
		t.Fatal(err)
	}
	op := &model.NovelWritingOperation{Kind: "rewrite", ApplicationMode: "replace_selection", Selection: &model.NovelWritingSelection{From: 0, To: 4, Text: "This"}, Context: model.NovelWritingContext{CurrentChapter: false, PreviousChapterIDs: []string{foreign.ID}}}
	input := GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: newID(), Config: req.Config, Operation: op}
	if _, err := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input); err == nil {
		t.Fatal("preview accepted another user's chapter")
	}
	op.Context.PreviousChapterIDs = []string{previous.ID}
	preview, err := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input)
	if err != nil || !strings.Contains(preview.Prompt, "Previous text") || strings.Contains(preview.Prompt, "This text") || strings.Contains(preview.Prompt, "Private secret") {
		t.Fatalf("context selection leaked unselected body: %#v %v", preview, err)
	}
	op.Context.SummaryChapterIDs = []string{previous.ID}
	if _, err := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input); err == nil {
		t.Fatal("accepted empty summary")
	}
	op.Context.SummaryChapterIDs = nil
	generation, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	changedInput := input
	changedOp := *op
	changedOp.Instruction = "Different task"
	changedInput.Operation = &changedOp
	if _, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, changedInput); err == nil {
		t.Fatal("request ID reused with changed operation")
	}
	authored, err := svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Revision: chapter.Revision, Content: "Extra This text"})
	if err != nil {
		t.Fatal(err)
	}
	task, err := svc.repo.TaskForUser("novel-user", generation.Task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.saveTaskCompletionWithinStorageQuota(task, []byte(`{"text":"Replacement"}`), nil, false); err != nil {
		t.Fatal(err)
	}
	workspace, err := svc.NovelChapterWorkspace("novel-user", project.ID, chapter.ID)
	if err != nil {
		t.Fatal(err)
	}
	candidate := workspace.Candidates[0]
	_, err = svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, AdoptNovelCandidateRequest{Revision: candidate.Revision, ChapterRevision: authored.Revision, AcceptStale: true})
	assertNovelWorkspaceError(t, err, 409)
	stored, err := svc.repo.GetNovelChapterByID(project.ID, chapter.ID)
	if err != nil || stored.Content != authored.Content {
		t.Fatal("stale partial result overwrote author edits")
	}
}

func TestNovelWritingBudgetPreviewAndAdmission(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	if err := db.Model(&model.SystemSetting{}).Where("key = ?", featureAvailabilitySettingKey).Update("value_json", `{"novelEnabled":true,"frontendModelsEnabled":false,"creditsEnabled":true}`).Error; err != nil {
		t.Fatal(err)
	}
	capability, _ := json.Marshal(DefaultModelCapabilityConfigForModel("chat-completion", "novel-text"))
	for _, row := range []any{
		&model.ModelChannel{ID: "paid-channel", Name: "Paid", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: "https://example.com", APIKey: "novel-draft-secret", APIFormat: "openai"},
		&model.ChannelModel{ID: "paid-model", ChannelID: "paid-channel", ModelKey: "novel-text", Capability: "text", Protocol: "chat-completion", Enabled: true, PriceConfigured: true, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, CapabilityConfigJSON: string(capability)},
		&model.ChannelModelPriceTier{ID: "paid-tier", ChannelModelID: "paid-model", SelectorKey: `{}`, SelectorJSON: `{}`, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, Enabled: true, PriceConfigured: true},
		&model.CreditAccount{UserID: "novel-user", AvailableMicrocredits: 100},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	req.Settings.Model.ChannelID = "paid-channel"
	req.Config = map[string]any{"channelId": "paid-channel", "model": "novel-text"}
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: newID(), Config: req.Config, BudgetMicrocredits: 9}
	preview, err := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input)
	if err != nil || !preview.BudgetSupported || preview.EstimatedMicrocredits == nil || *preview.EstimatedMicrocredits != 10 {
		t.Fatalf("incorrect actual quote: %#v %v", preview, err)
	}
	if _, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, input); err == nil {
		t.Fatal("accepted quote above budget")
	}
	for _, row := range []any{&model.Task{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}, &model.NovelChapterCandidate{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("preview/rejected budget persisted %T: %d %v", row, count, err)
		}
	}
	input.BudgetMicrocredits = 12
	response, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	var order model.BillingOrder
	if err := db.First(&order, "task_id = ?", response.Task.ID).Error; err != nil {
		t.Fatal(err)
	}
	if !order.ChargeLimitSet || order.ChargeLimitMicrocredits != 12 || response.Task.AuthorizedChargeMicrocredits != 12 {
		t.Fatalf("charge cap not persisted: %#v %#v", order, response.Task)
	}
	account, err := svc.repo.CreditAccount("novel-user")
	if err != nil || account.ReservedMicrocredits != 10 || account.AvailableMicrocredits != 90 {
		t.Fatalf("incorrect reservation: %#v %v", account, err)
	}
}

func TestNovelChapterBatchLifecycleAndReplay(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Chapter", Content: "SAVED_MANUSCRIPT"})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelChapterBatchRequest{Revision: chapter.Revision, RequestID: " chapter-batch ", Models: novelPlanBatchTestModels(req.Config, 3), Operation: &model.NovelWritingOperation{Kind: "generate", ApplicationMode: "replace_chapter", Instruction: "SHARED_INSTRUCTION", MaxOutputTokens: 1024, Context: model.NovelWritingContext{CurrentChapter: true, Snippets: []model.NovelWritingSnippet{{ID: "shared", Content: "SHARED_SNIPPET"}}}}}
	preview, err := svc.PreviewNovelChapterBatch("novel-user", project.ID, chapter.ID, input)
	if err != nil || preview.TaskCount != 3 || len(preview.Models) != 3 || preview.EstimatedMicrocredits != nil || preview.BudgetSupported || !strings.Contains(preview.Prompt, "SAVED_MANUSCRIPT") || !strings.Contains(preview.Prompt, "SHARED_SNIPPET") {
		t.Fatalf("batch preview: %#v %v", preview, err)
	}
	for _, row := range []any{&model.NovelChapterBatch{}, &model.NovelChapterCandidate{}, &model.Task{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("preview persisted %T: %d %v", row, count, err)
		}
	}
	result, err := svc.GenerateNovelChapterBatch("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if result.Batch.Status != "running" || result.Batch.ActiveCount != 3 || len(result.Tasks) != 3 {
		t.Fatalf("incomplete batch: %#v", result)
	}
	for i, candidate := range result.Candidates {
		task, err := svc.repo.TaskForUser("novel-user", candidate.TaskID)
		if err != nil || candidate.BatchID != result.Batch.ID || candidate.BatchIndex != i || candidate.BaseRevision != chapter.Revision || candidate.Operation.Kind != "generate" || candidate.Refinement != nil || candidate.TaskID != result.Tasks[i].ID || task.Prompt != preview.Prompt || strings.Contains(task.InputJSON, "novel-draft-secret") || strings.Contains(result.Tasks[i].InputJSON, "config") {
			t.Fatal("shared input, membership or redaction failed", err)
		}
	}
	encoded, _ := json.Marshal(result)
	if !strings.Contains(string(encoded), `"batchIndex":0`) || strings.Contains(string(encoded), "novel-draft-secret") {
		t.Fatal("response lost index zero or leaked credentials")
	}
	review, err := svc.NovelReview("novel-user", project.ID)
	if err != nil || review.Counts.ActiveTasks != 3 {
		t.Fatalf("review missed active batch members: %#v %v", review, err)
	}
	completed, err := svc.repo.TaskForUser("novel-user", result.Tasks[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.saveTaskCompletionWithinStorageQuota(completed, []byte(`{"text":"FIRST_CANDIDATE"}`), nil, false); err != nil {
		t.Fatal(err)
	}
	workspace, err := svc.NovelChapterWorkspace("novel-user", project.ID, chapter.ID)
	if err != nil || workspace.Batches[0].ActiveCount != 2 || workspace.Batches[0].CompletedCount != 1 || workspace.Chapter.Content != chapter.Content {
		t.Fatalf("first completion lost remaining tasks: %#v %v", workspace, err)
	}
	review, err = svc.NovelReview("novel-user", project.ID)
	if err != nil || review.Counts.ActiveTasks != 2 {
		t.Fatal("review stopped after first completed member", err)
	}
	if _, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: "single", Config: req.Config}); err == nil {
		t.Fatal("single generation bypassed remaining members")
	}
	if err := svc.DeleteNovelProject("novel-user", project.ID); err == nil {
		t.Fatal("deleted batch with remaining active members")
	}
	authored, err := svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Revision: chapter.Revision, Title: chapter.Title, Content: "AUTHOR_CHANGED_MANUSCRIPT"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CancelTask(context.Background(), "other-user", result.Tasks[2].ID); err == nil {
		t.Fatal("foreign cancellation allowed")
	}
	if _, err := svc.CancelTask(context.Background(), "novel-user", result.Tasks[2].ID); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", result.Tasks[1].ID).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", result.Tasks[2].ID).Update("provider_cancel_status", model.ProviderCancelStatusRequested).Error; err != nil {
		t.Fatal(err)
	}
	workspace, err = svc.NovelChapterWorkspace("novel-user", project.ID, chapter.ID)
	if err != nil || workspace.Batches[0].ActiveCount != 1 {
		t.Fatal("pending provider cancellation stopped counting as active", err)
	}
	review, err = svc.NovelReview("novel-user", project.ID)
	if err != nil || review.Counts.ActiveTasks != 1 {
		t.Fatal("review missed cancellation confirmation", err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", result.Tasks[2].ID).Update("provider_cancel_status", "").Error; err != nil {
		t.Fatal(err)
	}
	workspace, err = svc.NovelChapterWorkspace("novel-user", project.ID, chapter.ID)
	if err != nil || workspace.Batches[0].Status != "partial" || workspace.Batches[0].CompletedCount != 1 || workspace.Batches[0].FailedCount != 1 || workspace.Batches[0].CancelledCount != 1 || workspace.Chapter.Content != authored.Content {
		t.Fatalf("independent outcomes lost: %#v %v", workspace, err)
	}
	for _, candidate := range workspace.Candidates {
		if candidate.BatchIndex != 0 {
			if _, err := svc.DiscardNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, NovelRevisionRequest{Revision: candidate.Revision}); err != nil {
				t.Fatal(err)
			}
		}
	}
	source, err := svc.repo.NovelCandidate(project.ID, chapter.ID, result.Candidates[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	source, err = svc.SaveNovelCandidate("novel-user", project.ID, chapter.ID, source.ID, SaveNovelCandidateRequest{Revision: source.Revision, Content: "EDITED_BATCH_CANDIDATE"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, source.ID, AdoptNovelCandidateRequest{Revision: source.Revision, ChapterRevision: authored.Revision})
	assertNovelWorkspaceError(t, err, 409)
	adopted, err := svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, source.ID, AdoptNovelCandidateRequest{Revision: source.Revision, ChapterRevision: authored.Revision, AcceptStale: true})
	if err != nil || adopted.Chapter.Content != source.Content {
		t.Fatal("existing adoption failed", err)
	}
	replay, err := svc.GenerateNovelChapterBatch("novel-user", project.ID, chapter.ID, input)
	if err != nil || replay.Batch.ID != result.Batch.ID || replay.Batch.FailedCount != 1 || replay.Batch.CancelledCount != 1 || replay.Batch.CompletedCount != 1 {
		t.Fatal("replay/discard altered outcome", err)
	}
	for i := range result.Candidates {
		if replay.Candidates[i].ID != result.Candidates[i].ID || replay.Tasks[i].ID != result.Tasks[i].ID {
			t.Fatal("replay changed ordering or identity")
		}
	}
	changed := input
	changed.Models = slices.Clone(input.Models)
	changed.Models[0].Config = maps.Clone(changed.Models[0].Config)
	changed.Models[0].Config["apiKey"] = "different-secret"
	_, err = svc.GenerateNovelChapterBatch("novel-user", project.ID, chapter.ID, changed)
	assertNovelWorkspaceError(t, err, 400)
	_, err = svc.GenerateNovelChapterBatch("other-user", project.ID, chapter.ID, input)
	assertNovelWorkspaceError(t, err, 404)
	if err := svc.DeleteNovelProject("novel-user", project.ID); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{&model.NovelChapterBatch{}, &model.NovelChapterCandidate{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("deletion left %T: %d %v", row, count, err)
		}
	}
}

func TestNovelChapterBatchValidationAndMaterialRace(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "Original"})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelChapterBatchRequest{Revision: chapter.Revision, RequestID: "validate", Models: novelPlanBatchTestModels(req.Config, 2), Operation: &model.NovelWritingOperation{Kind: "generate", ApplicationMode: "replace_chapter"}}
	for name, change := range map[string]func(*GenerateNovelChapterBatchRequest){
		"nil-operation": func(r *GenerateNovelChapterBatchRequest) { r.Operation = nil },
		"rewrite":       func(r *GenerateNovelChapterBatchRequest) { r.Operation.Kind = "rewrite" },
		"append":        func(r *GenerateNovelChapterBatchRequest) { r.Operation.ApplicationMode = "append" },
		"selected":      func(r *GenerateNovelChapterBatchRequest) { r.Operation.ApplicationMode = "replace_selection" },
		"selection-with-whole-chapter": func(r *GenerateNovelChapterBatchRequest) {
			r.Operation.Selection = &model.NovelWritingSelection{From: 0, To: 8, Text: "Original"}
		},
		"audit": func(r *GenerateNovelChapterBatchRequest) {
			r.Operation.AuditRef = &model.NovelAuditRef{ReportID: "report", IssueID: "issue"}
		},
		"one-model":   func(r *GenerateNovelChapterBatchRequest) { r.Models = r.Models[:1] },
		"four-models": func(r *GenerateNovelChapterBatchRequest) { r.Models = novelPlanBatchTestModels(req.Config, 4) },
		"duplicate-label": func(r *GenerateNovelChapterBatchRequest) {
			r.Models[1] = r.Models[0]
			r.Models[1].Model.Label = "Alias"
		},
		"missing-model":   func(r *GenerateNovelChapterBatchRequest) { r.Models[1].Model = NovelModelChoice{} },
		"config-mismatch": func(r *GenerateNovelChapterBatchRequest) { r.Models[1].Config = map[string]any{"model": "wrong"} },
		"negative-budget": func(r *GenerateNovelChapterBatchRequest) { r.BudgetMicrocredits = -1 },
		"custom-budget":   func(r *GenerateNovelChapterBatchRequest) { r.BudgetMicrocredits = 10 },
		"wrong-revision":  func(r *GenerateNovelChapterBatchRequest) { r.Revision++ },
		"foreign-context": func(r *GenerateNovelChapterBatchRequest) {
			r.Operation.Context.PreviousChapterIDs = []string{"foreign"}
		},
		"output-limit": func(r *GenerateNovelChapterBatchRequest) { r.Operation.MaxOutputTokens = 10 },
	} {
		t.Run(name, func(t *testing.T) {
			invalid := input
			operation := *input.Operation
			invalid.Operation, invalid.Models = &operation, slices.Clone(input.Models)
			change(&invalid)
			if _, err := svc.GenerateNovelChapterBatch("novel-user", project.ID, chapter.ID, invalid); err == nil {
				t.Fatal("invalid batch admitted")
			}
		})
	}
	mutated := false
	callback := "test:chapter_batch_revision_race"
	if err := db.Callback().Query().After("gorm:query").Register(callback, func(tx *gorm.DB) {
		current, ok := tx.Statement.Dest.(*model.NovelChapter)
		if !ok || current.ID != chapter.ID || mutated {
			return
		}
		mutated = true
		if err := db.Model(&model.NovelChapter{}).Where("id = ?", chapter.ID).UpdateColumn("revision", chapter.Revision+1).Error; err != nil {
			_ = tx.AddError(err)
		}
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Callback().Query().Remove(callback) })
	_, err = svc.GenerateNovelChapterBatch("novel-user", project.ID, chapter.ID, input)
	assertNovelWorkspaceError(t, err, 409)
	if !mutated {
		t.Fatal("race did not run")
	}
	for _, row := range []any{&model.NovelChapterBatch{}, &model.NovelChapterCandidate{}, &model.Task{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("invalid admission left %T: %d %v", row, count, err)
		}
	}
}

func TestNovelChapterBatchBudgetAndAtomicAdmission(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	if err := db.Model(&model.SystemSetting{}).Where("key = ?", featureAvailabilitySettingKey).Update("value_json", `{"novelEnabled":true,"customChannelsEnabled":true,"frontendModelsEnabled":false,"creditsEnabled":true}`).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.ModelChannel{ID: "paid-channel", Name: "Paid", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: "https://example.com", APIKey: "secret", APIFormat: "openai"}).Error; err != nil {
		t.Fatal(err)
	}
	models := []NovelBatchModel{}
	for i := range 2 {
		key, id := fmt.Sprintf("paid-text-%d", i), fmt.Sprintf("paid-model-%d", i)
		capability, _ := json.Marshal(DefaultModelCapabilityConfigForModel("chat-completion", key))
		for _, row := range []any{&model.ChannelModel{ID: id, ChannelID: "paid-channel", ModelKey: key, Capability: "text", Protocol: "chat-completion", Enabled: true, PriceConfigured: true, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, CapabilityConfigJSON: string(capability)}, &model.ChannelModelPriceTier{ID: fmt.Sprintf("tier-%d", i), ChannelModelID: id, SelectorKey: `{}`, SelectorJSON: `{}`, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, Enabled: true, PriceConfigured: true}} {
			if err := db.Create(row).Error; err != nil {
				t.Fatal(err)
			}
		}
		models = append(models, NovelBatchModel{Model: NovelModelChoice{ChannelID: "paid-channel", ModelKey: key}, Config: map[string]any{"channelId": "paid-channel", "model": key}})
	}
	if err := db.Create(&model.CreditAccount{UserID: "novel-user", AvailableMicrocredits: 100}).Error; err != nil {
		t.Fatal(err)
	}
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "Original"})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelChapterBatchRequest{Revision: chapter.Revision, RequestID: "paid-batch", Models: models, BudgetMicrocredits: 19, Operation: &model.NovelWritingOperation{Kind: "generate", ApplicationMode: "replace_chapter"}}
	preview, err := svc.PreviewNovelChapterBatch("novel-user", project.ID, chapter.ID, input)
	if err != nil || !preview.BudgetSupported || preview.EstimatedMicrocredits == nil || *preview.EstimatedMicrocredits != 20 {
		t.Fatalf("batch quote mismatch: %#v %v", preview, err)
	}
	if _, err := svc.GenerateNovelChapterBatch("novel-user", project.ID, chapter.ID, input); err == nil {
		t.Fatal("budget applied per member instead of whole batch")
	}
	mixed := input
	mixed.Models = []NovelBatchModel{models[0], novelPlanBatchTestModels(req.Config, 1)[0]}
	preview, err = svc.PreviewNovelChapterBatch("novel-user", project.ID, chapter.ID, mixed)
	if err != nil || preview.BudgetSupported || preview.EstimatedMicrocredits != nil || preview.BillingMode != "mixed" || preview.Models[0].EstimatedMicrocredits == nil || preview.Models[1].EstimatedMicrocredits != nil {
		t.Fatal("unquoted model presented as zero platform price", err)
	}
	if _, err := svc.GenerateNovelChapterBatch("novel-user", project.ID, chapter.ID, mixed); err == nil {
		t.Fatal("mixed unquoted batch accepted platform budget")
	}
	input.BudgetMicrocredits = 25
	callback := "test:reject_second_plan_batch_candidate"
	if err := db.Callback().Create().Before("gorm:create").Register(callback, func(tx *gorm.DB) {
		if candidate, ok := tx.Statement.Dest.(*model.NovelChapterCandidate); ok && candidate.BatchID != "" && candidate.BatchIndex == 1 {
			_ = tx.AddError(errors.New("injected second member failure"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.GenerateNovelChapterBatch("novel-user", project.ID, chapter.ID, input); err == nil {
		t.Fatal("injected admission failure ignored")
	}
	if err := db.Callback().Create().Remove(callback); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{&model.NovelChapterBatch{}, &model.NovelChapterCandidate{}, &model.Task{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("failed batch left %T: %d %v", row, count, err)
		}
	}
	account, err := svc.repo.CreditAccount("novel-user")
	if err != nil || account.AvailableMicrocredits != 100 || account.ReservedMicrocredits != 0 {
		t.Fatal("failed batch left reserved credits", err)
	}
	result, err := svc.GenerateNovelChapterBatch("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	var limits int64
	for _, task := range result.Tasks {
		var order model.BillingOrder
		if err := db.First(&order, "task_id = ?", task.ID).Error; err != nil || !order.ChargeLimitSet || order.ChargeLimitMicrocredits != task.AuthorizedChargeMicrocredits {
			t.Fatal("member charge limit mismatch", err)
		}
		limits += order.ChargeLimitMicrocredits
	}
	if limits != 25 {
		t.Fatalf("member caps exceeded total: %d", limits)
	}
	if _, err := svc.GenerateNovelChapterBatch("novel-user", project.ID, chapter.ID, input); err != nil {
		t.Fatal(err)
	}
	account, err = svc.repo.CreditAccount("novel-user")
	if err != nil || account.AvailableMicrocredits != 80 || account.ReservedMicrocredits != 20 {
		t.Fatal("replay charged more than the shared quote", err)
	}
}

func TestNovelChapterBatchConcurrentReplay(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.protectTaskSecrets(map[string]any{"config": map[string]any{"apiKey": "warm-up"}}); err != nil {
		t.Fatal(err)
	}
	other := &Service{repo: repository.New(db), dataDir: svc.dataDir, coordinator: svc.coordinator}
	input := GenerateNovelChapterBatchRequest{Revision: chapter.Revision, RequestID: "concurrent-batch", Models: novelPlanBatchTestModels(req.Config, 2), Operation: &model.NovelWritingOperation{Kind: "generate", ApplicationMode: "replace_chapter"}}
	type outcome struct {
		result *NovelChapterBatchResponse
		err    error
	}
	results := make(chan outcome, 2)
	start := make(chan struct{})
	for _, worker := range []*Service{svc, other} {
		go func(worker *Service) {
			<-start
			result, err := worker.GenerateNovelChapterBatch("novel-user", project.ID, chapter.ID, input)
			results <- outcome{result, err}
		}(worker)
	}
	close(start)
	first := <-results
	second := <-results
	if first.err != nil || second.err != nil || first.result.Batch.ID != second.result.Batch.ID || first.result.Candidates[0].ID != second.result.Candidates[0].ID || first.result.Candidates[1].ID != second.result.Candidates[1].ID {
		t.Fatal("concurrent requests did not replay the complete same batch", first.err, second.err)
	}
	for _, row := range []struct {
		model any
		count int64
	}{{&model.NovelChapterBatch{}, 1}, {&model.NovelChapterCandidate{}, 2}, {&model.Task{}, 2}} {
		var count int64
		if err := db.Model(row.model).Count(&count).Error; err != nil || count != row.count {
			t.Fatalf("concurrent admission duplicated %T: %d %v", row.model, count, err)
		}
	}
	for i, item := range first.result.Tasks {
		task, err := svc.repo.TaskForUser("novel-user", item.ID)
		if err != nil {
			t.Fatal(err)
		}
		output, _ := json.Marshal(map[string]string{"text": fmt.Sprintf("BATCH_CONTENT_%d", i)})
		if err := svc.saveTaskCompletionWithinStorageQuota(task, output, nil, false); err != nil {
			t.Fatal(err)
		}
	}
	workspace, err := svc.NovelChapterWorkspace("novel-user", project.ID, chapter.ID)
	if err != nil || workspace.Batches[0].Status != "completed" {
		t.Fatal("batch completion failed", err)
	}
	source, err := svc.repo.NovelCandidate(project.ID, chapter.ID, first.result.Candidates[1].ID)
	if err != nil {
		t.Fatal(err)
	}
	refined, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: input.RequestID, Config: req.Config, SourceCandidate: &NovelChapterCandidateRef{ID: source.ID, Revision: source.Revision}, Operation: &model.NovelWritingOperation{Kind: "rewrite", ApplicationMode: "replace_chapter", Instruction: "Refine selected batch member"}})
	if err != nil || refined.Candidate.BatchID != "" || refined.Candidate.Refinement == nil || refined.Candidate.Refinement.SourceCandidateID != source.ID || !strings.Contains(refined.Task.Prompt, "BATCH_CONTENT_1") || strings.Contains(refined.Task.Prompt, "BATCH_CONTENT_0") {
		t.Fatal("member refinement or independent request namespace failed", err)
	}
}

func TestNovelChapterRefinementPreservesSourceAndManuscript(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Chapter", Content: "SAVED_MANUSCRIPT"})
	if err != nil {
		t.Fatal(err)
	}
	task := seedNovelReviewTask(t, db, project.ID, model.TaskStatusSucceeded, time.Now().UTC())
	source := &model.NovelChapterCandidate{
		ID: newID(), ProjectID: project.ID, ChapterID: chapter.ID, TaskID: task.ID, RequestID: "refinement-source", RequestHash: "source",
		BaseRevision: chapter.Revision, Revision: 3, Content: " \nSOURCE_ONLY 😀\n ", Status: "ready", ModelLabel: "Source model", CreatedAt: task.CreatedAt,
		Operation:        &model.NovelWritingOperation{Kind: "expand", ApplicationMode: "replace_chapter", Selection: &model.NovelWritingSelection{From: 100, To: 101, Text: "OLD_SELECTION"}, Context: model.NovelWritingContext{Snippets: []model.NovelWritingSnippet{{ID: "old", Title: "Old", Content: "OLD_CONTEXT"}}}},
		ReferenceSources: []model.NovelReferenceSource{{EntryID: "old-reference", Revision: 2, Title: "OLD_REFERENCE"}},
		StorySources:     []model.NovelStorySource{{AnalysisID: "old-story", Revision: 4, ChapterTitle: "OLD_STORY"}},
		Refinement:       &model.NovelChapterRefinement{SourceCandidateID: "ANCESTOR_NOT_COPIED"},
	}
	if err := db.Create(source).Error; err != nil {
		t.Fatal(err)
	}
	sourceHash := novelReferenceHash(source)
	input := GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: "chapter-refinement-one", Config: req.Config,
		SourceCandidate: &NovelChapterCandidateRef{ID: source.ID, Revision: source.Revision},
		Operation:       &model.NovelWritingOperation{Kind: "rewrite", ApplicationMode: "replace_chapter", Instruction: "  强化悬念  ", MaxOutputTokens: 1024, Context: model.NovelWritingContext{Snippets: []model.NovelWritingSnippet{{ID: "new", Title: "New", Content: "NEW_CONTEXT"}}}},
	}
	preview, err := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(preview.Prompt, source.Content) || !strings.Contains(preview.Prompt, "NEW_CONTEXT") || strings.Contains(preview.Prompt, chapter.Content) || strings.Contains(preview.Prompt, "OLD_") || !slices.ContainsFunc(preview.References, func(ref NovelWritingReference) bool {
		return ref.Kind == "candidate" && ref.ID == source.ID && ref.Revision == source.Revision
	}) {
		t.Fatal("preview mixed saved/source context or inherited old references")
	}
	input.Operation.Context.CurrentChapter = true
	withCurrent, err := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input)
	if err != nil || !strings.Contains(withCurrent.Prompt, "## 待细化候选\n"+source.Content) || !strings.Contains(withCurrent.Prompt, "## 当前已保存正文（版本 1）\n"+chapter.Content) {
		t.Fatal("preview did not keep source and saved manuscript separate", err)
	}
	input.Operation.Context.CurrentChapter = false
	result, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	child := result.Candidate
	if child.ID == source.ID || child.TaskID == source.TaskID || child.Refinement == nil || child.Operation == nil || child.Operation.Kind != "rewrite" || child.Operation.Instruction != "强化悬念" || child.Operation.Selection != nil || len(child.ReferenceSources) != 0 || len(child.StorySources) != 0 {
		t.Fatal("refinement did not create an independent candidate with this round's context")
	}
	snapshot := child.Refinement
	if snapshot.SourceCandidateID != source.ID || snapshot.SourceRevision != source.Revision || snapshot.BaseRevision != chapter.Revision || snapshot.Content != source.Content || snapshot.ContentHash != fmt.Sprintf("%x", sha256.Sum256([]byte(source.Content))) || snapshot.Instruction != "强化悬念" || snapshot.ModelLabel != source.ModelLabel || !snapshot.CreatedAt.Equal(source.CreatedAt) || novelReferenceHash(snapshot.Operation) != novelReferenceHash(source.Operation) || len(snapshot.ReferenceSources) != 1 || len(snapshot.StorySources) != 1 {
		t.Fatal("source provenance was not frozen exactly")
	}
	encoded, _ := json.Marshal(snapshot)
	if strings.Contains(string(encoded), "ANCESTOR_NOT_COPIED") || strings.Contains(string(encoded), "novel-draft-secret") || input.Operation.Instruction != "  强化悬念  " {
		t.Fatal("snapshot copied ancestry/credentials or mutated the caller request")
	}
	storedSource, err := svc.repo.NovelCandidate(project.ID, chapter.ID, source.ID)
	if err != nil || novelReferenceHash(storedSource) != sourceHash {
		t.Fatal("refinement changed source candidate", err)
	}
	editedSource, err := svc.SaveNovelCandidate("novel-user", project.ID, chapter.ID, source.ID, SaveNovelCandidateRequest{Revision: source.Revision, Content: "SOURCE_EDITED_LATER"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.DiscardNovelCandidate("novel-user", project.ID, chapter.ID, source.ID, NovelRevisionRequest{Revision: editedSource.Revision}); err != nil {
		t.Fatal(err)
	}
	authored, err := svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Revision: chapter.Revision, Title: chapter.Title, Content: "AUTHOR_EDITED_DURING_GENERATION"})
	if err != nil {
		t.Fatal(err)
	}
	replay, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, input)
	if err != nil || replay.Candidate.ID != child.ID || replay.Task.ID != result.Task.ID {
		t.Fatal("request failed to replay after source and manuscript changed", err)
	}
	changed := input
	operation := *input.Operation
	operation.Instruction = "Different instruction"
	changed.Operation = &operation
	if _, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, changed); err == nil {
		t.Fatal("request ID accepted changed instruction")
	}
	changed = input
	changed.RequestID = "new-request-stale-source"
	if _, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, changed); err == nil {
		t.Fatal("new request accepted stale source")
	}
	generatedTask, err := svc.repo.TaskForUser("novel-user", child.TaskID)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.saveTaskCompletionWithinStorageQuota(generatedTask, []byte(`{"text":"REFINED_OUTPUT"}`), nil, false); err != nil {
		t.Fatal(err)
	}
	workspace, err := svc.NovelChapterWorkspace("novel-user", project.ID, chapter.ID)
	if err != nil || workspace.Chapter.Content != authored.Content || workspace.Chapter.Revision != authored.Revision {
		t.Fatal("completion overwrote author edits", err)
	}
	child, err = svc.repo.NovelCandidate(project.ID, chapter.ID, child.ID)
	if err != nil || child.Status != "ready" || child.Content != "REFINED_OUTPUT" || novelReferenceHash(child.Refinement) != novelReferenceHash(snapshot) {
		t.Fatal("completion changed the frozen source", err)
	}
	child, err = svc.SaveNovelCandidate("novel-user", project.ID, chapter.ID, child.ID, SaveNovelCandidateRequest{Revision: child.Revision, Content: "REFINED_AND_EDITED"})
	if err != nil || novelReferenceHash(child.Refinement) != novelReferenceHash(snapshot) {
		t.Fatal("editing child changed source snapshot", err)
	}
	adopt := AdoptNovelCandidateRequest{Revision: child.Revision, ChapterRevision: authored.Revision}
	_, err = svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, child.ID, adopt)
	assertNovelWorkspaceError(t, err, 409)
	adopt.AcceptStale = true
	adopted, err := svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, child.ID, adopt)
	if err != nil || adopted.Chapter.Content != child.Content || adopted.Candidate.Status != "adopted" {
		t.Fatal("explicit stale adoption failed", err)
	}
	for _, table := range []any{&model.Task{}, &model.NovelChapterCandidate{}} {
		var count int64
		if err := db.Model(table).Count(&count).Error; err != nil || count != 2 {
			t.Fatalf("preview/replay duplicated %T: %d %v", table, count, err)
		}
	}
}

func TestNovelChapterRefinementRejectsInvalidSourcesAndOperations(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Chapter", Content: "Saved manuscript"})
	if err != nil {
		t.Fatal(err)
	}
	task := seedNovelReviewTask(t, db, project.ID, model.TaskStatusSucceeded, time.Now().UTC())
	source := &model.NovelChapterCandidate{ID: newID(), ProjectID: project.ID, ChapterID: chapter.ID, TaskID: task.ID, RequestID: "source-validation", RequestHash: "source", BaseRevision: chapter.Revision, Revision: 1, Content: "Source content", Status: "ready"}
	if err := db.Create(source).Error; err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: "validation", Config: req.Config, SourceCandidate: &NovelChapterCandidateRef{ID: source.ID, Revision: source.Revision}, Operation: &model.NovelWritingOperation{Kind: "rewrite", ApplicationMode: "replace_chapter", Instruction: "Refine"}}
	if _, err := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input); err != nil {
		t.Fatal("whole-chapter source without operation should be accepted", err)
	}
	for name, change := range map[string]func(*GenerateNovelChapterRequest){
		"no-operation": func(r *GenerateNovelChapterRequest) { r.Operation = nil },
		"wrong-kind":   func(r *GenerateNovelChapterRequest) { r.Operation.Kind = "expand" },
		"wrong-mode":   func(r *GenerateNovelChapterRequest) { r.Operation.ApplicationMode = "append" },
		"selection":    func(r *GenerateNovelChapterRequest) { r.Operation.Selection = &model.NovelWritingSelection{} },
		"audit": func(r *GenerateNovelChapterRequest) {
			r.Operation.AuditRef = &model.NovelAuditRef{ReportID: "report", IssueID: "issue"}
		},
		"empty-instruction": func(r *GenerateNovelChapterRequest) { r.Operation.Instruction = " \n " },
		"long-instruction":  func(r *GenerateNovelChapterRequest) { r.Operation.Instruction = strings.Repeat("文", 10001) },
		"source-revision":   func(r *GenerateNovelChapterRequest) { r.SourceCandidate.Revision++ },
		"empty-source":      func(r *GenerateNovelChapterRequest) { r.SourceCandidate.ID = "" },
		"foreign-source":    func(r *GenerateNovelChapterRequest) { r.SourceCandidate.ID = "missing" },
		"invalid-budget":    func(r *GenerateNovelChapterRequest) { r.BudgetMicrocredits = 1 },
	} {
		t.Run(name, func(t *testing.T) {
			invalid := input
			operation, ref := *input.Operation, *input.SourceCandidate
			invalid.Operation, invalid.SourceCandidate = &operation, &ref
			change(&invalid)
			if _, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, invalid); err == nil {
				t.Fatal("invalid refinement admitted")
			}
		})
	}
	for _, status := range []string{"generating", "failed", "cancelled", "adopted", "discarded"} {
		if err := db.Model(source).UpdateColumn("status", status).Error; err != nil {
			t.Fatal(err)
		}
		_, err := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input)
		assertNovelWorkspaceError(t, err, 400)
	}
	if err := db.Model(source).UpdateColumn("status", "ready").Error; err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"replace_selection", "insert", "append", "summary", "replace_chapter"} {
		operation := &model.NovelWritingOperation{Kind: "rewrite", ApplicationMode: mode}
		if mode == "replace_chapter" {
			operation.AuditRef = &model.NovelAuditRef{ReportID: "report", IssueID: "issue"}
		}
		encoded, _ := json.Marshal(operation)
		if err := db.Model(source).UpdateColumn("operation", string(encoded)).Error; err != nil {
			t.Fatal(err)
		}
		_, err := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input)
		assertNovelWorkspaceError(t, err, 400)
	}
	if err := db.Model(source).UpdateColumn("operation", nil).Error; err != nil {
		t.Fatal(err)
	}
	for _, content := range []string{" \n ", strings.Repeat("文", 200001)} {
		if err := db.Model(source).UpdateColumn("content", content).Error; err != nil {
			t.Fatal(err)
		}
		_, err := svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input)
		assertNovelWorkspaceError(t, err, 400)
	}
	if err := db.Model(source).Updates(map[string]any{"content": "Valid source", "base_revision": chapter.Revision + 1}).Error; err != nil {
		t.Fatal(err)
	}
	_, err = svc.PreviewNovelWriting("novel-user", project.ID, chapter.ID, input)
	assertNovelWorkspaceError(t, err, 409)
	if err := db.Model(source).UpdateColumn("base_revision", chapter.Revision).Error; err != nil {
		t.Fatal(err)
	}
	_, err = svc.GenerateNovelChapter("other-user", project.ID, chapter.ID, input)
	assertNovelWorkspaceError(t, err, 404)
	other, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Other"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = svc.GenerateNovelChapter("novel-user", project.ID, other.ID, input)
	assertNovelWorkspaceError(t, err, 404)
	for _, table := range []any{&model.Task{}, &model.NovelChapterCandidate{}} {
		var count int64
		if err := db.Model(table).Count(&count).Error; err != nil || count != 1 {
			t.Fatalf("failed admission persisted %T: %d %v", table, count, err)
		}
	}
}

func TestNovelChapterRefinementRechecksSourceBeforeAdmission(t *testing.T) {
	for _, column := range []string{"revision", "content"} {
		t.Run(column, func(t *testing.T) {
			svc, db, req := newNovelDraftTestService(t)
			project, err := svc.CreateNovelProject("novel-user", req)
			if err != nil {
				t.Fatal(err)
			}
			chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Chapter"})
			if err != nil {
				t.Fatal(err)
			}
			task := seedNovelReviewTask(t, db, project.ID, model.TaskStatusSucceeded, time.Now().UTC())
			source := &model.NovelChapterCandidate{ID: newID(), ProjectID: project.ID, ChapterID: chapter.ID, TaskID: task.ID, RequestID: "source-race", RequestHash: "source", BaseRevision: chapter.Revision, Revision: 1, Content: "Source content", Status: "ready"}
			if err := db.Create(source).Error; err != nil {
				t.Fatal(err)
			}
			mutated := false
			callback := "test:novel_chapter_refinement_source_change"
			if err := db.Callback().Query().After("gorm:query").Register(callback, func(tx *gorm.DB) {
				candidate, ok := tx.Statement.Dest.(*model.NovelChapterCandidate)
				if !ok || candidate.ID != source.ID || mutated {
					return
				}
				mutated = true
				var value any = source.Revision + 1
				if column == "content" {
					value = "Changed without revision"
				}
				if err := db.Model(&model.NovelChapterCandidate{}).Where("id = ?", source.ID).UpdateColumn(column, value).Error; err != nil {
					_ = tx.AddError(err)
				}
			}); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = db.Callback().Query().Remove(callback) })
			input := GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: "refinement-race", Config: req.Config, SourceCandidate: &NovelChapterCandidateRef{ID: source.ID, Revision: source.Revision}, Operation: &model.NovelWritingOperation{Kind: "rewrite", ApplicationMode: "replace_chapter", Instruction: "Refine"}}
			_, err = svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, input)
			assertNovelWorkspaceError(t, err, 409)
			if !mutated {
				t.Fatal("source did not change after preparation")
			}
			for _, table := range []any{&model.Task{}, &model.NovelChapterCandidate{}} {
				var count int64
				if err := db.Model(table).Count(&count).Error; err != nil || count != 1 {
					t.Fatalf("failed admission persisted %T: %d %v", table, count, err)
				}
			}
		})
	}
}

func TestNovelCandidateCompletionPreservesAuthorChanges(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Chapter", Outline: "A turning point", Content: "Original manuscript"})
	if err != nil {
		t.Fatal(err)
	}
	generate := GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: newID(), Config: req.Config}
	response, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, generate)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(response.Task.InputJSON, "novel-draft-secret") || strings.Contains(response.Task.InputJSON, "config") {
		t.Fatal("generation response leaked provider configuration")
	}
	replay, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, generate)
	if err != nil || replay.Task.ID != response.Task.ID || replay.Candidate.ID != response.Candidate.ID {
		t.Fatalf("generation replay created another task: %#v %v", replay, err)
	}
	conflicting := generate
	conflicting.Revision++
	_, err = svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, conflicting)
	assertNovelWorkspaceError(t, err, 400)
	conflicting = generate
	conflicting.RequestID = newID()
	if _, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, conflicting); err == nil {
		t.Fatal("another generation started while the chapter task is active")
	}
	if err := svc.DeleteNovelProject("novel-user", project.ID); err == nil {
		t.Fatal("deleted a project with an active task")
	}
	authored, err := svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Revision: chapter.Revision, Title: chapter.Title, Outline: chapter.Outline, Content: "Author edited during generation"})
	if err != nil {
		t.Fatal(err)
	}
	task, err := svc.repo.TaskForUser("novel-user", response.Task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.saveTaskCompletionWithinStorageQuota(task, []byte(`{"text":"Generated candidate"}`), nil, false); err != nil {
		t.Fatal(err)
	}
	workspace, err := svc.NovelChapterWorkspace("novel-user", project.ID, chapter.ID)
	if err != nil || workspace.Chapter.Content != authored.Content || workspace.Chapter.Revision != authored.Revision || len(workspace.Candidates) != 1 || workspace.Candidates[0].Status != "ready" {
		t.Fatalf("completion overwrote manuscript or refresh missed candidate: %#v %v", workspace, err)
	}
	candidate := workspace.Candidates[0]
	if candidate.BaseRevision != chapter.Revision || candidate.Content != "Generated candidate" {
		t.Fatalf("candidate provenance lost: %#v", candidate)
	}
	for _, action := range []func() error{
		func() error {
			_, err := svc.GenerateNovelChapter("other-user", project.ID, chapter.ID, generate)
			return err
		},
		func() error {
			_, err := svc.SaveNovelCandidate("other-user", project.ID, chapter.ID, candidate.ID, SaveNovelCandidateRequest{Revision: candidate.Revision, Content: "forbidden"})
			return err
		},
		func() error {
			_, err := svc.AdoptNovelCandidate("other-user", project.ID, chapter.ID, candidate.ID, AdoptNovelCandidateRequest{Revision: candidate.Revision, ChapterRevision: authored.Revision, AcceptStale: true})
			return err
		},
		func() error {
			_, err := svc.DiscardNovelCandidate("other-user", project.ID, chapter.ID, candidate.ID, NovelRevisionRequest{Revision: candidate.Revision})
			return err
		},
	} {
		assertNovelWorkspaceError(t, action(), 404)
	}
	edited, err := svc.SaveNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, SaveNovelCandidateRequest{Revision: candidate.Revision, Content: "Edited candidate"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = svc.SaveNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, SaveNovelCandidateRequest{Revision: candidate.Revision, Content: "stale"})
	assertNovelWorkspaceError(t, err, 409)
	if err := svc.HandleTaskCompletion(*task); err != nil {
		t.Fatal(err)
	}
	currentCandidate, err := svc.repo.NovelCandidate(project.ID, chapter.ID, candidate.ID)
	if err != nil || currentCandidate.Content != edited.Content || currentCandidate.Revision != edited.Revision {
		t.Fatalf("duplicate completion restored stale model output: %#v %v", currentCandidate, err)
	}
	adopt := AdoptNovelCandidateRequest{Revision: edited.Revision, ChapterRevision: chapter.Revision, AcceptStale: true}
	_, err = svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, adopt)
	assertNovelWorkspaceError(t, err, 409)
	adopt.ChapterRevision, adopt.AcceptStale = authored.Revision, false
	_, err = svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, adopt)
	assertNovelWorkspaceError(t, err, 409)
	adopt.AcceptStale = true
	adopted, err := svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, adopt)
	if err != nil || adopted.Chapter.Content != edited.Content || adopted.Candidate.Status != "adopted" || adopted.Chapter.Revision != authored.Revision+1 {
		t.Fatalf("adoption failed: %#v %v", adopted, err)
	}
	after, err := svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Revision: adopted.Chapter.Revision, Content: "Edited after adoption"})
	if err != nil {
		t.Fatal(err)
	}
	retried, err := svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, adopt)
	if err != nil || retried.Chapter.Content != after.Content || retried.Chapter.Revision != after.Revision {
		t.Fatalf("adoption retry overwrote later edits: %#v %v", retried, err)
	}
	if _, err := svc.DiscardNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, NovelRevisionRequest{Revision: adopted.Candidate.Revision}); err == nil {
		t.Fatal("discarded an adopted candidate")
	}
	for _, status := range []model.TaskStatus{model.TaskStatusFailed, model.TaskStatusCancelled} {
		next, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, GenerateNovelChapterRequest{Revision: after.Revision, RequestID: newID(), Config: req.Config})
		if err != nil {
			t.Fatal(err)
		}
		if err := db.Model(&model.Task{}).Where("id = ?", next.Task.ID).Update("status", status).Error; err != nil {
			t.Fatal(err)
		}
		_, retryErr := svc.RetryTask("novel-user", next.Task.ID)
		assertNovelWorkspaceError(t, retryErr, 400)
		if status == model.TaskStatusCancelled {
			if err := db.Model(&model.Task{}).Where("id = ?", next.Task.ID).Update("provider_cancel_status", model.ProviderCancelStatusRequested).Error; err != nil {
				t.Fatal(err)
			}
			pending, err := svc.NovelChapterWorkspace("novel-user", project.ID, chapter.ID)
			if err != nil {
				t.Fatal(err)
			}
			cancelPending := false
			for _, item := range pending.Candidates {
				if item.ID == next.Candidate.ID {
					cancelPending = item.ProviderCancelStatus == string(model.ProviderCancelStatusRequested)
				}
			}
			if !cancelPending {
				t.Fatal("provider cancellation confirmation not exposed")
			}
			if _, err := svc.GenerateNovelChapter("novel-user", project.ID, chapter.ID, GenerateNovelChapterRequest{Revision: after.Revision, RequestID: newID(), Config: req.Config}); err == nil {
				t.Fatal("generated before provider cancellation confirmed")
			}
			if _, err := svc.DiscardNovelCandidate("novel-user", project.ID, chapter.ID, next.Candidate.ID, NovelRevisionRequest{Revision: next.Candidate.Revision}); err == nil {
				t.Fatal("discarded before provider cancellation confirmed")
			}
			if err := db.Model(&model.Task{}).Where("id = ?", next.Task.ID).Update("provider_cancel_status", "").Error; err != nil {
				t.Fatal(err)
			}
		}
		failedWorkspace, err := svc.NovelChapterWorkspace("novel-user", project.ID, chapter.ID)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, item := range failedWorkspace.Candidates {
			if item.ID == next.Candidate.ID {
				found = item.Status == string(status)
			}
		}
		if !found || failedWorkspace.Chapter.Content != after.Content {
			t.Fatalf("terminal task state not projected: %#v", failedWorkspace)
		}
		discarded, err := svc.DiscardNovelCandidate("novel-user", project.ID, chapter.ID, next.Candidate.ID, NovelRevisionRequest{Revision: next.Candidate.Revision})
		if err != nil || discarded.Status != "discarded" {
			t.Fatalf("discard terminal candidate: %#v %v", discarded, err)
		}
	}
	_, err = svc.CreateTask("novel-user", CreateTaskRequest{Type: "canvas_text", ProjectID: project.ID, Operation: "text", Prompt: "Bypass workspace", Input: map[string]any{"config": req.Config, "metadata": map[string]any{"source": "novel", "chapterId": chapter.ID}}})
	assertNovelWorkspaceError(t, err, 400)
	var taskCount int64
	if err := db.Model(&model.Task{}).Where("project_id = ?", project.ID).Count(&taskCount).Error; err != nil || taskCount != 3 {
		t.Fatalf("workspace bypass created a task: count=%d %v", taskCount, err)
	}
}

func TestNovelLegacyCompletionBecomesStaleCandidate(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "Existing manuscript"})
	if err != nil {
		t.Fatal(err)
	}
	second, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{})
	if err != nil {
		t.Fatal(err)
	}
	input, err := json.Marshal(map[string]any{"metadata": map[string]any{"source": "novel", "chapterId": chapter.ID}})
	if err != nil {
		t.Fatal(err)
	}
	task := model.Task{ID: newID(), ProjectID: project.ID, UserID: "novel-user", Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: string(input)}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.NovelChapter{}).Where("id = ?", chapter.ID).Updates(map[string]any{"task_id": task.ID, "status": "generating"}).Error; err != nil {
		t.Fatal(err)
	}
	queued, err := svc.NovelChapterWorkspace("novel-user", project.ID, chapter.ID)
	if err != nil || len(queued.Candidates) != 1 || queued.Candidates[0].TaskStatus != string(model.TaskStatusQueued) || queued.Candidates[0].BaseRevision != 0 {
		t.Fatalf("legacy active task not exposed: %#v %v", queued, err)
	}
	task.Status, task.ResultJSON = model.TaskStatusSucceeded, `{"text":"Legacy output"}`
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"status": task.Status, "result_json": task.ResultJSON}).Error; err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := svc.HandleTaskCompletion(task); err != nil {
			t.Fatal(err)
		}
	}
	workspace, err := svc.NovelChapterWorkspace("novel-user", project.ID, chapter.ID)
	if err != nil || workspace.Chapter.Content != chapter.Content || workspace.Chapter.Revision != chapter.Revision || len(workspace.Candidates) != 1 || workspace.Candidates[0].BaseRevision != 0 || workspace.Candidates[0].Content != "Legacy output" {
		t.Fatalf("legacy completion replaced the manuscript: %#v %v", workspace, err)
	}
	_, err = svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, workspace.Candidates[0].ID, AdoptNovelCandidateRequest{Revision: workspace.Candidates[0].Revision, ChapterRevision: chapter.Revision})
	assertNovelWorkspaceError(t, err, 409)
	untouched, err := svc.repo.GetNovelChapterByID(project.ID, second.ID)
	if err != nil || untouched.TaskID != "" {
		t.Fatalf("legacy completion queued the next chapter: %#v %v", untouched, err)
	}
}

func TestNovelWorkspaceConcurrentGenerationIsIdempotent(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.protectTaskSecrets(map[string]any{"config": map[string]any{"apiKey": "warm-up"}}); err != nil {
		t.Fatal(err)
	}
	other := &Service{repo: repository.New(db), dataDir: svc.dataDir, coordinator: svc.coordinator}
	request := GenerateNovelChapterRequest{Revision: chapter.Revision, RequestID: newID(), Config: req.Config}
	start := make(chan struct{})
	type outcome struct {
		response *NovelGenerationResponse
		err      error
	}
	results := make(chan outcome, 2)
	var ready sync.WaitGroup
	ready.Add(2)
	for _, worker := range []*Service{svc, other} {
		go func(worker *Service) {
			ready.Done()
			<-start
			response, err := worker.GenerateNovelChapter("novel-user", project.ID, chapter.ID, request)
			results <- outcome{response, err}
		}(worker)
	}
	ready.Wait()
	close(start)
	taskID := ""
	for i := 0; i < 2; i++ {
		result := <-results
		if result.err != nil {
			t.Fatal(result.err)
		}
		if taskID != "" && taskID != result.response.Task.ID {
			t.Fatal("concurrent replay created distinct tasks")
		}
		taskID = result.response.Task.ID
	}
	for _, row := range []any{&model.Task{}, &model.NovelChapterCandidate{}} {
		var count int64
		if err := db.Model(row).Where("project_id = ?", project.ID).Count(&count).Error; err != nil || count != 1 {
			t.Fatalf("concurrent %T count=%d: %v", row, count, err)
		}
	}
}

func TestNormalizeTaskInputMakesTypedProviderConfigBillable(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.SystemSetting{}, &model.ChannelModel{}); err != nil {
		t.Fatal(err)
	}
	ensureTestUsers(t, db, "user-1")
	channelModel := model.ChannelModel{
		ID: "model-1", ChannelID: "channel-1", ModelKey: "text-model", Capability: "text",
		BillingMode: "fixed_request", UnitPriceMicrocredits: 100_000, PriceConfigured: true, Enabled: true,
	}
	if err := db.Create(&channelModel).Error; err != nil {
		t.Fatal(err)
	}
	svc := &Service{repo: repository.New(db)}
	input, err := normalizeTaskInput(map[string]any{
		"mode":   "text",
		"config": providerConfig{ChannelID: "channel-1", Model: "text-model", APIKey: "system"},
	})
	if err != nil {
		t.Fatal(err)
	}
	order, err := svc.taskBillingOrder("user-1", &model.Task{ID: "task-1", Type: "canvas_text"}, input)
	if err != nil {
		t.Fatal(err)
	}
	if order == nil || order.ChannelID != "channel-1" || order.AmountMicrocredits != 100_000 {
		t.Fatalf("taskBillingOrder() = %#v", order)
	}
}

func TestNormalizeTaskInputStillAllowsSecretProtection(t *testing.T) {
	input, err := normalizeTaskInput(map[string]any{
		"config": providerConfig{BaseURL: "https://example.com", APIKey: "private-key", Model: "text-model"},
	})
	if err != nil {
		t.Fatal(err)
	}
	config, ok := input["config"].(map[string]any)
	if !ok || config["apiKey"] != "private-key" {
		t.Fatalf("normalized config = %#v", input["config"])
	}
	svc := &Service{dataDir: channelTestDataDir(t)}
	if err := svc.protectTaskSecrets(input); err != nil {
		t.Fatal(err)
	}
	protected, _ := config["apiKey"].(string)
	if protected == "private-key" || !strings.HasPrefix(protected, encryptedSettingPrefix) {
		t.Fatalf("protected apiKey = %q", protected)
	}
}

func TestTaskInputRejectsInlineMedia(t *testing.T) {
	input, err := normalizeTaskInput(map[string]any{
		"referenceImages": []providerMedia{{DataURL: testReferenceImageDataURL}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !containsInlineMediaDataURL(input) {
		t.Fatal("containsInlineMediaDataURL() = false")
	}
}

func TestNovelReferenceCompositionPersistsPurposesWithoutImplicitInheritance(t *testing.T) {
	svc, db, request := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", request)
	if err != nil {
		t.Fatal(err)
	}
	addBook := func(title string) (*model.NovelReferenceBook, string) {
		t.Helper()
		book := &model.NovelReferenceBook{ID: newID(), ProjectID: project.ID, RequestID: newID(), RequestHash: "source-hash", Title: title, Revision: 1, ChapterCount: 1}
		chapter := model.NovelReferenceChapter{ID: newID(), ProjectID: project.ID, BookID: book.ID, Number: 1, Content: "ORIGINAL_QUOTE_ONLY", ContentHash: "chapter-hash", Revision: 1, WordCount: 19}
		if err := svc.repo.CreateNovelReferenceBook(book, []model.NovelReferenceChapter{chapter}); err != nil {
			t.Fatal(err)
		}
		return book, chapter.ID
	}
	bookA, sourceA := addBook("BOOK_A_FACT_TITLE")
	bookB, sourceB := addBook("BOOK_B_FACT_TITLE")
	addEntry := func(kind string, book *model.NovelReferenceBook, chapterID string, inputs []model.NovelReferenceInputRef) *model.NovelReferenceEntry {
		t.Helper()
		entry := &model.NovelReferenceEntry{ID: newID(), ProjectID: project.ID, BookID: book.ID, ChapterID: chapterID, ChapterNumber: 1, ChapterIDs: []string{chapterID}, InputRefs: inputs, RunID: newID(), TaskID: newID(), Kind: kind, Title: "ENTRY_FACT_TITLE", Fields: map[string]string{}, Evidence: []model.NovelReferenceEvidence{{ChapterID: chapterID, Quote: "ORIGINAL_QUOTE_ONLY", Note: "EVIDENCE_FACT", Match: "exact"}}, Revision: 1, ReviewedRevision: 1, SourceRevision: 1, SourceHash: "chapter-hash", Status: "ready"}
		for _, field := range novelReferenceSchema(kind).Fields {
			entry.Fields[field.Key] = "FACT_PLOT_ONLY"
		}
		switch kind {
		case "chapter":
			entry.Fields["structure"], entry.Fields["rhythm"] = "STRUCTURE_ONLY", "RHYTHM_ONLY"
		case "style":
			for key := range entry.Fields {
				entry.Fields[key] = "STYLE_ONLY_" + key
			}
		case "characters":
			entry.ChapterID, entry.ChapterNumber = "", 0
			entry.Fields["functions"] = "FUNCTIONS_ONLY"
		}
		if err := db.Create(entry).Error; err != nil {
			t.Fatal(err)
		}
		return entry
	}
	chapterA := addEntry("chapter", bookA, sourceA, nil)
	chapterB := addEntry("chapter", bookB, sourceB, nil)
	styleB := addEntry("style", bookB, sourceB, nil)
	charactersB := addEntry("characters", bookB, sourceB, []model.NovelReferenceInputRef{{EntryID: chapterB.ID, Revision: 1}})
	refs := []model.NovelReferenceRef{
		{EntryID: chapterA.ID, Revision: 1, Mode: "rhythm", Purpose: "PURPOSE_RHYTHM"},
		{EntryID: chapterA.ID, Revision: 1, Mode: "structure", Purpose: "PURPOSE_STRUCTURE"},
		{EntryID: styleB.ID, Revision: 1, Mode: "style", Purpose: "PURPOSE_STYLE"},
		{EntryID: charactersB.ID, Revision: 1, Mode: "character", Purpose: "PURPOSE_FUNCTIONS"},
	}
	sources, prompt, err := resolveNovelLearningReferences(svc.repo, project.ID, "chapter", refs)
	if err != nil || len(sources) != len(refs) {
		t.Fatal("multi-book composition failed", err)
	}
	for _, allowed := range []string{"RHYTHM_ONLY", "STRUCTURE_ONLY", "STYLE_ONLY", "FUNCTIONS_ONLY", "PURPOSE_RHYTHM", "PURPOSE_STRUCTURE", "PURPOSE_FUNCTIONS"} {
		if !strings.Contains(prompt, allowed) {
			t.Fatal("composition omitted selected abstraction or purpose", allowed)
		}
	}
	for _, forbidden := range []string{"FACT_PLOT_ONLY", "ORIGINAL_QUOTE_ONLY", "EVIDENCE_FACT", "ENTRY_FACT_TITLE", "BOOK_A_FACT_TITLE", "BOOK_B_FACT_TITLE"} {
		if strings.Contains(prompt, forbidden) {
			t.Fatal("composition leaked unselected facts or source text", forbidden)
		}
	}
	if len(sources[0].Fields) != 1 || sources[0].Fields["rhythm"] == "" || len(sources[1].Fields) != 1 || sources[1].Fields["structure"] == "" || sources[3].Fields["functions"] == "" {
		t.Fatal("composition snapshot did not project fields by purpose")
	}
	if err := validateNovelLearningSnapshot(svc.repo, project.ID, sources); err != nil {
		t.Fatal("valid projected snapshot failed transaction validation", err)
	}
	corrupt := append([]model.NovelReferenceSource{}, sources...)
	corrupt[0].Fields = map[string]string{"rhythm": sources[0].Fields["rhythm"], "summary": "FACT_PLOT_ONLY"}
	if err := validateNovelLearningSnapshot(svc.repo, project.ID, corrupt); err == nil {
		t.Fatal("snapshot accepted additional factual fields")
	}
	reject := func(target string, selected []model.NovelReferenceRef) {
		t.Helper()
		if _, _, err := resolveNovelLearningReferences(svc.repo, project.ID, target, selected); err == nil {
			t.Fatal("invalid reference composition accepted", target, selected)
		}
	}
	reject("chapter", append(append([]model.NovelReferenceRef{}, refs...), refs[0]))
	reject("chapter", append(append([]model.NovelReferenceRef{}, refs...), model.NovelReferenceRef{EntryID: chapterB.ID, Revision: 1, Mode: "structure", Purpose: "Second structure"}))
	reject("volume", []model.NovelReferenceRef{refs[1]})
	for _, ref := range []model.NovelReferenceRef{refs[0], refs[1], refs[3]} {
		ref.Purpose = " "
		reject("chapter", []model.NovelReferenceRef{ref})
	}
	legacy := addEntry("chapter", bookA, sourceA, nil)
	delete(legacy.Fields, "structure")
	if err := db.Model(legacy).Select("fields").Updates(legacy).Error; err != nil {
		t.Fatal(err)
	}
	reject("chapter", []model.NovelReferenceRef{{EntryID: legacy.ID, Revision: 1, Mode: "structure", Purpose: "Legacy missing abstraction"}})
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Own chapter", Content: "Own manuscript"})
	if err != nil {
		t.Fatal(err)
	}
	plan, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "chapter", Draft: model.NovelPlanDraft{Title: "Own plan", ChapterID: chapter.ID, Fields: map[string]string{"events": "Own events"}, ReferenceRefs: refs}})
	if err != nil || !slices.Equal(plan.Draft.ReferenceRefs, refs) {
		t.Fatal("creating plan lost reference purposes", err)
	}
	plan, err = svc.ConfirmNovelPlanNode("novel-user", project.ID, plan.ID, ConfirmNovelPlanNodeRequest{Revision: plan.Revision})
	if err != nil || !slices.Equal(plan.Confirmed.ReferenceRefs, refs) {
		t.Fatal("confirmation lost references", err)
	}
	removed := plan.Draft
	removed.ReferenceRefs = nil
	plan, err = svc.SaveNovelPlanNode("novel-user", project.ID, plan.ID, SaveNovelPlanNodeRequest{Revision: plan.Revision, Draft: removed})
	if err != nil || len(plan.Draft.ReferenceRefs) != 0 {
		t.Fatal("saving reference removal failed", err)
	}
	versions, err := svc.repo.ListNovelPlanVersions(project.ID, plan.ID)
	if err != nil || len(versions) != 1 || !slices.Equal(versions[0].Draft.ReferenceRefs, refs) {
		t.Fatal("planning history lost prior selections", err)
	}
	plan, err = svc.RestoreNovelPlanVersion("novel-user", project.ID, plan.ID, versions[0].ID, NovelRevisionRequest{Revision: plan.Revision})
	if err != nil || !slices.Equal(plan.Draft.ReferenceRefs, refs) {
		t.Fatal("restoring planning history lost purposes", err)
	}
	plan, err = svc.ConfirmNovelPlanNode("novel-user", project.ID, plan.ID, ConfirmNovelPlanNodeRequest{Revision: plan.Revision})
	if err != nil {
		t.Fatal(err)
	}
	generated, err := svc.GenerateNovelPlan("novel-user", project.ID, plan.ID, GenerateNovelPlanRequest{Revision: plan.Revision, RequestID: "composition-plan", Config: request.Config})
	if err != nil || len(generated.Candidate.ReferenceSources) != len(refs) {
		t.Fatal("generation ignored persisted planning references", err)
	}
	if _, err := svc.CancelTask(context.Background(), "novel-user", generated.Task.ID); err != nil {
		t.Fatal(err)
	}
	parent, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "unit", Draft: model.NovelPlanDraft{Title: "Parent", Fields: map[string]string{"events": "Parent own events"}, ReferenceRefs: []model.NovelReferenceRef{refs[2]}}})
	if err != nil {
		t.Fatal(err)
	}
	parent, err = svc.ConfirmNovelPlanNode("novel-user", project.ID, parent.ID, ConfirmNovelPlanNodeRequest{Revision: parent.Revision})
	if err != nil {
		t.Fatal(err)
	}
	child, err := svc.CreateNovelPlanNode("novel-user", project.ID, CreateNovelPlanNodeRequest{Kind: "chapter", Draft: model.NovelPlanDraft{Title: "Child", ParentID: parent.ID, Fields: map[string]string{"events": "Child own events"}}})
	if err != nil {
		t.Fatal(err)
	}
	childPreview, err := svc.PreviewNovelPlan("novel-user", project.ID, child.ID, GenerateNovelPlanRequest{Revision: child.Revision, Config: request.Config})
	if err != nil || strings.Contains(childPreview.Prompt, "STYLE_ONLY") || strings.Contains(childPreview.Prompt, "PURPOSE_STYLE") || len(novelLearningSources(childPreview.References)) != 0 {
		t.Fatal("child planning inherited external learning references", err)
	}
	operation := &model.NovelWritingOperation{Kind: "rewrite", ApplicationMode: "replace_chapter", Context: model.NovelWritingContext{CurrentChapter: true}}
	bodyPrompt, bodyRefs, err := svc.novelWritingPrompt(project, chapter, request.Settings, operation)
	if err != nil || strings.Contains(bodyPrompt, "STRUCTURE_ONLY") || strings.Contains(bodyPrompt, "STYLE_ONLY") || len(novelLearningSources(bodyRefs)) != 0 {
		t.Fatal("linked plan silently injected external learning into prose", err)
	}
	operation.Context.ReferenceRefs = refs
	bodyPrompt, bodyRefs, err = svc.novelWritingPrompt(project, chapter, request.Settings, operation)
	if err != nil || !strings.Contains(bodyPrompt, "STRUCTURE_ONLY") || len(novelLearningSources(bodyRefs)) != len(refs) {
		t.Fatal("explicit prose references were not honored", err)
	}
	chapterA.Fields["summary"] = "Author changed the reference"
	if _, err := svc.SaveNovelReferenceEntry("novel-user", project.ID, chapterA.ID, SaveNovelReferenceEntryRequest{Revision: chapterA.Revision, Title: chapterA.Title, Fields: chapterA.Fields, Evidence: chapterA.Evidence}); err != nil {
		t.Fatal(err)
	}
	if err := validateNovelLearningSnapshot(svc.repo, project.ID, sources); err == nil {
		t.Fatal("old source snapshot remained valid after source edit")
	}
	edited := plan.Draft
	edited.Fields = maps.Clone(edited.Fields)
	edited.Fields["events"] = "Author can continue editing own events"
	plan, err = svc.SaveNovelPlanNode("novel-user", project.ID, plan.ID, SaveNovelPlanNodeRequest{Revision: plan.Revision, Draft: edited})
	if err != nil || !slices.Equal(plan.Draft.ReferenceRefs, refs) {
		t.Fatal("unchanged stale references blocked author edits", err)
	}
	modifiedPurpose := plan.Draft
	modifiedPurpose.ReferenceRefs = append([]model.NovelReferenceRef{}, refs...)
	modifiedPurpose.ReferenceRefs[0].Purpose = "Changed purpose cannot retain old approval"
	if _, err := svc.SaveNovelPlanNode("novel-user", project.ID, plan.ID, SaveNovelPlanNodeRequest{Revision: plan.Revision, Draft: modifiedPurpose}); err == nil {
		t.Fatal("changed stale selection was treated as retained consent")
	}
	if _, err := svc.ConfirmNovelPlanNode("novel-user", project.ID, plan.ID, ConfirmNovelPlanNodeRequest{Revision: plan.Revision}); err == nil {
		t.Fatal("plan with stale learning references was confirmed")
	}
	if _, err := svc.PreviewNovelPlan("novel-user", project.ID, plan.ID, GenerateNovelPlanRequest{Revision: plan.Revision, Config: request.Config}); err == nil {
		t.Fatal("plan preview accepted stale external sources")
	}
	if _, err := svc.GenerateNovelPlan("novel-user", project.ID, plan.ID, GenerateNovelPlanRequest{Revision: plan.Revision, RequestID: "stale-composition", Config: request.Config}); err == nil {
		t.Fatal("plan generation accepted stale external sources")
	}
}

func TestNovelStoryExtractionPreservesSourcesAndAuthorRevisions(t *testing.T) {
	svc, db, request := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", request)
	if err != nil {
		t.Fatal(err)
	}
	original := "😀甲得知钥匙在塔中。乙仍不知道。"
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Known secret", Content: original})
	if err != nil {
		t.Fatal(err)
	}
	next, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Next", Content: "Next text"})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelStoryRequest{Revision: chapter.Revision, RequestID: "story-first", Config: request.Config}
	preview, err := svc.PreviewNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input)
	if err != nil || len(preview.References) != 1 || preview.References[0].Revision != chapter.Revision || !strings.Contains(preview.Prompt, original) {
		t.Fatal("story preview omitted complete source", err)
	}
	var count int64
	db.Model(&model.Task{}).Count(&count)
	if count != 0 {
		t.Fatal("preview created a task")
	}
	first, err := svc.GenerateNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	replay, err := svc.GenerateNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input)
	if err != nil || replay.Analysis.ID != first.Analysis.ID {
		t.Fatal("story request replay duplicated analysis", err)
	}
	input.RequestID = "overlapping"
	if _, err := svc.GenerateNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input); err == nil {
		t.Fatal("overlapping extraction accepted")
	}
	if err := svc.DeleteNovelProject("novel-user", project.ID); err == nil {
		t.Fatal("deleted active story task")
	}
	finish := func(generation *NovelStoryGenerationResponse, text string) *NovelStoryAnalysisView {
		t.Helper()
		result, _ := json.Marshal(map[string]string{"text": text})
		if err := db.Model(&model.Task{}).Where("id = ?", generation.Task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(result)}).Error; err != nil {
			t.Fatal(err)
		}
		view, err := svc.NovelStoryAnalysis("novel-user", project.ID, generation.Analysis.ID)
		if err != nil {
			t.Fatal(err)
		}
		return view
	}
	output := `{"items":[{"category":"knowledge","title":"甲的知情","content":"甲知道钥匙在塔中，乙尚不知道。","basis":"fact","evidence":[{"quote":"甲得知钥匙在塔中。"}]},{"category":"foreshadow","title":"可能的危险","content":"钥匙可能引发争夺。","basis":"inference","evidence":[]}]}`
	chapter, err = svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Revision: chapter.Revision, Title: chapter.Title, Content: "作者在任务期间更改了秘密。"})
	if err != nil {
		t.Fatal(err)
	}
	view := finish(first, output)
	if view.Analysis.Status != "ready" || !view.Analysis.Stale || view.SourceContent != original || view.Analysis.Items[0].Evidence[0].Match != "exact" || view.Analysis.Items[0].Evidence[0].From != 2 || view.Analysis.Items[0].Origin != "ai" {
		t.Fatalf("late result used current draft or lost provenance: %#v", view)
	}
	if _, err := svc.ReviewNovelStoryAnalysis("novel-user", project.ID, first.Analysis.ID, NovelRevisionRequest{Revision: view.Analysis.Revision}); err == nil {
		t.Fatal("reviewed stale facts")
	}
	versions, err := svc.repo.ListNovelVersions(project.ID, chapter.ID)
	if err != nil || len(versions) != 1 {
		t.Fatal("source history missing", err)
	}
	chapter, err = svc.RestoreNovelChapterVersion("novel-user", project.ID, chapter.ID, versions[0].ID, NovelRevisionRequest{Revision: chapter.Revision})
	if err != nil {
		t.Fatal(err)
	}
	view, err = svc.NovelStoryAnalysis("novel-user", project.ID, first.Analysis.ID)
	if err != nil || view.Analysis.Stale {
		t.Fatal("identical restored body invalidated source hash", err)
	}
	analysis, err := svc.ReviewNovelStoryAnalysis("novel-user", project.ID, first.Analysis.ID, NovelRevisionRequest{Revision: view.Analysis.Revision})
	if err != nil || analysis.ReviewedRevision != analysis.Revision || analysis.Items[0].Origin != "ai" {
		t.Fatal("review changed extraction origin", err)
	}
	noOp, err := svc.SaveNovelStoryAnalysis("novel-user", project.ID, analysis.ID, SaveNovelStoryAnalysisRequest{Revision: analysis.Revision, Items: analysis.Items})
	if err != nil || noOp.Items[0].Origin != "ai" || noOp.ReviewedRevision != 0 {
		t.Fatal("unchanged save forged origin or retained review", err)
	}
	items := noOp.Items
	items[0].Content = "作者补充了明确的知情边界。"
	items[0].Origin = "ai"
	items[0].Evidence[0] = model.NovelStoryEvidence{Quote: "不存在的引文", From: 0, To: 3, Match: "exact"}
	edited, err := svc.SaveNovelStoryAnalysis("novel-user", project.ID, analysis.ID, SaveNovelStoryAnalysisRequest{Revision: noOp.Revision, Items: items})
	if err != nil || edited.Items[0].Origin != "author" || edited.Items[0].Evidence[0].Match != "missing" || edited.Items[0].Evidence[0].From != -1 {
		t.Fatal("save trusted forged evidence or origin", err)
	}
	if _, err := svc.ReviewNovelStoryAnalysis("novel-user", project.ID, analysis.ID, NovelRevisionRequest{Revision: edited.Revision}); err == nil {
		t.Fatal("missing quote reviewed as fact")
	}
	items = edited.Items
	items[0].Evidence = nil
	edited, err = svc.SaveNovelStoryAnalysis("novel-user", project.ID, analysis.ID, SaveNovelStoryAnalysisRequest{Revision: edited.Revision, Items: items})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ReviewNovelStoryAnalysis("novel-user", project.ID, analysis.ID, NovelRevisionRequest{Revision: edited.Revision}); err == nil {
		t.Fatal("fact without evidence reviewed")
	}
	items = edited.Items
	items[0].Evidence = []model.NovelStoryEvidence{{Quote: "甲得知钥匙在塔中。"}}
	edited, err = svc.SaveNovelStoryAnalysis("novel-user", project.ID, analysis.ID, SaveNovelStoryAnalysisRequest{Revision: edited.Revision, Items: items})
	if err != nil {
		t.Fatal(err)
	}
	analysis, err = svc.ReviewNovelStoryAnalysis("novel-user", project.ID, analysis.ID, NovelRevisionRequest{Revision: edited.Revision})
	if err != nil {
		t.Fatal(err)
	}
	storedTask, _ := svc.repo.Task(first.Task.ID)
	if err := svc.HandleTaskCompletion(*storedTask); err != nil {
		t.Fatal(err)
	}
	view, err = svc.NovelStoryAnalysis("novel-user", project.ID, analysis.ID)
	if err != nil || view.Analysis.Items[0].Content != "作者补充了明确的知情边界。" || len(view.Versions) != 4 || view.Versions[0].Items[0].Origin != "author" {
		t.Fatal("callback replaced author edit or lost versions", err)
	}
	summary := "Author summary stays independent"
	number := 2
	chapter, err = svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Revision: chapter.Revision, Title: "Renamed", Content: original, Summary: &summary, Number: &number})
	if err != nil {
		t.Fatal(err)
	}
	view, err = svc.NovelStoryAnalysis("novel-user", project.ID, analysis.ID)
	if err != nil || view.Analysis.Stale || view.Analysis.ChapterNumber != 2 || view.Analysis.ChapterTitle != "Renamed" {
		t.Fatal("non-body change invalidated story source", err)
	}
	next, _ = svc.repo.GetNovelChapterByID(project.ID, next.ID)
	if _, _, err := resolveNovelStoryReferences(svc.repo, project.ID, next, []model.NovelStoryRef{{AnalysisID: analysis.ID, Revision: analysis.Revision}}); err == nil {
		t.Fatal("reordered future state entered earlier chapter")
	}
	for _, action := range []func() error{
		func() error { _, err := svc.NovelStory("other-user", project.ID); return err },
		func() error { _, err := svc.NovelStoryAnalysis("other-user", project.ID, analysis.ID); return err },
		func() error {
			_, err := svc.SaveNovelStoryAnalysis("other-user", project.ID, analysis.ID, SaveNovelStoryAnalysisRequest{Revision: analysis.Revision, Items: analysis.Items})
			return err
		},
		func() error {
			_, err := svc.ReviewNovelStoryAnalysis("other-user", project.ID, analysis.ID, NovelRevisionRequest{Revision: analysis.Revision})
			return err
		},
		func() error {
			_, err := svc.ReprocessNovelStoryAnalysis("other-user", project.ID, analysis.ID)
			return err
		},
	} {
		if err := action(); err == nil {
			t.Fatal("foreign user accessed story data")
		}
	}
	input.Revision, input.RequestID = chapter.Revision, "story-regenerate"
	second, err := svc.GenerateNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	fenced := finish(second, "```json\n"+output+"\n```")
	if fenced.Analysis.Status != "ready" || len(fenced.Analysis.Items) != 2 {
		t.Fatal("complete fenced JSON was not accepted")
	}
	input.RequestID = "story-malformed"
	malformed, err := svc.GenerateNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	invalid := finish(malformed, `{"items":[`)
	if invalid.Analysis.Status != "invalid" {
		t.Fatal("incomplete JSON accepted")
	}
	db.Model(&model.Task{}).Count(&count)
	repaired, err := svc.ReprocessNovelStoryAnalysis("novel-user", project.ID, malformed.Analysis.ID)
	if err != nil || repaired.Status != "invalid" {
		t.Fatal("reprocess invented missing JSON", err)
	}
	var after int64
	db.Model(&model.Task{}).Count(&after)
	if count != after {
		t.Fatal("reprocess created paid task")
	}
	input.RequestID = "story-cancel"
	third, err := svc.GenerateNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CancelTask(context.Background(), "novel-user", third.Task.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetryTask("novel-user", third.Task.ID); err == nil {
		t.Fatal("generic retry bypassed story source admission")
	}
	lateTask := *third.Task
	lateTask.Status, lateTask.ResultJSON = model.TaskStatusSucceeded, `{"text":"late success"}`
	if err := svc.HandleTaskCompletion(lateTask); err != nil {
		t.Fatal(err)
	}
	cancelled, err := svc.NovelStoryAnalysis("novel-user", project.ID, third.Analysis.ID)
	if err != nil || cancelled.Analysis.Status != "cancelled" {
		t.Fatal("late callback revived cancelled analysis", err)
	}
	current, _ := svc.repo.GetNovelChapterByID(project.ID, chapter.ID)
	if current.Content != original || current.Summary != summary {
		t.Fatal("story extraction wrote manuscript or summary")
	}
	if err := svc.DeleteNovelProject("novel-user", project.ID); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{&model.NovelStoryAnalysis{}, &model.NovelStoryAnalysisVersion{}} {
		db.Model(row).Count(&count)
		if count != 0 {
			t.Fatal("project delete left story records")
		}
	}
}

func TestNovelStoryExtractionDisablesImplicitThinkingAtProvider(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	calls := 0
	want := `{"items":[{"category":"event","title":"秘密","content":"乙说出秘密。","basis":"fact","evidence":[{"quote":"乙说出了秘密。"}]}]}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		if body["max_tokens"] != float64(512) {
			t.Errorf("story output limit changed: %v", body["max_tokens"])
		}
		w.Header().Set("Content-Type", "text/event-stream")
		thinking, _ := body["thinking"].(map[string]any)
		if thinking["type"] != "disabled" {
			// Model capability has no default: this provider spends the entire
			// completion budget on reasoning unless explicitly disabled.
			_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"先分析正文\"},\"finish_reason\":\"length\"}]}\n\ndata: [DONE]\n\n")
			return
		}
		payload, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"content": want}, "finish_reason": "stop"}}})
		_, _ = fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", payload)
	}))
	defer server.Close()
	svc, db, req := newNovelDraftTestService(t)
	capability := DefaultModelCapabilityConfigForModel("chat-completion", "novel-text")
	capability.Text.MaxOutputTokens = 1024
	capability.Text.Thinking = mustThinkingPreset(t, "deepseek", "chat-completion")
	req.Config["baseUrl"], req.Config["capabilityConfig"] = server.URL, capability
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "乙说出了秘密。"})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelStoryRequest{Revision: chapter.Revision, RequestID: "story-no-thinking", Config: req.Config, MaxOutputTokens: 512}
	preview, err := svc.PreviewNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	var count int64
	if err := db.Model(&model.Task{}).Count(&count).Error; err != nil || count != 0 || calls != 0 {
		t.Fatalf("story preview submitted work: tasks=%d calls=%d error=%v", count, calls, err)
	}
	generated, err := svc.GenerateNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	task, err := svc.repo.TaskForUser("novel-user", generated.Task.ID)
	if err != nil || task.Prompt != preview.Prompt {
		t.Fatalf("story prompt changed after preview: %v", err)
	}
	result, _, err := svc.processTask(context.Background(), *task)
	if err != nil || result["text"] != want || calls != 1 {
		t.Fatalf("story extraction exhausted output on implicit reasoning: result=%#v calls=%d error=%v", result, calls, err)
	}
	ordinary, _, err := svc.prepareNovelWritingTask(project, chapter, req.Settings, req.Config, "继续创作正文", &model.NovelWritingOperation{MaxOutputTokens: 512}, 0)
	if err != nil {
		t.Fatal(err)
	}
	var ordinaryInput canvasGenerationInput
	if err := json.Unmarshal([]byte(ordinary.InputJSON), &ordinaryInput); err != nil || ordinaryInput.TextOptions.ThinkingLevel != "" {
		t.Fatalf("story policy changed ordinary writing thinking: %q %v", ordinaryInput.TextOptions.ThinkingLevel, err)
	}
}

func TestNovelStoryExtractionRejectsOutputBeyondModelLimit(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	capability := DefaultModelCapabilityConfigForModel("chat-completion", "novel-text")
	capability.Text.MaxOutputTokens = 1024
	req.Config["capabilityConfig"] = capability
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "乙说出了秘密。"})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelStoryRequest{Revision: chapter.Revision, RequestID: "story-limit", Config: req.Config, MaxOutputTokens: 2048}
	_, previewErr := svc.PreviewNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input)
	_, generateErr := svc.GenerateNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input)
	for _, err := range []error{previewErr, generateErr} {
		var appErr *AppError
		if !errors.As(err, &appErr) || appErr.Reason != "novel_output_limit_conflict" {
			t.Fatalf("story model limit was silently reduced: %v", err)
		}
	}
	for _, row := range []any{&model.Task{}, &model.BillingOrder{}, &model.NovelStoryAnalysis{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("rejected story output limit wrote %T: count=%d error=%v", row, count, err)
		}
	}
	// This is also the runtime boundary if an administrator lowers a queued
	// task's effective model cap after its original admission.
	resolved := canvasGenerationInput{Mode: "text", Config: providerConfig{InterfaceType: "chat-completion", CapabilityConfig: capability}, Metadata: map[string]any{"source": "novel_story"}, TextOptions: canvasTextOptions{MaxOutputTokens: 2048, ThinkingLevel: ThinkingLevelOff}}
	var appErr *AppError
	if err := validateNovelWritingOutputLimit(context.Background(), resolved); !errors.As(err, &appErr) || appErr.Reason != "novel_output_limit_conflict" {
		t.Fatalf("queued story task ignored changed model cap: %v", err)
	}
}

func TestNovelStoryFailureProjectionShowsSafeTaskReason(t *testing.T) {
	for _, tc := range []struct {
		name string
		raw  string
		hint string
	}{
		{"upstream diagnostic", "模型输出达到上限，未返回完整内容。；上游：https://example.com/generate?api_key=story-test-secret", "输出达到上限"},
		{"unsafe URL", "模型输出达到上限，未返回完整内容。 https://example.com/generate?api_key=story-test-secret", ""},
		{"output limit", textCompletionError("length", false).Error(), "模型输出达到 Token 上限"},
		{"reasoning limit", textCompletionError("length", true).Error(), "思考已耗尽输出额度"},
		{"reasoning only", textEmptyOutputError(true).Error(), "仅返回了思考内容"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			analysis := &model.NovelStoryAnalysis{Status: "failed", Error: "故事记录提取失败，可以重新提取。"}
			task := &model.Task{Status: model.TaskStatusFailed, Error: tc.raw}
			projectNovelStoryAnalysis(analysis, nil, task)
			if analysis.Error != userFacingTaskError(tc.raw) || !strings.Contains(analysis.Error, tc.hint) || strings.Contains(analysis.Error, "story-test-secret") || strings.Contains(analysis.Error, "example.com") {
				t.Fatalf("story failure reason was lost or leaked upstream details: %q", analysis.Error)
			}
			if task.Error != tc.raw {
				t.Fatal("public projection changed stored task diagnostics")
			}
		})
	}
}

func TestNovelStoryBudgetAndValidationAreAtomic(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	db.Model(&model.SystemSetting{}).Where("key = ?", featureAvailabilitySettingKey).Update("value_json", `{"novelEnabled":true,"frontendModelsEnabled":false,"creditsEnabled":true}`)
	capability, _ := json.Marshal(DefaultModelCapabilityConfigForModel("chat-completion", "novel-text"))
	for _, row := range []any{&model.ModelChannel{ID: "story-paid", Name: "Paid", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: "https://example.com", APIKey: "secret", APIFormat: "openai"}, &model.ChannelModel{ID: "story-model", ChannelID: "story-paid", ModelKey: "novel-text", Capability: "text", Protocol: "chat-completion", Enabled: true, PriceConfigured: true, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, CapabilityConfigJSON: string(capability)}, &model.ChannelModelPriceTier{ID: "story-tier", ChannelModelID: "story-model", SelectorKey: `{}`, SelectorJSON: `{}`, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, Enabled: true, PriceConfigured: true}, &model.CreditAccount{UserID: "novel-user", AvailableMicrocredits: 100}} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	req.Settings.Model.ChannelID, req.Config = "story-paid", map[string]any{"channelId": "story-paid", "model": "novel-text"}
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "Manuscript facts"})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelStoryRequest{Revision: chapter.Revision, RequestID: "story-budget", Config: req.Config, BudgetMicrocredits: 9}
	if _, err := svc.GenerateNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input); err == nil {
		t.Fatal("over-budget story task accepted")
	}
	var count int64
	for _, row := range []any{&model.Task{}, &model.BillingOrder{}, &model.NovelStoryAnalysis{}} {
		db.Model(row).Count(&count)
		if count != 0 {
			t.Fatal("over-budget extraction wrote records")
		}
	}
	input.BudgetMicrocredits = 15
	generated, err := svc.GenerateNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input)
	if err != nil || generated.Task.AuthorizedChargeMicrocredits != 15 {
		t.Fatal("story budget not frozen", err)
	}
	if _, err := svc.GenerateNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input); err != nil {
		t.Fatal(err)
	}
	account, _ := svc.repo.CreditAccount("novel-user")
	if account.ReservedMicrocredits != 10 {
		t.Fatal("story replay reserved twice")
	}
	if _, err := svc.CancelTask(context.Background(), "novel-user", generated.Task.ID); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{"", strings.Repeat("字", 60001)} {
		chapter, err = svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Revision: chapter.Revision, Content: body})
		if err != nil {
			t.Fatal(err)
		}
		input.Revision, input.RequestID = chapter.Revision, newID()
		if _, err := svc.GenerateNovelStoryAnalysis("novel-user", project.ID, chapter.ID, input); err == nil {
			t.Fatal("empty or oversized chapter was extracted")
		}
	}
	for _, items := range [][]model.NovelStoryItem{nil, {{Category: "unknown", Title: "t", Content: "c", Basis: "fact"}}, {{Category: "event", Title: "", Content: "c", Basis: "fact"}}, {{Category: "event", Title: "t", Content: "c", Basis: "certain"}}} {
		if err := validateNovelStoryItems("source", items, nil, true); err == nil {
			t.Fatal("invalid story item structure accepted")
		}
	}
}

func startNovelWorkflowTest(t *testing.T, svc *Service, projectID string, req NovelWorkflowRequest) *NovelWorkflowView {
	t.Helper()
	preview, err := svc.PreviewNovelWorkflow("novel-user", projectID, req)
	if err != nil {
		t.Fatal(err)
	}
	req.PreviewToken = preview.PreviewToken
	view, err := svc.StartNovelWorkflow("novel-user", projectID, req)
	if err != nil {
		t.Fatal(err)
	}
	replay, err := svc.StartNovelWorkflow("novel-user", projectID, req)
	if err != nil || replay.Workflow.ID != view.Workflow.ID {
		t.Fatal("workflow start replay was not idempotent", err)
	}
	return view
}

func advanceNovelWorkflowTest(t *testing.T, svc *Service, view *NovelWorkflowView, done func(*model.NovelWorkflow) bool) *NovelWorkflowView {
	t.Helper()
	for range 12 {
		if err := svc.advanceNovelWorkflow("novel-user", view.Workflow.ProjectID, view.Workflow.ID); err != nil {
			t.Fatal(err)
		}
		updated, err := svc.NovelWorkflow("novel-user", view.Workflow.ProjectID, view.Workflow.ID)
		if err != nil {
			t.Fatal(err)
		}
		view = updated
		if done(view.Workflow) {
			return view
		}
	}
	t.Fatalf("workflow never reached expected boundary: %+v", view.Workflow)
	return nil
}

func finishNovelWorkflowTaskTest(t *testing.T, svc *Service, db *gorm.DB, view *NovelWorkflowView, output string) {
	t.Helper()
	if view.Workflow.CurrentTaskID == "" {
		t.Fatal("no active workflow task")
	}
	encoded, _ := json.Marshal(map[string]string{"text": output})
	if err := db.Model(&model.Task{}).Where("id = ?", view.Workflow.CurrentTaskID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(encoded)}).Error; err != nil {
		t.Fatal(err)
	}
	task, err := svc.repo.Task(view.Workflow.CurrentTaskID)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.HandleTaskCompletion(*task); err != nil {
		t.Fatal(err)
	}
}

func controlNovelWorkflowTest(t *testing.T, svc *Service, view *NovelWorkflowView, action string) *NovelWorkflowView {
	t.Helper()
	req := NovelWorkflowControlRequest{Revision: view.Workflow.Revision, Action: action}
	if action != "pause" && action != "stop" {
		preview, err := svc.PreviewNovelWorkflowControl("novel-user", view.Workflow.ProjectID, view.Workflow.ID, req)
		if err != nil {
			t.Fatal(err)
		}
		req.PreviewToken = preview.PreviewToken
	}
	updated, err := svc.ControlNovelWorkflow("novel-user", view.Workflow.ProjectID, view.Workflow.ID, req)
	if err != nil {
		t.Fatal(err)
	}
	return updated
}

func TestNovelWorkflowAuthorGatesPauseAndRestart(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	var chapterIDs []string
	for range 2 {
		chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{})
		if err != nil {
			t.Fatal(err)
		}
		chapterIDs = append(chapterIDs, chapter.ID)
	}
	view := startNovelWorkflowTest(t, svc, project.ID, NovelWorkflowRequest{RequestID: newID(), ChapterIDs: chapterIDs, Model: req.Settings.Model, Config: req.Config, Checks: []string{"repetition", "style"}, StopAfter: "range"})
	for index, chapterID := range chapterIDs {
		view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool {
			return w.ChapterID == chapterID && w.Phase == "generate" && w.CurrentTaskID != ""
		})
		if index == 0 {
			view = controlNovelWorkflowTest(t, svc, view, "pause")
			if !view.Workflow.PauseRequested && view.Workflow.Status != "paused" {
				t.Fatal("pause intent not durable")
			}
		}
		finishNovelWorkflowTaskTest(t, svc, db, view, "甲得知钥匙在塔中。")
		if index == 0 {
			view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Status == "paused" })
			if len(view.Steps) != 1 {
				t.Fatal("pause dispatched another paid step")
			}
			// Reconstruct the service: no in-memory waiter or browser survives restart.
			svc = &Service{repo: repository.New(db), dataDir: svc.dataDir, coordinator: svc.coordinator}
			view = controlNovelWorkflowTest(t, svc, view, "resume")
		}
		view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "audit" && w.CurrentTaskID != "" })
		finishNovelWorkflowTaskTest(t, svc, db, view, `{"issues":[]}`)
		view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "adopt" && w.Status == "waiting_author" })
		for range 3 {
			if err := svc.advanceNovelWorkflow("novel-user", project.ID, view.Workflow.ID); err != nil {
				t.Fatal(err)
			}
		}
		workspace, err := svc.NovelChapterWorkspace("novel-user", project.ID, chapterID)
		if err != nil || workspace.Chapter.Content != "" {
			t.Fatal("workflow bypassed author adoption", err)
		}
		candidate, err := svc.repo.NovelCandidate(project.ID, chapterID, view.Workflow.CandidateID)
		if err != nil {
			t.Fatal(err)
		}
		adopted, err := svc.AdoptNovelCandidate("novel-user", project.ID, chapterID, candidate.ID, AdoptNovelCandidateRequest{Revision: candidate.Revision, ChapterRevision: workspace.Chapter.Revision})
		if err != nil {
			t.Fatal(err)
		}
		view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "extract_story" && w.CurrentTaskID != "" })
		finishNovelWorkflowTaskTest(t, svc, db, view, `{"items":[{"category":"knowledge","title":"钥匙位置","content":"甲知道钥匙在塔中。","basis":"fact","evidence":[{"quote":"甲得知钥匙在塔中。"}]}]}`)
		view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "review_story" && w.Status == "waiting_author" })
		analysis, err := svc.repo.NovelStoryAnalysis(project.ID, view.Workflow.AnalysisID)
		if err != nil || analysis.ReviewedRevision != 0 || analysis.SourceRevision != adopted.Chapter.Revision {
			t.Fatal("workflow used an unadopted source or reviewed automatically", err)
		}
		for range 3 {
			if err := svc.advanceNovelWorkflow("novel-user", project.ID, view.Workflow.ID); err != nil {
				t.Fatal(err)
			}
		}
		unchanged, err := svc.NovelWorkflow("novel-user", project.ID, view.Workflow.ID)
		if err != nil || len(unchanged.Steps) != (index+1)*3 {
			t.Fatal("workflow continued before story review", err)
		}
		if _, err := svc.ReviewNovelStoryAnalysis("novel-user", project.ID, analysis.ID, NovelRevisionRequest{Revision: analysis.Revision}); err != nil {
			t.Fatal(err)
		}
	}
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Status == "completed" })
	if len(view.Steps) != 6 {
		t.Fatalf("unexpected paid task count %d", len(view.Steps))
	}
	var tasks []model.Task
	if err := db.Where("project_id = ?", project.ID).Order("created_at").Find(&tasks).Error; err != nil {
		t.Fatal(err)
	}
	if len(tasks) != 6 {
		t.Fatalf("duplicate tasks after pause/restart: %d", len(tasks))
	}
	foundPriorState := false
	for _, task := range tasks {
		if strings.Contains(task.Prompt, "甲知道钥匙在塔中。") {
			foundPriorState = true
		}
	}
	if !foundPriorState {
		t.Fatal("next chapter did not receive reviewed prior state")
	}
	encoded, _ := json.Marshal(view)
	if strings.Contains(string(encoded), "novel-draft-secret") || strings.Contains(string(encoded), "encryptedConfig") {
		t.Fatal("workflow exposed credentials")
	}
}

func TestNovelWorkflowSelectedStopPointsDoNotDispatchFollowingStep(t *testing.T) {
	for _, stopAfter := range []string{"candidate", "audit"} {
		t.Run(stopAfter, func(t *testing.T) {
			svc, db, req := newNovelDraftTestService(t)
			project, err := svc.CreateNovelProject("novel-user", req)
			if err != nil {
				t.Fatal(err)
			}
			chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{})
			if err != nil {
				t.Fatal(err)
			}
			view := startNovelWorkflowTest(t, svc, project.ID, NovelWorkflowRequest{RequestID: newID(), ChapterIDs: []string{chapter.ID}, Model: req.Settings.Model, Config: req.Config, Checks: []string{"style"}, StopAfter: stopAfter})
			view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.CurrentTaskID != "" })
			finishNovelWorkflowTaskTest(t, svc, db, view, "甲走进塔楼。")
			wantPhase, wantTasks := "audit", 1
			if stopAfter == "audit" {
				view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "audit" && w.CurrentTaskID != "" })
				finishNovelWorkflowTaskTest(t, svc, db, view, `{"issues":[]}`)
				wantPhase, wantTasks = "adopt", 2
			}
			view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Status == "paused" })
			if view.Workflow.Phase != wantPhase || view.Workflow.Reason != "stop_point" || view.Workflow.CurrentTaskID != "" || len(view.Steps) != wantTasks {
				t.Fatalf("workflow ignored %s stop point: %+v", stopAfter, view.Workflow)
			}
			for range 3 {
				if err := svc.advanceNovelWorkflow("novel-user", project.ID, view.Workflow.ID); err != nil {
					t.Fatal(err)
				}
			}
			unchanged, err := svc.NovelWorkflow("novel-user", project.ID, view.Workflow.ID)
			if err != nil || unchanged.Workflow.Status != "paused" || unchanged.Workflow.Phase != wantPhase || unchanged.Workflow.CurrentTaskID != "" || len(unchanged.Steps) != wantTasks {
				t.Fatal("worker resumed a selected stop point without confirmation", err)
			}
			var count int64
			if err := db.Model(&model.Task{}).Where("project_id = ?", project.ID).Count(&count).Error; err != nil || count != int64(wantTasks) {
				t.Fatal("stop point dispatched an extra task", err)
			}
			candidate, err := svc.repo.NovelCandidate(project.ID, chapter.ID, view.Workflow.CandidateID)
			if err != nil || candidate.Status != "ready" {
				t.Fatal("stop point changed the author's candidate decision", err)
			}
			storedChapter, err := svc.repo.GetNovelChapterByID(project.ID, chapter.ID)
			if err != nil || storedChapter.Content != "" || storedChapter.Revision != chapter.Revision {
				t.Fatal("stop point wrote the formal manuscript", err)
			}
		})
	}
}

func TestNovelWorkflowRollbackOwnershipAndTerminalGuard(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{})
	if err != nil {
		t.Fatal(err)
	}
	view := startNovelWorkflowTest(t, svc, project.ID, NovelWorkflowRequest{RequestID: newID(), ChapterIDs: []string{chapter.ID}, Model: req.Settings.Model, Config: req.Config, Checks: []string{"style"}, StopAfter: "range"})
	for _, action := range []func() error{
		func() error { _, err := svc.NovelWorkflow("other-user", project.ID, view.Workflow.ID); return err },
		func() error {
			_, err := svc.ControlNovelWorkflow("other-user", project.ID, view.Workflow.ID, NovelWorkflowControlRequest{Revision: view.Workflow.Revision, Action: "stop"})
			return err
		},
	} {
		if action() == nil {
			t.Fatal("foreign user controlled workflow")
		}
	}
	assertNovelWorkspaceError(t, svc.DeleteNovelProject("other-user", project.ID), 404)
	deleteErr := svc.DeleteNovelProject("novel-user", project.ID)
	assertNovelWorkspaceError(t, deleteErr, 400)
	if !strings.Contains(deleteErr.Error(), "连续写作") {
		t.Fatalf("workflow deletion guard did not explain recovery: %v", deleteErr)
	}
	callback := "novel-workflow:test-checkpoint"
	if err := db.Callback().Create().Before("gorm:create").Register(callback, func(tx *gorm.DB) {
		if tx.Statement.Table == "novel_workflow_steps" {
			tx.AddError(errors.New("checkpoint rejected"))
		}
	}); err != nil {
		t.Fatal(err)
	}
	_ = svc.advanceNovelWorkflow("novel-user", project.ID, view.Workflow.ID)
	if err := db.Callback().Create().Remove(callback); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{&model.Task{}, &model.NovelChapterCandidate{}, &model.NovelWorkflowStep{}, &model.BillingOrder{}} {
		var count int64
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("checkpoint rollback leaked %T count=%d %v", row, count, err)
		}
	}
	view, err = svc.NovelWorkflow("novel-user", project.ID, view.Workflow.ID)
	if err != nil {
		t.Fatal(err)
	}
	view = controlNovelWorkflowTest(t, svc, view, "stop")
	for range 3 {
		if err := svc.advanceNovelWorkflow("novel-user", project.ID, view.Workflow.ID); err != nil {
			t.Fatal(err)
		}
	}
	var count int64
	if err := db.Model(&model.Task{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("cancelled workflow restarted", err)
	}
	if _, err := svc.ControlNovelWorkflow("novel-user", project.ID, view.Workflow.ID, NovelWorkflowControlRequest{Revision: view.Workflow.Revision, Action: "resume"}); err == nil {
		t.Fatal("terminal workflow resumed")
	}
	if err := svc.DeleteNovelProject("novel-user", project.ID); err != nil {
		t.Fatal("ended workflow prevented project deletion", err)
	}
	if _, err := svc.repo.GetNovelProject("novel-user", project.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("deleted project remained accessible: %v", err)
	}
	for _, row := range []any{&model.NovelChapter{}, &model.NovelChapterVersion{}, &model.NovelWorkflow{}, &model.NovelWorkflowStep{}} {
		if err := db.Model(row).Where("project_id = ?", project.ID).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("project deletion left %T count=%d %v", row, count, err)
		}
	}
}

func TestNovelWorkflowConcurrentDispatchAndAuditGate(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{})
	if err != nil {
		t.Fatal(err)
	}
	view := startNovelWorkflowTest(t, svc, project.ID, NovelWorkflowRequest{RequestID: newID(), ChapterIDs: []string{chapter.ID}, Model: req.Settings.Model, Config: req.Config, Checks: []string{"style"}, StopAfter: "range"})
	other := &Service{repo: repository.New(db), dataDir: svc.dataDir, coordinator: svc.coordinator}
	start := make(chan struct{})
	results := make(chan error, 2)
	for _, worker := range []*Service{svc, other} {
		go func(worker *Service) {
			<-start
			results <- worker.advanceNovelWorkflow("novel-user", project.ID, view.Workflow.ID)
		}(worker)
	}
	close(start)
	for range 2 {
		if err := <-results; err != nil && !errors.Is(err, repository.ErrCreationConflict) {
			t.Fatal(err)
		}
	}
	view, err = svc.NovelWorkflow("novel-user", project.ID, view.Workflow.ID)
	if err != nil || len(view.Steps) != 1 {
		t.Fatal("concurrent scheduler created multiple steps", err)
	}
	finishNovelWorkflowTaskTest(t, svc, db, view, "甲走进塔楼。")
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "audit" && w.CurrentTaskID != "" })
	finishNovelWorkflowTaskTest(t, svc, db, view, `{"issues":[{"check":"style","severity":"high","title":"需核对","description":"请作者核对本章措辞。","suggestion":"检查后决定是否保留。","evidence":[]}]}`)
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool {
		return w.CurrentTaskID == "" && (w.Status == "waiting_author" || w.Status == "blocked")
	})
	candidate, err := svc.repo.NovelCandidate(project.ID, chapter.ID, view.Workflow.CandidateID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, AdoptNovelCandidateRequest{Revision: candidate.Revision, ChapterRevision: chapter.Revision}); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		if err := svc.advanceNovelWorkflow("novel-user", project.ID, view.Workflow.ID); err != nil {
			t.Fatal(err)
		}
	}
	view, err = svc.NovelWorkflow("novel-user", project.ID, view.Workflow.ID)
	if err != nil || len(view.Steps) != 2 || view.Workflow.CurrentTaskID != "" {
		t.Fatal("unresolved high issue bypassed gate", err)
	}
	report, err := svc.repo.NovelAuditReport(project.ID, view.Workflow.ReportID)
	if err != nil || len(report.Issues) != 1 {
		t.Fatal("audit issue missing", err)
	}
	if _, err := svc.UpdateNovelAuditIssue("novel-user", project.ID, report.ID, report.Issues[0].ID, UpdateNovelAuditIssueRequest{Revision: report.Revision, Status: "dismissed", Note: "作者确认有意保留"}); err != nil {
		t.Fatal(err)
	}
	if view.Workflow.Status == "blocked" {
		view = controlNovelWorkflowTest(t, svc, view, "resume")
	}
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "extract_story" && w.CurrentTaskID != "" })
	view = controlNovelWorkflowTest(t, svc, view, "stop")
	for range 3 {
		if err := svc.advanceNovelWorkflow("novel-user", project.ID, view.Workflow.ID); err != nil {
			t.Fatal(err)
		}
	}
	view, err = svc.NovelWorkflow("novel-user", project.ID, view.Workflow.ID)
	if err != nil || view.Workflow.Status != "cancelled" || len(view.Steps) != 3 {
		t.Fatal("stop did not remain terminal", err)
	}
	if _, err := svc.RetryTask("novel-user", view.Steps[2].TaskID); err == nil {
		t.Fatal("generic retry bypassed workflow budget and attempt admission")
	}
}

func TestNovelWorkflowLimitedCoverageRequiresExplicitConfirmation(t *testing.T) {
	for _, highIssue := range []bool{false, true} {
		t.Run(fmt.Sprintf("high_issue_%t", highIssue), func(t *testing.T) {
			svc, db, req := newNovelDraftTestService(t)
			project, err := svc.CreateNovelProject("novel-user", req)
			if err != nil {
				t.Fatal(err)
			}
			chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{})
			if err != nil {
				t.Fatal(err)
			}
			view := startNovelWorkflowTest(t, svc, project.ID, NovelWorkflowRequest{RequestID: newID(), ChapterIDs: []string{chapter.ID}, Model: req.Settings.Model, Config: req.Config, Checks: []string{"outline", "style"}, StopAfter: "range"})
			view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.CurrentTaskID != "" })
			finishNovelWorkflowTaskTest(t, svc, db, view, "甲走进塔楼。")
			view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "audit" && w.CurrentTaskID != "" })
			output := `{"issues":[]}`
			if highIssue {
				output = `{"issues":[{"check":"style","severity":"high","title":"请核对措辞","description":"需要作者判断的表达。","suggestion":"核对后决定是否保留。","evidence":[]}]}`
			}
			finishNovelWorkflowTaskTest(t, svc, db, view, output)
			view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Status == "blocked" && w.Reason == "audit_review" })
			if len(view.Steps) != 2 || view.Workflow.CurrentTaskID != "" || view.Workflow.AcceptedAuditRevision != 0 {
				t.Fatal("limited audit coverage was accepted automatically")
			}
			candidate, err := svc.repo.NovelCandidate(project.ID, chapter.ID, view.Workflow.CandidateID)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, AdoptNovelCandidateRequest{Revision: candidate.Revision, ChapterRevision: chapter.Revision}); err != nil {
				t.Fatal(err)
			}
			view = controlNovelWorkflowTest(t, svc, view, "pause")
			resume := NovelWorkflowControlRequest{Revision: view.Workflow.Revision, Action: "resume"}
			if _, err := svc.ControlNovelWorkflow("novel-user", project.ID, view.Workflow.ID, resume); err == nil {
				t.Fatal("resume without a preview bypassed audit confirmation")
			}
			if highIssue {
				if _, err := svc.PreviewNovelWorkflowControl("novel-user", project.ID, view.Workflow.ID, resume); err == nil {
					t.Fatal("pause/resume bypassed an unresolved high issue")
				}
				for range 3 {
					if err := svc.advanceNovelWorkflow("novel-user", project.ID, view.Workflow.ID); err != nil {
						t.Fatal(err)
					}
				}
				report, err := svc.repo.NovelAuditReport(project.ID, view.Workflow.ReportID)
				if err != nil || len(report.Issues) != 1 || report.Issues[0].Status != "open" {
					t.Fatal("workflow changed the author's issue decision", err)
				}
				if _, err := svc.UpdateNovelAuditIssue("novel-user", project.ID, report.ID, report.Issues[0].ID, UpdateNovelAuditIssueRequest{Revision: report.Revision, Status: "dismissed", Note: "作者核对后保留"}); err != nil {
					t.Fatal(err)
				}
			}
			preview, err := svc.PreviewNovelWorkflowControl("novel-user", project.ID, view.Workflow.ID, resume)
			if err != nil {
				t.Fatal(err)
			}
			limited := false
			for _, coverage := range preview.AuditCoverage {
				if coverage.Check == "outline" && coverage.Status == "not_checked" {
					limited = true
				}
			}
			if !limited || preview.HighIssueCount != 0 {
				t.Fatal("control preview did not expose actual audit limitations")
			}
			for range 3 {
				if err := svc.advanceNovelWorkflow("novel-user", project.ID, view.Workflow.ID); err != nil {
					t.Fatal(err)
				}
			}
			unchanged, err := svc.NovelWorkflow("novel-user", project.ID, view.Workflow.ID)
			if err != nil || unchanged.Workflow.AcceptedAuditRevision != 0 || unchanged.Workflow.CurrentTaskID != "" || len(unchanged.Steps) != 2 {
				t.Fatal("preview accepted coverage or dispatched a task", err)
			}
			var taskCount int64
			if err := db.Model(&model.Task{}).Where("project_id = ?", project.ID).Count(&taskCount).Error; err != nil || taskCount != 2 {
				t.Fatal("audit gate created an unapproved task", err)
			}
			resume.PreviewToken = preview.PreviewToken
			view, err = svc.ControlNovelWorkflow("novel-user", project.ID, view.Workflow.ID, resume)
			if err != nil {
				t.Fatal(err)
			}
			report, err := svc.repo.NovelAuditReport(project.ID, view.Workflow.ReportID)
			if err != nil || view.Workflow.AcceptedAuditRevision != report.Revision {
				t.Fatal("confirmation did not bind the reviewed report version", err)
			}
			view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "extract_story" && w.CurrentTaskID != "" })
			if len(view.Steps) != 3 {
				t.Fatal("confirmation did not dispatch exactly one extraction")
			}
			if highIssue {
				reopened, err := svc.UpdateNovelAuditIssue("novel-user", project.ID, report.ID, report.Issues[0].ID, UpdateNovelAuditIssueRequest{Revision: report.Revision, Status: "open", Note: "提取期间重新发现需要核对的问题"})
				if err != nil {
					t.Fatal(err)
				}
				finishNovelWorkflowTaskTest(t, svc, db, view, `{"items":[{"category":"event","title":"进入塔楼","content":"甲走进塔楼。","basis":"fact","evidence":[{"quote":"甲走进塔楼。"}]}]}`)
				view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "review_story" && w.Status == "blocked" })
				if view.Workflow.Reason != "audit_review" || len(view.Steps) != 3 || view.Workflow.CurrentTaskID != "" {
					t.Fatal("reopened high issue did not block the story review gate")
				}
				analysis, err := svc.repo.NovelStoryAnalysis(project.ID, view.Workflow.AnalysisID)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := svc.ReviewNovelStoryAnalysis("novel-user", project.ID, analysis.ID, NovelRevisionRequest{Revision: analysis.Revision}); err != nil {
					t.Fatal(err)
				}
				resume = NovelWorkflowControlRequest{Revision: view.Workflow.Revision, Action: "resume"}
				if _, err := svc.PreviewNovelWorkflowControl("novel-user", project.ID, view.Workflow.ID, resume); err == nil {
					t.Fatal("reviewed story bypassed the reopened high issue")
				}
				for range 3 {
					if err := svc.advanceNovelWorkflow("novel-user", project.ID, view.Workflow.ID); err != nil {
						t.Fatal(err)
					}
				}
				unchanged, err = svc.NovelWorkflow("novel-user", project.ID, view.Workflow.ID)
				if err != nil || unchanged.Workflow.Status != "blocked" || unchanged.Workflow.Phase != "review_story" || len(unchanged.Steps) != 3 {
					t.Fatal("reopened issue allowed workflow completion", err)
				}
				resolved, err := svc.UpdateNovelAuditIssue("novel-user", project.ID, report.ID, report.Issues[0].ID, UpdateNovelAuditIssueRequest{Revision: reopened.Revision, Status: "dismissed", Note: "作者再次核对后保留"})
				if err != nil {
					t.Fatal(err)
				}
				view = controlNovelWorkflowTest(t, svc, unchanged, "resume")
				if view.Workflow.AcceptedAuditRevision != resolved.Revision {
					t.Fatal("story review resume reused outdated audit coverage confirmation")
				}
				view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Status == "completed" })
				if len(view.Steps) != 3 {
					t.Fatal("author gate recovery repeated a completed paid step")
				}
			}
		})
	}
}

func TestNovelWorkflowAuthorCandidateActionsRequireExplicitRecovery(t *testing.T) {
	for _, scenario := range []string{"adopt_before_checkpoint", "discard_before_checkpoint", "discard_waiting_adopt"} {
		t.Run(scenario, func(t *testing.T) {
			svc, db, req := newNovelDraftTestService(t)
			project, err := svc.CreateNovelProject("novel-user", req)
			if err != nil {
				t.Fatal(err)
			}
			chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{})
			if err != nil {
				t.Fatal(err)
			}
			view := startNovelWorkflowTest(t, svc, project.ID, NovelWorkflowRequest{RequestID: newID(), ChapterIDs: []string{chapter.ID}, Model: req.Settings.Model, Config: req.Config, Checks: []string{"style"}, StopAfter: "range"})
			view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.CurrentTaskID != "" })
			finishNovelWorkflowTaskTest(t, svc, db, view, "甲走进塔楼。")
			expectedSteps := 1
			if scenario == "discard_waiting_adopt" {
				view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "audit" && w.CurrentTaskID != "" })
				finishNovelWorkflowTaskTest(t, svc, db, view, `{"issues":[]}`)
				view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "adopt" && w.Status == "waiting_author" })
				expectedSteps = 2
			}
			candidate, err := svc.repo.NovelCandidate(project.ID, chapter.ID, view.Workflow.CandidateID)
			if err != nil {
				t.Fatal(err)
			}
			action, reason, phase, candidateStatus := "retry", "candidate_discarded", "generate", "discarded"
			if scenario == "adopt_before_checkpoint" {
				action, reason, phase, candidateStatus = "use_current", "source_changed", "audit", "adopted"
				if _, err := svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, AdoptNovelCandidateRequest{Revision: candidate.Revision, ChapterRevision: chapter.Revision}); err != nil {
					t.Fatal(err)
				}
			} else if _, err := svc.DiscardNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, NovelRevisionRequest{Revision: candidate.Revision}); err != nil {
				t.Fatal(err)
			}
			view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Status == "blocked" })
			if view.Workflow.Reason != reason || view.Workflow.Phase != phase || view.Workflow.CurrentTaskID != "" || len(view.Steps) != expectedSteps || view.Steps[0].Status != "ready" || view.Steps[0].Error != "" {
				t.Fatalf("author action was misclassified as task failure: %+v %+v", view.Workflow, view.Steps)
			}
			for range 3 {
				if err := svc.advanceNovelWorkflow("novel-user", project.ID, view.Workflow.ID); err != nil {
					t.Fatal(err)
				}
			}
			var taskCount int64
			if err := db.Model(&model.Task{}).Where("project_id = ?", project.ID).Count(&taskCount).Error; err != nil || taskCount != int64(expectedSteps) {
				t.Fatal("author action caused automatic generation or audit retry", err)
			}
			control := NovelWorkflowControlRequest{Revision: view.Workflow.Revision, Action: action}
			if _, err := svc.ControlNovelWorkflow("novel-user", project.ID, view.Workflow.ID, control); err == nil {
				t.Fatal("recovery without preview was accepted")
			}
			view = controlNovelWorkflowTest(t, svc, view, action)
			view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == phase && w.CurrentTaskID != "" })
			if len(view.Steps) != expectedSteps+1 {
				t.Fatal("explicit recovery did not dispatch exactly one task")
			}
			old, err := svc.repo.NovelCandidate(project.ID, chapter.ID, candidate.ID)
			if err != nil || old.Status != candidateStatus {
				t.Fatal("recovery overwrote the original candidate decision", err)
			}
			if action == "use_current" {
				report, err := svc.repo.NovelAuditReport(project.ID, view.Workflow.ReportID)
				if err != nil || report.SourceCandidateID != "" || report.SourceContentHash != novelStoryContentHash(candidate.Content) || !view.Workflow.UseCurrent {
					t.Fatal("early adoption recovery did not audit formal manuscript", err)
				}
			} else if view.Workflow.CandidateID == candidate.ID {
				t.Fatal("retry reused the discarded candidate")
			}
		})
	}
}

func TestNovelWorkflowPreviousStoryReplacementRequiresExplicitPreview(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	first, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{})
	if err != nil {
		t.Fatal(err)
	}
	second, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{})
	if err != nil {
		t.Fatal(err)
	}
	view := startNovelWorkflowTest(t, svc, project.ID, NovelWorkflowRequest{RequestID: newID(), ChapterIDs: []string{first.ID, second.ID}, Model: req.Settings.Model, Config: req.Config, Checks: []string{"style"}, StopAfter: "chapter"})
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.CurrentTaskID != "" })
	finishNovelWorkflowTaskTest(t, svc, db, view, "甲得知钥匙在旧塔。")
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "audit" && w.CurrentTaskID != "" })
	finishNovelWorkflowTaskTest(t, svc, db, view, `{"issues":[]}`)
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "adopt" && w.Status == "waiting_author" })
	candidate, err := svc.repo.NovelCandidate(project.ID, first.ID, view.Workflow.CandidateID)
	if err != nil {
		t.Fatal(err)
	}
	adopted, err := svc.AdoptNovelCandidate("novel-user", project.ID, first.ID, candidate.ID, AdoptNovelCandidateRequest{Revision: candidate.Revision, ChapterRevision: first.Revision})
	if err != nil {
		t.Fatal(err)
	}
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "extract_story" && w.CurrentTaskID != "" })
	finishNovelWorkflowTaskTest(t, svc, db, view, `{"items":[{"category":"knowledge","title":"钥匙位置","content":"甲知道钥匙位于旧塔。","basis":"fact","evidence":[{"quote":"甲得知钥匙在旧塔。"}]}]}`)
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "review_story" && w.Status == "waiting_author" })
	oldAnalysis, err := svc.repo.NovelStoryAnalysis(project.ID, view.Workflow.AnalysisID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ReviewNovelStoryAnalysis("novel-user", project.ID, oldAnalysis.ID, NovelRevisionRequest{Revision: oldAnalysis.Revision}); err != nil {
		t.Fatal(err)
	}
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "next_chapter" && w.Status == "paused" })
	if view.Workflow.Reason != "stop_point" || view.Workflow.ChapterID != first.ID || view.Workflow.CurrentIndex != 0 || view.Workflow.CurrentTaskID != "" || len(view.Steps) != 3 {
		t.Fatal("chapter stop point advanced before explicit confirmation")
	}
	for range 3 {
		if err := svc.advanceNovelWorkflow("novel-user", project.ID, view.Workflow.ID); err != nil {
			t.Fatal(err)
		}
	}
	stopped, err := svc.NovelWorkflow("novel-user", project.ID, view.Workflow.ID)
	if err != nil || stopped.Workflow.Phase != "next_chapter" || stopped.Workflow.Status != "paused" || stopped.Workflow.ChapterID != first.ID || stopped.Workflow.CurrentTaskID != "" || len(stopped.Steps) != 3 {
		t.Fatal("worker crossed the selected chapter stop point", err)
	}
	var stoppedTaskCount int64
	if err := db.Model(&model.Task{}).Where("project_id = ?", project.ID).Count(&stoppedTaskCount).Error; err != nil || stoppedTaskCount != 3 {
		t.Fatal("chapter stop point dispatched a second-chapter task", err)
	}
	view = controlNovelWorkflowTest(t, svc, stopped, "resume")
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool {
		return w.ChapterID == second.ID && w.Phase == "generate" && w.CurrentTaskID == ""
	})
	view = controlNovelWorkflowTest(t, svc, view, "pause")
	resume := NovelWorkflowControlRequest{Revision: view.Workflow.Revision, Action: "resume"}
	oldPreview, err := svc.PreviewNovelWorkflowControl("novel-user", project.ID, view.Workflow.ID, resume)
	if err != nil {
		t.Fatal(err)
	}
	first, err = svc.SaveNovelChapter("novel-user", project.ID, first.ID, SaveNovelChapterRequest{Revision: adopted.Chapter.Revision, Title: adopted.Chapter.Title, Content: "甲得知钥匙在北港。"})
	if err != nil {
		t.Fatal(err)
	}
	replacement, err := svc.GenerateNovelStoryAnalysis("novel-user", project.ID, first.ID, GenerateNovelStoryRequest{Revision: first.Revision, RequestID: newID(), Config: req.Config})
	if err != nil {
		t.Fatal(err)
	}
	result, _ := json.Marshal(map[string]string{"text": `{"items":[{"category":"knowledge","title":"钥匙新位置","content":"甲知道钥匙位于北港。","basis":"fact","evidence":[{"quote":"甲得知钥匙在北港。"}]}]}`})
	if err := db.Model(&model.Task{}).Where("id = ?", replacement.Task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(result)}).Error; err != nil {
		t.Fatal(err)
	}
	newAnalysis, err := svc.NovelStoryAnalysis("novel-user", project.ID, replacement.Analysis.ID)
	if err != nil || newAnalysis.Analysis.Status != "ready" {
		t.Fatal("replacement story was not parsed", err)
	}
	if _, err := svc.PreviewNovelWorkflowControl("novel-user", project.ID, view.Workflow.ID, resume); err == nil {
		t.Fatal("control preview selected an unreviewed replacement")
	}
	if _, err := svc.ReviewNovelStoryAnalysis("novel-user", project.ID, newAnalysis.Analysis.ID, NovelRevisionRequest{Revision: newAnalysis.Analysis.Revision}); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		if err := svc.advanceNovelWorkflow("novel-user", project.ID, view.Workflow.ID); err != nil {
			t.Fatal(err)
		}
	}
	unchanged, err := svc.NovelWorkflow("novel-user", project.ID, view.Workflow.ID)
	if err != nil || len(unchanged.Steps) != 3 || unchanged.Workflow.CurrentTaskID != "" || unchanged.Workflow.PreviousStoryRef == nil || unchanged.Workflow.PreviousStoryRef.AnalysisID != oldAnalysis.ID {
		t.Fatal("worker silently replaced the previous story source", err)
	}
	resume.PreviewToken = oldPreview.PreviewToken
	if _, err := svc.ControlNovelWorkflow("novel-user", project.ID, view.Workflow.ID, resume); err == nil {
		t.Fatal("old approval accepted a different previous-chapter analysis")
	}
	resume.PreviewToken = ""
	preview, err := svc.PreviewNovelWorkflowControl("novel-user", project.ID, view.Workflow.ID, resume)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, reference := range preview.Preview.References {
		if reference.Kind == "story" && reference.ID == newAnalysis.Analysis.ID && reference.Revision == newAnalysis.Analysis.Revision {
			found = true
		}
	}
	if !found || !strings.Contains(preview.Preview.Prompt, "甲知道钥匙位于北港。") || strings.Contains(preview.Preview.Prompt, "甲知道钥匙位于旧塔。") {
		t.Fatal("replacement preview did not expose the new source and content")
	}
	unchanged, err = svc.NovelWorkflow("novel-user", project.ID, view.Workflow.ID)
	if err != nil || unchanged.Workflow.PreviousStoryRef == nil || unchanged.Workflow.PreviousStoryRef.AnalysisID != oldAnalysis.ID || len(unchanged.Steps) != 3 {
		t.Fatal("preview persisted the replacement before author confirmation", err)
	}
	var count int64
	if err := db.Model(&model.Task{}).Where("project_id = ?", project.ID).Count(&count).Error; err != nil || count != 4 {
		t.Fatal("paused flow created a second-chapter task", err)
	}
	resume.PreviewToken = preview.PreviewToken
	view, err = svc.ControlNovelWorkflow("novel-user", project.ID, view.Workflow.ID, resume)
	if err != nil || view.Workflow.PreviousStoryRef == nil || view.Workflow.PreviousStoryRef.AnalysisID != newAnalysis.Analysis.ID {
		t.Fatal("confirmed replacement was not persisted", err)
	}
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.ChapterID == second.ID && w.CurrentTaskID != "" })
	task, err := svc.repo.Task(view.Workflow.CurrentTaskID)
	if err != nil || !strings.Contains(task.Prompt, "甲知道钥匙位于北港。") || strings.Contains(task.Prompt, "甲知道钥匙位于旧塔。") || len(view.Steps) != 4 {
		t.Fatal("resumed generation did not use exactly the confirmed replacement", err)
	}
}

func TestNovelWorkflowBudgetCountsSettledAndUncertainOrders(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	if err := db.Model(&model.SystemSetting{}).Where("key = ?", featureAvailabilitySettingKey).Update("value_json", `{"novelEnabled":true,"frontendModelsEnabled":false,"creditsEnabled":true}`).Error; err != nil {
		t.Fatal(err)
	}
	capability, _ := json.Marshal(DefaultModelCapabilityConfigForModel("chat-completion", "novel-text"))
	for _, row := range []any{
		&model.ModelChannel{ID: "workflow-paid-channel", Name: "Paid", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: "https://example.com", APIKey: "novel-draft-secret", APIFormat: "openai"},
		&model.ChannelModel{ID: "workflow-paid-model", ChannelID: "workflow-paid-channel", ModelKey: "novel-text", Capability: "text", Protocol: "chat-completion", Enabled: true, PriceConfigured: true, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, CapabilityConfigJSON: string(capability)},
		&model.ChannelModelPriceTier{ID: "workflow-paid-tier", ChannelModelID: "workflow-paid-model", SelectorKey: `{}`, SelectorJSON: `{}`, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, Enabled: true, PriceConfigured: true},
		&model.CreditAccount{UserID: "novel-user", AvailableMicrocredits: 100},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	req.Settings.Model.ChannelID = "workflow-paid-channel"
	req.Config = map[string]any{"channelId": "workflow-paid-channel", "model": "novel-text"}
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{})
	if err != nil {
		t.Fatal(err)
	}
	view := startNovelWorkflowTest(t, svc, project.ID, NovelWorkflowRequest{RequestID: newID(), ChapterIDs: []string{chapter.ID}, Model: req.Settings.Model, Config: req.Config, BudgetMicrocredits: 15, Checks: []string{"style"}, StopAfter: "range"})
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.CurrentTaskID != "" })
	firstID := view.Workflow.CurrentTaskID
	var order model.BillingOrder
	if err := db.First(&order, "task_id = ?", firstID).Error; err != nil {
		t.Fatal(err)
	}
	if !order.ChargeLimitSet || order.ChargeLimitMicrocredits > 15 {
		t.Fatal("workflow omitted per-task charge cap")
	}
	finishNovelWorkflowTaskTest(t, svc, db, view, "本章候选正文。")
	if err := db.Model(&model.BillingOrder{}).Where("id = ?", order.ID).Updates(map[string]any{"status": model.BillingStatusUncertain}).Error; err != nil {
		t.Fatal(err)
	}
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Status == "blocked" })
	if len(view.Steps) != 1 || view.HeldMicrocredits != 15 || view.FrozenMicrocredits != 10 {
		t.Fatal("uncertain cost was released or allowed another task")
	}
	for _, budget := range []int64{0, view.HeldMicrocredits - 1} {
		control := NovelWorkflowControlRequest{Revision: view.Workflow.Revision, Action: "resume", BudgetMicrocredits: &budget}
		if _, err := svc.PreviewNovelWorkflowControl("novel-user", project.ID, view.Workflow.ID, control); err == nil {
			t.Fatalf("preview accepted budget %d below uncertain authorization %d", budget, view.HeldMicrocredits)
		}
	}
	if err := db.Model(&model.BillingOrder{}).Where("id = ?", order.ID).Updates(map[string]any{"status": model.BillingStatusSettled, "actual_amount_microcredits": 10}).Error; err != nil {
		t.Fatal(err)
	}
	view, err = svc.NovelWorkflow("novel-user", project.ID, view.Workflow.ID)
	if err != nil || view.SpentMicrocredits != 10 || view.RemainingMicrocredits != 5 {
		t.Fatal("settled spend projected incorrectly", err)
	}
	for _, budget := range []int64{9, 0} {
		control := NovelWorkflowControlRequest{Revision: view.Workflow.Revision, Action: "resume", BudgetMicrocredits: &budget}
		if _, err := svc.PreviewNovelWorkflowControl("novel-user", project.ID, view.Workflow.ID, control); err == nil {
			t.Fatalf("preview accepted budget %d below already settled spend", budget)
		}
	}
	unchanged, err := svc.NovelWorkflow("novel-user", project.ID, view.Workflow.ID)
	if err != nil || unchanged.Workflow.BudgetMicrocredits != 15 || len(unchanged.Steps) != 1 {
		t.Fatal("rejected budget adjustment changed the flow", err)
	}
	view = controlNovelWorkflowTest(t, svc, view, "resume")
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Status == "blocked" })
	if len(view.Steps) != 1 {
		t.Fatal("admitted quote above remaining budget")
	}
	newBudget := int64(30)
	control := NovelWorkflowControlRequest{Revision: view.Workflow.Revision, Action: "resume", BudgetMicrocredits: &newBudget}
	preview, err := svc.PreviewNovelWorkflowControl("novel-user", project.ID, view.Workflow.ID, control)
	if err != nil {
		t.Fatal(err)
	}
	control.PreviewToken = preview.PreviewToken
	view, err = svc.ControlNovelWorkflow("novel-user", project.ID, view.Workflow.ID, control)
	if err != nil {
		t.Fatal(err)
	}
	view = advanceNovelWorkflowTest(t, svc, view, func(w *model.NovelWorkflow) bool { return w.Phase == "audit" && w.CurrentTaskID != "" })
	if len(view.Steps) != 2 || view.SpentMicrocredits+view.HeldMicrocredits > newBudget {
		t.Fatal("increased budget did not bound cumulative costs")
	}
	if err := db.Model(&model.BillingOrder{}).Where("id = ?", order.ID).Updates(map[string]any{"status": model.BillingStatusRefunded, "refunded_amount_microcredits": 10}).Error; err != nil {
		t.Fatal(err)
	}
	view, err = svc.NovelWorkflow("novel-user", project.ID, view.Workflow.ID)
	if err != nil || view.SpentMicrocredits != 0 {
		t.Fatal("confirmed refund still counted as spend", err)
	}
}

func TestNovelCandidateAuditFreezesCandidateAndNeverInspectsManuscript(t *testing.T) {
	svc, db, request := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", request)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "MANUSCRIPT_NOT_AUDITED"})
	if err != nil {
		t.Fatal(err)
	}
	candidate := &model.NovelChapterCandidate{ID: newID(), ProjectID: project.ID, ChapterID: chapter.ID, RequestID: newID(), RequestHash: "candidate-audit", BaseRevision: chapter.Revision, Revision: 1, Status: "ready", Content: "😀甲走进塔楼。甲走进塔楼。"}
	if err := db.Create(candidate).Error; err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelAuditRequest{Revision: chapter.Revision, CandidateID: candidate.ID, CandidateRevision: candidate.Revision, RequestID: newID(), Config: request.Config, Checks: []string{"repetition"}}
	preview, err := svc.PreviewNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(preview.Prompt, candidate.Content) || strings.Contains(preview.Prompt, chapter.Content) {
		t.Fatal("candidate audit used formal manuscript")
	}
	input.SourcesHash = preview.SourcesHash
	generated, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if generated.Report.SourceCandidateID != candidate.ID || generated.Report.SourceCandidateRevision != candidate.Revision || generated.Report.SourceContentHash != novelStoryContentHash(candidate.Content) {
		t.Fatal("candidate identity missing from report")
	}
	if _, err := svc.SaveNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, SaveNovelCandidateRequest{Revision: candidate.Revision, Content: "作者改过的候选"}); err != nil {
		t.Fatal(err)
	}
	output := fmt.Sprintf(`{"issues":[{"check":"repetition","severity":"low","title":"重复","description":"同一句出现两次","suggestion":"核对重复","evidence":[{"source":"candidate","sourceId":%q,"quote":"甲走进塔楼。"}]}]}`, candidate.ID)
	encoded, _ := json.Marshal(map[string]string{"text": output})
	if err := db.Model(&model.Task{}).Where("id = ?", generated.Task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(encoded)}).Error; err != nil {
		t.Fatal(err)
	}
	view, err := svc.NovelAuditReport("novel-user", project.ID, generated.Report.ID)
	if err != nil {
		t.Fatal(err)
	}
	if view.Report.Status != "ready" || !view.Report.Stale || view.SourceContent != candidate.Content || len(view.Report.Issues) != 1 {
		t.Fatalf("late result lost original candidate: %+v", view)
	}
	if view.Report.Issues[0].Evidence[0].Source != "candidate" || view.Report.Issues[0].Evidence[0].From != 2 {
		t.Fatal("candidate evidence was located in the wrong source")
	}
	current, err := svc.repo.GetNovelChapterByID(project.ID, chapter.ID)
	if err != nil || current.Content != chapter.Content || current.Revision != chapter.Revision {
		t.Fatal("audit changed formal manuscript", err)
	}
	input.RequestID = newID()
	if _, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input); err == nil {
		t.Fatal("stale candidate source admitted")
	}
	if _, err := novelAuditEvidenceContent(view.Report, candidate.Content, model.NovelAuditEvidence{Source: "current", SourceID: chapter.ID, Quote: "MANUSCRIPT_NOT_AUDITED"}); err == nil {
		t.Fatal("candidate report accepted formal manuscript evidence")
	}
	exported, err := svc.ExportNovelProject(context.Background(), "novel-user", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(exported.Audits) != 1 || exported.Audits[0].SourceContent != candidate.Content || exported.Audits[0].SourceCandidateID != candidate.ID {
		t.Fatal("export lost frozen candidate source")
	}
	packageJSON, err := json.Marshal(exported)
	if err != nil {
		t.Fatal(err)
	}
	importPreview, err := svc.PreviewNovelProjectImport(context.Background(), "other-user", NovelProjectImportPreviewRequest{Package: packageJSON})
	if err != nil || !importPreview.CanImport {
		t.Fatalf("candidate audit package rejected: %+v %v", importPreview, err)
	}
	imported, err := svc.ImportNovelProject(context.Background(), "other-user", NovelProjectImportRequest{Package: packageJSON, Name: "候选审校导入", RequestID: newID(), PackageHash: importPreview.PackageHash})
	if err != nil {
		t.Fatal(err)
	}
	copyPackage, err := svc.ExportNovelProject(context.Background(), "other-user", imported.ProjectID)
	if err != nil {
		t.Fatal(err)
	}
	if len(copyPackage.Audits) != 1 || len(copyPackage.ChapterCandidates) != 1 {
		t.Fatal("import lost candidate audit records")
	}
	copyReport := copyPackage.Audits[0]
	if copyReport.SourceCandidateID == candidate.ID || copyReport.SourceCandidateID != copyPackage.ChapterCandidates[0].ID || copyReport.Issues[0].Evidence[0].SourceID != copyReport.SourceCandidateID || copyReport.SourceContent != candidate.Content {
		t.Fatal("import did not remap frozen candidate evidence")
	}
	exported.Audits[0].SourceContent = "伪造的来源"
	packageJSON, _ = json.Marshal(exported)
	invalid, err := svc.PreviewNovelProjectImport(context.Background(), "other-user", NovelProjectImportPreviewRequest{Package: packageJSON})
	if err != nil || invalid.CanImport {
		t.Fatal("tampered frozen candidate accepted", err)
	}
}

func TestNovelCandidateAuditRemainsValidAfterExactAdoption(t *testing.T) {
	svc, db, request := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", request)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{})
	if err != nil {
		t.Fatal(err)
	}
	candidate := &model.NovelChapterCandidate{ID: newID(), ProjectID: project.ID, ChapterID: chapter.ID, RequestID: newID(), RequestHash: "adoption-audit", BaseRevision: chapter.Revision, Revision: 1, Status: "ready", Content: "作者决定采用这段候选正文。"}
	if err := db.Create(candidate).Error; err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelAuditRequest{Revision: chapter.Revision, CandidateID: candidate.ID, CandidateRevision: candidate.Revision, RequestID: newID(), Config: request.Config, Checks: []string{"style"}}
	preview, err := svc.PreviewNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	input.SourcesHash = preview.SourcesHash
	generated, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", generated.Task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"text":"{\"issues\":[]}"}`}).Error; err != nil {
		t.Fatal(err)
	}
	view, err := svc.NovelAuditReport("novel-user", project.ID, generated.Report.ID)
	if err != nil || view.Report.Status != "ready" || view.Report.Stale {
		t.Fatal("candidate report not ready", err)
	}
	adopted, err := svc.AdoptNovelCandidate("novel-user", project.ID, chapter.ID, candidate.ID, AdoptNovelCandidateRequest{Revision: candidate.Revision, ChapterRevision: chapter.Revision})
	if err != nil {
		t.Fatal(err)
	}
	view, err = svc.NovelAuditReport("novel-user", project.ID, generated.Report.ID)
	if err != nil || view.Report.Stale {
		t.Fatal("exact adoption invalidated candidate audit", err)
	}
	if _, err := svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Revision: adopted.Chapter.Revision, Content: "采用之后又修改了正文。"}); err != nil {
		t.Fatal(err)
	}
	view, err = svc.NovelAuditReport("novel-user", project.ID, generated.Report.ID)
	if err != nil || !view.Report.Stale {
		t.Fatal("post-adoption edit did not invalidate audit", err)
	}
}

func TestNovelAuditLifecyclePreservesFrozenBodyAndAuthorDisposition(t *testing.T) {
	svc, db, request := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", request)
	if err != nil {
		t.Fatal(err)
	}
	original := "😀甲仍未得知秘密。乙说出了秘密。"
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "秘密", Content: original})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelAuditRequest{Revision: chapter.Revision, RequestID: "audit-first", Config: request.Config, Checks: []string{"knowledge", "repetition", "outline"}}
	preview, err := svc.PreviewNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if len(preview.SourcesHash) != 64 || len(preview.References) != 1 || !strings.Contains(preview.Prompt, original) || preview.Coverage[0].Status != "limited" || preview.Coverage[1].Status != "checked" || preview.Coverage[2].Status != "not_checked" {
		t.Fatalf("bad preview or coverage: %+v", preview)
	}
	var count int64
	if err := db.Model(&model.Task{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("preview wrote a task", err)
	}
	if _, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input); err == nil {
		t.Fatal("generation without preview accepted")
	}
	input.SourcesHash = strings.Repeat("0", 64)
	if _, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input); err == nil {
		t.Fatal("mismatched preview accepted")
	}
	input.SourcesHash = preview.SourcesHash
	first, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	replay, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil || replay.Report.ID != first.Report.ID {
		t.Fatal("idempotent replay created another report", err)
	}
	input.RequestID = "overlapping"
	if _, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input); err == nil {
		t.Fatal("overlapping audit accepted")
	}
	if err := svc.DeleteNovelProject("novel-user", project.ID); err == nil {
		t.Fatal("deleted project with active audit")
	}
	if _, err := svc.CreateTask("novel-user", CreateTaskRequest{Type: "canvas_text", ProjectID: project.ID, Prompt: "forged", Input: map[string]any{"config": request.Config, "metadata": map[string]any{"source": "novel_audit", "chapterId": chapter.ID}}}); err == nil {
		t.Fatal("generic task bypassed audit admission")
	}
	output := fmt.Sprintf(`{"issues":[{"check":"knowledge","severity":"medium","title":"知情待核对","description":"请核对甲的知情来源。","suggestion":"交代甲何时听见秘密。","evidence":[{"source":"current","sourceId":%q,"quote":"甲仍未得知秘密。"},{"source":"current","sourceId":%q,"quote":"这句不在正文"}]}]}`, chapter.ID, chapter.ID)
	finish := func(generation *NovelAuditGenerationResponse, text string) *NovelAuditReportView {
		t.Helper()
		result, _ := json.Marshal(map[string]string{"text": text})
		if err := db.Model(&model.Task{}).Where("id = ?", generation.Task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(result)}).Error; err != nil {
			t.Fatal(err)
		}
		task, err := svc.repo.Task(generation.Task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if err := svc.HandleTaskCompletion(*task); err != nil {
			t.Fatal(err)
		}
		view, err := svc.NovelAuditReport("novel-user", project.ID, generation.Report.ID)
		if err != nil {
			t.Fatal(err)
		}
		return view
	}
	chapter, err = svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Revision: chapter.Revision, Title: chapter.Title, Content: "作者修改后的正文。"})
	if err != nil {
		t.Fatal(err)
	}
	view := finish(first, output)
	if view.Report.Status != "ready" || !view.Report.Stale || view.SourceContent != original || view.Report.IssueCount != 1 {
		t.Fatal("late result lost frozen body", view.Report)
	}
	issue := view.Report.Issues[0]
	if issue.Evidence[0].From != 2 || issue.Evidence[0].Match != "exact" || issue.Evidence[1].Match != "missing" || issue.Evidence[1].From != -1 || issue.Status != "open" {
		t.Fatal("invalid evidence or disposition", issue)
	}
	listed, err := svc.NovelAuditReports("novel-user", project.ID, chapter.ID)
	if err != nil || len(listed.Reports) != 1 || listed.Reports[0].IssueCount != 1 || len(listed.Reports[0].Issues) != 0 {
		t.Fatal("list lost count or included details", err)
	}
	updated, err := svc.UpdateNovelAuditIssue("novel-user", project.ID, first.Report.ID, issue.ID, UpdateNovelAuditIssueRequest{Revision: view.Report.Revision, Status: "addressed", Note: "作者已处理，等待复查"})
	if err != nil || updated.Issues[0].Description != issue.Description || updated.Issues[0].Status != "addressed" {
		t.Fatal("disposition changed AI conclusion", err)
	}
	if _, err := svc.UpdateNovelAuditIssue("novel-user", project.ID, first.Report.ID, issue.ID, UpdateNovelAuditIssueRequest{Revision: view.Report.Revision, Status: "dismissed"}); err == nil {
		t.Fatal("stale report revision overwrote author decision")
	}
	reprocessed, err := svc.ReprocessNovelAudit("novel-user", project.ID, first.Report.ID)
	if err != nil || reprocessed.Revision != updated.Revision || reprocessed.Issues[0].Status != "addressed" {
		t.Fatal("reprocess replaced ready author decision", err)
	}
	for _, action := range []func() error{
		func() error { _, err := svc.NovelAuditReports("other-user", project.ID, chapter.ID); return err },
		func() error { _, err := svc.NovelAuditReport("other-user", project.ID, first.Report.ID); return err },
		func() error { _, err := svc.ReprocessNovelAudit("other-user", project.ID, first.Report.ID); return err },
		func() error {
			_, err := svc.UpdateNovelAuditIssue("other-user", project.ID, first.Report.ID, issue.ID, UpdateNovelAuditIssueRequest{Revision: updated.Revision, Status: "open"})
			return err
		},
		func() error { _, err := svc.PreviewNovelAudit("other-user", project.ID, chapter.ID, input); return err },
		func() error {
			_, err := svc.GenerateNovelAudit("other-user", project.ID, chapter.ID, input)
			return err
		},
	} {
		if err := action(); err == nil {
			t.Fatal("foreign author accessed audit")
		}
	}
	input.Revision, input.RequestID = chapter.Revision, "audit-fenced"
	preview, err = svc.PreviewNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	input.SourcesHash = preview.SourcesHash
	second, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	view = finish(second, "```json\n{\"issues\":[]}\n```")
	if view.Report.Status != "invalid" {
		t.Fatal("fenced output accepted without reprocess")
	}
	db.Model(&model.Task{}).Count(&count)
	reprocessed, err = svc.ReprocessNovelAudit("novel-user", project.ID, second.Report.ID)
	if err != nil || reprocessed.Status != "ready" || reprocessed.Issues == nil || len(reprocessed.Issues) != 0 {
		t.Fatal("valid empty report was rejected", err)
	}
	var after int64
	db.Model(&model.Task{}).Count(&after)
	if count != after {
		t.Fatal("reprocess created a paid task")
	}
	input.RequestID = "audit-cancelled"
	third, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CancelTask(context.Background(), "novel-user", third.Task.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetryTask("novel-user", third.Task.ID); err == nil {
		t.Fatal("generic retry bypassed audit admission")
	}
	late := *third.Task
	late.Status, late.ResultJSON = model.TaskStatusSucceeded, `{"text":"{\"issues\":[]}"}`
	if err := svc.HandleTaskCompletion(late); err != nil {
		t.Fatal(err)
	}
	view, err = svc.NovelAuditReport("novel-user", project.ID, third.Report.ID)
	if err != nil || view.Report.Status != "cancelled" {
		t.Fatal("late callback revived cancellation", err)
	}
	current, err := svc.repo.GetNovelChapterByID(project.ID, chapter.ID)
	if err != nil || current.Content != chapter.Content || current.Revision != chapter.Revision {
		t.Fatal("audit wrote manuscript", err)
	}
	if err := svc.DeleteNovelProject("novel-user", project.ID); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.NovelAuditReport{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatal("deleted project left audit reports", err)
	}
}

func TestNovelAuditStrictOutputEvidenceAndCoverage(t *testing.T) {
	report := &model.NovelAuditReport{ChapterID: "chapter", Checks: []string{"outline", "knowledge", "style"}, PlanSources: []model.NovelAuditPlanSource{{NodeID: "plan", Kind: "chapter", Draft: model.NovelPlanDraft{Title: "计划", ChapterID: "chapter", Fields: map[string]string{"events": "😀先发现钥匙"}}}}, StorySources: []model.NovelStorySource{{AnalysisID: "analysis", Items: []model.NovelStoryItem{{ID: "fact", Content: "😀甲尚不知情。", Basis: "fact"}}}}}
	report.Coverage = novelAuditCoverage(report)
	if report.Coverage[0].Status != "checked" || report.Coverage[1].Status != "checked" {
		t.Fatal("selected context missing from coverage")
	}
	valid := `{"issues":[{"check":"knowledge","severity":"high","title":"疑点","description":"核对信息来源","suggestion":"补充线索","evidence":[{"source":"current","sourceId":"chapter","quote":"甲知道了。"},{"source":"planning","sourceId":"plan","field":"events","quote":"先发现钥匙"},{"source":"story","sourceId":"analysis","itemId":"fact","quote":"甲尚不知情。"}]}]}`
	issues, err := parseNovelAuditOutput(report, "😀甲知道了。", valid)
	if err != nil {
		t.Fatal(err)
	}
	for _, evidence := range issues[0].Evidence {
		if evidence.Match != "exact" || evidence.From != 2 {
			t.Fatal("evidence not resolved against named source in UTF16", evidence)
		}
	}
	for _, raw := range []string{`{}`, `{"issues":null}`, `null`, `{"issues":[]} {}`, `{"issues":[],"score":100}`, strings.Replace(valid, `"sourceId":"plan"`, `"sourceId":"other-project-plan"`, 1), strings.Replace(valid, `"field":"events"`, `"field":"unknown"`, 1), strings.Replace(valid, `"itemId":"fact"`, `"itemId":"invented"`, 1), strings.Replace(valid, `"source":"current"`, `"source":"future"`, 1), strings.Replace(valid, `"check":"knowledge"`, `"check":"timeline"`, 1), strings.Replace(valid, `"severity":"high"`, `"severity":"blocked"`, 1), strings.Replace(valid, `"title":"疑点"`, `"title":""`, 1), strings.Replace(valid, `"quote":"甲知道了。"`, `"quote":"甲知道了。","from":0`, 1), strings.Repeat(" ", 100001)} {
		if _, err := parseNovelAuditOutput(report, "😀甲知道了。", raw); err == nil {
			t.Fatal("invalid audit output accepted", raw)
		}
	}
	if issues, err := parseNovelAuditOutput(report, "body", `{"issues":[]}`); err != nil || issues == nil || len(issues) != 0 {
		t.Fatal("empty issue list is not valid", err)
	}
}

func TestNovelAuditSourcesFreezeTransitivePlansAndPriorStory(t *testing.T) {
	svc, db, request := newNovelDraftTestService(t)
	project, err := svc.CreateNovelProject("novel-user", request)
	if err != nil {
		t.Fatal(err)
	}
	before, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Before", Content: "Only A knows"})
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Title: "Current", Content: "B knows too"})
	if err != nil {
		t.Fatal(err)
	}
	parentDraft := model.NovelPlanDraft{Title: "World", Fields: map[string]string{"rules": "PARENT_RULE"}}
	parent := &model.NovelPlanNode{ID: newID(), ProjectID: project.ID, Kind: "world", Revision: 1, ConfirmedRevision: 1, Draft: parentDraft, Confirmed: &parentDraft}
	childDraft := model.NovelPlanDraft{Title: "Chapter plan", ChapterID: chapter.ID, Fields: map[string]string{"events": "OLD_CHAPTER_EVENTS"}, ReferenceIDs: []string{parent.ID}, ReferenceRefs: []model.NovelReferenceRef{{EntryID: "must-not-load-reference", Revision: 1}}}
	child := &model.NovelPlanNode{ID: newID(), ProjectID: project.ID, Kind: "chapter", Revision: 1, ConfirmedRevision: 1, Draft: childDraft, Confirmed: &childDraft, ConfirmedUpstreamRefs: []model.NovelPlanReference{{NodeID: parent.ID, Revision: 1, Source: "confirmed"}}}
	analysis := &model.NovelStoryAnalysis{ID: newID(), ProjectID: project.ID, ChapterID: before.ID, TaskID: newID(), RequestID: newID(), RequestHash: "hash", SourceRevision: before.Revision, SourceContentHash: novelStoryContentHash(before.Content), Revision: 1, ReviewedRevision: 1, Status: "ready", Items: []model.NovelStoryItem{{ID: "state", Category: "knowledge", Title: "Known", Content: "A_KNOWS_ONLY", Basis: "fact", Origin: "author", Evidence: []model.NovelStoryEvidence{{Quote: before.Content, Match: "exact"}}}}}
	for _, row := range []any{parent, child, analysis} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	input := GenerateNovelAuditRequest{Revision: chapter.Revision, RequestID: "freeze-audit", Config: request.Config, Checks: []string{"outline", "knowledge"}, PlanNodeIDs: []string{child.ID}, StoryRefs: []model.NovelStoryRef{{AnalysisID: analysis.ID, Revision: 1}}}
	preview, err := svc.PreviewNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if len(preview.PlanSources) != 2 || len(preview.StorySources) != 1 || !strings.Contains(preview.Prompt, "PARENT_RULE") || !strings.Contains(preview.Prompt, "A_KNOWS_ONLY") || strings.Contains(preview.Prompt, "must-not-load-reference") || !strings.Contains(preview.Prompt, `"id":"state"`) {
		t.Fatal("audit omitted transitive source, item identity or imported external references")
	}
	input.SourcesHash = preview.SourcesHash
	childDraft.Fields = map[string]string{"events": "NEW_CHAPTER_EVENTS"}
	child.Draft, child.Confirmed, child.Revision, child.ConfirmedRevision = childDraft, &childDraft, 2, 2
	if err := db.Model(child).Select("draft", "confirmed", "revision", "confirmed_revision").Updates(child).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input); err == nil {
		t.Fatal("plan changed after preview but generation accepted")
	}
	preview, err = svc.PreviewNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	input.SourcesHash = preview.SourcesHash
	generated, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	if err := validateNovelAuditSources(svc.repo, generated.Report); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(before).Update("title", "Renamed only").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(chapter).Update("summary", "New summary only").Error; err != nil {
		t.Fatal(err)
	}
	if err := validateNovelAuditSources(svc.repo, generated.Report); err != nil {
		t.Fatal("title/summary changed audit evidence", err)
	}
	for _, change := range []struct {
		row      any
		column   string
		changed  any
		original any
	}{
		{parent, "revision", 2, 1}, {analysis, "reviewed_revision", 0, 1}, {analysis, "revision", 2, 1}, {before, "content", "Changed event", before.Content}, {before, "number", chapter.Number + 1, before.Number}, {chapter, "number", chapter.Number + 1, chapter.Number}, {chapter, "content", "Changed manuscript", chapter.Content},
	} {
		if err := db.Model(change.row).Update(change.column, change.changed).Error; err != nil {
			t.Fatal(err)
		}
		if err := validateNovelAuditSources(svc.repo, generated.Report); err == nil {
			t.Fatal("changed source was treated as current", change.column)
		}
		if err := db.Model(change.row).Update(change.column, change.original).Error; err != nil {
			t.Fatal(err)
		}
		if err := validateNovelAuditSources(svc.repo, generated.Report); err != nil {
			t.Fatal("restored source not current", err)
		}
	}
	if _, err := svc.CancelTask(context.Background(), "novel-user", generated.Task.ID); err != nil {
		t.Fatal(err)
	}
}

func TestNovelAuditBudgetAndInputLimitsAreAtomic(t *testing.T) {
	svc, db, req := newNovelDraftTestService(t)
	db.Model(&model.SystemSetting{}).Where("key = ?", featureAvailabilitySettingKey).Update("value_json", `{"novelEnabled":true,"frontendModelsEnabled":false,"creditsEnabled":true}`)
	capability, _ := json.Marshal(DefaultModelCapabilityConfigForModel("chat-completion", "novel-text"))
	for _, row := range []any{&model.ModelChannel{ID: "audit-paid", Name: "Paid", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: "https://example.com", APIKey: "secret", APIFormat: "openai"}, &model.ChannelModel{ID: "audit-model", ChannelID: "audit-paid", ModelKey: "novel-text", Capability: "text", Protocol: "chat-completion", Enabled: true, PriceConfigured: true, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, CapabilityConfigJSON: string(capability)}, &model.ChannelModelPriceTier{ID: "audit-tier", ChannelModelID: "audit-model", SelectorKey: `{}`, SelectorJSON: `{}`, BillingMode: "fixed_request", UnitPriceMicrocredits: 10, Enabled: true, PriceConfigured: true}, &model.CreditAccount{UserID: "novel-user", AvailableMicrocredits: 100}} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	req.Settings.Model.ChannelID, req.Config = "audit-paid", map[string]any{"channelId": "audit-paid", "model": "novel-text"}
	project, err := svc.CreateNovelProject("novel-user", req)
	if err != nil {
		t.Fatal(err)
	}
	chapter, err := svc.CreateNovelChapter("novel-user", project.ID, CreateNovelChapterRequest{Content: "Manuscript facts"})
	if err != nil {
		t.Fatal(err)
	}
	input := GenerateNovelAuditRequest{Revision: chapter.Revision, RequestID: "audit-budget", Config: req.Config, BudgetMicrocredits: 9, Checks: []string{"style"}}
	preview, err := svc.PreviewNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil || preview.EstimatedMicrocredits == nil || *preview.EstimatedMicrocredits != 10 {
		t.Fatal("audit fee preview failed", err)
	}
	input.SourcesHash = preview.SourcesHash
	if _, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input); err == nil {
		t.Fatal("over-budget audit accepted")
	}
	var count int64
	for _, row := range []any{&model.Task{}, &model.BillingOrder{}, &model.NovelAuditReport{}} {
		if err := db.Model(row).Count(&count).Error; err != nil || count != 0 {
			t.Fatal("over-budget audit wrote records", err)
		}
	}
	input.BudgetMicrocredits = 15
	generated, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input)
	if err != nil || generated.Task.AuthorizedChargeMicrocredits != 15 {
		t.Fatal("audit authorization not frozen", err)
	}
	if _, err := svc.GenerateNovelAudit("novel-user", project.ID, chapter.ID, input); err != nil {
		t.Fatal(err)
	}
	account, err := svc.repo.CreditAccount("novel-user")
	if err != nil || account.ReservedMicrocredits != 10 {
		t.Fatal("audit replay reserved twice", err)
	}
	if _, err := svc.CancelTask(context.Background(), "novel-user", generated.Task.ID); err != nil {
		t.Fatal(err)
	}
	for _, checks := range [][]string{nil, {"style", "style"}, {"unknown"}} {
		bad := input
		bad.Checks = checks
		if _, err := svc.PreviewNovelAudit("novel-user", project.ID, chapter.ID, bad); err == nil {
			t.Fatal("bad checks accepted")
		}
	}
	for _, limit := range []int{-1, 63, 32769} {
		bad := input
		bad.MaxOutputTokens = limit
		if _, err := svc.PreviewNovelAudit("novel-user", project.ID, chapter.ID, bad); err == nil {
			t.Fatal("bad output limit accepted")
		}
	}
	for _, body := range []string{"", strings.Repeat("字", 60001)} {
		chapter, err = svc.SaveNovelChapter("novel-user", project.ID, chapter.ID, SaveNovelChapterRequest{Revision: chapter.Revision, Content: body})
		if err != nil {
			t.Fatal(err)
		}
		input.Revision = chapter.Revision
		if _, err := svc.PreviewNovelAudit("novel-user", project.ID, chapter.ID, input); err == nil {
			t.Fatal("empty or oversized audit source accepted")
		}
	}
}
