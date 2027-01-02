package app

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/database"
	"yingce/backend/internal/model"
)

// 记忆快照在建 run 时冻结，每次 Pi 模型请求前作为有来源的数据消息插入：
// 不改变 system/缓存键，也不写进持久化的对话历史。
func TestCloudAgentPiModelAttachesFrozenMemorySnapshot(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	s.disablePiRuntime = true
	doc, err := s.AgentMemoryDocument("user")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdateAgentMemoryDocument("user", AgentMemoryDocUpdateRequest{Revision: doc.Revision, Entries: []AgentMemoryEntryInput{{Section: model.AgentMemorySectionUser, Text: "称呼用户为长官"}}}); err != nil {
		t.Fatal(err)
	}
	req := agentTestRequest()
	scope := cloudAgentMemoryScope(req, &model.CanvasProject{ID: req.CanvasID, UserID: "user"})
	seedAgentMemoryWork(t, s, "user", "prior-memory-work", "prior-conversation", "旧会话分镜", "已确认六镜头方案。", "completed", time.Now().Add(-time.Hour), scope)
	req.Prompt = "以后都用竖屏 9:16"
	root, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	run, err := s.repo.CloudAgent("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	before, err := cloudAgentDecode(run)
	if err != nil {
		t.Fatal(err)
	}
	if before.Request.MemoryMode != model.AgentMemoryDocumentModeAuto || !strings.Contains(before.Memory.Text, "称呼用户为长官") || !strings.Contains(before.Memory.Text, "memory_update 记下") {
		t.Fatalf("run did not freeze the memory snapshot with the preference nudge: %+v", before.Memory)
	}
	if !strings.Contains(before.Memory.WorkText, "六镜头方案") {
		t.Fatal("new run did not freeze completed work from a previous conversation")
	}
	if strings.Contains(before.Canonical.SystemPrompt, "称呼用户为长官") || strings.Contains(before.Canonical.SystemPrompt, "六镜头方案") {
		t.Fatal("memory leaked into the stable system prefix")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, _, err := s.runCloudAgentModelStep(ctx, "user", root.ID, []map[string]any{{"role": "user", "content": req.Prompt}}, "off")
		done <- err
	}()
	taskID := waitCloudAgentModelTask(t, ctx, s, root.ID, before.ActiveTaskID, done)
	task, err := s.repo.TaskForUser("user", taskID)
	if err != nil {
		t.Fatal(err)
	}
	var input map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	canonical := input["agentRequests"].(map[string]any)["canonical"].(map[string]any)
	if canonical["systemPrompt"] != before.Canonical.SystemPrompt || canonical["promptCacheKey"] != before.Canonical.PromptCacheKey {
		t.Fatal("memory changed the stable system/cache prefix")
	}
	messages, _ := canonical["messages"].([]any)
	memoryAt, workAt, userAt := -1, -1, -1
	for index, value := range messages {
		message, _ := value.(map[string]any)
		if stringField(message, cloudAgentContextSourceKey) == cloudAgentMemoryContextSource {
			memoryAt = index
		}
		if stringField(message, cloudAgentContextSourceKey) == cloudAgentMemoryWorkContextSource {
			workAt = index
		}
		if stringField(message, "role") == "user" && stringField(message, "content") == req.Prompt {
			userAt = index
		}
	}
	if memoryAt < 0 || workAt < memoryAt || userAt < 0 || workAt > userAt {
		t.Fatalf("memory snapshot must sit before the user request: memory=%d user=%d", memoryAt, userAt)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", taskID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"text":"好的","toolCalls":[]}`}).Error; err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	run, err = s.repo.CloudAgent("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	after, err := cloudAgentDecode(run)
	if err != nil {
		t.Fatal(err)
	}
	for _, message := range after.Canonical.Messages {
		if source := stringField(message, cloudAgentContextSourceKey); source == cloudAgentMemoryContextSource || source == cloudAgentMemoryWorkContextSource || source == cloudAgentSkillHintsSource {
			t.Fatal("ephemeral run context polluted the durable conversation")
		}
	}
}

func waitCloudAgentModelTask(t *testing.T, ctx context.Context, s *Service, runID, previous string, done <-chan error) string {
	t.Helper()
	for {
		stored, err := s.repo.CloudAgent("user", runID)
		if err != nil {
			t.Fatal(err)
		}
		state, err := cloudAgentDecode(stored)
		if err != nil {
			t.Fatal(err)
		}
		if state.ActiveTaskID != "" && state.ActiveTaskID != previous {
			return state.ActiveTaskID
		}
		select {
		case err := <-done:
			t.Fatalf("bridge exited before scheduling: %v", err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(20 * time.Millisecond):
		}
	}
}

func finishProjectMemoryRun(t *testing.T, s *Service, req CloudAgentRequest) *model.CloudAgentExecution {
	t.Helper()
	root, err := s.CreateCloudAgentRun("user", req, "")
	if err != nil {
		t.Fatal(err)
	}
	run, state := decodeCloudAgentCompactionState(t, s, root.ID)
	if run.MemoryScope == "" || run.MemoryScope != state.Request.MemoryScope {
		t.Fatal("canvas run lost its server-derived memory scope")
	}
	state.event(run.ID, "assistant_message", map[string]any{"messageId": "final", "text": "已记录创作方向"})
	state.event(run.ID, "run_completed", map[string]any{"text": "Agent 已完成"})
	return saveCloudAgentCompactionState(t, s, run, &state, func(row *model.CloudAgentExecution) {
		row.Status = "completed"
	})
}

func changeProjectMemory(t *testing.T, s *Service, req AgentMemoryChange) *AgentMemoryItem {
	t.Helper()
	result, err := s.ChangeAgentProjectMemory(t.Context(), "user", req)
	if err != nil || result == nil || result.Item == nil {
		t.Fatalf("project memory %s: %+v, err=%v", req.Action, result, err)
	}
	return result.Item
}

func TestCloudAgentProjectMemoryGovernance(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	s.legacyCloudAgentRootTask = false
	root := finishProjectMemoryRun(t, s, agentTestRequest())
	propose := AgentMemoryChange{
		RunID: root.ID, Level: "canvas", Action: "propose", IdempotencyKey: "lead-hair-v1",
		SubjectKind: "character", SubjectID: "lead", Facet: "hair", Value: "黑色短发", Source: AgentMemorySource{Type: "manual"},
	}
	first := changeProjectMemory(t, s, propose)
	if first.ID == "" || first.Revision != 1 || first.ConfirmedRevisionID != "" || first.Latest == nil || first.Latest.Evidence != "user" || !first.Latest.Valid {
		t.Fatalf("unexpected first candidate: %+v", first)
	}
	if again := changeProjectMemory(t, s, propose); again.ID != first.ID || again.Revision != 1 || again.Latest == nil || again.Latest.ID != first.Latest.ID {
		t.Fatal("retry created a new candidate")
	}
	conflicting := propose
	conflicting.Value = "白色长发"
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "user", conflicting); err == nil {
		t.Fatal("different content accepted under the same key")
	}
	decide := AgentMemoryChange{
		RunID: root.ID, Level: "canvas", ID: first.ID, Action: "confirm", IdempotencyKey: "adopt-hair-v1",
		ExpectedRevision: first.Revision, TargetRevisionID: first.Latest.ID,
	}
	current := changeProjectMemory(t, s, decide)
	if current.Confirmed == nil || current.Confirmed.Value != propose.Value || current.Confirmed.Evidence != "user" {
		t.Fatalf("adoption lost the manual evidence: %+v", current)
	}
	propose.ID, propose.Value = first.ID, "棕色卷发"
	propose.IdempotencyKey, propose.ExpectedRevision = "lead-hair-v2", current.Revision
	pending := changeProjectMemory(t, s, propose)
	if pending.Latest == nil || pending.Latest.Value != propose.Value || pending.Confirmed == nil || pending.Confirmed.Value != "黑色短发" || pending.ConfirmedRevisionID != current.ConfirmedRevisionID {
		t.Fatalf("new candidate overwrote the adopted version: %+v", pending)
	}
	decide.TargetRevisionID, decide.ExpectedRevision, decide.IdempotencyKey = pending.Latest.ID, current.Revision, "stale-hair-v2"
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "user", decide); err == nil {
		t.Fatal("stale confirmation succeeded")
	}
	decide.ExpectedRevision, decide.IdempotencyKey = pending.Revision, "adopt-hair-v2"
	adopted := changeProjectMemory(t, s, decide)
	if adopted.Confirmed == nil || adopted.Confirmed.Value != propose.Value || adopted.ConfirmedRevisionID == current.ConfirmedRevisionID {
		t.Fatalf("new candidate was not adopted: %+v", adopted)
	}
	undo := AgentMemoryChange{RunID: root.ID, Level: "canvas", ID: first.ID, Action: "undo", IdempotencyKey: "undo-hair-v2", ExpectedRevision: adopted.Revision}
	reverted := changeProjectMemory(t, s, undo)
	if reverted.Confirmed == nil || reverted.Confirmed.Value != "黑色短发" || reverted.Revision != 5 {
		t.Fatalf("undo lost the previous adopted version: %+v", reverted)
	}
	history, err := s.AgentProjectMemoryHistory("user", root.ID, "canvas", first.ID)
	if err != nil || len(history) != 5 {
		t.Fatalf("unexpected revision count %d: %v", len(history), err)
	}
	if _, err := s.UpdateAgentMemoryDocumentSettings("user", AgentMemoryDocSettingsRequest{Mode: "off"}); err != nil {
		t.Fatal(err)
	}
	propose.ExpectedRevision, propose.IdempotencyKey = reverted.Revision, "disabled-hair"
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "user", propose); err == nil {
		t.Fatal("write after disabling memory succeeded")
	}
	undo.ExpectedRevision, undo.Action, undo.IdempotencyKey = reverted.Revision, "delete", "delete-hair"
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "user", undo); err != nil {
		t.Fatalf("deleting disabled memory: %v", err)
	}
	var rows []model.AgentProjectMemoryRevision
	if err := db.Where("memory_id = ?", first.ID).Find(&rows).Error; err != nil || len(rows) != 6 {
		t.Fatalf("expected six audit records: count=%d, err=%v", len(rows), err)
	}
	for _, row := range rows {
		if row.Value != "" || row.ResourceID != "" || row.SourceID != "" || row.EvidenceJSON != "" || row.PayloadBytes != 0 {
			t.Fatalf("deleted revision %d still contains source material", row.Sequence)
		}
	}
}

// A cold subject must remain addressable even when newer unrelated choices
// fill the recency window. Use independent reads of the same SQLite project.
func TestCloudAgentProjectMemoryConcurrentRecall(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	if err := database.ConfigurePool(db); err != nil {
		t.Fatal(err)
	}
	s.legacyCloudAgentRootTask = false
	root := finishProjectMemoryRun(t, s, agentTestRequest())
	for i := range 32 {
		id := fmt.Sprintf("actor-%02d", i)
		m := changeProjectMemory(t, s, AgentMemoryChange{
			RunID: root.ID, Level: "canvas", Action: "propose", IdempotencyKey: "propose-" + id,
			SubjectKind: "character", SubjectID: id, Facet: "hair", Value: fmt.Sprintf("黑色短发，造型%d", i),
		})
		changeProjectMemory(t, s, AgentMemoryChange{
			RunID: root.ID, Level: "canvas", Action: "confirm", IdempotencyKey: "confirm-" + id,
			ID: m.ID, ExpectedRevision: m.Revision, TargetRevisionID: m.Latest.ID,
		})
	}
	state, err := cloudAgentDecode(root)
	if err != nil {
		t.Fatal(err)
	}
	state.Request.Prompt = "核对当前角色的发型"
	state.Request.FocusNodeIDs = []string{"actor-00"}
	type read struct {
		duration time.Duration
		tokens   int
		err      error
	}
	for _, width := range []int{1, 5, 10, 20} {
		gate := make(chan struct{})
		done := make(chan read, width)
		for range width {
			go func() {
				<-gate
				start := time.Now()
				canonical := canonicalAgentRequest{Messages: []map[string]any{{"role": "user", "content": state.Request.Prompt}}}
				err := s.attachAgentProjectMemories(root, &state, &canonical)
				text := cloudAgentContextSourceContent(canonical.Messages, cloudAgentProjectMemorySource)
				if err == nil && (!strings.Contains(text, "actor-00") || strings.Contains(text, "actor-31")) {
					err = fmt.Errorf("unexpected focused recall: %s", text)
				}
				done <- read{time.Since(start), cloudAgentEstimatedTokens([]byte(text)), err}
			}()
		}
		close(gate)
		var times []time.Duration
		var tokens int
		for range width {
			r := <-done
			if r.err != nil || r.tokens > 1200 {
				t.Errorf("parallel recall: %+v", r)
			}
			tokens = max(tokens, r.tokens)
			times = append(times, r.duration)
		}
		slices.Sort(times)
		t.Logf("readers=%d p50=%s p95=%s maxEstimatedContentTokens=%d", width, times[(width-1)/2], times[(95*width-1)/100], tokens)
	}
}

func TestCloudAgentProjectMemoryLinkedDramaCanvas(t *testing.T) {
	s, db, page := cloudAgentDramaPageFixture(t)
	s.legacyCloudAgentRootTask = false
	req := agentTestRequest()
	if err := db.Create(&model.CanvasProject{ID: req.CanvasID, ProjectID: page.ProjectID, UserID: "user", PayloadJSON: `{"nodes":[]}`}).Error; err != nil {
		t.Fatal(err)
	}
	drama := finishProjectMemoryRun(t, s, cloudAgentDramaPageRequest(page, "memory-dialogue", "read_only"))
	choice := changeProjectMemory(t, s, AgentMemoryChange{
		RunID: drama.ID, Level: "project", Action: "propose", IdempotencyKey: "drama-proposal",
		SubjectKind: "character", SubjectID: "lead", Facet: "clothing", Value: "灰色大衣",
	})
	adopted := changeProjectMemory(t, s, AgentMemoryChange{
		RunID: drama.ID, Level: "project", Action: "confirm", IdempotencyKey: "drama-confirm",
		ID: choice.ID, ExpectedRevision: choice.Revision, TargetRevisionID: choice.Latest.ID,
	})
	canvas := finishProjectMemoryRun(t, s, req)
	items, err := s.ListAgentProjectMemories("user", canvas.ID, "project")
	if err != nil || len(items) != 1 || items[0].ConfirmedRevisionID != adopted.ConfirmedRevisionID {
		t.Fatalf("linked canvas did not reuse the existing choice: %+v %v", items, err)
	}
	if rows, err := s.ListAgentProjectMemories("user", canvas.ID, "canvas"); err != nil || len(rows) != 0 {
		t.Fatalf("project choice copied into the local canvas: %+v %v", rows, err)
	}
}

func TestCloudAgentProjectMemoryScopeIsolation(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	s.legacyCloudAgentRootTask = false
	project := model.Project{ID: "memory-project", Name: "分镜", UserID: "user", Status: model.ProjectStatusActive}
	if err := db.Create(&project).Error; err != nil {
		t.Fatal(err)
	}
	req := agentTestRequest()
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", req.CanvasID).Update("project_id", project.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CanvasProject{ID: "other-canvas", UserID: "user", ProjectID: project.ID, PayloadJSON: "{\"nodes\":[]}"}).Error; err != nil {
		t.Fatal(err)
	}
	root := finishProjectMemoryRun(t, s, req)
	write := AgentMemoryChange{
		RunID: root.ID, Level: "canvas", Action: "propose", IdempotencyKey: "memory-root-canvas",
		SubjectKind: "character", SubjectID: "lead", Facet: "hair", Value: "画布内的短发", Source: AgentMemorySource{Type: "manual"},
	}
	private := changeProjectMemory(t, s, write)
	write.Level, write.IdempotencyKey, write.Value = "project", "memory-root-project", "项目内的长发"
	shared := changeProjectMemory(t, s, write)
	if private.ID == shared.ID {
		t.Fatal("project and canvas memory identities collided")
	}
	if err := db.Create(&model.User{ID: "other", Username: "other", Role: model.UserRoleUser, Status: model.UserStatusActive}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.AgentProjectMemoryHistory("other", root.ID, "canvas", private.ID); err == nil {
		t.Fatal("foreign account read the revision history")
	}
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "other", write); err == nil {
		t.Fatal("foreign account replayed a write")
	}
	req.IdempotencyKey, req.CanvasID = "second-memory-run", "other-canvas"
	second := finishProjectMemoryRun(t, s, req)
	if items, err := s.ListAgentProjectMemories("user", second.ID, "project"); err != nil || len(items) != 1 || items[0].ID != shared.ID {
		t.Fatalf("same-project visibility: %+v, err=%v", items, err)
	}
	if items, err := s.ListAgentProjectMemories("user", second.ID, "canvas"); err != nil || len(items) != 0 {
		t.Fatalf("cross-canvas leak: %+v, err=%v", items, err)
	}
	req = agentTestRequest()
	req.IdempotencyKey = "branch-memory-run"
	req.BranchFrom = &CloudAgentBranchFrom{RunID: root.ID, Revision: root.Revision}
	branch := finishProjectMemoryRun(t, s, req)
	for _, level := range []string{"project", "canvas"} {
		if items, err := s.ListAgentProjectMemories("user", branch.ID, level); err != nil || len(items) != 0 {
			t.Fatalf("branch inherited %s revisions: %+v, err=%v", level, items, err)
		}
	}
	write.RunID, write.Value, write.IdempotencyKey = branch.ID, "分支独立造型", "memory-branch-project"
	isolated := changeProjectMemory(t, s, write)
	if isolated.ID == shared.ID {
		t.Fatal("branch reused its source project memory")
	}
	if _, err := s.AgentProjectMemoryHistory("user", root.ID, "project", isolated.ID); err == nil {
		t.Fatal("parent could read branch-only history")
	}
	remove := AgentMemoryChange{RunID: branch.ID, Level: "project", Action: "delete", ID: shared.ID, ExpectedRevision: shared.Revision, IdempotencyKey: "cross-branch-delete"}
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "user", remove); err == nil {
		t.Fatal("branch deleted the parent memory")
	}
	if items, err := s.ListAgentProjectMemories("user", root.ID, "project"); err != nil || len(items) != 1 || items[0].ID != shared.ID {
		t.Fatalf("parent visibility changed after a branch write: %+v, err=%v", items, err)
	}
	// Changing the project on an owned canvas invalidates a saved run. A team
	// content key must never be usable as the actor of the original run.
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", req.CanvasID).Update("project_id", "").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.ListAgentProjectMemories("user", root.ID, "project"); err == nil {
		t.Fatal("stale run retained access after its canvas moved")
	}
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", req.CanvasID).Updates(map[string]any{"user_id": model.TeamContentKey("team"), "project_id": project.ID}).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.AgentProjectMemoryHistory("user", root.ID, "canvas", private.ID); err == nil {
		t.Fatal("personal run retained access after content moved to a team")
	}
}

func TestCloudAgentProjectMemoryReadCacheIsScopedAndFresh(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	scope := model.AgentProjectMemoryScope{UserID: "user", OwnerKey: "user", ProjectKind: "canvas", ProjectID: "agent-canvas", CanvasID: "agent-canvas"}
	rows := []model.AgentProjectMemoryRevision{}
	var memories []model.AgentProjectMemory
	for i, id := range []string{"cat", "hero"} {
		m := model.AgentProjectMemory{AgentProjectMemoryScope: scope, SubjectKind: "character", SubjectID: id, Facet: "reference"}
		proof, _, err := s.resolveProjectMemory(&m, AgentMemorySource{Type: "canvas", ID: id})
		if err != nil {
			t.Fatal(err)
		}
		data, err := json.Marshal(proof)
		if err != nil {
			t.Fatal(err)
		}
		if proof.Source.ResourceID != []string{"ref-one", "ref-two"}[i] {
			t.Fatalf("wrong bound source for %s", id)
		}
		rows = append(rows, model.AgentProjectMemoryRevision{Value: id, SourceType: "canvas", ResourceID: proof.Source.ResourceID, Action: "propose", EvidenceJSON: string(data)})
		memories = append(memories, m)
	}
	rows = append(rows, model.AgentProjectMemoryRevision{Value: "forbidden", SourceType: "canvas", ResourceID: "private"})
	var reads atomic.Int32
	if err := db.Callback().Query().After("gorm:query").Register("test:page-memory", func(*gorm.DB) { reads.Add(1) }); err != nil {
		t.Fatal(err)
	}
	cache, err := s.memoryReadCache(scope, rows, rows)
	if err != nil {
		t.Fatal(err)
	}
	for i := range 16 {
		index := i % 2
		v := s.projectMemoryView(&memories[index], rows[index], cache)
		if !v.Valid || v.Source.ResourceID != rows[index].ResourceID {
			t.Fatalf("wrong memory for %d: %+v", i, v)
		}
	}
	for _, pair := range [][2]string{{"other", "ref-one"}, {"user", "private"}} {
		if _, err := cache.lookup(s)(pair[0], pair[1]); err == nil {
			t.Fatal("cross-owner resource accepted")
		}
	}
	if count := reads.Load(); count != 2 {
		t.Fatalf("expected one resource query and one canvas query, got %d", count)
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "ref-one").Update("size", 99).Error; err != nil {
		t.Fatal(err)
	}
	next, err := s.memoryReadCache(scope, rows)
	if err != nil {
		t.Fatal(err)
	}
	if s.projectMemoryView(&memories[0], rows[0], next).Valid || !s.projectMemoryView(&memories[1], rows[1], next).Valid {
		t.Fatal("resource signature change must invalidate only the changed reference")
	}
}

func TestCloudAgentProjectMemoryRevalidatesCanvasReference(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	s.legacyCloudAgentRootTask = false
	run := finishProjectMemoryRun(t, s, agentTestRequest())
	write := AgentMemoryChange{
		RunID: run.ID, Level: "canvas", Action: "propose", IdempotencyKey: "canvas-reference",
		SubjectKind: "character", SubjectID: "hero", Facet: "reference", Source: AgentMemorySource{Type: "canvas", ID: "hero"},
	}
	foreign := write
	foreign.IdempotencyKey, foreign.Source.ResourceID = "foreign-reference", "private"
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "user", foreign); err == nil {
		t.Fatal("unbound media was accepted")
	}
	candidate := changeProjectMemory(t, s, write)
	if candidate.Latest == nil || candidate.Latest.Evidence != "metadata" || candidate.Latest.Source == nil || candidate.Latest.Source.ResourceID != "ref-two" {
		t.Fatalf("missing source metadata: %+v", candidate.Latest)
	}
	confirm := AgentMemoryChange{
		RunID: run.ID, Level: "canvas", Action: "confirm", ID: candidate.ID, IdempotencyKey: "adopt-reference",
		ExpectedRevision: candidate.Revision, TargetRevisionID: candidate.Latest.ID,
	}
	active := changeProjectMemory(t, s, confirm)
	if active.Confirmed == nil || active.Confirmed.Evidence != "metadata" || !active.Confirmed.Valid {
		t.Fatalf("confirmation changed the kind of evidence: %+v", active.Confirmed)
	}
	write.ID, write.ExpectedRevision, write.IdempotencyKey = active.ID, active.Revision, "second-reference"
	pending := changeProjectMemory(t, s, write)
	if pending.Latest == nil || pending.Latest.ID == active.ConfirmedRevisionID {
		t.Fatal("expected a separate candidate for the current media")
	}
	if err := db.Model(&model.Resource{}).Where("id = ?", "ref-two").Update("size", 51).Error; err != nil {
		t.Fatal(err)
	}
	items, err := s.ListAgentProjectMemories("user", run.ID, "canvas")
	if err != nil || len(items) != 1 || items[0].State != "invalid" || (items[0].Confirmed != nil && (items[0].Confirmed.Valid || items[0].Confirmed.Value != "")) {
		t.Fatalf("stale resource remained active: %+v, err=%v", items, err)
	}
	confirm.ExpectedRevision, confirm.TargetRevisionID, confirm.IdempotencyKey = pending.Revision, pending.Latest.ID, "confirm-stale-reference"
	if _, err := s.ChangeAgentProjectMemory(t.Context(), "user", confirm); err == nil {
		t.Fatal("stale reference could be reconfirmed")
	}
}
