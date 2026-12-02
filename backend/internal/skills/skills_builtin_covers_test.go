package skills

import (
	"net/http"
	"slices"
	"testing"
	"time"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestBuiltinSkillUpgradePreservesPresentation(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) { testBuiltinSkillUpgradePreservesPresentation(t, driver) })
	}
}

func TestBuiltinSkillWritesRecheckAdministratorEdits(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			svc, db := newSkillEditTestServiceForDriver(t, driver)
			packages, err := loadBuiltinSkillPackages(nil)
			if err != nil {
				t.Fatal(err)
			}
			index := slices.IndexFunc(packages, func(item builtinSkillPackage) bool { return item.skill.ID == "yingce-short-drama-workflow" })
			seed := packages[index]
			current := seed.skill
			current.CurrentVersionID = "old-version"
			current.ContentHash = "old-content"
			current.ShowcaseMediaJSON = "[]"
			if err := db.Create(&current).Error; err != nil {
				t.Fatal(err)
			}
			stamp := time.Now().UTC().Truncate(time.Microsecond)
			if err := svc.repo.UpdateSkillFields(current.ID, map[string]any{
				"name": "人工名称", "description": "人工简介", "instruction": "人工正文", "showcase_media_json": "[]",
				"admin_info_edited_at": stamp, "admin_content_edited_at": stamp, "status": 0,
			}); err != nil {
				t.Fatal(err)
			}
			if err := svc.repo.BackfillBuiltinSkillShowcase(seed.skill); err != nil {
				t.Fatal(err)
			}
			if err := svc.repo.UpdateBuiltinSkill(&seed.skill); err != nil {
				t.Fatal(err)
			}
			current.Instruction = seed.skill.Instruction
			err = svc.addSkillArchiveVersion(&current, seed.archive, "builtin", "", "", "", "", false, repository.SkillVersionWrite{RequireUneditedContent: true})
			requireAppError(t, err, http.StatusConflict, kernel.ReasonSkillVersionConflict)
			saved, err := svc.repo.SkillAnyStatus(current.ID)
			if err != nil || saved.Name != "人工名称" || saved.Description != "人工简介" || saved.Instruction != "人工正文" || saved.ShowcaseMediaJSON != "[]" || saved.Status != 0 || saved.AdminInfoEditedAt == nil || saved.AdminContentEditedAt == nil {
				t.Fatalf("stale seed overwrote administrator edits: %+v %v", saved, err)
			}
			assertSkillVersionCount(t, db, current.ID, 0)
		})
	}
}

func testBuiltinSkillUpgradePreservesPresentation(t *testing.T, driver string) {
	svc, db := newSkillEditTestServiceForDriver(t, driver)
	if err := db.AutoMigrate(&model.BuiltinSkillTombstone{}, &model.SystemSetting{}, &model.SkillCurationAssignment{}, &model.SkillCurationRootAssignment{}); err != nil {
		t.Fatal(err)
	}
	packages, err := loadBuiltinSkillPackages(nil)
	if err != nil {
		t.Fatal(err)
	}
	index := slices.IndexFunc(packages, func(item builtinSkillPackage) bool { return item.skill.ID == "yingce-short-drama-workflow" })
	if index < 0 {
		t.Fatal("workflow seed missing")
	}
	want := packages[index]
	old := want
	old.skill.Name, old.skill.Description = "旧工作流", "旧版简介"
	old.skill.ShowcaseMediaJSON = "[]"
	old.skill.Instruction = "# 旧工作流\n\n旧版正文\n"
	old.archive, err = archiveFromMarkdown([]byte(old.skill.Instruction), old.skill.Name, old.skill.Description)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.createSeedSkill(old); err != nil {
		t.Fatal(err)
	}
	if err := svc.EnsureBuiltinSkills(); err != nil {
		t.Fatal(err)
	}
	updated, err := svc.repo.SkillAnyStatus(want.skill.ID)
	if err != nil {
		t.Fatal(err)
	}
	if updated.ContentHash != want.archive.ContentHash || updated.FileCount != len(want.archive.Files) {
		t.Fatal("first startup did not upgrade the package")
	}
	if updated.ShowcaseMediaJSON != want.skill.ShowcaseMediaJSON || updated.Name != want.skill.Name || updated.Description != want.skill.Description {
		t.Fatalf("package upgrade overwrote presentation: name=%q description=%q showcase=%s", updated.Name, updated.Description, updated.ShowcaseMediaJSON)
	}
	versionID := updated.CurrentVersionID
	assertSkillVersionCount(t, db, want.skill.ID, 2)
	// An earlier upgrade may already have saved the new package while its stale
	// row snapshot restored the old presentation. Repair it without another version.
	if err := db.Model(&model.Skill{}).Where("id = ?", want.skill.ID).UpdateColumns(map[string]any{
		"name": old.skill.Name, "description": old.skill.Description, "showcase_media_json": "[]",
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.EnsureBuiltinSkills(); err != nil {
		t.Fatal(err)
	}
	again, err := svc.repo.SkillAnyStatus(want.skill.ID)
	if err != nil || again.CurrentVersionID != versionID || again.ContentHash != want.archive.ContentHash || again.ShowcaseMediaJSON != want.skill.ShowcaseMediaJSON || again.Name != want.skill.Name || again.Description != want.skill.Description {
		t.Fatalf("existing upgraded package did not repair presentation: %v", err)
	}
	assertSkillVersionCount(t, db, want.skill.ID, 2)
	if err := svc.EnsureBuiltinSkills(); err != nil {
		t.Fatal(err)
	}
	again, err = svc.repo.SkillAnyStatus(want.skill.ID)
	if err != nil || again.CurrentVersionID != versionID || again.ContentHash != want.archive.ContentHash || again.ShowcaseMediaJSON != want.skill.ShowcaseMediaJSON || again.Name != want.skill.Name || again.Description != want.skill.Description {
		t.Fatalf("third startup changed the repaired version or presentation: %v", err)
	}
	assertSkillVersionCount(t, db, want.skill.ID, 2)
}

func TestBuiltinCoversAppearInCatalogAndSurviveAdminEdits(t *testing.T) {
	svc, db := newCatalogTest(t)
	if err := svc.EnsureBuiltinSkills(); err != nil {
		t.Fatal(err)
	}
	covers, err := builtinSkillCovers()
	if err != nil {
		t.Fatal(err)
	}
	list, err := svc.Skills("owner", SkillListRequest{Scope: "public", PageSize: 100})
	if err != nil || len(list.Skills) == 0 {
		t.Fatalf("public catalog: %#v, %v", list, err)
	}
	for _, item := range list.Skills {
		want := SkillShowcaseMedia{Type: "image", ShowcaseURL: covers[item.SkillID]}
		if want.ShowcaseURL == "" || !slices.Equal(item.ShowcaseMedia, []SkillShowcaseMedia{want}) {
			t.Fatalf("%s catalog media = %#v, want %#v", item.SkillID, item.ShowcaseMedia, want)
		}
	}
	admin, err := svc.repo.User("owner")
	if err != nil {
		t.Fatal(err)
	}
	const missing = "zen-drama-storyboard"
	const firstParty = "yingce-short-drama-workflow"
	const cleared = "commerce-product-image"
	const edited = "laoli-camera-decisions"
	const existingMedia = `[{"type":"image","showcaseUrl":"https://example.com/our-shot.webp"}]`
	for id, media := range map[string]any{missing: nil, firstParty: existingMedia} {
		if err := db.Model(&model.Skill{}).Where("id = ?", id).UpdateColumn("showcase_media_json", media).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := svc.repo.UpdateSkillStatus(missing, 0); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{cleared, edited} {
		detail, err := svc.SkillDetail(admin.ID, id)
		if err != nil {
			t.Fatal(err)
		}
		media := detail.ShowcaseMedia
		if id == cleared {
			media = []SkillShowcaseMedia{}
		}
		updated, err := svc.AdminUpdateSkillInfo(admin, id, AdminSkillInfoRequest{SkillName: detail.SkillName, Description: "后台自定义说明", Tag: detail.Tag, MarkdownURL: detail.MarkdownURL, ShowcaseMedia: media})
		if err != nil || !slices.Equal(updated.ShowcaseMedia, media) {
			t.Fatalf("saving %s presentation: %#v, %v", id, updated, err)
		}
	}
	before, err := svc.repo.SkillAnyStatus(missing)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.EnsureBuiltinSkills(); err != nil {
		t.Fatal(err)
	}
	repaired, err := svc.repo.SkillAnyStatus(missing)
	if err != nil {
		t.Fatal(err)
	}
	media, err := parseShowcaseMedia(repaired.ShowcaseMediaJSON)
	if err != nil || len(media) != 1 || media[0].ShowcaseURL != covers[missing] || repaired.CurrentVersionID != before.CurrentVersionID || repaired.ContentHash != before.ContentHash || repaired.Status != before.Status {
		t.Fatalf("cover backfill changed the version or status: %#v, %v", repaired, err)
	}
	untouched, err := svc.repo.Skill(firstParty)
	if err != nil || untouched.ShowcaseMediaJSON != existingMedia {
		t.Fatalf("existing workflow cover changed: %#v, %v", untouched, err)
	}
	for _, id := range []string{cleared, edited} {
		detail, err := svc.SkillDetail(admin.ID, id)
		if err != nil || detail.Description != "后台自定义说明" {
			t.Fatalf("admin presentation of %s after upgrade: %#v, %v", id, detail, err)
		}
		if id == cleared && len(detail.ShowcaseMedia) != 0 || id == edited && (len(detail.ShowcaseMedia) != 1 || detail.ShowcaseMedia[0].ShowcaseURL != covers[edited]) {
			t.Fatalf("admin-selected media of %s changed: %#v", id, detail.ShowcaseMedia)
		}
	}
}

func TestShowcaseURLAcceptsOnlyKnownLocalImagesOrHTTP(t *testing.T) {
	covers, err := builtinSkillCovers()
	if err != nil {
		t.Fatal(err)
	}
	cover := covers["yingce-short-drama-workflow"]
	for _, example := range []struct {
		kind, url string
		valid     bool
	}{
		{"image", cover, true},
		{"image", "https://example.com/product", true},
		{"video", "http://example.com/clip.mp4", true},
		{"video", cover, false},
		{"image", "/skill-covers/unlisted.webp", false},
		{"image", cover + "?other", false},
		{"image", "//example.com/external.webp", false},
		{"image", "/api/skills", false},
	} {
		req := SkillMutationRequest{SkillName: "技能", Description: "用途", Tag: "drama", ShowcaseMedia: []SkillShowcaseMedia{{Type: example.kind, ShowcaseURL: example.url}}}
		_, _, err := normalizeSkillMutationRequest(req, false)
		if !example.valid {
			requireAppError(t, err, http.StatusBadRequest, "")
		} else if err != nil {
			t.Errorf("%s %s: %v", example.kind, example.url, err)
		}
	}
}
