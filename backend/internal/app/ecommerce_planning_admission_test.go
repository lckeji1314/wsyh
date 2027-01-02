package app

import (
	"testing"

	"yingce/backend/internal/model"
)

// 仅走真实准入和事务，不启动 worker 或连接外部模型。
func TestEcommercePlanningAdmissionReplaysOneChargedTask(t *testing.T) {
	t.Setenv("AI_MODE", "disabled")
	s, db, _, _ := ecommerceCreationTestService(t)
	project, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	profile := DefaultModelCapabilityConfigForModel(string(model.ChannelInterfaceChatCompletion), "text-test")
	profile.Text.References.MaxImages = 4
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "cm").Update("capability_config_json", mustEncodeModelCapabilityConfig(t, profile)).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.repo.SaveSystemSetting(&model.SystemSetting{Key: ecommerceAgentSettingKey, ValueJSON: `{"channelModelId":"cm","channelId":"channel","modelKey":"text-test"}`}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Resource{ID: "cup", UserID: "user", Status: model.ResourceStatusReady, Kind: "image", MimeType: "image/png", Size: 1024, Width: 512, Height: 512}).Error; err != nil {
		t.Fatal(err)
	}
	draft := EcommerceDraft{ProductName: "测试杯", Platform: "taobao", Language: "zh-CN", Count: 1, ImageType: "main", References: []EcommerceReference{{ResourceID: "cup", Role: "primary"}}}
	if err := db.Model(project).Update("draft_json", mustJSON(draft)).Error; err != nil {
		t.Fatal(err)
	}
	request := creationTextRequest()
	request.ProjectID, request.Operation = project.ID, "text"
	request.Input["metadata"] = map[string]any{"source": "ecommerce-agent", "stage": "planning", "ecommerceProjectId": project.ID}
	request.Input["referenceImages"] = []any{map[string]any{"id": "cup", "storageKey": "resource:cup", "type": "image/png"}}
	input := EcommercePlanningQuoteRequest{Request: request, ProjectRevision: project.Revision}
	if _, err := s.QuoteEcommercePlanning("other", input); err == nil {
		t.Fatal("foreign quote")
	}
	quote, err := s.QuoteEcommercePlanning("user", input)
	if err != nil || quote.MaxChargeMicrocredits != 100 {
		t.Fatalf("quote %#v: %v", quote, err)
	}
	tooLow := quote.MaxChargeMicrocredits - 1
	submit := EcommercePlanningSubmitRequest{EcommercePlanningQuoteRequest: input, QuoteKey: quote.QuoteKey, MaxChargeMicrocredits: &tooLow, IdempotencyKey: "batch-plan"}
	if _, err = s.SubmitEcommercePlanning("user", submit); err == nil {
		t.Fatal("accepted below the current price")
	}
	submit.MaxChargeMicrocredits = &quote.MaxChargeMicrocredits
	task, err := s.SubmitEcommercePlanning("user", submit)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Model(project).Update("revision", project.Revision+1).Error; err != nil {
		t.Fatal(err)
	}
	again, err := s.SubmitEcommercePlanning("user", submit)
	if err != nil || again.ID != task.ID {
		t.Fatalf("missing replay after draft save: %v", err)
	}
	submit.Request.Prompt = "不同内容"
	if _, err := s.SubmitEcommercePlanning("user", submit); err == nil {
		t.Fatal("same key accepted for a different request")
	}
	for _, table := range []any{&model.EcommercePlanningAdmission{}, &model.Task{}, &model.BillingOrder{}} {
		var count int64
		if err := db.Model(table).Count(&count).Error; err != nil || count != 1 {
			t.Fatalf("%T: count=%d, error=%v", table, count, err)
		}
	}
}
