package app

import (
	"encoding/json"
	"testing"

	"yingce/backend/internal/model"
)

func TestEcommerceQueueFinishPlanningAfterInterruption(t *testing.T) {
	s, db, _, _ := ecommerceCreationTestService(t)
	const owner, signature = "user", `{"fields":["水杯"],"count":1}`
	project, err := s.CreateEcommerceProject(owner)
	if err != nil {
		t.Fatal(err)
	}
	draft := EcommerceDraft{
		ProductName: "水杯", Platform: "taobao", ImageType: "white", Count: 1, NoText: true,
		Language: "en", Ratio: "1:1", Resolution: "2K", ImageModel: "image-model", ReferenceMode: "product",
		References: []EcommerceReference{{ResourceID: "queue-actual", Role: "primary"}},
	}
	photo := model.Resource{ID: "queue-actual", UserID: owner, Status: model.ResourceStatusReady, Kind: "image", MimeType: "image/png", Size: 2048, Width: 1024, Height: 1024}
	if err := db.Create(&photo).Error; err != nil {
		t.Fatal(err)
	}
	project, err = s.SaveEcommerceProject(owner, project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Name: "水杯", Draft: draft, HistoryMode: ecommerceHistoryModeRounds, ActiveRoundID: project.ActiveRoundID})
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(project.DraftJSON), &draft); err != nil {
		t.Fatal(err)
	}
	revision := project.Revision
	page := ecommerceWorkbenchTestPage("image-1", "white", "", "", "")
	page.TaskID, page.Reused, page.LayoutMode, page.VerifiedClaims = "forged", true, "precise", "模型虚构卖点"
	plan := model.EcommercePlan{
		InputSignature: "forged", TrialImageID: "foreign", ProductSummary: "水杯", VisualStrategy: "白底陈列",
		ConfirmedFacts: []string{"模型虚构参数"}, UncertainFacts: []string{"核实外包装"}, QualityChecks: []string{"核对标签"},
		Images: []model.EcommercePlanTask{page},
	}
	meta := map[string]any{"source": "ecommerce-agent", "stage": "planning", "ecommercePlanningAdmission": true, "ecommerceAgentAdapter": ecommerceWorkbenchAdapter, "ecommerceProjectId": project.ID, "ecommerceDraft": draft}
	input := func() string { return mustJSON(map[string]any{"mode": "text", "metadata": meta}) }
	task := model.Task{ID: "queue-plan", UserID: owner, ProjectID: project.ID, Operation: "text", Type: ecommercePlanningTaskType, Status: model.TaskStatusSucceeded, InputJSON: input(), ResultJSON: mustJSON(map[string]string{"text": mustJSON(plan)})}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	finish := func() error { return s.settleQueuedEcommercePlanning(owner, project.ID, revision, &task, signature) }
	if err := finish(); err == nil {
		t.Fatal("accepted task without admission")
	}
	receipt := model.EcommercePlanningAdmission{UserID: owner, ProjectID: project.ID, ProjectRevision: revision, TaskID: task.ID, KeyHash: creationHash("operation"), RequestHash: creationHash("request")}
	if err := db.Create(&receipt).Error; err != nil {
		t.Fatal(err)
	}
	meta["stage"] = "product-understanding"
	task.InputJSON = input()
	if err := finish(); err == nil {
		t.Fatal("wrong stage accepted")
	}
	meta["stage"] = "planning"
	other := draft
	other.Language = "zh-CN"
	meta["ecommerceDraft"] = other
	task.InputJSON = input()
	if err := finish(); err == nil {
		t.Fatal("wrong language accepted")
	}
	meta["ecommerceDraft"] = draft
	task.InputJSON = input()
	result := task.ResultJSON
	task.ResultJSON = mustJSON(map[string]any{"text": mustJSON(plan), "skillReview": map[string]string{"status": "needs_review", "message": "待复核"}})
	if err := finish(); err == nil {
		t.Fatal("unverified draft was automatically applied")
	}
	unchanged, err := s.repo.EcommerceProject(owner, project.ID)
	if err != nil || unchanged.Revision != revision || unchanged.PlanJSON != project.PlanJSON {
		t.Fatalf("pending review changed the published plan: %v", err)
	}
	task.ResultJSON = result
	if err := finish(); err != nil {
		t.Fatal(err)
	}
	if err := finish(); err != nil {
		t.Fatalf("lost queue acknowledgement did not recover: %v", err)
	}
	saved, err := s.repo.EcommerceProject(owner, project.ID)
	if err != nil {
		t.Fatal(err)
	}
	var accepted model.EcommercePlan
	if saved.Revision != revision+1 || json.Unmarshal([]byte(saved.PlanJSON), &accepted) != nil || accepted.InputSignature != signature || len(accepted.Images) != 1 || len(accepted.ConfirmedFacts) != 1 || accepted.ConfirmedFacts[0] != draft.ProductName || len(accepted.UncertainFacts) != 1 {
		t.Fatalf("invalid persisted plan: %+v", saved)
	}
	got := accepted.Images[0]
	if got.Language != draft.Language || got.TaskID != "" || got.Reused || got.LayoutMode != "" || got.VerifiedClaims != "" || accepted.TrialImageID != "" {
		t.Fatalf("model execution state survived: %+v", got)
	}
	accepted.Images[0].Prompt = "人工确认稿"
	changed, err := s.SaveEcommerceProject(owner, saved.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Name: saved.Name, Draft: draft, Plan: &accepted, HistoryMode: ecommerceHistoryModeRounds, ActiveRoundID: saved.ActiveRoundID})
	if err != nil {
		t.Fatal(err)
	}
	if err := finish(); err == nil {
		t.Fatal("superseded result reported as freshly saved")
	}
	current, err := s.repo.EcommerceProject(owner, project.ID)
	if err != nil || current.Revision != changed.Revision || current.PlanJSON != changed.PlanJSON {
		t.Fatalf("manual edit overwritten: %v", err)
	}
}
