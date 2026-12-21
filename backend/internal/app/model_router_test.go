package app

import (
	"fmt"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

func TestResolveLogicalModelFreezesPromptOptimizationBeforeBilling(t *testing.T) {
	profile := DefaultModelCapabilityConfigForModel("minimax-video", "MiniMax-H3")
	svc, _, _, channel := createSystemChannelSelectionFixture(t, "video", model.ChannelInterfaceMiniMaxVideo, profile, nil)
	routeSpec, err := CapabilitySpecFromModelCapabilityConfig(profile, "video")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		expose bool
		choice any
		want   bool
	}{
		{"channel default", true, nil, true},
		{"explicit false", true, false, false},
		{"explicit string false", true, "false", false},
		{"unexposed option", false, nil, false},
		{"unexposed false", false, "false", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			productSpec := routeSpec
			if !tc.expose {
				productSpec.Options = map[string]OptionConstraint{}
			}
			svc.routeCatalogTTL = time.Hour
			svc.routeCatalog = &routeCatalogSnapshot{
				LoadedAt: time.Now(), Models: map[string]cachedLogicalModel{"logical": {
					Model:       model.LogicalModel{ID: "logical", Capability: "video", PricePolicy: "unified"},
					ProductSpec: productSpec, Routes: []cachedLogicalRoute{{
						Route: model.LogicalModelRoute{ID: "route", Enabled: true, Weight: 1}, CapabilitySpec: routeSpec, ChannelModel: channel,
					}},
				}},
			}
			input := map[string]any{"mode": "video", "config": map[string]any{"videoPromptOptimization": tc.choice}}
			routed, resolved, err := svc.resolveTaskModelSelection(testGroupUserID(svc), input, "logical", "canvas_video", "text_to_video", true)
			if err != nil {
				t.Fatal(err)
			}
			if got := routed.Intent.Options["videoPromptOptimization"]; got != tc.want {
				t.Fatalf("billing intent = %#v, want %v", got, tc.want)
			}
			billingIntent := ModelRequestIntentFromTaskInput(resolved, "canvas_video", "text_to_video")
			if got := billingIntent.Options["videoPromptOptimization"]; got != tc.want {
				t.Fatalf("persisted billing intent = %#v, want %v", got, tc.want)
			}
			if got := resolved["config"].(map[string]any)["videoPromptOptimization"]; got != fmt.Sprint(tc.want) {
				t.Fatalf("provider choice = %#v, want %v", got, tc.want)
			}
		})
	}
}

func TestModelPriceTiersMatchEffectiveParameters(t *testing.T) {
	item := model.ChannelModel{Capability: "model", Protocol: "cangyuan-tripo3d-tp1", ProviderModelKey: "tp1-tripo3d-p2"}
	item.PriceTiers = []model.ChannelModelPriceTier{
		newSelectionPriceTier("base", `{}`, "", "fixed_request"),
		newSelectionPriceTier("plain", `{"texture":"false"}`, "", "fixed_request"),
		newSelectionPriceTier("standard", `{"texture_quality":"standard","quad":"false"}`, "", "fixed_request"),
		newSelectionPriceTier("pbr", `{"texture_quality":"standard","quad":"false","pbr":"true"}`, "", "fixed_request"),
	}
	for _, tc := range []struct {
		options map[string]any
		want    string
	}{
		{nil, "standard"},
		{map[string]any{"pbr": true}, "pbr"},
		{map[string]any{"texture": false, "pbr": true, "texture_quality": "standard"}, "plain"},
		{map[string]any{"quad": true}, "base"},
	} {
		tier := channelModelPriceTierForIntent(item, ModelRequestIntent{Capability: "model", Operation: "text_to_model", Options: tc.options})
		if tier == nil || tier.ID != tc.want {
			t.Fatalf("options=%v tier=%+v want=%s", tc.options, tier, tc.want)
		}
	}
	item.ProviderModelKey = "trellis"
	item.Protocol = "cangyuan-trellis"
	item.PriceTiers = []model.ChannelModelPriceTier{newSelectionPriceTier("default-size", `{"texture_size":"1024","operation":"image_to_model"}`, "", "fixed_request")}
	intent := ModelRequestIntent{Capability: "model", Operation: "image_to_model"}
	if tier := channelModelPriceTierForIntent(item, intent); tier == nil || tier.ID != "default-size" {
		t.Fatalf("Trellis default size = %+v", tier)
	}
	intent.Options = map[string]any{"texture_size": "2048"}
	if tier := channelModelPriceTierForIntent(item, intent); tier != nil {
		t.Fatalf("unexpected Trellis tier %+v", tier)
	}
}

func TestLogicalModelPriceUsesActual3DParameters(t *testing.T) {
	tier := newSelectionPriceTier("precise", `{"operation":"image_to_model","texture_quality":"detailed"}`, "tp1-tripo3d-p2", "fixed_request")
	svc, _, _, channel := createSystemChannelSelectionFixture(t, "model", "cangyuan-tripo3d-tp1", nil, []model.ChannelModelPriceTier{tier})
	channel.PriceTiers = []model.ChannelModelPriceTier{tier}
	spec, err := CapabilitySpecFromModelCapabilityConfig(nil, "model")
	if err != nil {
		t.Fatal(err)
	}
	svc.routeCatalogTTL = time.Hour
	svc.routeCatalog = &routeCatalogSnapshot{LoadedAt: time.Now(), Models: map[string]cachedLogicalModel{"logical": {
		Model:       model.LogicalModel{ID: "logical", Capability: "model", PricePolicy: "channel"},
		ProductSpec: spec, Routes: []cachedLogicalRoute{{
			Route: model.LogicalModelRoute{ID: "route", Enabled: true, Weight: 1}, CapabilitySpec: spec, ChannelModel: channel,
		}},
	}}}
	input := map[string]any{
		"mode": "model", "operation": "image_to_model", "referenceImages": []any{map[string]any{}},
		"config":            map[string]any{"modelParameters": map[string]any{"texture_quality": "detailed", "face_limit": 2000}},
		"capabilityOptions": map[string]any{"texture_quality": "standard"},
	}
	routed, selected, err := svc.resolveTaskModelSelection(testGroupUserID(svc), input, "logical", "canvas_model", "image_to_model", true)
	if err != nil {
		t.Fatal(err)
	}
	config := selected["config"].(map[string]any)
	params := config["modelParameters"].(map[string]any)
	if routed.PriceTier == nil || routed.PriceTier.ID != "precise" || params["texture_quality"] != "detailed" || params["face_limit"] != 2000 || config["providerModelKey"] != "tp1-tripo3d-p2" {
		t.Fatalf("selection drifted: %+v", config)
	}
	if _, err := svc.ResolveLogicalModel(nil, "logical", ModelRequestIntent{Capability: "model", Operation: "image_to_model", Options: map[string]any{"texture_quality": "standard"}}); err == nil {
		t.Fatal("unpriced 3D specification matched")
	}
}

func TestImagePriceTiersMatchResolutionAndActualReferences(t *testing.T) {
	channelModel := model.ChannelModel{}
	for _, operation := range []string{"text_to_image", "image_to_image"} {
		for _, quality := range []string{"1k", "2k", "4k"} {
			channelModel.PriceTiers = append(channelModel.PriceTiers, model.ChannelModelPriceTier{
				ID: operation + "-" + quality, SelectorJSON: fmt.Sprintf(`{"operation":%q,"quality":%q}`, operation, quality), Enabled: true, PriceConfigured: true,
			})
		}
	}
	for _, operation := range []string{"", "image", "text_to_image", "image_to_image"} {
		for _, quality := range []string{"1K", "2K", "4K"} {
			for _, imageCount := range []int{0, 1, 3} {
				intent := ModelRequestIntentFromTaskInput(map[string]any{
					"mode": "image", "referenceImages": make([]any, imageCount), "config": map[string]any{"quality": quality},
				}, "canvas_image", operation)
				wantOperation := "text_to_image"
				if imageCount > 0 {
					wantOperation = "image_to_image"
				}
				tier := channelModelPriceTierForIntent(channelModel, intent)
				if tier == nil || tier.ID != wantOperation+"-"+skuSelectorForIntent(intent)["quality"] {
					t.Fatalf("operation=%q quality=%q imageCount=%d: tier=%#v", operation, quality, imageCount, tier)
				}
			}
		}
	}
	if tier := channelModelPriceTierForIntent(channelModel, ModelRequestIntent{Capability: "image", Options: map[string]any{"quality": "8k"}}); tier != nil {
		t.Fatalf("unconfigured resolution matched tier: %#v", tier)
	}
}

func TestAutoQualityIsOmittedFromCapabilityIntent(t *testing.T) {
	intent := ModelRequestIntentFromTaskInput(map[string]any{
		"mode":              "image",
		"capabilityOptions": map[string]any{"quality": "auto", "size": "2048x878"},
	}, "canvas_image", "image")
	if _, exists := intent.Options["quality"]; exists {
		t.Fatalf("quality option = %#v, want omitted for auto", intent.Options["quality"])
	}
	if intent.Options["size"] != "2048x878" {
		t.Fatalf("size option = %#v, want preserved", intent.Options["size"])
	}
}

func TestModelRequestIntentNormalizesVideoResolution(t *testing.T) {
	input := map[string]any{
		"mode":   "video",
		"config": map[string]any{"vquality": "480", "videoSeconds": "6", "size": "16:9"},
	}
	intent := ModelRequestIntentFromTaskInput(input, "video_generate", "text_to_video")
	if got := intent.Options["vquality"]; got != "480p" {
		t.Fatalf("vquality = %#v, want 480p", got)
	}
}

func TestModelRequestIntentNormalizesNumericVideoResolution(t *testing.T) {
	for value, want := range map[string]string{
		"768": "768p", "768p": "768p", "768P": "768p",
		"960": "960p", "960P": "960p",
	} {
		intent := ModelRequestIntentFromTaskInput(map[string]any{
			"mode":   "video",
			"config": map[string]any{"vquality": value},
		}, "canvas_video", "image_to_video")
		if got := intent.Options["vquality"]; got != want {
			t.Errorf("vquality %q normalized to %#v, want %s", value, got, want)
		}
	}
}

func TestModelRequestIntentNormalizesImageSpecificationValues(t *testing.T) {
	input := map[string]any{
		"mode":   "image",
		"config": map[string]any{"quality": "1K", "size": "3:2"},
	}
	intent := ModelRequestIntentFromTaskInput(input, "canvas_image", "image")
	if got := intent.Options["quality"]; got != "1k" {
		t.Fatalf("quality = %#v, want 1k", got)
	}
	if got := intent.Options["size"]; got != "3:2" {
		t.Fatalf("size = %#v, want 3:2", got)
	}
}

func TestSKUSelectorInfersImageResolutionFromSizeWhenQualityIsAutomatic(t *testing.T) {
	for _, test := range []struct {
		size string
		want string
	}{
		{size: "1024x1024", want: "1k"},
		{size: "2048x2048", want: "2k"},
		{size: "2880x2880", want: "4k"},
	} {
		selector := skuSelectorForIntent(ModelRequestIntent{Capability: "image", Options: map[string]any{"quality": "auto", "size": test.size}})
		if selector["quality"] != test.want {
			t.Fatalf("size %s quality = %q, want %q", test.size, selector["quality"], test.want)
		}
	}
}

func TestSKUSelectorSeparatesImageQualityAndResolution(t *testing.T) {
	selector := skuSelectorForIntent(ModelRequestIntent{Capability: "image", Options: map[string]any{"quality": "medium", "size": "2048x2048"}})
	if selector["quality"] != "medium" || selector["resolution"] != "2k" {
		t.Fatalf("selector = %#v, want quality=medium and resolution=2k", selector)
	}
	modelWithTiers := model.ChannelModel{PriceTiers: []model.ChannelModelPriceTier{
		{ID: "legacy-2k", SelectorJSON: `{"quality":"2k"}`, Enabled: true, PriceConfigured: true},
		{ID: "new-medium-2k", SelectorJSON: `{"quality":"medium","resolution":"2k"}`, Enabled: true, PriceConfigured: true},
	}}
	matched := channelModelPriceTierForIntent(modelWithTiers, ModelRequestIntent{Capability: "image", Options: map[string]any{"quality": "medium", "size": "2048x2048"}})
	if matched == nil || matched.ID != "new-medium-2k" {
		t.Fatalf("matched tier = %#v, want new-medium-2k", matched)
	}
}
func TestSKUSelectorHandlesMissingImageOptions(t *testing.T) {
	for _, quality := range []any{nil, "", "auto", "any"} {
		options := map[string]any{"size": "2048x2048"}
		if quality != nil {
			options["quality"] = quality
		}
		selector := skuSelectorForIntent(ModelRequestIntent{Capability: "image", Options: options})
		if selector["quality"] != "2k" {
			t.Errorf("quality=%#v: selector=%#v, want 2k", quality, selector)
		}
	}
	for _, options := range []map[string]any{nil, {}, {"quality": nil, "size": nil}} {
		selector := skuSelectorForIntent(ModelRequestIntent{Capability: "image", Options: options})
		if len(selector) != 1 || selector["operation"] != "text_to_image" {
			t.Errorf("missing options produced synthetic specification: %#v", selector)
		}
	}
}

func TestSKUSelectorIncludesVideoReferenceImageCount(t *testing.T) {
	selector := skuSelectorForIntent(ModelRequestIntent{Capability: "video", Inputs: map[string]int{"image": 5}, Options: map[string]any{"vquality": "720p"}})
	if selector["imageCount"] != "5" || selector["vquality"] != "720p" {
		t.Fatalf("selector = %#v", selector)
	}
	modelWithTiers := model.ChannelModel{PriceTiers: []model.ChannelModelPriceTier{
		{SelectorJSON: `{"vquality":"720p","imageCount":"5"}`, Enabled: true, PriceConfigured: true},
		{SelectorJSON: `{"vquality":"720p","imageCount":"9"}`, Enabled: true, PriceConfigured: true},
	}}
	matched := channelModelPriceTierForIntent(modelWithTiers, ModelRequestIntent{Capability: "video", Inputs: map[string]int{"image": 5}, Options: map[string]any{"vquality": "720p"}})
	if matched == nil || matched.SelectorJSON != `{"vquality":"720p","imageCount":"5"}` {
		t.Fatalf("matched tier = %#v", matched)
	}
}

func TestSKUSelectorTreatsAnyVideoReferenceAsVideoToVideo(t *testing.T) {
	intent := ModelRequestIntentFromTaskInput(map[string]any{
		"mode":              "video",
		"referenceImages":   []any{map[string]any{"url": "https://example.com/reference.png"}},
		"referenceVideos":   []any{map[string]any{"url": "https://example.com/reference.mp4"}},
		"referenceAudios":   []any{map[string]any{"url": "https://example.com/reference.mp3"}},
		"capabilityOptions": map[string]any{"vquality": "720p"},
	}, "canvas_video", "reference_to_video")
	selector := skuSelectorForIntent(intent)
	if selector["operation"] != "video_to_video" {
		t.Fatalf("operation = %q, want video_to_video; selector = %#v", selector["operation"], selector)
	}

	modelWithTiers := model.ChannelModel{PriceTiers: []model.ChannelModelPriceTier{
		{SelectorJSON: `{}`, Enabled: true, PriceConfigured: true},
		{SelectorJSON: `{"operation":"video_to_video"}`, Enabled: true, PriceConfigured: true},
	}}
	matched := channelModelPriceTierForIntent(modelWithTiers, intent)
	if matched == nil || matched.SelectorJSON != `{"operation":"video_to_video"}` {
		t.Fatalf("matched tier = %#v", matched)
	}
}

func TestSKUSelectorTreatsAnyImageReferenceCountAsImageToVideo(t *testing.T) {
	intent := ModelRequestIntentFromTaskInput(map[string]any{
		"mode": "video",
		"referenceImages": []any{
			map[string]any{"url": "https://example.com/reference-1.png"},
			map[string]any{"url": "https://example.com/reference-2.png"},
			map[string]any{"url": "https://example.com/reference-3.png"},
		},
	}, "canvas_video", "reference_to_video")
	selector := skuSelectorForIntent(intent)
	if selector["operation"] != "image_to_video" || selector["imageCount"] != "3" {
		t.Fatalf("selector = %#v, want image_to_video with imageCount 3", selector)
	}

	modelWithTiers := model.ChannelModel{PriceTiers: []model.ChannelModelPriceTier{
		{SelectorJSON: `{}`, Enabled: true, PriceConfigured: true},
		{SelectorJSON: `{"operation":"image_to_video"}`, Enabled: true, PriceConfigured: true},
	}}
	matched := channelModelPriceTierForIntent(modelWithTiers, intent)
	if matched == nil || matched.SelectorJSON != `{"operation":"image_to_video"}` {
		t.Fatalf("matched tier = %#v", matched)
	}
}
