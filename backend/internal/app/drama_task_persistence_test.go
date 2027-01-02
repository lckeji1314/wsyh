package app

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

// 派发期间作业被取消：任务与作业绑定在同一事务里，绑定落空时任务一起回滚，不留下无人认领的任务。
func TestPersistDramaTaskRollsBackWhenJobChanged(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	job := model.DramaJob{ID: newID(), ProjectID: project, Status: model.DramaJobQueued, Kind: model.DramaJobBible, Label: "作品圣经"}
	if err := fake.db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	stale := job
	if err := fake.db.Model(&model.DramaJob{}).Where("id = ?", job.ID).Update("status", model.DramaJobCanceled).Error; err != nil {
		t.Fatal(err)
	}
	orphan := &model.Task{ID: newID(), UserID: "usr-drama", ProjectID: project, Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: "{}"}
	if _, err := svc.persistDramaTask(&stale, orphan, nil); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("persist on canceled job = %v", err)
	}
	var count int64
	if err := fake.db.Model(&model.Task{}).Where("id = ?", orphan.ID).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("task must roll back with the failed binding: count=%d err=%v", count, err)
	}
	var stored model.DramaJob
	if err := fake.db.First(&stored, "id = ?", job.ID).Error; err != nil || stored.Status != model.DramaJobCanceled || stored.TaskID != "" {
		t.Fatalf("canceled job overwritten: %+v %v", stored, err)
	}

	if err := fake.db.Model(&model.DramaJob{}).Where("id = ?", job.ID).Update("status", model.DramaJobQueued).Error; err != nil {
		t.Fatal(err)
	}
	fresh := job
	task := &model.Task{ID: newID(), UserID: "usr-drama", ProjectID: project, Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: "{}"}
	if _, err := svc.persistDramaTask(&fresh, task, nil); err != nil {
		t.Fatal(err)
	}
	if err := fake.db.First(&stored, "id = ?", job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.Status != model.DramaJobRunning || stored.TaskID != task.ID || stored.StartedAt == nil || fresh.TaskID != task.ID {
		t.Fatalf("binding not stored: %+v", stored)
	}
	startedAt := *stored.StartedAt

	// 精简续任务：作业已在运行，换绑新任务时保留原开始时间。
	next := &model.Task{ID: newID(), UserID: "usr-drama", ProjectID: project, Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: "{}"}
	if _, err := svc.persistDramaTask(&fresh, next, nil); err != nil {
		t.Fatal(err)
	}
	if err := fake.db.First(&stored, "id = ?", job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if stored.TaskID != next.ID || stored.StartedAt == nil || !stored.StartedAt.Equal(startedAt) {
		t.Fatalf("continuation must keep start time: %+v want %v", stored, startedAt)
	}
}

func TestPersistDramaTaskHonorsPauseAfterQueueRead(t *testing.T) {
	svc, fake := newDramaTestService(t)
	projectID := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	ordinary := model.DramaJob{ID: newID(), ProjectID: projectID, Status: model.DramaJobQueued, Kind: model.DramaJobSegmentVideo, ShotID: newID()}
	if err := svc.repo.CreateDramaJobs([]model.DramaJob{ordinary}); err != nil {
		t.Fatal(err)
	}
	queued, err := svc.repo.DramaJobsByStatus(projectID, model.DramaJobQueued)
	if err != nil || len(queued) != 1 {
		t.Fatalf("read ordinary queue: %+v, %v", queued, err)
	}
	if _, err := svc.SetDramaRunning("usr-drama", projectID, false); err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Create(&model.CreditAccount{UserID: "usr-drama", AvailableMicrocredits: 100}).Error; err != nil {
		t.Fatal(err)
	}
	task := &model.Task{ID: newID(), UserID: "usr-drama", ProjectID: projectID, Type: "canvas_video", Status: model.TaskStatusQueued, InputJSON: "{}"}
	order := &model.BillingOrder{ID: newID(), UserID: task.UserID, TaskID: task.ID, IdempotencyKey: task.ID, AmountMicrocredits: 100, Status: model.BillingStatusReserved}
	if _, err := svc.persistDramaTask(&queued[0], task, order); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("stale dispatch after pause: %v", err)
	}
	if _, err := svc.repo.Task(task.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("ordinary task lookup: %v", err)
	}
	if _, err := svc.repo.BillingOrder(order.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("ordinary order lookup: %v", err)
	}
	stored, err := svc.repo.DramaJob(projectID, ordinary.ID)
	if err != nil || stored.Status != model.DramaJobQueued || stored.TaskID != "" {
		t.Fatalf("ordinary job after pause: %+v, %v", stored, err)
	}
	segment := model.DramaSegment{ID: newID(), ProjectID: projectID, EpisodeID: newID(), Revision: 2, VideoStatus: model.DramaMediaQueued}
	if err := fake.db.Create(&segment).Error; err != nil {
		t.Fatal(err)
	}
	selected := model.DramaJob{ID: newID(), ProjectID: projectID, Status: model.DramaJobQueued, Kind: model.DramaJobSegmentVideo, ShotID: segment.ID, RunWhilePaused: true, PayloadJSON: encodeDramaRevision(segment.Revision)}
	if err := svc.repo.CreateDramaJobs([]model.DramaJob{selected}); err != nil {
		t.Fatal(err)
	}
	for _, payload := range []string{encodeDramaRevision(segment.Revision - 1), "{"} {
		stale := selected
		stale.PayloadJSON = payload
		if _, err := svc.persistDramaTask(&stale, task, order); err == nil {
			t.Fatalf("accepted invalid segment version %s", payload)
		}
		if _, err := svc.repo.Task(task.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
			t.Fatalf("stale dispatch retained task: %v", err)
		}
		if _, err := svc.repo.BillingOrder(order.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
			t.Fatalf("stale dispatch retained billing reservation: %v", err)
		}
	}
	if _, err := svc.persistDramaTask(&selected, task, order); err != nil {
		t.Fatalf("persist selected task while paused: %v", err)
	}
	persisted, err := svc.repo.Task(task.ID)
	if err != nil || persisted.Status != model.TaskStatusQueued || persisted.BillingOrderID != order.ID {
		t.Fatalf("selected task: %+v, %v", persisted, err)
	}
	bill, err := svc.repo.BillingOrder(order.ID)
	if err != nil || bill.TaskID != task.ID || bill.ReservedAmountMicrocredits != order.AmountMicrocredits {
		t.Fatalf("selected reservation: %+v, %v", bill, err)
	}
}

func seedDramaApprovalWork(t *testing.T, fake *fakeDramaBackend, project, operation, tool, scope string, cap int64) {
	t.Helper()
	const user = "usr-drama"
	if err := fake.db.Model(&model.User{}).Where("id = ?", user).Update("status", model.UserStatusActive).Error; err != nil {
		t.Fatal(err)
	}
	device := model.BridgeDevice{ID: newID(), UserID: user, DeviceInstanceID: newID(), Status: "active", GrantRevision: 2}
	work := model.MCPWorkAction{ID: operation, UserID: user, SourceType: "bridge", SourceID: device.ID, SourceRevision: device.GrantRevision,
		TargetID: project, ToolName: tool, Status: "executing", CapMicrocredits: cap, IdempotencyKey: operation, Fingerprint: newID(),
		ArgumentsJSON: `{"scope":"` + scope + `"}`, ArgumentsHash: mcpWorkFingerprint(map[string]string{"scope": scope}), SummaryJSON: "{}", ExpiresAt: time.Now().Add(time.Minute)}
	if err := fake.db.Create(&device).Error; err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Create(&work).Error; err != nil {
		t.Fatal(err)
	}
}

func TestDramaApprovalCreateRejectsRevokedSource(t *testing.T) {
	const user, approval = "usr-drama", "approval-create"
	svc, fake := newDramaTestService(t)
	seedDramaApprovalWork(t, fake, "", approval, "drama_create", "", 100)
	req := CreateDramaRequest{Name: "启动审批", Start: true, Settings: DramaSettings{Models: fakeDramaModels}, Chapters: []DramaChapterInput{{Text: "一场雨。"}}}
	if err := fake.db.Model(&model.BridgeDevice{}).Where("user_id = ?", user).Update("grant_revision", 3).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.createApprovedDrama(user, approval, req, 100); err == nil {
		t.Fatal("revoked source created a production")
	}
	var count int64
	if err := fake.db.Model(&model.DramaProduction{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("unexpected production after rejection: %d, %v", count, err)
	}
	if err := fake.db.Model(&model.BridgeDevice{}).Where("user_id = ?", user).Update("grant_revision", 2).Error; err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Exec("CREATE TRIGGER reject_drama_receipt BEFORE UPDATE OF status ON mcp_work_actions BEGIN SELECT RAISE(ABORT, 'receipt write interrupted'); END").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.createApprovedDrama(user, approval, req, 100); err == nil {
		t.Fatal("receipt failure must roll back creation")
	}
	if err := fake.db.Model(&model.DramaProduction{}).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("receipt failure left a production: %d, %v", count, err)
	}
	if err := fake.db.Exec("DROP TRIGGER reject_drama_receipt").Error; err != nil {
		t.Fatal(err)
	}
	created, err := svc.createApprovedDrama(user, approval, req, 100)
	if err != nil {
		t.Fatal(err)
	}
	stored, err := readStoredDramaSettings(mustDramaProduction(t, svc, created.Project.ID).SettingsJSON)
	if err != nil || stored.Approval == nil || stored.Approval.ID != approval || stored.Approval.Cap != 100 {
		t.Fatalf("production missing its charge limit: %+v, %v", stored.Approval, err)
	}
	work, err := svc.repo.MCPWorkAction(user, approval)
	if err != nil || work.Status != "completed" || !strings.Contains(work.ResultJSON, created.Project.ID) {
		t.Fatalf("missing creation receipt: %+v, %v", work, err)
	}
}

func TestDramaApprovalCapsReservationsAndSettlement(t *testing.T) {
	const user, approval = "usr-drama", "approval-budget"
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	seedDramaApprovalWork(t, fake, project, approval, "drama_start", "", 100)
	if err := fake.db.Create(&model.CreditAccount{UserID: user, AvailableMicrocredits: 1000}).Error; err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Create(&model.CanvasProject{ID: "linked-canvas", UserID: user, ProjectID: project, Title: "精修", PayloadJSON: "{}"}).Error; err != nil {
		t.Fatal(err)
	}
	seedDramaBillingOrder(t, fake.db, project, "prior", model.BillingOrder{AmountMicrocredits: 50, ActualAmountMicrocredits: 20, Status: model.BillingStatusSettled})
	held := seedDramaBillingOrder(t, fake.db, "linked-canvas", "hold", model.BillingOrder{AmountMicrocredits: 40, Status: model.BillingStatusRunning})
	if err := svc.repo.UpdateDramaProduction(project, map[string]any{"status": model.DramaStatusPaused, "budget_microcredits": 130}); err != nil {
		t.Fatal(err)
	}
	row := mustDramaProduction(t, svc, project)
	snapshot, err := mcpDramaSnapshot(svc.repo, user, project)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.startApprovedDrama(user, project, approval, 100, row.Revision, "stale"); err == nil {
		t.Fatal("stale approval started a project")
	}
	// 审批后、获取租约前刷新调度心跳，不应使业务快照失效。
	if err := fake.db.Model(&model.DramaProduction{}).Where("project_id = ?", project).UpdateColumn("updated_at", row.UpdatedAt.Add(time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	started, err := svc.startApprovedDrama(user, project, approval, 100, row.Revision, snapshot)
	if err != nil || started.Production.BudgetMicrocredits != 130 {
		t.Fatalf("start changed project budget: %+v, %v", started.Production, err)
	}
	// 之后在网页移除作品预算也不能提高本轮上限或覆盖内部授权。
	var unlimited int64
	if _, err := svc.UpdateDramaSettings(user, project, UpdateDramaSettingsRequest{Settings: &started.Production.Settings, BudgetMicrocredits: &unlimited}); err != nil {
		t.Fatal(err)
	}
	submit := func(id string, amount int64, want error) *model.BillingOrder {
		t.Helper()
		job := model.DramaJob{ID: newID(), ProjectID: project, Status: model.DramaJobQueued, Kind: model.DramaJobBible}
		if err := svc.repo.CreateDramaJobs([]model.DramaJob{job}); err != nil {
			t.Fatal(err)
		}
		task := &model.Task{ID: newID(), UserID: user, ProjectID: project, Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: "{}", ApprovalID: id}
		var order *model.BillingOrder
		if amount >= 0 {
			order = &model.BillingOrder{ID: newID(), UserID: user, TaskID: task.ID, IdempotencyKey: task.ID, Status: model.BillingStatusReserved,
				Capability: "text", BillingMode: "token", OutputTokenPriceMicrocredits: 1_000_000, MultiplierBasisPoints: 10_000,
				AmountMicrocredits: amount, ReservedAmountMicrocredits: amount}
		}
		if _, err := svc.persistDramaTask(&job, task, order); !errors.Is(err, want) {
			t.Fatalf("submit %d: %v, want %v", amount, err, want)
		}
		if want != nil {
			if _, err := svc.repo.Task(task.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
				t.Fatalf("rejected dispatch created a task: %v", err)
			}
			if order != nil {
				if _, err := svc.repo.BillingOrder(order.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
					t.Fatalf("rejected dispatch reserved credits: %v", err)
				}
			}
		}
		return order
	}
	submit("", 10, repository.ErrDramaJobChanged)
	submit(approval, -1, errDramaApprovalPrice)
	submit(approval, 71, errDramaApprovalBudget)
	first := submit(approval, 70, nil)
	submit(approval, 1, errDramaApprovalBudget)
	if err := svc.repo.SettleBillingOrderWithUsage(first.ID, "", &repository.BillingUsage{OutputTokens: 200}); err != nil {
		t.Fatal(err)
	}
	settled, err := svc.repo.BillingOrder(first.ID)
	if err != nil || !settled.ChargeLimitSet || settled.ActualAmountMicrocredits != 70 || settled.UncappedAmountMicrocredits != 200 {
		t.Fatalf("token settlement exceeded reservation: %+v, %v", settled, err)
	}
	if err := fake.db.Model(&model.BillingOrder{}).Where("id = ?", held.BillingOrderID).Update("status", model.BillingStatusRefunded).Error; err != nil {
		t.Fatal(err)
	}
	// 旧冻结释放 40，本轮仍只有 30 可用。
	submit(approval, 31, errDramaApprovalBudget)
	submit(approval, 30, nil)
}

func TestDramaApprovalRetryUsesApprovedTextModel(t *testing.T) {
	for _, oldModel := range []string{fakeDramaModels.Text.ModelKey, "previous-text"} {
		t.Run(oldModel, func(t *testing.T) {
			const approval = "approval-text-retry"
			svc, fake, episode, job, taskID := seedFailedDramaScriptTiming(t, "分镜解析失败", true)
			seedDramaApprovalWork(t, fake, episode.ProjectID, approval, "drama_retry", "all", 500)
			old := DramaModelChoice{ChannelID: fakeDramaModels.Text.ChannelID, ModelKey: oldModel}
			payload, err := json.Marshal(dramaRevisionPayload{Revision: episode.Revision, Rewrite: &dramaRewriteSteps{Script: &DramaRewriteStep{Model: old}}})
			if err != nil {
				t.Fatal(err)
			}
			if err := fake.db.Model(&job).Update("payload_json", string(payload)).Error; err != nil {
				t.Fatal(err)
			}
			if err := fake.db.Model(&model.Task{}).Where("id = ?", taskID).Update("model", oldModel).Error; err != nil {
				t.Fatal(err)
			}
			if err := fake.db.Model(&episode).Update("rewrite_review_required", true).Error; err != nil {
				t.Fatal(err)
			}
			if err := svc.repo.UpdateDramaProduction(episode.ProjectID, map[string]any{"status": model.DramaStatusPaused}); err != nil {
				t.Fatal(err)
			}
			row := mustDramaProduction(t, svc, episode.ProjectID)
			snapshot, err := mcpDramaSnapshot(svc.repo, rewriteTestOwner, episode.ProjectID)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := svc.retryApprovedDrama(rewriteTestOwner, episode.ProjectID, approval, "all", 500, row.Revision, snapshot); err != nil {
				t.Fatal(err)
			}
			got, err := svc.repo.DramaJob(episode.ProjectID, job.ID)
			if err != nil || got.AttemptsJSON != job.AttemptsJSON {
				t.Fatalf("lost paid attempt: %+v, %v", got, err)
			}
			if old == fakeDramaModels.Text {
				if got.Status != model.DramaJobRunning || got.TaskID != taskID {
					t.Fatalf("expected replay of the same model: %+v", got)
				}
				return
			}
			var updated dramaRevisionPayload
			if got.Status != model.DramaJobQueued || got.TaskID != "" || json.Unmarshal([]byte(got.PayloadJSON), &updated) != nil ||
				updated.Rewrite == nil || updated.Rewrite.Script == nil || updated.Rewrite.Script.Model != fakeDramaModels.Text {
				t.Fatalf("expected a fresh request with the approved model: %+v", got)
			}
		})
	}
}

func TestDramaApprovalRetryOnlySelectedFailedJobsOnce(t *testing.T) {
	const user, approval = "usr-drama", "approval-retry"
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	seedDramaApprovalWork(t, fake, project, approval, "drama_retry", "images", 500)
	cast := model.DramaCast{ID: newID(), ProjectID: project, Revision: 2, ImageStatus: model.DramaMediaFailed, Appearance: "蓝衣"}
	job := model.DramaJob{ID: newID(), ProjectID: project, CastID: cast.ID, Kind: model.DramaJobCastImage, Status: model.DramaJobFailed, PayloadJSON: encodeDramaRevision(cast.Revision)}
	other := model.DramaJob{ID: newID(), ProjectID: project, Kind: model.DramaJobBible, Status: model.DramaJobQueued, RunWhilePaused: true}
	for _, value := range []any{&cast, &job, &other, &model.CreditAccount{UserID: user, AvailableMicrocredits: 1000}} {
		if err := fake.db.Create(value).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := svc.repo.UpdateDramaProduction(project, map[string]any{"status": model.DramaStatusPaused}); err != nil {
		t.Fatal(err)
	}
	row := mustDramaProduction(t, svc, project)
	snapshot, err := mcpDramaSnapshot(svc.repo, user, project)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.retryApprovedDrama(user, project, approval, "videos", 500, row.Revision, snapshot); err == nil {
		t.Fatal("empty scope resumed the whole production")
	}
	if _, err := svc.retryApprovedDrama(user, project, approval, "images", 500, row.Revision, snapshot); err != nil {
		t.Fatal(err)
	}
	selected, err := svc.repo.DramaJob(project, job.ID)
	if err != nil || selected.Status != model.DramaJobQueued {
		t.Fatalf("retry not queued: %+v, %v", selected, err)
	}
	submit := func(target *model.DramaJob, capability string) error {
		task := &model.Task{ID: newID(), UserID: user, ProjectID: project, Type: "canvas_" + capability, Status: model.TaskStatusQueued, InputJSON: "{}", ApprovalID: approval}
		order := &model.BillingOrder{ID: newID(), UserID: user, TaskID: task.ID, IdempotencyKey: task.ID, Status: model.BillingStatusReserved, Capability: capability, BillingMode: "fixed_request", AmountMicrocredits: 50, ReservedAmountMicrocredits: 50}
		_, err := svc.persistDramaTask(target, task, order)
		return err
	}
	if err := submit(&other, "text"); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("unrelated queued job dispatched: %v", err)
	}
	if err := submit(selected, "text"); err == nil {
		t.Fatal("retry unexpectedly submitted an extra text task")
	}
	if err := submit(selected, "image"); err != nil {
		t.Fatal(err)
	}
	previous := selected.TaskID
	selected.Status, selected.TaskID = model.DramaJobQueued, ""
	if err := svc.repo.BindDramaJobTask(selected, model.DramaJobRunning, previous); err != nil {
		t.Fatal(err)
	}
	var rejected *dramaSubmitRejected
	if err := submit(selected, "image"); !errors.As(err, &rejected) {
		t.Fatalf("second charge for same retry: %v", err)
	}
	usage, err := svc.repo.DramaApprovalUsage(user, project, approval, job.ID)
	if err != nil || usage.JobTasks != 1 || usage.ApprovalMicrocredits != 50 {
		t.Fatalf("retry accounting: %+v, %v", usage, err)
	}
	if _, err := svc.SetDramaRunning(user, project, false); err != nil {
		t.Fatal(err)
	}
	webSubmit := func(target *model.DramaJob) error {
		task := &model.Task{ID: newID(), UserID: user, ProjectID: project, Type: "canvas_text", Status: model.TaskStatusQueued, InputJSON: "{}"}
		_, err := svc.persistDramaTask(target, task, nil)
		return err
	}
	if err := webSubmit(&other); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("older queued job resumed without a new user request: %v", err)
	}
	manual := model.DramaJob{ID: newID(), ProjectID: project, Kind: model.DramaJobScript, Status: model.DramaJobQueued, RunWhilePaused: true}
	if err := fake.db.Create(&manual).Error; err != nil {
		t.Fatal(err)
	}
	if err := webSubmit(&manual); err != nil {
		t.Fatalf("fresh manual web operation blocked by inactive approval: %v", err)
	}
}

func TestDramaJobFailureRollsBackWhenEpisodeWriteFails(t *testing.T) {
	svc, db, episode, job, _ := seedFailedDramaScriptTiming(t, "首次写入中断", true)
	if _, err := svc.RetryFailedDrama(rewriteTestOwner, episode.ProjectID, "all"); err != nil {
		t.Fatal(err)
	}
	running, err := svc.repo.DramaJob(episode.ProjectID, job.ID)
	if err != nil || running.Status != model.DramaJobRunning {
		t.Fatalf("replay: %+v, %v", running, err)
	}
	if err := db.db.Exec("CREATE TRIGGER reject_episode_error BEFORE UPDATE OF error ON drama_episodes BEGIN SELECT RAISE(ABORT, 'episode write interrupted'); END").Error; err != nil {
		t.Fatal(err)
	}
	run := &dramaRun{s: svc, project: &model.Project{ID: episode.ProjectID}}
	if err := run.failJob(running, "应用失败"); err == nil || !strings.Contains(err.Error(), "episode write interrupted") {
		t.Fatalf("episode write error lost: %v", err)
	}
	stored, err := svc.repo.DramaJob(episode.ProjectID, job.ID)
	if err != nil || running.Status != model.DramaJobRunning || stored.Status != model.DramaJobRunning || stored.Error != "" {
		t.Fatalf("job failure committed without episode error: %+v, %v", stored, err)
	}
}

func TestDramaJobFailureSettlesMalformedPayload(t *testing.T) {
	svc, fake := newDramaTestService(t)
	projectID := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	task := model.Task{ID: newID(), UserID: "usr-drama", ProjectID: projectID, Type: "canvas_text", Status: model.TaskStatusSucceeded}
	if err := fake.db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	job := model.DramaJob{ID: newID(), ProjectID: projectID, Kind: model.DramaJobScript, Status: model.DramaJobRunning, TaskID: task.ID, PayloadJSON: `{"skillReading":`}
	if err := svc.repo.CreateDramaJobs([]model.DramaJob{job}); err != nil {
		t.Fatal(err)
	}
	run := &dramaRun{s: svc, project: &model.Project{ID: projectID, UserID: task.UserID}, production: &model.DramaProduction{ProjectID: projectID}}
	if err := run.syncRunningJob(&job); err != nil {
		t.Fatalf("malformed payload should settle the job: %v", err)
	}
	stored, err := svc.repo.DramaJob(projectID, job.ID)
	if err != nil || stored.Status != model.DramaJobFailed || !strings.Contains(stored.Error, "读取作业写作技能失败") {
		t.Fatalf("malformed payload job state: %+v, %v", stored, err)
	}
	var errored []model.DramaEpisode
	if err := fake.db.Where("project_id = ? AND error <> ''", projectID).Find(&errored).Error; err != nil {
		t.Fatal(err)
	}
	if len(errored) != 0 {
		// 没有可定位的版本时不应伪造一条分集错误。
		t.Fatalf("malformed payload created an episode error: %+v", errored)
	}
}

// 结算记录按 attempts_json 乐观锁写入：旧行的 NULL 也能匹配；已被改动的作业返回冲突，不改作品花费缓存。
func TestRecordDramaJobCostUsesOptimisticAttempts(t *testing.T) {
	svc, fake := newDramaTestService(t)
	project := createTestDrama(t, svc, DramaReviewAuto).Project.ID
	job := model.DramaJob{ID: newID(), ProjectID: project, Status: model.DramaJobRunning, Kind: model.DramaJobBible, TaskID: "task-a", Label: "作品圣经"}
	if err := fake.db.Create(&job).Error; err != nil {
		t.Fatal(err)
	}
	if err := fake.db.Exec("UPDATE drama_jobs SET attempts_json = NULL WHERE id = ?", job.ID).Error; err != nil {
		t.Fatal(err)
	}
	before := mustDramaProduction(t, svc, project).SpentMicrocredits
	recordDramaAttempt(&job, "task-a", string(model.TaskStatusSucceeded), "", 40)
	job.CostMicrocredits = 40
	if err := svc.repo.RecordDramaJobCost(&job, ""); err != nil {
		t.Fatalf("legacy NULL attempts must match: %v", err)
	}
	var stored model.DramaJob
	if err := fake.db.First(&stored, "id = ?", job.ID).Error; err != nil || stored.CostMicrocredits != 40 || !dramaAttemptRecorded(&stored, "task-a") {
		t.Fatalf("attempt not stored: %+v %v", stored, err)
	}
	if err := svc.repo.RecordDramaJobCost(&job, ""); !errors.Is(err, repository.ErrDramaJobChanged) {
		t.Fatalf("stale attempts must conflict: %v", err)
	}
	if after := mustDramaProduction(t, svc, project).SpentMicrocredits; after != before {
		t.Fatalf("job cost must not touch the production spend cache: %d -> %d", before, after)
	}
}

func TestDramaOrdinaryPromptCondensationWaitsForResume(t *testing.T) {
	service, upstream := newDramaTestService(t)
	const owner = "usr-drama"
	projectID := createTestDramaWithMedia(t, service, DramaReviewAuto, DramaMediaManual).Project.ID
	var promptJob model.DramaJob
	for range 20 {
		runDramaTicks(t, service, projectID, 1)
		jobs, err := service.repo.DramaJobsByStatus(projectID, model.DramaJobRunning)
		if err != nil {
			t.Fatal(err)
		}
		for _, job := range jobs {
			if job.Kind == model.DramaJobSegmentPrompt {
				promptJob = job
				break
			}
		}
		if promptJob.ID != "" {
			break
		}
	}
	if promptJob.ID == "" {
		t.Fatal("expected a submitted automatic prompt job")
	}
	result, err := json.Marshal(map[string]string{"text": strings.Repeat("字", dramaMaxSegmentPromptRunes+1)})
	if err != nil {
		t.Fatal(err)
	}
	if err := upstream.db.Model(&model.Task{}).Where("id = ?", promptJob.TaskID).Update("result_json", string(result)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := service.SetDramaRunning(owner, projectID, false); err != nil {
		t.Fatal(err)
	}
	before := len(upstream.requests)
	runDramaTicks(t, service, projectID, 2)
	held, err := service.repo.DramaJob(projectID, promptJob.ID)
	if err != nil || held.TaskID != promptJob.TaskID || held.Status != model.DramaJobRunning || len(upstream.requests) != before {
		t.Fatalf("automatic condensation spent a task or lost the result during pause: %+v, %v", held, err)
	}
	if _, err := service.SetDramaRunning(owner, projectID, true); err != nil {
		t.Fatal(err)
	}
	runDramaTicks(t, service, projectID, 1)
	continued, err := service.repo.DramaJob(projectID, promptJob.ID)
	if err != nil || continued.TaskID == promptJob.TaskID || continued.Status != model.DramaJobRunning {
		t.Fatalf("automatic condensation did not continue from the saved result: %+v, %v", continued, err)
	}
}

func TestDramaPromptCheckRespectsSelectionAndStage(t *testing.T) {
	input := production.SegmentPromptInput{GenerateAudio: true, Shots: []production.SegmentShot{{Dialogue: "等一下。"}}}
	r := &dramaRun{}
	r.settings.Models.Video.ModelKey = "minimax/h3"
	for _, method := range []dramaWritingMethod{
		{step: DramaStepPrompt},
		{step: DramaStepScript, ref: &DramaSkillRef{SkillID: laoliH3Skill}, skill: &dramaWritingSkill{WritingSkill: production.WritingSkill{VersionID: "version"}}},
	} {
		if check, err := r.selectPromptCheck(method, input); err != nil || check != nil {
			t.Fatal("video model or a storyboard selection implicitly selected the H3 prompt checker")
		}
	}
	if dramaCheckApplies(businessSkillRef{ScriptType: "h3_lint", SkillID: "other"}, input) ||
		!dramaCheckApplies(businessSkillRef{ScriptType: "h3_lint", SkillID: laoliH3Skill}, input) {
		t.Fatal("H3 check must be bound to the selected director skill")
	}
	for when, want := range map[string]bool{"dialogue": true, "silent": false, "first_frame": false, "references": false, "multi_shot": false, "unknown": false} {
		if dramaCheckApplies(businessSkillRef{When: when}, input) != want {
			t.Errorf("incorrect check decision for %q", when)
		}
	}
}

func TestDramaPromptCheckBoundsTextRevisions(t *testing.T) {
	f := newTimelineEditFixture(t, DramaContinuityParallel)
	r := timelineDispatchRun(t, f)
	r.settings.PromptSkill = &DramaSkillRef{SkillID: laoliH3Skill}
	seg := f.addMedia(t)[0]
	job := &model.DramaJob{ProjectID: seg.ProjectID, EpisodeID: seg.EpisodeID, ShotID: seg.ID, Kind: model.DramaJobSegmentPrompt, Status: model.DramaJobRunning}
	check := &dramaPromptCheck{Model: fakeDramaModels.Text, Refs: []businessSkillRef{{SkillID: laoliH3Skill, VersionID: "v1", ScriptType: "h3_lint"}}}
	payload := dramaRevisionPayload{Revision: seg.Revision, MaxChars: 1000, Seconds: 5, PromptCheck: check}
	task := &model.Task{ID: newID()}
	job.ID, job.TaskID = newID(), task.ID
	if err := r.s.repo.CreateDramaJobs([]model.DramaJob{*job}); err != nil {
		t.Fatal(err)
	}
	attempt := func(prompt string, count int, revise bool) {
		t.Helper()
		before := len(f.fake.requests)
		result, err := r.applyPromptCheck(job, task, payload, prompt, businessCheckResult{Status: "failed", Count: count, Message: "补齐镜头切点"})
		var next *dramaJobContinued
		if !revise {
			if err != nil || result.Status != "failed" || result.Message == "" || len(f.fake.requests) != before {
				t.Fatalf("unnecessary revision: %v, %v", result, err)
			}
			return
		}
		if !errors.As(err, &next) || len(f.fake.requests) != before+1 {
			t.Fatalf("missing automatic text revision: %v, %v", result, err)
		}
		req := f.fake.requests[before]
		if req.Type != "canvas_text" || req.Model != fakeDramaModels.Text.ModelKey || !strings.Contains(req.Prompt, prompt) || !strings.Contains(req.Prompt, "补齐镜头切点") {
			t.Fatal("revision lost its original model, draft or findings")
		}
		payload = dramaRevisionPayload{}
		if err := json.Unmarshal([]byte(job.PayloadJSON), &payload); err != nil || payload.PromptCheck == nil ||
			payload.PromptCheck.PreviousTask != task.ID || payload.PromptCheck.Refs[0].VersionID != "v1" {
			t.Fatalf("revision could not resume from persisted state: %v", err)
		}
		stored, err := r.s.repo.DramaJob(job.ProjectID, job.ID)
		if err != nil || stored.TaskID != next.taskID || stored.PayloadJSON != job.PayloadJSON || stored.Status != model.DramaJobRunning {
			t.Fatalf("text revision lost its persisted job binding: %+v, %v", stored, err)
		}
		task = &model.Task{ID: next.taskID}
	}
	attempt("初稿", 3, true)
	if result, err := r.checkSegmentPrompt(job, task, payload, "初稿"); err != nil || result.Status != "failed" || !strings.Contains(result.Message, "相同") {
		t.Fatalf("identical draft was rechecked: %v, %v", result, err)
	}
	attempt("问题数量未减少", 3, false)
	attempt("第一轮修正", 2, true)
	attempt("第二轮仍有问题", 1, false)
	if len(f.fake.requests) != 2 {
		t.Fatal("exceeded the two-revision budget")
	}
}

func TestDramaPromptCheckPreservesUnverifiedDraft(t *testing.T) {
	f := newTimelineEditFixture(t, DramaContinuityParallel)
	r := timelineDispatchRun(t, f)
	seg := f.addMedia(t)[0]
	job, task, order := timelinePromptOrder(t, f, seg)
	previous := "保留原来的镜头和定稿台词。"
	ref := businessSkillRef{SkillID: laoliH3Skill, VersionID: "v1", ScriptType: "h3_lint"}
	check := &dramaPromptCheck{Model: fakeDramaModels.Text, Refs: []businessSkillRef{ref}, PreviousTask: newID(), Drafts: []string{dramaDigest(previous)}}
	raw, _ := json.Marshal(dramaRevisionPayload{Revision: seg.Revision, Seconds: 5, PromptCheck: check})
	job.PayloadJSON = string(raw)
	if _, err := f.service.persistDramaTask(job, task, order); err == nil {
		t.Fatal("created an extra paid revision without a budget")
	}
	assertDramaGuardRejected(t, f.service, task, order)
	task.ResultJSON = `{"text":"等待用户核对的新稿"}`
	if err := r.applySegmentPrompt(job, task); err != nil {
		t.Fatal(err)
	}
	saved, err := r.s.repo.DramaSegment(job.ProjectID, job.ShotID)
	if err != nil || saved.VideoPrompt != "等待用户核对的新稿" || saved.PromptStatus != model.DramaPromptReview || dramaPromptReady(*saved) || len(f.fake.requests) != 0 {
		t.Fatalf("a changed skill released the draft to video generation: %v, %v", saved, err)
	}
}
