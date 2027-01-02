package tools_test

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	_ "modernc.org/sqlite"

	"yingce/backend/internal/database"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/tools"
)

func openToolsTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	dsn := filepath.Join(t.TempDir(), "tools.db")
	db, err := database.Open(database.Config{Driver: "sqlite", DSN: dsn})
	if err != nil && strings.Contains(err.Error(), "CGO_ENABLED=0") {
		db, err = gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: dsn}, &gorm.Config{})
	}
	if err != nil {
		t.Fatal(err)
	}
	return db
}

func TestToolsVisibilityTokensSeedAndReferences(t *testing.T) {
	db := openToolsTestDB(t)
	sqlDB, _ := db.DB()
	defer sqlDB.Close()
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	repo := repository.New(db)
	svc := tools.New(repo)
	for range 2 {
		if err := tools.EnsureBuiltinTools(repo); err != nil {
			t.Fatal(err)
		}
	}
	list, err := svc.List("alice", tools.ToolListRequest{PageSize: 80})
	if err != nil || list.TotalCount != 90 || !list.HasMore {
		t.Fatalf("seed/pagination: %+v %v", list, err)
	}
	for _, preset := range []struct {
		id       int64
		key      string
		label    string
		features []string
	}{
		{1000090, "short_storyboard", "故事板", []string{"4–8 sequential shots"}},
		{1000091, "blocking_storyboard", "调度故事板", []string{"top-down blocking diagram"}},
		{1000089, "character_four_view", "角色四视图", []string{"LEFT, about 40%", "the only head anywhere on the sheet", "front, true 90-degree side, back", "from the base of the neck to the soles"}},
		{85, "character_three_view_generation", "角色三视图生成", []string{"three-view character sheet"}},
	} {
		tool, err := svc.Detail("alice", preset.id)
		if err != nil {
			t.Fatal(err)
		}
		if tool.LabelEn != preset.key || tool.Label != preset.label || tool.Type != tools.ToolTypeNineGrid || tool.Ratio != "16:9" {
			t.Fatalf("image preset: %+v", tool)
		}
		for _, feature := range preset.features {
			if !strings.Contains(tool.Prompt, feature) {
				t.Fatalf("%s is missing %q", tool.LabelEn, feature)
			}
		}
		token := fmt.Sprintf("@[tool:nine_grid:%d:label:Clapperboard]", preset.id)
		brief := "小女孩走到门口，回头看向猫。"
		expanded, err := svc.ResolveToolMentionTokens("alice", "image", token+"\n"+brief)
		if err != nil || expanded != tool.Prompt+"\n"+brief {
			t.Fatalf("storyboard expansion: %q %v", expanded, err)
		}
		if _, err := svc.ResolveToolMentionTokens("alice", "video", token); err == nil {
			t.Fatal("storyboard image preset accepted for video")
		}
	}
	custom, err := svc.Create("alice", tools.ToolMutationRequest{Type: "style", Label: "private", Tag: "anime", Prompt: "private style"})
	if err != nil || custom.ID <= 1000091 || custom.Tag != "anime" {
		t.Fatalf("custom: %+v %v", custom, err)
	}
	followSearch, err := svc.List("alice", tools.ToolListRequest{Type: "motion", Search: "跟拍", PageSize: 40})
	if err != nil || followSearch.TotalCount == 0 {
		t.Fatalf("chinese category substring search failed: %+v %v", followSearch, err)
	}
	for _, item := range followSearch.Tools {
		if item.Tag != "follow" && !strings.Contains(item.Label, "跟拍") && !strings.Contains(item.Desc, "跟拍") {
			t.Fatalf("unexpected follow search match: %+v", item)
		}
	}
	customTagSearch, err := svc.List("alice", tools.ToolListRequest{Scope: "custom", Type: "style", Tag: "anime"})
	if err != nil || customTagSearch.TotalCount != 1 || customTagSearch.Tools[0].ID != custom.ID {
		t.Fatalf("custom tag filter failed: %+v %v", customTagSearch, err)
	}
	if _, err := svc.Detail("bob", custom.ID); err == nil {
		t.Fatal("private tool leaked")
	}
	if _, err := svc.SetFavorite("bob", custom.ID, true); err == nil {
		t.Fatal("private favorite accepted")
	}
	if err := svc.Delete("bob", custom.ID); err == nil {
		t.Fatal("cross-user delete accepted")
	}
	if _, err := svc.SetFavorite("alice", custom.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SetFavorite("alice", custom.ID, true); err != nil {
		t.Fatal(err)
	}
	for _, scope := range []string{"", "public", "favorites", "custom"} {
		got, err := svc.List("bob", tools.ToolListRequest{Scope: scope, Search: "private"})
		if err != nil || got.TotalCount != 0 {
			t.Fatalf("scope %q leaked: %+v %v", scope, got, err)
		}
	}
	valid := "scene @[tool:style:1:label:Palette]"
	expanded, err := svc.ResolveToolMentionTokens("alice", "image", valid)
	if err != nil || strings.Contains(expanded, "@[tool:") {
		t.Fatalf("expand: %s %v", expanded, err)
	}
	for _, token := range []string{"@[tool:style:0:x:X]", "@[tool:effect:1:x:X]", "@[tool:style:999999:x:X]", "@[tool:bogus:1:x:X]", "@[tool:style:1:broken]"} {
		if _, err := svc.ResolveToolMentionTokens("alice", "image", token); err == nil {
			t.Fatalf("accepted %s", token)
		}
	}
	if _, err := svc.ResolveToolMentionTokens("alice", "video", valid); err == nil {
		t.Fatal("wrong mode accepted")
	}
	if _, err := svc.ResolveToolMentionTokens("", "image", valid); err == nil {
		t.Fatal("anonymous accepted")
	}
	if err := db.Model(&model.Tool{}).Where("id = ?", 1).Update("enabled", false).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResolveToolMentionTokens("alice", "image", valid); err == nil {
		t.Fatal("disabled accepted")
	}
	if err := svc.Delete("alice", custom.ID); err != nil {
		t.Fatal(err)
	}
	var count int64
	db.Model(&model.ToolFavorite{}).Where("tool_id = ?", custom.ID).Count(&count)
	if count != 0 {
		t.Fatal("orphan favorites")
	}
	if err := db.Model(&model.Tool{}).Where("id = ?", 1).Updates(map[string]any{"source": "user", "owner_id": "alice", "label": "keep"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := tools.EnsureBuiltinTools(repo); err == nil {
		t.Fatal("seed collision accepted")
	}
	var preserved model.Tool
	db.First(&preserved, 1)
	if preserved.Label != "keep" {
		t.Fatal("user tool overwritten")
	}
}
