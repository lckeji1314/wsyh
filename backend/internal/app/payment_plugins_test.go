package app

import (
	"errors"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/payment"
	"yingce/backend/internal/protocol"
)

func TestBundledPaymentPluginsMatchHostProviders(t *testing.T) {
	manifests := bundledPaymentPluginManifests()
	if len(manifests) != 2 {
		t.Fatalf("payment plugin manifests = %d", len(manifests))
	}
	for _, manifest := range manifests {
		if err := protocol.ValidateManifest(manifest); err != nil {
			t.Fatalf("validate %s: %v", manifest.Metadata.ID, err)
		}
		management := pluginManagement(manifest.Metadata.ID, PluginOriginSystem)
		if management.Kind != PluginKindPayment || management.Origin != PluginOriginSystem || management.ActivationScope != PluginScopeSystem {
			t.Fatalf("plugin %s management = %#v", manifest.Metadata.ID, management)
		}
		if len(manifest.Contributes.PaymentProviders) != 1 {
			t.Fatalf("plugin %s payment contributions = %d", manifest.Metadata.ID, len(manifest.Contributes.PaymentProviders))
		}
		contribution := manifest.Contributes.PaymentProviders[0]
		if contribution.ID == "" || contribution.Icon == "" || contribution.CheckoutMode == "" {
			t.Fatalf("plugin %s has incomplete payment contribution: %#v", manifest.Metadata.ID, contribution)
		}
	}
}

func TestBundledPaymentPluginsLoadFromSystemSource(t *testing.T) {
	center, err := newPluginRuntime(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	plugins := make(map[string]PluginView)
	for _, plugin := range center.list() {
		plugins[plugin.Manifest.ID] = plugin
	}
	for _, manifest := range bundledPaymentPluginManifests() {
		plugin, ok := plugins[manifest.Metadata.ID]
		if !ok {
			t.Fatalf("system payment plugin %s is missing", manifest.Metadata.ID)
		}
		if plugin.Source != PluginOriginSystem || !plugin.Manifest.Trusted {
			t.Fatalf("system payment plugin %s = %#v", manifest.Metadata.ID, plugin)
		}
	}
}

func TestSystemPaymentPluginsRegisterRPCProviders(t *testing.T) {
	center, err := newPluginRuntime(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	registry := center.paymentRegistrySnapshot()
	if registry == nil {
		t.Fatal("payment registry is nil")
	}
	for _, providerID := range []string{PaymentProviderAlipay, PaymentProviderWeChat, "xunhupay-aggregate"} {
		provider, ok := registry.Get(providerID)
		if !ok {
			t.Fatalf("payment provider %q is missing", providerID)
		}
		if _, ok := provider.(*payment.RPCProvider); !ok {
			t.Fatalf("payment provider %q has type %T, want *payment.RPCProvider", providerID, provider)
		}
		if provider.Descriptor().PluginID == "" || provider.Descriptor().PluginVersion == "" {
			t.Fatalf("payment provider %q is missing plugin identity: %#v", providerID, provider.Descriptor())
		}
		err := provider.ValidateConfig(nil)
		var providerErr *payment.ProviderError
		if !errors.As(err, &providerErr) {
			t.Fatalf("provider %q ValidateConfig() = %T %v, want ProviderError", providerID, err, err)
		}
		if providerErr.Code == "plugin_executable_missing" || providerErr.Code == "plugin_exec_format_error" || providerErr.Code == "plugin_start_failed" {
			t.Fatalf("provider %q failed to start: %#v cause=%v", providerID, providerErr, providerErr.Cause)
		}
	}
}

func TestPaymentRegistryFailsClosedWhenOfficialPackagesAreMissing(t *testing.T) {
	t.Setenv("CANVAS_OFFICIAL_PLUGIN_DIR", t.TempDir())
	center, err := newPluginRuntime(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	registry := center.paymentRegistrySnapshot()
	if registry == nil {
		t.Fatal("payment registry is nil")
	}
	for _, providerID := range []string{PaymentProviderAlipay, PaymentProviderWeChat, "xunhupay-aggregate"} {
		if _, ok := registry.Get(providerID); ok {
			t.Fatalf("payment provider %q unexpectedly came from host fallback", providerID)
		}
	}
	for _, plugin := range center.list() {
		if plugin.Management.Kind == PluginKindPayment && plugin.Status != "invalid" {
			t.Fatalf("missing package payment plugin %q status = %q, want invalid", plugin.Manifest.ID, plugin.Status)
		}
	}
}

func TestTopupProductCreditAmountStaysWithinSafeLimit(t *testing.T) {
	if _, err := topupProductFromRequest("product", "admin", TopupProductRequest{
		Name: "过大积分商品", Kind: model.TopupProductKindCredits, AmountFen: 1, CreditsMicrocredits: maxTopupCreditsMicrocredits + 1,
	}); err == nil {
		t.Fatal("expected oversized top-up credits to be rejected")
	}
	if _, err := topupProductFromRequest("product", "admin", TopupProductRequest{
		Name: "有效积分商品", Kind: model.TopupProductKindCredits, AmountFen: 1, CreditsMicrocredits: maxTopupCreditsMicrocredits,
	}); err != nil {
		t.Fatalf("maximum safe top-up credits: %v", err)
	}
}

func TestTopupProductMarketingAndBonusValidation(t *testing.T) {
	base := TopupProductRequest{
		Name: "套餐", Kind: model.TopupProductKindCredits, AmountFen: 100, Currency: "CNY",
		ReferenceAmountFen: 200, BadgeText: "推荐", CardTheme: model.TopupCardThemePopular, Featured: true,
		Subtitle: "高频创作者", UsageEstimate: "约可生成 150 条高清短剧镜头",
		UrgencyText: "跨年特惠仅限 66 份", ShowUnitValue: true,
		Perks:               []string{"全模型通用", "赠金立即到账", "支持开票"},
		CreditsMicrocredits: 120_000_000, BonusCreditsMicrocredits: 20_000_000,
	}
	product, err := topupProductFromRequest("id", "admin", base)
	if err != nil || product.Revision != 1 || product.BadgeText != base.BadgeText || product.CardTheme != model.TopupCardThemePopular || !product.Featured || product.CreditsMicrocredits != 120_000_000 || product.Subtitle != base.Subtitle || product.UsageEstimate != base.UsageEstimate || product.UrgencyText != base.UrgencyText || !product.ShowUnitValue || len(product.Perks) != 3 {
		t.Fatalf("product=%+v err=%v", product, err)
	}
	for _, tc := range []struct {
		name   string
		mutate func(*TopupProductRequest)
	}{
		{"bonus_equals_total", func(r *TopupProductRequest) { r.BonusCreditsMicrocredits = r.CreditsMicrocredits }},
		{"negative_bonus", func(r *TopupProductRequest) { r.BonusCreditsMicrocredits = -1 }},
		{"wrong_bonus_kind", func(r *TopupProductRequest) { r.BonusStorageBytes = 1 << 30 }},
		{"low_reference", func(r *TopupProductRequest) { r.ReferenceAmountFen = 99 }},
		{"missing_kind", func(r *TopupProductRequest) { r.Kind = "" }},
		{"unknown_kind", func(r *TopupProductRequest) { r.Kind = "unknown" }},
		{"invalid_card_theme", func(r *TopupProductRequest) { r.CardTheme = "neon" }},
		{"long_badge", func(r *TopupProductRequest) { r.BadgeText = strings.Repeat("字", 13) }},
		{"newline_badge", func(r *TopupProductRequest) { r.BadgeText = "第一行\n第二行" }},
		{"long_subtitle", func(r *TopupProductRequest) { r.Subtitle = strings.Repeat("字", 49) }},
		{"newline_subtitle", func(r *TopupProductRequest) { r.Subtitle = "第一行\n第二行" }},
		{"too_many_perks", func(r *TopupProductRequest) { r.Perks = []string{"1", "2", "3", "4", "5"} }},
		{"long_perk", func(r *TopupProductRequest) { r.Perks = []string{strings.Repeat("益", 25)} }},
		{"long_usage_estimate", func(r *TopupProductRequest) { r.UsageEstimate = strings.Repeat("镜", 29) }},
		{"newline_usage_estimate", func(r *TopupProductRequest) { r.UsageEstimate = "第一行\n第二行" }},
		{"long_urgency_text", func(r *TopupProductRequest) { r.UrgencyText = strings.Repeat("限", 29) }},
		{"newline_urgency_text", func(r *TopupProductRequest) { r.UrgencyText = "第一行\n第二行" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input := base
			tc.mutate(&input)
			if _, err := topupProductFromRequest("id", "admin", input); err == nil {
				t.Fatal("invalid marketing offer accepted")
			}
		})
	}
	boundary := base
	boundary.ReferenceAmountFen = base.AmountFen
	boundary.CardTheme = ""
	boundary.ShowUnitValue = false
	boundary.Subtitle = strings.Repeat("字", 48)
	boundary.UsageEstimate = strings.Repeat("镜", 28)
	boundary.UrgencyText = strings.Repeat("限", 28)
	if built, err := topupProductFromRequest("id", "admin", boundary); err != nil || built.CardTheme != model.TopupCardThemeStandard || built.ShowUnitValue {
		t.Fatalf("valid display limits rejected: product=%+v err=%v", built, err)
	}
	storage := TopupProductRequest{Name: "存储", Kind: model.TopupProductKindStorage, AmountFen: 100, Currency: "CNY", StorageBytes: 12 << 30, BonusStorageBytes: 2 << 30, StorageDurationDays: 31}
	if product, err := topupProductFromRequest("storage", "admin", storage); err != nil || product.StorageBytes != 12<<30 || product.BonusStorageBytes != 2<<30 || product.ReferenceAmountFen != 0 || product.CardTheme != model.TopupCardThemeStandard || product.ShowUnitValue {
		t.Fatalf("storage=%+v err=%v", product, err)
	}
	storage.BonusStorageBytes = storage.StorageBytes
	if _, err := topupProductFromRequest("storage", "admin", storage); err == nil {
		t.Fatal("storage bonus equaling total accepted")
	}
}

func TestXunHuPayOfficialPackageIsPaymentPlugin(t *testing.T) {
	center, err := newPluginRuntime(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var plugin PluginView
	for _, item := range center.list() {
		if item.Manifest.ID == "official-payment-xunhupay" {
			plugin = item
			plugin.Management = pluginManagementFromView(item)
			break
		}
	}
	if plugin.Manifest.ID == "" {
		t.Fatal("official-payment-xunhupay is missing")
	}
	if plugin.Management.Kind != PluginKindPayment || plugin.Source != PluginOriginOfficial {
		t.Fatalf("xunhupay plugin = %#v", plugin)
	}
	if len(plugin.Manifest.Contributes.PaymentProviders) != 1 || plugin.Manifest.Contributes.PaymentProviders[0].ID != "xunhupay-aggregate" {
		t.Fatalf("xunhupay contributions = %#v", plugin.Manifest.Contributes.PaymentProviders)
	}
	registry := center.paymentRegistrySnapshot()
	if registry == nil {
		t.Fatal("payment registry is nil")
	}
	provider, ok := registry.Get("xunhupay-aggregate")
	if !ok {
		t.Fatal("xunhupay-aggregate provider is missing")
	}
	if _, ok := provider.(*payment.RPCProvider); !ok {
		t.Fatalf("xunhupay provider type = %T", provider)
	}
}

func TestZhiFuFMOfficialPackageIsPaymentPlugin(t *testing.T) {
	center, err := newPluginRuntime(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var plugin PluginView
	for _, item := range center.list() {
		if item.Manifest.ID == "official-payment-zhifufm" {
			plugin = item
			plugin.Management = pluginManagementFromView(item)
			break
		}
	}
	if plugin.Manifest.ID == "" {
		t.Fatal("official-payment-zhifufm is missing")
	}
	if plugin.Management.Kind != PluginKindPayment || plugin.Source != PluginOriginOfficial {
		t.Fatalf("zhifufm plugin = %#v", plugin)
	}
	if len(plugin.Manifest.Contributes.PaymentProviders) != 1 || plugin.Manifest.Contributes.PaymentProviders[0].ID != "zhifufm-pay" {
		t.Fatalf("zhifufm contributions = %#v", plugin.Manifest.Contributes.PaymentProviders)
	}
	registry := center.paymentRegistrySnapshot()
	if registry == nil {
		t.Fatal("payment registry is nil")
	}
	provider, ok := registry.Get("zhifufm-pay")
	if !ok {
		t.Fatal("zhifufm-pay provider is missing")
	}
	if _, ok := provider.(*payment.RPCProvider); !ok {
		t.Fatalf("zhifufm provider type = %T", provider)
	}
}

func TestEpayOfficialPackageIsPaymentPlugin(t *testing.T) {
	center, err := newPluginRuntime(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var plugin PluginView
	for _, item := range center.list() {
		if item.Manifest.ID == "official-payment-epay" {
			plugin = item
			plugin.Management = pluginManagementFromView(item)
			break
		}
	}
	if plugin.Manifest.ID == "" {
		t.Fatal("official-payment-epay is missing")
	}
	if plugin.Management.Kind != PluginKindPayment || plugin.Source != PluginOriginOfficial {
		t.Fatalf("epay plugin = %#v", plugin)
	}
	if len(plugin.Manifest.Contributes.PaymentProviders) != 1 || plugin.Manifest.Contributes.PaymentProviders[0].ID != "epay" {
		t.Fatalf("epay contributions = %#v", plugin.Manifest.Contributes.PaymentProviders)
	}
	registry := center.paymentRegistrySnapshot()
	if registry == nil {
		t.Fatal("payment registry is nil")
	}
	provider, ok := registry.Get("epay")
	if !ok {
		t.Fatal("epay provider is missing")
	}
	if _, ok := provider.(*payment.RPCProvider); !ok {
		t.Fatalf("epay provider type = %T", provider)
	}
	if err := provider.ValidateConfig(payment.Config{"pid": "test-merchant", "key": "test-key"}); err == nil {
		t.Fatal("packaged epay executable must reject a missing gateway")
	}
	if err := provider.ValidateConfig(payment.Config{"pid": "test-merchant", "key": "test-key", "gateway": "https://pay.example"}); err != nil {
		t.Fatalf("packaged epay executable rejected explicit configuration: %v", err)
	}
}
