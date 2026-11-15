package app

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func TestCancelNovelTextTaskInterruptsSubmittedRequest(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	for _, otherInstance := range []bool{false, true} {
		t.Run(fmt.Sprintf("other_instance_%t", otherInstance), func(t *testing.T) {
			db := newSQLiteTestDB(t)
			if err := db.AutoMigrate(&model.Task{}, &model.TaskLog{}, &model.BillingOrder{}, &model.ApiCallLog{}); err != nil {
				t.Fatal(err)
			}
			task := model.Task{ID: newID(), UserID: "novel-user", Type: "canvas_text", Status: model.TaskStatusRunning, Stage: "上游生成中", InputJSON: `{"metadata":{"source":"novel"}}`, BillingOrderID: newID()}
			order := model.BillingOrder{ID: task.BillingOrderID, UserID: task.UserID, TaskID: task.ID, IdempotencyKey: task.ID, Status: model.BillingStatusRunning, AmountMicrocredits: 5361, ReservedAmountMicrocredits: 5361, ChargeLimitSet: true, ChargeLimitMicrocredits: 100000}
			if err := db.Create(&task).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Create(&order).Error; err != nil {
				t.Fatal(err)
			}
			svc := &Service{repo: repository.New(db), activeCancels: map[string]context.CancelFunc{}}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if otherInstance {
				workerService := &Service{repo: repository.New(db)}
				go workerService.watchNovelTaskCancellation(ctx, task.ID, cancel)
			} else {
				svc.registerActiveTask(task.ID, cancel)
				defer svc.unregisterActiveTask(task.ID)
			}
			upstreamStopped := make(chan struct{})
			deltaReceived := make(chan struct{}, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"正文\"}}]}\n\n")
				w.(http.Flusher).Flush()
				<-r.Context().Done()
				close(upstreamStopped)
			}))
			defer server.Close()
			defer cancel()
			finished := make(chan error, 1)
			go func() {
				_, err := requestTextProvider(ctx, providerConfig{BaseURL: server.URL, Model: "test-model", APIKey: "test-key"}, "/chat/completions", map[string]any{"model": "test-model"}, "chat-completion", true, func(string) { deltaReceived <- struct{}{} })
				finished <- err
			}()
			select {
			case <-deltaReceived:
			case err := <-finished:
				t.Fatalf("upstream ended before cancellation: %v", err)
			case <-ctx.Done():
				t.Fatal("upstream did not start")
			}
			cancelled, err := svc.CancelTask(context.Background(), task.UserID, task.ID)
			if err != nil || cancelled.Status != model.TaskStatusCancelled || cancelled.ProviderCancelStatus != model.ProviderCancelStatusUncertain {
				t.Fatalf("cancellation result = %#v, %v", cancelled, err)
			}
			select {
			case err := <-finished:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("upstream error = %v, want context cancellation", err)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("cancellation did not interrupt text transport")
			}
			select {
			case <-upstreamStopped:
			case <-time.After(time.Second):
				t.Fatal("provider connection remained open")
			}
			if err := db.First(&order, "id = ?", order.ID).Error; err != nil || order.Status != model.BillingStatusUncertain || order.ReservedAmountMicrocredits != 5361 || order.RefundedAmountMicrocredits != 0 {
				t.Fatalf("submitted cancellation must preserve unsettled cost: %#v, %v", order, err)
			}
			if _, err := svc.CancelTask(context.Background(), task.UserID, task.ID); err != nil {
				t.Fatalf("repeated cancellation: %v", err)
			}
		})
	}
}

func TestNovelTextInterruptionRequiresRecognizedSource(t *testing.T) {
	for _, source := range []string{"novel", "novel_planning", "novel_reference", "novel_story", "novel_audit"} {
		task := model.Task{Type: "canvas_text", InputJSON: fmt.Sprintf(`{"metadata":{"source":%q}}`, source)}
		if !taskAllowsNovelTextInterruption(&task) {
			t.Fatalf("novel source %q must support interruption", source)
		}
		task.Type = "canvas_video"
		if taskAllowsNovelTextInterruption(&task) {
			t.Fatal("media cancellation policy was bypassed")
		}
	}
	for _, input := range []string{`{}`, `{"metadata":{"source":"canvas"}}`, `broken`} {
		if taskAllowsNovelTextInterruption(&model.Task{Type: "canvas_text", InputJSON: input}) {
			t.Fatalf("non-novel task accepted: %s", input)
		}
	}
}

func TestCancelTaskCancelsRunningTask(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+newID()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Task{}); err != nil {
		t.Fatal(err)
	}
	startedAt := time.Now()
	task := model.Task{
		ID:        "running-task",
		UserID:    "user-1",
		Status:    model.TaskStatusRunning,
		Stage:     "后端接管任务",
		StartedAt: &startedAt,
	}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}

	svc := &Service{repo: repository.New(db)}
	cancelled, err := svc.CancelTask(context.Background(), task.UserID, task.ID)
	if err != nil {
		t.Fatalf("CancelTask() error = %v", err)
	}
	if cancelled.Status != model.TaskStatusCancelled {
		t.Fatalf("CancelTask() status = %s, want cancelled", cancelled.Status)
	}

	stored, err := svc.repo.TaskForUser(task.UserID, task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Status != model.TaskStatusCancelled || stored.CompletedAt == nil {
		t.Fatalf("running task was not cancelled: status=%s completedAt=%v", stored.Status, stored.CompletedAt)
	}
}

func TestCancelTaskRejectsUserCancellationAfterProviderStageStarts(t *testing.T) {
	for _, stage := range []string{"调用生成模型", "正在连接上游", "上游生成中", "后台仍在生成", "等待上游任务同步", "generating", "submitting", "submitted", "submission_unknown", "provider_processing", "作品已生成，正在保存"} {
		t.Run(stage, func(t *testing.T) {
			db, err := gorm.Open(sqlite.Open("file:"+newID()+"?mode=memory&cache=shared"), &gorm.Config{})
			if err != nil {
				t.Fatal(err)
			}
			if err := db.AutoMigrate(&model.Task{}); err != nil {
				t.Fatal(err)
			}
			task := model.Task{ID: "provider-stage-task", UserID: "user-1", Status: model.TaskStatusRunning, Stage: stage}
			if err := db.Create(&task).Error; err != nil {
				t.Fatal(err)
			}

			svc := &Service{repo: repository.New(db)}
			if _, err := svc.CancelTask(context.Background(), task.UserID, task.ID); err == nil || err.Error() != "第三方请求已提交，任务不可取消" {
				t.Fatalf("CancelTask() error = %v", err)
			}
		})
	}
}

func TestCancelTaskRejectsUserCancellationDuringMediaMaterialization(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+newID()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Task{}); err != nil {
		t.Fatal(err)
	}
	task := model.Task{ID: "media-stage-task", UserID: "user-1", Status: model.TaskStatusRunning, Stage: "作品已生成，正在保存", MediaStage: "upload"}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}

	svc := &Service{repo: repository.New(db)}
	if _, err := svc.CancelTask(context.Background(), task.UserID, task.ID); err == nil || err.Error() != "第三方请求已提交，任务不可取消" {
		t.Fatalf("CancelTask() error = %v", err)
	}
}

func TestInternalCancellationStillCoordinatesSubmittedTask(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+newID()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Task{}); err != nil {
		t.Fatal(err)
	}
	task := model.Task{ID: "submitted-child", UserID: "user-1", Status: model.TaskStatusRunning, Stage: "上游生成中", ProviderRequestID: "provider-request-1"}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}

	svc := &Service{repo: repository.New(db)}
	cancelled, err := svc.taskLifecycle().cancelTaskWithIntent(context.Background(), task.UserID, task.ID, model.TaskCancellationIntent{Source: model.TaskCancellationParentFailed})
	if err != nil {
		t.Fatalf("internal cancel error = %v", err)
	}
	if cancelled.Status != model.TaskStatusCancelled || cancelled.CancellationSource != model.TaskCancellationParentFailed {
		t.Fatalf("internal cancel = %+v", cancelled)
	}
}

func TestCancelTaskCancelsQueuedTask(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+newID()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Task{}); err != nil {
		t.Fatal(err)
	}
	task := model.Task{ID: "queued-task", UserID: "user-1", Status: model.TaskStatusQueued, Stage: "等待队列调度"}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}

	svc := &Service{repo: repository.New(db)}
	cancelled, err := svc.CancelTask(context.Background(), task.UserID, task.ID)
	if err != nil {
		t.Fatalf("CancelTask() error = %v", err)
	}
	if cancelled.Status != model.TaskStatusCancelled {
		t.Fatalf("CancelTask() status = %s, want cancelled", cancelled.Status)
	}

	storedTask, err := svc.repo.TaskForUser(task.UserID, task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if storedTask.Status != model.TaskStatusCancelled || storedTask.CompletedAt == nil {
		t.Fatalf("queued task was not cancelled: status=%s completedAt=%v", storedTask.Status, storedTask.CompletedAt)
	}
}

func TestCancelTaskRejectsTaskWithProviderRequestID(t *testing.T) {
	for _, status := range []model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning} {
		t.Run(string(status), func(t *testing.T) {
			db, err := gorm.Open(sqlite.Open("file:"+newID()+"?mode=memory&cache=shared"), &gorm.Config{})
			if err != nil {
				t.Fatal(err)
			}
			if err := db.AutoMigrate(&model.Task{}); err != nil {
				t.Fatal(err)
			}
			task := model.Task{
				ID:                "submitted-" + string(status),
				UserID:            "user-1",
				Status:            status,
				ProviderRequestID: "provider-request-1",
			}
			if err := db.Create(&task).Error; err != nil {
				t.Fatal(err)
			}

			svc := &Service{repo: repository.New(db)}
			if _, err := svc.CancelTask(context.Background(), task.UserID, task.ID); err == nil || err.Error() != "第三方请求已提交，任务不可取消" {
				t.Fatalf("CancelTask() error = %v", err)
			}

			stored, err := svc.repo.TaskForUser(task.UserID, task.ID)
			if err != nil {
				t.Fatal(err)
			}
			if stored.Status != status || stored.ProviderRequestID != task.ProviderRequestID {
				t.Fatalf("submitted task changed after cancellation attempt: status=%s providerRequestId=%q", stored.Status, stored.ProviderRequestID)
			}
		})
	}
}
