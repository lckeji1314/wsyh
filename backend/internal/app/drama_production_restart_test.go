package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/repository"
)

// 本测试只替换供应商。保留系统渠道解析、费用预留、派发凭证、租约、
// 公共任务执行、结算与短剧业务回写。重开连接时不复用上一次的 Service。
type dramaRestartFixture struct {
	db *gorm.DB
	s  *Service
}

func (f *dramaRestartFixture) restart(t *testing.T) {
	t.Helper()
	pool, err := f.db.DB()
	if err != nil {
		t.Fatal(err)
	}
	if err := pool.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := gorm.Open(f.db.Dialector, &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	reopened, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = reopened.Close() })
	dir := f.s.dataDir
	f.db = db
	f.s = &Service{repo: repository.New(db), dataDir: dir, disablePiRuntime: true}
	f.configure(t)
}

func (f *dramaRestartFixture) configure(t *testing.T) {
	t.Helper()
	f.s.coordinator = platform.NewCoordinatorWithRedis(nil, t.Name())
	f.s.activeCancels = make(map[string]context.CancelFunc)
	f.s.platform = platform.New(f.s.repo, f.s.coordinator, platformHost{svc: f.s})
}

func newDramaRestartFixture(t *testing.T, postgres bool, upstream string) *dramaRestartFixture {
	t.Helper()
	allowLoopbackProviderTest(t)
	var db *gorm.DB
	if postgres {
		// 只有显式设置 CANVAS_TEST_POSTGRES_DSN 才会在测试库中新建独立 schema。
		_, db = newProjectNameConflictPostgresService(t)
	} else {
		path := filepath.Join(t.TempDir(), "drama.db") + "?_journal_mode=WAL&_busy_timeout=5000&_txlock=immediate"
		var err error
		db, err = gorm.Open(sqlite.Open(path), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
		if err != nil {
			t.Fatal(err)
		}
	}
	s, db, _, _ := creationTestServiceOnDatabase(t, db)
	s.dataDir = channelTestDataDir(t)
	f := &dramaRestartFixture{db: db, s: s}
	f.configure(t)
	if err := s.EnsureDefaultUserGroup(); err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdateFeatureAvailability(&model.User{ID: "admin", Role: model.UserRoleAdmin}, FeatureAvailability{CreditsEnabled: true, TaskCenterEnabled: true}); err != nil {
		t.Fatal(err)
	}
	key, err := s.encryptSettingSecret(newID())
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": upstream, "api_key": key}).Error; err != nil {
		t.Fatal(err)
	}
	return f
}

func (f *dramaRestartFixture) submit(t *testing.T, user, name string) model.DramaJob {
	t.Helper()
	project := model.Project{ID: newID(), UserID: user, Name: name, Type: "short-drama", Status: model.ProjectStatusActive, Revision: 1}
	choice := DramaModelChoice{ChannelID: "channel", ModelKey: "text-test"}
	settings := DramaSettings{MediaMode: DramaMediaManual, Models: DramaModels{Text: choice}}
	row := model.DramaProduction{ProjectID: project.ID, UserID: user, Status: model.DramaStatusRunning,
		Stage: model.DramaStageBible, SettingsJSON: encodeDramaSettings(settings), Revision: 1, BudgetMicrocredits: 100}
	if err := f.s.repo.CreateDramaProject(&project, nil, &row); err != nil {
		t.Fatal(err)
	}
	job := model.DramaJob{ID: newID(), ProjectID: project.ID, Kind: model.DramaJobBible, Status: model.DramaJobQueued}
	if err := f.s.repo.CreateDramaJobs([]model.DramaJob{job}); err != nil {
		t.Fatal(err)
	}
	run := dramaRun{s: f.s, project: &project, production: &row, settings: settings}
	task, err := run.createTaskWith(&job, choice, "text", "text", user, map[string]any{
		"metadata": run.metadata(&job), "textOptions": map[string]any{"stream": false},
	})
	if err != nil || task == nil || task.ID != job.TaskID || task.BillingOrderID == "" {
		t.Fatalf("missing task or billing reservation: job=%s err=%v", job.ID, err)
	}
	order, err := f.s.repo.BillingOrder(task.BillingOrderID)
	if err != nil || order.Status != model.BillingStatusReserved || order.UserID != user || order.ReservedAmountMicrocredits != 100 {
		t.Fatalf("reservation: %+v, err=%v", order, err)
	}
	return job
}

func (f *dramaRestartFixture) claim(t *testing.T) *model.Task {
	t.Helper()
	task, err := f.s.repo.ClaimNextTask(newID(), time.Minute)
	if err != nil || task == nil {
		t.Fatalf("claim task: %v", err)
	}
	return task
}

// 使用真实租约，推进数据库中的过期时刻以便测试无需休眠。
func (f *dramaRestartFixture) expire(t *testing.T, count int64) {
	t.Helper()
	res := f.db.Model(&model.Task{}).Where("status = ?", model.TaskStatusRunning).
		UpdateColumn("lease_expires_at", time.Now().Add(-time.Minute))
	if res.Error != nil || res.RowsAffected != count {
		t.Fatalf("expected %d interrupted tasks, got %d: %v", count, res.RowsAffected, res.Error)
	}
}

func TestDramaProductionWorkerRestart(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			var submissions atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				submissions.Add(1)
				var payload struct {
					Messages []struct{ Content string }
				}
				if req.Method != http.MethodPost || !strings.HasSuffix(req.URL.Path, "/chat/completions") ||
					json.NewDecoder(req.Body).Decode(&payload) != nil || len(payload.Messages) == 0 {
					t.Errorf("unexpected model call: %s %s", req.Method, req.URL.Path)
					http.Error(w, "unexpected request", http.StatusBadRequest)
					return
				}
				user := payload.Messages[len(payload.Messages)-1].Content
				if user != "user" && user != "other" {
					t.Errorf("unexpected user prompt: %q", user)
					http.Error(w, "unexpected prompt", http.StatusBadRequest)
					return
				}
				bible := fmt.Sprintf("{\"logline\":\"%s\",\"characters\":[{\"name\":\"林岚\",\"appearance\":\"黑色风衣\"}],\"props\":[],\"scenes\":[]}", user)
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprintf(w, "{\"choices\":[{\"message\":{\"content\":%q}}],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":3}}", bible)
			}))
			defer server.Close()
			f := newDramaRestartFixture(t, driver == "postgres", server.URL)
			if err := f.db.Create(&model.User{ID: "other", Username: "other", Role: model.UserRoleUser, Status: model.UserStatusActive}).Error; err != nil {
				t.Fatal(err)
			}
			if err := f.db.Create(&model.CreditAccount{UserID: "other", AvailableMicrocredits: 10000}).Error; err != nil {
				t.Fatal(err)
			}
			cancelled := f.submit(t, "user", "待取消")
			if _, err := f.s.CancelDramaJob("user", cancelled.ProjectID, cancelled.ID); err != nil {
				t.Fatal(err)
			}
			jobs := map[string]model.DramaJob{"user": f.submit(t, "user", "同名作品"), "other": f.submit(t, "other", "同名作品")}
			for _, job := range jobs {
				// 已绑定的任务可以完成，暂停后不得继续购买下游工序。
				if err := f.s.repo.UpdateDramaProduction(job.ProjectID, map[string]any{"status": model.DramaStatusPaused}); err != nil {
					t.Fatal(err)
				}
			}
			owners := map[string]string{}
			for range jobs {
				task := f.claim(t)
				owners[task.ID] = task.LeaseOwner
			}
			f.restart(t)
			if task, err := f.s.repo.ClaimNextTask(newID(), time.Minute); err != nil || task != nil {
				t.Fatalf("unexpired lease stolen: %+v, %v", task, err)
			}
			f.expire(t, 2)
			batch := []*model.Task{f.claim(t), f.claim(t)}
			results := make(chan error, len(batch))
			for _, task := range batch {
				if task.ID != jobs[task.UserID].TaskID || owners[task.ID] == "" || owners[task.ID] == task.LeaseOwner || task.Attempts != 2 {
					t.Fatalf("reclaimed wrong task or reused lease: %s", task.ID)
				}
				go func() { results <- f.s.taskWorker().processClaimedTask(task, nil) }()
			}
			for range batch {
				if err := <-results; err != nil {
					t.Errorf("worker: %v", err)
				}
			}
			if t.Failed() {
				return
			}
			// 第二次重启位于上游已付费、任务成功但短剧调度还没消费结果的窗口。
			f.restart(t)
			for user, job := range jobs {
				runDramaTicks(t, f.s, job.ProjectID, 3)
				saved, err := f.s.repo.DramaJob(job.ProjectID, job.ID)
				if err != nil || saved.Status != model.DramaJobSucceeded || saved.TaskID != job.TaskID || !dramaAttemptRecorded(saved, job.TaskID) {
					t.Fatalf("missing original receipt: %+v, %v", saved, err)
				}
				p, err := f.s.repo.DramaProduction(job.ProjectID)
				if err != nil || p.Status != model.DramaStatusPaused || p.Stage != model.DramaStageProduce || parseDramaBibleMeta(p.BibleJSON).Logline != user {
					t.Fatalf("lost or foreign project result: %+v, %v", p, err)
				}
				task, err := f.s.repo.TaskForUser(user, job.TaskID)
				if err != nil || task.Status != model.TaskStatusSucceeded {
					t.Fatalf("unfinished original task %s: %v", job.TaskID, err)
				}
				order, err := f.s.repo.BillingOrder(task.BillingOrderID)
				if err != nil || order.Status != model.BillingStatusSettled || order.ActualAmountMicrocredits != 100 || order.TaskID != task.ID {
					t.Fatalf("settlement: %+v, err=%v", order, err)
				}
				account, err := f.s.repo.CreditAccount(user)
				if err != nil || account.AvailableMicrocredits != 9900 || account.ReservedMicrocredits != 0 {
					t.Fatalf("unexpected wallet balance for %s: %+v, err=%v", user, account, err)
				}
			}
			cancelTask, err := f.s.repo.Task(cancelled.TaskID)
			if err != nil || cancelTask.Status != model.TaskStatusCancelled {
				t.Fatalf("cancelled task resumed: %+v, %v", cancelTask, err)
			}
			refund, err := f.s.repo.BillingOrder(cancelTask.BillingOrderID)
			if err != nil || refund.Status != model.BillingStatusRefunded {
				t.Fatalf("missing cancellation refund: %+v, %v", refund, err)
			}
			var orders, tasks int64
			if err := f.db.Model(&model.BillingOrder{}).Count(&orders).Error; err != nil {
				t.Fatal(err)
			}
			if err := f.db.Model(&model.Task{}).Count(&tasks).Error; err != nil {
				t.Fatal(err)
			}
			if orders != 3 || tasks != 3 || submissions.Load() != 2 {
				t.Fatalf("expected two settled + one cancelled: orders=%d tasks=%d calls=%d", orders, tasks, submissions.Load())
			}
			t.Logf("2 restarts, 2 users, %d HTTP submissions, 2 settlements, 1 cancellation refunded", submissions.Load())
		})
	}
}

func TestDramaProductionUnknownReceiptStopsAtRestart(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		calls.Add(1)
		http.Error(w, "duplicate", http.StatusConflict)
	}))
	defer server.Close()
	f := newDramaRestartFixture(t, false, server.URL)
	job := f.submit(t, "user", "无回执")
	task := f.claim(t)
	attempt, err := f.s.beginTaskRouteAttempt(task)
	if err != nil || attempt == nil {
		t.Fatalf("missing prepared route: %v", err)
	}
	if err := f.s.markRouteAttemptDispatching(attempt); err != nil {
		t.Fatal(err)
	}
	// 已持久化提交开始标志，没有供应商任务号。不能把未知结果当作从未发出。
	f.restart(t)
	f.expire(t, 1)
	reclaimed := f.claim(t)
	if err := f.s.taskWorker().processClaimedTask(reclaimed, nil); !isRouteDispatchUncertain(err) {
		t.Fatalf("expected dispatch reconciliation, got %v", err)
	}
	runDramaTicks(t, f.s, job.ProjectID, 3)
	order, err := f.s.repo.BillingOrder(task.BillingOrderID)
	if err != nil || order.Status != model.BillingStatusUncertain {
		t.Fatalf("ambiguous order auto-settled or released: %+v, %v", order, err)
	}
	var tasks int64
	if err := f.db.Model(&model.Task{}).Where("project_id = ?", job.ProjectID).Count(&tasks).Error; err != nil || tasks != 1 || calls.Load() != 0 {
		t.Fatalf("uncertain receipt triggered new work: tasks=%d calls=%d err=%v", tasks, calls.Load(), err)
	}
}
