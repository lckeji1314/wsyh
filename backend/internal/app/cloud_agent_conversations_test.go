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

func TestCloudAgentNovelConversationScopeAndRecovery(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	for _, item := range []any{
		&model.SystemSetting{Key: "feature_availability", ValueJSON: `{"novelEnabled":true}`},
		&model.NovelProject{ID: "novel-a", UserID: "user", Name: "小说甲", SettingsJSON: `{"language":"zh-CN"}`},
		&model.NovelProject{ID: "novel-b", UserID: "user", Name: "小说乙", SettingsJSON: `{"language":"en-US"}`},
		&model.NovelChapter{ID: "chapter-a", ProjectID: "novel-a", Number: 1, Content: "只应按需读取的正文"},
		&model.NovelChapter{ID: "chapter-a2", ProjectID: "novel-a", Number: 2},
		&model.NovelChapter{ID: "chapter-b", ProjectID: "novel-b", Number: 1},
	} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	req := agentTestRequest()
	req.CanvasID, req.NovelProjectID, req.NovelChapterID = "", "novel-a", "chapter-a"
	req.ContextScope = []string{"novel"}
	if _, err := s.CreateCloudAgentRun("other", req, ""); err == nil {
		t.Fatal("foreign novel was admitted")
	}
	invalid := req
	invalid.NovelChapterID = "chapter-b"
	if _, err := s.CreateCloudAgentRun("user", invalid, ""); err == nil {
		t.Fatal("chapter from another novel was admitted")
	}
	root, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	if root.CanvasID != "" || root.NovelProjectID != req.NovelProjectID || root.NovelChapterID != req.NovelChapterID {
		t.Fatalf("run lost its novel scope: %+v", root)
	}
	execution, err := s.repo.CloudAgent("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	state, err := cloudAgentDecode(execution)
	if err != nil || state.Request.NovelChapterID != req.NovelChapterID || state.Memory.Mode != model.AgentMemoryDocumentModeOff || state.Memory.Text != "" || state.Memory.WorkText != "" {
		t.Fatalf("checkpoint lost novel scope or imported global memory: %+v %v", state.Request, err)
	}
	encoded, err := json.Marshal(state.Canonical.Messages)
	if err != nil || !strings.Contains(string(encoded), "novel_binding") || strings.Contains(string(encoded), "只应按需读取的正文") {
		t.Fatalf("binding should contain a locator without preloading chapters: %s %v", encoded, err)
	}
	var task model.Task
	if err := db.First(&task, "id = ?", root.ID).Error; err != nil || task.ProjectID != "" {
		t.Fatalf("novel run must not reserve a canvas lock: %q %v", task.ProjectID, err)
	}
	replayed, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil || replayed.ID != root.ID {
		t.Fatalf("novel retry was not idempotent: %+v %v", replayed, err)
	}
	changed := req
	changed.NovelChapterID = "chapter-a2"
	if _, err := s.CreateCloudAgentRun("user", changed, ""); err == nil {
		t.Fatal("idempotency key admitted a different novel chapter")
	}
	latest := root
	for index, next := range []CloudAgentRequest{changed, func() CloudAgentRequest { r := changed; r.ContextScope = nil; return r }(), changed} {
		finishConversationTestRun(t, db, latest.ID)
		if err := db.Model(&model.Task{}).Where("id = ?", latest.ID).Update("result_json", `{"text":"旧上下文专属正文"}`).Error; err != nil {
			t.Fatal(err)
		}
		execution, err = s.repo.CloudAgent("user", latest.ID)
		if err != nil {
			t.Fatal(err)
		}
		state, err = cloudAgentDecode(execution)
		if err != nil {
			t.Fatal(err)
		}
		state.Plan = []cloudAgentPlanItem{{ID: "old-plan", Title: "上一范围的计划", Status: "pending"}}
		if err := cloudAgentSave(execution, &state); err != nil {
			t.Fatal(err)
		}
		if err := db.Model(&model.CloudAgentExecution{}).Where("id = ?", latest.ID).Update("state_json", execution.StateJSON).Error; err != nil {
			t.Fatal(err)
		}
		if err := s.repo.SaveCloudAgentPiSession(&model.CloudAgentPiSession{RunID: latest.ID, UserID: "user", SessionJSONL: inheritableSessionJSONL, UpdatedAt: time.Now()}, 0); err != nil {
			t.Fatal(err)
		}
		next.IdempotencyKey = fmt.Sprintf("novel-scope-next-%d", index)
		latest, err = s.CreateCloudAgentRun("user", next, latest.ID)
		if err != nil {
			t.Fatal(err)
		}
		var child model.Task
		if err := db.First(&child, "id = ?", latest.ID).Error; err != nil {
			t.Fatal(err)
		}
		var input struct {
			PiSessionJSONL string                `json:"piSessionJSONL"`
			Agent          cloudAgentState       `json:"cloudAgent"`
			TextHistory    []providerTextMessage `json:"textHistory"`
		}
		if err := json.Unmarshal([]byte(child.InputJSON), &input); err != nil {
			t.Fatal(err)
		}
		if input.PiSessionJSONL != "" || len(input.Agent.Plan) != 0 {
			t.Fatal("changed chapter/context/workspace inherited the old runtime plan or session")
		}
		if len(next.ContextScope) == 0 && strings.Contains(child.InputJSON, "旧上下文专属正文") {
			t.Fatal("disabling novel context retained retrieved facts in model input")
		}
		notice := false
		for _, message := range input.TextHistory {
			notice = notice || strings.Contains(message.Content, `"kind":"scope_change"`)
		}
		if !notice {
			t.Fatal("scope change notice missing from continuation")
		}
	}
	page, err := s.CloudAgentConversations("user", "", "novel-a", "", 100)
	if err != nil || len(page.Items) != 1 || page.Items[0].LatestRunID != latest.ID || page.Items[0].NovelProjectID != "novel-a" || page.Items[0].NovelChapterID != "chapter-a2" {
		t.Fatalf("novel directory did not return the latest turn: %+v %v", page, err)
	}
	empty, err := s.CloudAgentConversations("user", "", "novel-b", "", 100)
	if err != nil || len(empty.Items) != 0 {
		t.Fatalf("another novel received this conversation: %+v %v", empty, err)
	}
	finishConversationTestRun(t, db, latest.ID)
	other := req
	other.NovelProjectID, other.NovelChapterID, other.IdempotencyKey = "novel-b", "chapter-b", "cross-novel-continuation"
	if _, err := s.CreateCloudAgentRun("user", other, latest.ID); err == nil {
		t.Fatal("conversation crossed novels and inherited another work's history")
	}
	if _, err := s.CloudAgentConversations("other", "", "novel-a", "", 100); err == nil {
		t.Fatal("foreign novel history was exposed")
	}
	if _, err := s.CloudAgentConversations("user", "canvas", "novel-a", "", 100); err == nil {
		t.Fatal("mixed history scope was accepted")
	}
	execution, err = s.repo.CloudAgent("user", latest.ID)
	if err != nil {
		t.Fatal(err)
	}
	execution.NovelProjectID = "novel-b"
	if _, err := cloudAgentDecode(execution); err == nil {
		t.Fatal("checkpoint accepted a different persisted novel identity")
	}
	finishConversationTestRun(t, db, latest.ID)
	if err := db.Model(&model.Task{}).Where("id = ?", latest.ID).Update("input_json", "{}").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.CloudAgentExecution{}).Where("id = ?", latest.ID).Update("state_json", "{broken").Error; err != nil {
		t.Fatal(err)
	}
	recovered, err := s.CloudAgentRun("user", latest.ID)
	if err != nil || recovered.NovelProjectID != "novel-a" || recovered.NovelChapterID != "chapter-a2" || recovered.Approval != nil || recovered.PermissionMode != "" {
		t.Fatalf("damaged terminal record lost control identity or invented authority: %+v %v", recovered, err)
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
		page, err := s.CloudAgentConversations("user", canvasID, "", "", 100)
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
		func() error { _, err := s.CloudAgentConversations("other", "agent-canvas", "", "", 100); return err },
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
		page, err := s.CloudAgentConversations("user", "agent-canvas", "", cursor, 1)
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
		if _, err := s.CloudAgentConversations("user", args.canvas, "", args.cursor, args.limit); err == nil {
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
