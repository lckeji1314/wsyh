package app

import (
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/workbench"
)

func TestEcommerceBatchReferences(t *testing.T) {
	draft := EcommerceDraft{
		ImageType: "main",
		References: []EcommerceReference{
			{Role: "primary", ResourceID: "front"},
			{Role: "detail", ResourceID: "side"},
			{Role: "sku", ResourceID: "red"},
			{Role: "sku", ResourceID: "blue"},
			{Role: "model", ResourceID: "person"},
		},
		ReserveReferences: []EcommerceReference{{Role: "detail", ResourceID: "unused"}},
		LayoutReferences: []EcommerceReference{
			{Role: "style", ResourceID: "style"},
			{Role: "competitor", ResourceID: "competitor"},
		},
	}
	image := model.EcommercePlanTask{ID: "target", ImageType: "main", ProductReferenceIDs: []string{"front"}}
	plan := model.EcommercePlan{Images: []model.EcommercePlanTask{{ID: "source"}, image}}
	check := func(ok bool, sampleTask string, ids ...string) {
		t.Helper()
		plan.Images[1] = image
		req := WorkbenchTaskInput{Kind: "image", EcommerceSampleTaskID: sampleTask}
		for _, id := range ids {
			req.References = append(req.References, workbench.TaskReference{Kind: "image", ResourceID: id, Role: "reference"})
		}
		err := validateEcommerceBatchReferences(draft, plan, image, req)
		if (err == nil) != ok {
			t.Fatalf("expected accepted=%t for %v, sample %q, got %v", ok, ids, sampleTask, err)
		}
	}
	check(true, "", "front")
	check(false, "", "front", "side")
	check(false, "", "front", "unused")
	check(false, "", "front", "style")
	check(false, "", "front", "person")
	draft.ModelEnabled = true
	check(true, "", "front", "person")
	check(false, "", "person", "front")
	image.ProductReferenceIDs = nil
	draft.ReferenceMode = "style"
	check(true, "", "front", "side", "style", "competitor")
	check(false, "", "front", "style", "competitor")
	check(false, "", "front", "side", "competitor", "style")
	draft.CloneOptions = map[string]string{"kind": "set"}
	image.LayoutReferenceID = "competitor"
	check(true, "", "front", "side", "competitor")
	check(false, "", "front", "side", "style")
	draft.ReferenceMode = "detail"
	draft.CloneOptions = nil
	image.LayoutReferenceID = ""
	image.ReferenceScreen = &model.EcommerceReferenceScreen{ScreenIndex: 2, SourceResourceID: "style", ResourceID: "crop-two"}
	check(true, "", "front", "side", "crop-two")
	check(false, "", "front", "side", "crop-one")
	check(false, "", "front", "side", "style")

	draft.ReferenceMode, draft.ImageType = "product", "sku"
	draft.Skus = []EcommerceSku{{ID: "r", ResourceID: "red"}, {ID: "b", ResourceID: "blue"}}
	image.ReferenceScreen = nil
	image.ImageType, image.SkuID = "sku", "r"
	plan.Images[0].SkuID = "r"
	plan.Sample = &model.EcommerceSample{TaskID: "sample-task", ImageID: "source", ResourceID: "sample"}
	check(true, "", "front", "side", "red")
	check(false, "", "front", "side", "blue")
	check(false, "", "front", "side", "red", "blue")
	check(false, "", "front", "side")
	check(false, "", "front", "side", "red", "sample")
	check(false, "sample-task", "front", "side", "red")
	// A sample with no recorded language cannot establish a safe match.
	check(false, "sample-task", "front", "side", "red", "sample")
	draft.Language, image.Language, plan.Images[0].Language = "zh-CN", "zh-CN", "zh-CN"
	check(true, "sample-task", "front", "side", "red", "sample")
	plan.Sample.Description = "暖色侧光"
	description := WorkbenchTaskInput{Kind: "image", EcommerceSampleTaskID: "sample-task", EcommerceSampleTextOnly: true, Prompt: "沿用暖色侧光"}
	if err := validateEcommerceSampleTarget(draft, plan, 1, description); err != nil {
		t.Fatal(err)
	}
	plan.Images[0].Language = "en-US"
	check(false, "sample-task", "front", "side", "red", "sample")
	if err := validateEcommerceSampleTarget(draft, plan, 1, description); err == nil {
		t.Fatal("text-only sample crossed language")
	}
	plan.Images[0].Language = "zh-CN"
	plan.Images[0].SkuID = "b"
	if err := validateEcommerceSampleTarget(draft, plan, 1, description); err == nil {
		t.Fatal("text-only sample crossed SKU")
	}
	check(false, "sample-task", "front", "side", "red", "sample")
}
