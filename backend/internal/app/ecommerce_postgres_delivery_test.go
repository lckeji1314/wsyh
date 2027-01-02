package app

import (
	"errors"
	"testing"

	"yingce/backend/internal/model"
)

// Two editors save different compositions from the same snapshot. The stale
// client must not win by replaying a request after an A -> original -> A switch.
func TestEcommercePostgresDeliveryAdoptionConflict(t *testing.T) {
	a, b, db, _ := ecommercePostgresServices(t)
	const user = "user"
	features := defaultFeatureAvailability()
	features.EcommerceEnabled = true
	saveAdmissionFeatures(t, a, features)
	project, err := a.CreateEcommerceProject(user)
	if err != nil {
		t.Fatal(err)
	}
	plan := model.EcommercePlan{Images: []model.EcommercePlanTask{{ID: "slot", TaskID: "source", ImageType: "main"}}}
	if err := db.Model(project).Update("plan_json", mustJSON(plan)).Error; err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"primary", "base", "red", "blue"} {
		if err := db.Create(&model.Resource{ID: id, UserID: user, Kind: "image", Status: model.ResourceStatusReady, Size: 2048, MimeType: "image/png", Provider: "local", ObjectKey: id + ".png"}).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&model.Asset{ID: "asset-" + id, UserID: user, Kind: "image", PayloadJSON: `{"kind":"image","data":{"storageKey":"resource:` + id + `"}}`}).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Create(&model.Task{ID: "source", UserID: user, ProjectID: project.ID, Type: "canvas_image", Status: model.TaskStatusSucceeded, ResultJSON: `{"images":[{"resourceId":"primary"},{"resourceId":"base"}]}`}).Error; err != nil {
		t.Fatal(err)
	}
	choice := func(version, revision int64, prior string) EcommerceDeliverySelection {
		return EcommerceDeliverySelection{RoundID: project.ActiveRoundID, ImageID: "slot", TaskID: "source", OutputIndex: 1, ExpectedSelectionRevision: &revision, PreviousDeliverableID: &prior, ExpectedVersion: &version, ProjectRevision: &project.Revision}
	}
	type outcome struct {
		view *EcommerceDeliveryView
		err  error
	}
	start := make(chan struct{})
	results := make(chan outcome, 2)
	for i, svc := range []*Service{a, b} {
		go func() {
			<-start
			id := []string{"red", "blue"}[i]
			input := SaveEcommerceDeliverableRequest{
				OperationID: "save-" + id, EcommerceDeliverySelection: choice(0, 0, ""), SourceResourceID: "base", ResourceID: id, AssetID: "asset-" + id,
				Layout: EcommerceDeliveryLayout{Copy: "容量 500 mL", Position: "top", Font: "sans"},
			}
			view, err := svc.SaveEcommerceDeliverable(user, project.ID, input)
			results <- outcome{view, err}
		}()
	}
	close(start)
	x, y := <-results, <-results
	if x.err != nil {
		x, y = y, x
	}
	var conflict *AppError
	if x.err != nil || x.view == nil || !x.view.Adopted || x.view.Version != 1 || x.view.SelectionRevision != 1 || x.view.OutputIndex != 1 || !errors.As(y.err, &conflict) || conflict.Status != 409 {
		t.Fatalf("expected a single accepted layout and one conflict: %+v %v / %v", x.view, x.err, y.err)
	}
	original := ""
	stale := AdoptEcommerceDeliverableRequest{SourceResourceID: "base", EcommerceDeliverySelection: choice(1, 1, x.view.ID), DeliverableID: &original}
	if _, err := b.AdoptEcommerceDeliverable(user, project.ID, stale); err != nil {
		t.Fatal(err)
	}
	restored, err := b.AdoptEcommerceDeliverable(user, project.ID, AdoptEcommerceDeliverableRequest{SourceResourceID: "base", EcommerceDeliverySelection: choice(1, 2, ""), DeliverableID: &x.view.ID})
	if err != nil || restored == nil || restored.SelectionRevision != 3 || restored.ID != x.view.ID {
		t.Fatalf("could not restore selected layout: %+v %v", restored, err)
	}
	if _, err := a.AdoptEcommerceDeliverable(user, project.ID, stale); !errors.As(err, &conflict) || conflict.Status != 409 {
		t.Fatalf("accepted stale version after ABA: %v", err)
	}
	var rows []model.EcommerceDeliverable
	if err := db.Where("user_id = ? AND task_id = ?", user, "source").Find(&rows).Error; err != nil || len(rows) != 1 || !rows[0].Adopted || rows[0].ID != x.view.ID {
		t.Fatalf("wrong final selection after conflict, rows=%d: %v", len(rows), err)
	}
}
