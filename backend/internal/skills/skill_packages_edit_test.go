package skills

import (
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/driver/postgres"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func newSkillEditTestService(t *testing.T) (*Service, *gorm.DB) {
	return newSkillEditTestServiceForDriver(t, "sqlite")
}

func newSkillEditTestServiceForDriver(t *testing.T, driver string) (*Service, *gorm.DB) {
	t.Helper()
	config := &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)}
	var dialector gorm.Dialector = sqlite.Open("file:" + kernel.NewID() + "?mode=memory&cache=shared")
	if driver == "postgres" {
		dsn := os.Getenv("CANVAS_TEST_POSTGRES_DSN")
		if dsn == "" {
			t.Skip("set CANVAS_TEST_POSTGRES_DSN to an isolated test database")
		}
		admin, err := gorm.Open(postgres.Open(dsn), config)
		if err != nil {
			t.Fatal(err)
		}
		schema := "skill_write_" + strings.ReplaceAll(kernel.NewID(), "-", "")
		if err := admin.Exec("CREATE SCHEMA " + schema).Error; err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if err := admin.Exec("DROP SCHEMA " + schema + " CASCADE").Error; err != nil {
				t.Error(err)
			}
			connection, _ := admin.DB()
			_ = connection.Close()
		})
		parsed, err := url.Parse(dsn)
		if err != nil {
			t.Fatal(err)
		}
		query := parsed.Query()
		query.Set("search_path", schema)
		parsed.RawQuery = query.Encode()
		dialector = postgres.Open(parsed.String())
	}
	db, err := gorm.Open(dialector, config)
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.Skill{}, &model.SkillEntitlement{}, &model.SkillVersion{}, &model.SkillFile{}, &model.UserSkillState{}, &model.User{}, &model.UserIdentity{}, &model.SkillCurationAssignment{}, &model.SkillCurationRootAssignment{}, &model.SkillUpdateCandidate{}, &model.AdminNotification{}); err != nil {
		t.Fatal(err)
	}
	// Both principals are administrators; ownership and private visibility remain distinct.
	createSkillTestUser(t, db, "owner", model.UserRoleAdmin, model.UserStatusActive)
	createSkillTestUser(t, db, "intruder", model.UserRoleAdmin, model.UserStatusActive)
	return New(repository.New(db), t.TempDir(), nil), db
}

func TestSkillPackageWritesPreserveConcurrentInfo(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			svc, db := newSkillEditTestServiceForDriver(t, driver)
			created := createEditableSkill(t, svc, "owner", false)
			stale, err := svc.repo.Skill(created.SkillID)
			if err != nil {
				t.Fatal(err)
			}
			stamp := time.Now().UTC().Truncate(time.Microsecond)
			if err := svc.repo.UpdateSkillFields(stale.ID, map[string]any{
				"name": "管理员新名称", "description": "管理员新简介", "showcase_media_json": `[{"type":"image","showcaseUrl":"https://example.com/new.png"}]`,
				"is_private": true, "status": 0, "admin_info_edited_at": stamp,
			}); err != nil {
				t.Fatal(err)
			}
			archive, err := archiveFromMarkdown([]byte("# Updated content\n\nNew body"), "", "")
			if err != nil {
				t.Fatal(err)
			}
			stale.Instruction = string(archive.Files["SKILL.md"])
			if err := svc.addSkillArchiveVersion(stale, archive, "markdown", "", "", "", "", false, repository.SkillVersionWrite{AdminContentEditedAt: &stamp}); err != nil {
				t.Fatal(err)
			}
			saved, err := svc.repo.SkillAnyStatus(stale.ID)
			if err != nil || saved.Name != "管理员新名称" || saved.Description != "管理员新简介" || !strings.Contains(saved.ShowcaseMediaJSON, "new.png") || !saved.IsPrivate || saved.Status != 0 || saved.AdminInfoEditedAt == nil || saved.AdminContentEditedAt == nil || !saved.AdminContentEditedAt.Equal(stamp) {
				t.Fatalf("package write lost independent state: %+v, %v", saved, err)
			}
			if saved.ContentHash != archive.ContentHash || saved.CurrentVersionID == created.VersionID {
				t.Fatal("package version was not advanced")
			}
			assertSkillVersionCount(t, db, saved.ID, 2)

			base := *saved
			newerStamp := stamp.Add(time.Second)
			if err := svc.repo.UpdateSkillFields(base.ID, map[string]any{"admin_content_edited_at": newerStamp}); err != nil {
				t.Fatal(err)
			}
			err = svc.addSkillArchiveVersion(&base, archive, "markdown", "", "", "", "", false, repository.SkillVersionWrite{})
			requireAppError(t, err, http.StatusConflict, kernel.ReasonSkillVersionConflict)
			assertSkillVersionCount(t, db, saved.ID, 2)
			if err := svc.repo.DeleteSkill(saved.ID); err != nil {
				t.Fatal(err)
			}
			err = svc.addSkillArchiveVersion(saved, archive, "markdown", "", "", "", "", false, repository.SkillVersionWrite{})
			requireAppError(t, err, http.StatusConflict, kernel.ReasonSkillVersionConflict)
			var count int64
			if err := db.Model(&model.Skill{}).Where("id = ?", saved.ID).Count(&count).Error; err != nil || count != 0 {
				t.Fatalf("deleted skill was recreated: %d %v", count, err)
			}
			assertSkillVersionCount(t, db, saved.ID, 0)
		})
	}
}

func TestSkillAuthorInfoAndMarkdownCommitAtomically(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			svc, db := newSkillEditTestServiceForDriver(t, driver)
			created := createEditableSkill(t, svc, "owner", true)
			request := SkillMutationRequest{
				SkillName: "新的名称", Description: "新的说明", Instruction: "# New version\n\nUpdated body", Tag: "drama",
				ShowcaseMedia: []SkillShowcaseMedia{{Type: "image", ShowcaseURL: "https://example.com/new.webp"}}, ExtraInfo: "new info",
			}
			injected := errors.New("version write failed")
			const callback = "test:skill_version_failure"
			if err := db.Callback().Create().Before("gorm:create").Register(callback, func(tx *gorm.DB) {
				if tx.Statement.Table == "skill_versions" {
					tx.AddError(injected)
				}
			}); err != nil {
				t.Fatal(err)
			}
			_, err := svc.UpdateSkill("owner", created.SkillID, request)
			_ = db.Callback().Create().Remove(callback)
			if !errors.Is(err, injected) {
				t.Fatalf("expected transaction failure, got %v", err)
			}
			unchanged, err := svc.repo.SkillAnyStatus(created.SkillID)
			if err != nil || unchanged.Name != created.SkillName || unchanged.CurrentVersionID != created.VersionID || unchanged.ExtraInfo != "" || !unchanged.IsPrivate {
				t.Fatalf("failed version partially saved info: %+v %v", unchanged, err)
			}
			assertSkillVersionCount(t, db, created.SkillID, 1)
			updated, err := svc.UpdateSkill("owner", created.SkillID, request)
			if err != nil || updated.SkillName != request.SkillName || updated.Description != request.Description || updated.Instruction != request.Instruction || updated.Tag != request.Tag || updated.IsPrivate || updated.ExtraInfo != request.ExtraInfo || len(updated.ShowcaseMedia) != 1 || updated.VersionID == created.VersionID {
				t.Fatalf("author update lost explicit fields: %+v %v", updated, err)
			}
			assertSkillVersionCount(t, db, created.SkillID, 2)
			files, err := os.ReadDir(filepath.Join(svc.dataDir, "skill-packages", created.SkillID))
			if err != nil || len(files) != 2 {
				t.Fatalf("failed transaction left a package: %d %v", len(files), err)
			}
		})
	}
}

func TestSkillLegacyNullPackageRepairAndMetadataIsolation(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			svc, db := newSkillEditTestServiceForDriver(t, driver)
			legacy := model.Skill{ID: "legacy", OwnerID: "owner", Source: skillSourceUser, Status: skillStatusEnabled, Name: "Legacy", Description: "Legacy description", Instruction: "# Legacy\n\nBody", ShowcaseMediaJSON: "[]", IsPrivate: true}
			if err := db.Create(&legacy).Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.Skill{}).Where("id = ?", legacy.ID).UpdateColumns(map[string]any{"current_version_id": nil, "source_type": nil, "content_hash": nil}).Error; err != nil {
				t.Fatal(err)
			}
			if err := svc.EnsureSkillPackages(); err != nil {
				t.Fatalf("nullable legacy package was not repaired: %v", err)
			}
			current, err := svc.repo.Skill(legacy.ID)
			if err != nil || current.CurrentVersionID == "" || current.ContentHash == "" || current.SourceType != "markdown" || !current.IsPrivate {
				t.Fatalf("legacy repair contract: %+v %v", current, err)
			}
			version, err := svc.repo.SkillVersion(current.CurrentVersionID)
			if err != nil {
				t.Fatal(err)
			}
			files, err := svc.repo.SkillFiles(version.ID)
			if err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&model.Skill{}).Where("id = ?", legacy.ID).UpdateColumns(map[string]any{"version_label": "wrong", "file_count": 0, "total_bytes": 0}).Error; err != nil {
				t.Fatal(err)
			}
			stale, _ := svc.repo.Skill(legacy.ID)
			stamp := time.Now().UTC().Truncate(time.Microsecond)
			if err := svc.repo.UpdateSkillFields(legacy.ID, map[string]any{"description": "edited while repairing", "showcase_media_json": `[{"type":"image","showcaseUrl":"https://example.com/kept.png"}]`, "admin_info_edited_at": stamp}); err != nil {
				t.Fatal(err)
			}
			if err := svc.syncSkillPackageMetadata(stale, version, files); err != nil {
				t.Fatal(err)
			}
			repaired, _ := svc.repo.Skill(legacy.ID)
			if repaired.Description != "edited while repairing" || !strings.Contains(repaired.ShowcaseMediaJSON, "kept.png") || repaired.AdminInfoEditedAt == nil || repaired.FileCount != len(files) {
				t.Fatalf("metadata repair overwrote info: %+v", repaired)
			}
			old := *repaired
			archive, err := archiveFromMarkdown([]byte("# New content\n\nNext"), "", "")
			if err != nil {
				t.Fatal(err)
			}
			if err := svc.addSkillArchiveVersion(repaired, archive, "markdown", "", "", "", "", false, repository.SkillVersionWrite{}); err != nil {
				t.Fatal(err)
			}
			old.FileCount = 0
			err = svc.syncSkillPackageMetadata(&old, version, files)
			requireAppError(t, err, http.StatusConflict, kernel.ReasonSkillVersionConflict)
			latest, _ := svc.repo.Skill(legacy.ID)
			if latest.ContentHash != archive.ContentHash {
				t.Fatal("stale repair reverted the new package")
			}
		})
	}
}

func createEditableSkill(t *testing.T, svc *Service, ownerID string, isPrivate bool) *SkillItem {
	t.Helper()
	item, err := svc.CreateSkill(ownerID, SkillMutationRequest{
		SkillName: "分镜助手", Description: "把剧本拆成镜头", Instruction: "# 分镜助手\n\n把剧本拆成镜头。\n", Tag: "creative", IsPrivate: isPrivate,
	})
	if err != nil {
		t.Fatal(err)
	}
	return item
}

func stringPointer(value string) *string { return &value }

func requireAppError(t *testing.T, err error, status int, reason kernel.ErrorReason) {
	t.Helper()
	var appErr *kernel.AppError
	if !errors.As(err, &appErr) {
		t.Fatalf("error = %v, want AppError status %d", err, status)
	}
	if appErr.Status != status || (reason != "" && appErr.Reason != reason) {
		t.Fatalf("error = %d/%s %q, want %d/%s", appErr.Status, appErr.Reason, appErr.Message, status, reason)
	}
}

func TestEditSkillPackageFilesCreatesNewVersion(t *testing.T) {
	svc, db := newSkillEditTestService(t)
	created := createEditableSkill(t, svc, "owner", false)
	result, err := svc.EditSkillPackageFiles("owner", created.SkillID, SkillPackageEditRequest{
		BaseVersionID: created.VersionID,
		Operations: []SkillPackageFileOperation{
			{Op: SkillFileOperationWrite, Path: "references/camera.md", Content: stringPointer("# 镜头\n")},
			{Op: SkillFileOperationWrite, Path: "scripts/check.py", Content: stringPointer("print('ok')\n")},
			{Op: SkillFileOperationRename, Path: "scripts/check.py", To: "scripts/verify.py"},
			{Op: SkillFileOperationWrite, Path: "SKILL.md", Content: stringPointer("# 分镜助手\n\n第二版正文。\n")},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !result.Changed || result.Skill.VersionID == created.VersionID {
		t.Fatalf("expected a new version, got %#v", result.Skill)
	}
	paths := make([]string, 0, len(result.Files))
	for _, file := range result.Files {
		paths = append(paths, file.Path)
	}
	if strings.Join(paths, ",") != "SKILL.md,references/camera.md,scripts/verify.py" {
		t.Fatalf("files = %v", paths)
	}
	if result.Skill.Instruction != "# 分镜助手\n\n第二版正文。\n" {
		t.Fatalf("instruction not synced from SKILL.md: %q", result.Skill.Instruction)
	}
	if result.Skill.SourceType != "zip" || result.Skill.FileCount != 3 {
		t.Fatalf("multi-file markdown skill should become a package: %#v", result.Skill)
	}
	assertSkillVersionCount(t, db, created.SkillID, 2)
	version, err := svc.repo.SkillVersion(result.Skill.VersionID)
	if err != nil {
		t.Fatal(err)
	}
	body, err := svc.readSkillArchiveEntry(version, "scripts/verify.py")
	if err != nil || string(body) != "print('ok')\n" {
		t.Fatalf("renamed file content = %q, %v", body, err)
	}
	// 重新读取快照会完整校验 ZIP、文件清单与技能行元数据。
	if _, err := svc.SkillPackageFiles("owner", created.SkillID); err != nil {
		t.Fatalf("new version snapshot is inconsistent: %v", err)
	}

	deleted, err := svc.EditSkillPackageFiles("owner", created.SkillID, SkillPackageEditRequest{
		BaseVersionID: result.Skill.VersionID,
		Operations:    []SkillPackageFileOperation{{Op: SkillFileOperationDelete, Path: "references/camera.md"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(deleted.Files) != 2 {
		t.Fatalf("delete did not remove file: %#v", deleted.Files)
	}
}

func TestEditSkillPackageFilesNoopKeepsVersion(t *testing.T) {
	svc, db := newSkillEditTestService(t)
	created := createEditableSkill(t, svc, "owner", false)
	result, err := svc.EditSkillPackageFiles("owner", created.SkillID, SkillPackageEditRequest{
		BaseVersionID: created.VersionID,
		Operations:    []SkillPackageFileOperation{{Op: SkillFileOperationWrite, Path: "SKILL.md", Content: stringPointer(created.Instruction)}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Changed || result.Skill.VersionID != created.VersionID {
		t.Fatalf("no-op save must not create a version: %#v", result)
	}
	assertSkillVersionCount(t, db, created.SkillID, 1)
}

func TestEditSkillPackageFilesRequiresOwner(t *testing.T) {
	svc, _ := newSkillEditTestService(t)
	public := createEditableSkill(t, svc, "owner", false)
	private := createEditableSkill(t, svc, "owner", true)
	request := func(skill *SkillItem) SkillPackageEditRequest {
		return SkillPackageEditRequest{BaseVersionID: skill.VersionID, Operations: []SkillPackageFileOperation{{Op: SkillFileOperationWrite, Path: "notes.md", Content: stringPointer("x")}}}
	}
	_, err := svc.EditSkillPackageFiles("intruder", public.SkillID, request(public))
	requireAppError(t, err, http.StatusForbidden, kernel.ReasonForbidden)
	_, err = svc.EditSkillPackageFiles("intruder", private.SkillID, request(private))
	requireAppError(t, err, http.StatusForbidden, kernel.ReasonForbidden)
}

func TestEditSkillPackageFilesRejectsGitHubSkill(t *testing.T) {
	svc, db := newSkillEditTestService(t)
	created := createEditableSkill(t, svc, "owner", false)
	if err := db.Model(&model.Skill{}).Where("id = ?", created.SkillID).Update("source_type", "github").Error; err != nil {
		t.Fatal(err)
	}
	_, err := svc.EditSkillPackageFiles("owner", created.SkillID, SkillPackageEditRequest{
		BaseVersionID: created.VersionID,
		Operations:    []SkillPackageFileOperation{{Op: SkillFileOperationWrite, Path: "notes.md", Content: stringPointer("x")}},
	})
	requireAppError(t, err, http.StatusConflict, kernel.ReasonFailedPrecondition)
}

func TestEditSkillPackageFilesRejectsStaleBaseVersion(t *testing.T) {
	svc, db := newSkillEditTestService(t)
	created := createEditableSkill(t, svc, "owner", false)
	write := func(base string, content string) (*SkillPackageEditResult, error) {
		return svc.EditSkillPackageFiles("owner", created.SkillID, SkillPackageEditRequest{
			BaseVersionID: base,
			Operations:    []SkillPackageFileOperation{{Op: SkillFileOperationWrite, Path: "notes.md", Content: stringPointer(content)}},
		})
	}
	first, err := write(created.VersionID, "first")
	if err != nil {
		t.Fatal(err)
	}
	_, err = write(created.VersionID, "second")
	requireAppError(t, err, http.StatusConflict, kernel.ReasonSkillVersionConflict)
	var appErr *kernel.AppError
	errors.As(err, &appErr)
	if appErr.Details["currentVersionId"] != first.Skill.VersionID {
		t.Fatalf("conflict details = %#v", appErr.Details)
	}
	_, err = write("", "third")
	requireAppError(t, err, http.StatusConflict, kernel.ReasonSkillVersionConflict)
	assertSkillVersionCount(t, db, created.SkillID, 2)
}

func TestAddSkillVersionIfCurrentIsOptimistic(t *testing.T) {
	svc, db := newSkillEditTestService(t)
	created := createEditableSkill(t, svc, "owner", false)
	skill, err := svc.repo.Skill(created.SkillID)
	if err != nil {
		t.Fatal(err)
	}
	archive, err := archiveFromMarkdown([]byte("# 分镜助手\n\n并发写入\n"), "", "")
	if err != nil {
		t.Fatal(err)
	}
	// 模拟两个请求都通过了前置检查：第二个请求在事务内必须因版本已前进而放弃写入。
	if err := svc.addSkillArchiveVersion(skill, archive, "markdown", "", "", "", "", false, repository.SkillVersionWrite{}); err != nil {
		t.Fatal(err)
	}
	stale, err := svc.repo.Skill(created.SkillID)
	if err != nil {
		t.Fatal(err)
	}
	stale.CurrentVersionID = created.VersionID
	err = svc.addSkillArchiveVersion(stale, archive, "markdown", "", "", "", "", false, repository.SkillVersionWrite{})
	requireAppError(t, err, http.StatusConflict, kernel.ReasonSkillVersionConflict)
	assertSkillVersionCount(t, db, created.SkillID, 2)
}

func TestEditSkillPackageFilesValidatesPathsAndContent(t *testing.T) {
	svc, _ := newSkillEditTestService(t)
	created := createEditableSkill(t, svc, "owner", false)
	seed, err := svc.EditSkillPackageFiles("owner", created.SkillID, SkillPackageEditRequest{
		BaseVersionID: created.VersionID,
		Operations:    []SkillPackageFileOperation{{Op: SkillFileOperationWrite, Path: "references/a.md", Content: stringPointer("a")}},
	})
	if err != nil {
		t.Fatal(err)
	}
	text := stringPointer("x")
	cases := map[string]SkillPackageFileOperation{
		"traversal":         {Op: SkillFileOperationWrite, Path: "../escape.md", Content: text},
		"inner traversal":   {Op: SkillFileOperationWrite, Path: "a/../../b.md", Content: text},
		"absolute":          {Op: SkillFileOperationWrite, Path: "/etc/passwd", Content: text},
		"not normalized":    {Op: SkillFileOperationWrite, Path: "a//b.md", Content: text},
		"dot segment":       {Op: SkillFileOperationWrite, Path: "./a.md", Content: text},
		"backslash":         {Op: SkillFileOperationWrite, Path: "a\\b.md", Content: text},
		"git dir":           {Op: SkillFileOperationWrite, Path: ".git/config", Content: text},
		"too deep":          {Op: SkillFileOperationWrite, Path: "1/2/3/4/5/6/7/8/9.md", Content: text},
		"padded segment":    {Op: SkillFileOperationWrite, Path: "a /b.md", Content: text},
		"control char":      {Op: SkillFileOperationWrite, Path: "a\tb.md", Content: text},
		"macos metadata":    {Op: SkillFileOperationWrite, Path: "__MACOSX/a.md", Content: text},
		"missing content":   {Op: SkillFileOperationWrite, Path: "a.md"},
		"oversize text":     {Op: SkillFileOperationWrite, Path: "big.md", Content: stringPointer(strings.Repeat("a", maxSkillPreviewBytes+1))},
		"binary type":       {Op: SkillFileOperationWrite, Path: "cover.png", Content: text},
		"file over folder":  {Op: SkillFileOperationWrite, Path: "references", Content: text},
		"folder over file":  {Op: SkillFileOperationWrite, Path: "references/a.md/b.md", Content: text},
		"delete entry":      {Op: SkillFileOperationDelete, Path: "SKILL.md"},
		"delete missing":    {Op: SkillFileOperationDelete, Path: "missing.md"},
		"rename entry":      {Op: SkillFileOperationRename, Path: "SKILL.md", To: "README.md"},
		"rename onto entry": {Op: SkillFileOperationRename, Path: "references/a.md", To: "SKILL.md"},
		"rename collision":  {Op: SkillFileOperationRename, Path: "references/a.md", To: "SKILL.md/x.md"},
		"unknown op":        {Op: "chmod", Path: "references/a.md"},
	}
	for name, operation := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := svc.EditSkillPackageFiles("owner", created.SkillID, SkillPackageEditRequest{BaseVersionID: seed.Skill.VersionID, Operations: []SkillPackageFileOperation{operation}})
			requireAppError(t, err, http.StatusBadRequest, kernel.ReasonInvalidArgument)
		})
	}
	_, err = svc.EditSkillPackageFiles("owner", created.SkillID, SkillPackageEditRequest{BaseVersionID: seed.Skill.VersionID})
	requireAppError(t, err, http.StatusBadRequest, kernel.ReasonInvalidArgument)
	tooMany := make([]SkillPackageFileOperation, maxSkillEditOperations+1)
	_, err = svc.EditSkillPackageFiles("owner", created.SkillID, SkillPackageEditRequest{BaseVersionID: seed.Skill.VersionID, Operations: tooMany})
	requireAppError(t, err, http.StatusBadRequest, kernel.ReasonInvalidArgument)
}
