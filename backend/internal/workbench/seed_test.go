package workbench

import (
	"encoding/json"
	"testing"

	"yingce/backend/internal/model"
)

func TestFourMediaSeedAndLegacyEcommerceSurfaceUpgrade(t *testing.T) {
	s, db, _ := newWorkbenchTest(t)
	tools, _, err := builtinCatalog()
	if err != nil {
		t.Fatal(err)
	}
	var legacy model.WorkbenchTool
	for _, tool := range tools {
		if tool.Kind == KindVideo && (tool.CategoryID == "product" || tool.CategoryID == "ecommerce") {
			legacy = tool
			break
		}
	}
	if legacy.ID == "" {
		t.Fatal("missing commerce seed")
	}
	var capability map[string]any
	_ = json.Unmarshal([]byte(legacy.CapabilityJSON), &capability)
	capability["surfaces"] = []string{"workbench"}
	delete(capability, "capabilityRequirements")
	delete(capability, "executionMode")
	delete(capability, "executionDefinitionId")
	encoded, _ := json.Marshal(capability)
	legacy.CapabilityJSON = string(encoded)
	if err := db.Create(&legacy).Error; err != nil {
		t.Fatal(err)
	}
	if err := s.EnsureBuiltinCatalog(); err != nil {
		t.Fatal(err)
	}
	var updated model.WorkbenchTool
	if err := db.First(&updated, "id = ?", legacy.ID).Error; err != nil {
		t.Fatal(err)
	}
	config, err := parseCatalogConfig(updated.CapabilityJSON, updated.GuideJSON)
	if err != nil || !ToolSupportsSurface(config.Surfaces, "ecommerce_video") {
		t.Fatalf("legacy surface=%+v error=%v", config, err)
	}
	for _, kind := range []string{KindAudio, KindModel} {
		views, err := s.PublicTools(kind)
		if err != nil || len(views) == 0 {
			t.Fatalf("%s catalog=%+v err=%v", kind, views, err)
		}
		for _, view := range views {
			if len(view.Presets) == 0 || view.CapabilityRequirements.Operation == "" {
				t.Fatalf("incomplete seed=%+v", view)
			}
		}
	}
}

func TestEnsureBuiltinCatalogPublishesImageAndVideoPresets(t *testing.T) {
	svc, db, _ := newWorkbenchTest(t)
	if err := svc.EnsureBuiltinCatalog(); err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{KindImage, KindVideo} {
		tools, err := svc.PublicTools(kind)
		if err != nil {
			t.Fatal(err)
		}
		if len(tools) == 0 {
			t.Fatalf("no builtin %s tools", kind)
		}
		for _, tool := range tools {
			if tool.ExecutionMode != "direct" {
				if len(tool.Presets) != 0 {
					t.Fatal("pipeline must not use direct presets")
				}
				continue
			}
			if len(tool.Presets) != 3 {
				t.Fatalf("tool %s has %d public presets, want 3", tool.ID, len(tool.Presets))
			}
			for _, preset := range tool.Presets {
				if preset.ToolID != tool.ID || preset.PromptTemplate == "" || !preset.Enabled {
					t.Fatalf("unusable public preset: %#v", preset)
				}
			}
		}
	}
	var count int64
	if err := db.Model(&model.WorkbenchTool{}).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count < 2 {
		t.Fatalf("tool count=%d", count)
	}
}

func TestEnsureBuiltinCatalogIsRepeatableAndPreservesAdminState(t *testing.T) {
	svc, db, _ := newWorkbenchTest(t)
	seedTools, seedPresets, err := builtinCatalog()
	if err != nil {
		t.Fatal(err)
	}
	editedTool := seedTools[0]
	editedTool.Name = "管理员自定义名称"
	editedTool.Enabled = false
	editedTool.Version = 9
	editedPreset := seedPresets[0]
	editedPreset.Name = "管理员自定义预设"
	editedPreset.PromptTemplate = "管理员自己的提示词"
	editedPreset.Enabled = false
	editedPreset.Version = 6
	if err := db.Create(&editedTool).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&editedPreset).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.EnsureBuiltinCatalog(); err != nil {
		t.Fatal(err)
	}
	var firstTools, firstPresets int64
	if err := db.Model(&model.WorkbenchTool{}).Count(&firstTools).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.WorkbenchPreset{}).Count(&firstPresets).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.EnsureBuiltinCatalog(); err != nil {
		t.Fatal(err)
	}
	var secondTools, secondPresets int64
	if err := db.Model(&model.WorkbenchTool{}).Count(&secondTools).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.WorkbenchPreset{}).Count(&secondPresets).Error; err != nil {
		t.Fatal(err)
	}
	if firstTools != secondTools || firstPresets != secondPresets {
		t.Fatalf("repeat seed changed counts: tools %d/%d presets %d/%d", firstTools, secondTools, firstPresets, secondPresets)
	}
	var gotTool model.WorkbenchTool
	if err := db.First(&gotTool, "id = ?", editedTool.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotTool.Name != editedTool.Name || gotTool.Enabled != editedTool.Enabled || gotTool.Version != editedTool.Version {
		t.Fatalf("admin tool changed: %#v", gotTool)
	}
	var gotPreset model.WorkbenchPreset
	if err := db.First(&gotPreset, "id = ?", editedPreset.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotPreset.Name != editedPreset.Name || gotPreset.PromptTemplate != editedPreset.PromptTemplate || gotPreset.Enabled != editedPreset.Enabled || gotPreset.Version != editedPreset.Version {
		t.Fatalf("admin preset changed: %#v", gotPreset)
	}
}
