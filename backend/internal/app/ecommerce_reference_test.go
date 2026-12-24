package app

import (
	"encoding/json"
	"math"
	"testing"

	"yingce/backend/internal/model"
)

func ecommerceReferencePlan() *model.EcommercePlan {
	images := make([]model.EcommercePlanTask, 2)
	for index := range images {
		images[index] = model.EcommercePlanTask{
			ID: []string{"screen-1", "screen-2"}[index], ImageType: "detail", Platform: "taobao", Language: "zh-CN",
			Goal: "逐屏重做", Theme: "真实商品", Composition: "参考信息层次", MainVisual: "用户商品", Fidelity: "真实外观",
			Prompt: "使用用户商品重新设计", ImageModel: "image-test", Ratio: "3:4", Resolution: "1k",
			ReferenceScreen: &model.EcommerceReferenceScreen{SourceResourceID: "long-reference", ScreenIndex: index + 1, Top: float64(index) / 2, Bottom: float64(index+1) / 2, Content: "场景主题", Layout: "标题位于上方，商品为主体", Visual: "浅色背景，侧向光", SourceCopy: "参考原文", ResourceID: []string{"crop-1", "crop-2"}[index]},
		}
	}
	return &model.EcommercePlan{InputSignature: "reference-signature", ProductSummary: "真实商品", ReferenceSummary: "原详情长图共两屏，先主视觉后场景解释", VisualStrategy: "保留信息顺序，独立设计图像", Images: images}
}

func TestEcommerceRemakeReferenceOrder(t *testing.T) {
	svc := &Service{}
	draft := EcommerceDraft{
		ReferenceMode: "style", ImageType: "set", Count: 2,
		References:       []EcommerceReference{{Role: "primary", ResourceID: "product"}},
		LayoutReferences: []EcommerceReference{{Role: "style", ResourceID: "left"}, {Role: "style", ResourceID: "right"}},
		CloneOptions:     map[string]string{"kind": "set", "ratioMode": "follow", "focus": "layout", "copyMode": "rewrite"},
	}
	if err := svc.validateEcommerceReferenceDraft("user", &draft, true); err != nil {
		t.Fatal(err)
	}
	plan := &model.EcommercePlan{ReferenceSummary: "分别突出产品与使用场景", Images: []model.EcommercePlanTask{{LayoutReferenceID: "left"}, {LayoutReferenceID: "right"}}}
	if err := svc.validateEcommerceReferencePlan("user", draft, plan); err != nil {
		t.Fatal(err)
	}
	plan.Images[1].LayoutReferenceID = "left"
	if err := svc.validateEcommerceReferencePlan("user", draft, plan); err == nil {
		t.Fatal("set reused another slot's reference")
	}
	draft.LayoutReferences = draft.LayoutReferences[:1]
	if err := svc.validateEcommerceReferenceDraft("user", &draft, true); err == nil {
		t.Fatal("accepted missing set reference")
	}
	draft.ImageType, draft.CloneOptions["kind"] = "single", "single"
	if err := svc.validateEcommerceReferenceDraft("user", &draft, true); err != nil {
		t.Fatal(err)
	}
	if err := svc.validateEcommerceReferencePlan("user", draft, plan); err != nil {
		t.Fatal(err)
	}
	draft.LayoutReferences[0].ResourceID = "product"
	if err := svc.validateEcommerceReferenceDraft("user", &draft, true); err == nil {
		t.Fatal("accepted product photo as the case")
	}
}

func TestEcommerceReserveAndPerImageProductSelections(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"front", "back", "box", "spare", "person", "foreign"} {
		owner := "user"
		if id == "foreign" {
			owner = "other"
		}
		if err := db.Create(&model.Resource{ID: id, UserID: owner, Kind: "image", Status: model.ResourceStatusReady}).Error; err != nil {
			t.Fatal(err)
		}
	}
	draft := EcommerceDraft{
		Platform: "taobao", ImageType: "set", Count: 1,
		References:        []EcommerceReference{{Role: "primary", ResourceID: "front"}, {Role: "primary", ResourceID: "back"}, {Role: "package", ResourceID: "box"}, {Role: "model", ResourceID: "person"}},
		ReserveReferences: []EcommerceReference{{Role: "detail", ResourceID: "spare"}},
	}
	image := ecommerceWorkbenchTestPage("set-position", "scene", "", "", "")
	image.ProductReferenceIDs = []string{"front", "box"}
	plan := &model.EcommercePlan{ProductSummary: "商品", VisualStrategy: "室内", Images: []model.EcommercePlanTask{image}}
	save := func(source EcommerceDraft) (*model.EcommerceProject, error) {
		return svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: source, Plan: plan})
	}
	for _, bad := range []EcommerceReference{{Role: "detail", ResourceID: "foreign"}, {Role: "detail", ResourceID: "front"}, {Role: "sku", ResourceID: "spare"}, {Role: "model", ResourceID: "spare"}} {
		invalid := draft
		invalid.ReserveReferences = []EcommerceReference{bad}
		if _, err := save(invalid); err == nil {
			t.Fatalf("invalid reserve accepted: %+v", bad)
		}
	}
	for _, bad := range [][]string{{}, {"front", "front"}, {"box"}, {"front", "person"}, {"front", "spare"}, {"front", "foreign"}} {
		plan.Images[0].ProductReferenceIDs = bad
		if _, err := save(draft); err == nil {
			t.Fatalf("invalid selection accepted: %+v", bad)
		}
	}
	plan.Images[0] = image
	saved, err := save(draft)
	if err != nil {
		t.Fatal(err)
	}
	var restored model.EcommercePlan
	var restoredDraft EcommerceDraft
	if json.Unmarshal([]byte(saved.DraftJSON), &restoredDraft) != nil || len(restoredDraft.ReserveReferences) != 1 || restoredDraft.ReserveReferences[0].ResourceID != "spare" ||
		json.Unmarshal([]byte(saved.PlanJSON), &restored) != nil || len(restored.Images[0].ProductReferenceIDs) != 2 || restored.Images[0].ProductReferenceIDs[1] != "box" {
		t.Fatal("product reference selection lost on save")
	}
	image.TaskID = "adopted"
	image.Versions = []model.EcommerceImageVersion{{TaskID: image.TaskID, ProductReferenceIDs: image.ProductReferenceIDs}, {TaskID: "candidate", ProductReferenceIDs: []string{"back"}}}
	if err := validateEcommerceProductSelections(draft, image); err != nil {
		t.Fatal(err)
	}
	image.Versions[1].ProductReferenceIDs = []string{"spare"}
	if err := validateEcommerceProductSelections(draft, image); err == nil {
		t.Fatal("inactive version could select a reserve photo")
	}
}

func TestEcommerceSamplePinnedToSavedVersionAndOwnedProject(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Resource{ID: "sample-file", UserID: "user", Kind: "image", Status: model.ResourceStatusReady}).Error; err != nil {
		t.Fatal(err)
	}
	for _, task := range []model.Task{
		{ID: "first", ProjectID: project.ID, UserID: "user", Type: "canvas_image", Status: model.TaskStatusSucceeded, ResultJSON: `{"images":[{"storageKey":"resource:sample-file"}]}`},
		{ID: "revision", ProjectID: project.ID, UserID: "user", Type: "canvas_image", Status: model.TaskStatusRunning},
		{ID: "unowned", ProjectID: project.ID, UserID: "other", Type: "canvas_image", Status: model.TaskStatusSucceeded, ResultJSON: `{"images":[{"resourceId":"sample-file"}]}`},
		{ID: "another", ProjectID: "other", UserID: "user", Type: "canvas_image", Status: model.TaskStatusSucceeded, ResultJSON: `{"images":[{"resourceId":"sample-file"}]}`},
	} {
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
	}
	draft := EcommerceDraft{ImageType: "set", Platform: "taobao", Count: 1, ProductionGroups: []EcommerceProductionGroup{{ID: "main", Count: 1, Ratio: "1:1"}}}
	slot := ecommerceWorkbenchTestPage("hero", "main", "", "", "")
	slot.TaskID, slot.GroupID = "first", "main"
	for _, id := range []string{"first", "revision"} {
		slot.Versions = append(slot.Versions, model.EcommerceImageVersion{ID: id, TaskID: id, Prompt: "product", ImageModel: slot.ImageModel, Ratio: slot.Ratio, Resolution: slot.Resolution, EditRequest: "背景亮一点"})
	}
	sample := &model.EcommerceSample{ImageID: slot.ID, TaskID: "first", ResourceID: "sample-file", GroupID: "main", Description: "柔和日光"}
	plan := &model.EcommercePlan{ProductSummary: "商品", VisualStrategy: "柔光", Images: []model.EcommercePlanTask{slot}, TrialImageID: slot.ID, Sample: sample}
	saved, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft, Plan: plan, HistoryMode: "rounds", ActiveRoundID: project.ActiveRoundID})
	if err != nil {
		t.Fatal(err)
	}
	var restored model.EcommercePlan
	if json.Unmarshal([]byte(saved.PlanJSON), &restored) != nil || restored.Sample == nil || restored.Sample.TaskID != "first" || restored.TrialImageID != "hero" || restored.Images[0].Versions[1].EditRequest != "背景亮一点" {
		t.Fatal("active sample lost while a revision was pending")
	}
	for _, test := range []struct{ task, resource, group string }{
		{"first", "forged", "main"}, {"first", "sample-file", "detail"}, {"revision", "sample-file", "main"},
		{"unowned", "sample-file", "main"}, {"another", "sample-file", "main"},
	} {
		sample.TaskID, sample.ResourceID, sample.GroupID = test.task, test.resource, test.group
		plan.Images[0].TaskID = test.task
		if err := svc.validateEcommerceSample("user", project.ID, plan); err == nil {
			t.Fatalf("accepted invalid sample: %+v", test)
		}
	}
	restored.Images[0].TaskID = "revision"
	if err := svc.validateEcommerceSample("user", project.ID, &restored); err != nil {
		t.Fatalf("approved previous version was not retained: %v", err)
	}
	restored.TrialImageID = "another-slot"
	if err := svc.validateEcommerceSample("user", project.ID, &restored); err == nil {
		t.Fatal("accepted unrelated trial slot")
	}
	t.Run("reuse adopted main without replacing its history", func(t *testing.T) {
		if saved.Status != "completed" {
			t.Fatalf("pending candidate replaced the adopted result: %s", saved.Status)
		}
		slot.ID, slot.Versions, slot.Reused = "new-hero", nil, true
		next := &model.EcommercePlan{ProductSummary: "商品", VisualStrategy: "柔光", Images: []model.EcommercePlanTask{slot}}
		advance := func(current *model.EcommerceProject, plan *model.EcommercePlan) (*model.EcommerceProject, error) {
			return svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{
				Revision: current.Revision, Draft: draft, Plan: plan, HistoryMode: "rounds", ActiveRoundID: current.ActiveRoundID, AdvanceRound: true,
			})
		}
		for _, id := range []string{"revision", "another", "unowned"} {
			next.Images[0].TaskID = id
			if _, err := advance(saved, next); err == nil {
				t.Fatalf("accepted unavailable or unrelated result %q", id)
			}
		}
		next.Images[0].TaskID = "first"
		reused, err := advance(saved, next)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := advance(reused, nil); err != nil {
			t.Fatal(err)
		}
		history, err := svc.EcommerceRoundPage("user", project.ID, 10, 0)
		if err != nil || len(history.Rounds) != 2 {
			t.Fatalf("lost a round after reuse: %v", err)
		}
		recent, original := history.Rounds[0].Plan.Images[0], history.Rounds[1].Plan.Images[0]
		if !recent.Reused || recent.TaskID != "first" || original.TaskID != recent.TaskID || len(original.Versions) != 2 || len(recent.Versions) != 0 {
			t.Fatal("reusing a main image changed the original version history")
		}
	})
}

func TestEcommerceDetailReferencePersistsSourceScreensAndOwnedCrops(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	for _, id := range []string{"long-reference", "crop-1", "crop-2"} {
		if err := db.Create(&model.Resource{ID: id, UserID: "user", Kind: "image", Status: model.ResourceStatusReady}).Error; err != nil {
			t.Fatal(err)
		}
	}
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	draft := EcommerceDraft{ProductName: "耳机", Platform: "taobao", ImageType: "detail", Count: 2, ReferenceMode: "detail", LayoutReferenceID: "long-reference", References: []EcommerceReference{{ResourceID: "long-reference", Role: "primary", Name: "商品详情长图", Width: 750, Height: 2000}}}
	plan := ecommerceReferencePlan()
	plan.Images[0].ManualPrompt = true
	saved, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft, Plan: plan})
	if err != nil {
		t.Fatal(err)
	}
	loaded, err := svc.EcommerceProject("user", saved.ID)
	if err != nil {
		t.Fatal(err)
	}
	var restoredDraft EcommerceDraft
	var restoredPlan model.EcommercePlan
	if err := json.Unmarshal([]byte(loaded.DraftJSON), &restoredDraft); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(loaded.PlanJSON), &restoredPlan); err != nil {
		t.Fatal(err)
	}
	if restoredDraft.ReferenceMode != "detail" || restoredDraft.LayoutReferenceID != "long-reference" || restoredDraft.References[0].Width != 750 || restoredDraft.References[0].Height != 2000 || restoredDraft.References[0].Name != "商品详情长图" {
		t.Fatalf("source metadata lost: %#v", restoredDraft)
	}
	if restoredPlan.ReferenceSummary != plan.ReferenceSummary || *restoredPlan.Images[1].ReferenceScreen != *plan.Images[1].ReferenceScreen || !restoredPlan.Images[0].ManualPrompt {
		t.Fatalf("screen contract or manual edit lost: %#v", restoredPlan)
	}
	// Reference-only uploads and crops are protected before image tasks exist.
	for _, id := range []string{"long-reference", "crop-1", "crop-2"} {
		resource, err := svc.repo.ResourceForUser("user", id)
		if err != nil {
			t.Fatal(err)
		}
		if err := svc.ensureResourceHasNoBusinessReferences(resource); err == nil {
			t.Fatalf("saved commerce reference %s was not protected: %v", id, err)
		}
		snapshot, err := svc.repo.ResourceReferenceSnapshot("user", "", []string{id})
		if err != nil {
			t.Fatal(err)
		}
		usages := adminResourceReferences(snapshot, []model.Resource{*resource})
		if len(usages[id]) != 1 || usages[id][0].Kind != "电商项目" || usages[id][0].ID != project.ID {
			t.Fatalf("missing exact commerce usage for %s: %#v", id, usages)
		}
	}
	// Actual inferred screen count can change after planning, while persisted draft and plan agree.
	draft.Count = 1
	plan.Images = plan.Images[:1]
	plan.Images[0].ReferenceScreen.Bottom = 1
	if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft, Plan: plan}); err != nil {
		t.Fatalf("actual one-screen plan rejected: %v", err)
	}
}

func TestEcommerceDetailReferenceRejectsInvalidOrForeignScreens(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	for _, resource := range []model.Resource{
		{ID: "long-reference", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "crop-1", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "crop-2", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "foreign-crop", UserID: "other", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "wrong-kind", UserID: "user", Kind: "video", Status: model.ResourceStatusReady},
		{ID: "not-ready", UserID: "user", Kind: "image", Status: model.ResourceStatusPending},
	} {
		if err := db.Create(&resource).Error; err != nil {
			t.Fatal(err)
		}
	}
	base := EcommerceDraft{Platform: "taobao", ImageType: "detail", Count: 2, ReferenceMode: "detail", LayoutReferenceID: "long-reference", References: []EcommerceReference{{ResourceID: "long-reference", Role: "primary"}}}
	tests := []struct {
		name   string
		mutate func(*EcommerceDraft, *model.EcommercePlan)
	}{
		{"invalid mode", func(d *EcommerceDraft, _ *model.EcommercePlan) { d.ReferenceMode = "copy-anything" }},
		{"missing source", func(d *EcommerceDraft, _ *model.EcommercePlan) { d.LayoutReferenceID = "missing" }},
		{"unselected source", func(d *EcommerceDraft, _ *model.EcommercePlan) { d.LayoutReferenceID = "" }},
		{"missing screen", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[0].ReferenceScreen = nil }},
		{"foreign source", func(_ *EcommerceDraft, p *model.EcommercePlan) {
			p.Images[0].ReferenceScreen.SourceResourceID = "foreign-crop"
		}},
		{"wrong order", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[0].ReferenceScreen.ScreenIndex = 2 }},
		{"empty analysis", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[1].ReferenceScreen.Layout = " " }},
		{"negative top", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[0].ReferenceScreen.Top = -.1 }},
		{"bottom overflow", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[1].ReferenceScreen.Bottom = 1.1 }},
		{"empty range", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[1].ReferenceScreen.Top = 1 }},
		{"missing head", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[0].ReferenceScreen.Top = .1 }},
		{"missing tail", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[1].ReferenceScreen.Bottom = .9 }},
		{"gap", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[1].ReferenceScreen.Top = .7 }},
		{"overlap", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[1].ReferenceScreen.Top = .3 }},
		{"nan", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[0].ReferenceScreen.Top = math.NaN() }},
		{"infinity", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[0].ReferenceScreen.Bottom = math.Inf(1) }},
		{"foreign crop", func(_ *EcommerceDraft, p *model.EcommercePlan) {
			p.Images[1].ReferenceScreen.ResourceID = "foreign-crop"
		}},
		{"missing crop", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[1].ReferenceScreen.ResourceID = "missing" }},
		{"video crop", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[1].ReferenceScreen.ResourceID = "wrong-kind" }},
		{"unready crop", func(_ *EcommerceDraft, p *model.EcommercePlan) { p.Images[1].ReferenceScreen.ResourceID = "not-ready" }},
		{"count mismatch", func(d *EcommerceDraft, _ *model.EcommercePlan) { d.Count = 3 }},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			project, err := svc.CreateEcommerceProject("user")
			if err != nil {
				t.Fatal(err)
			}
			draft, plan := base, ecommerceReferencePlan()
			tt.mutate(&draft, plan)
			if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft, Plan: plan}); err == nil {
				t.Fatal("invalid detail reference accepted")
			}
		})
	}
	plan := ecommerceReferencePlan()
	plan.Images[0].ReferenceScreen.ResourceID = ""
	plan.Images[1].ReferenceScreen.ResourceID = ""
	plan.Images[0].ReferenceScreen.Top = .005
	plan.Images[1].ReferenceScreen.Top = .505
	plan.Images[1].ReferenceScreen.Bottom = .995
	if err := svc.validateEcommerceReferencePlan("user", base, plan); err != nil {
		t.Fatalf("small inference rounding or pre-crop plan rejected: %v", err)
	}
}

func TestEcommerceReferenceDraftAndStylePlanRemainEditable(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	if err := db.Create(&model.Resource{ID: "style-source", UserID: "user", Kind: "image", Status: model.ResourceStatusReady}).Error; err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"", "product", "style", "detail"} {
		project, err := svc.CreateEcommerceProject("user")
		if err != nil {
			t.Fatal(err)
		}
		draft := EcommerceDraft{Platform: "taobao", ImageType: "detail", Count: 2, ReferenceMode: mode}
		if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft}); err != nil {
			t.Fatalf("unfinished %q draft rejected: %v", mode, err)
		}
		if mode == "detail" {
			continue
		}
		if mode == "style" {
			draft.LayoutReferenceID = "style-source"
			draft.References = []EcommerceReference{{ResourceID: "style-source", Role: "style"}}
		}
		plan := ecommerceReferencePlan()
		for index := range plan.Images {
			plan.Images[index].ReferenceScreen = nil
		}
		if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision + 1, Draft: draft, Plan: plan}); err != nil {
			t.Fatalf("%q plan without detail screens rejected: %v", mode, err)
		}
	}
	if !documentReferencesResources(`{"layoutReferenceId":"source","images":[{"referenceScreen":{"sourceResourceId":"source","resourceId":"crop"}}]}`, map[string]struct{}{"source": {}, "crop": {}}) {
		t.Fatal("reference fields missing from deletion protection schema")
	}
}

func TestEcommerceInactiveReferencePreferenceCanBeRemovedWithoutTrustingForeignIDs(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	for _, resource := range []model.Resource{
		{ID: "removed-style", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "foreign-style", UserID: "other", Kind: "image", Status: model.ResourceStatusReady},
	} {
		if err := db.Create(&resource).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, mode := range []string{"", "product"} {
		project, err := svc.CreateEcommerceProject("user")
		if err != nil {
			t.Fatal(err)
		}
		draft := EcommerceDraft{Platform: "taobao", ImageType: "main", Count: 1, ReferenceMode: mode, LayoutReferenceID: "removed-style"}
		saved, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft})
		if err != nil {
			t.Fatalf("inactive removed source blocked draft: %v", err)
		}
		var restored EcommerceDraft
		if err := json.Unmarshal([]byte(saved.DraftJSON), &restored); err != nil {
			t.Fatal(err)
		}
		if restored.LayoutReferenceID != "" {
			t.Fatal("inactive dangling reference retained")
		}
		draft.LayoutReferenceID = "foreign-style"
		if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft}); err == nil {
			t.Fatal("inactive foreign source accepted")
		}
	}
	for _, mode := range []string{"style", "detail"} {
		for _, role := range []string{"model", "logo"} {
			draft := EcommerceDraft{ReferenceMode: mode, LayoutReferenceID: "removed-style", References: []EcommerceReference{{ResourceID: "removed-style", Role: role}}}
			if err := svc.validateEcommerceReferenceDraft("user", &draft, true); err == nil {
				t.Fatalf("%s source %s accepted", mode, role)
			}
		}
		draft := EcommerceDraft{ReferenceMode: mode}
		if err := svc.validateEcommerceReferenceDraft("user", &draft, false); err != nil {
			t.Fatalf("unfinished active draft rejected: %v", err)
		}
		if err := svc.validateEcommerceReferenceDraft("user", &draft, true); err == nil {
			t.Fatalf("%s plan missing source accepted", mode)
		}
	}
}
