package app

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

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

func TestMCPModelCatalogAndAccount(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	authorize := func(scopes ...string) *MCPAccessPrincipal {
		t.Helper()
		access, err := s.CreateMCPAccessToken("user", MCPAccessTokenInput{Name: "权限测试 " + strings.Join(scopes, ","), Scopes: scopes, ExpiresInDays: 1})
		if err != nil {
			t.Fatal(err)
		}
		principal, err := s.AuthenticateMCPAccessToken(access.Token)
		if err != nil {
			t.Fatal(err)
		}
		return principal
	}
	legacy, read, account := authorize("read"), authorize("read", "remake_read"), authorize("account")
	call := func(p *MCPAccessPrincipal, name, input string) map[string]any {
		t.Helper()
		value, err := s.MCPCallTool(t.Context(), p, name, json.RawMessage(input))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		raw, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		for _, hidden := range []string{"private-test", "受控测试", "passwordHash", "providerModelKey", "baseUrl", "apiKey", "tokenHash"} {
			if strings.Contains(string(raw), hidden) {
				t.Fatalf("%s disclosed %s", name, hidden)
			}
		}
		var result map[string]any
		if err = json.Unmarshal(raw, &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	deny := func(p *MCPAccessPrincipal, name, input string) {
		t.Helper()
		if _, err := s.MCPCallTool(t.Context(), p, name, json.RawMessage(input)); err == nil {
			t.Fatalf("%s accepted %s", name, input)
		}
	}
	deny(legacy, "model_catalog", "{}")
	deny(read, "account_balance", "{}")
	deny(read, "account_whoami", "{}")
	deny(account, "model_catalog", "{}")
	deny(account, "account_balance", `{"userId":"other"}`)
	if err := db.Model(&model.User{}).Where("id = ?", "user").Updates(map[string]any{"email": "private-test@example.invalid", "password_hash": "private-test"}).Error; err != nil {
		t.Fatal(err)
	}
	if user := call(account, "account_whoami", "{}"); user["userId"] != "user" || user["username"] != "user" {
		t.Fatalf("identity: %v", user)
	}
	if err := db.Model(&model.CreditAccount{}).Where("user_id = ?", "user").Updates(map[string]any{
		"gift_available_microcredits": 1, "topup_available_microcredits": 9996, "legacy_available_microcredits": 3,
		"reserved_microcredits": 9, "gift_reserved_microcredits": 2, "topup_reserved_microcredits": 3, "legacy_reserved_microcredits": 4,
		"image_available_microcredits": 20, "video_available_microcredits": 30, "image_reserved_microcredits": 5, "video_reserved_microcredits": 6,
	}).Error; err != nil {
		t.Fatal(err)
	}
	balance := call(account, "account_balance", "{}")
	total := balance["total"].(map[string]any)
	sources := balance["generalSources"].(map[string]any)
	if total["availableCredits"] != "0.01005" || total["reservedCredits"] != "0.00002" || sources["gift"].(map[string]any)["availableCredits"] != "0.000001" || sources["legacy"].(map[string]any)["reservedMicrocredits"] != float64(4) {
		t.Fatalf("balance: %v", balance)
	}

	if err := db.Model(&model.ModelChannel{}).Where("id = ?", "channel").Updates(map[string]any{"base_url": "https://private-test.invalid", "api_key": "private-test"}).Error; err != nil {
		t.Fatal(err)
	}
	spec := CapabilitySpec{Version: 1, Capability: "text", Inputs: map[string]InputConstraint{"image": {Max: 2}}}
	s.routeCatalogTTL = time.Hour
	s.routeCatalog = &routeCatalogSnapshot{LoadedAt: time.Now(), Ordered: []string{"logical"}, Models: map[string]cachedLogicalModel{
		"logical": {Model: model.LogicalModel{ID: "logical", Code: "logical", Name: "识图", Capability: "text", PricePolicy: "unified", BillingMode: "fixed_request", UnitPriceMicrocredits: 123},
			ProductSpec: spec, Routes: []cachedLogicalRoute{{Route: model.LogicalModelRoute{ID: "private-test", Weight: 1, Enabled: true}, CapabilitySpec: spec,
				ChannelModel: model.ChannelModel{ID: "private-test", ChannelID: "channel", Capability: "text", ModelKey: "private-test", Enabled: true}}}},
	}}
	const system = `{"selection":{"channelId":"channel","model":"text-test"}}`
	const logical = `{"selection":{"logicalModelId":"logical"}}`
	deny(read, "model_schema", logical)
	deny(read, "model_quote", logical)
	if catalog := call(read, "model_catalog", `{"source":"logical"}`); catalog["total"] != float64(0) {
		t.Fatalf("disabled logical models: %v", catalog)
	}
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	features := defaultFeatureAvailability()
	features.FrontendModelsEnabled = true
	if _, err := s.UpdateFeatureAvailability(admin, features); err != nil {
		t.Fatal(err)
	}
	if catalog := call(read, "model_catalog", `{"capability":"vision"}`); catalog["total"] != float64(1) || catalog["models"].([]any)[0].(map[string]any)["source"] != "logical" {
		t.Fatalf("vision filter: %v", catalog)
	}
	if catalog := call(read, "model_catalog", `{"source":"system","search":"TEXT-Test"}`); catalog["total"] != float64(1) {
		t.Fatalf("system filter: %v", catalog)
	}
	for selection, amount := range map[string]float64{system: 100, logical: 123} {
		schema := call(read, "model_schema", selection)
		if schema["capability"] != "text" || schema["options"] == nil || len(schema["priceTiers"].([]any)) != 1 {
			t.Fatalf("schema: %v", schema)
		}
		quote := call(read, "model_quote", selection)
		if quote["amountMicrocredits"] != amount || quote["amountCredits"] != amount/float64(CreditScale) || quote["binding"] != false || quote["taskSubmitted"] != false {
			t.Fatalf("quote: %v", quote)
		}
	}
	for _, invalid := range []string{
		`{"selection":{"model":"text-test"}}`,
		`{"selection":{"model":"text-test","channelId":"channel","logicalModelId":"logical"}}`,
		`{"selection":{"model":"text-test","channelId":"channel","apiKey":"ignored"}}`,
		`{"selection":{"model":"text-test","channelId":"channel"},"options":{"durationSeconds":5}}`,
	} {
		deny(read, "model_quote", invalid)
	}
	group, err := s.repo.UserGroupByCode(model.DefaultUserGroupCode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.UpdateUserGroup(admin, group.ID, UserGroupRequest{Name: "分组半价", RatioBasisPoints: 5000, AllChannels: true, PointsPerUSD: 7 * CreditScale, PointsPerCNY: CreditScale}); err != nil {
		t.Fatal(err)
	}
	for selection, amount := range map[string]float64{system: 50, logical: 62} {
		schema := call(read, "model_schema", selection)
		tier := schema["priceTiers"].([]any)[0].(map[string]any)
		quote := call(read, "model_quote", selection)
		if tier["unitPriceMicrocredits"] != amount || quote["amountMicrocredits"] != amount {
			t.Fatalf("group price: %v %v", tier, quote)
		}
	}
	features.CreditsEnabled = false
	if _, err := s.UpdateFeatureAvailability(admin, features); err != nil {
		t.Fatal(err)
	}
	if quote := call(read, "model_quote", system); quote["creditsEnabled"] != false || quote["amountMicrocredits"] != float64(0) {
		t.Fatalf("credits disabled: %v", quote)
	}
	if wallet := call(account, "account_balance", "{}"); wallet["creditsEnabled"] != false || wallet["total"] != nil {
		t.Fatalf("disabled wallet: %v", wallet)
	}
	for _, table := range []any{&model.BillingOrder{}, &model.Task{}, &model.MCPOperation{}, &model.CreditLedgerEntry{}} {
		var count int64
		if err := db.Model(table).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("read wrote %T: count=%d err=%v", table, count, err)
		}
	}
	if _, err = s.UpdateUserGroup(admin, group.ID, UserGroupRequest{Name: "受限", RatioBasisPoints: 10_000, PointsPerUSD: 7 * CreditScale, PointsPerCNY: CreditScale}); err != nil {
		t.Fatal(err)
	}
	if catalog := call(read, "model_catalog", "{}"); catalog["total"] != float64(0) {
		t.Fatalf("hidden models: %v", catalog)
	}
	for _, selection := range []string{system, logical} {
		deny(read, "model_schema", selection)
		deny(read, "model_quote", selection)
	}
}

func TestMCPModelQuoteIntent(t *testing.T) {
	video := mcpCatalogModel{Capability: "video", logical: &PublicLogicalModel{CapabilitySpec: CapabilitySpec{Operations: []string{"reference_to_video"}}}}
	args := map[string]any{"inputs": map[string]int{"video": 1}, "referenceVideoDurationsMs": []int64{2400}, "options": map[string]any{
		"resolution": "720p", "durationSeconds": 5, "generateAudio": false, "promptOptimization": true,
	}}
	intent, err := mcpModelQuoteIntent(video, args)
	if err != nil || intent.Operation != "reference_to_video" || intent.Options["videoSeconds"] != float64(5) || intent.Options["vquality"] != "720p" || intent.Options["videoPromptOptimization"] != true || intent.Options["videoGenerateAudio"] != false || len(intent.ReferenceVideoDurationsMs) != 1 {
		t.Fatalf("video intent: %+v %v", intent, err)
	}
	args["referenceVideoDurationsMs"] = []int64{2400, 2500}
	if _, err = mcpModelQuoteIntent(video, args); err == nil {
		t.Fatal("accepted mismatched reference durations")
	}
	intent, err = mcpModelQuoteIntent(mcpCatalogModel{Capability: "model"}, map[string]any{"inputs": map[string]int{"image": 2}, "options": map[string]any{"modelParameters": map[string]any{"texture": false}}})
	if err != nil || intent.Operation != "multiview_to_model" || intent.Options["texture"] != false {
		t.Fatalf("3D intent: %+v %v", intent, err)
	}
	for _, mode := range []string{"image", "audio"} {
		selected := mcpCatalogModel{Capability: mode, channel: &PublicChannelModel{CapabilityConfig: map[string]any{mode: map[string]any{"parameters": []any{map[string]any{"name": "preset"}}}}}}
		fields := map[string]any{"preset": "normal"}
		request := map[string]any{"options": map[string]any{mode + "Parameters": fields}}
		intent, err = mcpModelQuoteIntent(selected, request)
		if err != nil || mode == "image" && intent.Options["preset"] != "normal" || mode == "audio" && intent.AudioParameters["preset"] != "normal" {
			t.Fatalf("%s intent: %+v %v", mode, intent, err)
		}
		fields["unknown"] = true
		if _, err = mcpModelQuoteIntent(selected, request); err == nil {
			t.Fatal("accepted undeclared model options")
		}
	}
	if _, err = mcpModelQuoteIntent(mcpCatalogModel{Capability: "image"}, map[string]any{"options": map[string]any{"imageParameters": map[string]any{"apiKey": "x"}}}); err == nil {
		t.Fatal("accepted connection options")
	}
}
