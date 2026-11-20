package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/protocol"
)

func TestGeminiDeclaredUltrawideRatioSurvivesAdmissionAndProvider(t *testing.T) {
	for _, tier := range []string{"1k", "2k", "4k"} {
		for _, size := range []string{"21:9", "7:3", "pixels"} {
			for _, references := range []int{0, 1, 2} {
				t.Run(fmt.Sprintf("%s/%s/references-%d", tier, size, references), func(t *testing.T) {
					profile := DefaultModelCapabilityConfigForModel("gemini-image", "gemini-nano-banana-2.1")
					profile.Image.Resolution = ImageResolutionConfig{Supported: true, Values: []string{"1k", "2k", "4k"}, Default: "1k"}
					profile.Image.Size.Presets = []ImageSizePreset{
						{Tier: "1k", Ratio: "1:1", Size: "1024x1024", Width: 1024, Height: 1024},
						{Tier: "1k", Ratio: "21:9", Size: "2048x878", Width: 2048, Height: 878},
						{Tier: "2k", Ratio: "1:1", Size: "2048x2048", Width: 2048, Height: 2048},
						{Tier: "2k", Ratio: "21:9", Size: "3136x1344", Width: 3136, Height: 1344},
						{Tier: "4k", Ratio: "1:1", Size: "2880x2880", Width: 2880, Height: 2880},
						{Tier: "4k", Ratio: "21:9", Size: "3808x1632", Width: 3808, Height: 1632},
					}
					requested := size
					if size == "pixels" {
						for _, preset := range profile.Image.Size.Presets {
							if preset.Ratio == "21:9" && preset.Tier == tier {
								requested = preset.Size
							}
						}
						if requested == "pixels" {
							t.Fatal("missing ultrawide fixture preset")
						}
					}
					svc, _, channel, cm := createSystemChannelSelectionFixture(t, "image", model.ChannelInterfaceGeminiImage, profile, []model.ChannelModelPriceTier{
						newSelectionPriceTier("tier", `{"imageResolution":"`+tier+`"}`, "gemini-nano-banana-2.1", "fixed_request"),
					})
					media := []providerMedia{}
					for index := 0; index < references; index++ {
						media = append(media, providerMedia{DataURL: "data:image/png;base64,aGVsbG8=", MimeType: "image/png"})
					}
					input := map[string]any{"mode": "image", "prompt": "an apple", "referenceImages": media, "config": map[string]any{
						"channelId": channel.ID, "model": cm.ModelKey, "imageParameters": map[string]any{"size": requested, "imageResolution": tier, "count": 1},
					}}
					resolved, err := svc.resolveSystemChannelModelSelection(testGroupAccess(svc), input, "canvas_image", "image")
					if err != nil {
						t.Fatal(err)
					}
					if err := svc.ValidateTaskCapability(resolved); err != nil {
						t.Fatal(err)
					}
					raw, _ := json.Marshal(resolved)
					var task canvasGenerationInput
					if err := json.Unmarshal(raw, &task); err != nil {
						t.Fatal(err)
					}
					if task.Config.Size != "21:9" || task.Config.ImageParameters["size"] != "21:9" {
						t.Fatalf("ratio changed: %#v", task.Config)
					}
					adapter := imageParameterTestAdapter(t, "google-gemini-image", "gemini-image")
					create, err := adapter.BuildCreate(context.Background(), protocol.RequestContext{Request: protocolRequestFromInput(task)})
					if err != nil {
						t.Fatal(err)
					}
					bodyRaw, _ := json.Marshal(create.Body)
					var body struct {
						GenerationConfig struct {
							ImageConfig struct{ AspectRatio, ImageSize string }
						}
						Contents []struct{ Parts []map[string]any }
					}
					if err := json.Unmarshal(bodyRaw, &body); err != nil {
						t.Fatal(err)
					}
					if body.GenerationConfig.ImageConfig.AspectRatio != "21:9" || body.GenerationConfig.ImageConfig.ImageSize != strings.ToUpper(tier) {
						t.Fatalf("invalid provider body: %s", bodyRaw)
					}
					if len(body.Contents) != 1 || len(body.Contents[0].Parts) != references+1 {
						t.Fatalf("reference count changed: %s", bodyRaw)
					}
					for _, part := range body.Contents[0].Parts[1:] {
						if part["inlineData"] == nil {
							t.Fatalf("reference lost: %s", bodyRaw)
						}
					}
				})
			}
		}
	}
}

func sharedRatioTestDefinitions() []protocol.ImageParameter {
	return []protocol.ImageParameter{
		{
			Name: "size", Label: "画幅比例", Type: "string", Binding: "aspectRatio", Encoding: "ratio",
			RatioScope: "shared", Pricing: true,
			SuggestedValues: []any{"auto", "1:1", "5:4", "4:5", "7:6", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16", "21:9", "9:21"},
			Default:         "1:1",
		},
		{
			Name: "imageResolution", Label: "分辨率", Type: "string", Binding: "resolution",
			Enabled: boolPtr(true), Values: []any{"1k", "2k", "4k"}, Default: "1k",
		},
	}
}

func TestSharedImageRatioContractKeepsOneListAcrossResolutions(t *testing.T) {
	definitions := sharedRatioTestDefinitions()
	if err := protocol.ValidateImageParameters(definitions); err != nil {
		t.Fatal(err)
	}
	for _, value := range []string{"auto", "1:1", "17:11", "235:100", "9:21", "3:7"} {
		if !definitions[0].Accepts(value) {
			t.Fatalf("valid ratio %q rejected", value)
		}
	}
	for _, value := range []string{"", "0:1", "-16:9", "16:", "abc", "1024x1024", "1:1:1"} {
		if definitions[0].Accepts(value) {
			t.Fatalf("invalid ratio %q accepted", value)
		}
	}

	image := ImageCapabilityConfig{
		MaxOutputs: 4,
		Size:       ImageSizeConfig{Parameter: "aspect_ratio"},
		Resolution: ImageResolutionConfig{Supported: true, Values: []string{"1k", "2k", "4k"}, Default: "1k"},
	}
	if err := resolveImageCapabilityParameters(&image, definitions, "gpt-image-2.6", "/v1/images/generations"); err != nil {
		t.Fatal(err)
	}
	projectImageParameters(&image)
	if len(image.Size.Values) != 13 || image.Size.Values[0] != "auto" || image.Size.Values[12] != "9:21" {
		t.Fatalf("unexpected shared ratio list: %#v", image.Size.Values)
	}
	if image.Size.Default != "1:1" || image.Size.Parameter != "aspect_ratio" || image.Size.AllowCustom || len(image.Size.Presets) != 0 || image.Size.DefaultTier != "" {
		t.Fatalf("shared ratio projection is wrong: %#v", image.Size)
	}
	if !image.Resolution.Supported || len(image.Resolution.Values) != 3 {
		t.Fatalf("resolution list changed: %#v", image.Resolution)
	}

	// 管理员保留自定义比例后，再次解析（分辨率不变或切换）也不能复制或裁剪列表。
	for index := range image.Parameters {
		if image.Parameters[index].Name == "size" {
			image.Parameters[index].Values = []any{"auto", "1:1", "17:11", "9:21"}
		}
	}
	if err := resolveImageCapabilityParameters(&image, definitions, "gpt-image-2.6", "/v1/images/generations"); err != nil {
		t.Fatal(err)
	}
	projectImageParameters(&image)
	if len(image.Size.Values) != 4 || image.Size.Values[2] != "17:11" || image.Size.Values[3] != "9:21" {
		t.Fatalf("admin ratio list was rewritten: %#v", image.Size.Values)
	}

	if _, err := protocol.ResolveImageParameters(definitions, []protocol.ImageParameter{{Name: "size", Values: []any{}}}, "gpt-image-2.6"); err == nil || !strings.Contains(err.Error(), "requires supported values") {
		t.Fatalf("empty shared ratio list was accepted: %v", err)
	}
	for _, values := range [][]any{{"auto", "1:1"}, {}} {
		constraint := imageParameterConstraints([]protocol.ImageParameter{{Name: "size", Type: "string", RatioScope: "shared", Values: values}})["size"]
		if len(constraint.Values) != len(values) {
			t.Fatalf("shared ratio options for %#v became %#v", values, constraint.Values)
		}
	}

	// 旧模型没有明确列表时，共享比例从分档预设汇总；原默认值保留，预设不再进入执行配置。
	legacy := ImageCapabilityConfig{
		MaxOutputs: 1,
		Size: ImageSizeConfig{Parameter: "aspect_ratio", Default: "17:11", Presets: []ImageSizePreset{
			{Tier: "1k", Ratio: "5:4", Size: "1280x1024"},
			{Tier: "2k", Ratio: "17:11", Size: "2176x1408"},
			{Tier: "4k", Ratio: "5:4", Size: "2560x2048"},
		}},
		Resolution: ImageResolutionConfig{Supported: true, Values: []string{"1k", "2k", "4k"}, Default: "1k"},
	}
	if err := resolveImageCapabilityParameters(&legacy, definitions, "gpt-image-2.6", "/v1/images/generations"); err != nil {
		t.Fatal(err)
	}
	projectImageParameters(&legacy)
	if len(legacy.Size.Values) != 2 || legacy.Size.Values[0] != "5:4" || legacy.Size.Values[1] != "17:11" || legacy.Size.Default != "17:11" {
		t.Fatalf("legacy presets were not converted: %#v", legacy.Size)
	}
	if len(legacy.Size.Presets) != 0 || legacy.Size.DefaultTier != "" || legacy.Size.AllowCustom {
		t.Fatalf("shared ratio kept tier presets: %#v", legacy.Size)
	}
}

func TestSharedImageRatioScopeRejectsMixedRoutes(t *testing.T) {
	shared := CapabilitySpec{Capability: "image", ImageParameters: []protocol.ImageParameter{{Name: "size", Type: "string", Encoding: "ratio", RatioScope: "shared"}}}
	tiered := CapabilitySpec{Capability: "image", ImageParameters: []protocol.ImageParameter{{Name: "size", Type: "string", Encoding: "ratio", Values: []any{"1:1"}}}}
	if err := validateSharedImageRatioScope([]CapabilitySpec{shared, tiered}); err == nil {
		t.Fatal("mixed ratio scope was accepted")
	}
	if err := validateSharedImageRatioScope([]CapabilitySpec{shared, shared}); err != nil {
		t.Fatal(err)
	}
	disabled := tiered
	disabled.ImageParameters = []protocol.ImageParameter{{Name: "size", Type: "string", Encoding: "ratio", Enabled: boolPtr(false)}}
	if err := validateSharedImageRatioScope([]CapabilitySpec{shared, disabled}); err != nil {
		t.Fatal(err)
	}

	// 清空共享比例时，能力选项不能留空放行任意值。
	empty := CapabilitySpec{
		Version:         1,
		Capability:      "image",
		ImageParameters: []protocol.ImageParameter{{Name: "size", Type: "string", RatioScope: "shared"}},
		ImageSize:       &CapabilityImageSize{Parameter: "aspect_ratio"},
		Options:         map[string]OptionConstraint{"size": {Values: []any{}}},
	}
	if _, err := NormalizeCapabilitySpec(empty); err == nil || !strings.Contains(err.Error(), "至少保留一个选项") {
		t.Fatalf("empty shared ratio options were accepted: %v", err)
	}
}

func TestNormalizeImageSizeIntentPreservesDeclaredRatioToken(t *testing.T) {
	spec := CapabilitySpec{ImageSize: &CapabilityImageSize{Parameter: "aspect_ratio", Presets: []ImageSizePreset{{Tier: "2k", Ratio: "21:9", Size: "3136x1344"}}}, Options: map[string]OptionConstraint{"imageResolution": {Values: []any{"2k"}}}}
	for _, value := range []string{"21:9", "7:3", "3136x1344"} {
		intent := normalizeImageSizeIntent(spec, ModelRequestIntent{Capability: "image", Options: map[string]any{"size": value, "imageResolution": "2k"}})
		if intent.Options["size"] != "21:9" {
			t.Fatalf("%s became %v", value, intent.Options["size"])
		}
	}
}
