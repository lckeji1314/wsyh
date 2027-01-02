package repository

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
)

func productionRepositoryFixture(t *testing.T, driver string) (*Repository, *Repository, model.AgentProduction, model.AgentProductionBinding) {
	t.Helper()
	a, b := agentLifecycleRepositories(t, driver)
	if err := a.db.AutoMigrate(&model.AgentProduction{}, &model.AgentProductionBinding{}, &model.BillingOrder{}); err != nil {
		t.Fatal(err)
	}
	if err := a.db.Create(&model.User{ID: "owner", Username: "owner"}).Error; err != nil {
		t.Fatal(err)
	}
	p := model.AgentProduction{
		ID: "work", UserID: "owner", RootRunID: "run", ConversationID: "conversation", Kind: "ad",
		ScopeDigest: "scope", GoalJSON: `{"text":"private"}`, WindowJSON: `{"cursor":"private"}`, BudgetLimitMicrocredits: 100,
	}
	if err := a.CreateAgentProduction(&p); err != nil {
		t.Fatal(err)
	}
	job := model.AgentProductionBinding{
		ID: "binding-1", UserID: p.UserID, ProductionID: p.ID, RunID: p.RootRunID, StepID: "shot-1",
		OperationKey: "submit-1", Domain: "render", Action: "compose", InputDigest: "sha", NativeJobID: "native-job", ApprovalID: "approved",
		PlanRevision: 2, Generation: 1, PayloadJSON: `{"text":"private"}`,
	}
	if err := b.CreateAgentProductionBinding(&job); err != nil {
		t.Fatal(err)
	}
	return a, b, p, job
}

func TestAgentProductionCASAndOwnership(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			a, b, p, job := productionRepositoryFixture(t, driver)
			if p.ControlRevision != 1 || p.AuthorizationRevision != 1 || job.Revision != 1 {
				t.Fatal("missing initial revision")
			}
			if _, err := b.AgentProduction("peer", p.ID, true); !errors.Is(err, gorm.ErrRecordNotFound) {
				t.Fatalf("foreign production: %v", err)
			}
			if _, err := b.AgentProductionBinding("peer", job.OperationKey); !errors.Is(err, gorm.ErrRecordNotFound) {
				t.Fatalf("foreign operation: %v", err)
			}
			copyJob := job
			copyJob.UserID = "peer"
			if err := b.CreateAgentProductionBinding(&copyJob); !errors.Is(err, gorm.ErrRecordNotFound) {
				t.Fatalf("foreign attachment accepted: %v", err)
			}
			copyJob = job
			copyJob.ID = "duplicate"
			if err := b.CreateAgentProductionBinding(&copyJob); !errors.Is(err, ErrCreationConflict) {
				t.Fatalf("duplicate operation accepted: %v", err)
			}
			stale := p
			const nextWindow = `{"cursor":"next"}`
			if err := b.SaveAgentProductionWindow(p.UserID, p.ID, p.ConversationID, "wrong", nextWindow); !errors.Is(err, ErrCreationConflict) {
				t.Fatal("cross-branch update", err)
			}
			if err := b.SaveAgentProductionWindow(p.UserID, p.ID, p.ConversationID, p.BranchID, nextWindow); err != nil {
				t.Fatal(err)
			}
			p.PauseRequested = true
			if err := a.SaveAgentProduction(&p, 1); err != nil || p.ControlRevision != 2 || p.WindowJSON != nextWindow {
				t.Fatal("control revision", err)
			}
			headers, err := b.AgentProductionHeaders(p.UserID, []string{p.ID, "absent"})
			if err != nil || len(headers) != 1 || headers[0].WindowJSON != "" || headers[0].ID != p.ID {
				t.Fatal("invalid header projection", err)
			}
			if err := b.SaveAgentProduction(&stale, 1); !errors.Is(err, ErrCreationConflict) || stale.ControlRevision != 1 {
				t.Fatal("stale owner changed control", err)
			}
			job.ReceiptRef = "original"
			if err := a.SaveAgentProductionBinding(&job, 1); err != nil || job.Revision != 2 {
				t.Fatal("receipt missing", err)
			}
			if err := b.SaveAgentProductionBinding(&job, 1); !errors.Is(err, ErrCreationConflict) {
				t.Fatal("old binding overwrote the receipt", err)
			}
			job.ReceiptRef = "replaced"
			if err := b.SaveAgentProductionBinding(&job, 2); !errors.Is(err, ErrCreationConflict) {
				t.Fatal("immutable receipt overwritten", err)
			}
			saved, err := b.AgentProductionBindingByJob(p.UserID, job.Domain, job.NativeJobID)
			if err != nil || saved.ID != job.ID || saved.ReceiptRef != "original" {
				t.Fatal("original native job was lost", err)
			}
			p.SelectedOutputBindingID = job.ID
			p.PauseRequested = false
			if err := b.SaveAgentProduction(&p, 2); err != nil {
				t.Fatal(err)
			}
			read, err := a.AgentProduction(p.UserID, p.ID, false)
			if err != nil || read.PauseRequested || read.SelectedOutputBindingID != job.ID || read.ControlRevision != 3 {
				t.Fatal("control fields lost", err)
			}
			for _, domain := range []string{"budget", "control", "drama"} {
				next := job
				next.ID, next.OperationKey, next.Domain = "binding-"+domain, "op-"+domain, domain
				if err := a.CreateAgentProductionBinding(&next); err != nil {
					t.Fatal(err)
				}
			}
			page, err := b.AgentProductionBindings(p.UserID, p.ID, "", 1)
			if err != nil || len(page) != 1 || page[0].Domain != "drama" {
				t.Fatal("first page", err)
			}
			page, err = b.AgentProductionBindings(p.UserID, p.ID, page[0].ID, 10)
			if err != nil || len(page) != 1 || page[0].ID != job.ID {
				t.Fatal("private records in page", err)
			}
		})
	}
}

func TestAgentProductionHistoryProtection(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		for _, mode := range []string{"single", "admin"} {
			t.Run(driver+"/"+mode, func(t *testing.T) {
				a, b, p, job := productionRepositoryFixture(t, driver)
				run := model.CloudAgentExecution{ID: p.RootRunID, UserID: p.UserID, ConversationID: p.ConversationID, Status: "completed", StateJSON: "{}", Revision: 1}
				if err := a.EnsureCloudAgent(&run); err != nil {
					t.Fatal(err)
				}
				clear := func(tx *Repository) error {
					if mode == "admin" {
						_, err := tx.ClearIdleAgentHistory(p.UserID)
						return err
					}
					_, err := tx.DeleteCloudAgentConversation(p.UserID, p.ConversationID)
					return err
				}
				if err := b.Transaction(clear); err == nil {
					t.Fatal("native job without receipt did not block cleanup")
				}
				order := model.BillingOrder{ID: "order", UserID: p.UserID, TaskID: "task", IdempotencyKey: "render-order", Status: model.BillingStatusUncertain}
				if err := b.db.Create(&order).Error; err != nil {
					t.Fatal(err)
				}
				job.OrderID, job.TaskID, job.ReceiptRef = order.ID, order.TaskID, "receipt"
				if err := a.SaveAgentProductionBinding(&job, job.Revision); err != nil {
					t.Fatal(err)
				}
				if err := b.Transaction(clear); err == nil {
					t.Fatal("unconfirmed order did not block cleanup")
				}
				if err := b.db.Model(&order).Update("status", model.BillingStatusSettled).Error; err != nil {
					t.Fatal(err)
				}
				// A persona preview already carries its native reference. A never
				// approved draft must not keep the whole conversation forever.
				draft := job
				draft.ID, draft.OperationKey, draft.Domain, draft.NativeJobID = "preview", "preview-key", "persona", "candidate"
				draft.ApprovalID, draft.TaskID, draft.OrderID, draft.ReceiptRef = "", "", "", ""
				if err := a.CreateAgentProductionBinding(&draft); err != nil {
					t.Fatal(err)
				}
				rollback := errors.New("rollback")
				if err := b.Transaction(func(tx *Repository) error {
					if err := clear(tx); err != nil {
						return err
					}
					return rollback
				}); !errors.Is(err, rollback) {
					t.Fatal(err)
				}
				before, err := a.AgentProduction(p.UserID, p.ID, false)
				if err != nil || before.GoalJSON != p.GoalJSON || before.ControlRevision != p.ControlRevision {
					t.Fatal("cleanup escaped rollback", err)
				}
				if err := b.Transaction(clear); err != nil {
					t.Fatal(err)
				}
				got, err := a.AgentProductionBinding(p.UserID, job.OperationKey)
				if err != nil || got.PayloadJSON != "{}" || got.OrderID != order.ID || got.ReceiptRef != job.ReceiptRef {
					t.Fatal("retained private body or lost billing link", err)
				}
				if rows, err := b.AgentProductions(p.UserID, "", 10); err != nil || len(rows) != 0 {
					t.Fatal("cleared production is still visible", err)
				}
				job.OperationKey = "new-claim"
				job.ID = "new-id"
				if err := a.CreateAgentProductionBinding(&job); !errors.Is(err, ErrCreationConflict) {
					t.Fatal("cleared production accepted new work", err)
				}
				persisted, err := b.BillingOrder(order.ID)
				if err != nil || persisted.Status != model.BillingStatusSettled {
					t.Fatal("settlement was removed", err)
				}
			})
		}
	}
}

func TestCloudAgentBudgetAcrossConnections(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			a, b := agentLifecycleRepositories(t, driver)
			if err := a.db.AutoMigrate(&model.BillingOrder{}, &model.ApiCallLog{}, &model.MCPToolExecution{}); err != nil {
				t.Fatal(err)
			}
			t.Run("admission", func(t *testing.T) { testAgentBudgetAdmission(t, a, b) })
			t.Run("owned-records", func(t *testing.T) { testAgentBudgetRecords(t, a, b) })
			t.Run("branch-purge", func(t *testing.T) { testAgentBudgetBranchPurge(t, a, b) })
		})
	}
}

func testAgentBudgetBranchPurge(t *testing.T, writer, reader *Repository) {
	t.Helper()
	run := archiveTestRun("author", "archived-run", "branch", "completed")
	seedArchiveTestPayload(t, writer, run)
	scope := model.AgentProjectMemoryScope{UserID: run.UserID, OwnerKey: run.UserID, ProjectKind: "project", ProjectID: "film", BranchID: run.ConversationID}
	for _, row := range []any{
		&model.Project{ID: scope.ProjectID, UserID: run.UserID},
		&model.Task{ID: run.ID, UserID: run.UserID, Operation: "cloud_agent", Status: model.TaskStatusSucceeded},
		&model.BillingOrder{ID: "receipt", UserID: run.UserID, TaskID: run.ID, IdempotencyKey: "billed", Status: model.BillingStatusSettled, ActualAmountMicrocredits: 40},
	} {
		if err := writer.db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	item, rev := projectMemoryTestRows(scope, "remember")
	rev.RunID = run.ID
	if err := writer.ApplyAgentProjectMemory(&item, &rev, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.DeleteCloudAgentConversation(run.UserID, run.ConversationID); err != nil {
		t.Fatal(err)
	}
	if _, err := reader.AgentProjectMemory(scope, item.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("branch memory after delete: %v", err)
	}
	if err := reader.db.Take(&model.AgentProjectMemoryRevision{}, "id = ?", rev.ID).Error; !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("branch revision after delete: %v", err)
	}
	if err := reader.ApplyAgentProjectMemory(&item, &rev, 0); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("branch replay after delete: %v", err)
	}
	got, err := reader.CloudAgentBudgetRecords(run.UserID, []string{run.ID}, nil, false)
	if err != nil || len(got.Orders) != 1 || got.Orders[0].ID != "receipt" || got.Orders[0].ActualAmountMicrocredits != 40 {
		t.Fatalf("branch deletion lost the billing receipt: orders=%d err=%v", len(got.Orders), err)
	}
}

func testAgentBudgetAdmission(t *testing.T, a, b *Repository) {
	t.Helper()
	run := model.CloudAgentExecution{ID: "parent", UserID: "owner", Status: "running", Revision: 7, StateJSON: "{}"}
	if err := a.db.Create(&run).Error; err != nil {
		t.Fatal(err)
	}
	err := b.Transaction(func(tx *Repository) error {
		_, err := tx.LockCloudAgentBudget("another", run.ID)
		return err
	})
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("other actor acquired budget lock: %v", err)
	}
	// 只在隔离库创建任务与预留订单，检查锁覆盖读取到写入的整个事务。
	const ceiling, price int64 = 100, 70
	exhausted := errors.New("budget exhausted")
	reserve := func(tx *Repository, id string) error {
		row, err := tx.LockCloudAgentBudget(run.UserID, run.ID)
		if err != nil {
			return err
		}
		if row.Revision != run.Revision || row.ID != run.ID || row.UserID != run.UserID {
			return fmt.Errorf("unexpected locked run %s revision %d", row.ID, row.Revision)
		}
		records, err := tx.CloudAgentBudgetRecords(run.UserID, []string{run.ID}, nil, false)
		if err != nil {
			return err
		}
		available := ceiling
		for _, order := range records.Orders {
			available -= order.ReservedAmountMicrocredits
		}
		if available < price {
			return exhausted
		}
		task := model.Task{ID: id, UserID: run.UserID, AgentRunID: run.ID, BillingOrderID: "order-" + id, Status: model.TaskStatusRunning}
		if err := tx.db.Create(&task).Error; err != nil {
			return err
		}
		return tx.db.Create(&model.BillingOrder{
			ID: task.BillingOrderID, TaskID: id, UserID: run.UserID, IdempotencyKey: id,
			Status: model.BillingStatusReserved, ReservedAmountMicrocredits: price,
		}).Error
	}
	started, second := make(chan struct{}), make(chan error, 1)
	err = a.Transaction(func(first *Repository) error {
		if err := reserve(first, "first"); err != nil {
			return err
		}
		go func() {
			second <- b.Transaction(func(tx *Repository) error {
				close(started)
				return reserve(tx, "second")
			})
		}()
		select {
		case <-started:
			return nil
		case err := <-second:
			return fmt.Errorf("second transaction did not start: %v", err)
		case <-time.After(10 * time.Second):
			return errors.New("second connection timed out")
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := <-second; !errors.Is(err, exhausted) {
		t.Fatalf("second reservation should see only 30 available: %v", err)
	}
	got, err := a.CloudAgentBudgetRecords(run.UserID, []string{run.ID}, nil, false)
	if err != nil || len(got.Tasks) != 1 || len(got.Orders) != 1 || got.Orders[0].ID != "order-first" || got.Orders[0].ReservedAmountMicrocredits != price {
		t.Fatalf("after concurrent reservation tasks=%d orders=%d err=%v", len(got.Tasks), len(got.Orders), err)
	}
	var stored model.CloudAgentExecution
	if err := b.db.Where("id = ?", run.ID).Take(&stored).Error; err != nil || stored.Revision != run.Revision || stored.StateJSON != run.StateJSON {
		t.Fatalf("budget lock changed the parent checkpoint: revision=%d err=%v", stored.Revision, err)
	}
}

func testAgentBudgetRecords(t *testing.T, writer, reader *Repository) {
	t.Helper()
	const owner, root = "owner", "aggregate"
	for _, row := range []any{
		&model.Task{ID: root, UserID: owner, Operation: "cloud_agent"},
		&model.Task{ID: "media", UserID: owner, AgentRunID: root, BillingOrderID: "media-b", InputJSON: "private input"},
		&model.Task{ID: "legacy", UserID: owner},
		&model.Task{ID: "different", UserID: owner, AgentRunID: "other-run"},
		&model.Task{ID: "foreign", UserID: "other-user", AgentRunID: root},
		&model.ApiCallLog{ID: "usage", UserID: owner, TaskID: "media", BillingOrderID: "media-a", Status: model.ApiCallStatusSucceeded, UsageAvailable: true, InputTokens: 17, RequestBody: "private request"},
		&model.ApiCallLog{ID: "failed", UserID: owner, TaskID: "media", Status: model.ApiCallStatusFailed, UsageAvailable: true},
		&model.ApiCallLog{ID: "foreign-log", UserID: "other-user", TaskID: "media", Status: model.ApiCallStatusSucceeded, UsageAvailable: true},
		&model.MCPToolExecution{ID: "external", UserID: owner, RunID: root, Status: "completed", ResultJSON: "private output"},
		&model.MCPToolExecution{ID: "foreign-mcp", UserID: "other-user", RunID: root, Status: "completed"},
	} {
		if err := writer.db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, order := range []model.BillingOrder{
		{ID: "media-a", UserID: owner, TaskID: "media", ActualAmountMicrocredits: 20},
		{ID: "media-b", UserID: owner, TaskID: "media", ActualAmountMicrocredits: 30},
		{ID: "legacy-order", UserID: owner, TaskID: "legacy", ActualAmountMicrocredits: 10},
		{ID: "pruned-order", UserID: owner, TaskID: "pruned", ActualAmountMicrocredits: 5},
		{ID: "different-order", UserID: owner, TaskID: "different", ActualAmountMicrocredits: 90},
		{ID: "foreign-order", UserID: "other-user", TaskID: "media", ActualAmountMicrocredits: 80},
	} {
		order.Status, order.IdempotencyKey = model.BillingStatusSettled, order.ID
		if err := writer.db.Create(&order).Error; err != nil {
			t.Fatal(err)
		}
	}
	checkpoint := []string{root, "media", "media", "legacy", "pruned", "different", "foreign"}
	for _, details := range []bool{false, true} {
		records, err := reader.CloudAgentBudgetRecords(owner, []string{root}, checkpoint, details)
		if err != nil {
			t.Fatal(err)
		}
		var tasks, orders []string
		var cost int64
		for _, task := range records.Tasks {
			if task.UserID != owner || task.InputJSON != "" {
				t.Fatalf("unexpected task fields on %s", task.ID)
			}
			tasks = append(tasks, task.ID)
		}
		for _, order := range records.Orders {
			orders = append(orders, order.ID)
			cost += order.ActualAmountMicrocredits
		}
		slices.Sort(tasks)
		slices.Sort(orders)
		if !slices.Equal(tasks, []string{root, "legacy", "media"}) || !slices.Equal(orders, []string{"legacy-order", "media-a", "media-b", "pruned-order"}) || cost != 65 {
			t.Fatalf("details=%t tasks=%v orders=%v cost=%d", details, tasks, orders, cost)
		}
		if !details {
			if len(records.Usage) != 0 || len(records.External) != 0 {
				t.Fatal("admission read included detailed usage or external executions")
			}
			continue
		}
		if len(records.Usage) != 1 || records.Usage[0].ID != "usage" || records.Usage[0].InputTokens != 17 || records.Usage[0].RequestBody != "" ||
			len(records.External) != 1 || records.External[0].ID != "external" || records.External[0].ResultJSON != "" {
			t.Fatal("unexpected usage or external execution projection")
		}
	}
}

func projectMemoryTestRows(scope model.AgentProjectMemoryScope, id string) (model.AgentProjectMemory, model.AgentProjectMemoryRevision) {
	m := model.AgentProjectMemory{
		AgentProjectMemoryScope: scope, ID: id, SubjectKind: "character", SubjectID: "actor", Facet: "outfit", State: "candidate",
	}
	change := model.AgentProjectMemoryRevision{
		ID: id + "-revision", MemoryID: id, Action: "candidate", OperationKey: id + "-operation", RequestHash: id + "-hash",
		Value: "蓝色外套", SourceType: "asset", SourceID: "asset", SourceVersion: "version", ResourceID: "image",
		EvidenceKind: "metadata", EvidenceJSON: `{"role":"primary"}`, RunID: "run",
	}
	return m, change
}

func TestAgentProjectMemoryCASAndScope(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			a, b := agentLifecycleRepositories(t, driver)
			if err := a.db.AutoMigrate(&model.Team{}, &model.TeamMembership{}); err != nil {
				t.Fatal(err)
			}
			scope := model.AgentProjectMemoryScope{UserID: "user", OwnerKey: "user", ProjectKind: "project", ProjectID: "project"}
			if err := a.db.Create(&model.Project{ID: scope.ProjectID, UserID: scope.UserID}).Error; err != nil {
				t.Fatal(err)
			}
			start, results := make(chan struct{}), make(chan error, 2)
			for i, repo := range []*Repository{a, b} {
				go func() {
					m, rev := projectMemoryTestRows(scope, fmt.Sprintf("memory-%d", i))
					<-start
					results <- repo.ApplyAgentProjectMemory(&m, &rev, 0)
				}()
			}
			close(start)
			var committed, conflicted int
			for range 2 {
				switch err := <-results; {
				case err == nil:
					committed++
				case errors.Is(err, ErrCreationConflict):
					conflicted++
				default:
					t.Fatalf("competing write: %v", err)
				}
			}
			if committed != 1 || conflicted != 1 {
				t.Fatalf("committed=%d conflicted=%d", committed, conflicted)
			}
			stored, err := a.AgentProjectMemoryBySubject(scope, "character", "actor", "outfit")
			if err != nil || stored.Sequence != 1 {
				t.Fatalf("stored=%+v err=%v", stored, err)
			}
			_, original := projectMemoryTestRows(scope, stored.ID)
			replay, retry := projectMemoryTestRows(scope, "retry")
			retry.OperationKey, retry.RequestHash = original.OperationKey, original.RequestHash
			if err := b.ApplyAgentProjectMemory(&replay, &retry, 0); err != nil || replay.ID != stored.ID || retry.ID != original.ID || retry.Sequence != 1 {
				t.Fatalf("replayed=%+v revision=%+v err=%v", replay, retry, err)
			}
			retry.RequestHash = "different"
			if err := b.ApplyAgentProjectMemory(&replay, &retry, 1); !errors.Is(err, ErrCreationConflict) {
				t.Fatalf("changed input for operation: %v", err)
			}
			stored.State, stored.ConfirmedRevisionID = "active", original.ID
			confirm := model.AgentProjectMemoryRevision{ID: "confirm", Action: "confirm", TargetRevisionID: original.ID, OperationKey: "confirm", RequestHash: "confirm-hash"}
			if err := a.ApplyAgentProjectMemory(stored, &confirm, 1); err != nil || stored.Sequence != 2 {
				t.Fatalf("confirm seq=%d err=%v", stored.Sequence, err)
			}
			_, proposal := projectMemoryTestRows(scope, "new-candidate")
			proposal.MemoryID = stored.ID
			if err := b.ApplyAgentProjectMemory(stored, &proposal, 1); !errors.Is(err, ErrCreationConflict) {
				t.Fatalf("stale write: %v", err)
			}
			if err := b.ApplyAgentProjectMemory(stored, &proposal, 2); err != nil || proposal.PreviousConfirmedRevisionID != original.ID {
				t.Fatalf("new candidate=%+v err=%v", proposal, err)
			}
			other, otherRev := projectMemoryTestRows(scope, "other")
			other.SubjectID = "other"
			if err := a.ApplyAgentProjectMemory(&other, &otherRev, 0); err != nil {
				t.Fatal(err)
			}
			active, err := a.AgentProjectMemoryActive(scope, nil, 1)
			if err != nil || len(active) != 1 || active[0].ConfirmedRevisionID != original.ID {
				t.Fatalf("active=%+v err=%v", active, err)
			}
			latest, err := b.AgentProjectMemoryLatest(scope, []string{stored.ID})
			if err != nil || len(latest) != 1 || latest[0].ID != proposal.ID {
				t.Fatalf("latest=%+v err=%v", latest, err)
			}
			for _, field := range []string{"actor", "workspace", "projectKind", "project", "canvas", "branch"} {
				wrong := scope
				switch field {
				case "actor":
					wrong.UserID, wrong.OwnerKey = "other", "other"
				case "workspace":
					wrong.OwnerKey = model.TeamContentKey("team")
				case "projectKind":
					wrong.ProjectKind = "drama"
				case "project":
					wrong.ProjectID = "other"
				case "canvas":
					wrong.CanvasID = "other"
				case "branch":
					wrong.BranchID = "other"
				}
				if rows, err := b.AgentProjectMemories(wrong, []string{"actor"}, 1); err != nil || len(rows) != 0 {
					t.Fatalf("scope %s leaked memory rows: %+v %v", field, rows, err)
				}
				if rows, err := b.AgentProjectMemoryVersions(wrong, []string{original.ID}); err != nil || len(rows) != 0 {
					t.Fatalf("scope %s leaked evidence: %+v %v", field, rows, err)
				}
				if _, err := b.AgentProjectMemoryOperation(wrong, stored.ID, original.OperationKey); !errors.Is(err, gorm.ErrRecordNotFound) {
					t.Fatalf("scope %s disclosed an operation: %v", field, err)
				}
			}
		})
	}
}

func TestAgentProjectMemoryTeamMembershipAndActor(t *testing.T) {
	repo, _ := agentLifecycleRepositories(t, "sqlite")
	if err := repo.db.AutoMigrate(&model.Team{}, &model.TeamMembership{}); err != nil {
		t.Fatal(err)
	}
	scope := model.AgentProjectMemoryScope{UserID: "member", OwnerKey: model.TeamContentKey("team"), ProjectKind: "project", ProjectID: "shared"}
	for _, row := range []any{
		&model.User{ID: "owner", Username: "owner", Status: model.UserStatusActive},
		&model.User{ID: "member", Username: "member", Status: model.UserStatusActive},
		&model.Team{ID: "team", OwnerUserID: "owner", Status: model.TeamActive},
		&model.TeamMembership{ID: "owner-role", TeamID: "team", UserID: "owner", Role: model.TeamOwner, Status: model.TeamActive},
		&model.TeamMembership{ID: "member-role", TeamID: "team", UserID: "member", Role: model.TeamMember, Status: model.TeamActive},
		&model.Project{ID: scope.ProjectID, UserID: scope.OwnerKey},
	} {
		if err := repo.db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	m, rev := projectMemoryTestRows(scope, "team-memory")
	if err := repo.ApplyAgentProjectMemory(&m, &rev, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.AgentProjectMemory(scope, m.ID); err != nil {
		t.Fatal(err)
	}
	other := scope
	other.UserID = "owner"
	if _, err := repo.AgentProjectMemoryRevision(other, m.ID, rev.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("another member could read private evidence: %v", err)
	}
	if err := repo.db.Model(&model.TeamMembership{}).Where("id = ?", "member-role").Update("status", model.TeamLeft).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := repo.AgentProjectMemory(scope, m.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("revoked membership can read: %v", err)
	}
	if err := repo.ApplyAgentProjectMemory(&m, &rev, 0); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("revoked membership can replay: %v", err)
	}
}

func TestAgentProjectMemoryErasureAndLimits(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			repo, _ := agentLifecycleRepositories(t, driver)
			testAgentProjectMemoryErasureAndLimits(t, repo)
		})
	}
}

func testAgentProjectMemoryErasureAndLimits(t *testing.T, repo *Repository) {
	t.Helper()
	scope := model.AgentProjectMemoryScope{UserID: "owner", OwnerKey: "owner", ProjectKind: "project", ProjectID: "p"}
	if err := repo.db.Create(&model.Project{ID: scope.ProjectID, UserID: scope.UserID}).Error; err != nil {
		t.Fatal(err)
	}
	m, rev := projectMemoryTestRows(scope, "m")
	tooLong := rev
	tooLong.Value = strings.Repeat("字", 401)
	if err := repo.ApplyAgentProjectMemory(&m, &tooLong, 0); !errors.Is(err, gorm.ErrInvalidData) {
		t.Fatalf("oversized value: %v", err)
	}
	tooLong = rev
	tooLong.EvidenceJSON = strings.Repeat("字", 1366)
	if err := repo.ApplyAgentProjectMemory(&m, &tooLong, 0); !errors.Is(err, gorm.ErrInvalidData) {
		t.Fatalf("oversized evidence: %v", err)
	}
	original := m
	var replay model.AgentProjectMemoryRevision
	for i := 0; i < agentProjectRevisionLimit; i++ {
		_, change := projectMemoryTestRows(scope, fmt.Sprintf("revision-%d", i))
		change.MemoryID = m.ID
		if i == 0 {
			replay = change
		}
		if err := repo.ApplyAgentProjectMemory(&m, &change, int64(i)); err != nil {
			t.Fatal(err)
		}
	}
	if err := repo.ApplyAgentProjectMemory(&m, &rev, m.Sequence); !errors.Is(err, ErrCreationConflict) {
		t.Fatalf("revision quota: %v", err)
	}
	m.State = "deleted"
	remove := model.AgentProjectMemoryRevision{ID: "delete", Action: "delete", OperationKey: "delete", RequestHash: "delete"}
	if err := repo.ApplyAgentProjectMemory(&m, &remove, m.Sequence); err != nil || m.DeletedThrough != m.Sequence {
		t.Fatalf("deletion at quota: %+v %v", m, err)
	}
	if rows, err := repo.AgentProjectMemories(scope, nil, 1); err != nil || len(rows) != 0 {
		t.Fatalf("deleted row still listed: %+v %v", rows, err)
	}
	var residual int64
	err := repo.db.Model(&model.AgentProjectMemoryRevision{}).Where("memory_id = ? AND (value <> '' OR resource_id <> '' OR source_id <> '' OR evidence_json <> '' OR payload_bytes <> 0)", m.ID).Count(&residual).Error
	if err != nil || residual != 0 {
		t.Fatalf("unredacted revisions=%d err=%v", residual, err)
	}
	if err := repo.ApplyAgentProjectMemory(&original, &replay, 0); err != nil || replay.Value != "" || replay.EvidenceJSON != "" ||
		original.State != "deleted" || original.Sequence != m.Sequence || original.DeletedThrough != m.DeletedThrough {
		t.Fatalf("stale replay returned erased data: %+v %v", replay, err)
	}
	m.State = "candidate"
	if err := repo.ApplyAgentProjectMemory(&m, &rev, m.Sequence); err != nil {
		t.Fatalf("fresh proposal after erasure: %v", err)
	}
	m.State, m.ConfirmedRevisionID = "active", replay.ID
	restore := model.AgentProjectMemoryRevision{ID: "restore", Action: "undo", OperationKey: "restore", RequestHash: "restore"}
	if err := repo.ApplyAgentProjectMemory(&m, &restore, m.Sequence); !errors.Is(err, ErrCreationConflict) {
		t.Fatalf("reused revision from before the deletion: %v", err)
	}
	var fill []model.AgentProjectMemory
	for i := 1; i < agentProjectMemoryLimit; i++ {
		item, _ := projectMemoryTestRows(scope, fmt.Sprintf("item-%d", i))
		item.SubjectID = item.ID
		fill = append(fill, item)
	}
	if err := repo.db.CreateInBatches(fill, 40).Error; err != nil {
		t.Fatal(err)
	}
	full, extra := projectMemoryTestRows(scope, "extra")
	full.SubjectID = "extra"
	if err := repo.ApplyAgentProjectMemory(&full, &extra, 0); !errors.Is(err, ErrCreationConflict) {
		t.Fatalf("scope quota: %v", err)
	}
}

func TestAgentRunLimitSerializesUnboundRootsAcrossConnections(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			a, b := agentLifecycleRepositories(t, driver)
			start, results := make(chan struct{}), make(chan error, 2)
			var wg sync.WaitGroup
			for i, repo := range []*Repository{a, b} {
				wg.Add(1)
				go func() {
					defer wg.Done()
					<-start
					results <- repo.CreateTaskWithActiveLimit(&model.Task{ID: fmt.Sprintf("root-%d", i), UserID: "user", Operation: "cloud_agent", Status: model.TaskStatusTextReplay}, 5, 1)
				}()
			}
			close(start)
			wg.Wait()
			close(results)
			accepted, rejected := 0, 0
			for err := range results {
				if err == nil {
					accepted++
				} else {
					var appErr *kernel.AppError
					if !errors.As(err, &appErr) || appErr.Code != kernel.CodeQuotaExceeded {
						t.Fatalf("unexpected admission error: %v", err)
					}
					rejected++
				}
			}
			if accepted != 1 || rejected != 1 {
				t.Fatalf("accepted=%d rejected=%d", accepted, rejected)
			}
			if err := b.CreateTaskWithActiveLimit(&model.Task{ID: "other-user-root", UserID: "other", Operation: "cloud_agent", Status: model.TaskStatusTextReplay}, 5, 1); err != nil {
				t.Fatalf("other account blocked: %v", err)
			}
			var task model.Task
			if err := a.db.First(&task, "user_id = ?", "user").Error; err != nil {
				t.Fatal(err)
			}
			for _, state := range []struct {
				status  string
				cleanup bool
			}{{"waiting_approval", false}, {"completed", true}, {"completed", false}} {
				if err := a.db.Save(&model.CloudAgentExecution{ID: task.ID, UserID: "user", Status: state.status, CleanupPending: state.cleanup}).Error; err != nil {
					t.Fatal(err)
				}
				err := b.CreateTaskWithActiveLimit(&model.Task{ID: "next", UserID: "user", Operation: "cloud_agent", Status: model.TaskStatusTextReplay}, 5, 1)
				if wantAllowed := state.status == "completed" && !state.cleanup; (err == nil) != wantAllowed {
					t.Fatalf("state=%+v err=%v", state, err)
				}
			}
		})
	}
}

func TestAgentStorageCountsLegacyDataAndTransactionalDeltas(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			repo, _ := agentLifecycleRepositories(t, driver)
			run := &model.CloudAgentExecution{ID: "run", UserID: "user", Revision: 1, Status: "running", CheckpointVersion: 2, StateJSON: `{"note":"旧状态"}`, EventCount: 1, MessageCount: 1,
				Journal:    []model.CloudAgentEventRecord{{RunID: "run", UserID: "user", Sequence: 1, EventJSON: `{"seq":1}`}},
				Transcript: []model.CloudAgentMessageRecord{{RunID: "run", UserID: "user", Kind: "canonical", Sequence: 1, MessageJSON: `{"text":"旧消息较长"}`}},
			}
			// Existing rows precede the new ledger, as on an upgrade.
			if err := repo.db.Create(run).Error; err != nil {
				t.Fatal(err)
			}
			if err := repo.db.Create(&model.CloudAgentCanvasMutation{ID: "undo", RunID: "run", UserID: "user", BeforeJSON: `{"old":true}`}).Error; err != nil {
				t.Fatal(err)
			}
			assertMeasured := func() {
				t.Helper()
				measured, err := repo.agentPayloadBytes("user")
				if err != nil {
					t.Fatal(err)
				}
				accounted, err := repo.AgentStoredBytes("user")
				if err != nil || accounted != measured || accounted == 0 {
					t.Fatalf("accounted=%d measured=%d err=%v", accounted, measured, err)
				}
			}
			assertMeasured()
			session := &model.CloudAgentPiSession{RunID: "run", UserID: "user", SessionJSONL: "原生会话\n"}
			if err := repo.SaveCloudAgentPiSession(session, 0); err != nil {
				t.Fatal(err)
			}
			assertMeasured()
			if err := repo.SaveCloudAgentPiSession(session, 0); !errors.Is(err, gorm.ErrRecordNotFound) {
				t.Fatalf("duplicate initial snapshot: %v", err)
			}
			assertMeasured()
			if err := repo.MutateCloudAgent("user", "run", 1, func(current *model.CloudAgentExecution, _ *Repository) error {
				current.StateJSON = `{"new":true}`
				current.Journal = append(current.Journal, model.CloudAgentEventRecord{RunID: "run", UserID: "user", Sequence: 2, EventJSON: `{"seq":2}`})
				current.EventCount = 2
				current.Transcript[0].MessageJSON = `{}`
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			assertMeasured()
			if err := repo.EnsureCloudAgent(run); err != nil {
				t.Fatal(err)
			}
			assertMeasured()
			if used, err := repo.AgentStoredBytes("other"); err != nil || used != 0 {
				t.Fatalf("cross-account storage: %d %v", used, err)
			}
		})
	}
}

func TestAgentStorageQuotaRollsBackAndAllowsCancellation(t *testing.T) {
	repo, other := agentLifecycleRepositories(t, "sqlite")
	run := &model.CloudAgentExecution{ID: "run", UserID: "user", Revision: 1, Status: "waiting_approval", CheckpointVersion: 2, StateJSON: `{}`}
	if err := repo.EnsureCloudAgent(run); err != nil {
		t.Fatal(err)
	}
	// Seed only the accounting boundary: avoid allocating a 256 MiB fixture.
	if err := repo.db.Model(&model.AgentStorageUsage{}).Where("user_id = ?", "user").Update("stored_bytes", model.DefaultAgentHistoryMB<<20-1).Error; err != nil {
		t.Fatal(err)
	}
	start, results := make(chan struct{}), make(chan error, 2)
	for i, writer := range []*Repository{repo, other} {
		go func() {
			<-start
			results <- writer.SaveCloudAgentPiSession(&model.CloudAgentPiSession{RunID: fmt.Sprintf("session-%d", i), UserID: "user", SessionJSONL: "x"}, 0)
		}()
	}
	close(start)
	accepted := 0
	for range 2 {
		if err := <-results; err == nil {
			accepted++
		}
	}
	if accepted != 1 {
		t.Fatalf("quota race admitted %d snapshots", accepted)
	}
	if err := repo.MutateCloudAgent("user", "run", 1, func(current *model.CloudAgentExecution, _ *Repository) error {
		current.StateJSON = `{"larger":true}`
		return nil
	}); err == nil {
		t.Fatal("quota allowed checkpoint growth")
	}
	stored, err := repo.CloudAgent("user", "run")
	if err != nil || stored.Revision != 1 || stored.StateJSON != `{}` {
		t.Fatalf("partial checkpoint committed: %+v %v", stored, err)
	}
	if err := repo.MarkCloudAgentCancelled("user", "run", 1); err != nil {
		t.Fatalf("quota blocked cancellation: %v", err)
	}
	if err := repo.SaveCloudAgentPiSession(&model.CloudAgentPiSession{RunID: "independent", UserID: "other", SessionJSONL: "x"}, 0); err != nil {
		t.Fatalf("quota blocked other user: %v", err)
	}
}

func TestAgentStorageGlobalHotPoolRejectsWithoutReclaimableHistory(t *testing.T) {
	repo, _ := agentLifecycleRepositories(t, "sqlite")
	if err := repo.db.Create(&model.SystemSetting{Key: model.RuntimePolicySettingKey, ValueJSON: `{"resource":{"agentHistoryMB":1,"agentHistoryGlobalMB":1}}`}).Error; err != nil {
		t.Fatal(err)
	}
	if err := repo.db.Create(&model.AgentStorageUsage{UserID: "full", StoredBytes: model.DefaultAgentHistoryMB << 20, UpdatedAt: time.Now()}).Error; err != nil {
		t.Fatal(err)
	}
	if err := repo.db.Create(&model.AgentStorageUsage{UserID: "writer", StoredBytes: 0, UpdatedAt: time.Now()}).Error; err != nil {
		t.Fatal(err)
	}
	err := repo.SaveCloudAgentPiSession(&model.CloudAgentPiSession{RunID: "writer-run", UserID: "writer", SessionJSONL: "x"}, 0)
	var appErr *kernel.AppError
	if !errors.As(err, &appErr) || appErr.Code != kernel.CodeQuotaExceeded {
		t.Fatalf("global hot pool error = %v", err)
	}
	var sessionCount int64
	if err := repo.db.Model(&model.CloudAgentPiSession{}).Where("user_id = ?", "writer").Count(&sessionCount).Error; err != nil || sessionCount != 0 {
		t.Fatalf("global rejection committed session count=%d err=%v", sessionCount, err)
	}
}

func TestAgentStorageQuotaUsesLegacyAccountLimitOnlyForMissingPool(t *testing.T) {
	repo, _ := agentLifecycleRepositories(t, "sqlite")
	for _, test := range []struct {
		resource string
		wantMB   int64
	}{
		{`{"agentHistoryMB":50000}`, 50000},
		{`{"agentHistoryMB":256}`, model.DefaultAgentHistoryGlobalMB},
		{`{"agentHistoryMB":50000,"agentHistoryGlobalMB":70000}`, 70000},
	} {
		setting := model.SystemSetting{Key: model.RuntimePolicySettingKey, ValueJSON: `{"resource":` + test.resource + `}`}
		if err := repo.db.Save(&setting).Error; err != nil {
			t.Fatal(err)
		}
		got, err := repo.agentHistoryGlobalLimitBytes()
		if err != nil || got != test.wantMB<<20 {
			t.Fatalf("resource=%s global bytes=%d err=%v", test.resource, got, err)
		}
	}
}

func TestAgentFailedReservationDoesNotBlockContinuation(t *testing.T) {
	repo, _ := agentLifecycleRepositories(t, "sqlite")
	parent := &model.CloudAgentExecution{ID: "parent", UserID: "user", ConversationID: "parent", Status: "completed", Revision: 1, StateJSON: `{}`}
	if err := repo.EnsureCloudAgent(parent); err != nil {
		t.Fatal(err)
	}
	if err := repo.db.Model(&model.AgentStorageUsage{}).Where("user_id = ?", "user").Update("stored_bytes", model.DefaultAgentHistoryMB<<20).Error; err != nil {
		t.Fatal(err)
	}
	child := &model.Task{ID: "child", UserID: "user", Operation: "cloud_agent", Status: model.TaskStatusTextReplay, InputJSON: `{"cloudAgent":{"parentId":"parent"}}`}
	if err := repo.CreateTaskWithActiveLimit(child, 5); err != nil {
		t.Fatal(err)
	}
	if err := repo.EnsureCloudAgent(&model.CloudAgentExecution{ID: child.ID, UserID: "user", ParentID: "parent", Status: "running", StateJSON: `{}`}); err == nil {
		t.Fatal("initial checkpoint should exceed quota")
	}
	if err := repo.FailCloudAgentReservation("user", child.ID, "storage quota"); err != nil {
		t.Fatal(err)
	}
	// Reclaiming quota must permit a new child of the last successful parent.
	if err := repo.db.Model(&model.AgentStorageUsage{}).Where("user_id = ?", "user").Update("stored_bytes", 2).Error; err != nil {
		t.Fatal(err)
	}
	child.ID = "retry-child"
	if err := repo.CreateTaskWithActiveLimit(child, 5); err != nil {
		t.Fatalf("failed reservation retained conversation ownership: %v", err)
	}
}

func TestAgentAdminHistoryBranchCleanup(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			cleaner, writer := agentLifecycleRepositories(t, driver)
			scope := model.AgentProjectMemoryScope{UserID: "owner", OwnerKey: "owner", ProjectKind: "project", ProjectID: "film"}
			for _, row := range []any{
				&model.User{ID: "owner", Username: "owner"},
				&model.Project{ID: "film", UserID: "owner"},
			} {
				if err := writer.db.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			for _, branch := range []string{"single", "admin"} {
				run := &model.CloudAgentExecution{ID: branch + "-turn", ConversationID: branch, UserID: "owner", Status: "completed", StateJSON: "{}"}
				if err := writer.EnsureCloudAgent(run); err != nil {
					t.Fatal(err)
				}
				scope.BranchID = branch
				item, evidence := projectMemoryTestRows(scope, branch)
				evidence.RunID, evidence.EvidenceKind = run.ID, "observed"
				if err := writer.ApplyAgentProjectMemory(&item, &evidence, 0); err != nil {
					t.Fatal(err)
				}
			}
			scope.BranchID = ""
			formal, source := projectMemoryTestRows(scope, "formal")
			formal.State, formal.ConfirmedRevisionID, source.RunID = "active", source.ID, "admin-turn"
			if err := writer.ApplyAgentProjectMemory(&formal, &source, 0); err != nil {
				t.Fatal(err)
			}
			if _, err := cleaner.DeleteCloudAgentConversation("owner", "single"); err != nil {
				t.Fatal(err)
			}
			if err := cleaner.Transaction(func(tx *Repository) error {
				_, err := tx.ClearIdleAgentHistory("owner")
				return err
			}); err != nil {
				t.Fatal(err)
			}
			for _, id := range []string{"single", "admin", "formal"} {
				var heads, revisions, evidence int64
				if err := writer.db.Model(&model.AgentProjectMemory{}).Where("id = ?", id).Count(&heads).Error; err != nil {
					t.Fatal(err)
				}
				if err := writer.db.Model(&model.AgentProjectMemoryRevision{}).Where("memory_id = ?", id).Count(&revisions).Error; err != nil {
					t.Fatal(err)
				}
				if err := writer.db.Model(&model.AgentProjectMemoryRevision{}).Where("memory_id = ? AND evidence_json <> '' AND resource_id <> ''", id).Count(&evidence).Error; err != nil {
					t.Fatal(err)
				}
				t.Logf("%s remaining heads=%d revisions=%d evidence=%d", id, heads, revisions, evidence)
				want := int64(0)
				if id == "formal" {
					want = 1
				}
				if heads != want || revisions != want || evidence != want {
					t.Errorf("%s expected %d surviving rows of each type", id, want)
				}
			}
		})
	}
}

// Kept in a test to exercise the exact read-only diagnostic against both
// dialects. The cleanup path must never promote these candidates to a delete.
func countOrphanAgentBranches(t *testing.T, r *Repository, userID string) int64 {
	t.Helper()
	var count int64
	if err := r.db.Raw(`SELECT count(*) FROM agent_project_memories m
		WHERE m.user_id = ? AND m.branch_id <> '' AND NOT EXISTS (
			SELECT 1 FROM cloud_agent_executions e WHERE e.user_id = m.user_id
			AND COALESCE(NULLIF(e.conversation_id, ''), e.id) = m.branch_id)`, userID).Scan(&count).Error; err != nil {
		t.Fatal(err)
	}
	return count
}

func TestAgentAdminHistoryBranchBoundary(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			cleaner, writer := agentLifecycleRepositories(t, driver)
			const owner = "author"
			run := archiveTestRun(owner, "cold", "private", "completed")
			seedArchiveTestPayload(t, writer, run)
			if freed, err := writer.CompactCloudAgentRun(owner, run.ID); err != nil || freed == 0 {
				t.Fatalf("failed to build cold history: %d, %v", freed, err)
			}
			scope := model.AgentProjectMemoryScope{UserID: owner, OwnerKey: owner, ProjectKind: "project", ProjectID: "film", BranchID: "private"}
			for _, row := range []any{
				&model.User{ID: owner, Username: owner},
				&model.Project{ID: scope.ProjectID, UserID: owner},
				&model.Task{ID: "video-check", UserID: owner, AgentRunID: run.ID, Operation: "cloud_agent_project_vision", Status: model.TaskStatusQueued},
				&model.CloudAgentExecution{ID: "other-turn", ConversationID: run.ConversationID, UserID: "other", Status: "completed"},
				&model.CloudAgentExecution{ID: "legacy", UserID: owner, Status: "completed"},
			} {
				if err := writer.db.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			for _, id := range []string{"private", "legacy", "old-orphan", "other"} {
				selected := scope
				if id == "other" {
					selected.OwnerKey, selected.UserID = id, id
				} else {
					selected.BranchID = id
				}
				m, rev := projectMemoryTestRows(selected, id)
				if err := writer.db.Create(&m).Error; err != nil {
					t.Fatal(err)
				}
				if err := writer.db.Create(&rev).Error; err != nil {
					t.Fatal(err)
				}
			}
			if got := countOrphanAgentBranches(t, writer, owner); got != 1 {
				t.Fatalf("cold and legacy runs were classified as orphans: %d", got)
			}
			clear := func() (int64, error) {
				var freed int64
				err := cleaner.Transaction(func(tx *Repository) error {
					var err error
					freed, err = tx.ClearIdleAgentHistory(owner)
					return err
				})
				return freed, err
			}
			for _, status := range []model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning} {
				if err := writer.db.Model(&model.Task{}).Where("id = ?", "video-check").Update("status", status).Error; err != nil {
					t.Fatal(err)
				}
				var busy *kernel.AppError
				if _, err := clear(); !errors.As(err, &busy) || busy.Status != 409 {
					t.Fatalf("cleanup with linked %s task: %v", status, err)
				}
			}
			if err := writer.db.Model(&model.Task{}).Where("id = ?", "video-check").Update("status", model.TaskStatusSucceeded).Error; err != nil {
				t.Fatal(err)
			}
			aborted := errors.New("rollback after cleanup")
			if err := cleaner.Transaction(func(tx *Repository) error {
				if _, err := tx.ClearIdleAgentHistory(owner); err != nil {
					return err
				}
				return aborted
			}); !errors.Is(err, aborted) {
				t.Fatal(err)
			}
			if _, err := writer.AgentProjectMemoryRevision(scope, "private", "private-revision"); err != nil {
				t.Fatalf("rollback lost the private evidence: %v", err)
			}
			if _, err := writer.CloudAgent(owner, run.ID); err != nil {
				t.Fatalf("rollback lost cold history: %v", err)
			}
			for range 2 {
				if freed, err := clear(); err != nil || freed != 0 {
					t.Fatalf("cold history changed hot quota: %d %v", freed, err)
				}
			}
			var ids, revisions []string
			if err := writer.db.Model(&model.AgentProjectMemory{}).Order("id").Pluck("id", &ids).Error; err != nil {
				t.Fatal(err)
			}
			if err := writer.db.Model(&model.AgentProjectMemoryRevision{}).Order("memory_id").Pluck("memory_id", &revisions).Error; err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(ids, []string{"old-orphan", "other"}) || !slices.Equal(ids, revisions) || countOrphanAgentBranches(t, writer, owner) != 1 {
				t.Fatalf("unexpected survivors: %v, %v", ids, revisions)
			}
		})
	}
}

func TestAgentAdminHistoryBranchWriteRace(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			cleaner, writer := agentLifecycleRepositories(t, driver)
			scope := model.AgentProjectMemoryScope{UserID: "member", OwnerKey: "member", ProjectKind: "project", ProjectID: "film"}
			if err := writer.Create(&model.User{ID: scope.UserID, Username: scope.UserID}); err != nil {
				t.Fatal(err)
			}
			if err := writer.Create(&model.Project{ID: scope.ProjectID, UserID: scope.UserID}); err != nil {
				t.Fatal(err)
			}
			for _, first := range []string{"writer", "cleaner"} {
				scope.BranchID = first
				run := &model.CloudAgentExecution{ID: first, ConversationID: first, UserID: scope.UserID, Status: "completed", StateJSON: "{}"}
				if err := writer.EnsureCloudAgent(run); err != nil {
					t.Fatal(err)
				}
				item, rev := projectMemoryTestRows(scope, first)
				write := func(tx *Repository) error {
					return tx.ApplyAgentProjectMemory(&item, &rev, 0)
				}
				clear := func(tx *Repository) error {
					_, err := tx.ClearIdleAgentHistory(scope.UserID)
					return err
				}
				a, b, acquire, contend := writer, cleaner, write, clear
				if first == "cleaner" {
					a, b, acquire, contend = cleaner, writer, clear, write
				}
				started, second := make(chan struct{}), make(chan error, 1)
				err := a.Transaction(func(tx *Repository) error {
					if err := acquire(tx); err != nil {
						return err
					}
					go func() {
						second <- b.Transaction(func(other *Repository) error {
							close(started)
							return contend(other)
						})
					}()
					select {
					case <-started:
						return nil
					case <-time.After(5 * time.Second):
						return errors.New("concurrent transaction did not start")
					}
				})
				if err != nil {
					t.Fatalf("first %s transaction: %v", first, err)
				}
				err = <-second
				if first == "writer" && err != nil || first == "cleaner" && !errors.Is(err, gorm.ErrRecordNotFound) {
					t.Fatalf("after %s committed: %v", first, err)
				}
				if got := countOrphanAgentBranches(t, writer, scope.UserID); got != 0 {
					t.Fatalf("first %s left %d orphaned branch memories", first, got)
				}
				if err := write(writer); !errors.Is(err, gorm.ErrRecordNotFound) {
					t.Fatalf("late replay restored erased evidence: %v", err)
				}
				if used, err := writer.AgentStoredBytes(scope.UserID); err != nil || used != 0 {
					t.Fatalf("wrong storage after race: %d %v", used, err)
				}
			}
		})
	}
}

func TestAgentHistoryCleanupSerializesWithContinuation(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			cleaner, writer := agentLifecycleRepositories(t, driver)
			if err := cleaner.Create(&model.User{ID: "user", Username: "user"}); err != nil {
				t.Fatal(err)
			}
			if err := writer.CreateTaskWithActiveLimit(&model.Task{ID: "parent", UserID: "user", Operation: "cloud_agent", Status: model.TaskStatusTextReplay}, 5); err != nil {
				t.Fatal(err)
			}
			if err := writer.EnsureCloudAgent(&model.CloudAgentExecution{ID: "parent", UserID: "user", Status: "completed", StateJSON: `{}`}); err != nil {
				t.Fatal(err)
			}
			start, admitted := make(chan struct{}), make(chan error, 1)
			go func() {
				<-start
				admitted <- writer.CreateTaskWithActiveLimit(&model.Task{ID: "child", UserID: "user", Operation: "cloud_agent", Status: model.TaskStatusTextReplay, InputJSON: `{"cloudAgent":{"parentId":"parent"}}`}, 5)
			}()
			close(start)
			cleanupErr := cleaner.Transaction(func(tx *Repository) error {
				_, err := tx.ClearIdleAgentHistory("user")
				return err
			})
			admissionErr := <-admitted
			if cleanupErr == nil {
				if !errors.Is(admissionErr, gorm.ErrRecordNotFound) {
					t.Fatalf("child admission after cleanup: %v", admissionErr)
				}
			} else {
				var busy *kernel.AppError
				if admissionErr != nil || !errors.As(cleanupErr, &busy) || busy.Status != 409 {
					t.Fatalf("cleanup=%v, admission=%v", cleanupErr, admissionErr)
				}
			}
		})
	}
}
