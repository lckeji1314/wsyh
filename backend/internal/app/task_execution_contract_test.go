package app

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/protocol"
)

func TestAgentMediaAdmissionPersistsOriginAndChargeAuthorization(t *testing.T) {
	s, _, args := agentMediaFixture(t)
	run, state := agentMediaRun(t, s, args, "auto")
	req, _, err := s.prepareCloudAgentMedia(run, &state, agentMediaCall(args))
	if err != nil {
		t.Fatal(err)
	}
	req.admission = &taskAdmission{ID: "generation-task", MaxCharge: 1000, AgentRunID: run.ID, GenerationID: "generation", ApprovalID: "approval"}
	req.creationPrepare = &creationTaskPreparation{}
	task, err := s.CreateTask(run.UserID, req)
	if err != nil {
		t.Fatal(err)
	}
	order := req.creationPrepare.Order
	if task.AgentRunID != run.ID || task.GenerationID != "generation" || task.ApprovalID != "approval" || order == nil || !order.ChargeLimitSet || task.AuthorizedChargeMicrocredits != order.AmountMicrocredits || order.ChargeLimitMicrocredits != order.AmountMicrocredits {
		t.Fatalf("incomplete generation authorization: task=%+v order=%+v", task, order)
	}
}

func TestAgentMediaRetryRequiresNewGenerationAuthorization(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	for _, task := range []model.Task{
		{ID: "agent-run-only", AgentRunID: "run"},
		{ID: "generation-only", GenerationID: "generation"},
		{ID: "operation-prefix", Operation: "cloud_agent_media"},
		{ID: "source", InputJSON: `{"metadata":{"source":"cloud_agent"}}`},
	} {
		task.UserID, task.Type, task.Status = "user", "canvas_video", model.TaskStatusFailed
		if task.Operation == "" {
			task.Operation = "image_to_video"
		}
		if task.InputJSON == "" {
			task.InputJSON = `{}`
		}
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
		if _, err := s.RetryTask(task.UserID, task.ID); err == nil || !strings.Contains(err.Error(), "Agent 重试") {
			t.Fatalf("media retry retained old authorization: %v", err)
		}
		stored, err := s.repo.Task(task.ID)
		if err != nil || stored.Status != model.TaskStatusFailed || stored.BillingOrderID != "" {
			t.Fatalf("retry changed old execution: %+v %v", stored, err)
		}
	}
}

func TestOrdinaryFailedAndCancelledTasksKeepRetryIdentity(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	for _, status := range []model.TaskStatus{model.TaskStatusFailed, model.TaskStatusCancelled} {
		task := model.Task{
			ID:        "ordinary-" + string(status),
			UserID:    "user",
			Type:      "canvas_text",
			Operation: "text",
			Status:    status,
			InputJSON: `{}`,
			RouteRun:  3,
		}
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}

		retried, err := s.RetryTask(task.UserID, task.ID)
		if err != nil {
			t.Fatalf("ordinary %s task should remain retryable: %v", status, err)
		}
		if retried.ID != task.ID || retried.Status != model.TaskStatusQueued || retried.RouteRun != 4 || retried.GenerationID != "" || retried.AgentRunID != "" {
			t.Fatalf("retry must reuse task execution identity without inventing an Agent generation: %+v", retried)
		}
		if _, err = s.RetryTask(task.UserID, task.ID); err == nil {
			t.Fatal("queued retry was accepted a second time")
		}
	}
}

func TestDirectMediaRetryCreatesNewSubmission(t *testing.T) {
	for _, kind := range []string{"image", "video"} {
		for _, initialRun := range []int{0, 3} {
			t.Run(fmt.Sprintf("%s/run-%d", kind, initialRun), func(t *testing.T) {
				s, db, _, _ := creationTestServiceOnDatabase(t, newInspirationReferenceTestDB(t))
				task := model.Task{ID: "direct-media", UserID: "user", Type: "canvas_" + kind, Operation: kind, Status: model.TaskStatusFailed, InputJSON: `{}`, RouteRun: initialRun, Attempts: 1, ChannelModelID: "direct-channel-model", ProviderRequestID: "previous-provider"}
				if err := db.Create(&task).Error; err != nil {
					t.Fatal(err)
				}
				var previousAttemptID string
				var previousKey any
				for retry := 1; retry <= 2; retry++ {
					retried, err := s.RetryTask(task.UserID, task.ID)
					if err != nil || retried.ID != task.ID || retried.Status != model.TaskStatusQueued || retried.RouteRun != initialRun+retry || retried.ProviderRequestID != "" {
						t.Fatalf("retry %d: task=%+v err=%v", retry, retried, err)
					}
					admitted, err := s.repo.RouteAttempts(task.ID, retried.RouteRun)
					if err != nil || len(admitted) != 1 || admitted[0].DispatchState != "not_sent" {
						t.Fatalf("retry did not persist its new submission evidence: %+v %v", admitted, err)
					}
					claimed, err := s.repo.ClaimNextTask("worker", time.Minute)
					if err != nil || claimed == nil || claimed.ID != task.ID {
						t.Fatalf("claim: task=%+v err=%v", claimed, err)
					}
					attempt, err := s.beginTaskRouteAttempt(claimed)
					if err != nil || attempt == nil {
						t.Fatalf("authorized retry %d could not dispatch: %v", retry, err)
					}
					key := withProviderSubmissionKey(context.Background(), attempt).Value(providerSubmissionKeyContext{})
					if attempt.DispatchState != "not_sent" || attempt.RouteRun != retried.RouteRun || attempt.ChannelModelID != task.ChannelModelID || claimed.Attempts != retried.Attempts+1 || attempt.ID == previousAttemptID || key == nil || key == previousKey {
						t.Fatalf("retry did not create a fresh submission: attempt=%+v claims=%d", attempt, claimed.Attempts)
					}
					previousAttemptID, previousKey = attempt.ID, key
					attempts, err := s.repo.RouteAttempts(task.ID, retried.RouteRun)
					if err != nil || len(attempts) != 1 || attempts[0].ID != attempt.ID {
						t.Fatalf("retry submission was not persisted: attempts=%+v err=%v", attempts, err)
					}
					if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("status", model.TaskStatusFailed).Error; err != nil {
						t.Fatal(err)
					}
				}
			})
		}
	}
}

func TestDirectTaskReclaimedBeforeSubmissionCreatesAttempt(t *testing.T) {
	for _, routeRun := range []int{0, 3} {
		t.Run(fmt.Sprintf("run-%d", routeRun), func(t *testing.T) {
			s, db, _, _ := creationTestServiceOnDatabase(t, newInspirationReferenceTestDB(t))
			task := model.Task{ID: "unsubmitted-direct", UserID: "user", Type: "canvas_image", Status: model.TaskStatusQueued, InputJSON: `{}`, RouteRun: routeRun}
			if err := db.Create(&task).Error; err != nil {
				t.Fatal(err)
			}
			claimed, err := s.repo.ClaimNextTask("first-worker", time.Minute)
			if err != nil || claimed == nil || claimed.Attempts != 1 {
				t.Fatalf("first claim: task=%+v err=%v", claimed, err)
			}
			admitted, err := s.repo.RouteAttempts(task.ID, routeRun)
			if err != nil || len(admitted) != 1 || admitted[0].DispatchState != "not_sent" {
				t.Fatalf("first claim did not persist unsent evidence: %+v %v", admitted, err)
			}
			if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("lease_expires_at", time.Now().Add(-time.Second)).Error; err != nil {
				t.Fatal(err)
			}
			claimed, err = s.repo.ClaimNextTask("recovery-worker", time.Minute)
			if err != nil || claimed == nil || claimed.Attempts != 2 {
				t.Fatalf("reclaim: task=%+v err=%v", claimed, err)
			}
			attempt, err := s.beginTaskRouteAttempt(claimed)
			if err != nil || attempt == nil || attempt.DispatchState != "not_sent" || attempt.ID != admitted[0].ID {
				t.Fatalf("unsubmitted task could not create its first attempt: attempt=%+v err=%v", attempt, err)
			}
			attempts, err := s.repo.RouteAttempts(task.ID, routeRun)
			if err != nil || len(attempts) != 1 || attempts[0].ID != attempt.ID {
				t.Fatalf("first attempt was not persisted: attempts=%+v err=%v", attempts, err)
			}
		})
	}
}

func TestDirectTaskRecoveryKeepsUnknownAndLegacySubmissionsBlocked(t *testing.T) {
	for _, routeRun := range []int{0, 3} {
		t.Run(fmt.Sprintf("legacy-run-%d", routeRun), func(t *testing.T) {
			s, db, _, _ := creationTestServiceOnDatabase(t, newInspirationReferenceTestDB(t))
			task := model.Task{ID: "legacy-direct", UserID: "user", Type: "canvas_image", Status: model.TaskStatusQueued, InputJSON: `{}`, RouteRun: routeRun, Attempts: 1}
			if err := db.Create(&task).Error; err != nil {
				t.Fatal(err)
			}
			claimed, err := s.repo.ClaimNextTask("recovery", time.Minute)
			if err != nil || claimed == nil {
				t.Fatalf("claim: %+v %v", claimed, err)
			}
			if _, err := s.beginTaskRouteAttempt(claimed); !isRouteDispatchUncertain(err) {
				t.Fatalf("legacy task without submission evidence was dispatched: %v", err)
			}
			attempts, err := s.repo.RouteAttempts(task.ID, routeRun)
			if err != nil || len(attempts) != 0 {
				t.Fatalf("legacy claim invented not_sent evidence: %+v %v", attempts, err)
			}
		})
	}
	for _, state := range []string{"submission_unknown", "accepted"} {
		t.Run(state, func(t *testing.T) {
			s, db, _, _ := creationTestServiceOnDatabase(t, newInspirationReferenceTestDB(t))
			task := model.Task{ID: "uncertain-direct", UserID: "user", Type: "canvas_image", Status: model.TaskStatusQueued, InputJSON: `{}`}
			if err := db.Create(&task).Error; err != nil {
				t.Fatal(err)
			}
			claimed, err := s.repo.ClaimNextTask("first", time.Minute)
			if err != nil || claimed == nil {
				t.Fatalf("claim: %+v %v", claimed, err)
			}
			attempt, err := s.beginTaskRouteAttempt(claimed)
			if err != nil {
				t.Fatal(err)
			}
			if err := s.markRouteAttemptDispatching(attempt); err != nil {
				t.Fatal(err)
			}
			if state == "accepted" {
				attempt.DispatchState = state
				if err := s.repo.SaveRouteAttempt(attempt); err != nil {
					t.Fatal(err)
				}
			}
			if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("lease_expires_at", time.Now().Add(-time.Second)).Error; err != nil {
				t.Fatal(err)
			}
			reclaimed, err := s.repo.ClaimNextTask("recovery", time.Minute)
			if err != nil || reclaimed == nil {
				t.Fatalf("reclaim: %+v %v", reclaimed, err)
			}
			if _, err := s.beginTaskRouteAttempt(reclaimed); !isRouteDispatchUncertain(err) {
				t.Fatalf("uncertain submission was sent again: %v", err)
			}
			attempts, err := s.repo.RouteAttempts(task.ID, task.RouteRun)
			if err != nil || len(attempts) != 1 || attempts[0].ID != attempt.ID || attempts[0].DispatchState != state {
				t.Fatalf("recovery changed submission evidence: %+v %v", attempts, err)
			}
		})
	}
}

func TestDirectTaskClaimRollsBackWhenUnsentEvidenceCannotPersist(t *testing.T) {
	s, db, _, _ := creationTestServiceOnDatabase(t, newInspirationReferenceTestDB(t))
	task := model.Task{ID: "claim-evidence", UserID: "user", Type: "canvas_image", Status: model.TaskStatusQueued, InputJSON: `{}`}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("CREATE TRIGGER reject_attempt BEFORE INSERT ON route_attempts BEGIN SELECT RAISE(ABORT, 'attempt unavailable'); END").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.repo.ClaimNextTask("worker", time.Minute); err == nil {
		t.Fatal("task claimed without durable not_sent evidence")
	}
	stored, err := s.repo.Task(task.ID)
	if err != nil || stored.Status != model.TaskStatusQueued || stored.Attempts != 0 || stored.LeaseOwner != "" {
		t.Fatalf("failed admission changed task: %+v %v", stored, err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.RetryTask(task.UserID, task.ID); err == nil {
		t.Fatal("manual retry committed without durable not_sent evidence")
	}
	stored, err = s.repo.Task(task.ID)
	if err != nil || stored.Status != model.TaskStatusFailed || stored.RouteRun != 0 || stored.BillingOrderID != "" {
		t.Fatalf("failed retry admission changed task: %+v %v", stored, err)
	}
}

func TestTaskCancellationPersistsFirstSourceAndDiagnostic(t *testing.T) {
	s, db, _ := agentMediaFixture(t)
	task := model.Task{ID: "cancel-child", UserID: "user", AgentRunID: "parent", Status: model.TaskStatusQueued}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.taskLifecycle().cancelTaskWithIntent(context.Background(), "user", task.ID, model.TaskCancellationIntent{Source: model.TaskCancellationParentFailed}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CancelTask(context.Background(), "user", task.ID); err != nil {
		t.Fatal(err)
	}
	stored, err := s.repo.Task(task.ID)
	if err != nil {
		t.Fatal(err)
	}
	diagnostic := taskExecutionDiagnostic(stored)
	if stored.CancellationSource != model.TaskCancellationParentFailed || stored.CancellationRequestedAt == nil || diagnostic == nil || diagnostic.Phase != "cancellation" || diagnostic.SubmissionOutcome != "not_submitted" || diagnostic.TaskSubmitted {
		t.Fatalf("cancellation lost facts: %+v %+v", stored, diagnostic)
	}
}

func TestRetryTaskReleasesLeftoverReservationBeforeNewSuccess(t *testing.T) {
	for _, mode := range []string{"not_submitted", "provider_failed", "provider_cancelled", "uncertain_not_submitted", "uncertain_provider_failed", "uncertain_provider_cancelled", "prior_order_success", "free_retry"} {
		t.Run(mode, func(t *testing.T) {
			failureMode := strings.TrimPrefix(mode, "uncertain_")
			s, db, _, _ := creationTestService(t)
			task, err := s.CreateTask("user", creationTextRequest())
			if err != nil || task.BillingOrderID == "" {
				t.Fatalf("create: task=%+v err=%v", task, err)
			}
			oldOrderID := task.BillingOrderID
			if err := s.repo.MarkBillingRunning(oldOrderID); err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("status", model.TaskStatusRunning).Error; err != nil {
				t.Fatal(err)
			}
			task, _ = s.repo.Task(task.ID)
			// 真实终态已提交，但退款写失败：旧单仍 running，任务已 failed。
			if err := db.Exec("CREATE TRIGGER reject_refund BEFORE UPDATE OF status ON billing_orders WHEN NEW.status = 'refunded' BEGIN SELECT RAISE(ABORT, 'refund unavailable'); END").Error; err != nil {
				t.Fatal(err)
			}
			failure := errors.New("invalid input")
			notSubmitted := failureMode == "not_submitted" || mode == "free_retry" || mode == "prior_order_success"
			if mode == "prior_order_success" {
				if err := db.Create(&model.ApiCallLog{ID: "prior-success", TaskID: task.ID, BillingOrderID: "prior-settled-order", Billable: true, Status: model.ApiCallStatusSucceeded, RequestKind: "create"}).Error; err != nil {
					t.Fatal(err)
				}
			}
			if !notSubmitted {
				code, status := "task_failed", protocol.StatusFailed
				if failureMode == "provider_cancelled" {
					code, status = "task_cancelled", protocol.StatusCancelled
				}
				task.ProviderRequestID = "old-provider-request"
				if err := db.Model(task).Update("provider_request_id", task.ProviderRequestID).Error; err != nil {
					t.Fatal(err)
				}
				startedAt := task.CreatedAt
				if err := db.Create(&model.RouteAttempt{ID: "current-attempt", TaskID: task.ID, RouteRun: task.RouteRun, AttemptNumber: 1, Status: "failed", DispatchState: "accepted", ProviderRequestID: task.ProviderRequestID, StartedAt: startedAt}).Error; err != nil {
					t.Fatal(err)
				}
				if err := db.Create(&model.ApiCallLog{ID: "old-failed-call", TaskID: task.ID, BillingOrderID: oldOrderID, UserID: task.UserID, Billable: true, Status: model.ApiCallStatusFailed, ErrorCode: code, RequestKind: "create", StartedAt: startedAt.Add(time.Second), CreatedAt: startedAt.Add(2 * time.Second)}).Error; err != nil {
					t.Fatal(err)
				}
				failure = providerTaskTerminalError{TaskID: task.ProviderRequestID, Status: status, Message: "upstream timeout"}
			}
			if err := s.terminalCoordinator().handleExecutionFailure(task, failure, false, notSubmitted); err == nil || !strings.Contains(err.Error(), "refund unavailable") {
				t.Fatalf("terminal error=%v", err)
			}
			stored, err := s.repo.Task(task.ID)
			oldOrder, orderErr := s.repo.BillingOrder(oldOrderID)
			if err != nil || orderErr != nil || stored.Status != model.TaskStatusFailed || oldOrder.Status != model.BillingStatusRunning {
				t.Fatalf("leftover task=%+v order=%+v errors=%v %v", stored, oldOrder, err, orderErr)
			}
			if err := db.Exec("DROP TRIGGER reject_refund").Error; err != nil {
				t.Fatal(err)
			}
			if strings.HasPrefix(mode, "uncertain_") {
				if err := s.repo.MarkBillingUncertain(oldOrderID, "awaiting reconciliation"); err != nil {
					t.Fatal(err)
				}
			}
			if mode == "free_retry" {
				if _, err := s.UpdateFeatureAvailability(&model.User{ID: "admin", Role: model.UserRoleAdmin}, FeatureAvailability{TaskCenterEnabled: true, CustomChannelsEnabled: true}); err != nil {
					t.Fatal(err)
				}
			}
			retried, err := s.RetryTask(task.UserID, task.ID)
			if err != nil || retried.Status != model.TaskStatusQueued || retried.BillingOrderID == oldOrderID {
				t.Fatalf("retry=%+v err=%v", retried, err)
			}
			if (retried.BillingOrderID == "") != (mode == "free_retry") {
				t.Fatalf("unexpected new order=%q", retried.BillingOrderID)
			}
			if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "result_json": `{"text":"done"}`}).Error; err != nil {
				t.Fatal(err)
			}
			if err := s.taskBilling().SettleBilling(retried.BillingOrderID, "new-provider-request"); err != nil {
				t.Fatal(err)
			}
			oldOrder, err = s.repo.BillingOrder(oldOrderID)
			if err != nil || oldOrder.Status != model.BillingStatusRefunded {
				t.Fatalf("old order after success=%+v err=%v", oldOrder, err)
			}
			account, err := s.repo.CreditAccount(task.UserID)
			wantAvailable := int64(9900)
			if mode == "free_retry" {
				wantAvailable = 10000
			}
			if err != nil || account.AvailableMicrocredits != wantAvailable || account.ReservedMicrocredits != 0 {
				t.Fatalf("account=%+v err=%v", account, err)
			}
			var refunds int64
			if err := db.Model(&model.CreditLedgerEntry{}).Where("billing_order_id = ? AND type = ?", oldOrderID, model.CreditLedgerRefund).Count(&refunds).Error; err != nil || refunds != 1 {
				t.Fatalf("refunds=%d err=%v", refunds, err)
			}
		})
	}
}

func TestRetryTaskPreservesUnresolvedBillingEvidence(t *testing.T) {
	for _, mode := range []string{"uncertain", "unknown", "missing_diagnostic", "result_persistence", "recovery", "successful_call", "other_order_failure", "same_order_prior_failure", "same_order_unlogged_submission", "refund_failure", "new_reservation_failure", "settled", "refunded"} {
		t.Run(mode, func(t *testing.T) {
			s, db, _, _ := creationTestService(t)
			task, err := s.CreateTask("user", creationTextRequest())
			if err != nil {
				t.Fatal(err)
			}
			// CreateTask 返回脱敏输入；修改终态必须重新读取持久化任务。
			task, err = s.repo.Task(task.ID)
			if err != nil {
				t.Fatal(err)
			}
			oldOrderID := task.BillingOrderID
			task.Status = model.TaskStatusFailed
			recordTaskDiagnostic(task, "execution", "provider_execution_failed", "not_submitted", "correct_input", nil)
			status := model.BillingStatusRunning
			switch mode {
			case "uncertain", "same_order_prior_failure", "same_order_unlogged_submission":
				status = model.BillingStatusUncertain
				fallthrough
			case "unknown", "other_order_failure":
				recordTaskDiagnostic(task, "execution", "provider_execution_failed", "unknown", "reconcile_submission", nil)
			case "missing_diagnostic":
				task.ExecutionDiagnosticJSON = ""
			case "result_persistence":
				recordTaskDiagnostic(task, "result_persistence", "result_persistence_failed", "accepted", "recover_result", nil)
			case "recovery":
				task.MediaRecoveryJSON = "encrypted-checkpoint"
			case "settled":
				if err := s.repo.SettleBillingOrder(oldOrderID, "provider"); err != nil {
					t.Fatal(err)
				}
				status = model.BillingStatusSettled
			case "refunded":
				if err := s.repo.RefundBillingOrder(oldOrderID, "already released"); err != nil {
					t.Fatal(err)
				}
				status = model.BillingStatusRefunded
			}
			if err := db.Save(task).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.BillingOrder{}).Where("id = ?", oldOrderID).Update("status", status).Error; err != nil {
				t.Fatal(err)
			}
			if mode == "successful_call" || mode == "other_order_failure" {
				call := model.ApiCallLog{ID: "evidence", TaskID: task.ID, BillingOrderID: oldOrderID, RequestKind: "create", Billable: true, Status: model.ApiCallStatusSucceeded}
				if mode == "other_order_failure" {
					call.BillingOrderID, call.Status, call.ErrorCode = "different-order", model.ApiCallStatusFailed, "task_failed"
				}
				if err := db.Create(&call).Error; err != nil {
					t.Fatal(err)
				}
			}
			if mode == "same_order_prior_failure" || mode == "same_order_unlogged_submission" {
				startedAt := task.CreatedAt
				for _, value := range []any{
					&model.RouteAttempt{ID: "previous-attempt", TaskID: task.ID, RouteRun: task.RouteRun, AttemptNumber: 1, Status: "failed", DispatchState: "rejected_no_job", StartedAt: startedAt},
					&model.ApiCallLog{ID: "previous-failure", TaskID: task.ID, BillingOrderID: oldOrderID, RequestKind: "create", Billable: true, Status: model.ApiCallStatusFailed, ErrorCode: "task_failed", StartedAt: startedAt, CreatedAt: startedAt.Add(time.Second)},
					&model.RouteAttempt{ID: "current-attempt", TaskID: task.ID, RouteRun: task.RouteRun, AttemptNumber: 2, Status: "failed", DispatchState: "submission_unknown", StartedAt: startedAt.Add(2 * time.Second)},
				} {
					if err := db.Create(value).Error; err != nil {
						t.Fatal(err)
					}
				}
				if mode == "same_order_prior_failure" {
					if err := db.Create(&model.ApiCallLog{ID: "current-unknown", TaskID: task.ID, BillingOrderID: oldOrderID, RequestKind: "create", Billable: true, Status: model.ApiCallStatusFailed, ErrorCode: "request_timeout", StartedAt: startedAt.Add(3 * time.Second), CreatedAt: startedAt.Add(4 * time.Second)}).Error; err != nil {
						t.Fatal(err)
					}
				}
			}
			if mode == "refund_failure" {
				if err := db.Exec("CREATE TRIGGER reject_refund BEFORE UPDATE OF status ON billing_orders WHEN NEW.status = 'refunded' BEGIN SELECT RAISE(ABORT, 'refund unavailable'); END").Error; err != nil {
					t.Fatal(err)
				}
			}
			if mode == "new_reservation_failure" {
				if err := db.Exec("CREATE TRIGGER reject_reserve BEFORE INSERT ON billing_orders BEGIN SELECT RAISE(ABORT, 'reserve unavailable'); END").Error; err != nil {
					t.Fatal(err)
				}
			}
			before, err := s.repo.CreditAccount(task.UserID)
			if err != nil {
				t.Fatal(err)
			}
			retried, retryErr := s.RetryTask(task.UserID, task.ID)
			if mode == "settled" || mode == "refunded" {
				if retryErr != nil || retried.Status != model.TaskStatusQueued {
					t.Fatalf("resolved order blocked retry: %v", retryErr)
				}
				return
			}
			if retryErr == nil {
				t.Fatal("unsafe or failed release allowed retry")
			}
			stored, err := s.repo.Task(task.ID)
			if err != nil || stored.Status != task.Status || stored.BillingOrderID != oldOrderID || stored.ExecutionDiagnosticJSON != task.ExecutionDiagnosticJSON || stored.MediaRecoveryJSON != task.MediaRecoveryJSON {
				t.Fatalf("old evidence changed: %+v %v", stored, err)
			}
			order, err := s.repo.BillingOrder(oldOrderID)
			if err != nil || order.Status != status {
				t.Fatalf("order=%+v err=%v", order, err)
			}
			after, err := s.repo.CreditAccount(task.UserID)
			if err != nil || after.AvailableMicrocredits != before.AvailableMicrocredits || after.ReservedMicrocredits != before.ReservedMicrocredits {
				t.Fatalf("account changed: before=%+v after=%+v err=%v", before, after, err)
			}
			var count int64
			if err := db.Model(&model.BillingOrder{}).Where("task_id = ?", task.ID).Count(&count).Error; err != nil || count != 1 {
				t.Fatalf("orders=%d err=%v", count, err)
			}
			if err := db.Model(&model.CreditLedgerEntry{}).Where("billing_order_id = ? AND type = ?", oldOrderID, model.CreditLedgerRefund).Count(&count).Error; err != nil || count != 0 {
				t.Fatalf("refund entries=%d err=%v", count, err)
			}
		})
	}
}

// 用户重试后的首次领取属于新 route run，不能被上一次运行留下的 attempts 触发提交保护。
func TestUserRetryFirstDirectAttemptIsNotBlocked(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	task := model.Task{
		ID: "direct-retry", UserID: "user", Type: "canvas_video", Operation: "text_to_video",
		Status: model.TaskStatusFailed, Attempts: 2,
		InputJSON: `{"mode":"video","config":{"baseUrl":"https://provider.example","model":"seedance"}}`,
	}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	retried, err := s.repo.RetryTaskWithBilling(task.UserID, &model.Task{ID: task.ID, InputJSON: task.InputJSON}, nil, 10)
	if err != nil {
		t.Fatal(err)
	}
	claimed, err := s.repo.ClaimNextTask("worker", time.Minute)
	if err != nil || claimed == nil {
		t.Fatalf("claim: task=%v err=%v", claimed, err)
	}
	if claimed.ID != retried.ID {
		t.Fatalf("claimed %s want %s", claimed.ID, retried.ID)
	}
	if _, err := s.beginTaskRouteAttempt(claimed); err != nil {
		t.Fatalf("first attempt of a user retry inherited the previous run's guard: %v", err)
	}
}
