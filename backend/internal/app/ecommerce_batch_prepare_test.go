package app

import (
	"encoding/json"
	"testing"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	_ "modernc.org/sqlite"
	"yingce/backend/internal/model"
	"yingce/backend/internal/workbench"
)

// 走真实系统模型目录、工作台解析和计费准备，不启动 worker 或调用上游。
func TestEcommerceBatchPrepareStableQuote(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: "file:" + newID() + "?mode=memory&cache=shared"}, &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	s, _, _, _ := creationTestServiceOnDatabase(t, db)
	if err := db.AutoMigrate(&model.EcommerceBatch{}, &model.EcommerceBatchItem{}, &model.EcommerceBatchResource{}); err != nil {
		t.Fatal(err)
	}
	features := defaultFeatureAvailability()
	features.EcommerceEnabled, features.ImageWorkbenchEnabled, features.CreditsEnabled = true, true, true
	saveAdmissionFeatures(t, s, features)
	profile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceOpenAIImage), "gpt-image-2")
	for _, row := range []any{
		&model.ChannelModel{
			ID: "image-model", ChannelID: "channel", ModelKey: "gpt-image-2", ProviderModelKey: "gpt-image-2",
			Capability: "image", Protocol: model.ChannelInterfaceOpenAIImage, CapabilityConfigJSON: mustEncodeModelCapabilityConfig(t, profile),
			BillingMode: "fixed_request", UnitPriceMicrocredits: 200, PriceConfigured: true, Enabled: true,
		},
		&model.ChannelModelPriceTier{ID: "image-tier", ChannelModelID: "image-model", SelectorKey: "{}", SelectorJSON: "{}", BillingMode: "fixed_request", UnitPriceMicrocredits: 200, PriceConfigured: true, Enabled: true},
		&model.Resource{ID: "product", UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png", Width: 800, Height: 800, Size: 2048},
		&model.EcommerceProject{
			ID: "shop", UserID: "user", Name: "杯子", Revision: 1, ActiveRoundID: "round",
			DraftJSON: `{"productName":"杯子","imageType":"main","count":1,"references":[{"role":"primary","resourceId":"product"}]}`,
			PlanJSON:  `{"images":[{"id":"slot","imageType":"main","prompt":"白底商品图","ratio":"1:1","imageModel":"gpt-image-2"}]}`,
		},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	req := WorkbenchTaskInput{
		EcommerceProjectID: "shop", Kind: WorkbenchKindImage, Prompt: "白底商品图", Model: "gpt-image-2", ChannelID: "channel",
		Parameters: map[string]any{"size": "1024x1024", "count": 1},
		References: []workbench.TaskReference{{Kind: "image", ResourceID: "product", Role: "reference"}},
	}
	quote, err := s.QuoteEcommerceBatch("user", EcommerceBatchQuoteRequest{
		IdempotencyKey: "quote-image", Name: "主图报价", Concurrency: 1,
		Items: []EcommerceBatchImageRequest{{ProjectID: "shop", Revision: 1, ImageID: "slot", Request: req}},
	})
	if err != nil {
		t.Fatal(err)
	}
	row, err := s.EcommerceBatch("user", quote.ID)
	if err != nil || len(row.Items) != 1 || row.AmountMicrocredits <= 0 {
		t.Fatalf("missing persisted quote: %v", err)
	}
	item := row.Items[0]
	var saved WorkbenchTaskInput
	if err := json.Unmarshal([]byte(item.RequestJSON), &saved); err != nil {
		t.Fatal(err)
	}
	task, order, binding, err := s.prepareEcommerceBatchImage("user", row.ID, item.ID, saved, &item.AmountMicrocredits)
	if err != nil {
		t.Fatal(err)
	}
	if len(binding) != 64 || binding != item.Binding || task.AuthorizedChargeMicrocredits != row.AmountMicrocredits ||
		order == nil || task.BillingOrderID != order.ID || !order.ChargeLimitSet || order.ChargeLimitMicrocredits != item.AmountMicrocredits {
		t.Fatal("unchanged model and quote lost their binding or charge ceiling")
	}
	var input struct {
		Metadata map[string]any `json:"metadata"`
	}
	if json.Unmarshal([]byte(task.InputJSON), &input) != nil || input.Metadata["ecommerceBatchId"] != row.ID || input.Metadata["ecommerceBatchItemId"] != item.ID {
		t.Fatal("prepared task lost its batch or item identity")
	}
	if err := db.Model(&model.ChannelModelPriceTier{}).Where("id = ?", "image-tier").Updates(map[string]any{"unit_price_microcredits": 400, "price_version": 2}).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, _, err = s.prepareEcommerceBatchImage("user", row.ID, item.ID, saved, &item.AmountMicrocredits); err == nil {
		t.Fatal("higher price accepted under previous cap")
	}
	if _, _, next, err := s.prepareEcommerceBatchImage("user", row.ID, item.ID, saved, nil); err != nil || next == binding {
		t.Fatalf("price change did not produce a new binding: %v", err)
	}
	for _, table := range []any{&model.Task{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}} {
		var count int64
		if err := db.Model(table).Count(&count).Error; err != nil || count != 0 {
			t.Fatalf("preparation wrote %d rows to %T: %v", count, table, err)
		}
	}

	// 重新确认新价后只运行本地入队事务。模拟另一实例仍持有旧进度，不能重建订单。
	row, err = s.ControlEcommerceBatch("user", row.ID, EcommerceBatchControlRequest{Version: row.Version, Action: "requote"})
	if err != nil {
		t.Fatal(err)
	}
	row, err = s.ControlEcommerceBatch("user", row.ID, EcommerceBatchControlRequest{Version: row.Version, Action: "start", MaxChargeMicrocredits: &row.AmountMicrocredits})
	if err != nil {
		t.Fatal(err)
	}
	policy, err := s.RuntimePolicy()
	if err != nil {
		t.Fatal(err)
	}
	stale := *row
	if err = s.enqueueEcommerceBatchImage(row, 0, policy); err != nil {
		t.Fatal(err)
	}
	if err = s.enqueueEcommerceBatchImage(&stale, 0, policy); err == nil {
		t.Fatal("stale image slot was billed twice")
	}
	project, err := s.repo.EcommerceProject("user", "shop")
	var plan model.EcommercePlan
	if err != nil || json.Unmarshal([]byte(project.PlanJSON), &plan) != nil || len(plan.Images) != 1 ||
		plan.Images[0].TaskID == "" || plan.Images[0].TaskID != row.Items[0].TaskID || project.Revision != 2 {
		t.Fatalf("missing saved item receipt: %v", err)
	}
	for _, table := range []any{&model.Task{}, &model.BillingOrder{}, &model.CreditLedgerEntry{}} {
		var count int64
		if err := db.Model(table).Count(&count).Error; err != nil || count != 1 {
			t.Fatalf("expected one task and reservation, got %d rows in %T: %v", count, table, err)
		}
	}
}
