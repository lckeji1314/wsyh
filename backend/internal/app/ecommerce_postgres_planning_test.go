package app

import (
	"fmt"
	"testing"

	"yingce/backend/internal/model"
)

// Two browsers start with the same source product and no local receipt.
// A separate language gets a distinct destination without paying for a new plan.
func TestEcommercePostgresPlanningTargetAndAdmission(t *testing.T) {
	a, b, db, _ := ecommercePostgresServices(t)
	const user = "user"
	features := defaultFeatureAvailability()
	features.EcommerceEnabled, features.CreditsEnabled = true, true
	saveAdmissionFeatures(t, a, features)
	source, err := a.CreateEcommerceProject(user)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.repo.SaveSystemSetting(&model.SystemSetting{Key: ecommerceAgentSettingKey, ValueJSON: `{"channelModelId":"planner-b","channelId":"stage-channel","modelKey":"planner-b"}`}); err != nil {
		t.Fatal(err)
	}
	textModelTestResource(t, a, db, "cup", textModelTestNoisyPNG(t, 48, 32, false))
	draft := EcommerceDraft{ProductName: "测试杯", Platform: "taobao", Language: "zh-CN", Count: 1, ImageType: "main", Ratio: "1:1", References: []EcommerceReference{{ResourceID: "cup", Role: "primary"}}}
	if err := db.Model(source).Update("draft_json", mustJSON(draft)).Error; err != nil {
		t.Fatal(err)
	}
	claim := EcommercePlanningTargetRequest{SourceProjectID: source.ID, SourceRevision: source.Revision, Draft: draft}
	var receipts [2]*EcommercePlanningTargetView
	operation := raceEcommercePostgres(t, a, b, func(s *Service, i int) (string, error) {
		target, err := s.ClaimEcommercePlanningTarget(user, claim)
		if err != nil {
			return "", err
		}
		if target == nil || target.Project == nil || target.Project.ID == "" || target.Project.ID == source.ID || target.TaskID != "" {
			return "", fmt.Errorf("unexpected target on device %d", i)
		}
		receipts[i] = target
		return target.Operation, nil
	})
	project := receipts[0].Project
	if receipts[1].Project.ID != project.ID {
		t.Fatal("duplicate target projects for the same product variant")
	}
	var requests [2]EcommercePlanningSubmitRequest
	for i, s := range []*Service{a, b} {
		req := creationTextRequest()
		req.ProjectID, req.Operation, req.Model = project.ID, "text", "planner-b"
		req.Input["config"] = map[string]any{"channelId": "stage-channel", "model": "planner-b"}
		req.Input["metadata"] = map[string]any{"source": "ecommerce-agent", "stage": "planning", "ecommerceProjectId": project.ID}
		req.Input["referenceImages"] = []any{map[string]any{"id": "cup", "storageKey": "resource:cup", "type": "image/png"}}
		input := EcommercePlanningQuoteRequest{Request: req, ProjectRevision: project.Revision}
		quote, err := s.QuoteEcommercePlanning(user, input)
		if err != nil || quote == nil || quote.MaxChargeMicrocredits != 100 {
			t.Fatalf("device %d planning quote: %v, %v", i, quote, err)
		}
		requests[i] = EcommercePlanningSubmitRequest{EcommercePlanningQuoteRequest: input, QuoteKey: quote.QuoteKey, MaxChargeMicrocredits: &quote.MaxChargeMicrocredits, IdempotencyKey: operation}
	}
	taskID := raceEcommercePostgres(t, a, b, func(s *Service, i int) (string, error) {
		task, err := s.SubmitEcommercePlanning(user, requests[i])
		if err != nil {
			return "", err
		}
		if task == nil || task.ProjectID != project.ID {
			return "", fmt.Errorf("wrong project on device %d", i)
		}
		return task.ID, nil
	})
	replay, err := b.ClaimEcommercePlanningTarget(user, claim)
	if err != nil || replay == nil || replay.TaskID != taskID || replay.Operation != operation {
		t.Fatalf("lost planning receipt: %+v, %v", replay, err)
	}
	claim.Draft.Language = "en-US"
	english, err := a.ClaimEcommercePlanningTarget(user, claim)
	if err != nil || english == nil || english.Project == nil || english.Project.ID == project.ID || english.Operation == operation || english.TaskID != "" {
		t.Fatalf("language collision: %+v, %v", english, err)
	}
	assertEcommercePostgresCharge(t, db, taskID, 100)
}
