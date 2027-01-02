package repository

import (
	"testing"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func newDramaBillingRepository(t *testing.T) (*Repository, *gorm.DB) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.CreditAccount{}, &model.BillingOrder{}, &model.ApiCallLog{}, &model.CreditLedgerEntry{}, &model.Task{}, &model.CanvasProject{}); err != nil {
		t.Fatal(err)
	}
	return &Repository{db: db}, db
}

func seedDramaBillingTask(t *testing.T, db *gorm.DB, userID, projectID, taskID string, order model.BillingOrder, owner ...string) {
	t.Helper()
	order.ID, order.UserID, order.TaskID = "order-"+taskID, userID, taskID
	if order.IdempotencyKey == "" {
		order.IdempotencyKey = "task:" + taskID
	}
	if order.MultiplierBasisPoints == 0 {
		order.MultiplierBasisPoints = 10_000
	}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	task := model.Task{ID: taskID, UserID: userID, ProjectID: projectID, Type: "canvas_text", Status: model.TaskStatusRunning, BillingOrderID: order.ID, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if len(owner) > 0 {
		task.DramaBillingProjectID = &owner[0]
	}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
}

func dramaTotalsFor(t *testing.T, repo *Repository, userID string, projectIDs ...string) map[string]DramaBillingTotals {
	t.Helper()
	totals, err := repo.DramaBillingTotals(userID, projectIDs)
	if err != nil {
		t.Fatal(err)
	}
	return totals
}

// 作品花费按订单当前状态计：冻结 1.0 → Token 结算实收 0.6 → 只计 0.6；整笔退回计 0；未结算计冻结额。
func TestDramaBillingTotalsUseSettledActualAndSeparateHolds(t *testing.T) {
	repo, db := newDramaBillingRepository(t)
	const user, drama = "user-1", "drama-1"
	if err := db.Create(&model.CreditAccount{UserID: user, ReservedMicrocredits: 2_500_000}).Error; err != nil {
		t.Fatal(err)
	}
	seedDramaBillingTask(t, db, user, drama, "settle", model.BillingOrder{
		Capability: "text", BillingMode: "token", AmountMicrocredits: 1_000_000, ReservedAmountMicrocredits: 1_000_000,
		OutputTokenPriceMicrocredits: 1_000_000, Status: model.BillingStatusRunning,
	})
	if got := dramaTotalsFor(t, repo, user, drama)[drama]; got.ChargedMicrocredits() != 0 || got.HeldMicrocredits() != 1_000_000 {
		t.Fatalf("running order must be held, not charged: %+v", got)
	}
	if err := db.Create(&model.ApiCallLog{ID: "log-settle", BillingOrderID: "order-settle", Status: model.ApiCallStatusSucceeded, UsageAvailable: true, OutputTokens: 600_000}).Error; err != nil {
		t.Fatal(err)
	}
	if err := repo.SettleBillingOrder("order-settle", ""); err != nil {
		t.Fatalf("SettleBillingOrder() error = %v", err)
	}
	if got := dramaTotalsFor(t, repo, user, drama)[drama]; got != (DramaBillingTotals{PipelineChargedMicrocredits: 600_000}) {
		t.Fatalf("settled order counts the actual amount after the difference refund: %+v", got)
	}

	seedDramaBillingTask(t, db, user, drama, "refund", model.BillingOrder{Capability: "image", BillingMode: "fixed_request", AmountMicrocredits: 500_000, ReservedAmountMicrocredits: 500_000, Status: model.BillingStatusReserved})
	if err := repo.RefundBillingOrder("order-refund", "上游失败"); err != nil {
		t.Fatalf("RefundBillingOrder() error = %v", err)
	}
	if got := dramaTotalsFor(t, repo, user, drama)[drama]; got != (DramaBillingTotals{PipelineChargedMicrocredits: 600_000}) {
		t.Fatalf("refunded order must not count: %+v", got)
	}

	seedDramaBillingTask(t, db, user, drama, "reserved", model.BillingOrder{Capability: "video", BillingMode: "per_second", AmountMicrocredits: 1_000_000, ReservedAmountMicrocredits: 1_000_000, Status: model.BillingStatusReserved})
	if got := dramaTotalsFor(t, repo, user, drama)[drama]; got.PipelineChargedMicrocredits != 600_000 || got.PipelineHeldMicrocredits != 1_000_000 {
		t.Fatalf("reserved order is held at the reservation amount: %+v", got)
	}
}

func TestDramaBillingTotalsGroupPipelineAndCanvasPerProject(t *testing.T) {
	repo, db := newDramaBillingRepository(t)
	const user = "user-1"
	for _, canvas := range []model.CanvasProject{
		{ID: "canvas-1", UserID: user, ProjectID: "drama-1", Title: "精修", PayloadJSON: "{}"},
		{ID: "canvas-other-user", UserID: "user-2", ProjectID: "drama-1", Title: "他人", PayloadJSON: "{}"},
	} {
		if err := db.Create(&canvas).Error; err != nil {
			t.Fatal(err)
		}
	}
	seedDramaBillingTask(t, db, user, "drama-1", "pipeline-settled", model.BillingOrder{AmountMicrocredits: 300_000, ActualAmountMicrocredits: 250_000, RefundedAmountMicrocredits: 50_000, Status: model.BillingStatusSettled})
	seedDramaBillingTask(t, db, user, "canvas-1", "canvas-settled", model.BillingOrder{AmountMicrocredits: 300_000, ActualAmountMicrocredits: 200_000, Status: model.BillingStatusSettled})
	seedDramaBillingTask(t, db, user, "canvas-1", "canvas-uncertain", model.BillingOrder{AmountMicrocredits: 100_000, Status: model.BillingStatusUncertain})
	seedDramaBillingTask(t, db, user, "drama-2", "second-drama", model.BillingOrder{AmountMicrocredits: 80_000, Status: model.BillingStatusRunning})
	// 其他用户的任务即使 project_id 相同也不计入。
	seedDramaBillingTask(t, db, "user-2", "drama-1", "other-user", model.BillingOrder{AmountMicrocredits: 999_000, ActualAmountMicrocredits: 999_000, Status: model.BillingStatusSettled})
	seedDramaBillingTask(t, db, "user-2", "canvas-other-user", "other-user-canvas", model.BillingOrder{AmountMicrocredits: 999_000, Status: model.BillingStatusReserved})

	totals := dramaTotalsFor(t, repo, user, "drama-1", "drama-2", "drama-empty")
	if got := totals["drama-1"]; got != (DramaBillingTotals{PipelineChargedMicrocredits: 250_000, CanvasChargedMicrocredits: 200_000, CanvasHeldMicrocredits: 100_000}) {
		t.Fatalf("drama-1 totals = %+v", got)
	}
	if got := totals["drama-1"]; got.ChargedMicrocredits() != 450_000 || got.HeldMicrocredits() != 100_000 {
		t.Fatalf("drama-1 sums = charged %d held %d", got.ChargedMicrocredits(), got.HeldMicrocredits())
	}
	if got := totals["drama-2"]; got != (DramaBillingTotals{PipelineHeldMicrocredits: 80_000}) {
		t.Fatalf("drama-2 totals = %+v", got)
	}
	if got, ok := totals["drama-empty"]; ok && got != (DramaBillingTotals{}) {
		t.Fatalf("project without orders = %+v", got)
	}
	if empty := dramaTotalsFor(t, repo, user); len(empty) != 0 {
		t.Fatalf("no project IDs must not query: %+v", empty)
	}
}

func TestDramaBillingCanvasReassignmentPreservesOriginalOwner(t *testing.T) {
	repo, db := newDramaBillingRepository(t)
	const user, canvasID, first, second = "author", "canvas", "first-drama", "second-drama"
	canvas := model.CanvasProject{ID: canvasID, UserID: user, Title: "精修", PayloadJSON: "{}"}
	if err := db.Create(&canvas).Error; err != nil {
		t.Fatal(err)
	}
	bind := func(project string) {
		t.Helper()
		if err := repo.AssignCanvasToProject(user, canvasID, project); err != nil {
			t.Fatal(err)
		}
	}
	add := func(userID, id, original string, amount, cap int64) {
		t.Helper()
		seedDramaBillingTask(t, db, userID, canvasID, id, model.BillingOrder{
			Capability: "text", BillingMode: "fixed_request", Status: model.BillingStatusReserved,
			AmountMicrocredits: amount, ReservedAmountMicrocredits: amount, ChargeLimitSet: true, ChargeLimitMicrocredits: cap,
		}, original)
	}
	// 空字符串是创建时确定未关联，NULL 表示历史上没有可靠归属快照。
	add(user, "unlinked", "", 40, 40)
	bind(first)
	add(user, "first-request", first, 10, 25)
	add("another", "foreign-request", first, 100, 100)
	bind(second)
	add(user, "second-request", second, 20, 20)
	seedDramaBillingTask(t, db, user, canvasID, "legacy", model.BillingOrder{
		Capability: "text", Status: model.BillingStatusSettled, AmountMicrocredits: 8, ActualAmountMicrocredits: 7,
	})
	check := func(legacy int64) {
		t.Helper()
		totals := dramaTotalsFor(t, repo, user, first, second)
		if totals[first] != (DramaBillingTotals{CanvasHeldMicrocredits: 10}) ||
			totals[second] != (DramaBillingTotals{CanvasHeldMicrocredits: 20, CanvasChargedMicrocredits: 7 * legacy}) {
			t.Fatalf("reassignment moved frozen charges or billed unlinked work: %+v", totals)
		}
		for _, want := range []struct {
			project                string
			committed, legacyCount int64
		}{{first, 25, 0}, {second, 20 + 7*legacy, legacy}} {
			usage, err := repo.DramaApprovalUsage(user, want.project, "", "")
			if err != nil || usage.ProjectMicrocredits != want.committed {
				t.Fatalf("budget usage for %s: %+v err=%v", want.project, usage, err)
			}
			rows, err := repo.DramaCostRows(user, want.project)
			if err != nil || len(rows) != 1 || rows[0].Source != "canvas" || rows[0].LegacyCanvasCount != want.legacyCount ||
				rows[0].CommittedMicrocredits != want.committed || rows[0].TaskCount != 1+want.legacyCount {
				t.Fatalf("bill detail for %s: %+v err=%v", want.project, rows, err)
			}
		}
	}
	check(1)
	bind("")
	check(0)
}
