package app

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/png"
	"io"
	"testing"

	"yingce/backend/internal/model"
)

func TestEcommerceContinuationPreservesHistoryAndRejectsForeignTasks(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	for _, task := range []model.Task{
		{ID: "old-task", UserID: "user", ProjectID: project.ID, Type: "canvas_image", Status: model.TaskStatusSucceeded},
		{ID: "foreign-task", UserID: "other", ProjectID: project.ID, Type: "canvas_image", Status: model.TaskStatusSucceeded},
	} {
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
	}
	history := model.EcommercePlanTask{ID: "old-image", TaskID: "old-task", ImageType: "detail", Ratio: "9:16", Prompt: "original"}
	draft := EcommerceDraft{ProductName: "榨汁机", Platform: "taobao", ImageType: "detail", Count: 9}
	pending := &model.EcommercePlan{ProductSummary: "原商品", VisualStrategy: "原风格", Images: []model.EcommercePlanTask{}, PreviousImages: []model.EcommercePlanTask{history}}
	saved, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft, Plan: pending})
	if err != nil {
		t.Fatal(err)
	}
	var restored model.EcommercePlan
	if err := json.Unmarshal([]byte(saved.PlanJSON), &restored); err != nil || len(restored.PreviousImages) != 0 || len(restored.Images) != 0 {
		t.Fatal("active plan kept inline history", err, restored)
	}
	page, err := svc.EcommerceRoundPage("user", project.ID, 20, 0)
	if err != nil || page.Total != 1 || len(page.Rounds) != 1 || page.Rounds[0].Plan == nil || len(page.Rounds[0].Plan.Images) != 1 {
		t.Fatal("history lost", err, page)
	}
	if got := page.Rounds[0].Plan.Images[0]; got.Prompt != "original" || got.TaskID != "old-task" {
		t.Fatal("history changed", got)
	}
	pending.PreviousImages[0].TaskID = "foreign-task"
	if _, err := svc.SaveEcommerceProject("user", saved.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft, Plan: pending}); err == nil {
		t.Fatal("foreign history task accepted")
	}
}

func TestEcommerceReuseSavedSetAndDetailSlots(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"front", "other", "saved-set", "saved-detail", "candidate"} {
		if err := db.Create(&model.Resource{ID: id, UserID: "user", Kind: "image", Status: model.ResourceStatusReady}).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"saved-set", "saved-detail", "candidate"} {
		if err := db.Create(&model.Task{ID: id, UserID: "user", ProjectID: project.ID, Type: "canvas_image", Status: model.TaskStatusSucceeded, ResultJSON: `{"images":[{"resourceId":"` + id + `"}]}`}).Error; err != nil {
			t.Fatal(err)
		}
	}
	draft := EcommerceDraft{ProductName: "保温杯", Platform: "taobao", ImageType: "set", Count: 2, References: []EcommerceReference{{Role: "primary", ResourceID: "front"}},
		ProductionGroups: []EcommerceProductionGroup{{ID: "set", Count: 1, Ratio: "1:1"}, {ID: "detail", Count: 1, Ratio: "3:4"}}}
	scene := ecommerceWorkbenchTestPage("old-set", "scene", "", "", "")
	screen := ecommerceWorkbenchTestPage("old-screen", "detail", "", "", "")
	scene.TaskID, scene.GroupID = "saved-set", "set"
	screen.TaskID, screen.GroupID = "saved-detail", "detail"
	screen.ProductReferenceIDs = []string{"front"}
	for _, task := range []string{scene.TaskID, "candidate"} {
		scene.Versions = append(scene.Versions, model.EcommerceImageVersion{ID: task, TaskID: task, Prompt: scene.Prompt, ImageModel: scene.ImageModel, Ratio: scene.Ratio, Resolution: scene.Resolution})
	}
	plan := &model.EcommercePlan{ProductSummary: "保温杯", VisualStrategy: "自然光", Images: []model.EcommercePlanTask{scene, screen}}
	save := func(current *model.EcommerceProject, next *model.EcommercePlan, advance bool) (*model.EcommerceProject, error) {
		return svc.SaveEcommerceProject("user", current.ID, SaveEcommerceProjectRequest{Revision: current.Revision, ActiveRoundID: current.ActiveRoundID, HistoryMode: "rounds", AdvanceRound: advance, Draft: draft, Plan: next})
	}
	project, err = save(project, plan, false)
	if err != nil {
		t.Fatal(err)
	}
	project, err = save(project, nil, true)
	if err != nil {
		t.Fatal(err)
	}
	scene.ID, scene.Versions, scene.Reused = "new-set", nil, true
	screen.ID, screen.Reused = "new-detail", true
	plan.Images = []model.EcommercePlanTask{scene, screen}
	plan.Images[0].TaskID = "candidate"
	if _, err := save(project, plan, false); err == nil {
		t.Fatal("an unadopted candidate was accepted for reuse")
	}
	plan.Images[0].TaskID = screen.TaskID
	if _, err := save(project, plan, false); err == nil {
		t.Fatal("the same result filled two slots")
	}
	plan.Images[0] = scene
	draft.References = []EcommerceReference{{Role: "primary", ResourceID: "other"}}
	if _, err := save(project, plan, false); err == nil {
		t.Fatal("different product accepted because its name matched")
	}
	draft.ReserveReferences = []EcommerceReference{{Role: "primary", ResourceID: "front"}}
	project, err = save(project, plan, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := save(project, plan, false); err != nil {
		t.Fatalf("previously reused slots no longer editable: %v", err)
	}
	history, err := svc.EcommerceRoundPage("user", project.ID, 10, 0)
	if err != nil || len(history.Rounds) != 1 || len(history.Rounds[0].Plan.Images[0].Versions) != 2 {
		t.Fatalf("source history changed: %v", err)
	}
	round := history.Rounds[0]
	edit := round.Plan.Images[1]
	edit.ProductReferenceIDs = []string{"other"}
	if _, err := svc.UpdateEcommerceRoundImage("user", project.ID, round.ID, edit.ID, EcommerceRoundImageUpdateRequest{Version: round.Version, Image: &edit}); err == nil {
		t.Fatal("current product photo leaked into a previous round")
	}
}

func TestEcommerceStreamingDownloadPreservesBytesAndOwnership(t *testing.T) {
	svc, _, _, _ := ecommerceCreationTestService(t)
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewNRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	data := encoded.Bytes()
	file, _, err := svc.storeResource("user", "image", "test.png", "image/png", int64(len(data)), 1, 1, 0, bytes.NewReader(data), nil, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.EcommerceDownloadResources("other", []string{file.ID}, nil); err == nil {
		t.Fatal("foreign resource exported")
	}
	if _, err := svc.EcommerceDownloadResources("user", []string{file.ID, file.ID}, nil); err == nil {
		t.Fatal("duplicate resource accepted")
	}
	files, err := svc.EcommerceDownloadResources("user", []string{file.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var body bytes.Buffer
	if err := svc.WriteEcommerceDownload(context.Background(), "user", files, &body); err != nil {
		t.Fatal(err)
	}
	archive, err := zip.NewReader(bytes.NewReader(body.Bytes()), int64(body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	if len(archive.File) != 1 || archive.File[0].Name != "01.png" {
		t.Fatal("wrong archive")
	}
	reader, err := archive.File[0].Open()
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	actual, err := io.ReadAll(reader)
	if err != nil || !bytes.Equal(actual, data) {
		t.Fatal("original image changed", err)
	}
	for _, groups := range [][]string{{"main", "set"}, {"../escape"}, {""}} {
		if _, err := svc.EcommerceDownloadResources("user", []string{file.ID}, groups); err == nil {
			t.Fatalf("accepted invalid download group %q", groups)
		}
	}
	for group, folder := range map[string]string{"main": "01_商品主图", "set": "02_产品套图", "detail": "03_商品详情页", "other": "04_其他作品"} {
		grouped, err := svc.EcommerceDownloadResources("user", []string{file.ID}, []string{group})
		if err != nil {
			t.Fatal(err)
		}
		body.Reset()
		if err := svc.WriteEcommerceDownload(context.Background(), "user", grouped, &body); err != nil {
			t.Fatal(err)
		}
		archive, err := zip.NewReader(bytes.NewReader(body.Bytes()), int64(body.Len()))
		if err != nil || len(archive.File) != 1 || archive.File[0].Name != folder+"/01.png" {
			t.Fatalf("invalid export folder %s: %v", group, err)
		}
	}
}

func TestEcommercePartialDirectionsNeverInventMissingObservations(t *testing.T) {
	draft := EcommerceDraft{Count: 9, Ratio: "9:16"}
	raw := `{"brief":{"category":"便携榨汁机","structure":["透明杯身"]},"recommendations":[{"label":"unfinished`
	recovered, ok := ecommerceRecoverDirections(raw, draft)
	if !ok || len(recovered.Recommendations) != 4 || len(recovered.Brief.Structure) != 1 {
		t.Fatal("complete observation not recovered", recovered)
	}
	for _, rec := range recovered.Recommendations {
		if rec.Pages != 9 || rec.AspectRatio != "9:16" {
			t.Fatal("draft settings lost")
		}
	}
	for _, bad := range []string{`{"brief":{"category":"榨汁`, `{"recommendations":[]}`, `{"brief":{"category":"未知"},"recommendations":[`} {
		if _, ok := ecommerceRecoverDirections(bad, draft); ok {
			t.Fatal("unfinished or unknown observations accepted", bad)
		}
	}
}
