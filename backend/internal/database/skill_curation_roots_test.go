package database

import (
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"path/filepath"
	"testing"
	"yingce/backend/internal/model"
)

func TestSkillCurationRootsMigration(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "roots.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	defer sqlDB.Close()
	if err := db.Transaction(migrateSkillCuration); err != nil {
		t.Fatal(err)
	}
	db.Create(&model.SkillCurationCategory{ID: "old", Name: "Existing", NormalizedName: "existing", RootTag: "drama", Enabled: true})
	if err := db.Transaction(migrateSkillCurationRoots); err != nil {
		t.Fatal(err)
	}
	var roots []model.SkillCurationRoot
	db.Find(&roots)
	if len(roots) != 6 {
		t.Fatalf("neutral defaults: %d", len(roots))
	}
	db.Model(&model.SkillCurationRoot{}).Where("id = ?", "drama").Updates(map[string]any{"name": "Edited", "enabled": false})
	if err := db.Transaction(migrateSkillCurationRoots); err != nil {
		t.Fatal(err)
	}
	var root model.SkillCurationRoot
	db.First(&root, "id = ?", "drama")
	if root.Name != "Edited" || root.Enabled {
		t.Fatal("migration overwrote root")
	}
	var category model.SkillCurationCategory
	db.First(&category, "id = ?", "old")
	if category.RootTag != "drama" {
		t.Fatal("migration changed U39 categories")
	}
	found := false
	for _, m := range schemaMigrations {
		if m.version == 47 {
			found = m.name == "skill_curation_roots" && m.checksum == "sha256:skill-curation-roots-v47-20261005"
		}
	}
	if !found {
		t.Fatal("migration 47 is not registered")
	}
}

func TestNovelSkillCurationRootMigration(t *testing.T) {
	for _, test := range []struct {
		name     string
		existing *model.SkillCurationRoot
	}{
		{name: "adds only novel without restoring other default roots"},
		{name: "preserves an existing canonical root", existing: &model.SkillCurationRoot{ID: "novel", Name: "我的写作", NormalizedName: "我的写作", IconKey: "wrench", SortOrder: 91, Enabled: false}},
		{name: "adopts a same-name custom root and preserves references", existing: &model.SkillCurationRoot{ID: "custom-writing", Name: "小说创作", NormalizedName: "小说创作", IconKey: "palette", SortOrder: 73, Enabled: false}},
	} {
		t.Run(test.name, func(t *testing.T) {
			db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "novel-roots.db")), &gorm.Config{})
			if err != nil {
				t.Fatal(err)
			}
			sqlDB, err := db.DB()
			if err != nil {
				t.Fatal(err)
			}
			defer sqlDB.Close()
			if err := db.AutoMigrate(&model.SkillCurationRoot{}, &model.SkillCurationRootAssignment{}, &model.SkillCurationCategory{}, &model.SkillCurationSetting{}); err != nil {
				t.Fatal(err)
			}
			if err := db.Create(&model.SkillCurationSetting{ID: 1, Revision: 7}).Error; err != nil {
				t.Fatal(err)
			}
			untouched := model.SkillCurationRoot{ID: "custom-kept", Name: "保留分类", NormalizedName: "保留分类", IconKey: "users", SortOrder: 23, Enabled: false}
			if err := db.Create(&untouched).Error; err != nil {
				t.Fatal(err)
			}
			expected := model.SkillCurationRoot{ID: "novel", Name: "小说创作", NormalizedName: "小说创作", IconKey: "shapes", SortOrder: 15, Enabled: true}
			expectedRevision := int64(8)
			if test.existing != nil {
				original := *test.existing
				if err := db.Create(&original).Error; err != nil {
					t.Fatal(err)
				}
				if err := db.Create(&model.SkillCurationCategory{ID: "child", RootTag: original.ID, Name: "剧情", NormalizedName: "剧情", Enabled: true}).Error; err != nil {
					t.Fatal(err)
				}
				if err := db.Create(&model.SkillCurationRootAssignment{SkillID: "writing-skill", RootID: original.ID}).Error; err != nil {
					t.Fatal(err)
				}
				expected = original
				expected.ID = "novel"
				if original.ID == "novel" {
					expectedRevision = 7
				}
			}
			for range 2 {
				if err := db.Transaction(migrateNovelSkillCurationRoot); err != nil {
					t.Fatal(err)
				}
			}
			var roots []model.SkillCurationRoot
			if err := db.Find(&roots).Error; err != nil {
				t.Fatal(err)
			}
			if len(roots) != 2 {
				t.Fatalf("migration restored unrelated roots or duplicated novel: %#v", roots)
			}
			for _, root := range roots {
				want := expected
				if root.ID == untouched.ID {
					want = untouched
				}
				if root != want {
					t.Fatalf("root = %#v, want %#v", root, want)
				}
			}
			var settings model.SkillCurationSetting
			if err := db.First(&settings, 1).Error; err != nil {
				t.Fatal(err)
			}
			if settings.Revision != expectedRevision || settings.Enabled {
				t.Fatalf("curation setting changed incorrectly: %#v", settings)
			}
			if test.existing != nil {
				var category model.SkillCurationCategory
				if err := db.First(&category, "id = ?", "child").Error; err != nil {
					t.Fatal(err)
				}
				var assignment model.SkillCurationRootAssignment
				if err := db.First(&assignment, "skill_id = ?", "writing-skill").Error; err != nil {
					t.Fatal(err)
				}
				if category.RootTag != "novel" || assignment.RootID != "novel" {
					t.Fatalf("references were not migrated: %#v %#v", category, assignment)
				}
			}
		})
	}
	found := false
	for _, migration := range schemaMigrations {
		if migration.version == 106 {
			found = migration.name == "novel_skill_category" && migration.checksum == "sha256:novel-skill-category-v106-20261114"
		}
	}
	if !found {
		t.Fatal("migration 106 is not registered")
	}
}
