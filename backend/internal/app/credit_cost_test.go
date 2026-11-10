package app

import (
	"encoding/json"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestCreditCostSnapshotPersistsWithoutChangingSalesOrPublicResponses(t *testing.T) {
	svc, db := newChannelModelTestService(t)
	if err := db.AutoMigrate(&model.SystemSetting{}, &model.BillingOrder{}); err != nil {
		t.Fatal(err)
	}
	ensureTestUsers(t, db, "user")
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	channel := model.ModelChannel{ID: "channel", Scope: model.ChannelScopeSystem, Name: "供应渠道", Enabled: true, ModelsJSON: `[]`}
	if err := db.Create(&channel).Error; err != nil {
		t.Fatal(err)
	}
	req := ChannelModelRequest{
		ModelKey: "model-a", DisplayName: "产品模型", ChannelLabel: "优惠渠道", Capability: "text", Protocol: string(model.ChannelInterfaceChatCompletion),
		CapabilityConfig: DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "model-a"),
		PriceTiers:       []ChannelModelPriceTierRequest{{BillingMode: "fixed_request", UnitPriceMicrocredits: 900_000, PriceConfigured: true, CostPricing: model.CreditCostPricing{Configured: true, UnitPriceMicrocredits: 123_456}}},
	}
	for _, actor := range []*model.User{nil, {ID: "user", Role: model.UserRoleUser}} {
		if _, err := svc.SaveAdminChannelModel(actor, channel.ID, "", req); err == nil {
			t.Fatal("non-admin wrote cost")
		}
		if _, err := svc.AdminChannelModels(actor, channel.ID); err == nil {
			t.Fatal("non-admin read cost")
		}
		if _, err := svc.AdminAPICallLogs(actor, APICallLogQuery{}); err == nil {
			t.Fatal("non-admin read request cost")
		}
	}
	saved, err := svc.SaveAdminChannelModel(admin, channel.ID, "", req)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := svc.AdminChannelModels(admin, channel.ID)
	if err != nil || len(rows) != 1 || rows[0].PriceTiers[0].CostPricing.UnitPriceMicrocredits != 123_456 {
		t.Fatalf("persisted cost: %#v %v", rows, err)
	}
	order, err := svc.newBillingOrder("user", "task", "request", channel.ID, saved.ModelKey, "text", "test", 1, tokenBillingEstimate{})
	if err != nil {
		t.Fatal(err)
	}
	if order.AmountMicrocredits != 900_000 || order.CostPricing.UnitPriceMicrocredits != 123_456 {
		t.Fatalf("sales/cost snapshot: %#v", order)
	}
	if err := db.Create(order).Error; err != nil {
		t.Fatal(err)
	}
	req.PriceTiers[0].CostPricing.UnitPriceMicrocredits = 654_321
	if _, err := svc.SaveAdminChannelModel(admin, channel.ID, saved.ID, req); err != nil {
		t.Fatal(err)
	}
	var historical model.BillingOrder
	if err := db.First(&historical, "id = ?", order.ID).Error; err != nil {
		t.Fatal(err)
	}
	historical.Status = model.BillingStatusSettled
	cost, err := billingCreditCost(historical)
	if err != nil || cost == nil || *cost != 123_456 {
		t.Fatalf("historical cost changed: %v %v", cost, err)
	}
	catalog, err := svc.ModelCatalog(testGroupAccess(svc), nil)
	if err != nil {
		t.Fatal(err)
	}
	public := publicChannel(channel, false, []model.ChannelModel{*saved})
	for _, value := range []any{saved, saved.PriceTiers, order, catalog, public, quoteFromOrder("", order, tokenBillingEstimate{})} {
		encoded, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		for _, forbidden := range []string{"costPricing", "costConfigured", "CostPricing", "123456", "654321"} {
			if strings.Contains(string(encoded), forbidden) {
				t.Fatalf("cost leaked into %T: %s", value, encoded)
			}
		}
	}
	// The catalog must not query logical models, even if their old feature flag is enabled.
	if err := db.Create(&model.SystemSetting{Key: featureAvailabilitySettingKey, ValueJSON: `{"frontendModelsEnabled":true}`}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Migrator().DropTable(&model.LogicalModel{}); err != nil {
		t.Fatal(err)
	}
	catalog, err = svc.ModelCatalog(testGroupAccess(svc), nil)
	if err != nil || catalog.Source != ModelCatalogSourceSystem || len(catalog.Channels) != 1 {
		t.Fatalf("catalog depends on logical models: %#v %v", catalog, err)
	}
}

func TestBillingCreditCostUsesExactUsageAndIgnoresSalesMultiplier(t *testing.T) {
	for _, tc := range []struct {
		name, mode, capability                         string
		quantity, input, output, cached, formula, want int64
		usage                                          bool
	}{
		{name: "request", mode: "fixed_request", quantity: 1, want: 90_000},
		{name: "seconds", mode: "per_second", quantity: 15, want: 1_350_000},
		{name: "text cached tokens", mode: "token", capability: "text", input: 1_000_000, output: 500_000, cached: 200_000, usage: true, want: 1_820_000},
		{name: "video formula", mode: "token", capability: "video", formula: 250_000, want: 500_000},
		{name: "video provider", mode: "token", capability: "video", output: 100_000, formula: 250_000, usage: true, want: 200_000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			order := model.BillingOrder{Status: model.BillingStatusSettled, Capability: tc.capability, InputTokens: tc.input, OutputTokens: tc.output, CachedTokens: tc.cached, UsageAvailable: tc.usage, MultiplierBasisPoints: 30_000, ChargeLimitMicrocredits: 1,
				BillingCostSnapshot: model.BillingCostSnapshot{CostBillingMode: tc.mode, CostQuantity: tc.quantity, CostVideoFormulaTokens: tc.formula,
					CostPricing: model.CreditCostPricing{Configured: true, UnitPriceMicrocredits: 90_000, InputTokenPriceMicrocredits: 1_000_000, OutputTokenPriceMicrocredits: 2_000_000, CachedTokenPriceMicrocredits: 100_000}}}
			got, err := billingCreditCost(order)
			if err != nil || got == nil || *got != tc.want {
				t.Fatalf("cost=%v want=%d err=%v", got, tc.want, err)
			}
			order.CostPricing = model.CreditCostPricing{Configured: true}
			got, err = billingCreditCost(order)
			if err != nil || got == nil || *got != 0 {
				t.Fatal("explicit zero cost must remain available")
			}
			for _, status := range []model.BillingStatus{model.BillingStatusReserved, model.BillingStatusRunning, model.BillingStatusRefunded, model.BillingStatusUncertain} {
				order.Status = status
				got, err = billingCreditCost(order)
				if err != nil || got != nil {
					t.Fatalf("unsettled cost fabricated for %s", status)
				}
			}
		})
	}
}

func TestCreditCostRejectsInvalidPrices(t *testing.T) {
	for _, price := range []int64{-1, 1_000_000_000_001} {
		if err := validateCreditCostPricing("text", "fixed_request", model.CreditCostPricing{Configured: true, UnitPriceMicrocredits: price}); err == nil {
			t.Fatalf("accepted cost %d", price)
		}
	}
	if err := validateCreditCostPricing("video", "token", model.CreditCostPricing{Configured: true, InputTokenPriceMicrocredits: 1}); err == nil {
		t.Fatal("accepted video input cost")
	}
}

func TestBillingCreditCostAggregatesEcommerceAttempts(t *testing.T) {
	receipts := []model.TextAttemptCost{
		{AttemptID: "rejected", Submitted: true, NoCharge: true},
		{AttemptID: "primary-batch", Submitted: true, Status: "failed", ChargeKnown: true, Requests: 2, BillingMode: "fixed_request", CostPricing: model.CreditCostPricing{Configured: true, UnitPriceMicrocredits: 100_000}},
		{AttemptID: "backup-batch", Submitted: true, Status: "succeeded", Requests: 1, BillingMode: "token", UsageKnown: true, InputTokens: 1_000_000, OutputTokens: 100_000, CachedTokens: 200_000, CacheWriteTokens: 100_000,
			CostPricing: model.CreditCostPricing{Configured: true, InputTokenPriceMicrocredits: 1_000_000, OutputTokenPriceMicrocredits: 2_000_000, CachedTokenPriceMicrocredits: 100_000, CacheWriteTokenPriceMicrocredits: 500_000}},
	}
	encoded, err := json.Marshal(receipts)
	if err != nil {
		t.Fatal(err)
	}
	order := model.BillingOrder{Status: model.BillingStatusSettled, ChargeLimitSet: true, ChargeLimitMicrocredits: 1,
		BillingCostSnapshot: model.BillingCostSnapshot{CostAttemptsJSON: string(encoded), CostPricing: model.CreditCostPricing{Configured: true, UnitPriceMicrocredits: 99}}}
	cost, err := billingCreditCost(order)
	if err != nil || cost == nil || *cost != 1_170_000 {
		t.Fatalf("attempt cost = %v, err=%v", cost, err)
	}
	for _, value := range []any{order, model.RouteAttempt{ExecutionJSON: string(encoded)}} {
		public, err := json.Marshal(value)
		if err != nil || strings.Contains(string(public), "costPricing") || strings.Contains(string(public), "primary-batch") {
			t.Fatalf("supplier receipt leaked: %s, err=%v", public, err)
		}
	}
}

func TestBillingCreditCostKeepsUnknownEcommerceAttemptsUnknown(t *testing.T) {
	for _, receipt := range []model.TextAttemptCost{
		{AttemptID: "timeout", Submitted: true, Requests: 1, Status: "failed", BillingMode: "fixed_request", CostPricing: model.CreditCostPricing{Configured: true, UnitPriceMicrocredits: 100}},
		{AttemptID: "missing-usage", Submitted: true, Requests: 1, Status: "succeeded", BillingMode: "token", CostPricing: model.CreditCostPricing{Configured: true, InputTokenPriceMicrocredits: 100}},
		{AttemptID: "missing-price", Submitted: true, Requests: 1, Status: "succeeded", BillingMode: "fixed_request"},
	} {
		t.Run(receipt.AttemptID, func(t *testing.T) {
			encoded, err := json.Marshal([]model.TextAttemptCost{receipt})
			if err != nil {
				t.Fatal(err)
			}
			cost, err := billingCreditCost(model.BillingOrder{Status: model.BillingStatusSettled, BillingCostSnapshot: model.BillingCostSnapshot{CostAttemptsJSON: string(encoded)}})
			if err != nil || cost != nil {
				t.Fatalf("unknown supplier cost became %v, err=%v", cost, err)
			}
		})
	}
}
