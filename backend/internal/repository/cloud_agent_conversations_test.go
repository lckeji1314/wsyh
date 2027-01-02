package repository

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"yingce/backend/internal/model"
)

func TestCloudAgentConversationBatchedRecoveryControls(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			repo, _ := agentLifecycleRepositories(t, driver)
			var ids []string
			for i := 0; i < 4; i++ {
				id := fmt.Sprintf("control-%d", i)
				ids = append(ids, id)
				run := model.CloudAgentExecution{ID: id, UserID: "owner", Status: "running", Revision: 3, CheckpointVersion: 2,
					ConversationID: "c", EventCount: 45, MessageCount: 1, StateJSON: "private"}
				task := model.Task{ID: id, UserID: run.UserID, Operation: "cloud_agent", InputJSON: "large", Status: model.TaskStatusTextReplay}
				if err := repo.db.Create(&task).Error; err != nil {
					t.Fatal(err)
				}
				if err := repo.db.Create(&run).Error; err != nil {
					t.Fatal(err)
				}
				var events []model.CloudAgentEventRecord
				for j := 1; j <= run.EventCount; j++ {
					events = append(events, model.CloudAgentEventRecord{RunID: id, Sequence: j, UserID: run.UserID, EventJSON: "{}"})
				}
				if err := repo.db.Create(&events).Error; err != nil {
					t.Fatal(err)
				}
				if err := repo.db.Create(&model.CloudAgentMessageRecord{RunID: id, UserID: run.UserID, Kind: "canonical", Sequence: 1, MessageJSON: "{}"}).Error; err != nil {
					t.Fatal(err)
				}
			}
			if won, err := repo.ClaimCloudAgentRunner("owner", ids[1], "live-owner", time.Minute); err != nil || !won {
				t.Fatalf("claim: %t %v", won, err)
			}
			queries := 0
			if err := repo.db.Callback().Query().After("gorm:query").Register("agent:count_scan_reads", func(*gorm.DB) { queries++ }); err != nil {
				t.Fatal(err)
			}
			defer repo.db.Callback().Query().Remove("agent:count_scan_reads")
			controls, err := repo.ActiveCloudAgentControlsAfter("", 50)
			if err != nil || len(controls) != 3 || queries != 1 {
				t.Fatalf("controls=%d queries=%d err=%v", len(controls), queries, err)
			}
			for _, row := range controls {
				if row.ID == ids[1] || row.StateJSON != "" || row.Journal != nil || row.Transcript != nil {
					t.Fatalf("control scan leaked ownership or large fields: %+v", row)
				}
			}
			if _, err := repo.CloudAgentControl("other", ids[1]); !errors.Is(err, gorm.ErrRecordNotFound) {
				t.Fatalf("cross-user control: %v", err)
			}
			queries = 0
			full, err := repo.ActiveCloudAgentsAfter("", 50)
			if err != nil || len(full) != 4 || queries != 3 {
				t.Fatalf("full runs=%d queries=%d err=%v", len(full), queries, err)
			}
			for _, row := range full {
				if len(row.Journal) != CloudAgentJournalWindow || row.Journal[0].Sequence != 6 || len(row.Transcript) != 1 || row.Transcript[0].RunID != row.ID {
					t.Fatalf("invalid batch hydration for %s", row.ID)
				}
			}
			rows, err := repo.CloudAgentViewRows("owner", "c", ids)
			if err != nil || len(rows) != 4 {
				t.Fatalf("history page: %v", err)
			}
			if _, err := repo.CloudAgentViewRows("owner", "another", ids); !errors.Is(err, gorm.ErrRecordNotFound) {
				t.Fatalf("cross-conversation hydration: %v", err)
			}
			count := 0
			if err := repo.VisitRecentCloudAgentEvents("owner", 4, func(record model.CloudAgentEventRecord) error {
				if record.RunID != ids[count/45] || record.Sequence != count%45+1 {
					t.Fatalf("wrong cursor order at %d", count)
				}
				count++
				return nil
			}); err != nil || count != 180 {
				t.Fatalf("visited=%d err=%v", count, err)
			}
		})
	}
}

func TestCloudAgentConversationAdmissionAcrossConnections(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		for _, billed := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/billed=%t", driver, billed), func(t *testing.T) {
				config := &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)}
				var dialector gorm.Dialector = sqlite.Open(filepath.Join(t.TempDir(), "conversation.db") + "?_journal_mode=WAL&_busy_timeout=5000")
				if driver == "postgres" {
					dsn := os.Getenv("CANVAS_TEST_POSTGRES_DSN")
					if dsn == "" {
						t.Skip("set CANVAS_TEST_POSTGRES_DSN to an isolated test database")
					}
					admin, err := gorm.Open(postgres.Open(dsn), config)
					if err != nil {
						t.Fatal(err)
					}
					schema := fmt.Sprintf("agent_conversation_%d", time.Now().UnixNano())
					if err := admin.Exec("CREATE SCHEMA " + schema).Error; err != nil {
						t.Fatal(err)
					}
					t.Cleanup(func() {
						if err := admin.Exec("DROP SCHEMA " + schema + " CASCADE").Error; err != nil {
							t.Error(err)
						}
						conn, _ := admin.DB()
						_ = conn.Close()
					})
					parsed, err := url.Parse(dsn)
					if err != nil {
						t.Fatal(err)
					}
					query := parsed.Query()
					query.Set("search_path", schema)
					parsed.RawQuery = query.Encode()
					dialector = postgres.Open(parsed.String())
				}
				open := func() *Repository {
					db, err := gorm.Open(dialector, config)
					if err != nil {
						t.Fatal(err)
					}
					conn, err := db.DB()
					if err != nil {
						t.Fatal(err)
					}
					t.Cleanup(func() { _ = conn.Close() })
					return New(db)
				}
				a, b := open(), open()
				testCloudAgentConversationAdmission(t, a, b, billed)
			})
		}
	}
}

func testCloudAgentConversationAdmission(t *testing.T, a, b *Repository, billed bool) {
	t.Helper()
	if err := a.db.AutoMigrate(&model.Task{}, &model.TaskResourceReference{}, &model.CloudAgentExecution{}, &model.CanvasProject{}, &model.CreditAccount{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}); err != nil {
		t.Fatal(err)
	}
	for _, item := range []any{
		&model.CloudAgentExecution{ID: "parent", UserID: "user", ConversationID: "parent", Status: "completed", Revision: 7},
		&model.CanvasProject{ID: "canvas-a", UserID: "user"},
		&model.CanvasProject{ID: "canvas-b", UserID: "user"},
		&model.CreditAccount{UserID: "user", AvailableMicrocredits: 1000},
	} {
		if err := a.db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	input, _ := json.Marshal(map[string]any{"cloudAgent": map[string]string{"parentId": "parent"}})
	start := make(chan struct{})
	results := make(chan error, 2)
	var wg sync.WaitGroup
	for i, repo := range []*Repository{a, b} {
		wg.Add(1)
		go func(i int, repo *Repository) {
			defer wg.Done()
			<-start
			task := &model.Task{ID: fmt.Sprintf("child-%d", i), UserID: "user", ProjectID: fmt.Sprintf("canvas-%c", 'a'+i), Operation: "cloud_agent", Status: model.TaskStatusTextReplay, InputJSON: string(input)}
			if billed {
				results <- repo.CreateTaskWithCreditReservation(task, &model.BillingOrder{ID: "order-" + task.ID, UserID: "user", TaskID: task.ID, AmountMicrocredits: 100, BillingMode: "fixed_request"}, 100)
			} else {
				results <- repo.CreateTaskWithActiveLimit(task, 100)
			}
		}(i, repo)
	}
	close(start)
	wg.Wait()
	close(results)
	accepted, stale := 0, 0
	for err := range results {
		switch {
		case err == nil:
			accepted++
		case errors.Is(err, ErrCloudAgentStaleParent):
			stale++
		default:
			t.Fatalf("unexpected admission result: %v", err)
		}
	}
	if accepted != 1 || stale != 1 {
		t.Fatalf("same parent branched across canvases: accepted=%d stale=%d", accepted, stale)
	}
	var tasks, orders int64
	if err := a.db.Model(&model.Task{}).Count(&tasks).Error; err != nil || tasks != 1 {
		t.Fatalf("task count=%d %v", tasks, err)
	}
	if err := a.db.Model(&model.BillingOrder{}).Count(&orders).Error; err != nil {
		t.Fatal(err)
	}
	account, err := b.CreditAccount("user")
	if err != nil {
		t.Fatal(err)
	}
	expectedReserve := int64(0)
	if billed {
		expectedReserve = 100
	}
	if orders != expectedReserve/100 || account.AvailableMicrocredits != 1000-expectedReserve || account.ReservedMicrocredits != expectedReserve {
		t.Fatalf("duplicate reservation: orders=%d account=%+v", orders, account)
	}
	var parent model.CloudAgentExecution
	if err := a.db.First(&parent, "id = ?", "parent").Error; err != nil || parent.Revision != 7 {
		t.Fatalf("admission changed parent checkpoint: %+v %v", parent, err)
	}
}

func TestCloudAgentConversationBranchRechecksBeforeReservation(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			a, b := agentLifecycleRepositories(t, driver)
			for _, row := range []any{
				&model.CanvasProject{ID: "c", UserID: "u", ProjectID: "project"},
				&model.CloudAgentExecution{ID: "chosen", UserID: "u", ConversationID: "chosen", CanvasID: "c", Status: "completed", Revision: 5},
				&model.CloudAgentExecution{ID: "later", UserID: "u", ConversationID: "chosen", CanvasID: "c", Status: "completed", Revision: 8},
				&model.CreditAccount{UserID: "u", AvailableMicrocredits: 500},
			} {
				if err := a.db.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			request := func(revision int, project string) *model.Task {
				input, _ := json.Marshal(map[string]any{"cloudAgent": map[string]any{
					"branchCanvasProjectId": project,
					"request": map[string]any{"branchId": "branch", "memoryScope": "private",
						"branchFrom": map[string]any{"runId": "chosen", "revision": revision}},
				}})
				return &model.Task{ID: "branch", UserID: "u", ProjectID: "c", Operation: "cloud_agent", Status: model.TaskStatusTextReplay, InputJSON: string(input)}
			}
			stale := request(5, "project")
			if err := b.db.Model(&model.CloudAgentExecution{}).Where("id = ?", "chosen").Update("revision", 6).Error; err != nil {
				t.Fatal(err)
			}
			order := &model.BillingOrder{ID: "order", UserID: "u", TaskID: stale.ID, BillingMode: "fixed_request", AmountMicrocredits: 100}
			if err := a.CreateTaskWithCreditReservation(stale, order, 100); !errors.Is(err, ErrCloudAgentBranchSource) {
				t.Fatalf("stale source accepted: %v", err)
			}
			if err := b.db.Model(&model.CanvasProject{}).Where("id = ?", "c").Update("project_id", "moved").Error; err != nil {
				t.Fatal(err)
			}
			if err := a.CreateTaskWithActiveLimit(request(6, "project"), 100); !errors.Is(err, ErrCloudAgentBranchScope) {
				t.Fatalf("rebound canvas accepted: %v", err)
			}
			account, err := b.CreditAccount("u")
			if err != nil || account.AvailableMicrocredits != 500 || account.ReservedMicrocredits != 0 {
				t.Fatalf("invalid branch reserved credits: %+v %v", account, err)
			}
			if err := a.CreateTaskWithActiveLimit(request(6, "moved"), 100); err != nil {
				t.Fatalf("historical branch refused: %v", err)
			}
			if revision, err := b.CloudAgentRevision("u", "chosen"); err != nil || revision != 6 {
				t.Fatalf("source changed during admission: %d %v", revision, err)
			}
		})
	}
}
