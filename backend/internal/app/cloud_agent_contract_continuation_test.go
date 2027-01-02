package app

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

// 自研（2026-09-15）：部署改了策略或能力集后，旧轮次的 policy 快照与当前二进制不一致，
// validateCloudAgentPolicySnapshot 会拒绝续跑。旧行为把用户卡死在「请新建一轮消息」，
// 每个对话都得手动重建；新行为继承历史自动接新轮，用户无感。
func TestCloudAgentContinuesAfterContractChange(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	canvas := model.CanvasProject{ID: "agent-canvas", UserID: "user", Title: "test", PayloadJSON: `{"nodes":[]}`}
	if err := db.Create(&canvas).Error; err != nil {
		t.Fatal(err)
	}
	root, err := s.CreateCloudAgentRun("user", agentTestRequest(), "")
	if err != nil {
		t.Fatal(err)
	}
	// 让第一轮结束。
	if err := db.Model(&model.Task{}).Where("id = ?", root.ID).
		Updates(map[string]any{"status": model.TaskStatusFailed, "error": "mock failure"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.CloudAgentExecution{}).Where("id = ?", root.ID).Update("status", "failed").Error; err != nil {
		t.Fatal(err)
	}
	// 在该轮快照里制造一次「合同变更」：把能力集哈希改掉。
	execution, err := s.repo.CloudAgent("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	current := cloudAgentCapabilitySetHash()
	if !strings.Contains(execution.StateJSON, current) {
		t.Fatalf("fixture does not contain the capability set hash %s", current)
	}
	stale := strings.Replace(execution.StateJSON, current, strings.Repeat("0", len(current)), 1)
	if err := db.Model(&model.CloudAgentExecution{}).Where("id = ?", root.ID).
		Update("state_json", stale).Error; err != nil {
		t.Fatal(err)
	}

	req := agentTestRequest()
	req.Prompt = "继续刚才的任务"
	req.IdempotencyKey = "contract-change-continuation"
	child, err := s.CreateCloudAgentRun("user", req, root.ID)
	if err != nil {
		t.Fatalf("contract change must not block the conversation: %v", err)
	}
	if child == nil || child.ID == "" || child.ID == root.ID {
		t.Fatalf("expected a new turn, got %#v", child)
	}

	// 历史必须继承，否则用户等于从零开始。
	task, err := s.repo.TaskForUser("user", child.ID)
	if err != nil {
		t.Fatal(err)
	}
	var input struct {
		TextHistory []providerTextMessage `json:"textHistory"`
	}
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	if len(input.TextHistory) == 0 {
		t.Fatal("continuation must inherit conversation history")
	}

	// 无法续跑的旧轮应被归档为终态，避免调度器反复重试。
	archived, err := s.repo.CloudAgent("user", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	if archived.Status == "running" || archived.Status == "queued" {
		t.Fatalf("superseded run must be archived, still %q", archived.Status)
	}
}

func TestCloudAgentHistoricalContractDoesNotInheritExecutionState(t *testing.T) {
	s, db, root := reliableAgentRoot(t)
	finishConversationTestRun(t, db, root.ID)
	exec, state := agentInterjectionState(t, s, root.ID)
	state.Policy.SystemPolicyVersion--
	state.Policy.MediaPolicyVersion--
	state.Plan = []cloudAgentPlanItem{{ID: "past", Title: "旧计划", Status: "pending"}}
	state.PlanRevision = 1
	state.ConfirmationRounds = 1
	state.PendingConfirmationFingerprint = strings.Repeat("a", 64)
	state.ConfirmationFingerprints = []string{state.PendingConfirmationFingerprint}
	if err := cloudAgentSave(exec, &state); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.CloudAgentExecution{}).Where("id = ?", root.ID).Update("state_json", exec.StateJSON).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.repo.SaveCloudAgentPiSession(&model.CloudAgentPiSession{RunID: root.ID, UserID: "user", SessionJSONL: inheritableSessionJSONL, UpdatedAt: time.Now()}, 0); err != nil {
		t.Fatal(err)
	}
	req := agentTestRequest()
	req.IdempotencyKey = "historical-fresh-turn"
	child, err := s.CreateCloudAgentRun("user", req, root.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, next := agentInterjectionState(t, s, child.ID)
	if len(next.Plan) != 0 || next.PlanRevision != 0 || next.ConfirmationRounds != 0 || len(next.ConfirmationFingerprints) != 0 || len(next.TextHistory) == 0 {
		t.Fatal("historical conversation must retain text but start with a fresh plan and confirmations")
	}
	task, err := s.repo.TaskForUser("user", child.ID)
	if err != nil {
		t.Fatal(err)
	}
	var input struct {
		Session string `json:"piSessionJSONL"`
	}
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil || input.Session != "" {
		t.Fatalf("old Pi session inherited: %v", err)
	}
}

func TestCloudAgentHistoricalParentBlocksUnsettledWork(t *testing.T) {
	s, db, root := reliableAgentRoot(t)
	finishConversationTestRun(t, db, root.ID)
	_, state := agentInterjectionState(t, s, root.ID)
	parent := &CloudAgentRun{ID: root.ID, Status: "completed"}
	check := func(blocked bool) {
		t.Helper()
		err := s.guardCloudAgentParentContract(parent, &state, "user")
		if (err != nil) != blocked {
			t.Fatalf("blocked=%v, err=%v", blocked, err)
		}
	}
	check(false)
	parent.Status = "waiting_approval"
	check(true)
	parent.Status, parent.CleanupPending = "cancelled", true
	check(true)
	parent.CleanupPending = false
	state.MediaTaskID = "gone"
	check(true)
	state.MediaTaskID = ""
	state.MediaBatch = &cloudAgentMediaBatch{Phase: cloudAgentMediaBatchPhaseRunning}
	check(true)
	state.MediaBatch = nil
	task := model.Task{ID: "later-visual", AgentRunID: root.ID, UserID: "user", Type: "canvas_text", Status: model.TaskStatusRunning}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	check(true)
	if err := db.Model(&task).Update("status", model.TaskStatusSucceeded).Error; err != nil {
		t.Fatal(err)
	}
	check(false)
	// Cancellation can close every real task without rewriting the old
	// checkpoint's batch phase. This must not strand the conversation.
	state.MediaBatch = &cloudAgentMediaBatch{Phase: cloudAgentMediaBatchPhaseRunning, Items: []cloudAgentMediaBatchItem{
		{Status: cloudAgentMediaBatchItemSubmitted, TaskIDs: []string{"missing"}},
	}}
	check(true)
	state.MediaBatch.Items[0].TaskIDs = []string{task.ID}
	check(false)
	order := model.BillingOrder{ID: "later-order", UserID: "user", IdempotencyKey: "later-order-key", TaskID: task.ID, Status: model.BillingStatusUncertain}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	check(true)
	if err := db.Model(&order).Update("status", model.BillingStatusSettled).Error; err != nil {
		t.Fatal(err)
	}
	check(false)
}

func TestCloudAgentHistoricalBindingsRequireNewExecution(t *testing.T) {
	a := CloudAgentRequest{TargetScope: &CloudAgentTargetScope{Kind: "nodes", NodeIDs: []string{"b", "a"}, CanvasRevision: 4, Binding: "p"}}
	b := CloudAgentRequest{TargetScope: &CloudAgentTargetScope{Kind: "nodes", NodeIDs: []string{"a", "b"}, CanvasRevision: 4, Binding: "p"}}
	if cloudAgentContinuationBindingsChanged(a, b) {
		t.Fatal("node ordering changed selection identity")
	}
	b.TargetScope.CanvasRevision++
	if !cloudAgentContinuationBindingsChanged(a, b) || !cloudAgentContinuationBindingsChanged(a, CloudAgentRequest{}) {
		t.Fatal("stale or dropped selection retained the earlier execution context")
	}
	a = CloudAgentRequest{ProfessionalSources: []AgentMemorySource{{Type: "persona", ID: "actor", Version: "1"}}}
	b = CloudAgentRequest{ProfessionalSources: []AgentMemorySource{{Type: "persona", ID: "actor", Version: "2"}}}
	if !cloudAgentContinuationBindingsChanged(a, b) || !cloudAgentContinuationBindingsChanged(a, CloudAgentRequest{}) {
		t.Fatal("missing or updated source retained professional tool context")
	}
}
