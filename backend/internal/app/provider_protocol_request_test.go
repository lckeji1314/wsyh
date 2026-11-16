package app

import (
	"testing"

	"yingce/backend/internal/model"
)

func TestProtocolRequestFromInputUsesConfiguredBase64ForOpenAIImage(t *testing.T) {
	request := protocolRequestFromInput(canvasGenerationInput{
		Mode: "image",
		Config: providerConfig{
			InterfaceType: string(model.ChannelInterfaceOpenAIImage),
			ImageParameters: map[string]any{
				"size": "1024x1024",
			},
		},
		ImageCapability: &ImageCapabilityConfig{
			ResponseFormat: ParameterSupport{Supported: true, Default: "b64_json"},
		},
	})

	if got := request.ProviderOptions[string(model.ChannelInterfaceOpenAIImage)]["response_format"]; got != "b64_json" {
		t.Fatalf("response_format = %#v, want b64_json", got)
	}
}

func TestProtocolRequestFromInputOmitsAutomaticOpenAIImageFormat(t *testing.T) {
	request := protocolRequestFromInput(canvasGenerationInput{
		Mode: "image",
		Config: providerConfig{
			InterfaceType:   string(model.ChannelInterfaceOpenAIImage),
			ImageParameters: map[string]any{"size": "1024x1024"},
		},
		ImageCapability: &ImageCapabilityConfig{
			ResponseFormat: ParameterSupport{Supported: true, Default: "auto"},
		},
	})

	if _, ok := request.ProviderOptions[string(model.ChannelInterfaceOpenAIImage)]["response_format"]; ok {
		t.Fatal("response_format should be omitted when the model default is auto")
	}
}

func TestProtocolRequestFromInputKeepsURLForUnsupportedOpenAIImageFormat(t *testing.T) {
	request := protocolRequestFromInput(canvasGenerationInput{
		Mode:   "image",
		Config: providerConfig{InterfaceType: string(model.ChannelInterfaceOpenAIImage)},
		ImageCapability: &ImageCapabilityConfig{
			ResponseFormat: ParameterSupport{Supported: false},
		},
	})

	if _, ok := request.ProviderOptions[string(model.ChannelInterfaceOpenAIImage)]["response_format"]; ok {
		t.Fatal("response_format should be omitted when the capability is unsupported")
	}
}

func TestProtocolRequestFromInputPreservesPromptOptimizationChoice(t *testing.T) {
	for _, tc := range []struct {
		name      string
		value     string
		profile   *VideoCapabilityConfig
		want      bool
		wantUnset bool
	}{
		{"unspecified", "", nil, false, true},
		{"enabled", "true", nil, true, false},
		{"disabled overrides default", "false", &VideoCapabilityConfig{PromptOptimization: VideoBooleanConfig{Supported: true, Default: true}}, false, false},
		{"uses enabled admin default", "", &VideoCapabilityConfig{PromptOptimization: VideoBooleanConfig{Supported: true, Default: true}}, true, false},
		{"uses disabled admin default", "", &VideoCapabilityConfig{PromptOptimization: VideoBooleanConfig{Supported: true, Default: false}}, false, false},
		{"unsupported", "", &VideoCapabilityConfig{PromptOptimization: VideoBooleanConfig{Default: true}}, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			request := protocolRequestFromInput(canvasGenerationInput{
				Mode: "video", Config: providerConfig{VideoPromptOptimization: tc.value}, VideoCapability: tc.profile,
			})
			if tc.wantUnset {
				if request.PromptOptimization != nil {
					t.Fatalf("prompt optimization = %v, want unset", *request.PromptOptimization)
				}
				return
			}
			if request.PromptOptimization == nil || *request.PromptOptimization != tc.want {
				t.Fatalf("prompt optimization = %v, want %v", request.PromptOptimization, tc.want)
			}
		})
	}
}
