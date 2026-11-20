package repository

import (
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	_ "modernc.org/sqlite"
)

func TestTokenUsageAmountSettlesArkVideoCompletionTokens(t *testing.T) {
	amount, _, err := tokenUsageAmount(model.BillingOrder{
		Capability:                   "video",
		OutputTokenPriceMicrocredits: 16_000_000,
		MultiplierBasisPoints:        10_000,
	}, &BillingUsage{OutputTokens: 108900})
	if err != nil {
		t.Fatalf("tokenUsageAmount() error = %v", err)
	}
	if amount != 1_742_400 {
		t.Fatalf("tokenUsageAmount() = %d", amount)
	}
}

func TestBillingUsageReadsAsyncVideoPollUsage(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:finance-token-poll?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.ApiCallLog{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.ApiCallLog{
		ID: "poll-log-1", BillingOrderID: "order-1", RequestKind: "poll", Billable: false,
		Status: model.ApiCallStatusSucceeded, UsageAvailable: true, OutputTokens: 108900,
	}).Error; err != nil {
		t.Fatal(err)
	}
	usage, err := billingUsage(db, "order-1")
	if err != nil {
		t.Fatalf("billingUsage() error = %v", err)
	}
	if usage.OutputTokens != 108900 {
		t.Fatalf("billingUsage() = %#v", usage)
	}
}

func TestTokenUsageAmountRejectsVideoWithoutOutputUsage(t *testing.T) {
	_, _, err := tokenUsageAmount(model.BillingOrder{Capability: "video", OutputTokenPriceMicrocredits: 16_000_000, MultiplierBasisPoints: 10_000}, &BillingUsage{})
	if !errors.Is(err, ErrBillingUsageUnavailable) {
		t.Fatalf("tokenUsageAmount() error = %v", err)
	}
}

func TestSettleArkVideoTokenOrderFromPollUsage(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:finance-token-settle?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.CreditAccount{}, &model.BillingOrder{}, &model.ApiCallLog{}, &model.CreditLedgerEntry{}); err != nil {
		t.Fatal(err)
	}
	const reserved = int64(1_916_640)
	if err := db.Create(&model.CreditAccount{UserID: "user-1", ReservedMicrocredits: reserved}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.BillingOrder{
		ID: "order-1", UserID: "user-1", IdempotencyKey: "task:task-1", Capability: "video", BillingMode: "token",
		AmountMicrocredits: reserved, ReservedAmountMicrocredits: reserved, OutputTokenPriceMicrocredits: 16_000_000,
		MultiplierBasisPoints: 10_000, Status: model.BillingStatusRunning,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.ApiCallLog{
		ID: "poll-log-1", BillingOrderID: "order-1", RequestKind: "poll", Billable: false,
		Status: model.ApiCallStatusSucceeded, UsageAvailable: true, OutputTokens: 108900,
	}).Error; err != nil {
		t.Fatal(err)
	}

	repo := &Repository{db: db}
	if err := repo.SettleBillingOrder("order-1", "ark-task-1"); err != nil {
		t.Fatalf("SettleBillingOrder() error = %v", err)
	}
	var order model.BillingOrder
	if err := db.First(&order, "id = ?", "order-1").Error; err != nil {
		t.Fatal(err)
	}
	if order.Status != model.BillingStatusSettled || order.ActualAmountMicrocredits != 1_742_400 || order.RefundedAmountMicrocredits != 174_240 {
		t.Fatalf("settled order = %#v", order)
	}
	var account model.CreditAccount
	if err := db.First(&account, "user_id = ?", "user-1").Error; err != nil {
		t.Fatal(err)
	}
	if account.AvailableMicrocredits != 174_240 || account.ReservedMicrocredits != 0 {
		t.Fatalf("settled account = %#v", account)
	}
}

func TestSettleTokenOrderWithManualUsage(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:finance-token-manual-usage?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.CreditAccount{}, &model.BillingOrder{}, &model.ApiCallLog{}, &model.CreditLedgerEntry{}); err != nil {
		t.Fatal(err)
	}
	const (
		reserved = int64(5_000)
		actual   = int64(3_000)
	)
	if err := db.Create(&model.CreditAccount{UserID: "user-1", ReservedMicrocredits: reserved}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.BillingOrder{
		ID: "manual-order", UserID: "user-1", IdempotencyKey: "task:manual-usage", Capability: "text", BillingMode: "token",
		AmountMicrocredits: reserved, ReservedAmountMicrocredits: reserved,
		InputTokenPriceMicrocredits: 1_000_000, OutputTokenPriceMicrocredits: 2_000_000,
		MultiplierBasisPoints: 10_000, Status: model.BillingStatusUncertain,
	}).Error; err != nil {
		t.Fatal(err)
	}

	repo := &Repository{db: db}
	if err := repo.SettleBillingOrderWithUsage("manual-order", "provider-request", &BillingUsage{InputTokens: 1_000, OutputTokens: 1_000}); err != nil {
		t.Fatalf("SettleBillingOrderWithUsage() error = %v", err)
	}
	var order model.BillingOrder
	if err := db.First(&order, "id = ?", "manual-order").Error; err != nil {
		t.Fatal(err)
	}
	if order.Status != model.BillingStatusSettled || order.ActualAmountMicrocredits != actual || order.RefundedAmountMicrocredits != reserved-actual {
		t.Fatalf("settled order = %#v", order)
	}
	if order.UsageSource != billingUsageSourceManual || order.UsageAvailable || order.InputTokens != 1_000 || order.OutputTokens != 1_000 {
		t.Fatalf("manual usage = %#v", order)
	}
	var account model.CreditAccount
	if err := db.First(&account, "user_id = ?", "user-1").Error; err != nil {
		t.Fatal(err)
	}
	if account.AvailableMicrocredits != reserved-actual || account.ReservedMicrocredits != 0 {
		t.Fatalf("settled account = %#v", account)
	}
}

func TestSettleArkVideoTokenOrderSupplementsUnderreservation(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:finance-token-supplement?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.CreditAccount{}, &model.BillingOrder{}, &model.ApiCallLog{}, &model.CreditLedgerEntry{}); err != nil {
		t.Fatal(err)
	}
	const (
		reserved   = int64(3_049_738)
		actual     = int64(3_115_222)
		supplement = actual - reserved
	)
	if err := db.Create(&model.CreditAccount{UserID: "user-1", AvailableMicrocredits: 1_000_000, ReservedMicrocredits: reserved}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.BillingOrder{
		ID: "order-1", UserID: "user-1", IdempotencyKey: "task:task-1", Capability: "video", BillingMode: "token",
		AmountMicrocredits: reserved, ReservedAmountMicrocredits: reserved, OutputTokenPriceMicrocredits: 18_200_000,
		MultiplierBasisPoints: 10_000, Status: model.BillingStatusRunning,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.ApiCallLog{
		ID: "poll-log-1", BillingOrderID: "order-1", RequestKind: "poll", Billable: false,
		Status: model.ApiCallStatusSucceeded, UsageAvailable: true, OutputTokens: 171_166,
	}).Error; err != nil {
		t.Fatal(err)
	}

	repo := &Repository{db: db}
	if err := repo.SettleBillingOrder("order-1", "ark-task-1"); err != nil {
		t.Fatalf("SettleBillingOrder() error = %v", err)
	}
	var order model.BillingOrder
	if err := db.First(&order, "id = ?", "order-1").Error; err != nil {
		t.Fatal(err)
	}
	if order.Status != model.BillingStatusSettled || order.ActualAmountMicrocredits != actual || order.OutputTokens != 171_166 || !order.UsageAvailable {
		t.Fatalf("settled order = %#v", order)
	}
	var account model.CreditAccount
	if err := db.First(&account, "user_id = ?", "user-1").Error; err != nil {
		t.Fatal(err)
	}
	if account.AvailableMicrocredits != 1_000_000-supplement || account.ReservedMicrocredits != 0 {
		t.Fatalf("settled account = %#v", account)
	}
	var entry model.CreditLedgerEntry
	if err := db.First(&entry, "billing_order_id = ? AND type = ?", "order-1", model.CreditLedgerConsume).Error; err != nil {
		t.Fatal(err)
	}
	if entry.AmountMicrocredits != -actual || entry.AvailableDeltaMicrocredits != -supplement || entry.ReservedDeltaMicrocredits != -reserved {
		t.Fatalf("consume entry = %#v", entry)
	}
}

func TestSettleAgentTokenOrderCapsChargeAtQuotedLimit(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:finance-token-agent-cap?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.CreditAccount{}, &model.BillingOrder{}, &model.ApiCallLog{}, &model.CreditLedgerEntry{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CreditAccount{UserID: "user-1", AvailableMicrocredits: 500, ReservedMicrocredits: 100}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.BillingOrder{
		ID: "agent-order", UserID: "user-1", IdempotencyKey: "task:agent-task", Capability: "text", BillingMode: "token",
		AmountMicrocredits: 100, ReservedAmountMicrocredits: 100, ChargeLimitMicrocredits: 100,
		OutputTokenPriceMicrocredits: 1_000_000, MultiplierBasisPoints: 10_000, Status: model.BillingStatusRunning,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.ApiCallLog{
		ID: "agent-log", BillingOrderID: "agent-order", RequestKind: "generate", Billable: true,
		Status: model.ApiCallStatusSucceeded, UsageAvailable: true, OutputTokens: 200,
	}).Error; err != nil {
		t.Fatal(err)
	}

	repo := &Repository{db: db}
	if err := repo.SettleBillingOrder("agent-order", "provider-request"); err != nil {
		t.Fatalf("SettleBillingOrder() error = %v", err)
	}
	var order model.BillingOrder
	if err := db.First(&order, "id = ?", "agent-order").Error; err != nil {
		t.Fatal(err)
	}
	if order.ActualAmountMicrocredits != 100 || order.OutputTokens != 200 || !order.UsageAvailable {
		t.Fatalf("capped Agent order = %#v", order)
	}
	var account model.CreditAccount
	if err := db.First(&account, "user_id = ?", "user-1").Error; err != nil {
		t.Fatal(err)
	}
	if account.AvailableMicrocredits != 500 || account.ReservedMicrocredits != 0 {
		t.Fatalf("capped Agent account = %#v", account)
	}
	var entry model.CreditLedgerEntry
	if err := db.First(&entry, "billing_order_id = ? AND type = ?", "agent-order", model.CreditLedgerConsume).Error; err != nil {
		t.Fatal(err)
	}
	if entry.AmountMicrocredits != -100 || !strings.Contains(entry.Note, "硬上限") {
		t.Fatalf("capped Agent ledger entry = %#v", entry)
	}
}

func TestSettleArkVideoTokenOrderAllowsNegativeBalance(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:finance-token-negative-balance?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.CreditAccount{}, &model.BillingOrder{}, &model.ApiCallLog{}, &model.CreditLedgerEntry{}); err != nil {
		t.Fatal(err)
	}
	const reserved = int64(3_049_738)
	if err := db.Create(&model.CreditAccount{UserID: "user-1", AvailableMicrocredits: 10_000, ReservedMicrocredits: reserved}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.BillingOrder{
		ID: "order-1", UserID: "user-1", IdempotencyKey: "task:task-1", Capability: "video", BillingMode: "token",
		AmountMicrocredits: reserved, ReservedAmountMicrocredits: reserved, OutputTokenPriceMicrocredits: 18_200_000,
		MultiplierBasisPoints: 10_000, Status: model.BillingStatusRunning,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.ApiCallLog{
		ID: "poll-log-1", BillingOrderID: "order-1", RequestKind: "poll", Billable: false,
		Status: model.ApiCallStatusSucceeded, UsageAvailable: true, OutputTokens: 171_166,
	}).Error; err != nil {
		t.Fatal(err)
	}

	repo := &Repository{db: db}
	err = repo.SettleBillingOrder("order-1", "ark-task-1")
	if err != nil {
		t.Fatalf("SettleBillingOrder() error = %v", err)
	}
	var order model.BillingOrder
	if err := db.First(&order, "id = ?", "order-1").Error; err != nil {
		t.Fatal(err)
	}
	if order.Status != model.BillingStatusSettled || order.ActualAmountMicrocredits != 3_115_222 || order.OutputTokens != 171_166 || !order.UsageAvailable {
		t.Fatalf("settled order = %#v", order)
	}
	var account model.CreditAccount
	if err := db.First(&account, "user_id = ?", "user-1").Error; err != nil {
		t.Fatal(err)
	}
	if account.AvailableMicrocredits != -55_484 || account.ReservedMicrocredits != 0 {
		t.Fatalf("settled account = %#v", account)
	}
	var entry model.CreditLedgerEntry
	if err := db.First(&entry, "billing_order_id = ? AND type = ?", "order-1", model.CreditLedgerConsume).Error; err != nil {
		t.Fatal(err)
	}
	if entry.AvailableAfterMicrocredits != -55_484 || entry.AvailableDeltaMicrocredits != -65_484 {
		t.Fatalf("consume entry = %#v", entry)
	}
}

func TestNegativeBalanceBlocksNewReservationsAndAcceptsRepayment(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:finance-negative-balance-repayment?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.CreditAccount{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CreditAccount{UserID: "user-1", AvailableMicrocredits: -1_000_000}).Error; err != nil {
		t.Fatal(err)
	}

	repo := &Repository{db: db}
	order := model.BillingOrder{
		ID: "order-1", UserID: "user-1", IdempotencyKey: "task:task-1",
		AmountMicrocredits: 1, ReservedAmountMicrocredits: 1, Status: model.BillingStatusReserved,
	}
	if err := repo.ReserveBillingOrder(&order); !errors.Is(err, ErrInsufficientCredits) {
		t.Fatalf("ReserveBillingOrder() error = %v", err)
	}

	account, err := repo.AdjustCredits("user-1", "admin-1", 100_000_000, "充值入账")
	if err != nil {
		t.Fatalf("AdjustCredits() error = %v", err)
	}
	if account.AvailableMicrocredits != 99_000_000 {
		t.Fatalf("available balance = %d", account.AvailableMicrocredits)
	}
}

func newWalletActivitiesRepository(t *testing.T) *Repository {
	t.Helper()
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + newRepositoryID() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.CreditAccount{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}, &model.ApiCallLog{}, &model.PaymentOrder{}); err != nil {
		t.Fatal(err)
	}
	return &Repository{db: db}
}

func TestWalletActivitiesGroupBillingWithoutChangingFunds(t *testing.T) {
	for _, test := range []struct {
		name     string
		mode     string
		reserved int64
		actual   int64
		status   model.BillingStatus
		restore  bool
	}{
		{name: "token-refund", mode: "token", reserved: 4332, actual: 124, status: model.BillingStatusSettled},
		{name: "token-supplement", mode: "token", reserved: 100, actual: 300, status: model.BillingStatusSettled},
		{name: "fixed-settled", mode: "fixed_request", reserved: 100, actual: 100, status: model.BillingStatusSettled},
		{name: "fixed-refunded", mode: "fixed_request", reserved: 100, status: model.BillingStatusRefunded},
		{name: "zero-price", mode: "token", status: model.BillingStatusSettled},
		{name: "reserved", mode: "fixed_request", reserved: 100, status: model.BillingStatusReserved},
		{name: "running", mode: "fixed_request", reserved: 100, status: model.BillingStatusRunning},
		{name: "uncertain", mode: "fixed_request", reserved: 100, status: model.BillingStatusUncertain},
		{name: "restored", mode: "token", reserved: 4332, actual: 124, status: model.BillingStatusSettled, restore: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			repo := newWalletActivitiesRepository(t)
			if err := repo.db.Create(&model.CreditAccount{UserID: "owner", AvailableMicrocredits: 10000}).Error; err != nil {
				t.Fatal(err)
			}
			order := model.BillingOrder{ID: "order", UserID: "owner", IdempotencyKey: "wallet-order", Model: "deepseek-v4.1-flash", Capability: "text", Scene: "text",
				BillingMode: test.mode, AmountMicrocredits: test.reserved, ReservedAmountMicrocredits: test.reserved, MultiplierBasisPoints: 10000, Status: model.BillingStatusReserved}
			if test.mode == "token" && test.actual > 0 {
				order.OutputTokenPriceMicrocredits = 1000000
			}
			if err := repo.ReserveBillingOrder(&order); err != nil {
				t.Fatal(err)
			}
			if test.mode == "token" && test.actual > 0 {
				if err := repo.db.Create(&model.ApiCallLog{ID: "usage", BillingOrderID: order.ID, Status: model.ApiCallStatusSucceeded, UsageAvailable: true, OutputTokens: test.actual}).Error; err != nil {
					t.Fatal(err)
				}
			}
			var err error
			switch {
			case test.restore:
				if err = repo.RefundBillingOrder(order.ID, "initial failure"); err == nil {
					err = repo.RestoreRefundedBillingOrder(order.ID, "recovered")
				}
			case test.status == model.BillingStatusSettled:
				err = repo.SettleBillingOrder(order.ID, "request")
			case test.status == model.BillingStatusRefunded:
				err = repo.RefundBillingOrder(order.ID, "failed")
			case test.status == model.BillingStatusRunning:
				err = repo.MarkBillingRunning(order.ID)
			case test.status == model.BillingStatusUncertain:
				err = repo.MarkBillingUncertain(order.ID, "usage missing")
			}
			if err != nil {
				t.Fatal(err)
			}
			beforeAccount, err := repo.CreditAccount("owner")
			if err != nil {
				t.Fatal(err)
			}
			beforeOrder, err := repo.BillingOrder(order.ID)
			if err != nil {
				t.Fatal(err)
			}
			var beforeLedger []model.CreditLedgerEntry
			if err := repo.db.Order("id").Find(&beforeLedger).Error; err != nil {
				t.Fatal(err)
			}
			items, total, err := repo.WalletActivities("owner", "all", 20, 0)
			if err != nil || total != 1 || len(items) != 1 || items[0].Order == nil || items[0].Entry != nil {
				t.Fatalf("wallet = %#v, total=%d, err=%v", items, total, err)
			}
			got := items[0].Order
			if got.Status != test.status || got.ActualAmountMicrocredits != test.actual || got.ReservedAmountMicrocredits != test.reserved {
				t.Fatalf("wallet order = %#v", got)
			}
			if test.status == model.BillingStatusSettled && got.RefundedAmountMicrocredits != max(test.reserved-test.actual, int64(0)) {
				t.Fatalf("refund = %d", got.RefundedAmountMicrocredits)
			}
			if test.status == model.BillingStatusRefunded && got.RefundedAmountMicrocredits != test.reserved {
				t.Fatalf("released reservation = %d", got.RefundedAmountMicrocredits)
			}
			for filter, included := range map[string]bool{"consume": test.status == model.BillingStatusSettled, "refund": test.status == model.BillingStatusRefunded, "income": false} {
				filtered, count, err := repo.WalletActivities("owner", filter, 20, 0)
				want := int64(0)
				if included {
					want = 1
				}
				if err != nil || count != want || int64(len(filtered)) != want {
					t.Fatalf("filter %s: entries=%d total=%d err=%v", filter, len(filtered), count, err)
				}
			}
			afterAccount, err := repo.CreditAccount("owner")
			if err != nil {
				t.Fatal(err)
			}
			afterOrder, err := repo.BillingOrder(order.ID)
			if err != nil {
				t.Fatal(err)
			}
			var afterLedger []model.CreditLedgerEntry
			if err := repo.db.Order("id").Find(&afterLedger).Error; err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(beforeAccount, afterAccount) || !reflect.DeepEqual(beforeOrder, afterOrder) || !reflect.DeepEqual(beforeLedger, afterLedger) {
				t.Fatal("reading wallet changed account, order or raw ledger")
			}
			if test.name == "token-refund" {
				_, rawTotal, err := repo.CreditLedger("owner", "all", 20, 0)
				if err != nil || rawTotal != 2 || len(afterLedger) != 3 || afterAccount.AvailableMicrocredits != 9876 {
					t.Fatalf("raw ledger or balance changed: total=%d ledger=%d account=%#v err=%v", rawTotal, len(afterLedger), afterAccount, err)
				}
			}
		})
	}
}

func TestWalletActivitiesPaginateOrdersWithIndependentLedgerAndUserScope(t *testing.T) {
	repo := newWalletActivitiesRepository(t)
	now := time.Date(2026, 11, 10, 13, 43, 55, 0, time.UTC)
	for _, id := range []string{"a", "b", "foreign"} {
		userID := "owner"
		if id == "foreign" {
			userID = "other"
		}
		order := model.BillingOrder{ID: id, UserID: userID, IdempotencyKey: id, Status: model.BillingStatusSettled, ActualAmountMicrocredits: 124,
			ReservedAmountMicrocredits: 4332, RefundedAmountMicrocredits: 4208, CreatedAt: now.Add(-time.Hour), SettledAt: &now}
		if err := repo.db.Create(&order).Error; err != nil {
			t.Fatal(err)
		}
		for _, kind := range []model.CreditLedgerType{model.CreditLedgerReserve, model.CreditLedgerConsume, model.CreditLedgerRefund} {
			if err := repo.db.Create(&model.CreditLedgerEntry{ID: id + string(kind), UserID: userID, BillingOrderID: id, Type: kind, CreatedAt: now}).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	entries := []model.CreditLedgerEntry{
		{ID: "topup", UserID: "owner", Type: model.CreditLedgerPaymentTopup, AmountMicrocredits: 10000, CreatedAt: now.Add(time.Minute)},
		{ID: "orphan", UserID: "owner", Type: model.CreditLedgerConsume, BillingOrderID: "missing", AmountMicrocredits: -5, CreatedAt: now.Add(-time.Minute)},
		{ID: "cross-user-link", UserID: "owner", Type: model.CreditLedgerAdminAdjust, BillingOrderID: "foreign", AmountMicrocredits: 10, CreatedAt: now.Add(-2 * time.Minute)},
		{ID: "unlinked-reserve", UserID: "owner", Type: model.CreditLedgerReserve, CreatedAt: now.Add(time.Hour)},
		{ID: "other-topup", UserID: "other", Type: model.CreditLedgerPaymentTopup, AmountMicrocredits: 20000, CreatedAt: now.Add(time.Hour)},
	}
	if err := repo.db.Create(&entries).Error; err != nil {
		t.Fatal(err)
	}
	var gotIDs []string
	for offset := 0; offset < 6; offset += 2 {
		items, total, err := repo.WalletActivities("owner", "all", 2, offset)
		if err != nil || total != 5 || len(items) != min(2, 5-offset) {
			t.Fatalf("offset %d: items=%d total=%d err=%v", offset, len(items), total, err)
		}
		for _, item := range items {
			if item.Order != nil {
				if item.Order.UserID != "owner" {
					t.Fatal("wallet exposed another user's order")
				}
				gotIDs = append(gotIDs, "billing:"+item.Order.ID)
			} else {
				if item.Entry.UserID != "owner" {
					t.Fatal("wallet exposed another user's ledger")
				}
				gotIDs = append(gotIDs, item.Entry.ID)
			}
		}
	}
	if want := []string{"topup", "billing:b", "billing:a", "orphan", "cross-user-link"}; !reflect.DeepEqual(gotIDs, want) {
		t.Fatalf("page order = %v, want %v", gotIDs, want)
	}
	items, total, err := repo.WalletActivities("owner", "all", 2, 10)
	if err != nil || total != 5 || len(items) != 0 {
		t.Fatalf("empty page: items=%d total=%d err=%v", len(items), total, err)
	}
}

func TestWalletActivitiesIncomeKeepsPersonalAccountScope(t *testing.T) {
	repo := newWalletActivitiesRepository(t)
	personalID := model.PersonalCreditAccountID("owner")
	teamID := model.TeamMemberCreditAccountID("member")
	entries := []model.CreditLedgerEntry{
		{ID: "topup", UserID: "owner", Type: model.CreditLedgerPaymentTopup, AmountMicrocredits: 1000},
		{ID: "referral", UserID: "owner", Type: model.CreditLedgerReferral, AmountMicrocredits: 100},
		{ID: "transfer-in", UserID: "owner", Type: model.CreditLedgerTeamTransfer, AmountMicrocredits: 300},
		{ID: "transfer-out", UserID: "owner", Type: model.CreditLedgerTeamTransfer, AmountMicrocredits: -200},
		{ID: "team-income", UserID: "owner", AccountID: teamID, Type: model.CreditLedgerTeamTransfer, AmountMicrocredits: 200},
	}
	if err := repo.db.Create(&entries).Error; err != nil {
		t.Fatal(err)
	}
	for _, order := range []model.BillingOrder{
		{ID: "personal", UserID: "owner", BillingAccountID: personalID, IdempotencyKey: "personal", Status: model.BillingStatusSettled},
		{ID: "team", UserID: "owner", BillingAccountID: teamID, IdempotencyKey: "team", Status: model.BillingStatusSettled},
	} {
		if err := repo.db.Create(&order).Error; err != nil {
			t.Fatal(err)
		}
	}
	for filter, expected := range map[string]map[string]bool{
		"income": {"topup": true, "referral": true, "transfer-in": true},
		"all":    {"topup": true, "referral": true, "transfer-in": true, "transfer-out": true, "personal": true},
	} {
		items, total, err := repo.WalletActivities("owner", filter, 20, 0)
		if err != nil || int(total) != len(expected) || len(items) != len(expected) {
			t.Fatalf("%s total=%d items=%d err=%v", filter, total, len(items), err)
		}
		for _, item := range items {
			var id, accountID string
			if item.Order != nil {
				id, accountID = item.Order.ID, item.Order.BillingAccountID
			} else {
				id, accountID = item.Entry.ID, item.Entry.AccountID
			}
			if !expected[id] || accountID != personalID {
				t.Fatalf("%s returned unexpected entry %s from account %s", filter, id, accountID)
			}
			delete(expected, id)
		}
	}
}

func TestWalletActivitiesPaymentSourcesUseOwnedOrders(t *testing.T) {
	repo := newWalletActivitiesRepository(t)
	for _, order := range []model.PaymentOrder{
		{ID: "paid-owner", UserID: "owner", IdempotencyKey: "paid-owner", MerchantOrderNo: "paid-owner", ProviderID: "wechat-native", Status: model.PaymentOrderCredited},
		{ID: "paid-other", UserID: "other", IdempotencyKey: "paid-other", MerchantOrderNo: "paid-other", ProviderID: "other-provider", Status: model.PaymentOrderCredited},
	} {
		if err := repo.db.Create(&order).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, entry := range []model.CreditLedgerEntry{
		{ID: "owned", UserID: "owner", Type: model.CreditLedgerPaymentTopup, PaymentOrderID: "paid-owner", AmountMicrocredits: 1000},
		{ID: "foreign-link", UserID: "owner", Type: model.CreditLedgerPaymentTopup, PaymentOrderID: "paid-other", AmountMicrocredits: 200},
		{ID: "missing-order", UserID: "owner", Type: model.CreditLedgerPaymentTopup, PaymentOrderID: "deleted-order", AmountMicrocredits: 300},
		{ID: "redeem", UserID: "owner", Type: model.CreditLedgerRedeem, AmountMicrocredits: 400},
		{ID: "foreign-entry", UserID: "other", Type: model.CreditLedgerPaymentTopup, PaymentOrderID: "paid-other", AmountMicrocredits: 500},
	} {
		if err := repo.db.Create(&entry).Error; err != nil {
			t.Fatal(err)
		}
	}
	want := map[string]string{"owned": "wechat-native", "foreign-link": "", "missing-order": "", "redeem": ""}
	seen := make(map[string]bool)
	for offset := range 4 {
		items, total, err := repo.WalletActivities("owner", "income", 1, offset)
		if err != nil || total != 4 || len(items) != 1 {
			t.Fatalf("source page %d: total=%d items=%+v err=%v", offset, total, items, err)
		}
		item := items[0]
		if item.Order != nil || item.Entry == nil {
			t.Fatalf("income is not a standalone ledger entry: %+v", item)
		}
		provider, exists := want[item.Entry.ID]
		if !exists || seen[item.Entry.ID] || item.PaymentProviderID != provider || item.Entry.UserID != "owner" {
			t.Fatalf("unexpected payment source: %+v ledger=%+v", item, item.Entry)
		}
		seen[item.Entry.ID] = true
	}
}
