package app

import (
	"encoding/json"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

// 目录始终来自系统渠道；空目录也要显式返回数组，不能被会话初始化判成畸形响应。
func TestModelCatalogAlwaysSerializesCollectionsAsArrays(t *testing.T) {
	for _, test := range []struct {
		name            string
		frontendEnabled bool
		wantSource      string
	}{
		{name: "逻辑模型开关不改变目录来源", frontendEnabled: true, wantSource: "system"},
		{name: "空的系统渠道目录", frontendEnabled: false, wantSource: "system"},
	} {
		t.Run(test.name, func(t *testing.T) {
			svc, db := newModelCatalogTestService(t)
			if test.frontendEnabled {
				if err := db.Create(&model.SystemSetting{Key: featureAvailabilitySettingKey, ValueJSON: `{"frontendModelsEnabled":true}`}).Error; err != nil {
					t.Fatal(err)
				}
			}

			catalog, err := svc.ModelCatalog(testGroupAccess(svc), nil)
			if err != nil {
				t.Fatal(err)
			}
			if string(catalog.Source) != test.wantSource {
				t.Fatalf("source = %q, want %q", catalog.Source, test.wantSource)
			}

			encoded, err := json.Marshal(catalog)
			if err != nil {
				t.Fatal(err)
			}
			var payload map[string]json.RawMessage
			if err := json.Unmarshal(encoded, &payload); err != nil {
				t.Fatal(err)
			}
			for _, key := range []string{"models", "channels"} {
				raw, present := payload[key]
				if !present || string(raw) == "null" {
					t.Fatalf("%s 集合没有序列化成数组：%s", key, encoded)
				}
			}
		})
	}
}

func newModelCatalogTestService(t *testing.T) (*Service, *gorm.DB) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if sqlDB, err := db.DB(); err == nil {
		sqlDB.SetMaxOpenConns(1)
	}
	if err := db.AutoMigrate(&model.SystemSetting{}, &model.AdminAuditEvent{}, &model.ModelChannel{}, &model.ChannelModel{}, &model.LogicalModel{}); err != nil {
		t.Fatal(err)
	}
	return New(repository.New(db), t.TempDir()), db
}

func TestFixedRequestTimePricingCatalogConversionAndIsolation(t *testing.T) {
	unit := int64(60)
	rule := model.TokenPriceRule{Enabled: true, Weekdays: []int{1}, Start: "00:00", End: "08:00", UnitPriceMicrocredits: &unit}
	tier := model.ChannelModelPriceTier{SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 100, Enabled: true, PriceConfigured: true, TokenPriceRulesEnabled: true, TokenPriceRules: []model.TokenPriceRule{rule}}
	channelModel := model.ChannelModel{ChannelID: "channel", Capability: "image", ModelKey: "image-model", PriceCurrency: model.PriceCurrencyUSD, PriceTiers: []model.ChannelModelPriceTier{tier}}
	access := &userGroupAccess{group: &resolvedUserGroup{UserGroup: model.UserGroup{Code: "vip", RatioBasisPoints: 8_000, PointsPerUSD: 7 * CreditScale, AllChannels: true}}, bypassVisibility: true}
	policy := CreditPolicy{DefaultMultiplierBPS: 5_000}
	svc := &Service{}
	public := PublicChannelModel{PriceTiers: []PublicChannelModelPriceTier{{BillingMode: "fixed_request", UnitPriceMicrocredits: 100, TokenPriceRules: publicTokenPriceRules("image", tier)}}}
	if err := svc.applyGroupCatalogPricing(policy, access, &channelModel, &public); err != nil {
		t.Fatal(err)
	}
	if public.PriceTiers[0].UnitPriceMicrocredits != 280 || *public.PriceTiers[0].TokenPriceRules[0].UnitPriceMicrocredits != 168 {
		t.Fatalf("system catalog conversion=%+v", public.PriceTiers[0])
	}
	cached := cachedLogicalModel{Model: model.LogicalModel{PricePolicy: "channel", Capability: "image"}, Routes: []cachedLogicalRoute{{Route: model.LogicalModelRoute{Enabled: true, Weight: 1}, ChannelModel: channelModel}}}
	converted, visible, err := svc.groupLogicalModel(policy, access, cached)
	if err != nil || !visible {
		t.Fatalf("visible=%v err=%v", visible, err)
	}
	logicalTiers := publicLogicalModelPriceTiers(converted)
	if len(logicalTiers) != 1 || len(logicalTiers[0].TokenPriceRules) != 1 || *logicalTiers[0].TokenPriceRules[0].UnitPriceMicrocredits != 168 {
		t.Fatalf("logical catalog=%+v", logicalTiers)
	}
	if unit != 60 || *cached.Routes[0].ChannelModel.PriceTiers[0].TokenPriceRules[0].UnitPriceMicrocredits != 60 {
		t.Fatal("catalog conversion mutated source price")
	}
	logicalTiers[0].TokenPriceRules[0].Weekdays[0] = 7
	if tier.TokenPriceRules[0].Weekdays[0] != 1 {
		t.Fatal("catalog shares weekday slice with cache")
	}
	// 同规格及基础价的线路也可能配置不同分时价，不能在公开目录中合并丢失。
	other := cached.Routes[0]
	other.ChannelModel.PriceTiers = append([]model.ChannelModelPriceTier(nil), other.ChannelModel.PriceTiers...)
	other.ChannelModel.PriceTiers[0].TokenPriceRules = publicTokenPriceRules("image", tier)
	*other.ChannelModel.PriceTiers[0].TokenPriceRules[0].UnitPriceMicrocredits = 90
	cached.Routes = append(cached.Routes, other)
	if got := publicLogicalModelPriceTiers(cached); len(got) != 2 {
		t.Fatalf("distinct schedules merged: %+v", got)
	}
	tier.TokenPriceRulesEnabled = false
	if got := publicTokenPriceRules("image", tier); len(got) != 0 {
		t.Fatalf("disabled rules published: %+v", got)
	}
	tier.TokenPriceRulesEnabled, tier.BillingMode = true, "per_second"
	if got := publicTokenPriceRules("video", tier); len(got) != 0 {
		t.Fatalf("per-second rules published: %+v", got)
	}
}
