package app

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	agenttool "yingce/backend/internal/agent/tool"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func productionRecoveryFixture(t *testing.T) (*Service, *gorm.DB, *model.AgentProduction, *model.AgentProductionBinding) {
	t.Helper()
	s, db, head := productionViewFixture(t)
	run, st := agentInterjectionState(t, s, head.RootRunID)
	payload := productionPayload{
		Action:                productionAction{StepID: "step-render", Domain: "render", Action: "compose"},
		Prepared:              productionResult{Version: "source-version"},
		Result:                productionResult{Pending: true},
		AuthorizationRevision: head.AuthorizationRevision,
	}
	b := &model.AgentProductionBinding{ID: "binding", UserID: "user", ProductionID: head.ID, RunID: run.ID,
		OperationKey: "original-operation-key", Domain: "render", Action: "compose", StepID: "step-render",
		ApprovalID: "approved-action", InputDigest: productionInputDigest(payload), ObjectVersion: payload.Prepared.Version,
		PlanRevision: 1, Generation: 1}
	b.NativeJobID = productionCutTaskID(b)
	b.TaskID = b.NativeJobID
	payload.Result.TaskID, payload.Result.NativeJobID = b.TaskID, b.NativeJobID
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	b.PayloadJSON = string(raw)
	if err := s.repo.CreateAgentProductionBinding(b); err != nil {
		t.Fatal(err)
	}
	task := model.Task{ID: b.TaskID, UserID: run.UserID, Operation: agentRenderOperation, Type: model.TaskTypeTimelineRender,
		RequestID: b.ID, ApprovalID: b.ApprovalID, Status: model.TaskStatusRunning, InputJSON: "{}"}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	st.ProductionPending = b.OperationKey
	st.PlanRevision = 1
	st.Plan = []cloudAgentPlanItem{{ID: b.StepID, Title: "原视频合成", Status: "doing", ToolName: agenttool.ProductionControl, Domain: b.Domain, Action: b.Action, ApprovalID: b.ApprovalID}}
	st.Decisions[b.ApprovalID] = "approve"
	run.Status = "running"
	approvalPauseSaveState(t, s, db, run, &st)
	return s, db, head, b
}

func TestCloudAgentProductionRecoveryWaitsWithoutSeat(t *testing.T) {
	s, db, head, b := productionRecoveryFixture(t)
	s.agentAdmission.active = 64
	run, st := agentInterjectionState(t, s, b.RunID)
	if !errors.Is(s.blockProductionDispatch(t.Context(), b.UserID, b.RunID, &st), cloudAgentPiPause("awaiting_media")) {
		t.Fatal("in-flight work did not block another dispatch")
	}
	if _, err := s.cloudAgentPiModel(t.Context(), b.UserID, b.RunID, interjectionModelPayload(t, []map[string]any{{"role": "user", "content": "继续"}})); !errors.Is(err, cloudAgentPiPause("awaiting_media")) {
		t.Fatalf("late /model reached a new order: %v", err)
	}
	head.PauseRequested = true
	if err := s.repo.SaveAgentProduction(head, head.ControlRevision); err != nil {
		t.Fatal(err)
	}
	// A callback arriving after a user pause never reaches the tool executor.
	call := cloudAgentCall{ID: "late-read"}
	call.Function.Name, call.Function.Arguments = "model_list", "{}"
	st.Calls = []cloudAgentCall{call}
	st.CallIndex = 0
	approvalPauseSaveState(t, s, db, run, &st)
	run, st = agentInterjectionState(t, s, b.RunID)
	value, err := s.executeCloudAgentRuntimeTool(t.Context(), b.UserID, b.RunID, call, st.PiModelTaskID)
	paused, ok := value.(map[string]any)
	if err != nil || !ok || paused["pause"] != true || paused["content"] != cloudAgentPiProductionPauseText {
		t.Fatalf("late callback did not yield: %v %v", value, err)
	}
	// Simulate two recovery ticks. A pause stops new work, but the original
	// task is still queried and must not be turned into another purchase.
	for i := 0; i < 2; i++ {
		err := s.withAgentRunnerLease(t.Context(), b.UserID, b.RunID, func(owner context.Context) error {
			end := time.Now().Add(-time.Second)
			routed, e := s.routeAgentBeforeAdmission(owner, b.UserID, b.RunID, &end)
			if !routed || e != nil {
				t.Fatalf("route=%t err=%v", routed, e)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	after, read := agentInterjectionState(t, s, b.RunID)
	if after.Revision != run.Revision || read.ProductionPending != b.OperationKey || after.RunnerToken != "" || s.agentAdmission.waiting() != 0 {
		t.Fatal("poll retained ownership, occupied a seat, or rewrote the pending step")
	}
	if err := db.Model(&model.Task{}).Where("id = ?", b.TaskID).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	s.runOwnedCloudAgent(t.Context(), b.UserID, b.RunID)
	failed, read := agentInterjectionState(t, s, b.RunID)
	latest, err := s.repo.AgentProductionBinding(b.UserID, b.OperationKey)
	if err != nil || failed.Status != "failed" || read.ProductionPending != "" || read.Plan[0].Status == "done" ||
		latest.TaskID != b.TaskID || !strings.Contains(latest.PayloadJSON, "failure") {
		t.Fatalf("missing original failure: %s %v", failed.Status, err)
	}
	var tasks, orders int64
	if db.Model(&model.Task{}).Count(&tasks).Error != nil || db.Model(&model.BillingOrder{}).Count(&orders).Error != nil || tasks != 2 || orders != 0 {
		t.Fatalf("unexpected purchase: tasks=%d orders=%d", tasks, orders)
	}
}

func TestCloudAgentProductionRecoveryReceiptCAS(t *testing.T) {
	s, _, head, b := productionRecoveryFixture(t)
	run, st := agentInterjectionState(t, s, b.RunID)
	for _, change := range []func(*model.AgentProductionBinding){
		func(x *model.AgentProductionBinding) { x.UserID = "other" },
		func(x *model.AgentProductionBinding) { x.RunID = "unrelated" },
		func(x *model.AgentProductionBinding) { x.ProductionID = "unrelated" },
		func(x *model.AgentProductionBinding) { x.ApprovalID = "different" },
		func(x *model.AgentProductionBinding) { x.InputDigest = "changed" },
	} {
		bad := *b
		change(&bad)
		if _, err := restoreProductionAction(run, &st, &bad); err == nil {
			t.Fatal("accepted unrelated job")
		}
	}
	if checkProductionReceipt(b, productionResult{NativeJobID: "another", ReceiptRef: "wrong"}) == nil {
		t.Fatal("accepted replaced native job")
	}
	head.PauseRequested = true
	if err := s.repo.SaveAgentProduction(head, head.ControlRevision); err != nil {
		t.Fatal(err)
	}
	// Exercise the transaction independently of the real FFmpeg test.
	settled := productionResult{NativeJobID: b.NativeJobID, TaskID: b.TaskID, ReceiptRef: "verified-resource", Data: strings.Repeat("report", 50000)}
	var old context.Context
	if err := s.withAgentRunnerLease(t.Context(), b.UserID, b.RunID, func(owner context.Context) error { old = owner; return nil }); err != nil {
		t.Fatal(err)
	}
	if err := s.withAgentRunnerLease(t.Context(), b.UserID, b.RunID, func(owner context.Context) error {
		candidate := *b
		p, err := restoreProductionAction(run, &st, &candidate)
		if err != nil {
			return err
		}
		if err = s.commitProductionReceipt(old, run, &st, p, settled, nil); err == nil {
			t.Fatal("orphan committed result")
		}
		p, err = restoreProductionAction(run, &st, b)
		if err != nil {
			return err
		}
		if err = s.commitProductionReceipt(owner, run, &st, p, settled, nil); err != nil {
			return err
		}
		if err = s.commitProductionReceipt(owner, run, &st, p, settled, nil); !errors.Is(err, errAgentRunnerBusy) {
			t.Fatalf("old revision replay: %v", err)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	done, read := agentInterjectionState(t, s, b.RunID)
	got, err := s.repo.AgentProductionBinding(b.UserID, b.OperationKey)
	if err != nil || len(got.PayloadJSON) > 256<<10 || strings.Contains(read.PiResumePrompt, "report") {
		t.Fatalf("unbounded recovery payload or lost binding: %v", err)
	}
	if err != nil || done.Revision != run.Revision+1 || read.ProductionPending != "" || got.ReceiptRef != settled.ReceiptRef || read.Plan[0].Status != "done" || !strings.Contains(read.PiResumePrompt, settled.ReceiptRef) {
		t.Fatalf("receipt failed to reach the original step: %v %+v", err, read.Plan)
	}
	if !errors.Is(s.blockProductionDispatch(t.Context(), b.UserID, b.RunID, &read), cloudAgentPiPause("awaiting_user")) {
		t.Fatal("pause ignored")
	}
	head.PauseRequested = false
	if err := s.repo.SaveAgentProduction(head, head.ControlRevision); err != nil {
		t.Fatal(err)
	}
	if err := s.blockProductionDispatch(t.Context(), b.UserID, b.RunID, &read); err != nil {
		t.Fatal(err)
	}
	head.StopRequested = true
	if err := s.repo.SaveAgentProduction(head, head.ControlRevision); err != nil {
		t.Fatal(err)
	}
	s.runOwnedCloudAgent(t.Context(), b.UserID, b.RunID)
	stopped, _ := agentInterjectionState(t, s, b.RunID)
	if stopped.Status != "cancelled" {
		t.Fatal("stop restarted a production")
	}
	if err := s.repo.ValidateCloudAgentRunner(old, b.UserID, b.RunID); !errors.Is(err, repository.ErrCloudAgentRunnerLost) {
		t.Fatal("stale owner gained control")
	}
}

func TestCloudAgentProductionRecoveryCancelPreservesOriginalReceipt(t *testing.T) {
	s, db, head, b := productionRecoveryFixture(t)
	// Recreate the crash window after the native job was committed but
	// before the approving runner attached its pending operation.
	run, before := agentInterjectionState(t, s, b.RunID)
	before.ProductionPending = ""
	call := cloudAgentCall{ID: "approved-call"}
	call.Function.Name = agenttool.ProductionControl
	call.Function.Arguments = `{"operationKey":"` + b.OperationKey + `"}`
	before.Calls, before.CallIndex = []cloudAgentCall{call}, 0
	before.Approval = &cloudAgentApproval{ID: b.ApprovalID, Call: call, Decision: "approve", CallHash: cloudAgentApprovalCallHash(call)}
	approvalPauseSaveState(t, s, db, run, &before)
	if err := s.CancelCloudAgent(t.Context(), "user", b.RunID); err != nil {
		t.Fatal(err)
	}
	cancelled, st := agentInterjectionState(t, s, b.RunID)
	paused, err := s.repo.AgentProduction("user", head.ID, false)
	if err != nil || !paused.PauseRequested || paused.StopRequested || paused.ControlRevision != head.ControlRevision+1 ||
		cancelled.Status != "cancelled" || !cancelled.CleanupPending || st.ProductionPending != b.OperationKey {
		t.Fatalf("missing cancellation fence: %v %+v", err, paused)
	}
	if err := s.CancelCloudAgent(t.Context(), "user", b.RunID); err != nil {
		t.Fatal(err)
	}
	current, _ := agentInterjectionState(t, s, b.RunID)
	if current.Revision != cancelled.Revision {
		t.Fatal("duplicate cancellation mutated the original checkpoint")
	}
	// An interactive request has no runner lease and cannot manufacture a receipt.
	if err := s.repo.SaveCancelledAgentProductionReceipt(b, b.Revision); !errors.Is(err, repository.ErrCloudAgentRunnerLost) {
		t.Fatalf("unleased write: %v", err)
	}
	s.runOwnedCloudAgent(t.Context(), "user", b.RunID)
	task, err := s.repo.TaskForUser("user", b.TaskID)
	if err != nil || task.Status != model.TaskStatusRunning {
		t.Fatalf("cancellation disrupted the original native task: %v", err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", b.TaskID).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	s.runOwnedCloudAgent(t.Context(), "user", b.RunID)
	got, err := s.repo.AgentProductionBinding("user", b.OperationKey)
	final, st := agentInterjectionState(t, s, b.RunID)
	if err != nil || got.Revision != b.Revision+1 || got.TaskID != b.TaskID || !strings.Contains(got.PayloadJSON, "failure") ||
		final.Status != "cancelled" || st.ProductionPending != "" || st.PiResumePrompt != "" || st.Plan[0].Status == "done" {
		t.Fatalf("cancelled work restarted or receipt lost: status=%s pending=%s err=%v", final.Status, st.ProductionPending, err)
	}
	paused.PauseRequested = false
	if err := s.repo.SaveAgentProduction(paused, paused.ControlRevision); err != nil {
		t.Fatal(err)
	}
	if err := s.CancelCloudAgent(t.Context(), "user", b.RunID); err != nil {
		t.Fatal(err)
	}
	latest, err := s.repo.AgentProduction("user", head.ID, false)
	if err != nil || latest.PauseRequested || latest.ControlRevision != paused.ControlRevision {
		t.Fatalf("a repeated old cancellation paused resumed work: %v", err)
	}
}
