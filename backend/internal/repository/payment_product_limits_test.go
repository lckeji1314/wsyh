package repository

import (
	"errors"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

func paymentLimitTestOrder(id, productID string) *model.PaymentOrder {
	return &model.PaymentOrder{
		ID: id, UserID: "user-1", IdempotencyKey: "idem-" + id, MerchantOrderNo: "merchant-" + id,
		ProductID: productID, ProductKind: model.TopupProductKindCredits, ProductRevision: 1, ProductName: "每周积分包", ProviderID: "wechat-native", PluginID: "plugin-1",
		ProviderConfigID: "config-1", ProviderConfigVersion: 1, AmountFen: 100, Currency: "CNY", ChargeAmountFen: 100, ChargeCurrency: "CNY",
		CreditsMicrocredits: 100_000_000, Status: model.PaymentOrderCreated, ExpiresAt: time.Now().Add(time.Hour),
	}
}

// 周期限购必须把未关闭的待付款订单计入名额，否则先建多笔再逐笔付款可以全部入账。
func TestPeriodicPurchaseLimitCountsUnpaidOrders(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	product := model.TopupProduct{ID: "weekly", Name: "每周积分包", AmountFen: 100, CreditsMicrocredits: 100_000_000, Enabled: true, SaleStrategy: model.TopupSaleStrategyPeriodic, PeriodDays: 7, PeriodPurchaseLimit: 1}
	if err := db.Create(&product).Error; err != nil {
		t.Fatal(err)
	}
	first := paymentLimitTestOrder("order-1", product.ID)
	if _, created, err := repo.CreatePaymentOrderWithProductReservation(first); err != nil || !created {
		t.Fatalf("first order created=%v err=%v", created, err)
	}
	if _, _, err := repo.CreatePaymentOrderWithProductReservation(paymentLimitTestOrder("order-2", product.ID)); !errors.Is(err, ErrTopupUnavailable) {
		t.Fatalf("second unpaid order error = %v, want %v", err, ErrTopupUnavailable)
	}

	// 同一幂等键重试拿回原订单，不被限购拦下。
	retry := paymentLimitTestOrder("order-retry", product.ID)
	retry.IdempotencyKey = first.IdempotencyKey
	existing, created, err := repo.CreatePaymentOrderWithProductReservation(retry)
	if err != nil || created || existing.ID != first.ID {
		t.Fatalf("idempotent retry = %#v created=%v err=%v", existing, created, err)
	}

	// 关单后名额释放。
	if err := repo.MarkPaymentOrderClosed(first.ID, "CLOSED"); err != nil {
		t.Fatal(err)
	}
	if _, created, err := repo.CreatePaymentOrderWithProductReservation(paymentLimitTestOrder("order-3", product.ID)); err != nil || !created {
		t.Fatalf("order after close created=%v err=%v", created, err)
	}
}

// 商品更新在锁内按最新库存计算，不能把并发下单扣减的库存写回旧值。
func TestUpdateTopupProductKeepsConcurrentStockReservation(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	product := model.TopupProduct{ID: "stock", Name: "限量", AmountFen: 100, CreditsMicrocredits: 100_000_000, Enabled: true, SaleStrategy: model.TopupSaleStrategyInventory, StockTotal: 5, StockRemaining: 5}
	if err := db.Create(&product).Error; err != nil {
		t.Fatal(err)
	}
	// 管理员先读到剩余 5，随后用户下单把库存扣成 4，管理员再保存（只改名称）。
	stale, err := repo.TopupProduct(product.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, created, err := repo.CreatePaymentOrderWithProductReservation(paymentLimitTestOrder("order-1", product.ID)); err != nil || !created {
		t.Fatalf("reserve stock created=%v err=%v", created, err)
	}
	err = repo.UpdateTopupProduct(product.ID, func(existing *model.TopupProduct) (*model.TopupProduct, error) {
		next := *stale
		next.Name = "限量（改名）"
		next.StockRemaining = existing.StockRemaining
		return &next, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	updated, err := repo.TopupProduct(product.ID)
	if err != nil {
		t.Fatal(err)
	}
	if updated.Name != "限量（改名）" || updated.StockRemaining != 4 || updated.Revision != 2 {
		t.Fatalf("updated product = name %q remaining %d, want renamed with remaining 4", updated.Name, updated.StockRemaining)
	}
	if err := repo.UpdateTopupProduct(product.ID, func(*model.TopupProduct) (*model.TopupProduct, error) { return stale, nil }); !errors.Is(err, ErrPaymentProductChanged) {
		t.Fatalf("stale administrator write accepted: %v", err)
	}
	if _, _, err := repo.CreatePaymentOrderWithProductReservation(paymentLimitTestOrder("stale-order", product.ID)); !errors.Is(err, ErrPaymentProductChanged) {
		t.Fatalf("stale purchase accepted: %v", err)
	}
	retry := paymentLimitTestOrder("retry", product.ID)
	retry.IdempotencyKey = "idem-order-1"
	retry.ProductRevision = 2
	if got, created, err := repo.CreatePaymentOrderWithProductReservation(retry); err != nil || created || got.ID != "order-1" || got.ProductRevision != 1 {
		t.Fatalf("idempotent retry changed old purchase: %+v %v %v", got, created, err)
	}
	updated, err = repo.TopupProduct(product.ID)
	if err != nil || updated.StockRemaining != 4 || updated.Revision != 2 {
		t.Fatalf("failed writes changed stock/revision: %+v %v", updated, err)
	}
}

func TestTopupProductFeaturedSwitchIsAtomicAndScopedByKind(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	for _, product := range []model.TopupProduct{
		{ID: "basic", Kind: model.TopupProductKindCredits, Featured: true},
		{ID: "space", Kind: model.TopupProductKindStorage, Featured: true},
		{ID: "pro", Kind: model.TopupProductKindCredits, Featured: true},
	} {
		if err := repo.CreateTopupProduct(&product); err != nil {
			t.Fatal(err)
		}
	}
	check := func(id string, featured bool, revision int64) {
		t.Helper()
		product, err := repo.TopupProduct(id)
		if err != nil || product.Featured != featured || product.Revision != revision {
			t.Fatalf("product %s: got %+v, %v, want featured=%v revision=%d", id, product, err, featured, revision)
		}
	}
	check("basic", false, 2)
	check("pro", true, 1)
	check("space", true, 1)

	// 插入失败时，同一事务内对原主推的修改也必须回滚。
	if err := repo.CreateTopupProduct(&model.TopupProduct{ID: "basic", Kind: model.TopupProductKindCredits, Featured: true}); err == nil {
		t.Fatal("duplicate product accepted")
	}
	check("pro", true, 1)
	if err := repo.UpdateTopupProduct("basic", func(existing *model.TopupProduct) (*model.TopupProduct, error) {
		existing.Featured = true
		return existing, nil
	}); err != nil {
		t.Fatal(err)
	}
	check("basic", true, 3)
	check("pro", false, 2)
	check("space", true, 1)
}

func TestTimedProductKeepsExistingOrderAfterSaleEnds(t *testing.T) {
	db := openPaymentTestDB(t)
	repo := New(db)
	start, end := time.Now().Add(-time.Hour), time.Now().Add(time.Hour)
	product := model.TopupProduct{ID: "timed", Name: "Offer", Kind: model.TopupProductKindCredits, AmountFen: 100, CreditsMicrocredits: 100_000_000, BonusCreditsMicrocredits: 20_000_000, ReferenceAmountFen: 200, Enabled: true, SaleStrategy: model.TopupSaleStrategyTimed, SaleStartAt: &start, SaleEndAt: &end}
	if err := repo.CreateTopupProduct(&product); err != nil {
		t.Fatal(err)
	}
	order := paymentLimitTestOrder("reserved-offer", product.ID)
	order.ReferenceAmountFen, order.BonusCreditsMicrocredits = product.ReferenceAmountFen, product.BonusCreditsMicrocredits
	if _, created, err := repo.CreatePaymentOrderWithProductReservation(order); err != nil || !created {
		t.Fatalf("offer order: %v %v", created, err)
	}
	if err := repo.UpdateTopupProduct(product.ID, func(existing *model.TopupProduct) (*model.TopupProduct, error) {
		next := *existing
		past := time.Now().Add(-time.Second)
		next.SaleEndAt = &past
		next.AmountFen, next.CreditsMicrocredits, next.BonusCreditsMicrocredits = 300, 500_000_000, 0
		return &next, nil
	}); err != nil {
		t.Fatal(err)
	}
	for _, revision := range []int64{0, 1, 2} {
		attempt := paymentLimitTestOrder("after-end", product.ID)
		attempt.ProductRevision = revision
		_, _, err := repo.CreatePaymentOrderWithProductReservation(attempt)
		want := ErrPaymentProductChanged
		if revision == 2 {
			want = ErrTopupUnavailable
		}
		if !errors.Is(err, want) {
			t.Fatalf("revision=%d err=%v want=%v", revision, err, want)
		}
	}
	retry := paymentLimitTestOrder("retry", product.ID)
	retry.IdempotencyKey, retry.ProductRevision = order.IdempotencyKey, 2
	stored, created, err := repo.CreatePaymentOrderWithProductReservation(retry)
	if err != nil || created || stored.AmountFen != 100 || stored.ReferenceAmountFen != 200 || stored.BonusCreditsMicrocredits != 20_000_000 || stored.CreditsMicrocredits != 100_000_000 {
		t.Fatalf("old snapshot: %+v %v %v", stored, created, err)
	}
	evidence := PaymentEvidence{ProviderTradeNo: "late-offer-paid", AmountFen: 100, Currency: "CNY"}
	if _, granted, err := repo.CompletePaymentOrder(order.ProviderID, order.MerchantOrderNo, evidence); err != nil || !granted {
		t.Fatalf("late payment: %v %v", granted, err)
	}
	if _, granted, err := repo.CompletePaymentOrder(order.ProviderID, order.MerchantOrderNo, evidence); err != nil || granted {
		t.Fatalf("duplicate payment: %v %v", granted, err)
	}
	var account model.CreditAccount
	if err := db.First(&account, "user_id = ?", order.UserID).Error; err != nil || account.AvailableMicrocredits != 100_000_000 {
		t.Fatalf("bonus counted twice or current offer applied: %+v %v", account, err)
	}
}
