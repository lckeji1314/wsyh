package app

import (
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	_ "modernc.org/sqlite"
)

func TestPromptOptimizationQuoteAgreesWithTaskBilling(t *testing.T) {
	for _, policy := range []string{"direct", "channel", "unified"} {
		for _, billingMode := range []string{"per_second", "fixed_request"} {
			for _, enabled := range []bool{true, false} {
				t.Run(fmt.Sprintf("%s/%s/%t", policy, billingMode, enabled), func(t *testing.T) {
					profile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceMiniMaxVideo), "MiniMax-H3")
					profile.Video.PromptOptimization.Default = true
					tier := newSelectionPriceTier("optimization-tier", `{}`, "MiniMax-H3", billingMode)
					tier.UnitPriceMicrocredits = 1_000_000
					tier.PromptOptimizationPriceMicrocredits = 500_000
					svc, db, channel, channelModel := createSystemChannelSelectionFixture(t, "video", model.ChannelInterfaceMiniMaxVideo, profile, []model.ChannelModelPriceTier{tier})
					if err := db.AutoMigrate(&model.SystemSetting{}); err != nil {
						t.Fatal(err)
					}
					ensureTestUsers(t, db, "optimization-user")
					intent := ModelRequestIntent{Capability: "video", Options: map[string]any{}}
					if !enabled {
						intent.Options["videoPromptOptimization"] = false
					}
					input := quoteInput(intent, channelModel.ModelKey)
					input["config"].(map[string]any)["channelId"] = channel.ID
					task := &model.Task{ID: "optimization-task", Type: "canvas_video"}
					var quote *LogicalModelQuote
					var err error
					if policy == "direct" {
						quote, err = svc.QuoteChannelModel("optimization-user", ChannelModelQuoteRequest{ChannelID: channel.ID, ModelKey: channelModel.ModelKey, Intent: intent})
						if err != nil {
							t.Fatal(err)
						}
						input, err = svc.resolveSystemChannelModelSelection(testGroupAccess(svc), input, task.Type, "")
					} else {
						delete(input["config"].(map[string]any), "channelId")
						spec, specErr := CapabilitySpecFromModelCapabilityConfig(profile, "video")
						if specErr != nil {
							t.Fatal(specErr)
						}
						specJSON, _ := json.Marshal(spec)
						logical := model.LogicalModel{ID: "optimization-logical", Code: "optimization-video", Capability: "video", Enabled: true, ActiveRevisionID: "optimization-revision", PricePolicy: policy, BillingMode: billingMode, UnitPriceMicrocredits: tier.UnitPriceMicrocredits, PromptOptimizationPriceMicrocredits: tier.PromptOptimizationPriceMicrocredits}
						defaultsJSON, _ := json.Marshal(map[string]any{"videoSeconds": profile.Video.Duration.Default, "vquality": profile.Video.DefaultResolution, "size": profile.Video.DefaultRatio})
						revision := model.LogicalModelRevision{ID: logical.ActiveRevisionID, LogicalModelID: logical.ID, Version: 1, CapabilitySpecJSON: string(specJSON), DefaultOptionsJSON: string(defaultsJSON)}
						route := model.LogicalModelRoute{ID: "optimization-route", LogicalModelRevisionID: revision.ID, ChannelModelID: channelModel.ID, Enabled: true, Weight: 1}
						for _, row := range []any{&logical, &revision, &route} {
							if err := db.Create(row).Error; err != nil {
								t.Fatal(err)
							}
						}
						quote, err = svc.QuoteLogicalModel("optimization-user", logical.ID, intent)
						if err != nil {
							t.Fatal(err)
						}
						_, input, err = svc.resolveTaskModelSelection("optimization-user", input, logical.ID, task.Type, "", true)
						task.LogicalModelID, task.LogicalModelRevisionID, task.RouteID, task.ChannelModelID = logical.ID, revision.ID, route.ID, channelModel.ID
					}
					if err != nil {
						t.Fatal(err)
					}
					order, err := svc.taskBillingOrder("optimization-user", task, input)
					if err != nil {
						t.Fatal(err)
					}
					quantity := int64(1)
					if billingMode == "per_second" {
						quantity = int64(profile.Video.Duration.Default)
					}
					fee := int64(0)
					if enabled {
						fee = 500_000
					}
					want := quantity*1_000_000 + fee
					if order == nil || quote.AmountMicrocredits != want || order.AmountMicrocredits != want || order.ReservedAmountMicrocredits != want || order.PromptOptimizationFeeMicrocredits != fee || order.PromptOptimizationEnabled != enabled {
						t.Fatalf("want %d, quote=%+v order=%+v", want, quote, order)
					}
				})
			}
		}
	}
}

func TestPromptOptimizationTokenReservationAndCurrencyConversion(t *testing.T) {
	svc, db, channel, channelModel, _ := newVideoTokenQuoteFixture(t)
	if err := db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "video-audio").Update("prompt_optimization_price_microcredits", 500_000).Error; err != nil {
		t.Fatal(err)
	}
	order, err := svc.newBillingOrderWithPriceTierAt(time.Now(), "quote-user", "task", "optimization-token", channel.ID, channelModel.ModelKey, "video", "video", 5, tokenBillingEstimate{OutputTokens: 100_000}, "video-audio", ModelRequestIntent{Capability: "video", Options: map[string]any{"videoPromptOptimization": true, "videoGenerateAudio": true}})
	if err != nil || order.AmountMicrocredits != 2_100_000 || order.PromptOptimizationFeeMicrocredits != 500_000 {
		t.Fatalf("order=%+v err=%v", order, err)
	}
	access := &userGroupAccess{group: &resolvedUserGroup{UserGroup: model.UserGroup{Code: "vip", RatioBasisPoints: 8_000, PointsPerCNY: 2 * CreditScale}}}
	pricing, prices, err := groupTierPricesWithPolicy(CreditPolicy{DefaultMultiplierBPS: 5_000}, access, &model.ChannelModel{PriceCurrency: model.PriceCurrencyCNY}, &model.ChannelModelPriceTier{PromptOptimizationPriceMicrocredits: 500_000}, "video")
	if err != nil {
		t.Fatal(err)
	}
	converted := &model.BillingOrder{Capability: "video", AmountMicrocredits: 2_000_000, MultiplierBasisPoints: pricing.MultiplierBPS}
	if err := applyPromptOptimizationCharge(converted, prices.PromptOptimization, ModelRequestIntent{Options: map[string]any{"videoPromptOptimization": "true"}}); err != nil {
		t.Fatal(err)
	}
	if converted.AmountMicrocredits != 2_400_000 || converted.PromptOptimizationFeeMicrocredits != 400_000 {
		t.Fatalf("currency/multiplier applied incorrectly: %+v", converted)
	}
	converted.AmountMicrocredits = math.MaxInt64
	if err := applyPromptOptimizationCharge(converted, 1, ModelRequestIntent{Options: map[string]any{"videoPromptOptimization": true}}); err == nil {
		t.Fatal("overflow accepted")
	}
}

func TestImageSpecificationQuoteAgreesWithTaskBilling(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + newID() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.SystemSetting{}, &model.ChannelModel{}, &model.ChannelModelPriceTier{}); err != nil {
		t.Fatal(err)
	}
	ensureTestUsers(t, db, "user-1", "user")
	channelModel := model.ChannelModel{
		ID: "image-channel-model", ChannelID: "image-channel", ModelKey: "image-model", Capability: "image",
		Protocol: model.ChannelInterfaceOpenAIImage, Enabled: true, PriceConfigured: true,
	}
	for operationIndex, operation := range []string{"text_to_image", "image_to_image"} {
		for index, quality := range []string{"1k", "2k", "4k"} {
			selector := fmt.Sprintf(`{"operation":%q,"quality":%q}`, operation, quality)
			timePrice := int64(index+1+operationIndex*3) * 600_000
			channelModel.PriceTiers = append(channelModel.PriceTiers, model.ChannelModelPriceTier{
				ID: operation + "-" + quality, ChannelModelID: channelModel.ID, SelectorKey: selector, SelectorJSON: selector,
				Resolution: "*", BillingMode: "fixed_request", UnitPriceMicrocredits: int64(index+1+operationIndex*3) * 1_000_000,
				Enabled: true, PriceConfigured: true,
				TokenPriceRulesEnabled: true,
				TokenPriceRules:        []model.TokenPriceRule{{Enabled: true, Weekdays: []int{1, 2, 3, 4, 5, 6, 7}, Start: "00:00", End: "24:00", UnitPriceMicrocredits: &timePrice}},
			})
		}
	}
	if err := db.Create(&channelModel).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&channelModel.PriceTiers).Error; err != nil {
		t.Fatal(err)
	}
	spec := CapabilitySpec{Version: 1, Capability: "image", Inputs: map[string]InputConstraint{"image": {Max: 9}}, Options: map[string]OptionConstraint{"quality": {Values: []any{"1k", "2k", "4k"}}}}
	cached := cachedLogicalModel{
		Model:       model.LogicalModel{ID: "logical-image", PricePolicy: "channel", Capability: "image"},
		ProductSpec: spec, Defaults: map[string]any{"quality": "2k"},
		Routes: []cachedLogicalRoute{{Route: model.LogicalModelRoute{ID: "image-route", Enabled: true, Weight: 1}, CapabilitySpec: spec, ChannelModel: channelModel}},
	}
	svc := &Service{repo: repository.New(db), routeCatalogTTL: time.Hour, routeCatalog: &routeCatalogSnapshot{LoadedAt: time.Now(), Models: map[string]cachedLogicalModel{"logical-image": cached}}}
	for _, tier := range channelModel.PriceTiers {
		selector, err := model.DecodeSKUSelector(tier.SelectorJSON)
		if err != nil {
			t.Fatalf("decode tier %s selector: %v", tier.ID, err)
		}
		imageCount := 0
		if selector["operation"] == "image_to_image" {
			imageCount = 1
		}
		input := map[string]any{"mode": "image", "referenceImages": make([]any, imageCount), "config": map[string]any{
			"channelId": channelModel.ChannelID, "model": channelModel.ModelKey, "quality": strings.ToUpper(selector["quality"]),
		}}
		intent := ModelRequestIntentFromTaskInput(input, "canvas_image", "image")
		quote, err := svc.QuoteLogicalModel(testGroupUserID(svc), "logical-image", intent)
		if err != nil {
			t.Fatalf("quote %s: %v", tier.ID, err)
		}
		order, err := svc.taskBillingOrder("user", &model.Task{ID: "task", Type: "canvas_image", Operation: "image"}, input)
		if err != nil {
			t.Fatalf("billing %s: %v", tier.ID, err)
		}
		if quote.AmountMicrocredits != *tier.TokenPriceRules[0].UnitPriceMicrocredits || order.AmountMicrocredits != quote.AmountMicrocredits || order.PriceTierID != tier.ID {
			t.Fatalf("tier %s: quote=%#v order=%#v", tier.ID, quote, order)
		}
		if !quote.Estimated || !quote.TimeBased {
			t.Fatalf("time price quote missing estimate: %+v", quote)
		}
	}
	quote, err := svc.QuoteLogicalModel(testGroupUserID(svc), "logical-image", ModelRequestIntent{Capability: "image"})
	if err != nil || quote.AmountMicrocredits != 1_200_000 {
		t.Fatalf("default resolution quote=%#v error=%v", quote, err)
	}
	if _, err := svc.QuoteLogicalModel(testGroupUserID(svc), "logical-image", ModelRequestIntent{Capability: "image", Options: map[string]any{"quality": "8k"}}); err == nil {
		t.Fatal("unconfigured resolution must not be quoted")
	}
}

func TestFixedRequestTimePricingSnapshot(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + newID() + "?mode=memory&cache=shared"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	svc, db, _, _ := creationTestServiceOnDatabase(t, db)
	var tier model.ChannelModelPriceTier
	if err := db.First(&tier, "id = ?", "tier").Error; err != nil {
		t.Fatal(err)
	}
	night, day, free, overlap := int64(60), int64(100), int64(0), int64(999)
	tier.UnitPriceMicrocredits = 200
	tier.TokenPriceRulesEnabled = true
	tier.TokenPriceRules = []model.TokenPriceRule{
		{Enabled: false, Weekdays: []int{1}, Start: "00:00", End: "24:00", UnitPriceMicrocredits: &overlap},
		{Enabled: true, Weekdays: []int{1}, Start: "00:00", End: "08:00", UnitPriceMicrocredits: &night},
		{Enabled: true, Weekdays: []int{1}, Start: "00:00", End: "08:00", UnitPriceMicrocredits: &overlap},
		{Enabled: true, Weekdays: []int{1}, Start: "08:00", End: "20:00", UnitPriceMicrocredits: &day},
		{Enabled: true, Weekdays: []int{1}, Start: "20:00", End: "21:00", UnitPriceMicrocredits: &free},
	}
	if err := db.Save(&tier).Error; err != nil {
		t.Fatal(err)
	}
	var nightOrder *model.BillingOrder
	for _, test := range []struct {
		at   string
		want int64
	}{
		{"2026-11-08T16:00:00Z", 60},
		{"2026-11-09T07:59:59+08:00", 60},
		{"2026-11-09T08:00:00+08:00", 100},
		{"2026-11-09T20:00:00+08:00", 0},
		{"2026-11-09T21:00:00+08:00", 200},
		{"2026-11-10T02:00:00+08:00", 200},
	} {
		at, err := time.Parse(time.RFC3339, test.at)
		if err != nil {
			t.Fatal(err)
		}
		order, err := svc.newBillingOrderWithPriceTierAt(at, "user", "", newID(), "channel", "text-test", "text", "test", 9, tokenBillingEstimate{}, tier.ID)
		if err != nil {
			t.Fatal(err)
		}
		if order.UnitPriceMicrocredits != test.want || order.AmountMicrocredits != test.want || order.Quantity != 1 || order.TokenPriceRulesJSON != "" || !order.CreatedAt.Equal(at) {
			t.Fatalf("at=%s order=%+v want=%d", test.at, order, test.want)
		}
		quote := quoteFromOrder("", order, tokenBillingEstimate{})
		if !quote.Estimated || !quote.TimeBased {
			t.Fatalf("time price quote at %s missing estimate: %+v", test.at, quote)
		}
		if nightOrder == nil {
			nightOrder = order
		}
	}
	if err := svc.repo.ReserveBillingOrder(nightOrder); err != nil {
		t.Fatal(err)
	}
	persisted, err := svc.repo.BillingOrder(nightOrder.ID)
	if err != nil || !persisted.CreatedAt.Equal(nightOrder.CreatedAt) {
		t.Fatalf("pricing time was replaced on persistence: %+v, %v", persisted, err)
	}
	replacement, err := svc.newBillingOrderWithPriceTierAt(persisted.CreatedAt, "user", "", newID(), "channel", "text-test", "text", "route-switch", 1, tokenBillingEstimate{}, tier.ID)
	if err != nil || replacement.AmountMicrocredits != 60 {
		t.Fatalf("route replacement lost original pricing time: %+v, %v", replacement, err)
	}
	tier.TokenPriceRulesEnabled = false
	if err := db.Save(&tier).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.SettleBilling(nightOrder.ID, "test-provider"); err != nil {
		t.Fatal(err)
	}
	settled, err := svc.repo.BillingOrder(nightOrder.ID)
	if err != nil || settled.ActualAmountMicrocredits != 60 || settled.Status != model.BillingStatusSettled {
		t.Fatalf("settlement=%+v err=%v", settled, err)
	}
	at := time.Date(2026, 11, 9, 2, 0, 0, 0, model.TokenPricingLocation)
	order, err := svc.newBillingOrderWithPriceTierAt(at, "user", "", newID(), "channel", "text-test", "text", "test", 1, tokenBillingEstimate{}, tier.ID)
	if err != nil || order.AmountMicrocredits != 200 {
		t.Fatalf("disabled rules order=%+v err=%v", order, err)
	}
	if quote := quoteFromOrder("", order, tokenBillingEstimate{}); quote.Estimated || quote.TimeBased {
		t.Fatalf("disabled rules estimated: %+v", quote)
	}
	if quote := quoteFromOrder("unified", &model.BillingOrder{BillingMode: "fixed_request", Quantity: 1, AmountMicrocredits: 100}, tokenBillingEstimate{}); quote.Estimated || quote.TimeBased {
		t.Fatalf("unified fixed price estimated: %+v", quote)
	}
	if cloudAgentQuoteHash(nightOrder) == cloudAgentQuoteHash(order) {
		t.Fatal("changed time price did not invalidate approval quote")
	}
}

func TestTaskBillingOrderMatchesSystemImagePriceTierFromRequestedSpec(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+newID()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.SystemSetting{}, &model.ChannelModel{}, &model.ChannelModelPriceTier{}); err != nil {
		t.Fatal(err)
	}
	ensureTestUsers(t, db, "user-1", "user")
	channelModel := model.ChannelModel{
		ID: "channel-model-1", ChannelID: "channel-1", ModelKey: "gpt-image-2", ProviderModelKey: "gpt-image-2",
		Capability: "image", Protocol: model.ChannelInterfaceOpenAIImage, BillingMode: "fixed_request",
		PriceConfigured: true, Enabled: true, PriceVersion: 1,
	}
	if err := db.Create(&channelModel).Error; err != nil {
		t.Fatal(err)
	}
	tier := model.ChannelModelPriceTier{
		ID: "tier-2k", ChannelModelID: channelModel.ID, SelectorKey: `{"quality":"2k"}`, SelectorJSON: `{"quality":"2k"}`,
		Resolution: "*", ProviderModelKey: channelModel.ProviderModelKey, BillingMode: "fixed_request",
		UnitPriceMicrocredits: 4_000_000, PriceConfigured: true, Enabled: true, PriceVersion: 1,
	}
	if err := db.Create(&tier).Error; err != nil {
		t.Fatal(err)
	}

	svc := New(repository.New(db), t.TempDir())
	order, err := svc.taskBillingOrder("user-1", &model.Task{ID: "task-1", Type: "canvas_image", Operation: "image"}, map[string]any{
		"mode": "image",
		"config": map[string]any{
			"channelId": "channel-1",
			"model":     "gpt-image-2",
			"quality":   "2K",
			"size":      "*",
		},
	})
	if err != nil {
		t.Fatalf("taskBillingOrder() error = %v", err)
	}
	if order == nil || order.PriceTierID != tier.ID || order.AmountMicrocredits != tier.UnitPriceMicrocredits {
		t.Fatalf("taskBillingOrder() = %#v, want tier %s", order, tier.ID)
	}
}
