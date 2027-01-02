package app

import (
	"encoding/json"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestEcommerceQualitySKUWithoutPhotoKeepsManualEvidence(t *testing.T) {
	image := model.EcommercePlanTask{SkuID: "blue", ImageType: "sku"}
	draft := EcommerceDraft{
		ExpectedQuantity: 7, ModelNumber: "BASE",
		References: []EcommerceReference{
			{Role: "primary", ResourceID: "front", View: "front"},
			{Role: "detail", ResourceID: "back", View: "back"},
			{Role: "sku", ResourceID: "red-photo"},
			{Role: "model", ResourceID: "person"},
		},
		Skus: []EcommerceSku{
			{ID: "red", Name: "red-only", ResourceID: "red-photo"},
			{ID: "blue", Name: "blue-only", Spec: "500ml", ExpectedQuantity: 2, Count: 12, ModelNumber: "B-2"},
		},
	}
	load := func() ecommerceQualitySource {
		source := ecommerceQualitySource{Inputs: []EcommerceQualityInput{{ResourceID: "output", Role: "result"}}}
		source.loadProduct(draft, image)
		return source
	}
	first := load()
	facts, _ := json.Marshal(first.Facts)
	if first.Reason == "" || len(first.Inputs) != 3 || first.Inputs[2].ResourceID != "back" ||
		first.Facts["expectedQuantity"] != 2 || first.Facts["modelNumber"] != "B-2" ||
		!strings.Contains(string(facts), "500ml") || strings.Contains(string(facts), "red-only") {
		t.Fatalf("missing SKU photo must retain only selected evidence: %+v", first)
	}
	draft.Skus[1].Spec = "750ml"
	second := load()
	if creationHash(first.Facts) == creationHash(second.Facts) {
		t.Fatal("a changed SKU spec reused the original manual evidence")
	}
	draft.References[1].View = "bottom"
	if creationHash(first.Inputs) == creationHash(load().Inputs) {
		t.Fatal("a changed photo role or view reused the original evidence")
	}
	draft.Skus[1].ResourceID = "blue-photo"
	draft.References = append(draft.References, EcommerceReference{Role: "sku", ResourceID: "blue-photo"})
	if source := load(); source.Reason != "" || len(source.Inputs) != 4 || source.Inputs[3].ResourceID != "blue-photo" {
		t.Fatalf("unexpected SKU evidence: %+v", source)
	}
}

func TestEcommerceQualitySnapshotSelectsArchivedVersionAndDeliverable(t *testing.T) {
	s, db, project, _ := qualityServiceFixture(t)
	if err := db.AutoMigrate(&model.EcommerceRound{}, &model.EcommerceDeliverable{}, &model.EcommerceDeliverySelection{}); err != nil {
		t.Fatal(err)
	}
	round := model.EcommerceRound{
		ID: "past", UserID: "user", ProjectID: project.ID, Version: 4, Ordinal: 2, ImageCount: 1,
		DraftJSON: `{"brand":"archive","references":[{"role":"primary","resourceId":"photo"},{"role":"detail","resourceId":"unused"}]}`,
		PlanJSON: `{"images":[{"id":"prior","taskId":"latest","copy":"edited","ratio":"1:1","versions":[
			{"id":"latest","taskId":"latest","copy":"initial"},
			{"id":"source-task","taskId":"source-task","copy":"archived","ratio":"4:5","productReferenceIds":["photo"]}
		]}]}`,
	}
	if err := db.Create(&round).Error; err != nil {
		t.Fatal(err)
	}
	req := EcommerceQualityRequest{RoundID: round.ID, ImageID: "prior", TaskID: "source-task"}
	src, err := s.ecommerceQualitySnapshot("user", project.ID, req)
	if err != nil || src.RoundVersion != 4 || src.RoundOrdinal != 2 || src.ArchivedAt.IsZero() || src.Ratio != "4:5" ||
		src.Facts["brand"] != "archive" || src.Facts["copy"] != "archived" || len(src.Inputs) != 2 ||
		src.Inputs[0].ResourceID != "finished" || src.Inputs[1].ResourceID != "photo" {
		t.Fatalf("archived evidence mismatch: %+v %v", src, err)
	}
	for _, invalid := range []EcommerceQualityRequest{
		{RoundID: round.ID, ImageID: "slot", TaskID: req.TaskID},
		{RoundID: round.ID, ImageID: req.ImageID, TaskID: "wrong"},
		{RoundID: round.ID, ImageID: req.ImageID, TaskID: req.TaskID, OutputIndex: 1},
		{RoundID: round.ID, ImageID: req.ImageID, TaskID: req.TaskID, OutputIndex: -1},
		{RoundID: project.ActiveRoundID, ImageID: req.ImageID, TaskID: req.TaskID},
	} {
		if _, err := s.ecommerceQualitySnapshot("user", project.ID, invalid); err == nil {
			t.Fatalf("accepted unrelated output: %+v", invalid)
		}
	}
	precise := strings.Replace(round.PlanJSON, `"id":"prior"`, `"id":"prior","layoutMode":"precise"`, 1)
	if err = db.Model(&round).Update("plan_json", precise).Error; err != nil {
		t.Fatal(err)
	}
	src, err = s.ecommerceQualitySnapshot("user", project.ID, req)
	if err != nil || src.Facts["copy"] != "" || src.Facts["noText"] != true {
		t.Fatalf("expected a text-free background before final layout: %+v %v", src, err)
	}
	task, err := s.repo.TaskForUser("user", req.TaskID)
	if err != nil {
		t.Fatal(err)
	}
	head := model.EcommerceDeliverySelection{
		ID:     ecommerceDeliveryKey("user", project.ID, round.ID, req.ImageID, req.TaskID, 0, "finished", task.RouteRun),
		UserID: "user", ProjectID: project.ID, RoundID: round.ID, ImageID: req.ImageID, TaskID: req.TaskID,
		RouteRun: task.RouteRun, SourceResourceID: "finished", Revision: 1, SelectedID: "layout-1",
	}
	if err := db.Create(&head).Error; err != nil {
		t.Fatal(err)
	}
	delivery := model.EcommerceDeliverable{
		SelectionID: head.ID, Adopted: true,
		ID: "layout-1", UserID: "user", ProjectID: project.ID, TaskID: req.TaskID,
		SourceResourceID: "finished", ResourceID: "composed", AssetID: "asset", Version: 1,
		LayoutJSON: `{"copy":"confirmed","position":"top","font":"sans","size":48}`,
	}
	if err := db.Create(&delivery).Error; err != nil {
		t.Fatal(err)
	}
	req.DeliverableID = delivery.ID
	if _, err = s.ecommerceQualitySnapshot("user", project.ID, req); err == nil {
		t.Fatal("accepted old selection revision")
	}
	req.SelectionRevision = &head.Revision
	req.SourceResourceID = "foreign"
	if _, err = s.ecommerceQualitySnapshot("user", project.ID, req); err == nil {
		t.Fatal("accepted unrelated source")
	}
	req.SourceResourceID = head.SourceResourceID
	src, err = s.ecommerceQualitySnapshot("user", project.ID, req)
	if err != nil || src.Inputs[0].ResourceID != "composed" || src.Facts["copy"] != "confirmed" || src.Facts["noText"] != false {
		t.Fatalf("wrong final image or copy: %+v %v", src, err)
	}
	if err := db.Model(&delivery).Update("source_resource_id", "unrelated").Error; err != nil {
		t.Fatal(err)
	}
	if _, err = s.ecommerceQualitySnapshot("user", project.ID, req); err == nil {
		t.Fatal("accepted an unrelated final image")
	}
}
