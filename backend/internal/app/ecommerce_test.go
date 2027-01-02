package app

import (
	"encoding/json"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestEcommerceSkillPromptUsesInstalledUserSkill(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	skillAdministratorFixture(t, db, "user")
	skill, err := svc.CreateSkill("user", SkillMutationRequest{SkillName: "电商构图", Description: "主图方法", Instruction: "# 电商构图\n每张图使用不同视角。", Tag: "others", IsPrivate: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.User{}).Where("id = ?", "user").Update("role", model.UserRoleUser).Error; err != nil {
		t.Fatal(err)
	}
	prompt, err := svc.EcommerceSkillPrompt("user", []string{skill.SkillID})
	if err != nil || !strings.Contains(prompt, "每张图使用不同视角") {
		t.Fatalf("selected skill was not loaded: %q %v", prompt, err)
	}
	if _, err := svc.EcommerceSkillPrompt("other", []string{skill.SkillID}); err == nil {
		t.Fatal("another user read a private skill")
	}
	if _, err := svc.EcommerceSkillPrompt("user", []string{skill.SkillID, skill.SkillID}); err == nil {
		t.Fatal("duplicate skill accepted")
	}
	if prompt, err := svc.EcommerceSkillPrompt("user", nil); err != nil || prompt != "" {
		t.Fatalf("empty selection changed planner: %q %v", prompt, err)
	}
}

func TestEcommerceSkillPromptReadsNewlyInstalledPublicSkill(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	skillAdministratorFixture(t, db, "creator")
	if err := db.Create(&model.User{ID: "buyer", Username: "buyer", Role: model.UserRoleUser, Status: model.UserStatusActive}).Error; err != nil {
		t.Fatal(err)
	}
	skill, err := svc.CreateSkill("creator", SkillMutationRequest{
		SkillName: "电商详情图", Description: "商品细节呈现", Instruction: "# 电商详情图\n先展示商品整体，再用特写解释已确认的卖点。", Tag: "others", IsPrivate: false,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.EcommerceSkillPrompt("buyer", []string{skill.SkillID}); err == nil {
		t.Fatal("public skill was usable before installation")
	}
	if _, err := svc.SetSkillAdded("buyer", skill.SkillID, true); err != nil {
		t.Fatal(err)
	}
	prompt, err := svc.EcommerceSkillPrompt("buyer", []string{skill.SkillID})
	if err != nil || !strings.Contains(prompt, "先展示商品整体，再用特写解释已确认的卖点") {
		t.Fatalf("newly installed skill was not read for planning: %q %v", prompt, err)
	}
	if _, err := svc.SetSkillAdded("buyer", skill.SkillID, false); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.EcommerceSkillPrompt("buyer", []string{skill.SkillID}); err == nil {
		t.Fatal("removed skill remained usable for planning")
	}
}

func TestEcommerceProjectsEnforceOwnerRevisionAndResourceOwnership(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = svc.EcommerceProject("other", project.ID); err == nil {
		t.Fatal("other user read the project")
	}
	others, err := svc.EcommerceProjects("other")
	if err != nil || len(others) != 0 {
		t.Fatalf("other user listed projects: %v, %v", others, err)
	}

	draft := EcommerceDraft{ProductName: "测试商品", Platform: "taobao", ImageType: "main", Count: 2, TypeOptions: map[string]string{"background": "简洁棚拍"}, CloneOptions: map[string]string{"copyMode": "none", "ratioMode": "selected"}}
	updated, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft})
	if err != nil || updated.Revision != project.Revision+1 {
		t.Fatalf("save failed: %v, %#v", err, updated)
	}
	var persisted EcommerceDraft
	if err := json.Unmarshal([]byte(updated.DraftJSON), &persisted); err != nil || persisted.TypeOptions["background"] != "简洁棚拍" || persisted.CloneOptions["copyMode"] != "none" {
		t.Fatalf("creation parameters were not persisted: %v, %#v", err, persisted)
	}
	if _, err = svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft}); err == nil {
		t.Fatal("stale revision accepted")
	}
	if _, err = svc.SaveEcommerceProject("other", project.ID, SaveEcommerceProjectRequest{Revision: updated.Revision, Draft: draft}); err == nil {
		t.Fatal("other user updated the project")
	}

	resource := model.Resource{ID: "foreign-image", UserID: "other", Kind: "image", Status: model.ResourceStatusReady}
	if err = db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	draft.References = []EcommerceReference{{ResourceID: resource.ID, Role: "primary"}}
	if _, err = svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: updated.Revision, Draft: draft}); err == nil {
		t.Fatal("foreign image accepted")
	}
}

func TestEcommerceDirectionsReceiptUsesMetadataWithNormalizedProviderConfig(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	draft := EcommerceDraft{ProductName: "耳机", Platform: "taobao", ImageType: "detail", Count: 9}
	raw, _ := json.Marshal(draft)
	if err := db.Model(project).Update("draft_json", string(raw)).Error; err != nil {
		t.Fatal(err)
	}
	// Catalogue resolution persists numeric and boolean values in provider config.
	input, _ := json.Marshal(map[string]any{
		"config":   map[string]any{"count": 1, "videoSeconds": 5, "videoWatermark": false, "videoGenerateAudio": true},
		"metadata": map[string]any{"source": "ecommerce-agent", "stage": "creative-directions", "ecommerceProjectId": project.ID, "ecommerceDraft": draft},
	})
	task := model.Task{ID: "normalized-directions", UserID: "user", Type: "canvas_text", Status: model.TaskStatusSucceeded, InputJSON: string(input)}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	restored, err := svc.EcommerceProject("user", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	var recovered EcommerceDraft
	if err := json.Unmarshal([]byte(restored.DraftJSON), &recovered); err != nil || recovered.DirectionsTaskID != task.ID {
		t.Fatalf("normalized config prevented receipt recovery: %v, %+v", err, recovered)
	}
	draft.DirectionsTaskID = task.ID
	saved, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft})
	if err != nil {
		t.Fatalf("owned directions rejected after provider normalization: %v", err)
	}
	for _, tc := range []struct{ name, owner, taskType, input string }{
		{"foreign owner", "other", "canvas_text", string(input)},
		{"wrong task type", "user", "canvas_image", string(input)},
		{"wrong project", "user", "canvas_text", `{"metadata":{"stage":"creative-directions","ecommerceProjectId":"another-project"}}`},
		{"wrong stage", "user", "canvas_text", `{"metadata":{"stage":"planning","ecommerceProjectId":"` + project.ID + `"}}`},
		{"invalid JSON", "user", "canvas_text", `{`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"user_id": tc.owner, "type": tc.taskType, "input_json": tc.input}).Error; err != nil {
				t.Fatal(err)
			}
			if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft}); err == nil {
				t.Fatal("invalid receipt accepted")
			}
		})
	}
}

func TestEcommerceProjectPageCountsAndScopesProjects(t *testing.T) {
	svc, _, _, _ := ecommerceCreationTestService(t)
	for index := 0; index < 23; index++ {
		if _, err := svc.CreateEcommerceProject("user"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := svc.CreateEcommerceProject("other"); err != nil {
		t.Fatal(err)
	}
	first, total, err := svc.EcommerceProjectPage("user", 1, 20)
	if err != nil || total != 23 || len(first) != 20 {
		t.Fatalf("first page: total=%d items=%d err=%v", total, len(first), err)
	}
	second, total, err := svc.EcommerceProjectPage("user", 2, 20)
	if err != nil || total != 23 || len(second) != 3 {
		t.Fatalf("second page: total=%d items=%d err=%v", total, len(second), err)
	}
	seen := make(map[string]bool)
	for _, project := range append(first, second...) {
		if project.UserID != "user" || seen[project.ID] {
			t.Fatalf("page leaked or repeated project %s", project.ID)
		}
		seen[project.ID] = true
	}
	all, total, err := svc.EcommerceProjectPage("user", 1, 50)
	if err != nil || total != 23 || len(all) != 23 {
		t.Fatalf("50 item page: total=%d items=%d err=%v", total, len(all), err)
	}
}

func TestEcommerceProjectDeletionIsScopedAtomicAndCoversAllPages(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	ids := make([]string, 0, 105)
	for range 105 {
		project, err := svc.CreateEcommerceProject("user")
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, project.ID)
	}
	foreign, err := svc.CreateEcommerceProject("other")
	if err != nil {
		t.Fatal(err)
	}
	resource := model.Resource{ID: "shared-independent-image", UserID: "user", Kind: "image", Status: model.ResourceStatusReady}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	one := int64(1)
	if _, err := svc.DeleteEcommerceProjects("user", DeleteEcommerceProjectsRequest{IDs: []string{foreign.ID}, ExpectedTotal: &one}); err == nil {
		t.Fatal("foreign project deletion succeeded")
	}
	if _, err := svc.DeleteEcommerceProjects("user", DeleteEcommerceProjectsRequest{IDs: []string{ids[0], foreign.ID}, ExpectedTotal: ptrInt64(2)}); err == nil {
		t.Fatal("mixed-owner deletion was not atomic")
	}
	if _, err := svc.EcommerceProject("user", ids[0]); err != nil {
		t.Fatalf("owned project disappeared after failed batch: %v", err)
	}
	if _, err := svc.DeleteEcommerceProjects("user", DeleteEcommerceProjectsRequest{IDs: []string{ids[0], ids[0]}, ExpectedTotal: ptrInt64(2)}); err == nil {
		t.Fatal("duplicate project IDs accepted")
	}
	if deleted, err := svc.DeleteEcommerceProjects("user", DeleteEcommerceProjectsRequest{IDs: ids[:2], ExpectedTotal: ptrInt64(2)}); err != nil || deleted != 2 {
		t.Fatalf("selected deletion: deleted=%d err=%v", deleted, err)
	}
	if _, err := svc.DeleteEcommerceProjects("user", DeleteEcommerceProjectsRequest{All: true, ExpectedTotal: ptrInt64(105)}); err == nil {
		t.Fatal("stale all-project count accepted")
	}
	if _, err := svc.EcommerceProject("user", ids[2]); err != nil {
		t.Fatalf("stale delete removed a project: %v", err)
	}
	if deleted, err := svc.DeleteEcommerceProjects("user", DeleteEcommerceProjectsRequest{All: true, ExpectedTotal: ptrInt64(103)}); err != nil || deleted != 103 {
		t.Fatalf("all-pages deletion: deleted=%d err=%v", deleted, err)
	}
	if _, total, err := svc.EcommerceProjectPage("user", 1, 20); err != nil || total != 0 {
		t.Fatalf("owned projects remain: total=%d err=%v", total, err)
	}
	if _, err := svc.EcommerceProject("other", foreign.ID); err != nil {
		t.Fatalf("foreign project was deleted: %v", err)
	}
	var remaining model.Resource
	if err := db.First(&remaining, "id = ?", resource.ID).Error; err != nil {
		t.Fatalf("independent image was deleted: %v", err)
	}
}

func ptrInt64(value int64) *int64 { return &value }
func TestEcommerceProjectModelReferenceMustBelongToUserAndPrimarySelection(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	for _, resource := range []model.Resource{
		{ID: "owned-model", UserID: "user", Kind: "image", Status: model.ResourceStatusReady},
		{ID: "other-model", UserID: "other", Kind: "image", Status: model.ResourceStatusReady},
	} {
		if err := db.Create(&resource).Error; err != nil {
			t.Fatal(err)
		}
	}
	draft := EcommerceDraft{ProductName: "女装", Platform: "taobao", ImageType: "main", Count: 1, ModelEnabled: true, PrimaryModelResourceID: "owned-model", References: []EcommerceReference{{ResourceID: "owned-model", Role: "model", CatalogID: "cn-woman"}}}
	if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft}); err != nil {
		t.Fatalf("valid model reference rejected: %v", err)
	}
	draft.PrimaryModelResourceID = "other-model"
	if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision + 1, Draft: draft}); err == nil {
		t.Fatal("unselected primary model accepted")
	}
	draft.References = []EcommerceReference{{ResourceID: "other-model", Role: "model"}}
	if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision + 1, Draft: draft}); err == nil {
		t.Fatal("foreign model reference accepted")
	}
}

func TestEcommerceProjectReportsPartialGenerationWithoutForgingResults(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	for _, task := range []model.Task{
		{ID: "ecommerce-success", UserID: "user", ProjectID: project.ID, Type: "canvas_image", Status: model.TaskStatusSucceeded},
		{ID: "ecommerce-failed", UserID: "user", ProjectID: project.ID, Type: "canvas_image", Status: model.TaskStatusFailed},
	} {
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
	}
	image := func(id, taskID string) model.EcommercePlanTask {
		return model.EcommercePlanTask{ID: id, TaskID: taskID, ImageType: "main", Platform: "taobao", Language: "zh-CN", Goal: "展示商品", Theme: "主图", Composition: "居中", MainVisual: "真实商品", Fidelity: "保真", Prompt: "商品摄影", ImageModel: "image-test", Ratio: "1:1", Resolution: "1k"}
	}
	manual := image("one", "ecommerce-success")
	manual.ManualPrompt = true
	plan := &model.EcommercePlan{InputSignature: "submitted-parameter-snapshot", ProductSummary: "真实商品", VisualStrategy: "统一视觉", Images: []model.EcommercePlanTask{manual, image("two", "ecommerce-failed")}}
	draft := EcommerceDraft{ProductName: "测试商品", Platform: "taobao", ImageType: "main", Count: 2}
	saved, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft, Plan: plan})
	if err != nil {
		t.Fatal(err)
	}
	if saved.Status != "partial_success" {
		t.Fatalf("want partial_success, got %q", saved.Status)
	}
	var persisted model.EcommercePlan
	if err := json.Unmarshal([]byte(saved.PlanJSON), &persisted); err != nil || persisted.InputSignature != plan.InputSignature {
		t.Fatalf("plan lost its parameter binding: %v, %#v", err, persisted)
	}
	if !persisted.Images[0].ManualPrompt {
		t.Fatal("manual prompt priority was lost while saving the project")
	}
	if err := db.Model(&model.Task{}).Where("id = ?", "ecommerce-failed").Update("status", model.TaskStatusSucceeded).Error; err != nil {
		t.Fatal(err)
	}
	loaded, err := svc.EcommerceProject("user", project.ID)
	if err != nil || loaded.Status != "completed" {
		t.Fatalf("want completed after task recovery, got %#v, %v", loaded, err)
	}
}

func TestEcommerceImageTaskScopeForCurrentAndArchivedImages(t *testing.T) {
	svc, db, _, _ := creationTestServiceOnDatabase(t, newInspirationReferenceTestDB(t))
	features := defaultFeatureAvailability()
	features.EcommerceEnabled = true
	saveAdmissionFeatures(t, svc, features)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	for _, task := range []model.Task{
		{ID: "generated", UserID: "user", ProjectID: project.ID, Type: "canvas_image", Status: model.TaskStatusQueued},
		{ID: "another-project", UserID: "user", ProjectID: "elsewhere", Type: "canvas_image"},
		{ID: "unlinked", UserID: "user", Type: "canvas_image"},
	} {
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
	}
	image := model.EcommercePlanTask{ID: "slot", TaskID: "generated", ImageType: "main", Platform: "taobao", Language: "zh-CN", Goal: "商品", Theme: "商品", Composition: "居中", MainVisual: "商品", Fidelity: "保真", Prompt: "original", ImageModel: "image-test", Ratio: "1:1", Resolution: "1k"}
	draft := EcommerceDraft{ProductName: "商品", Platform: "taobao", ImageType: "main", Count: 1}
	plan := &model.EcommercePlan{ProductSummary: "商品", VisualStrategy: "真实摄影", Images: []model.EcommercePlanTask{image}}
	req := SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft, Plan: plan, HistoryMode: "rounds", ActiveRoundID: project.ActiveRoundID}
	saved, err := svc.SaveEcommerceProject("user", project.ID, req)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"another-project", "unlinked"} {
		attempt := *plan
		attempt.Images = []model.EcommercePlanTask{image}
		attempt.Images[0].TaskID = id
		req.Revision, req.Plan = saved.Revision, &attempt
		if _, err := svc.SaveEcommerceProject("user", project.ID, req); err == nil {
			t.Fatalf("current image accepted unrelated task %s", id)
		}
	}
	// Old project-less results remain editable only after they were saved to this slot.
	if err := db.Model(&model.Task{}).Where("id = ?", image.TaskID).Update("project_id", "").Error; err != nil {
		t.Fatal(err)
	}
	plan.Images[0].Prompt = "edited"
	req.Revision, req.Plan = saved.Revision, plan
	saved, err = svc.SaveEcommerceProject("user", project.ID, req)
	if err != nil {
		t.Fatalf("editing an existing project-less image failed: %v", err)
	}
	if _, err := svc.SaveEcommerceProject("user", saved.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft, HistoryMode: "rounds", AdvanceRound: true, ActiveRoundID: saved.ActiveRoundID}); err != nil {
		t.Fatal(err)
	}
	page, err := svc.EcommerceRoundPage("user", project.ID, 10, 0)
	if err != nil || len(page.Rounds) != 1 {
		t.Fatalf("archiving image failed: %#v %v", page, err)
	}
	round := page.Rounds[0]
	for _, id := range []string{"another-project", "unlinked"} {
		changed := round.Plan.Images[0]
		changed.TaskID = id
		if _, err := svc.UpdateEcommerceRoundImage("user", project.ID, round.ID, image.ID, EcommerceRoundImageUpdateRequest{Version: round.Version, Image: &changed}); err == nil {
			t.Fatalf("archived image accepted unrelated task %s", id)
		}
	}
	if _, err := svc.UpdateEcommerceRoundImage("user", project.ID, round.ID, image.ID, EcommerceRoundImageUpdateRequest{Version: round.Version, Image: &round.Plan.Images[0]}); err != nil {
		t.Fatalf("editing an existing project-less archived image failed: %v", err)
	}
}

func TestSaveEcommerceProjectRejectsCrossProjectPreviousImageTask(t *testing.T) {
	svc, db, _, _ := creationTestServiceOnDatabase(t, newInspirationReferenceTestDB(t))
	features := defaultFeatureAvailability()
	features.EcommerceEnabled = true
	saveAdmissionFeatures(t, svc, features)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	for _, task := range []model.Task{
		{ID: "current-image", UserID: "user", ProjectID: project.ID, Type: "canvas_image"},
		{ID: "previous-image-from-another-project", UserID: "user", ProjectID: "elsewhere", Type: "canvas_image"},
	} {
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
	}
	current := model.EcommercePlanTask{ID: "current-slot", TaskID: "current-image", ImageType: "main", Platform: "taobao", Language: "zh-CN", Goal: "商品", Theme: "商品", Composition: "居中", MainVisual: "商品", Fidelity: "保真", Prompt: "商品摄影", ImageModel: "image-test", Ratio: "1:1", Resolution: "1k"}
	previous := model.EcommercePlanTask{ID: "previous-slot", TaskID: "previous-image-from-another-project"}
	draft := EcommerceDraft{ProductName: "商品", Platform: "taobao", ImageType: "main", Count: 1}
	plan := &model.EcommercePlan{
		ProductSummary: "商品",
		VisualStrategy: "真实摄影",
		PreviousImages: []model.EcommercePlanTask{previous},
		Images:         []model.EcommercePlanTask{current},
	}
	if _, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft, Plan: plan}); err == nil {
		t.Fatal("accepted an inline previous image linked to another project")
	}
}

func TestEcommerceProductionGroupsPersistAndValidateSlots(t *testing.T) {
	svc, _, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	groups := []EcommerceProductionGroup{{ID: "main", Count: 1, Ratio: "1:1"}, {ID: "detail", Count: 6, Ratio: "3:4"}}
	draft := EcommerceDraft{Platform: "taobao", ImageType: "set", Count: 7, ProductionGroups: groups, ProductProfile: &EcommerceProductProfile{KeepStyle: true, Style: "自然柔光"}}
	plan := &model.EcommercePlan{ProductSummary: "商品", VisualStrategy: "柔光", Images: make([]model.EcommercePlanTask, 7)}
	for i := range plan.Images {
		group := groups[min(i, 1)]
		image := ecommerceWorkbenchTestPage(string(rune('a'+i)), group.ID, "", "", "")
		image.GroupID, image.Ratio = group.ID, group.Ratio
		plan.Images[i] = image
	}
	save := func() (*model.EcommerceProject, error) {
		return svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft, Plan: plan, HistoryMode: "rounds", ActiveRoundID: project.ActiveRoundID})
	}
	draft.Count = 6
	if _, err := save(); err == nil {
		t.Fatal("accepted count below group total")
	}
	draft.Count = 7
	groups[1].ID = "main"
	if _, err := save(); err == nil {
		t.Fatal("accepted duplicate group")
	}
	groups[1].ID = "detail"
	draft.Count, groups[1].Count = 21, 20
	if _, err := draft.productionSlots(); err == nil {
		t.Fatal("accepted too many images")
	}
	draft.Count, groups[1].Count = 7, 6
	for _, mode := range []string{"style", "detail"} {
		draft.ReferenceMode = mode
		if _, err := draft.productionSlots(); err == nil {
			t.Fatalf("accepted grouped %s reference mode", mode)
		}
	}
	draft.ReferenceMode = "product"
	draft.CloneOptions = map[string]string{}
	if _, err := draft.productionSlots(); err == nil {
		t.Fatal("accepted grouped layout clone")
	}
	draft.CloneOptions = nil
	plan.Images[4].GroupID = "set"
	if _, err := save(); err == nil {
		t.Fatal("accepted image in different group")
	}
	plan.Images[4].GroupID = "detail"
	saved, err := save()
	if err != nil {
		t.Fatal(err)
	}
	var got EcommerceDraft
	if json.Unmarshal([]byte(saved.DraftJSON), &got) != nil || len(got.ProductionGroups) != 2 || got.ProductionGroups[1].Count != 6 || got.ProductProfile == nil || got.ProductProfile.Style != "自然柔光" {
		t.Fatal("group list or product preference lost")
	}
}

func TestEcommerceImageVersionsPersistAcrossProjectArchiveAndRoundSwitch(t *testing.T) {
	svc, db, _, _ := creationTestServiceOnDatabase(t, newInspirationReferenceTestDB(t))
	features := defaultFeatureAvailability()
	features.EcommerceEnabled = true
	saveAdmissionFeatures(t, svc, features)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"version-one", "version-two"} {
		if err := db.Create(&model.Task{ID: id, UserID: "user", ProjectID: project.ID, Type: "canvas_image", Status: model.TaskStatusSucceeded}).Error; err != nil {
			t.Fatal(err)
		}
	}
	versions := []model.EcommerceImageVersion{
		{ID: "version-one", TaskID: "version-one", Prompt: "original", Copy: "one", NegativePrompt: "old negative", ImageModel: "image-test", Ratio: "1:1", Resolution: "1k"},
		{ID: "version-two", TaskID: "version-two", Prompt: "refined", Copy: "two", NegativePrompt: "new negative", ManualPrompt: true, ImageModel: "image-test", Ratio: "1:1", Resolution: "1k"},
	}
	image := model.EcommercePlanTask{ID: "slot", TaskID: "version-two", Versions: versions, ImageType: "main", Platform: "taobao", Language: "zh-CN", Goal: "商品", Theme: "商品", Composition: "居中", MainVisual: "商品", Fidelity: "保真", Prompt: "refined", ImageModel: "image-test", Ratio: "1:1", Resolution: "1k"}
	draft := EcommerceDraft{ProductName: "商品", Platform: "taobao", ImageType: "main", Count: 1}
	plan := &model.EcommercePlan{ProductSummary: "商品", VisualStrategy: "真实摄影", Images: []model.EcommercePlanTask{image}}
	saved, err := svc.SaveEcommerceProject("user", project.ID, SaveEcommerceProjectRequest{Revision: project.Revision, Draft: draft, Plan: plan, HistoryMode: "rounds", ActiveRoundID: project.ActiveRoundID})
	if err != nil {
		t.Fatal(err)
	}
	loaded, err := svc.EcommerceProject("user", saved.ID)
	if err != nil {
		t.Fatal(err)
	}
	var restored model.EcommercePlan
	if err := json.Unmarshal([]byte(loaded.PlanJSON), &restored); err != nil || len(restored.Images) != 1 || len(restored.Images[0].Versions) != 2 {
		t.Fatalf("lost saved versions: %#v %v", restored, err)
	}
	if _, err := svc.SaveEcommerceProject("user", saved.ID, SaveEcommerceProjectRequest{Revision: saved.Revision, Draft: draft, HistoryMode: "rounds", AdvanceRound: true, ActiveRoundID: saved.ActiveRoundID}); err != nil {
		t.Fatal(err)
	}
	page, err := svc.EcommerceRoundPage("user", saved.ID, 10, 0)
	if err != nil || len(page.Rounds) != 1 || len(page.Rounds[0].Plan.Images[0].Versions) != 2 {
		t.Fatalf("lost archived versions: %#v %v", page, err)
	}
	round := page.Rounds[0]
	image = round.Plan.Images[0]
	wrong := image
	wrong.GroupID = "detail"
	if _, err := svc.UpdateEcommerceRoundImage("user", saved.ID, round.ID, image.ID, EcommerceRoundImageUpdateRequest{Version: round.Version, Image: &wrong}); err == nil {
		t.Fatal("history group changed during version switch")
	}
	image.TaskID, image.Prompt, image.Copy, image.NegativePrompt = versions[0].TaskID, versions[0].Prompt, versions[0].Copy, versions[0].NegativePrompt
	updated, err := svc.UpdateEcommerceRoundImage("user", saved.ID, round.ID, image.ID, EcommerceRoundImageUpdateRequest{Version: round.Version, Image: &image})
	if err != nil || updated.Plan.Images[0].TaskID != "version-one" || len(updated.Plan.Images[0].Versions) != 2 {
		t.Fatalf("version switch failed: %#v %v", updated, err)
	}
}

func TestEcommerceImageVersionsValidateInactiveTaskOwnershipAndBinding(t *testing.T) {
	svc, db, _, _ := creationTestServiceOnDatabase(t, newInspirationReferenceTestDB(t))
	for _, task := range []model.Task{
		{ID: "owned", UserID: "user", ProjectID: "project", Type: "canvas_image"},
		{ID: "foreign", UserID: "other", ProjectID: "project", Type: "canvas_image"},
		{ID: "other-project", UserID: "user", ProjectID: "elsewhere", Type: "canvas_image"},
		{ID: "wrong-kind", UserID: "user", ProjectID: "project", Type: "canvas_text"},
		{ID: "previously-linked", UserID: "user", Type: "canvas_image"},
	} {
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
	}
	version := func(id string) model.EcommerceImageVersion {
		return model.EcommerceImageVersion{ID: id, TaskID: id, Prompt: "p", ImageModel: "m", Ratio: "1:1", Resolution: "1k"}
	}
	for _, id := range []string{"foreign", "other-project", "wrong-kind", "missing"} {
		image := model.EcommercePlanTask{ID: "slot", TaskID: "owned", Versions: []model.EcommerceImageVersion{version("owned"), version(id)}}
		if err := svc.validateEcommerceImageVersions("user", "project", []model.EcommercePlanTask{image}); err == nil {
			t.Fatalf("accepted inactive version %s", id)
		}
	}
	for _, images := range [][]model.EcommercePlanTask{
		{{ID: "slot", TaskID: "missing", Versions: []model.EcommerceImageVersion{version("owned")}}},
		{{ID: "slot", TaskID: "owned", Versions: []model.EcommerceImageVersion{version("owned"), version("owned")}}},
		{{ID: "slot", TaskID: "owned", Versions: []model.EcommerceImageVersion{version("owned")}}, {ID: "other-slot", TaskID: "owned"}},
	} {
		if err := svc.validateEcommerceImageVersions("user", "project", images); err == nil {
			t.Fatalf("accepted invalid binding: %#v", images)
		}
	}
	image := model.EcommercePlanTask{ID: "slot", TaskID: "previously-linked", Versions: []model.EcommerceImageVersion{version("previously-linked")}}
	if err := svc.validateEcommerceImageVersions("user", "project", []model.EcommercePlanTask{image}); err == nil {
		t.Fatal("unlinked task without project was accepted")
	}
	if err := svc.validateEcommerceImageVersions("user", "project", []model.EcommercePlanTask{image}, `{"images":[{"id":"slot","taskId":"previously-linked"}]}`); err != nil {
		t.Fatalf("stored slot task must remain editable: %v", err)
	}
}

func TestEcommerceDeliverableVersionOwnershipAndRecovery(t *testing.T) {
	svc, db, _, _ := ecommerceCreationTestService(t)
	project, err := svc.CreateEcommerceProject("user")
	if err != nil {
		t.Fatal(err)
	}
	create := func(record any) {
		t.Helper()
		if err := db.Create(record).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"original", "first", "second", "foreign"} {
		owner := "user"
		if id == "foreign" {
			owner = "other"
		}
		create(&model.Resource{ID: id, UserID: owner, Kind: "image", Status: model.ResourceStatusReady, Size: 2048, MimeType: "image/png"})
		create(&model.Asset{ID: "asset-" + id, UserID: owner, Kind: "image", PayloadJSON: `{"kind":"image","data":{"storageKey":"resource:` + id + `"}}`})
	}
	if err := db.Model(project).Updates(map[string]any{"active_round_id": "round", "plan_json": `{"images":[{"id":"slot","taskId":"render"}]}`}).Error; err != nil {
		t.Fatal(err)
	}
	create(&model.Task{ID: "render", Type: "canvas_image", UserID: "user", Status: model.TaskStatusSucceeded, ProjectID: project.ID, ResultJSON: `{"images":[{"resourceId":"original"}]}`})
	create(&model.Task{ID: "unrelated", Type: "canvas_image", UserID: "user", Status: model.TaskStatusSucceeded, ProjectID: "other-project", ResultJSON: `{"images":[{"resourceId":"original"}]}`})
	selection := func(version int64, previous string) EcommerceDeliverySelection {
		revision := version
		return EcommerceDeliverySelection{TaskID: "render", RoundID: "round", ImageID: "slot", ExpectedVersion: &version, ExpectedSelectionRevision: &revision, PreviousDeliverableID: &previous}
	}
	input := SaveEcommerceDeliverableRequest{
		EcommerceDeliverySelection: selection(0, ""), OperationID: "first-op", SourceResourceID: "original", ResourceID: "first", AssetID: "asset-first",
		Layout: EcommerceDeliveryLayout{Copy: "原装 500 mL", Position: "top", Font: "sans"},
	}
	for _, mutate := range []func(*SaveEcommerceDeliverableRequest){
		func(r *SaveEcommerceDeliverableRequest) { r.TaskID = "unrelated" },
		func(r *SaveEcommerceDeliverableRequest) { r.ResourceID, r.AssetID = "foreign", "asset-foreign" },
		func(r *SaveEcommerceDeliverableRequest) { r.SourceResourceID = "second" },
		func(r *SaveEcommerceDeliverableRequest) { r.AssetID = "asset-second" },
		func(r *SaveEcommerceDeliverableRequest) { r.Layout.Copy = " " },
		func(r *SaveEcommerceDeliverableRequest) { r.PreviousDeliverableID = nil },
	} {
		invalid := input
		mutate(&invalid)
		if _, err := svc.SaveEcommerceDeliverable("user", project.ID, invalid); err == nil {
			t.Fatalf("accepted invalid delivery %+v", invalid)
		}
	}
	first, err := svc.SaveEcommerceDeliverable("user", project.ID, input)
	if err != nil || first.Version != 1 || !first.Adopted || first.SourceResourceID != "original" {
		t.Fatalf("save first: %+v %v", first, err)
	}
	replay, err := svc.SaveEcommerceDeliverable("user", project.ID, input)
	if err != nil || replay.ID != first.ID {
		t.Fatalf("replay created a second revision: %+v %v", replay, err)
	}
	if _, err := svc.EcommerceDeliverables("other", project.ID, ""); err == nil {
		t.Fatal("other user listed the delivery")
	}
	input.AssetID, input.ResourceID, input.Layout.Copy = "asset-second", "second", "容量 500 mL"
	if _, err := svc.SaveEcommerceDeliverable("user", project.ID, input); err == nil {
		t.Fatal("stale revision replaced the adopted version")
	}
	input.OperationID = "second-op"
	input.EcommerceDeliverySelection = selection(1, first.ID)
	second, err := svc.SaveEcommerceDeliverable("user", project.ID, input)
	if err != nil || second.Version != 2 || !second.Adopted {
		t.Fatalf("save second: %+v %v", second, err)
	}
	adopt := AdoptEcommerceDeliverableRequest{EcommerceDeliverySelection: selection(2, second.ID), DeliverableID: &first.ID}
	if _, err := svc.AdoptEcommerceDeliverable("other", project.ID, adopt); err == nil {
		t.Fatal("another user adopted a revision")
	}
	if restored, err := svc.AdoptEcommerceDeliverable("user", project.ID, adopt); err != nil || !restored.Adopted || restored.ID != first.ID {
		t.Fatalf("restore first: %+v %v", restored, err)
	}
	original := ""
	adopt.DeliverableID = &original
	if _, err := svc.AdoptEcommerceDeliverable("user", project.ID, adopt); err == nil {
		t.Fatal("stale adoption overwrote a newer selection")
	}
	rows, err := svc.EcommerceDeliverables("user", project.ID, "")
	if err != nil || len(rows) != 2 {
		t.Fatalf("history: %+v %v", rows, err)
	}
	latest, err := svc.repo.EcommerceAdoptedDeliverables("user", []string{"render"})
	if err != nil || latest["render"].ID != first.ID {
		t.Fatalf("batch export selected the wrong revision: %+v %v", latest, err)
	}
	adopt.EcommerceDeliverySelection = selection(2, first.ID)
	adopt.ExpectedSelectionRevision = ptrInt64(3)
	if restored, err := svc.AdoptEcommerceDeliverable("user", project.ID, adopt); err != nil || restored != nil {
		t.Fatalf("restore source: %+v %v", restored, err)
	}
	if refs, err := svc.repo.AssetBusinessReferences("user", second.AssetID); err != nil || len(refs) != 1 || refs[0].ID != project.ID {
		t.Fatalf("unselected delivery lost asset protection: %+v %v", refs, err)
	}
	snapshot, err := svc.repo.ResourceReferenceSnapshot("user", "", []string{"original", "second"})
	if err != nil {
		t.Fatal(err)
	}
	protected := map[string]bool{}
	for _, ref := range snapshot.Direct {
		if ref.Kind == "电商排版成品" {
			protected[ref.ResourceID] = true
		}
	}
	if !protected["original"] || !protected["second"] {
		t.Fatalf("delivery resources are not protected: %+v", protected)
	}
	batch := model.EcommerceBatch{ID: "catalog", UserID: "user", IdempotencyKey: "batch-key", InputHash: "input", Status: "paused", Version: 1,
		Items: []model.EcommerceBatchItem{{ID: "item", UserID: "user", BatchID: "catalog", ProjectID: project.ID, ImageID: "slot", RequestJSON: `{"references":[{"resourceId":"original"}]}`}},
	}
	if err := svc.repo.CreateEcommerceBatch(&batch); err != nil {
		t.Fatal(err)
	}
	deletion := DeleteEcommerceProjectsRequest{IDs: []string{project.ID}, ExpectedTotal: ptrInt64(1)}
	if _, err := svc.DeleteEcommerceProjects("user", deletion); err == nil {
		t.Fatal("deleted product during paused production")
	}
	batch.Status = "cancelled"
	if err := svc.repo.SaveEcommerceBatch(&batch, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.DeleteEcommerceProjects("user", deletion); err != nil {
		t.Fatal(err)
	}
	if refs, err := svc.repo.AssetBusinessReferences("user", second.AssetID); err != nil || len(refs) != 0 {
		t.Fatalf("orphaned delivery links: %+v %v", refs, err)
	}
	if _, err := svc.repo.ResourceForUser("user", second.ResourceID); err != nil {
		t.Fatal("project deletion removed a saved image", err)
	}
}
