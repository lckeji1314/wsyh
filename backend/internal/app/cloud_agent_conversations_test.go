package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func finishConversationTestRun(t *testing.T, db *gorm.DB, runID string) {
	t.Helper()
	if err := db.Model(&model.Task{}).Where("id = ?", runID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"text":"上一轮回复"}`}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.CloudAgentExecution{}).Where("id = ?", runID).Update("status", "completed").Error; err != nil {
		t.Fatal(err)
	}
}

func TestCloudAgentConversationHistoryRestoresTurnsAndOwnership(t *testing.T) {
	s, db, root := reliableAgentRoot(t)
	finishConversationTestRun(t, db, root.ID)
	if err := db.Create(&model.CanvasProject{ID: "other-canvas", UserID: "user", PayloadJSON: `{"nodes":[]}`}).Error; err != nil {
		t.Fatal(err)
	}
	req := agentTestRequest()
	req.CanvasID = "other-canvas"
	req.Prompt, req.IdempotencyKey = "在另一个页面继续", "other-page-next-turn"
	child, err := s.CreateCloudAgentRun("user", req, root.ID)
	if err != nil {
		t.Fatal(err)
	}
	if child.ConversationID != root.ID || child.UserPrompt != req.Prompt || child.IdempotencyKey != req.IdempotencyKey {
		t.Fatalf("run lost restore identity: %+v", child)
	}
	for _, canvasID := range []string{"agent-canvas", "other-canvas"} {
		page, err := s.CloudAgentConversations("user", canvasID, "", 100)
		if err != nil || len(page.Items) != 1 {
			t.Fatalf("directory for %s: %+v %v", canvasID, page, err)
		}
		item := page.Items[0]
		if item.ID != root.ID || item.LatestRunID != child.ID || item.CanvasID != req.CanvasID || item.Revision != child.Revision || item.Status != child.Status {
			t.Fatalf("canvas directory used a stale canvas-scoped turn: %+v", item)
		}
	}
	first, err := s.CloudAgentConversationRuns("user", root.ID, "", 1)
	if err != nil || len(first.Items) != 1 || first.Items[0].ID != root.ID || first.NextCursor == "" {
		t.Fatalf("first run page: %+v %v", first, err)
	}
	second, err := s.CloudAgentConversationRuns("user", root.ID, first.NextCursor, 1)
	if err != nil || len(second.Items) != 1 || second.Items[0].ID != child.ID || second.NextCursor != "" {
		t.Fatalf("second run page: %+v %v", second, err)
	}
	if second.Items[0].ParentID != root.ID || second.Items[0].ConversationID != root.ID || second.Items[0].UserPrompt != req.Prompt {
		t.Fatalf("child history was not restored: %+v", second.Items[0])
	}
	// 目录之外的已选对话用单条摘要判断变化：必须取全局最新一轮，且不跨用户。
	latest, err := s.CloudAgentConversationSummaryByID("user", root.ID)
	if err != nil || latest.ID != root.ID || latest.LatestRunID != child.ID || latest.CanvasID != req.CanvasID || latest.Revision != child.Revision || latest.Status != child.Status {
		t.Fatalf("conversation summary used a stale turn: %+v %v", latest, err)
	}
	for _, query := range []func() error{
		func() error { _, err := s.CloudAgentConversations("other", "agent-canvas", "", 100); return err },
		func() error { _, err := s.CloudAgentConversationRuns("other", root.ID, "", 100); return err },
		func() error { _, err := s.CloudAgentConversationRuns("user", "missing-run", "", 100); return err },
		func() error { _, err := s.CloudAgentConversationSummaryByID("other", root.ID); return err },
		func() error { _, err := s.CloudAgentConversationSummaryByID("user", "missing-run"); return err },
	} {
		var appErr *AppError
		if err := query(); !errors.As(err, &appErr) || appErr.Status != 404 {
			t.Fatalf("foreign or absent history was exposed: %v", err)
		}
	}
	var count int64
	if err := db.Model(&model.Task{}).Where("operation = ?", cloudAgentOperation).Count(&count).Error; err != nil || count != 2 {
		t.Fatalf("read APIs created tasks: %d %v", count, err)
	}
}

func TestCloudAgentConversationDirectoryKeysetAndValidation(t *testing.T) {
	s, db, root := reliableAgentRoot(t)
	finishConversationTestRun(t, db, root.ID)
	// Equal timestamps exercise the ID tie-breaker; foreign rows never change
	// the current user's latest turn, even with a matching conversation ID.
	stamp := time.Now().UTC().Add(time.Hour)
	for _, row := range []model.CloudAgentExecution{
		{ID: "history-a", UserID: "user", ConversationID: "history-a", CanvasID: "agent-canvas", Status: "completed", CreatedAt: stamp},
		{ID: "history-b", UserID: "user", ConversationID: "history-b", CanvasID: "agent-canvas", Status: "completed", CreatedAt: stamp},
		{ID: "foreign-latest", UserID: "other", ConversationID: root.ID, CanvasID: "agent-canvas", Status: "running", CreatedAt: stamp.Add(time.Hour)},
	} {
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	seen := map[string]bool{}
	cursor := ""
	for range 3 {
		page, err := s.CloudAgentConversations("user", "agent-canvas", cursor, 1)
		if err != nil || len(page.Items) != 1 || seen[page.Items[0].ID] {
			t.Fatalf("directory page duplicated or skipped rows: %+v %v", page, err)
		}
		seen[page.Items[0].ID] = true
		cursor = page.NextCursor
	}
	if cursor != "" || !seen[root.ID] || !seen["history-a"] || !seen["history-b"] {
		t.Fatalf("directory pagination did not finish: %v %q", seen, cursor)
	}
	for _, args := range []struct {
		canvas, cursor string
		limit          int
	}{
		{"", "", 100}, {"agent-canvas", "not-a-cursor", 100}, {"agent-canvas", "", 0}, {"agent-canvas", "", 101},
	} {
		if _, err := s.CloudAgentConversations("user", args.canvas, args.cursor, args.limit); err == nil {
			t.Fatalf("invalid directory input accepted: %+v", args)
		}
	}
}

func TestCloudAgentConversationRejectsStaleParentButReplaysOriginalKey(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		t.Run(fmt.Sprintf("legacy=%t", legacy), func(t *testing.T) {
			s, db, _, _ := creationTestService(t)
			s.legacyCloudAgentRootTask = legacy
			if err := db.Create(&model.CanvasProject{ID: "agent-canvas", UserID: "user", PayloadJSON: `{"nodes":[]}`}).Error; err != nil {
				t.Fatal(err)
			}
			root, err := s.CreateCloudAgentRun("user", agentTestRequest(), "")
			if err != nil {
				t.Fatal(err)
			}
			finishConversationTestRun(t, db, root.ID)
			req := agentTestRequest()
			req.IdempotencyKey = "conversation-child-first"
			child, err := s.CreateCloudAgentRun("user", req, root.ID)
			if err != nil {
				t.Fatal(err)
			}
			finishConversationTestRun(t, db, child.ID)
			before, err := s.repo.CreditAccount("user")
			if err != nil {
				t.Fatal(err)
			}
			stale := req
			stale.IdempotencyKey = "conversation-child-stale"
			_, err = s.CreateCloudAgentRun("user", stale, root.ID)
			var appErr *AppError
			if !errors.As(err, &appErr) || appErr.Status != 409 || appErr.Reason != "agent_conversation_stale_parent" {
				t.Fatalf("stale parent admitted: %v", err)
			}
			replayed, err := s.CreateCloudAgentRun("user", req, root.ID)
			if err != nil || replayed.ID != child.ID {
				t.Fatalf("idempotent replay lost priority: %+v %v", replayed, err)
			}
			after, err := s.repo.CreditAccount("user")
			if err != nil || after.AvailableMicrocredits != before.AvailableMicrocredits || after.ReservedMicrocredits != before.ReservedMicrocredits {
				t.Fatalf("stale/replay requests changed billing: %+v %+v %v", before, after, err)
			}
			stale.IdempotencyKey = "conversation-current-tip"
			if next, err := s.CreateCloudAgentRun("user", stale, child.ID); err != nil || next.ParentID != child.ID {
				t.Fatalf("latest tip cannot continue: %+v %v", next, err)
			}
		})
	}
}

func TestCloudAgentConversationPageBatchesJournalAndBudget(t *testing.T) {
	s, db, root := reliableAgentRoot(t)
	finishConversationTestRun(t, db, root.ID)
	ids := []string{root.ID}
	for i := 1; i < 8; i++ {
		req := agentTestRequest()
		req.Prompt = fmt.Sprintf("历史记录第 %d 轮", i+1)
		req.IdempotencyKey = fmt.Sprintf("history-page-%d", i)
		next, err := s.CreateCloudAgentRun("user", req, ids[i-1])
		if err != nil {
			t.Fatal(err)
		}
		finishConversationTestRun(t, db, next.ID)
		ids = append(ids, next.ID)
	}
	queries := 0
	if err := db.Callback().Query().After("gorm:query").Register("history:batch-cost", func(*gorm.DB) { queries++ }); err != nil {
		t.Fatal(err)
	}
	defer db.Callback().Query().Remove("history:batch-cost")
	read := func(limit int) int {
		t.Helper()
		queries = 0
		page, err := s.CloudAgentConversationRuns("user", root.ID, "", limit)
		if err != nil || len(page.Items) != limit {
			t.Fatalf("read page: %v", err)
		}
		n := queries
		for i, row := range page.Items {
			if row.ID != ids[i] || row.ConversationID != root.ID || row.BudgetSummary == nil || row.Status != "completed" {
				t.Fatalf("unexpected turn at %d: %+v", i, row)
			}
			single, err := s.CloudAgentRun("user", row.ID)
			batched, _ := json.Marshal(row)
			standalone, _ := json.Marshal(single)
			if err != nil || string(batched) != string(standalone) {
				t.Fatalf("historical projection is inconsistent at %d: %v", i, err)
			}
		}
		return n
	}
	one, eight := read(1), read(8)
	t.Logf("single=%d eight=%d GORM query callbacks", one, eight)
	if one == 0 || eight > one+2 {
		t.Fatalf("cost scaled per turn: single=%d eight=%d", one, eight)
	}
	if _, err := s.repo.CompactCloudAgentRun("user", ids[3]); err != nil {
		t.Fatal(err)
	}
	read(8)
}

func TestCloudAgentConversationViewReadsCarrierOnlyAsFallback(t *testing.T) {
	s, db, root := reliableAgentRoot(t)
	read := func() repository.CloudAgentViewRow {
		t.Helper()
		rows, err := s.repo.CloudAgentViewRows("user", root.ID, []string{root.ID})
		if err != nil || len(rows) != 1 {
			t.Fatalf("view read: %v", err)
		}
		return rows[0]
	}
	row := read()
	if row.Run.CheckpointVersion != 2 || row.Task.InputJSON != "" {
		t.Fatal("v2 history loaded the duplicate carrier body")
	}
	if view, err := s.decodeAgentView(&row); err != nil || view.stateErr != nil || view.initial.Request.Prompt != root.UserPrompt || view.initial.Request.IdempotencyKey != root.IdempotencyKey {
		t.Fatalf("validated checkpoint lost request identity: %v", err)
	}
	for _, field := range []string{"user", "canvas", "parent", "key"} {
		invalid := row
		switch field {
		case "user":
			invalid.Task.UserID = "other"
		case "canvas":
			invalid.Run.CanvasID = "other"
		case "parent":
			invalid.Run.ParentID = "other"
		case "key":
			invalid.Run.StateJSON = strings.ReplaceAll(invalid.Run.StateJSON, root.IdempotencyKey, "another-request-key")
		}
		if view, err := s.decodeAgentView(&invalid); err == nil && view.stateErr == nil {
			t.Fatalf("unverified %s was accepted as actionable", field)
		}
	}
	row.Run.StateJSON = "{"
	if view, err := s.decodeAgentView(&row); err != nil || view.stateErr == nil || view.initial.Request.Prompt != root.UserPrompt || view.state.Approval != nil || view.state.ActiveTaskID != "" {
		t.Fatalf("damaged v2 fallback: %v", err)
	}
	if err := db.Model(&model.CloudAgentExecution{}).Where("id = ?", root.ID).Updates(map[string]any{"checkpoint_version": 1, "state_json": "{}"}).Error; err != nil {
		t.Fatal(err)
	}
	legacy := read()
	if view, err := s.decodeAgentView(&legacy); err != nil || legacy.Task.InputJSON == "" || view.initial.Request.IdempotencyKey != root.IdempotencyKey || view.state.Approval != nil {
		t.Fatalf("legacy carrier fallback: %v", err)
	}
}

func TestCloudAgentHistoryReplayNextPageBindsOwnerAndRevision(t *testing.T) {
	s, db, root := reliableAgentRoot(t)
	total := 2*cloudAgentRunEventDeltaLimit + 3
	growAgentJournal(t, s, root.ID, total)
	finishConversationTestRun(t, db, root.ID)
	for _, cold := range []bool{false, true} {
		if cold {
			if freed, err := s.repo.CompactCloudAgentRun("user", root.ID); err != nil || freed <= 0 {
				t.Fatalf("compact: %d %v", freed, err)
			}
		}
		first, err := s.CloudAgentRun("user", root.ID, CloudAgentRunViewOptions{EventStream: true, FromStart: true})
		if err != nil || first.LatestSeq != 500 || first.replay == nil || (first.replay.archived != nil) != cold {
			t.Fatalf("first replay cold=%t: %v", cold, err)
		}
		if _, err := s.CloudAgentReplayNextPage("other", first, 500); err == nil {
			t.Fatal("foreign continuation accepted")
		}
		if _, err := s.CloudAgentReplayNextPage("user", first, 501); err == nil {
			t.Fatal("skipped event accepted")
		}
		queries := 0
		if err := db.Callback().Query().After("gorm:query").Register("history:replay-cost", func(*gorm.DB) { queries++ }); err != nil {
			t.Fatal(err)
		}
		next, err := s.CloudAgentReplayNextPage("user", first, first.LatestSeq)
		db.Callback().Query().Remove("history:replay-cost")
		if err != nil || next.LatestSeq != 1000 || next.Events[0].Seq != 501 || next.EventSeqBase != 500 || queries != map[bool]int{true: 1, false: 2}[cold] {
			t.Fatalf("next page cold=%t queries=%d err=%v", cold, queries, err)
		}
		last, err := s.CloudAgentReplayNextPage("user", next, next.LatestSeq)
		if err != nil || len(last.Events) != 3 || last.LatestSeq != total || last.replay != nil || last.Revision != first.Revision {
			t.Fatalf("invalid final page cold=%t: %v", cold, err)
		}
		if cold {
			if err := s.DeleteCloudAgentConversation("user", root.ID); err != nil {
				t.Fatal(err)
			}
			if _, err := s.CloudAgentReplayNextPage("user", first, first.LatestSeq); err == nil {
				t.Fatal("deleted cold data remained replayable")
			}
		}
	}
}

func TestCloudAgentHistoryFromStartPagesPastEventWindow(t *testing.T) {
	s, _, root := reliableAgentRoot(t)
	total := cloudAgentRunEventDeltaLimit + 61
	growAgentJournal(t, s, root.ID, total)
	first, err := s.CloudAgentRun("user", root.ID, CloudAgentRunViewOptions{FromStart: true, EventLimit: 500})
	if err != nil || len(first.Events) != 500 || first.Events[0].Seq != 1 || first.EventSeqBase != 0 || first.LatestSeq != 500 || first.EventsTruncated {
		t.Fatalf("history first page lost prefix: %+v %v", first, err)
	}
	next, err := s.CloudAgentRun("user", root.ID, CloudAgentRunViewOptions{SinceSeq: first.LatestSeq, EventLimit: 500})
	if err != nil || len(next.Events) != 61 || next.Events[0].Seq != 501 || next.LatestSeq != total {
		t.Fatalf("history second page lost events: %+v %v", next, err)
	}
}

func TestCloudAgentConversationBranchPreservesOnlyCompletedText(t *testing.T) {
	s, db, root := reliableAgentRoot(t)
	finishConversationTestRun(t, db, root.ID)
	if err := s.repo.MutateCloudAgent("user", root.ID, root.Revision, func(run *model.CloudAgentExecution, _ *repository.Repository) error {
		state, err := cloudAgentDecode(run)
		if err != nil {
			return err
		}
		state.ActiveTaskID = ""
		state.Plan = []cloudAgentPlanItem{{ID: "write", Title: "不要复制的计划", Status: "doing"}}
		state.PlanRevision = 1
		state.Decisions["old-approval"] = "approve"
		state.event(run.ID, "user_interjection_delivered", map[string]any{"text": "换成浅蓝色"})
		state.event(run.ID, "generation_task_created", map[string]any{"taskId": "source-generation"})
		state.event(run.ID, "assistant_message", map[string]any{"text": "黄昏的海边 https://example.invalid/private?key=never-forward"})
		for i := 0; i < repository.CloudAgentJournalWindow+2; i++ {
			state.event(run.ID, "context_usage", map[string]any{"tokens": i + 1})
		}
		return cloudAgentSave(run, &state)
	}); err != nil {
		t.Fatal(err)
	}
	run, _ := agentInterjectionState(t, s, root.ID)
	// 先产生同一会话的后续轮，选中的来源不再是最新一轮。
	next := agentTestRequest()
	next.IdempotencyKey, next.Prompt = "branch-original-future", "分叉后的原会话正文"
	future, err := s.CreateCloudAgentRun("user", next, root.ID)
	if err != nil {
		t.Fatal(err)
	}
	finishConversationTestRun(t, db, future.ID)
	if err := s.repo.SaveCloudAgentPiSession(&model.CloudAgentPiSession{UserID: "user", RunID: root.ID, SessionJSONL: "sensitive-original-session"}, 0); err != nil {
		t.Fatal(err)
	}
	if freed, err := s.CompactCloudAgentConversation("user", root.ID); err != nil || freed == 0 {
		t.Fatalf("compact original: %d %v", freed, err)
	}
	s.legacyCloudAgentRootTask = false
	req := agentTestRequest()
	req.IdempotencyKey, req.Prompt = "branch-request-first", "改写开场"
	req.BranchFrom = &CloudAgentBranchFrom{RunID: root.ID, Revision: run.Revision}
	req.BranchID, req.MemoryScope = "forged", "forged"
	branch, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	if branch.ID == root.ID || branch.ParentID != "" || branch.ConversationID != branch.ID || branch.BranchID != branch.ID ||
		branch.BranchFrom == nil || *branch.BranchFrom != *req.BranchFrom {
		t.Fatalf("unexpected branch identity: %+v", branch)
	}
	child, state := agentInterjectionState(t, s, branch.ID)
	if child.MemoryScope == "" || child.MemoryScope == run.MemoryScope || child.MemoryScope == "forged" || child.MemoryScope != state.Request.MemoryScope {
		t.Fatalf("invalid branch scope: %q", child.MemoryScope)
	}
	if state.PlanRevision != 0 || len(state.Plan)+len(state.Subagents)+len(state.Decisions)+len(state.Calls)+len(state.PendingInterjections) != 0 ||
		state.Approval != nil || state.ActiveTaskID != "" || state.MediaTaskID != "" || len(state.TaskIDs) != 1 || state.TaskIDs[0] != child.ID {
		t.Fatal("branch inherited live work or authority")
	}
	task, err := s.repo.TaskForUser("user", branch.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range []string{"old-approval", "source-generation", "不要复制的计划", next.Prompt, "sensitive-original-session", "never-forward"} {
		if strings.Contains(task.InputJSON, value) {
			t.Fatalf("branch retained private source data %q", value)
		}
	}
	for _, summary := range []bool{false, true, false} {
		messages := []map[string]any{{"role": "user", "content": req.Prompt}}
		if summary {
			messages = []map[string]any{{"role": "system", "content": cloudAgentCompactionSummarySystemPromptPrefix + " Summarize."}, {"role": "user", "content": "Summarize earlier turns"}}
		}
		step, _, err := s.buildCloudAgentPiStepRequest(child, messages, "off", summary, nil, &state, false)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := json.Marshal(step.Input)
		for _, text := range []string{"黄昏的海边", "换成浅蓝色"} {
			if count := strings.Count(string(body), text); (summary && count != 0) || (!summary && count != 1) {
				t.Fatalf("branch excerpt %q sent %d times, compaction=%t", text, count, summary)
			}
		}
	}
	original, err := s.CloudAgentConversationSummaryByID("user", root.ID)
	if err != nil || original.LatestRunID != future.ID {
		t.Fatalf("original was moved: %+v %v", original, err)
	}
	before, err := s.repo.CloudAgent("user", root.ID)
	if err != nil || !before.HistoryCompacted || before.Revision != run.Revision {
		t.Fatalf("original checkpoint was modified: %v", err)
	}
	finishConversationTestRun(t, db, branch.ID)
	if err := s.DeleteCloudAgentConversation("user", root.ID); err != nil {
		t.Fatal(err)
	}
	replay, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil || replay.ID != branch.ID {
		t.Fatalf("lost idempotency after deleting original: %+v %v", replay, err)
	}
	changed := req
	changed.BranchFrom = &CloudAgentBranchFrom{RunID: root.ID, Revision: run.Revision + 1}
	if _, err := s.CreateCloudAgentRun("user", changed, ""); err == nil {
		t.Fatal("changed source revision reused the same key")
	}
	retry := req
	retry.IdempotencyKey = "branch-from-deleted"
	if _, err := s.CreateCloudAgentRun("user", retry, ""); err == nil {
		t.Fatal("deleted execution resurrected from retained task")
	}
	if _, err := s.repo.CloudAgent("user", root.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("deleted execution recreated: %v", err)
	}
	follow := agentTestRequest()
	follow.IdempotencyKey = "branch-continue-after-delete"
	continued, err := s.CreateCloudAgentRun("user", follow, branch.ID)
	if err != nil || continued.BranchID != branch.ID || continued.ConversationID != branch.ID ||
		continued.BranchFrom == nil || *continued.BranchFrom != *req.BranchFrom {
		t.Fatalf("lost independent branch: %+v %v", continued, err)
	}
	exec, restored := agentInterjectionState(t, s, continued.ID)
	if exec.MemoryScope != child.MemoryScope || len(restored.BranchSnapshot) != 1 || restored.BranchSnapshot[0].Reply != state.BranchSnapshot[0].Reply {
		t.Fatal("continued branch lost frozen source")
	}
}

func TestCloudAgentConversationBranchRejectsInvalidSourcesAndScope(t *testing.T) {
	s, db, root := reliableAgentRoot(t)
	req := agentTestRequest()
	req.IdempotencyKey = "branch-rejection"
	req.BranchFrom = &CloudAgentBranchFrom{RunID: root.ID, Revision: root.Revision}
	check := func(input CloudAgentRequest, parent string, code int, reason ErrorReason) {
		t.Helper()
		_, err := s.CreateCloudAgentRun("user", input, parent)
		var appErr *AppError
		if !errors.As(err, &appErr) || appErr.Status != code || reason != "" && appErr.Reason != reason {
			t.Fatalf("expected %d %s, got %v", code, reason, err)
		}
	}
	check(req, "", 409, "agent_branch_source_changed")
	finishConversationTestRun(t, db, root.ID)
	check(req, root.ID, 400, "")
	invalid := req
	invalid.PermissionMode = "auto"
	check(invalid, "", 400, "")
	invalid = req
	invalid.BranchFrom = &CloudAgentBranchFrom{RunID: root.ID, Revision: root.Revision + 1}
	check(invalid, "", 409, "agent_branch_source_changed")
	if err := db.Create(&model.CloudAgentExecution{ID: "other-run", UserID: "other", Status: "completed", Revision: 1}).Error; err != nil {
		t.Fatal(err)
	}
	invalid.BranchFrom = &CloudAgentBranchFrom{RunID: "other-run", Revision: 1}
	check(invalid, "", 404, "")
	invalid = req
	invalid.ContextScope = nil
	check(invalid, "", 409, "agent_branch_scope_changed")
	for _, status := range []string{"failed", "cancelled", "rejected", "awaiting_approval", "completed"} {
		if err := db.Model(&model.CloudAgentExecution{}).Where("id = ?", root.ID).Updates(map[string]any{"status": status, "cleanup_pending": status == "completed"}).Error; err != nil {
			t.Fatal(err)
		}
		check(req, "", 409, "agent_branch_source_changed")
	}
	if err := db.Model(&model.CloudAgentExecution{}).Where("id = ?", root.ID).Update("cleanup_pending", false).Error; err != nil {
		t.Fatal(err)
	}
	branch, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	finishConversationTestRun(t, db, branch.ID)
	follow := agentTestRequest()
	follow.IdempotencyKey = "branch-follow-scope"
	follow.ContextScope = nil
	check(follow, branch.ID, 409, "agent_branch_scope_changed")
	follow.ContextScope = []string{"canvas"}
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", req.CanvasID).Update("project_id", "rebound").Error; err != nil {
		t.Fatal(err)
	}
	check(follow, branch.ID, 409, "agent_branch_scope_changed")
	req.IdempotencyKey = "branch-rebound-canvas"
	check(req, "", 409, "agent_branch_scope_changed")
}
