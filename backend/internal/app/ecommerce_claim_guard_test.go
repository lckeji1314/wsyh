package app

import (
	"testing"

	"yingce/backend/internal/model"
)

func TestEcommerceVisualPreferencesAreNotProductEvidence(t *testing.T) {
	draft := EcommerceDraft{
		ProductProfile:   &EcommerceProductProfile{KeepStyle: true, StylePrompt: "续航24小时"},
		ProductionGroups: []EcommerceProductionGroup{{ID: "detail", Count: 1, Instruction: "续航24小时"}},
	}
	plan := model.EcommercePlan{Sample: &model.EcommerceSample{Description: "续航24小时"}}
	if err := validateEcommercePageClaims(draft, plan, model.EcommercePlanTask{GroupID: "detail", Copy: "续航24小时"}, 0); err == nil {
		t.Fatal("sample or group instructions promoted to product evidence")
	}
}

func TestEcommercePageClaimsRequireUserEvidence(t *testing.T) {
	for _, tc := range []struct {
		name, prompt, copy, evidence string
		allowed                      bool
	}{
		{"creative only", "蓝色外观，柔和自然光", "陪伴每一天", "", true},
		{"unverified battery", "续航24小时", "", "", false},
		{"confirmed battery", "续航24小时", "", "续航24小时", true},
		{"different battery", "续航25小时", "", "续航24小时", false},
		{"negated claim", "禁止编造续航24小时", "", "", true},
		{"claim after negation", "禁止编造续航24小时，但续航24小时", "", "", false},
		{"claim after conjunction", "禁止编造续航24小时，同时续航24小时", "", "", false},
		{"unverified capacity", "", "容量500ml", "", false},
		{"confirmed capacity", "", "容量500ml", "容量500ml", true},
		{"capacity substring", "", "容量500ml", "容量1500ml", false},
		{"power", "额定功率25W", "", "", false},
		{"dimension", "机身高度16cm", "", "", false},
		{"camera", "85mm微距镜头", "", "", true},
		{"wrong dimension", "", "长20cm", "长25cm", false},
		{"price", "", "券后价99元", "", false},
		{"promotion", "", "限时买一送一", "", false},
		{"confirmed promotion", "", "限时买一送一", "买一送一", true},
		{"unverified material", "真皮耳垫", "", "", false},
		{"unverified silicone", "奶嘴采用硅胶", "", "", false},
		{"confirmed silicone", "奶嘴采用硅胶", "", "硅胶", true},
		{"background glass", "背景使用玻璃台面", "", "", true},
		{"unverified safety", "", "不含BPA", "", false},
		{"unverified certification", "FDA认证", "", "", false},
		{"unverified function", "主动降噪", "", "", false},
		{"negated evidence", "主动降噪", "", "不支持主动降噪", false},
		{"negative evidence", "防水", "", "无防水性能", false},
		{"not waterproof", "waterproof", "", "not waterproof", false},
		{"no rating", "waterproof", "", "No waterproof rating", false},
		{"does not support", "waterproof", "", "Does not support waterproof features", false},
		{"negative contraction", "waterproof", "", "It isn't waterproof", false},
		{"negative instruction", "waterproof", "", "Do not claim waterproof", false},
		{"independent clause", "waterproof", "", "No ANC but waterproof", true},
		{"independent sentence", "waterproof", "", "not waterproof. Updated model is waterproof", true},
		{"word boundary", "waterproof", "", "Piano waterproof", true},
		{"positive reminder", "Do not forget to add Bluetooth 5.3", "", "", false},
		{"independent positive instruction", "No logo and show waterproof", "", "", false},
		{"unrelated absence", "No logo on this waterproof speaker", "", "", false},
		{"unrelated exclusion", "A product without a logo is waterproof", "", "", false},
		{"positive emphasis", "Not only waterproof but light", "", "", false},
		{"negative proof", "waterproof", "", "No proof of waterproof protection", false},
		{"long negative evidence", "waterproof", "", "Do not add any unsupported label or performance icons advertising waterproof.", false},
		{"before negative evidence", "waterproof", "", "Waterproof case with no ANC", true},
		{"mixed language contrast", "waterproof", "", "No ANC 但 waterproof", true},
		{"long exclusion", "Do not add any unsupported label or performance icons advertising waterproof.", "", "", true},
		{"negated list", "Do not claim ANC or waterproof", "", "", true},
		{"positive after negative", "Not waterproof, but show waterproof", "", "", false},
		{"confirmed absence claim", "不含BPA", "", "不含BPA", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			draft := EcommerceDraft{Specifications: tc.evidence}
			page := model.EcommercePlanTask{Prompt: tc.prompt, Copy: tc.copy}
			err := validateEcommercePageClaims(draft, model.EcommercePlan{}, page, 0)
			if (err == nil) != tc.allowed {
				t.Fatalf("allowed=%v error=%v", tc.allowed, err)
			}
		})
	}
	page := model.EcommercePlanTask{Prompt: "呈现产品材质细节与自然光影"}
	if err := validateEcommercePageClaims(EcommerceDraft{}, model.EcommercePlan{UncertainFacts: []string{"材质", "容量"}}, page, 0); err != nil {
		t.Fatalf("generic unknown fields should not prevent creative planning: %v", err)
	}
}
