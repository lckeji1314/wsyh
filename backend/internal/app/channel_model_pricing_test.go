package app

import (
	"encoding/json"
	"errors"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

func TestModelPriceTierSelectorValidation(t *testing.T) {
	request := ChannelModelRequest{PriceTiers: []ChannelModelPriceTierRequest{
		{Selector: map[string]string{"operation": "image_to_model", "texture": "false"}},
		{Selector: map[string]string{"operation": "image_to_model", "texture_quality": "standard"}},
	}}
	nextID := func(string) (string, error) { return newID(), nil }
	tiers, err := normalizeChannelModelPriceTiersWithIDs(request, "model", "cangyuan-tripo3d-tp1", "tp1-tripo3d-p2", nextID)
	if err != nil || len(tiers) != 2 {
		t.Fatalf("mutually exclusive texture tiers = %v %v", tiers, err)
	}
	for _, invalid := range []map[string]string{
		{"texture": "false", "texture_quality": "detailed"}, {"texture": "false", "pbr": "false"}, {"seed": "1"}, {"geometry_quality": "detailed"}, {"texture_quality": "fast"}, {"texture": "on"},
	} {
		request.PriceTiers = []ChannelModelPriceTierRequest{{Selector: invalid}}
		if _, err := normalizeChannelModelPriceTiersWithIDs(request, "model", "cangyuan-tripo3d-tp1", "tp1-tripo3d-p2", nextID); err == nil {
			t.Fatalf("invalid tier accepted: %v", invalid)
		}
	}
	request.PriceTiers = []ChannelModelPriceTierRequest{{ProviderModelKey: "trellis", Selector: map[string]string{"operation": "text_to_model"}}}
	if _, err := normalizeChannelModelPriceTiersWithIDs(request, "model", "cangyuan-trellis", "trellis", nextID); err == nil {
		t.Fatal("Trellis accepted a text-only price tier")
	}
}

func TestNormalizeFixedRequestTimePriceRules(t *testing.T) {
	price, zero, negative, excessive := int64(6*CreditScale), int64(0), int64(-1), int64(1_000_000*CreditScale+1)
	valid := model.TokenPriceRule{Enabled: true, Weekdays: []int{7, 1, 1}, Start: "00:00", End: "24:00", UnitPriceMicrocredits: &price}
	for _, capability := range []string{"image", "text", "video", "audio"} {
		rules, err := normalizeTokenPriceRules(capability, "fixed_request", true, []model.TokenPriceRule{valid})
		if err != nil || len(rules) != 1 || *rules[0].UnitPriceMicrocredits != price || len(rules[0].Weekdays) != 2 || rules[0].Weekdays[0] != 1 {
			t.Fatalf("%s: rules=%+v err=%v", capability, rules, err)
		}
	}
	for _, test := range []struct {
		name      string
		change    func(*model.TokenPriceRule)
		wantError bool
	}{
		{"zero", func(r *model.TokenPriceRule) { r.UnitPriceMicrocredits = &zero }, false},
		{"missing", func(r *model.TokenPriceRule) { r.UnitPriceMicrocredits = nil }, true},
		{"negative", func(r *model.TokenPriceRule) { r.UnitPriceMicrocredits = &negative }, true},
		{"excessive", func(r *model.TokenPriceRule) { r.UnitPriceMicrocredits = &excessive }, true},
		{"context", func(r *model.TokenPriceRule) { r.MaxInputTokens = 100 }, true},
		{"token-price", func(r *model.TokenPriceRule) { r.InputTokenPriceMicrocredits = 1 }, true},
		{"cross-midnight", func(r *model.TokenPriceRule) { r.Start, r.End = "20:00", "08:00" }, true},
		{"empty-period", func(r *model.TokenPriceRule) { r.End = r.Start }, true},
		{"invalid-weekday", func(r *model.TokenPriceRule) { r.Weekdays = []int{0} }, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			rule := valid
			test.change(&rule)
			_, err := normalizeTokenPriceRules("image", "fixed_request", true, []model.TokenPriceRule{rule})
			if (err != nil) != test.wantError {
				t.Fatalf("error=%v wantError=%v", err, test.wantError)
			}
		})
	}
	if _, err := normalizeTokenPriceRules("video", "per_second", true, []model.TokenPriceRule{valid}); err == nil {
		t.Fatal("per-second rules accepted")
	}
	if _, err := normalizeTokenPriceRules("text", "token", true, []model.TokenPriceRule{valid}); err == nil {
		t.Fatal("token rule accepted a per-request price")
	}
	valid.UnitPriceMicrocredits = nil
	valid.InputTokenPriceMicrocredits = 100
	if _, err := normalizeTokenPriceRules("text", "token", true, []model.TokenPriceRule{valid}); err != nil {
		t.Fatalf("existing token rule rejected: %v", err)
	}
	for _, raw := range []string{`{}`, `{"unitPriceMicrocredits":null}`, `{"unitPriceMicrocredits":0}`} {
		var rule model.TokenPriceRule
		if err := json.Unmarshal([]byte(raw), &rule); err != nil {
			t.Fatal(err)
		}
		if (rule.UnitPriceMicrocredits != nil) != (raw == `{"unitPriceMicrocredits":0}`) {
			t.Fatalf("missing price became free: %s", raw)
		}
	}
}

func TestAudioOutputDurationPricingRequiresAudioOutput(t *testing.T) {
	for _, output := range []string{"audio", "mixed", "text", "data", "file"} {
		for _, mode := range []string{"fixed_request", "per_second"} {
			raw := `{"version":1,"audio":{"output":"` + output + `","references":{}}}`
			err := validateChannelModelTierCapabilities([]model.ChannelModelPriceTier{{BillingMode: mode}}, raw, "audio", "test-audio")
			wantError := mode == "per_second" && output != "audio" && output != "mixed"
			if (err != nil) != wantError {
				t.Fatalf("%s/%s: err=%v", output, mode, err)
			}
		}
	}
}

func seedRepricingModels(t *testing.T) (*Service, *gorm.DB, *model.User) {
	t.Helper()
	svc, db := newChannelModelTestService(t)
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	if err := db.Create(&model.ModelChannel{ID: "channel", UserID: admin.ID, Scope: model.ChannelScopeSystem, Enabled: true}).Error; err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"a", "b"} {
		item := model.ChannelModel{ID: id, ChannelID: "channel", ModelKey: id, DisplayName: id, Capability: "text", Protocol: model.ChannelInterfaceChatCompletion, BillingMode: "fixed_request", Enabled: true, PriceConfigured: true, PriceVersion: 1, UnitPriceMicrocredits: 9}
		tier := model.ChannelModelPriceTier{ID: "tier-" + id, ChannelModelID: id, SelectorKey: "{}", SelectorJSON: "{}", Resolution: "*", BillingMode: "fixed_request", Enabled: true, PriceConfigured: true, PriceVersion: 1, UnitPriceMicrocredits: 9, CostPricing: model.CreditCostPricing{Configured: true, UnitPriceMicrocredits: 1_000_000}}
		if err := db.Create(&item).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&tier).Error; err != nil {
			t.Fatal(err)
		}
	}
	return svc, db, admin
}

func repricingRequest(id string, price int64) ChannelModelRepriceRequest {
	return ChannelModelRepriceRequest{ModelID: id, PriceVersion: 1, PriceTiers: []ChannelModelTierRepriceRequest{{ID: "tier-" + id, PriceVersion: 1, Prices: map[string]*int64{"unitPriceMicrocredits": &price}}}}
}

func TestRepriceReferenceVideoPricesAreAtomicAndPreserveCosts(t *testing.T) {
	for _, mode := range []string{"per_second", "token"} {
		t.Run(mode, func(t *testing.T) {
			svc, db, admin := seedRepricingModels(t)
			if err := db.Model(&model.ChannelModel{}).Where("id = ?", "b").Updates(map[string]any{"capability": "video", "protocol": model.ChannelInterfaceNewAPIVideo, "reference_video_billing": true}).Error; err != nil {
				t.Fatal(err)
			}
			cost := model.CreditCostPricing{Configured: true}
			var storedTier model.ChannelModelPriceTier
			if err := db.First(&storedTier, "id = ?", "tier-b").Error; err != nil {
				t.Fatal(err)
			}
			storedTier.BillingMode, storedTier.UnitPriceMicrocredits, storedTier.CostPricing = mode, 0, cost
			if err := db.Save(&storedTier).Error; err != nil {
				t.Fatal(err)
			}
			baseKey, refKey := "unitPriceMicrocredits", "referenceVideoUnitPriceMicrocredits"
			if mode == "token" {
				baseKey, refKey = "outputTokenPriceMicrocredits", "referenceVideoOutputTokenPriceMicrocredits"
			}
			zero, paid, reference := int64(0), int64(20), int64(30)
			req := repricingRequest("b", 0)
			req.PriceTiers[0].Prices = map[string]*int64{baseKey: &paid, refKey: &zero}
			if n, err := svc.RepriceAdminChannelModels(admin, "channel", []ChannelModelRepriceRequest{repricingRequest("a", 42), req}); err == nil || n != 0 {
				t.Fatalf("paid base without reference accepted: %d %v", n, err)
			}
			a, _ := svc.repo.ChannelModelByID("channel", "a")
			if a.UnitPriceMicrocredits != 9 || a.PriceVersion != 1 {
				t.Fatal("failed batch partially wrote sibling")
			}
			req.PriceTiers[0].Prices[baseKey] = &zero
			if _, err := svc.RepriceAdminChannelModels(admin, "channel", []ChannelModelRepriceRequest{req}); err != nil {
				t.Fatalf("free reference rejected: %v", err)
			}
			req.PriceVersion, req.PriceTiers[0].PriceVersion = 2, 2
			req.PriceTiers[0].Prices = map[string]*int64{baseKey: &paid, refKey: &reference}
			if _, err := svc.RepriceAdminChannelModels(admin, "channel", []ChannelModelRepriceRequest{req}); err != nil {
				t.Fatal(err)
			}
			item, err := svc.repo.ChannelModelByID("channel", "b")
			if err != nil {
				t.Fatal(err)
			}
			tier := item.PriceTiers[0]
			if tier.CostPricing != cost || tier.PriceVersion != 3 || item.PriceVersion != 3 {
				t.Fatalf("cost/version changed unexpectedly: %#v", tier)
			}
			if (mode == "per_second" && (tier.UnitPriceMicrocredits != paid || tier.ReferenceVideoUnitPriceMicrocredits != reference)) || (mode == "token" && (tier.OutputTokenPriceMicrocredits != paid || tier.ReferenceVideoOutputTokenPriceMicrocredits != reference)) {
				t.Fatalf("reference price not persisted: %#v", tier)
			}
			if _, err := svc.RepriceAdminChannelModels(admin, "channel", []ChannelModelRepriceRequest{req}); err == nil {
				t.Fatal("stale reprice accepted")
			}
		})
	}
}

func TestRepriceAdminChannelModelsPreservesFinalManualPrices(t *testing.T) {
	svc, db, admin := seedRepricingModels(t)
	disabled := model.ChannelModelPriceTier{ID: "disabled", ChannelModelID: "a", SelectorKey: `{"quality":"high"}`, Enabled: false, UnitPriceMicrocredits: 99, PriceVersion: 7}
	if err := db.Create(&disabled).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "b").Update("enabled", false).Error; err != nil {
		t.Fatal(err)
	}
	requests := []ChannelModelRepriceRequest{repricingRequest("a", 1_250_000), repricingRequest("b", 1_370_000)}
	updated, err := svc.RepriceAdminChannelModels(admin, "channel", requests)
	if err != nil || updated != 2 {
		t.Fatalf("updated=%d err=%v", updated, err)
	}
	for _, request := range requests {
		item, err := svc.repo.ChannelModelByID("channel", request.ModelID)
		if err != nil {
			t.Fatal(err)
		}
		want := *request.PriceTiers[0].Prices["unitPriceMicrocredits"]
		if item.UnitPriceMicrocredits != want || item.PriceVersion != 2 || item.Enabled != (item.ID == "a") {
			t.Fatalf("model=%+v", item)
		}
		for _, tier := range item.PriceTiers {
			if tier.ID == "disabled" {
				if tier.UnitPriceMicrocredits != 99 || tier.PriceVersion != 7 || tier.Enabled {
					t.Fatalf("disabled=%+v", tier)
				}
			} else if tier.UnitPriceMicrocredits != want || tier.PriceVersion != 2 || tier.CostPricing.UnitPriceMicrocredits != 1_000_000 {
				t.Fatalf("tier=%+v", tier)
			}
		}
	}
	if _, err := svc.RepriceAdminChannelModels(admin, "channel", requests); err == nil {
		t.Fatal("stale preview accepted")
	}
}

func TestRepriceAdminChannelModelsMultipleSpecifications(t *testing.T) {
	svc, db, admin := seedRepricingModels(t)
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "a").Updates(map[string]any{
		"capability": "image", "protocol": model.ChannelInterfaceOpenAIImage,
	}).Error; err != nil {
		t.Fatal(err)
	}
	request := repricingRequest("a", 4_000)
	for _, spec := range []struct {
		id    string
		price int64
	}{{"2K", 5_500}, {"4K", 6_000}} {
		tier := model.ChannelModelPriceTier{ID: spec.id, ChannelModelID: "a", SelectorKey: `{"vquality":"` + spec.id + `"}`,
			SelectorJSON: `{"vquality":"` + spec.id + `"}`, Resolution: spec.id, BillingMode: "fixed_request",
			Enabled: true, PriceConfigured: true, PriceVersion: 1, UnitPriceMicrocredits: 9,
			CostPricing: model.CreditCostPricing{Configured: true, UnitPriceMicrocredits: 3_000}}
		if err := db.Create(&tier).Error; err != nil {
			t.Fatal(err)
		}
		request.PriceTiers = append(request.PriceTiers, ChannelModelTierRepriceRequest{ID: spec.id, PriceVersion: 1,
			Prices: map[string]*int64{"unitPriceMicrocredits": &spec.price}})
	}
	if updated, err := svc.RepriceAdminChannelModels(admin, "channel", []ChannelModelRepriceRequest{request}); err != nil || updated != 1 {
		t.Fatalf("updated=%d err=%v", updated, err)
	}
	for _, input := range request.PriceTiers {
		var tier model.ChannelModelPriceTier
		if err := db.First(&tier, "id = ?", input.ID).Error; err != nil {
			t.Fatal(err)
		}
		if tier.UnitPriceMicrocredits != *input.Prices["unitPriceMicrocredits"] || tier.PriceVersion != 2 {
			t.Fatalf("specification price was not saved independently: %+v", tier)
		}
	}
}

func TestRepriceAdminChannelModelsRejectsWholeBatch(t *testing.T) {
	for _, tt := range []struct {
		name     string
		edit     func([]ChannelModelRepriceRequest) []ChannelModelRepriceRequest
		mutate   func(*gorm.DB) error
		nonAdmin bool
	}{
		{name: "empty", edit: func(_ []ChannelModelRepriceRequest) []ChannelModelRepriceRequest { return nil }},
		{name: "too many", edit: func(_ []ChannelModelRepriceRequest) []ChannelModelRepriceRequest {
			return make([]ChannelModelRepriceRequest, 101)
		}},
		{name: "duplicate model", edit: func(r []ChannelModelRepriceRequest) []ChannelModelRepriceRequest { return append(r, r[0]) }},
		{name: "empty ID", edit: func(r []ChannelModelRepriceRequest) []ChannelModelRepriceRequest { r[1].ModelID = ""; return r }},
		{name: "stale model", edit: func(r []ChannelModelRepriceRequest) []ChannelModelRepriceRequest { r[1].PriceVersion = 2; return r }},
		{name: "stale tier", edit: func(r []ChannelModelRepriceRequest) []ChannelModelRepriceRequest {
			r[1].PriceTiers[0].PriceVersion = 2
			return r
		}},
		{name: "missing tier", edit: func(r []ChannelModelRepriceRequest) []ChannelModelRepriceRequest { r[1].PriceTiers = nil; return r }},
		{name: "wrong tier owner", edit: func(r []ChannelModelRepriceRequest) []ChannelModelRepriceRequest {
			r[1].PriceTiers[0].ID = "tier-a"
			return r
		}},
		{name: "duplicate tier", edit: func(r []ChannelModelRepriceRequest) []ChannelModelRepriceRequest {
			r[1].PriceTiers = append(r[1].PriceTiers, r[1].PriceTiers[0])
			return r
		}},
		{name: "negative price", edit: func(r []ChannelModelRepriceRequest) []ChannelModelRepriceRequest {
			r[1] = repricingRequest("b", -1)
			return r
		}},
		{name: "missing price", edit: func(r []ChannelModelRepriceRequest) []ChannelModelRepriceRequest {
			r[1].PriceTiers[0].Prices = nil
			return r
		}},
		{name: "null price", edit: func(r []ChannelModelRepriceRequest) []ChannelModelRepriceRequest {
			r[1].PriceTiers[0].Prices["unitPriceMicrocredits"] = nil
			return r
		}},
		{name: "unknown field", edit: func(r []ChannelModelRepriceRequest) []ChannelModelRepriceRequest {
			r[1].PriceTiers[0].Prices["enabled"] = nil
			return r
		}},
		{name: "unsafe price", edit: func(r []ChannelModelRepriceRequest) []ChannelModelRepriceRequest {
			r[1] = repricingRequest("b", 9_007_199_254_740_992)
			return r
		}},
		{name: "missing cost", mutate: func(db *gorm.DB) error {
			return db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "tier-b").Update("cost_configured", false).Error
		}},
		{name: "disabled tier", mutate: func(db *gorm.DB) error {
			return db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "tier-b").Update("enabled", false).Error
		}},
		{name: "cross channel", mutate: func(db *gorm.DB) error {
			return db.Model(&model.ChannelModel{}).Where("id = ?", "b").Update("channel_id", "other").Error
		}},
		{name: "deleted", mutate: func(db *gorm.DB) error { return db.Delete(&model.ChannelModel{}, "id = ?", "b").Error }},
		{name: "not admin", nonAdmin: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			svc, db, actor := seedRepricingModels(t)
			requests := []ChannelModelRepriceRequest{repricingRequest("a", 1_250_000), repricingRequest("b", 1_370_000)}
			if tt.edit != nil {
				requests = tt.edit(requests)
			}
			if tt.mutate != nil {
				if err := tt.mutate(db); err != nil {
					t.Fatal(err)
				}
			}
			if tt.nonAdmin {
				actor = &model.User{ID: "user"}
			}
			if count, err := svc.RepriceAdminChannelModels(actor, "channel", requests); err == nil || count != 0 {
				t.Fatalf("count=%d err=%v", count, err)
			}
			item, err := svc.repo.ChannelModelByID("channel", "a")
			if err != nil {
				t.Fatal(err)
			}
			if item.PriceVersion != 1 || item.PriceTiers[0].UnitPriceMicrocredits != 9 {
				t.Fatal("partial save")
			}
		})
	}
}

func TestRepriceTierFieldValidation(t *testing.T) {
	for _, capability := range []string{"text", "video"} {
		output, input, zero := int64(1_370_000), int64(500_000), int64(0)
		tier := model.ChannelModelPriceTier{ID: "t", BillingMode: "token", PriceConfigured: true, CostPricing: model.CreditCostPricing{Configured: true}}
		prices := map[string]*int64{"outputTokenPriceMicrocredits": &output}
		protocol := model.ChannelInterfaceVolcengineArkVideo
		if capability == "text" {
			protocol = model.ChannelInterfaceChatCompletion
			prices["inputTokenPriceMicrocredits"] = &input
			prices["cachedTokenPriceMicrocredits"] = &zero
			prices["cacheWriteTokenPriceMicrocredits"] = &input
		}
		if err := applyChannelModelTierPrices(&tier, capability, protocol, false, prices); err != nil {
			t.Fatal(err)
		}
		wantCacheWrite := int64(0)
		if capability == "text" {
			wantCacheWrite = input
		}
		if tier.OutputTokenPriceMicrocredits != output || tier.CachedTokenPriceMicrocredits != 0 || tier.CacheWriteTokenPriceMicrocredits != wantCacheWrite {
			t.Fatalf("tier=%+v", tier)
		}
		output = 1_000_000_000_001
		if err := applyChannelModelTierPrices(&tier, capability, protocol, false, prices); err == nil {
			t.Fatal("token price limit missing")
		}
	}
}

func TestRepricePromptOptimizationIsIndependentPrice(t *testing.T) {
	for _, protocol := range []model.ChannelInterfaceType{model.ChannelInterfaceMiniMaxVideo, model.ChannelInterfaceType("bby-h3")} {
		tier := model.ChannelModelPriceTier{ID: "t", BillingMode: "per_second", PriceConfigured: true, CostPricing: model.CreditCostPricing{Configured: true}, PromptOptimizationPriceMicrocredits: 500_000}
		base, fee := int64(1_000_000), int64(500_000)
		prices := map[string]*int64{"unitPriceMicrocredits": &base, "promptOptimizationPriceMicrocredits": &fee}
		if err := applyChannelModelTierPrices(&tier, "video", protocol, false, prices); err != nil {
			t.Fatal(err)
		}
		if tier.UnitPriceMicrocredits != base || tier.PromptOptimizationPriceMicrocredits != fee || batchTierRequest(tier).PromptOptimizationPriceMicrocredits != fee {
			t.Fatalf("independent fee lost: %+v", tier)
		}
		delete(prices, "promptOptimizationPriceMicrocredits")
		if err := applyChannelModelTierPrices(&tier, "video", protocol, false, prices); err == nil {
			t.Fatal("incomplete repricing accepted")
		}
	}
}

func TestNormalizeChannelModelTierSelectorAcceptsLegacyTypoWithoutCollidingWithPixelTier(t *testing.T) {
	for _, key := range []string{"resoluton"} {
		t.Run(key, func(t *testing.T) {
			selector, resolution, videoSeconds, err := normalizeChannelModelTierSelector("image", ChannelModelPriceTierRequest{
				Selector: map[string]string{key: "2K"},
			})
			if err != nil {
				t.Fatal(err)
			}
			if selector["imageResolution"] != "2k" || selector[key] != "" || resolution != "*" || videoSeconds != 0 {
				t.Fatalf("selector=%v resolution=%q videoSeconds=%d", selector, resolution, videoSeconds)
			}
		})
	}
}

func TestImageTierSelectorDoesNotOverwriteIndependentResolution(t *testing.T) {
	selector, _, _, err := normalizeChannelModelTierSelector("image", ChannelModelPriceTierRequest{Selector: map[string]string{"imageResolution": "1k", "resolution": "2k"}})
	if err != nil || selector["imageResolution"] != "1k" || selector["resolution"] != "2k" {
		t.Fatalf("selector = %#v, err=%v", selector, err)
	}
}

func TestBatchRepricingRollsBackOnConcurrentChange(t *testing.T) {
	for _, target := range []string{"model", "tier"} {
		t.Run(target, func(t *testing.T) {
			svc, db, _ := seedRepricingModels(t)
			items := make([]model.ChannelModel, 0, 2)
			for _, id := range []string{"a", "b"} {
				item, err := svc.repo.ChannelModelByID("channel", id)
				if err != nil {
					t.Fatal(err)
				}
				item.UnitPriceMicrocredits = 123
				item.PriceTiers[0].UnitPriceMicrocredits = 123
				items = append(items, *item)
			}
			var err error
			if target == "model" {
				err = db.Model(&model.ChannelModel{}).Where("id = ?", "b").Update("price_version", 2).Error
			} else {
				err = db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "tier-b").Update("price_version", 2).Error
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := svc.repo.UpdateChannelModelSalePrices(items); !errors.Is(err, repository.ErrChannelModelPriceConflict) {
				t.Fatalf("error=%v", err)
			}
			item, err := svc.repo.ChannelModelByID("channel", "a")
			if err != nil {
				t.Fatal(err)
			}
			if item.UnitPriceMicrocredits != 9 || item.PriceVersion != 1 || item.PriceTiers[0].UnitPriceMicrocredits != 9 || item.PriceTiers[0].PriceVersion != 1 {
				t.Fatal("transaction not rolled back")
			}
		})
	}
}

func TestNormalizeChannelModelTierSelectorAcceptsResolutionTypo(t *testing.T) {
	selector, resolution, videoSeconds, err := normalizeChannelModelTierSelector("image", ChannelModelPriceTierRequest{
		Selector: map[string]string{"resoluton": "2K"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if selector["imageResolution"] != "2k" || selector["resoluton"] != "" || resolution != "*" || videoSeconds != 0 {
		t.Fatalf("selector=%v resolution=%q videoSeconds=%d", selector, resolution, videoSeconds)
	}
}
