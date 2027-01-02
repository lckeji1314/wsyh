package skills

import (
	"encoding/json"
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

func TestBuiltinSkillCuratedManifestRequiresReview(t *testing.T) {
	svc, db := newSkillEditTestServiceForDriver(t, "sqlite")
	if err := db.AutoMigrate(&model.BuiltinSkillTombstone{}, &model.SystemSetting{}); err != nil {
		t.Fatal(err)
	}
	packages, err := loadBuiltinSkillPackages(nil)
	if err != nil {
		t.Fatal(err)
	}
	const id = "laoli-h3-director"
	index := slices.IndexFunc(packages, func(p builtinSkillPackage) bool { return p.skill.ID == id })
	if index < 0 || len(packages[index].archive.Files[SkillScriptManifestPath]) == 0 {
		t.Fatal("missing H3 manifest")
	}
	old := packages[index]
	wantHash := old.archive.ContentHash
	delete(old.archive.Files, SkillScriptManifestPath)
	old.archive.ContentHash, old.archive.TotalBytes = contentHashAndSize(old.archive.Files)
	if err := svc.createSeedSkill(old); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := svc.EnsureBuiltinSkills(); err != nil {
			t.Fatal(err)
		}
	}
	candidates, err := svc.repo.PendingSkillUpdateCandidates(id, model.SkillUpdateSourceBuiltin)
	if err != nil || len(candidates) != 1 || candidates[0].CandidateContentHash != wantHash {
		t.Fatalf("expected one manifest update, got %d: %v", len(candidates), err)
	}
	current, err := svc.repo.SkillAnyStatus(id)
	if err != nil || current.ContentHash != old.archive.ContentHash || current.SourceType != "github" {
		t.Fatalf("unreviewed manifest replaced installed package: %v", err)
	}
	admin, err := svc.repo.User("owner")
	if err != nil {
		t.Fatal(err)
	}
	applied, err := svc.ApplySkillUpdateCandidate(admin, &candidates[0])
	if err != nil || applied.ContentHash != wantHash || applied.SourceType != "github" || applied.SourceCommit != current.SourceCommit {
		t.Fatalf("manifest review lost the curated source: %v", err)
	}
}

func TestBuiltinSkillLegacyTextStaysOnlineUntilReview(t *testing.T) {
	svc, db := newCatalogTest(t)
	const body = "# 旧版工作流\n\n保留原文，等待管理员审核。"
	legacy := model.Skill{
		ID: "yingce-short-drama-workflow", OwnerID: "yingce-system", Source: 3, SourceType: "builtin",
		Name: "旧版工作流", Description: "原有工作流", Instruction: body, Status: model.SkillStatusEnabled,
	}
	if err := db.Create(&legacy).Error; err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := svc.EnsureBuiltinSkills(); err != nil {
			t.Fatal(err)
		}
	}
	live, err := svc.SkillPackageFile("owner", legacy.ID, "SKILL.md")
	if err != nil || live.Content != body {
		t.Fatalf("startup replaced unversioned text: %v %v", live, err)
	}
	rows, err := svc.repo.PendingSkillUpdateCandidates(legacy.ID, model.SkillUpdateSourceBuiltin)
	if err != nil || len(rows) != 1 || rows[0].CurrentVersionID == "" || rows[0].CurrentContentHash == rows[0].CandidateContentHash {
		t.Fatalf("missing frozen baseline: %+v %v", rows, err)
	}
	assertSkillVersionCount(t, db, legacy.ID, 1)
}

func TestBuiltinSkillCuratedDocumentRequiresReview(t *testing.T) {
	svc, _ := newCatalogTest(t)
	packages, err := loadBuiltinSkillPackages(nil)
	if err != nil {
		t.Fatal(err)
	}
	const id = "laoli-camera-decisions"
	index := slices.IndexFunc(packages, func(p builtinSkillPackage) bool { return p.skill.ID == id })
	if index < 0 {
		t.Fatal("missing curated camera package")
	}
	old := packages[index]
	wantHash, wantCommit := old.archive.ContentHash, old.skill.SourceCommit
	old.skill.SourceCommit = "0000000000000000000000000000000000000000"
	old.skill.Instruction = "# 上一版机位手册\n\n维持原有镜头规则。"
	old.archive.Files["SKILL.md"] = []byte(old.skill.Instruction)
	old.archive.ContentHash, old.archive.TotalBytes = contentHashAndSize(old.archive.Files)
	if err := svc.createSeedSkill(old); err != nil {
		t.Fatal(err)
	}
	if err := svc.EnsureBuiltinSkills(); err != nil {
		t.Fatal(err)
	}
	pending, err := svc.repo.PendingSkillUpdateCandidates(id, model.SkillUpdateSourceBuiltin)
	if err != nil || len(pending) != 1 || pending[0].CandidateContentHash != wantHash || pending[0].CandidateCommit != wantCommit {
		t.Fatalf("missing or incorrect release candidate: %v %v", pending, err)
	}
	if ok, err := svc.repo.MarkSkillUpdateCandidateRejected(pending[0].ID, "owner", "保留现有版本", time.Now()); err != nil || !ok {
		t.Fatalf("reject update: %v %v", ok, err)
	}
	svc.RemoveStagedSkillUpdateFile(&pending[0])
	if err := svc.EnsureBuiltinSkills(); err != nil {
		t.Fatal(err)
	}
	current, err := svc.repo.SkillAnyStatus(id)
	if err != nil || current.Instruction != old.skill.Instruction || current.ContentHash != old.archive.ContentHash || current.SourceCommit != old.skill.SourceCommit {
		t.Fatalf("startup or rejection changed the live document: %v", err)
	}
	// 同一内容若也由 GitHub 检出，不重复打扰管理员。真正的新内容仍可进入审核。
	released, err := loadBuiltinSkillPackages(nil)
	if err != nil {
		t.Fatal(err)
	}
	archive := released[index].archive
	if err := svc.stagePackageUpdateCandidate(t.Context(), current, archive, model.SkillUpdateSourceGitHub, wantCommit); err != nil {
		t.Fatal(err)
	}
	if _, count, err := svc.repo.AdminSkillUpdateCandidates(repository.AdminSkillUpdateFilter{SkillID: id}); err != nil || count != 1 {
		t.Fatalf("duplicate candidate after rejection: %d %v", count, err)
	}
	archive.Files["SKILL.md"] = []byte("# 新的机位手册\n\n新增规则。")
	archive.ContentHash, archive.TotalBytes = contentHashAndSize(archive.Files)
	if err := svc.stagePackageUpdateCandidate(t.Context(), current, archive, model.SkillUpdateSourceGitHub, "1111111111111111111111111111111111111111"); err != nil {
		t.Fatal(err)
	}
	pending, err = svc.repo.PendingSkillUpdateCandidates(id, model.SkillUpdateSourceGitHub)
	if err != nil || len(pending) != 1 || pending[0].CandidateContentHash != archive.ContentHash {
		t.Fatalf("different content suppressed by earlier rejection: %v %v", pending, err)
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
				"custom_author_name": "自定义作者", "is_private": true,
				"initial_added_count": 17, "initial_like_count": 23, "initial_purchase_count": 31,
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
			if saved.CustomAuthorName != "自定义作者" || !saved.IsPrivate || saved.InitialAddedCount != 17 || saved.InitialLikeCount != 23 || saved.InitialPurchaseCount != 31 {
				t.Fatalf("builtin sync overwrote the author, visibility or initial counts: %+v", saved)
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
	seeded, err := svc.repo.SkillAnyStatus(want.skill.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.EnsureBuiltinSkills(); err != nil {
		t.Fatal(err)
	}
	// 内置技能包有变化时只登记待审核候选：展示信息照常刷新，正文版本在审核前保持不变。
	staged, err := svc.repo.SkillAnyStatus(want.skill.ID)
	if err != nil {
		t.Fatal(err)
	}
	if staged.ContentHash != old.archive.ContentHash || staged.CurrentVersionID != seeded.CurrentVersionID || staged.Instruction != old.skill.Instruction {
		t.Fatalf("startup switched the package before review: %#v", staged)
	}
	if staged.ShowcaseMediaJSON != want.skill.ShowcaseMediaJSON || staged.Name != want.skill.Name || staged.Description != want.skill.Description {
		t.Fatalf("package detection skipped presentation refresh: name=%q description=%q showcase=%s", staged.Name, staged.Description, staged.ShowcaseMediaJSON)
	}
	assertSkillVersionCount(t, db, want.skill.ID, 1)
	candidates, err := svc.repo.PendingSkillUpdateCandidates(want.skill.ID, model.SkillUpdateSourceBuiltin)
	if err != nil || len(candidates) != 1 {
		t.Fatalf("pending builtin candidates: %#v %v", candidates, err)
	}
	candidate := candidates[0]
	if candidate.SkillName != want.skill.Name || candidate.CurrentVersionID != seeded.CurrentVersionID || candidate.CurrentContentHash != old.archive.ContentHash || candidate.CandidateContentHash != want.archive.ContentHash {
		t.Fatalf("candidate does not describe the embedded package: %#v", candidate)
	}
	var summary SkillUpdateSummary
	if err := json.Unmarshal([]byte(candidate.SummaryJSON), &summary); err != nil || summary.ModifiedCount == 0 || !slices.Contains(summary.Modified, "SKILL.md") {
		t.Fatalf("candidate summary: %#v %v", summary, err)
	}
	admin, err := svc.repo.User("owner")
	if err != nil {
		t.Fatal(err)
	}
	if claimed, err := svc.repo.ClaimSkillUpdateCandidate(candidate.ID, admin.ID, time.Now()); err != nil || !claimed {
		t.Fatalf("claim update: %v %v", claimed, err)
	}
	applied, err := svc.ApplySkillUpdateCandidate(admin, &candidate)
	if err != nil {
		t.Fatal(err)
	}
	if done, err := svc.repo.MarkSkillUpdateCandidateApplied(candidate.ID, admin.ID, "", applied.CurrentVersionID, time.Now()); err != nil || !done {
		t.Fatalf("finish update: %v %v", done, err)
	}
	updated, err := svc.repo.SkillAnyStatus(want.skill.ID)
	if err != nil {
		t.Fatal(err)
	}
	if updated.ContentHash != want.archive.ContentHash || updated.FileCount != len(want.archive.Files) || updated.Instruction != want.skill.Instruction {
		t.Fatal("approved update did not upgrade the package")
	}
	if updated.ShowcaseMediaJSON != want.skill.ShowcaseMediaJSON || updated.Name != want.skill.Name || updated.Description != want.skill.Description {
		t.Fatalf("package upgrade overwrote presentation: name=%q description=%q showcase=%s", updated.Name, updated.Description, updated.ShowcaseMediaJSON)
	}
	versionID := updated.CurrentVersionID
	assertSkillVersionCount(t, db, want.skill.ID, 2)
	if pending, err := svc.repo.PendingSkillUpdateCandidates(want.skill.ID, model.SkillUpdateSourceBuiltin); err != nil || len(pending) != 0 {
		t.Fatalf("approved candidate still pending: %#v %v", pending, err)
	}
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
	if pending, err := svc.repo.PendingSkillUpdateCandidates(want.skill.ID, model.SkillUpdateSourceBuiltin); err != nil || len(pending) != 0 {
		t.Fatalf("restart staged a duplicate candidate: %#v %v", pending, err)
	}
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
