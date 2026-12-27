package repository

import (
	"errors"
	"testing"
	"time"

	"yingce/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func TestCompletePaymentOrderGrantsCreditsExactlyOnce(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	order := model.PaymentOrder{
		ID: "payment-order-1", UserID: "user-1", IdempotencyKey: "idem-1", MerchantOrderNo: "merchant-order-1",
		ProductID: "product-1", ProductName: "100 积分", ProviderID: "wechat-native", PluginID: "plugin-1",
		ProviderConfigID: "config-1", ProviderConfigVersion: 1, AmountFen: 100, Currency: "CNY", ChargeAmountFen: 100, ChargeCurrency: "CNY",
		CreditsMicrocredits: 100_000_000, BonusCreditsMicrocredits: 20_000_000, Status: model.PaymentOrderPending, ExpiresAt: time.Now().Add(time.Hour),
	}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	evidence := PaymentEvidence{ProviderTradeNo: "wechat-trade-1", ProviderStatus: "SUCCESS", AmountFen: 100, Currency: "CNY", PaidAt: time.Now()}
	completed, granted, err := repo.CompletePaymentOrder("wechat-native", "merchant-order-1", evidence)
	if err != nil {
		t.Fatal(err)
	}
	if !granted || completed.Status != model.PaymentOrderCredited {
		t.Fatalf("first completion = %#v, granted=%v", completed, granted)
	}
	completed, granted, err = repo.CompletePaymentOrder("wechat-native", "merchant-order-1", evidence)
	if err != nil {
		t.Fatal(err)
	}
	if granted || completed.Status != model.PaymentOrderCredited {
		t.Fatalf("duplicate completion = %#v, granted=%v", completed, granted)
	}
	var account model.CreditAccount
	if err := db.First(&account, "user_id = ?", "user-1").Error; err != nil {
		t.Fatal(err)
	}
	if account.AvailableMicrocredits != 100_000_000 {
		t.Fatalf("available credits = %d", account.AvailableMicrocredits)
	}
	if account.TopupAvailableMicrocredits != 80_000_000 || account.GiftAvailableMicrocredits != 20_000_000 || account.LegacyAvailableMicrocredits != 0 {
		t.Fatalf("payment credit sources = %+v", account)
	}
	var ledgerCount int64
	if err := db.Model(&model.CreditLedgerEntry{}).Where("payment_order_id = ? AND type = ?", order.ID, model.CreditLedgerPaymentTopup).Count(&ledgerCount).Error; err != nil {
		t.Fatal(err)
	}
	if ledgerCount != 1 {
		t.Fatalf("payment ledger entries = %d", ledgerCount)
	}
	conflictingEvidence := evidence
	conflictingEvidence.ProviderTradeNo = "wechat-trade-other"
	if _, _, err := repo.CompletePaymentOrder(order.ProviderID, order.MerchantOrderNo, conflictingEvidence); !errors.Is(err, ErrPaymentEvidenceMismatch) {
		t.Fatalf("conflicting trade number error = %v, want %v", err, ErrPaymentEvidenceMismatch)
	}
}

func TestGatewayCheckoutAmountIsAtomicAndControlsSettlement(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	order := model.PaymentOrder{
		ID: "epay-money", UserID: "epay-user", IdempotencyKey: "epay-money", MerchantOrderNo: "epay-money",
		ProductID: "product", ProductName: "积分套餐", ProviderID: "epay", AmountFen: 1000, Currency: "CNY",
		ChargeAmountFen: 1000, ChargeCurrency: "CNY", CreditsMicrocredits: 110_000_000,
		BonusCreditsMicrocredits: 10_000_000, Status: model.PaymentOrderCreated, ExpiresAt: time.Now().Add(time.Hour),
	}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []int64{0, -1} {
		if err := repo.SetPaymentOrderCheckout(&order, "qr_code", "weixin://wxpay/bizpayurl?pr=test", order.ExpiresAt, invalid); !errors.Is(err, ErrPaymentEvidenceMismatch) {
			t.Fatalf("invalid charge accepted: %d %v", invalid, err)
		}
	}
	if err := repo.SetPaymentOrderCheckout(&order, "qr_code", "weixin://wxpay/bizpayurl?pr=test", order.ExpiresAt, 1001); err != nil {
		t.Fatal(err)
	}
	stored, err := repo.PaymentOrder(order.ID)
	if err != nil || stored.Status != model.PaymentOrderPending || stored.ChargeAmountFen != 1001 || stored.AmountFen != 1000 || stored.CreditsMicrocredits != 110_000_000 || stored.BonusCreditsMicrocredits != 10_000_000 {
		t.Fatalf("invalid checkout snapshot: %+v %v", stored, err)
	}
	if err := repo.SetPaymentOrderCheckout(&order, "qr_code", "weixin://stale", order.ExpiresAt, 1002); !errors.Is(err, ErrPaymentOrderStateConflict) {
		t.Fatalf("slower refresh overwrote newer checkout: %v", err)
	}
	evidence := PaymentEvidence{ProviderTradeNo: "epay-trade", ProviderStatus: "TRADE_SUCCESS", AmountFen: 1000, Currency: "CNY", PaidAt: time.Now()}
	if _, _, err := repo.CompletePaymentOrder(order.ProviderID, order.MerchantOrderNo, evidence); !errors.Is(err, ErrPaymentEvidenceMismatch) {
		t.Fatalf("original amount incorrectly credited: %v", err)
	}
	evidence.AmountFen = 1001
	for attempt := 0; attempt < 2; attempt++ {
		completed, granted, err := repo.CompletePaymentOrder(order.ProviderID, order.MerchantOrderNo, evidence)
		if err != nil || granted != (attempt == 0) || completed.Status != model.PaymentOrderCredited || completed.ChargeAmountFen != 1001 {
			t.Fatalf("settlement %d: %+v %v %v", attempt, completed, granted, err)
		}
	}
	if err := repo.SetPaymentOrderCheckout(stored, "qr_code", "weixin://changed", order.ExpiresAt, 1002); !errors.Is(err, ErrPaymentOrderStateConflict) {
		t.Fatalf("settled order charge overwritten: %v", err)
	}
	var account model.CreditAccount
	if err := db.First(&account, "user_id = ?", order.UserID).Error; err != nil || account.AvailableMicrocredits != 110_000_000 {
		t.Fatalf("grant changed with gateway amount: %+v %v", account, err)
	}
}

func TestActivePaymentOrderCountForPluginScopesVersionAndState(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	orders := []model.PaymentOrder{
		{ID: "plugin-v1-pending", UserID: "u1", IdempotencyKey: "i1", MerchantOrderNo: "m1", ProviderID: "p1", PluginID: "plugin", PluginVersion: "1.0.0", Status: model.PaymentOrderPending},
		{ID: "plugin-legacy-pending", UserID: "u5", IdempotencyKey: "i5", MerchantOrderNo: "m5", ProviderID: "p1", PluginID: "plugin", Status: model.PaymentOrderPending},
		{ID: "plugin-v1-credited", UserID: "u2", IdempotencyKey: "i2", MerchantOrderNo: "m2", ProviderID: "p1", PluginID: "plugin", PluginVersion: "1.0.0", Status: model.PaymentOrderCredited},
		{ID: "plugin-v2-pending", UserID: "u3", IdempotencyKey: "i3", MerchantOrderNo: "m3", ProviderID: "p1", PluginID: "plugin", PluginVersion: "2.0.0", Status: model.PaymentOrderPending},
		{ID: "other-pending", UserID: "u4", IdempotencyKey: "i4", MerchantOrderNo: "m4", ProviderID: "p2", PluginID: "other", PluginVersion: "1.0.0", Status: model.PaymentOrderPending},
	}
	if err := db.Create(&orders).Error; err != nil {
		t.Fatal(err)
	}
	count, err := repo.ActivePaymentOrderCountForPlugin("plugin", "1.0.0")
	if err != nil || count != 2 {
		t.Fatalf("version-scoped active count = %d, error = %v", count, err)
	}
	count, err = repo.ActivePaymentOrderCountForPlugin("plugin", "")
	if err != nil || count != 3 {
		t.Fatalf("all-version active count = %d, error = %v", count, err)
	}
}

func TestCompletePaymentOrderRejectsAmountMismatchWithoutGrant(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	order := model.PaymentOrder{
		ID: "payment-order-2", UserID: "user-2", IdempotencyKey: "idem-2", MerchantOrderNo: "merchant-order-2",
		ProductID: "product-2", ProductName: "200 积分", ProviderID: "alipay-page-pay", PluginID: "plugin-2",
		ProviderConfigID: "config-2", ProviderConfigVersion: 1, AmountFen: 200, Currency: "CNY", ChargeAmountFen: 200, ChargeCurrency: "CNY",
		CreditsMicrocredits: 200_000_000, Status: model.PaymentOrderPending, ExpiresAt: time.Now().Add(time.Hour),
	}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	_, _, err := repo.CompletePaymentOrder("alipay-page-pay", "merchant-order-2", PaymentEvidence{
		ProviderTradeNo: "alipay-trade-2", ProviderStatus: "TRADE_SUCCESS", AmountFen: 199, Currency: "CNY",
	})
	if !errors.Is(err, ErrPaymentEvidenceMismatch) {
		t.Fatalf("error = %v", err)
	}
	var ledgerCount int64
	if err := db.Model(&model.CreditLedgerEntry{}).Count(&ledgerCount).Error; err != nil {
		t.Fatal(err)
	}
	if ledgerCount != 0 {
		t.Fatalf("ledger entries = %d", ledgerCount)
	}
}

func TestCompletePaymentOrderScopesTradeNumberUniquenessByProvider(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	orders := []model.PaymentOrder{
		{
			ID: "wechat-order-a", UserID: "wechat-user-a", IdempotencyKey: "wechat-idem-a", MerchantOrderNo: "wechat-merchant-order-a",
			ProductID: "product", ProductName: "积分", ProviderID: "wechat-native", PluginID: "wechat-plugin",
			ProviderConfigID: "wechat-config", ProviderConfigVersion: 1, AmountFen: 100, Currency: "CNY", ChargeAmountFen: 100, ChargeCurrency: "CNY",
			CreditsMicrocredits: 100, Status: model.PaymentOrderPending, ExpiresAt: time.Now().Add(time.Hour),
		},
		{
			ID: "wechat-order-b", UserID: "wechat-user-b", IdempotencyKey: "wechat-idem-b", MerchantOrderNo: "wechat-merchant-order-b",
			ProductID: "product", ProductName: "积分", ProviderID: "wechat-native", PluginID: "wechat-plugin",
			ProviderConfigID: "wechat-config", ProviderConfigVersion: 1, AmountFen: 100, Currency: "CNY", ChargeAmountFen: 100, ChargeCurrency: "CNY",
			CreditsMicrocredits: 100, Status: model.PaymentOrderPending, ExpiresAt: time.Now().Add(time.Hour),
		},
		{
			ID: "alipay-order", UserID: "alipay-user", IdempotencyKey: "alipay-idem", MerchantOrderNo: "alipay-merchant-order",
			ProductID: "product", ProductName: "积分", ProviderID: "alipay-page-pay", PluginID: "alipay-plugin",
			ProviderConfigID: "alipay-config", ProviderConfigVersion: 1, AmountFen: 100, Currency: "CNY", ChargeAmountFen: 100, ChargeCurrency: "CNY",
			CreditsMicrocredits: 100, Status: model.PaymentOrderPending, ExpiresAt: time.Now().Add(time.Hour),
		},
	}
	if err := db.Create(&orders).Error; err != nil {
		t.Fatal(err)
	}
	sharedTradeNo := "shared-provider-trade-number"
	for _, order := range []model.PaymentOrder{orders[0], orders[2]} {
		if _, granted, err := repo.CompletePaymentOrder(order.ProviderID, order.MerchantOrderNo, PaymentEvidence{
			ProviderTradeNo: sharedTradeNo, ProviderStatus: "SUCCESS", AmountFen: order.AmountFen, Currency: order.Currency,
		}); err != nil || !granted {
			t.Fatalf("complete %s = granted %v, error %v", order.ProviderID, granted, err)
		}
	}
	if _, _, err := repo.CompletePaymentOrder(orders[1].ProviderID, orders[1].MerchantOrderNo, PaymentEvidence{
		ProviderTradeNo: sharedTradeNo, ProviderStatus: "SUCCESS", AmountFen: orders[1].AmountFen, Currency: orders[1].Currency,
	}); !errors.Is(err, ErrPaymentTradeNoConflict) {
		t.Fatalf("same-provider duplicate error = %v, want %v", err, ErrPaymentTradeNoConflict)
	}
}

func TestCompletePaymentOrderRejectsInconsistentExistingLedger(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	order := model.PaymentOrder{
		ID: "payment-order-inconsistent", UserID: "user-inconsistent", IdempotencyKey: "idem-inconsistent", MerchantOrderNo: "merchant-order-inconsistent",
		ProductID: "product", ProductName: "100 积分", ProviderID: "wechat-native", PluginID: "plugin",
		ProviderConfigID: "config", ProviderConfigVersion: 1, AmountFen: 100, Currency: "CNY", ChargeAmountFen: 100, ChargeCurrency: "CNY",
		CreditsMicrocredits: 100_000_000, Status: model.PaymentOrderPending, ExpiresAt: time.Now().Add(time.Hour),
	}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	referenceKey := "payment:" + order.ProviderID + ":" + order.MerchantOrderNo
	if err := db.Create(&model.CreditLedgerEntry{
		ID: "ledger-inconsistent", UserID: order.UserID, Type: model.CreditLedgerPaymentTopup,
		AmountMicrocredits: order.CreditsMicrocredits, PaymentOrderID: order.ID, ReferenceKey: &referenceKey,
	}).Error; err != nil {
		t.Fatal(err)
	}

	_, granted, err := repo.CompletePaymentOrder(order.ProviderID, order.MerchantOrderNo, PaymentEvidence{
		ProviderTradeNo: "wechat-trade-inconsistent", ProviderStatus: "SUCCESS", AmountFen: order.AmountFen, Currency: order.Currency,
	})
	if !errors.Is(err, ErrPaymentOrderStateConflict) {
		t.Fatalf("error = %v, want %v", err, ErrPaymentOrderStateConflict)
	}
	if granted {
		t.Fatal("inconsistent ledger must not report a granted credit")
	}
	var accountCount int64
	if err := db.Model(&model.CreditAccount{}).Where("user_id = ?", order.UserID).Count(&accountCount).Error; err != nil {
		t.Fatal(err)
	}
	if accountCount != 0 {
		t.Fatalf("credit accounts = %d", accountCount)
	}
}

func TestCompletePaymentOrderRejectsCreditBalanceOverflow(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	order := model.PaymentOrder{
		ID: "payment-order-overflow", UserID: "user-overflow", IdempotencyKey: "idem-overflow", MerchantOrderNo: "merchant-order-overflow",
		ProductID: "product", ProductName: "积分", ProviderID: "wechat-native", PluginID: "plugin",
		ProviderConfigID: "config", ProviderConfigVersion: 1, AmountFen: 100, Currency: "CNY", ChargeAmountFen: 100, ChargeCurrency: "CNY",
		CreditsMicrocredits: 100, Status: model.PaymentOrderPending, ExpiresAt: time.Now().Add(time.Hour),
	}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	account := model.CreditAccount{UserID: order.UserID, AvailableMicrocredits: maxPaymentCreditBalance - 50}
	if err := db.Create(&account).Error; err != nil {
		t.Fatal(err)
	}

	_, granted, err := repo.CompletePaymentOrder(order.ProviderID, order.MerchantOrderNo, PaymentEvidence{
		ProviderTradeNo: "wechat-trade-overflow", ProviderStatus: "SUCCESS", AmountFen: order.AmountFen, Currency: order.Currency,
	})
	if !errors.Is(err, ErrPaymentCreditOverflow) {
		t.Fatalf("error = %v, want %v", err, ErrPaymentCreditOverflow)
	}
	if granted {
		t.Fatal("overflowing credit must not report a grant")
	}
	if err := db.First(&account, "user_id = ?", order.UserID).Error; err != nil {
		t.Fatal(err)
	}
	if account.AvailableMicrocredits != maxPaymentCreditBalance-50 {
		t.Fatalf("available credits = %d", account.AvailableMicrocredits)
	}
	var ledgerCount int64
	if err := db.Model(&model.CreditLedgerEntry{}).Where("payment_order_id = ?", order.ID).Count(&ledgerCount).Error; err != nil {
		t.Fatal(err)
	}
	if ledgerCount != 0 {
		t.Fatalf("payment ledger entries = %d", ledgerCount)
	}
}

func TestCreatePaymentProviderConfigVersionsAreMonotonic(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	first := &model.PaymentProviderConfig{ID: "config-1", ProviderID: "wechat-native", PluginID: "plugin", CloseAfterMinutes: 30}
	second := &model.PaymentProviderConfig{ID: "config-2", ProviderID: "wechat-native", PluginID: "plugin", CloseAfterMinutes: 60}
	if err := repo.CreatePaymentProviderConfig(first); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreatePaymentProviderConfig(second); err != nil {
		t.Fatal(err)
	}
	if first.Version != 1 || second.Version != 2 {
		t.Fatalf("versions = %d, %d", first.Version, second.Version)
	}
}

func TestClaimExpiredPaymentOrdersIncludesAmbiguousAndStaleClosingStates(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	now := time.Now()
	statuses := []model.PaymentOrderStatus{
		model.PaymentOrderCreated,
		model.PaymentOrderPending,
		model.PaymentOrderCreateFailed,
		model.PaymentOrderClosing,
	}
	for index, status := range statuses {
		order := model.PaymentOrder{
			ID: "expired-order-" + string(rune('a'+index)), UserID: "expired-user", IdempotencyKey: "expired-idem-" + string(rune('a'+index)),
			MerchantOrderNo: "expired-merchant-order-0000000" + string(rune('a'+index)), ProductID: "product", ProductName: "积分",
			ProviderID: "wechat-native", PluginID: "plugin", ProviderConfigID: "config", ProviderConfigVersion: 1,
			AmountFen: 100, Currency: "CNY", ChargeAmountFen: 100, ChargeCurrency: "CNY", CreditsMicrocredits: 1_000_000, Status: status,
			ExpiresAt: now.Add(-time.Minute), UpdatedAt: now.Add(-3 * time.Minute),
		}
		if err := db.Create(&order).Error; err != nil {
			t.Fatal(err)
		}
	}
	freshClosing := model.PaymentOrder{
		ID: "fresh-closing", UserID: "expired-user", IdempotencyKey: "fresh-closing", MerchantOrderNo: "fresh-closing-merchant-000000000",
		ProductID: "product", ProductName: "积分", ProviderID: "wechat-native", PluginID: "plugin", ProviderConfigID: "config", ProviderConfigVersion: 1,
		AmountFen: 100, Currency: "CNY", ChargeAmountFen: 100, ChargeCurrency: "CNY", CreditsMicrocredits: 1_000_000, Status: model.PaymentOrderClosing,
		ExpiresAt: now.Add(-time.Minute), UpdatedAt: now,
	}
	if err := db.Create(&freshClosing).Error; err != nil {
		t.Fatal(err)
	}

	claimed, err := repo.ClaimExpiredPaymentOrders(10)
	if err != nil {
		t.Fatal(err)
	}
	if len(claimed) != len(statuses) {
		t.Fatalf("claimed %d orders, want %d", len(claimed), len(statuses))
	}
	for _, order := range claimed {
		if order.Status != model.PaymentOrderClosing {
			t.Fatalf("claimed status = %s", order.Status)
		}
	}
}

func TestPaymentOrdersNeedingQueryIncludesAmbiguousCreationStates(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	statuses := []model.PaymentOrderStatus{
		model.PaymentOrderCreated,
		model.PaymentOrderPending,
		model.PaymentOrderCreateFailed,
		model.PaymentOrderClosing,
		model.PaymentOrderCredited,
		model.PaymentOrderClosed,
	}
	for index, status := range statuses {
		suffix := string(rune('a' + index))
		order := model.PaymentOrder{
			ID: "query-order-" + suffix, UserID: "query-user", IdempotencyKey: "query-idem-" + suffix,
			MerchantOrderNo: "query-merchant-order-000000000" + suffix, ProductID: "product", ProductName: "积分",
			ProviderID: "wechat-native", PluginID: "plugin", ProviderConfigID: "config", ProviderConfigVersion: 1,
			AmountFen: 100, Currency: "CNY", ChargeAmountFen: 100, ChargeCurrency: "CNY", CreditsMicrocredits: 1_000_000, Status: status,
			ExpiresAt: time.Now().Add(time.Hour),
		}
		if err := db.Create(&order).Error; err != nil {
			t.Fatal(err)
		}
	}

	orders, err := repo.PaymentOrdersNeedingQuery(time.Now(), 20)
	if err != nil {
		t.Fatal(err)
	}
	wanted := map[model.PaymentOrderStatus]bool{
		model.PaymentOrderCreated: true, model.PaymentOrderPending: true, model.PaymentOrderCreateFailed: true,
	}
	if len(orders) != len(wanted) {
		t.Fatalf("query candidates = %d, want %d", len(orders), len(wanted))
	}
	for _, order := range orders {
		if !wanted[order.Status] {
			t.Fatalf("unexpected query candidate status %s", order.Status)
		}
	}
}

func TestPaymentOrderClaimsRotateFailedOrdersInsteadOfStarvingNewOnes(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	now := time.Now()
	makeOrder := func(id string, expiresAt, updatedAt time.Time, lastQueriedAt *time.Time) {
		t.Helper()
		order := model.PaymentOrder{
			ID: id, UserID: "rotation-user", IdempotencyKey: "rotation-idem-" + id, MerchantOrderNo: "rotation-merchant-" + id,
			ProductID: "product", ProductName: "积分", ProviderID: "wechat-native", PluginID: "plugin",
			ProviderConfigID: "config", ProviderConfigVersion: 1, AmountFen: 100, Currency: "CNY",
			ChargeAmountFen: 100, ChargeCurrency: "CNY", CreditsMicrocredits: 1_000_000, Status: model.PaymentOrderPending,
			ExpiresAt: expiresAt, LastQueriedAt: lastQueriedAt, CreatedAt: now.Add(-time.Hour), UpdatedAt: updatedAt,
		}
		if err := db.Create(&order).Error; err != nil {
			t.Fatal(err)
		}
	}
	failed := now.Add(-time.Minute)
	// Query path: an older order that already failed must not jump ahead of a never-queried order.
	makeOrder("query-old-failed", now.Add(time.Hour), now.Add(-time.Hour), &failed)
	makeOrder("query-new-never", now.Add(time.Hour), now.Add(-time.Minute), nil)
	queried, err := repo.PaymentOrdersNeedingQuery(now.Add(-30*time.Second), 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(queried) != 1 || queried[0].ID != "query-new-never" {
		t.Fatalf("query candidates = %#v, want never-queried order first", queried)
	}

	// Close path: restored failures get a fresh updated_at and move behind untouched expired orders.
	makeOrder("close-old-failed", now.Add(-10*time.Minute), now.Add(-time.Minute), nil)
	makeOrder("close-new-untouched", now.Add(-2*time.Minute), now.Add(-5*time.Minute), nil)
	claimed, err := repo.ClaimExpiredPaymentOrders(1)
	if err != nil {
		t.Fatal(err)
	}
	if len(claimed) != 1 || claimed[0].ID != "close-new-untouched" {
		t.Fatalf("close candidates = %#v, want untouched order before recently failed order", claimed)
	}
}

func TestUnresolvedPaymentOrderCandidateCountOverlapping(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	start := time.Date(2026, 9, 1, 0, 0, 0, 0, time.FixedZone("CST", 8*60*60))
	closedOrder := model.PaymentOrder{
		ID: "candidate-order", UserID: "candidate-user", IdempotencyKey: "candidate-idem", MerchantOrderNo: "candidate-merchant-order-0000000",
		ProductID: "product", ProductName: "积分", ProviderID: "alipay-page-pay", PluginID: "plugin", ProviderConfigID: "config", ProviderConfigVersion: 1,
		AmountFen: 100, Currency: "CNY", ChargeAmountFen: 100, ChargeCurrency: "CNY", CreditsMicrocredits: 1_000_000, Status: model.PaymentOrderClosed,
		ExpiresAt: start.Add(time.Hour), CreatedAt: start.Add(-time.Hour),
	}
	pendingOrder := closedOrder
	pendingOrder.ID = "pending-candidate-order"
	pendingOrder.IdempotencyKey = "pending-candidate-idem"
	pendingOrder.MerchantOrderNo = "pending-candidate-merchant-00000"
	pendingOrder.Status = model.PaymentOrderPending
	if err := db.Create(&closedOrder).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&pendingOrder).Error; err != nil {
		t.Fatal(err)
	}
	count, err := repo.UnresolvedPaymentOrderCandidateCountOverlapping("alipay-page-pay", start, start.AddDate(0, 0, 1))
	if err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("unresolved candidate count = %d", count)
	}
}

func TestAdminPaymentOrdersSearchUserIdentity(t *testing.T) {
	db := openPaymentTestDB(t)
	if err := db.AutoMigrate(&model.User{}); err != nil {
		t.Fatal(err)
	}
	users := []model.User{
		{ID: "user-alice", Username: "alice", DisplayName: "小林", Email: "alice@example.com"},
		{ID: "user-bob", Username: "bob", DisplayName: "小林", Email: "bob@example.com"},
	}
	if err := db.Create(&users).Error; err != nil {
		t.Fatal(err)
	}
	orders := []model.PaymentOrder{
		{ID: "a", UserID: "user-alice", MerchantOrderNo: "merchant-a", IdempotencyKey: "a", Status: model.PaymentOrderPending},
		{ID: "b", UserID: "user-bob", MerchantOrderNo: "merchant-b", IdempotencyKey: "b", Status: model.PaymentOrderClosed},
		{ID: "c", UserID: "missing-user", MerchantOrderNo: "merchant-c", IdempotencyKey: "c", Status: model.PaymentOrderClosed},
	}
	tradeNo := "trade-c"
	orders[2].ProviderTradeNo = &tradeNo
	if err := db.Create(&orders).Error; err != nil {
		t.Fatal(err)
	}
	repo := New(db)
	for _, tc := range []struct {
		keyword, status string
		total           int64
	}{
		{"ALICE@EXAMPLE.COM", "", 1}, {"alice", "", 1}, {"小林", "", 2},
		{"小林", "pending", 1}, {"alice", "closed", 0}, {"user-bob", "", 1},
		{"merchant-c", "", 1}, {"trade-c", "", 1}, {"missing-user", "", 1}, {"", "", 3},
	} {
		t.Run(tc.keyword+"/"+tc.status, func(t *testing.T) {
			items, total, err := repo.AdminPaymentOrders(PaymentOrderFilter{Status: tc.status, Keyword: tc.keyword}, 1, 0)
			if err != nil || total != tc.total || len(items) > 1 {
				t.Fatalf("got items=%d total=%d err=%v; want total=%d", len(items), total, err, tc.total)
			}
		})
	}
	identities, err := repo.UsersByIDs([]string{"user-alice", "missing-user"})
	if err != nil || len(identities) != 1 || identities["user-alice"].Email != "alice@example.com" {
		t.Fatalf("identities=%v err=%v", identities, err)
	}
}

func TestPaymentStorageBonusIsIncludedInSingleGrant(t *testing.T) {
	db := openPaymentTestDB(t)
	if err := db.AutoMigrate(&model.UserStorageGrant{}); err != nil {
		t.Fatal(err)
	}
	order := model.PaymentOrder{ID: "storage-order", UserID: "storage-user", IdempotencyKey: "storage-order", MerchantOrderNo: "storage-order", ProductID: "storage", ProductKind: model.TopupProductKindStorage, ProductRevision: 3, AmountFen: 100, Currency: "CNY", ChargeAmountFen: 100, ChargeCurrency: "CNY", StorageBytes: 12 << 30, BonusStorageBytes: 2 << 30, StorageDurationDays: 31, Status: model.PaymentOrderPending, ProviderID: "provider"}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	repo := New(db)
	evidence := PaymentEvidence{ProviderTradeNo: "storage-trade", AmountFen: 100, Currency: "CNY", PaidAt: time.Now().Add(-time.Hour)}
	for _, first := range []bool{true, false} {
		got, granted, err := repo.CompletePaymentOrder(order.ProviderID, order.MerchantOrderNo, evidence)
		if err != nil || granted != first || got.BonusStorageBytes != 2<<30 {
			t.Fatalf("first=%v grant=%v order=%+v err=%v", first, granted, got, err)
		}
	}
	var grants []model.UserStorageGrant
	if err := db.Find(&grants).Error; err != nil || len(grants) != 1 || grants[0].Bytes != 12<<30 || grants[0].DurationDays != 31 || grants[0].ExpiresAt == nil || !grants[0].ExpiresAt.Equal(grants[0].StartsAt.Add(31*24*time.Hour)) {
		t.Fatalf("storage total or duration changed: %+v %v", grants, err)
	}
}

func TestPaymentInvoiceOwnershipRevisionAndDeliveryLease(t *testing.T) {
	db := openPaymentTestDB(t)
	if err := db.AutoMigrate(&model.PaymentInvoiceRequest{}); err != nil {
		t.Fatal(err)
	}
	repo := New(db)
	for _, order := range []model.PaymentOrder{
		{ID: "paid", UserID: "owner", IdempotencyKey: "paid", MerchantOrderNo: "paid", ProductName: "Original", ProductKind: model.TopupProductKindCredits, Status: model.PaymentOrderCredited, ChargeAmountFen: 1001, ChargeCurrency: "CNY"},
		{ID: "pending", UserID: "owner", IdempotencyKey: "pending", MerchantOrderNo: "pending", Status: model.PaymentOrderPending, ChargeAmountFen: 1000},
	} {
		if err := db.Create(&order).Error; err != nil {
			t.Fatal(err)
		}
	}
	input := model.PaymentInvoiceRequest{BuyerType: "personal", InvoiceType: "ordinary", Title: "Owner", Email: "owner@example.invalid"}
	if _, err := repo.SavePaymentInvoiceApplication("other", "paid", 0, input); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("other owner: %v", err)
	}
	if _, err := repo.SavePaymentInvoiceApplication("owner", "pending", 0, input); !errors.Is(err, ErrInvoiceOrder) {
		t.Fatalf("unpaid: %v", err)
	}
	row, err := repo.SavePaymentInvoiceApplication("owner", "paid", 0, input)
	if err != nil || row.Revision != 1 || row.Order.ChargeAmountFen != 1001 {
		t.Fatalf("request=%+v err=%v", row, err)
	}
	if _, err := repo.SavePaymentInvoiceApplication("owner", "paid", 0, input); !errors.Is(err, ErrInvoiceChanged) {
		t.Fatalf("duplicate: %v", err)
	}
	if err := repo.UpdatePaymentInvoice(row.ID, 1, []string{"pending"}, map[string]any{"status": "processing"}); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.SavePaymentInvoiceApplication("owner", "paid", 2, input); !errors.Is(err, ErrInvoiceState) {
		t.Fatalf("processing editable: %v", err)
	}
	if err := repo.UpdatePaymentInvoice(row.ID, 2, []string{"processing"}, map[string]any{"status": "rejected", "rejection_reason": "Correct title"}); err != nil {
		t.Fatal(err)
	}
	input.Title = "Corrected"
	row, err = repo.SavePaymentInvoiceApplication("owner", "paid", 3, input)
	if err != nil || row.Revision != 4 || row.Status != "pending" || row.RejectionReason != "" {
		t.Fatalf("resubmit=%+v %v", row, err)
	}
	if err := repo.UpdatePaymentInvoice(row.ID, 4, []string{"pending"}, map[string]any{"status": "issued"}); err != nil {
		t.Fatal(err)
	}
	claimed, err := repo.ClaimPaymentInvoiceDelivery(row.ID, 5)
	if err != nil || claimed.DeliveryStatus != "sending" || claimed.Revision != 6 {
		t.Fatalf("claim=%+v %v", claimed, err)
	}
	if _, err := repo.ClaimPaymentInvoiceDelivery(row.ID, 5); !errors.Is(err, ErrInvoiceChanged) {
		t.Fatalf("duplicate send: %v", err)
	}
	past := time.Now().UTC().Add(-91 * time.Second)
	if err := db.Model(&model.PaymentInvoiceRequest{}).Where("id = ?", row.ID).UpdateColumn("sending_at", past).Error; err != nil {
		t.Fatal(err)
	}
	summaries, err := repo.PaymentInvoiceSummariesForOrders("owner", []string{"paid"})
	if err != nil || summaries["paid"].DeliveryStatus != "unknown" || summaries["paid"].Revision != 7 {
		t.Fatalf("lease=%+v %v", summaries, err)
	}
	if err := repo.FinishPaymentInvoiceDelivery(row.ID, claimed.SendingToken, "sent", ""); !errors.Is(err, ErrInvoiceChanged) {
		t.Fatalf("expired worker overwrote outcome: %v", err)
	}
	second, err := repo.ClaimPaymentInvoiceDelivery(row.ID, 7)
	if err != nil || second.SendingToken == claimed.SendingToken {
		t.Fatalf("new attempt=%+v %v", second, err)
	}
	if err := repo.FinishPaymentInvoiceDelivery(row.ID, second.SendingToken, "sent", ""); err != nil {
		t.Fatal(err)
	}
	stored, err := repo.PaymentInvoiceForOrder("owner", "paid")
	if err != nil || stored.Status != "issued" || stored.DeliveryStatus != "sent" || stored.SentAt == nil {
		t.Fatalf("sent=%+v %v", stored, err)
	}
	foreign, err := repo.PaymentInvoiceSummariesForOrders("other", []string{"paid"})
	if err != nil || len(foreign) != 0 {
		t.Fatalf("foreign summaries=%+v %v", foreign, err)
	}
	var count int64
	if err := db.Model(&model.PaymentInvoiceRequest{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("requests=%d %v", count, err)
	}
	var order model.PaymentOrder
	if err := db.First(&order, "id = ?", "paid").Error; err != nil || order.Status != model.PaymentOrderCredited || order.ChargeAmountFen != 1001 {
		t.Fatalf("payment changed=%+v %v", order, err)
	}
}

func openPaymentTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared&_busy_timeout=5000"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(
		&model.CreditAccount{}, &model.CreditLedgerEntry{}, &model.TopupProduct{},
		&model.PaymentProviderConfig{}, &model.PaymentOrder{}, &model.PaymentNotification{},
	); err != nil {
		t.Fatal(err)
	}
	return db
}
