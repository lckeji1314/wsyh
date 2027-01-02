package app

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

// 重启恢复：上一个运行时进程已为这一步建好模型任务、任务也已成功，但结果没交回。
// 新进程重新发起 /model 时必须直接接手这份结果，不能再建任务、再扣一次费。
func TestCloudAgentModelStepAdoptsOrphanedStepTask(t *testing.T) {
	s, db, a := agentMediaFixture(t)
	s.disablePiRuntime = true
	run, _ := agentMediaRun(t, s, a, "auto")

	// 第一个进程：调度这一步，但还没等到结果就"崩溃"。
	ctx, cancel := context.WithCancel(context.Background())
	messages := []map[string]any{{"role": "user", "content": "继续"}}
	done := make(chan struct{})
	go func() {
		_, _, _ = s.runCloudAgentModelStep(ctx, "user", run.ID, messages, "off")
		close(done)
	}()
	var orphanID string
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && orphanID == "" {
		latest, err := s.repo.CloudAgent("user", run.ID)
		if err != nil {
			t.Fatal(err)
		}
		state, err := cloudAgentDecode(latest)
		if err != nil {
			t.Fatal(err)
		}
		orphanID = state.ActiveTaskID
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	<-done
	if orphanID == "" {
		t.Fatal("first process never scheduled a model step")
	}
	// 孤儿步骤已经用完最后一次调用额度；接回已付费结果不可再占新步数。
	saved, orphan := agentInterjectionState(t, s, run.ID)
	if orphan.Step == 0 {
		t.Fatal("missing billed step")
	}
	orphan.Request.Budget.MaxSteps = orphan.Step
	// 模拟升级：历史合同允许接回已付费的原步骤，不能再启动下一步。
	orphan.Policy.CompilerVersion = "legacy-compiler"
	interjectionSaveState(t, s, db, saved, &orphan)
	if err := db.Model(&model.Task{}).Where("id = ?", orphanID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"text":"已完成"}`}).Error; err != nil {
		t.Fatal(err)
	}
	var before int64
	if err := db.Model(&model.Task{}).Where("agent_run_id = ? AND operation = ?", run.ID, cloudAgentStepOperation).Count(&before).Error; err != nil {
		t.Fatal(err)
	}

	// 第二个进程：重新发起同一步。
	result, _, err := s.runCloudAgentModelStep(context.Background(), "user", run.ID, messages, "off")
	if err != nil {
		t.Fatal(err)
	}
	if text, _ := result.(map[string]any)["text"].(string); text != "已完成" {
		t.Fatalf("adopted result = %#v", result)
	}
	var after int64
	if err := db.Model(&model.Task{}).Where("agent_run_id = ? AND operation = ?", run.ID, cloudAgentStepOperation).Count(&after).Error; err != nil {
		t.Fatal(err)
	}
	if after != before {
		t.Fatalf("recovery created %d new step task(s); want the orphaned task to be adopted", after-before)
	}
	latest, err := s.repo.CloudAgent("user", run.ID)
	if err != nil {
		t.Fatal(err)
	}
	state, err := cloudAgentDecode(latest)
	if err != nil {
		t.Fatal(err)
	}
	if state.ActiveTaskID != "" {
		t.Fatalf("adopted step was not released: active=%s", state.ActiveTaskID)
	}
	if err := cloudAgentPiModelAdmission(latest, &state); err == nil {
		t.Fatal("obsolete execution contract authorized another paid step")
	}
}

func TestCloudAgentPiReplaysCommittedStepBeforeSnapshot(t *testing.T) {
	s, db, runID := piOutputLimitFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	const prompt = "你好"
	messages := []map[string]any{{"role": "user", "content": prompt, "timestamp": 1}}
	st, _, err := s.scheduleCloudAgentPiModelStep(ctx, "user", runID, messages, "off", false, nil)
	if err != nil {
		t.Fatal(err)
	}
	task, err := s.repo.TaskForUser("user", st.ActiveTaskID)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.repo.SettleBillingOrder(task.BillingOrderID, "controlled-paid-step"); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{
		"status": model.TaskStatusSucceeded, "result_json": `{"text":"已完成","reasoning":"核对完成"}`,
	}).Error; err != nil {
		t.Fatal(err)
	}
	// The coordinator consumed the paid task, then exited before Pi could
	// checkpoint the response. Even an exhausted budget must allow this read.
	run, active := agentInterjectionState(t, s, runID)
	active.Request.Budget.MaxSteps = active.Step
	interjectionSaveState(t, s, db, run, &active)
	first, _, err := s.runCloudAgentModelStep(withPiStepStart(ctx, prompt, nil), "user", runID, messages, "off")
	if err != nil {
		t.Fatal(err)
	}
	before, committed := agentInterjectionState(t, s, runID)
	p, err := pendingPiStepReplay(&committed, 0, "", "")
	if err != nil || p == nil || p.TaskID != task.ID || committed.ActiveTaskID != "" {
		t.Fatalf("missing committed step: %+v %v", p, err)
	}
	messages[0]["timestamp"] = 2
	recoverCtx := withPiStepStart(ctx, prompt, p)
	next, retryable, err := s.runCloudAgentModelStep(recoverCtx, "user", runID, messages, "off")
	if err != nil || retryable || creationHash(first) != creationHash(next) {
		t.Fatalf("replay=%+v retry=%v err=%v", next, retryable, err)
	}
	checkBlocked := func(reason string) {
		t.Helper()
		if _, retry, err := s.runCloudAgentModelStep(recoverCtx, "user", runID, messages, "off"); retry || agentModelErrorReason(err) != agentModelFailureSubmission {
			t.Fatalf("%s: retry=%v err=%v", reason, retry, err)
		}
	}
	messages[0]["content"] = "新要求"
	checkBlocked("changed input")
	messages[0]["content"] = prompt
	if err := db.Model(&model.BillingOrder{}).Where("id = ?", task.BillingOrderID).Update("status", "unknown").Error; err != nil {
		t.Fatal(err)
	}
	checkBlocked("unknown original charge")
	after, state := agentInterjectionState(t, s, runID)
	if before.Revision != after.Revision || state.Step != committed.Step || len(state.Events) != len(committed.Events) {
		t.Fatal("recovery rewrote the step or duplicated events")
	}
	var tasks, orders int64
	if err := db.Model(&model.Task{}).Where("agent_run_id = ? AND operation = ?", runID, cloudAgentStepOperation).Count(&tasks).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.BillingOrder{}).Where("task_id = ?", task.ID).Count(&orders).Error; err != nil {
		t.Fatal(err)
	}
	if tasks != 1 || orders != 1 {
		t.Fatalf("recovery created tasks=%d orders=%d", tasks, orders)
	}
}

func TestCloudAgentPiReplayRejectsChangedCheckpoint(t *testing.T) {
	messages := []map[string]any{{"role": "system", "content": "host"}, {"role": "toolResult", "toolCallId": "call", "content": "original"}}
	p := &cloudAgentStepReplay{
		TaskID: "step", SnapshotRevision: 4, SnapshotHash: hashContentSHA256("snapshot"),
		InputHash: piStepInputHash(messages, "off", false), PromptHash: hashContentSHA256("继续"),
	}
	state := cloudAgentRuntime{PiStepReplay: p, PiModelTaskID: "step"}
	if _, err := pendingPiStepReplay(&state, 4, "changed", ""); err == nil {
		t.Fatal("same revision with divergent JSONL was accepted")
	}
	if _, err := pendingPiStepReplay(&state, 3, "snapshot", ""); err == nil {
		t.Fatal("lost revision was accepted")
	}
	if pending, err := pendingPiStepReplay(&state, 5, "new", ""); err != nil || pending != nil {
		t.Fatal("newer checkpoint replayed an old step")
	}
	state.CallIndex = 1
	if pending, err := pendingPiStepReplay(&state, 4, "snapshot", "审批后续跑"); err != nil || pending != nil {
		t.Fatal("continuation after an approved call replayed an old step")
	}
	start := piStepStart{prompt: "继续", pending: p}
	messages = append(messages, map[string]any{"role": "user", "content": "继续"})
	if !p.matches(start, messages, "off", false) || p.matches(start, messages, "off", true) {
		t.Fatal("tool continuation and compaction must remain distinct")
	}
	messages[1]["content"] = "other"
	if p.matches(start, messages, "off", false) {
		t.Fatal("different tool result matched")
	}
}

func TestCloudAgentPiRecoversFailedStepUsingOriginalSubmissionFacts(t *testing.T) {
	for _, uncertain := range []bool{true, false} {
		name := "transient-retried"
		if uncertain {
			name = "submission-uncertain"
		}
		t.Run(name, func(t *testing.T) {
			s, db, runID := piOutputLimitFixture(t)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			firstCtx, interrupt := context.WithCancel(ctx)
			defer interrupt()
			done := make(chan error, 1)
			payload := map[string]json.RawMessage{"messages": json.RawMessage(`[{"role":"user","content":"你好"}]`)}
			call := func(callCtx context.Context) {
				_, err := s.cloudAgentPiModel(callCtx, "user", runID, payload)
				done <- err
			}
			go call(firstCtx)
			taskID := waitCloudAgentModelTask(t, ctx, s, runID, "", done)
			interrupt()
			<-done
			task, err := s.repo.TaskForUser("user", taskID)
			if err != nil {
				t.Fatal(err)
			}
			if uncertain {
				recordTaskDiagnostic(task, "preparation", "preparation_failed", "unknown", "reconcile_submission", routeDispatchUncertainError{"上一次提交结果不明确"})
			} else {
				recordTaskDiagnostic(task, "execution", "provider_execution_failed", "not_submitted", "correct_input", providerHTTPError{StatusCode: 429})
				if err := s.repo.RefundBillingOrder(task.BillingOrderID, "确定上游拒收"); err != nil {
					t.Fatal(err)
				}
			}
			if err := db.Create(&model.ApiCallLog{ID: "orphan-call", UserID: "user", TaskID: taskID, Status: model.ApiCallStatusFailed, StatusCode: 429}).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(task).Updates(map[string]any{"status": model.TaskStatusFailed, "execution_diagnostic_json": task.ExecutionDiagnosticJSON}).Error; err != nil {
				t.Fatal(err)
			}
			go call(ctx)
			wantTasks := int64(1)
			if uncertain {
				if err := <-done; agentModelErrorReason(err) != agentModelFailureSubmission {
					t.Fatalf("original failure not surfaced: %v", err)
				}
				run, state := agentInterjectionState(t, s, runID)
				last := state.Events[len(state.Events)-1]
				if run.Status != "failed" || !strings.Contains(run.FailureMessage, "任务中心") || !strings.Contains(run.FailureMessage, taskID) || last.Type != "run_failed" || last.Payload["reason"] != string(agentModelFailureSubmission) || last.Payload["taskId"] != taskID || last.Payload["text"] != run.FailureMessage {
					t.Fatalf("missing actionable terminal event: status=%s event=%v", run.Status, last)
				}
				if err := s.finishCloudAgentCleanup(ctx, run); err != nil {
					t.Fatal(err)
				}
				stored, err := s.repo.CloudAgent("user", runID)
				if err != nil || stored.Status != "failed" || stored.ActiveTaskID != "" || stored.CleanupPending {
					t.Fatalf("failed run did not settle: %+v %v", stored, err)
				}
			} else {
				wantTasks++
				retryID := waitCloudAgentModelTask(t, ctx, s, runID, taskID, done)
				if err := db.Model(&model.Task{}).Where("id = ?", retryID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"text":"你好"}`}).Error; err != nil {
					t.Fatal(err)
				}
				if err := <-done; err != nil {
					t.Fatal(err)
				}
			}
			steps := db.Model(&model.Task{}).Where("agent_run_id = ? AND operation = ?", runID, cloudAgentStepOperation)
			var count, orders int64
			if err := steps.Count(&count).Error; err != nil || count != wantTasks {
				t.Fatalf("step count=%d want=%d err=%v", count, wantTasks, err)
			}
			if err := db.Model(&model.BillingOrder{}).Where("task_id IN (?)", steps.Select("id")).Count(&orders).Error; err != nil || orders != wantTasks {
				t.Fatalf("order count=%d want=%d err=%v", orders, wantTasks, err)
			}
		})
	}
}

func TestCloudAgentPiTurnSettled(t *testing.T) {
	header := `{"type":"session","id":"s"}`
	user := `{"type":"message","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}`
	done := `{"type":"message","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"ok"}]}}`
	tool := `{"type":"message","message":{"role":"assistant","stopReason":"toolUse","content":[{"type":"toolCall","id":"c"}]}}`
	meta := `{"type":"thinking_level_change","thinkingLevel":"off"}`
	settled := &cloudAgentRuntime{PiAssistantResponses: 1}
	cases := []struct {
		name  string
		jsonl string
		state *cloudAgentRuntime
		want  bool
	}{
		{"final answer", strings.Join([]string{header, user, done, meta}, "\n") + "\n", settled, true},
		{"pending user prompt", strings.Join([]string{header, done, user}, "\n"), settled, false},
		{"tool call pending", strings.Join([]string{header, user, tool}, "\n"), settled, false},
		{"no response this run", strings.Join([]string{header, user, done}, "\n"), &cloudAgentRuntime{}, false},
		{"active task", strings.Join([]string{header, user, done}, "\n"), &cloudAgentRuntime{PiAssistantResponses: 1, ActiveTaskID: "t"}, false},
		{"empty", "", settled, false},
	}
	for _, tc := range cases {
		if got := cloudAgentPiTurnSettled(tc.jsonl, tc.state); got != tc.want {
			t.Errorf("%s: settled = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestCloudAgentManualRecoveryVerifiesRevisionAndIdentity(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	run, st := agentInterjectionState(t, s, root.ID)
	doc, err := creationDocument(`{"nodes":[]}`)
	if err != nil {
		t.Fatal(err)
	}
	st.Delivery = &CloudAgentDelivery{Status: "verified", Items: []CloudAgentDeliveryItem{{
		StepID: "edit", CallID: "original-write", Status: "verified", Tool: "canvas_apply_ops", SourceVersion: cloudAgentCanvasHash(doc),
	}}}
	run.Status = "completed"
	interjectionSaveState(t, s, db, run, &st)
	run, st = agentInterjectionState(t, s, root.ID)
	req := CloudAgentRecoveryRequest{ExpectedRevision: run.Revision, Action: "recheck", StepID: "edit", CallID: "original-write", IdempotencyKey: "verify-1"}
	if _, err := s.RecoverCloudAgentRun(t.Context(), "other", root.ID, req); err == nil {
		t.Fatal("cross-account verification allowed")
	}
	for _, mutation := range []func(*CloudAgentRecoveryRequest){
		func(r *CloudAgentRecoveryRequest) { r.ExpectedRevision-- },
		func(r *CloudAgentRecoveryRequest) { r.CallID = "unrelated" },
		func(r *CloudAgentRecoveryRequest) { r.StepID = "sibling" },
		func(r *CloudAgentRecoveryRequest) { r.Action = "restore_result" },
		func(r *CloudAgentRecoveryRequest) { r.IdempotencyKey = "" },
	} {
		invalid := req
		mutation(&invalid)
		if _, err := s.RecoverCloudAgentRun(t.Context(), "user", root.ID, invalid); err == nil {
			t.Fatalf("accepted invalid recovery %+v", invalid)
		}
	}
	first, err := s.RecoverCloudAgentRun(t.Context(), "user", root.ID, req)
	if err != nil || first.Status != "verified" || first.Revision != run.Revision+1 || first.Delivery == nil {
		t.Fatalf("verification=%+v err=%v", first, err)
	}
	repeat, err := s.RecoverCloudAgentRun(t.Context(), "user", root.ID, req)
	if err != nil || !repeat.Replayed || repeat.Revision != first.Revision {
		t.Fatalf("duplicate verification=%+v err=%v", repeat, err)
	}
	req.ExpectedRevision = first.Revision
	if _, err := s.RecoverCloudAgentRun(t.Context(), "user", root.ID, req); err == nil {
		t.Fatal("one key accepted two requests")
	}
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", run.CanvasID).Update("payload_json", `{"nodes":[{"id":"newer","type":"text","metadata":{"content":"新编辑"}}]}`).Error; err != nil {
		t.Fatal(err)
	}
	req.IdempotencyKey = "verify-2"
	changed, err := s.RecoverCloudAgentRun(t.Context(), "user", root.ID, req)
	if err != nil || changed.Status == "verified" || changed.Delivery == nil {
		t.Fatalf("stale delivery still accepted: %+v err=%v", changed, err)
	}
	final, state := agentInterjectionState(t, s, root.ID)
	if final.Status != "completed" || len(state.RecoveryReceipts) != 2 || len(state.TaskIDs) != len(st.TaskIDs) || final.Revision != run.Revision+2 {
		t.Fatalf("recheck duplicated work or changed terminal state: %s rev=%d", final.Status, final.Revision)
	}
}

func TestCloudAgentManualRecoveryUsesOriginalTaskOnly(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	task := &model.Task{ID: "step-for-recovery", AgentRunID: root.ID, UserID: "user", ProjectID: run.CanvasID, Operation: cloudAgentStepOperation, Type: "canvas_text", Status: model.TaskStatusQueued}
	if err := db.Create(task).Error; err != nil {
		t.Fatal(err)
	}
	state.ActiveTaskID = task.ID
	state.TaskIDs = append(state.TaskIDs, task.ID)
	state.Step++
	run.Status = "running"
	interjectionSaveState(t, s, db, run, &state)
	run, state = agentInterjectionState(t, s, root.ID)
	var req CloudAgentRecoveryRequest
	for _, opt := range s.cloudAgentRecoveryOptions(run, &state) {
		if opt.Action == "reattach" && opt.TaskID == task.ID {
			req = CloudAgentRecoveryRequest{Action: opt.Action, CallID: opt.CallID, ExpectedRevision: run.Revision, IdempotencyKey: "reattach-1"}
		}
	}
	if req.CallID == "" {
		t.Fatal("active task had no server-issued selector")
	}
	first, err := s.RecoverCloudAgentRun(t.Context(), "user", root.ID, req)
	if err != nil || first.Status != "monitoring" || first.TaskID != task.ID {
		t.Fatalf("active recovery: %+v %v", first, err)
	}
	second, err := s.RecoverCloudAgentRun(t.Context(), "user", root.ID, req)
	if err != nil || !second.Replayed || second.TaskID != task.ID {
		t.Fatalf("duplicate recovery: %+v %v", second, err)
	}
	if err := db.Model(task).Updates(map[string]any{"status": model.TaskStatusFailed, "provider_request_id": "may-have-billed"}).Error; err != nil {
		t.Fatal(err)
	}
	req.ExpectedRevision, req.IdempotencyKey = first.Revision, "another"
	for _, action := range []string{"reattach", "restore_result", "prepare_rework", "request_approval"} {
		req.Action = action
		if _, err := s.RecoverCloudAgentRun(t.Context(), "user", root.ID, req); err == nil {
			t.Fatalf("unconfirmed submission permitted %s", action)
		}
	}
	req.Action = "query_original"
	got, err := s.RecoverCloudAgentRun(t.Context(), "user", root.ID, req)
	if err != nil || got.TaskID != task.ID || got.Status != string(model.TaskStatusFailed) || got.Draft != "" {
		t.Fatalf("read-only receipt: %+v %v", got, err)
	}
	if err := db.Delete(task).Error; err != nil {
		t.Fatal(err)
	}
	got, err = s.RecoverCloudAgentRun(t.Context(), "user", root.ID, req)
	if err != nil || got.Status != "unknown" || got.Draft != "" {
		t.Fatalf("missing original was resubmitted: %+v %v", got, err)
	}
	latest, state := agentInterjectionState(t, s, root.ID)
	if latest.Revision != first.Revision || state.Step != 1 || len(state.TaskIDs) != 2 || state.ActiveTaskID != task.ID {
		t.Fatal("original task or step allowance changed")
	}
	var orders int64
	if err := db.Model(&model.BillingOrder{}).Where("task_id = ?", task.ID).Count(&orders).Error; err != nil || orders != 0 {
		t.Fatalf("recovery purchased a new task: orders=%d err=%v", orders, err)
	}
	// The generation task has been pruned, but the user's retained accounting
	// records remain authoritative. Exclude other users and unrelated orders.
	for _, bill := range []model.BillingOrder{
		{ID: "original-settled", UserID: "user", IdempotencyKey: "old-1", TaskID: task.ID, Status: model.BillingStatusSettled, ActualAmountMicrocredits: CreditScale},
		{ID: "original-refunded", UserID: "user", IdempotencyKey: "old-2", TaskID: task.ID, Status: model.BillingStatusRefunded, RefundedAmountMicrocredits: 3},
		{ID: "original-pending", UserID: "user", IdempotencyKey: "old-3", TaskID: task.ID, Status: model.BillingStatusUncertain, AmountMicrocredits: 5},
		{ID: "other-user", UserID: "other", IdempotencyKey: "old-1", TaskID: task.ID, Status: model.BillingStatusSettled, ActualAmountMicrocredits: 7 * CreditScale},
	} {
		if err := db.Create(&bill).Error; err != nil {
			t.Fatal(err)
		}
	}
	req.IdempotencyKey = "check-retained-order"
	view, err := s.CloudAgentRun("user", root.ID)
	if err != nil || view.ActiveMessage != nil || view.BudgetSummary == nil || view.BudgetSummary.SettledMicrocredits != CreditScale ||
		len(view.RecoveryOptions) != 1 || view.RecoveryOptions[0].Action != "query_original" || view.RecoveryOptions[0].CallID != req.CallID {
		t.Fatalf("cannot open retained receipts through run details: %+v %v", view, err)
	}
	got, err = s.RecoverCloudAgentRun(t.Context(), "user", root.ID, req)
	if err != nil || got.Status != "unknown" || !strings.Contains(got.Message, "任务记录已缺失") || !strings.Contains(got.Message, "已结算 1 积分") ||
		!strings.Contains(got.Message, "已退款") || !strings.Contains(got.Message, "待核对") || strings.Contains(got.Message, "8 积分") {
		t.Fatalf("lost or mixed retained order receipts: %+v %v", got, err)
	}
}

func TestCloudAgentManualRecoveryDraftAndCancellation(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	run, state := agentInterjectionState(t, s, root.ID)
	run.Status = "failed"
	for _, action := range []string{"prepare_rework", "request_approval"} {
		state.event(run.ID, "tool_failed", map[string]any{"callId": action + "-call", "recovery": map[string]any{"action": action}})
	}
	interjectionSaveState(t, s, db, run, &state)
	run, state = agentInterjectionState(t, s, root.ID)
	for _, action := range []string{"prepare_rework", "request_approval"} {
		req := CloudAgentRecoveryRequest{Action: action, CallID: action + "-call", IdempotencyKey: action, ExpectedRevision: run.Revision}
		got, err := s.RecoverCloudAgentRun(t.Context(), "user", run.ID, req)
		if err != nil || got.Status != "draft" || got.Draft == "" || got.TaskID != "" {
			t.Fatalf("manual approval draft: %+v %v", got, err)
		}
	}
	run.Status = "cancelled"
	interjectionSaveState(t, s, db, run, &state)
	run, state = agentInterjectionState(t, s, root.ID)
	if opts := s.cloudAgentRecoveryOptions(run, &state); len(opts) != 0 {
		t.Fatalf("cancelled run offered unapproved recovery: %+v", opts)
	}
}

func TestCloudAgentManualRecoveryReusesSavedMedia(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	s.legacyCloudAgentRootTask = false
	req := agentTestRequest()
	req.PermissionMode = "request_approval"
	root := finishProjectMemoryRun(t, s, req)
	run, st := agentInterjectionState(t, s, root.ID)
	task := &model.Task{ID: "output-original", Type: "canvas_image", UserID: run.UserID, ProjectID: run.CanvasID,
		AgentRunID: run.ID, ApprovalID: "accepted", Status: model.TaskStatusSucceeded, ResultJSON: `{"images":[{"storageKey":"resource:ref-one"}]}`}
	recordTaskWritebackDiagnostic(task, "cat", "failed", "target_locked", creationConflict("目标已锁定"))
	if err := db.Create(task).Error; err != nil {
		t.Fatal(err)
	}
	st.TaskIDs = append(st.TaskIDs, task.ID)
	st.Decisions = map[string]string{"accepted": "approve"}
	st.Delivery = &CloudAgentDelivery{Status: "failed", Items: []CloudAgentDeliveryItem{{CallID: "write", TaskID: task.ID, NodeID: "cat", Tool: "generate_media", Status: "failed"}}}
	run.Status = "failed"
	interjectionSaveState(t, s, db, run, &st)
	run, st = agentInterjectionState(t, s, run.ID)
	var input CloudAgentRecoveryRequest
	for _, option := range s.cloudAgentRecoveryOptions(run, &st) {
		if option.Action == "restore_result" {
			input = CloudAgentRecoveryRequest{ExpectedRevision: run.Revision, CallID: option.CallID, Action: option.Action, IdempotencyKey: "restore-original"}
		}
	}
	if input.CallID == "" {
		t.Fatal("no original media recovery offered")
	}
	edit := func(binding string, locked bool) {
		t.Helper()
		body, err := json.Marshal(map[string]any{"nodes": []any{
			map[string]any{"type": "image", "id": "cat", "position": map[string]any{"x": 0, "y": 0}, "width": 200, "height": 200,
				"metadata": map[string]any{"taskId": binding, "status": "error", "locked": locked}},
			map[string]any{"type": "text", "id": "sibling", "position": map[string]any{"x": 300, "y": 0}, "metadata": map[string]any{"content": "用户的新内容"}},
		}, "connections": []any{}})
		if err != nil {
			t.Fatal(err)
		}
		if err := db.Model(&model.CanvasProject{}).Where("id = ?", run.CanvasID).Update("payload_json", string(body)).Error; err != nil {
			t.Fatal(err)
		}
	}
	edit("another", false)
	if _, err := s.RecoverCloudAgentRun(t.Context(), "user", run.ID, input); err == nil {
		t.Fatal("recovered to another generation")
	}
	edit(task.ID, true)
	if _, err := s.RecoverCloudAgentRun(t.Context(), "user", run.ID, input); err == nil {
		t.Fatal("recovered onto a locked target")
	}
	edit(task.ID, false)
	got, err := s.RecoverCloudAgentRun(t.Context(), "user", run.ID, input)
	if err != nil || got.Status != "restored" || got.TaskID != task.ID {
		t.Fatalf("restore=%+v err=%v", got, err)
	}
	duplicate, err := s.RecoverCloudAgentRun(t.Context(), "user", run.ID, input)
	if err != nil || !duplicate.Replayed || duplicate.Revision != got.Revision {
		t.Fatalf("duplicate=%+v err=%v", duplicate, err)
	}
	canvas, err := s.repo.CanvasProjectForUser("user", run.CanvasID)
	if err != nil || !strings.Contains(canvas.PayloadJSON, "用户的新内容") || !strings.Contains(canvas.PayloadJSON, "resource:ref-one") {
		t.Fatalf("writeback lost the original or changed the sibling: %+v %v", canvas, err)
	}
	final, saved := agentInterjectionState(t, s, run.ID)
	if final.Status != "failed" || final.CleanupPending || len(saved.TaskIDs) != len(st.TaskIDs) || saved.TaskIDs[len(saved.TaskIDs)-1] != task.ID {
		t.Fatal("manual writeback started another run or charge")
	}
}

func TestCloudAgentManualRecoveryLegacyAndExternalReview(t *testing.T) {
	s, db, root := interjectionPiRoot(t)
	run, st := agentInterjectionState(t, s, root.ID)
	task := &model.Task{ID: "legacy-task", UserID: run.UserID, ProjectID: run.CanvasID, AgentRunID: run.ID, Type: "canvas_text", Operation: cloudAgentStepOperation, Status: model.TaskStatusRunning}
	if err := db.Create(task).Error; err != nil {
		t.Fatal(err)
	}
	st.ActiveTaskID, st.Policy.CompilerVersion = task.ID, "legacy"
	st.TaskIDs = append(st.TaskIDs, task.ID)
	st.Step++
	run.Status = "running"
	interjectionSaveState(t, s, db, run, &st)
	run, st = agentInterjectionState(t, s, root.ID)
	opts := s.cloudAgentRecoveryOptions(run, &st)
	if len(opts) != 1 || opts[0].Action != "query_original" {
		t.Fatalf("legacy run offered execution under a different policy: %+v", opts)
	}
	_, err := s.RecoverCloudAgentRun(t.Context(), run.UserID, run.ID, CloudAgentRecoveryRequest{
		ExpectedRevision: run.Revision, CallID: opts[0].CallID, Action: "reattach", IdempotencyKey: "force",
	})
	if err == nil {
		t.Fatal("reattached legacy run from a forged request")
	}
	index := 0
	st.ActiveTaskID = ""
	st.Request.ProfessionalSources = []AgentMemorySource{{Type: "ecommerce", ID: "campaign", Version: "selection-one"}}
	st.Delivery = &CloudAgentDelivery{Items: []CloudAgentDeliveryItem{{
		CallID: "quality-1", Tool: "ecommerce_quality_check", SourceIndex: &index, ReviewID: "review", TaskID: "external-task", Status: "pending",
	}}}
	opts = s.cloudAgentRecoveryOptions(run, &st)
	if len(opts) != 1 || opts[0].Action != "recheck" || opts[0].CallID == "" || opts[0].TaskID != "" {
		t.Fatalf("outside project review did not get a read-only selector: %+v", opts)
	}
	st.Delivery.Items[0].SourceIndex = nil
	if len(s.cloudAgentRecoveryOptions(run, &st)) != 0 {
		t.Fatal("unbound quality review accepted")
	}
}
