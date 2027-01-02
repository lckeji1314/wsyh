package app

import (
	"sync"
	"testing"

	"yingce/backend/internal/model"
)

func TestEcommercePlanningTargetCrossDeviceAndRetry(t *testing.T) {
	t.Setenv("AI_MODE", "disabled")
	s, db, _, _ := ecommerceCreationTestService(t)
	source, err := s.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"origin", "red", "blue"} {
		if err = db.Create(&model.Resource{ID: id, UserID: "user", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png", Size: 1024, Width: 700, Height: 800}).Error; err != nil {
			t.Fatal(err)
		}
	}
	draft := EcommerceDraft{ProductName: "保温杯", Platform: "taobao", ImageType: "sku", Language: "zh-CN", Count: 2, References: []EcommerceReference{{ResourceID: "origin", Role: "primary"}, {ResourceID: "red", Role: "sku"}, {ResourceID: "blue", Role: "sku"}}, Skus: []EcommerceSku{{ID: "red", ResourceID: "red", Name: "红", Count: 1}, {ID: "blue", ResourceID: "blue", Name: "蓝", Count: 1}}}
	if err = db.Model(source).Update("draft_json", mustJSON(draft)).Error; err != nil {
		t.Fatal(err)
	}
	req := EcommercePlanningTargetRequest{SourceProjectID: source.ID, SourceRevision: source.Revision, Draft: draft}
	req.Draft.Count = 1
	req.Draft.Skus = draft.Skus[:1]
	req.Draft.References = draft.References[:2]
	reject := func(user string, request EcommercePlanningTargetRequest) {
		t.Helper()
		if _, err := s.ClaimEcommercePlanningTarget(user, request); err == nil {
			t.Fatal("unexpected successful claim")
		}
	}
	reject("other", req)
	stale := req
	stale.SourceRevision++
	reject("user", stale)
	wrong := req
	wrong.Draft.References = []EcommerceReference{draft.References[0], draft.References[2]}
	reject("user", wrong)
	repeated := func(request EcommercePlanningTargetRequest) *EcommercePlanningTargetView {
		t.Helper()
		var wg sync.WaitGroup
		var results [2]*EcommercePlanningTargetView
		var errs [2]error
		for i := range results {
			wg.Add(1)
			go func(i int) { defer wg.Done(); results[i], errs[i] = s.ClaimEcommercePlanningTarget("user", request) }(i)
		}
		wg.Wait()
		if errs[0] != nil || errs[1] != nil {
			t.Fatalf("concurrent claims: %v", errs)
		}
		if results[0].Project.ID == source.ID || results[0].Operation == "" || results[0].Operation != results[1].Operation || results[0].Project.ID != results[1].Project.ID {
			t.Fatal("did not recover the same target")
		}
		return results[0]
	}
	first := repeated(req)
	retry := req
	retry.RetryTaskID = "failed-planning"
	reject("user", retry)
	en := req
	en.Draft.Language = "en"
	if repeated(en).Project.ID == first.Project.ID {
		t.Fatal("language collision")
	}
	blue := req
	blue.Draft.References = []EcommerceReference{draft.References[0], draft.References[2]}
	blue.Draft.Skus = draft.Skus[1:]
	if repeated(blue).Project.ID == first.Project.ID {
		t.Fatal("SKU collision")
	}
	task := &model.Task{ID: retry.RetryTaskID, UserID: "user", ProjectID: first.Project.ID, Type: "canvas_text", Operation: "text", Status: model.TaskStatusFailed, BillingOrderID: "planning-bill", InputJSON: mustJSON(map[string]any{"metadata": map[string]any{"source": "ecommerce-agent", "stage": "planning", "ecommerceProjectId": first.Project.ID, "ecommercePlanningAdmission": true}})}
	order := &model.BillingOrder{ID: task.BillingOrderID, UserID: task.UserID, TaskID: task.ID, IdempotencyKey: task.ID, Status: model.BillingStatusReserved}
	admission := &model.EcommercePlanningAdmission{UserID: task.UserID, KeyHash: creationHash(first.Operation), ProjectID: first.Project.ID, ProjectRevision: first.Project.Revision, TaskID: task.ID, RequestHash: "test"}
	for _, row := range []any{task, order, admission} {
		if err = db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if row := repeated(req); row.TaskID != task.ID {
		t.Fatal("lost exact receipt")
	}
	reject("user", retry)
	if err = db.Model(order).Update("status", model.BillingStatusRefunded).Error; err != nil {
		t.Fatal(err)
	}
	if err = db.Model(task).Update("provider_cancel_status", model.ProviderCancelStatusRequested).Error; err != nil {
		t.Fatal(err)
	}
	reject("user", retry)
	if err = db.Model(task).Update("provider_cancel_status", "").Error; err != nil {
		t.Fatal(err)
	}
	next := repeated(retry)
	if next.Project.ID == first.Project.ID || next.TaskID != "" || repeated(req).Operation != next.Operation {
		t.Fatal("retry must create one independent draft")
	}
	for _, tc := range []struct {
		table any
		n     int64
	}{{&model.EcommerceProject{}, 5}, {&model.EcommercePlanningTarget{}, 4}, {&model.Task{}, 1}, {&model.BillingOrder{}, 1}} {
		var n int64
		if err := db.Model(tc.table).Count(&n).Error; err != nil || n != tc.n {
			t.Fatalf("%T count=%d err=%v", tc.table, n, err)
		}
	}
}
