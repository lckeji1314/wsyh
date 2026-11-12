package app

import (
	"archive/zip"
	"bytes"
	"errors"
	"io"
	"mime/multipart"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/workbench"
)

func TestEcommerceSkillSourcesRequireInstallationAndPreserveExactExcerpt(t *testing.T) {
	svc, _ := knowledgeTestService(t)
	svc.dataDir = t.TempDir()
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)
	for name, body := range map[string]string{
		"repo/SKILL.md":             "# 商品摄影\n保留商品身份。",
		"repo/references/detail.md": "第一条：强调材质。\n第二条：使用柔和侧光。",
		"outside.txt":               "不属于所选技能目录",
	} {
		entry, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := svc.InstallEcommerceSkillUpload(admin, ecommerceTestUpload(t, "photo.zip", archive.String())); err != nil {
		t.Fatal(err)
	}
	installed, err := svc.ecommerceInstalledSkills()
	if err != nil || len(installed) != 1 {
		t.Fatal(installed, err)
	}
	id := installed[0].ID
	file, err := svc.AdminEcommerceSkillFile(admin, id, "references/detail.md")
	if err != nil {
		t.Fatal(err)
	}
	ref := model.SkillSourceRef{Source: "ecommerce", SkillID: id, Path: file.File.Path, FileSHA256: file.File.SHA256, Excerpt: "第二条：使用柔和侧光。"}
	assertReason := func(err error, reason string) {
		t.Helper()
		var appErr *AppError
		if !errors.As(err, &appErr) || string(appErr.Reason) != reason {
			t.Fatalf("error = %v, want %s", err, reason)
		}
	}
	_, err = svc.ResolveSkillSourceRefs("user", []model.SkillSourceRef{ref})
	assertReason(err, "skill_not_installed")
	for i := 0; i < 2; i++ {
		if _, err := svc.AddEcommerceSkill("user", id); err != nil {
			t.Fatal(err)
		}
	}
	added, err := svc.repo.UserEcommerceSkills("user")
	if err != nil || len(added) != 1 {
		t.Fatal(added, err)
	}
	files, err := svc.EcommerceSkillFiles("user", id)
	if err != nil || len(files) != 2 {
		t.Fatal(files, err)
	}
	if _, err := svc.EcommerceSkillFile("user", id, "../outside.txt"); err == nil {
		t.Fatal("traversal accepted")
	}
	if _, err := svc.EcommerceSkillFile("user", id, "outside.txt"); err == nil {
		t.Fatal("outside package file accepted")
	}
	context, err := svc.ResolveSkillSourceRefs("user", []model.SkillSourceRef{ref})
	if err != nil || !strings.Contains(context, ref.Excerpt) || strings.Contains(context, "强调材质") {
		t.Fatal(context, err)
	}
	_, err = svc.ResolveSkillSourceRefs("another-user", []model.SkillSourceRef{ref})
	assertReason(err, "skill_not_installed")
	changed := ref
	changed.Excerpt = "未出现在原文件中的内容"
	_, err = svc.ResolveSkillSourceRefs("user", []model.SkillSourceRef{changed})
	assertReason(err, "skill_source_changed")
	changed = ref
	changed.FileSHA256 = strings.Repeat("0", 64)
	_, err = svc.ResolveSkillSourceRefs("user", []model.SkillSourceRef{changed})
	assertReason(err, "skill_source_changed")
	for _, kind := range []string{"image", "video"} {
		presets := []workbench.ToolPresetInput{{PresetInput: workbench.PresetInput{Name: "默认", PromptTemplate: "商品摄影", Enabled: true, SkillRefs: []model.SkillSourceRef{ref}}}}
		tool, err := svc.CreateWorkbenchTool(admin, WorkbenchToolInput{Kind: kind, CategoryID: "ecommerce", Name: kind, Enabled: true, SkillRefs: []model.SkillSourceRef{ref}, Presets: &presets})
		if err != nil || len(tool.SkillRefs) != 1 || len(tool.Presets) != 1 || len(tool.Presets[0].SkillRefs) != 1 {
			t.Fatalf("%s tool = %#v, error = %v", kind, tool, err)
		}
	}
	if err := svc.SetEcommerceManagedSkillEnabled(admin, id, false); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResolveSkillSourceRefs("user", []model.SkillSourceRef{ref}); err == nil {
		t.Fatal("disabled skill resolved")
	}
}

func TestEcommerceSkillSourcesLibraryPermissions(t *testing.T) {
	svc, _ := knowledgeTestService(t)
	svc.dataDir = t.TempDir()
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	skill, err := svc.CreateSkill("owner", SkillMutationRequest{SkillName: "私人摄影", Description: "私人约束", Instruction: "# 私人摄影\n仅使用真实商品。", Tag: "others", IsPrivate: true})
	if err != nil {
		t.Fatal(err)
	}
	file, err := svc.SkillPackageFile("owner", skill.SkillID, "SKILL.md")
	if err != nil {
		t.Fatal(err)
	}
	ref := model.SkillSourceRef{Source: "library", SkillID: skill.SkillID, Path: "SKILL.md", FileSHA256: file.File.SHA256}
	if _, err := svc.ResolveSkillSourceRefs("owner", []model.SkillSourceRef{ref}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResolveSkillSourceRefs("other", []model.SkillSourceRef{ref}); err == nil {
		t.Fatal("foreign private skill accepted")
	}
	if err := svc.validateAdminSkillSourceRefs(admin, []model.SkillSourceRef{ref}); err == nil {
		t.Fatal("public tool accepted private skill")
	}
	if _, err := svc.UpdateSkill("owner", skill.SkillID, SkillMutationRequest{SkillName: "公开摄影", Description: "公开约束", Instruction: file.Content, Tag: "others"}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResolveSkillSourceRefs("other", []model.SkillSourceRef{ref}); err == nil {
		t.Fatal("uninstalled public skill accepted")
	}
	if _, err := svc.SetSkillAdded("other", skill.SkillID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResolveSkillSourceRefs("other", []model.SkillSourceRef{ref}); err != nil {
		t.Fatal(err)
	}
	if err := svc.validateAdminSkillSourceRefs(admin, []model.SkillSourceRef{ref}); err != nil {
		t.Fatal(err)
	}
}

type ecommerceSparseZipWriter struct{ file *os.File }

func (w ecommerceSparseZipWriter) Write(p []byte) (int, error) {
	if len(p) > 0 && bytes.Count(p, []byte{0}) == len(p) {
		_, err := w.file.Seek(int64(len(p)), io.SeekCurrent)
		return len(p), err
	}
	return w.file.Write(p)
}

type ecommerceZeroReader struct{}

func (ecommerceZeroReader) Read(p []byte) (int, error) { clear(p); return len(p), nil }

func TestEcommerceSkillAcceptsActualPackageAbove500MB(t *testing.T) {
	svc := &Service{dataDir: t.TempDir()}
	file, err := os.Create(filepath.Join(t.TempDir(), "large.zip"))
	if err != nil {
		t.Fatal(err)
	}
	writer := zip.NewWriter(ecommerceSparseZipWriter{file})
	manifest, err := writer.Create("SKILL.md")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = manifest.Write([]byte("---\nname: 大包技能\ndescription: 电商摄影\n---\n按产品证据策划。"))
	attachment, err := writer.CreateHeader(&zip.FileHeader{Name: "assets/large.bin", Method: zip.Store})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.CopyN(attachment, ecommerceZeroReader{}, 501<<20); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	stat, err := file.Stat()
	if err != nil {
		t.Fatal(err)
	}
	if stat.Size() <= 500<<20 {
		t.Fatal("fixture is not above 500MB")
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	item, err := svc.installEcommerceReader(file, "large.zip", "")
	_ = file.Close()
	if err != nil {
		t.Fatal(err)
	}
	if item.Name != "大包技能" {
		t.Fatal(item.Name)
	}
}

func ecommerceTestUpload(t *testing.T, name, body string) *multipart.FileHeader {
	t.Helper()
	var data bytes.Buffer
	w := multipart.NewWriter(&data)
	f, err := w.CreateFormFile("file", name)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.Write([]byte(body))
	_ = w.Close()
	req := httptest.NewRequest("POST", "/", &data)
	req.Header.Set("Content-Type", w.FormDataContentType())
	if err := req.ParseMultipartForm(1 << 20); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = req.MultipartForm.RemoveAll() })
	return req.MultipartForm.File["file"][0]
}

func TestEcommerceInstalledSkillPermissionsRoutingRenameAndSwitch(t *testing.T) {
	svc, _ := knowledgeTestService(t)
	svc.dataDir = t.TempDir()
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	user := &model.User{ID: "user", Role: model.UserRoleUser, Status: model.UserStatusActive}
	upload := ecommerceTestUpload(t, "coffee.md", "---\nname: 咖啡策划\ndescription: 咖啡产品场景与咖啡详情设计\n---\n依据咖啡产品证据安排细节，不虚构卖点。")
	if err := svc.InstallEcommerceSkillUpload(user, upload); err == nil {
		t.Fatal("non-admin installed")
	}
	if err := svc.InstallEcommerceSkillUpload(admin, upload); err != nil {
		t.Fatal(err)
	}
	installed, err := svc.ecommerceInstalledSkills()
	if err != nil || len(installed) != 1 {
		t.Fatal(installed, err)
	}
	id := installed[0].ID
	list, err := svc.EcommerceManagedSkills(admin)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, item := range list {
		if item.ID == id {
			found = item.Enabled
		}
	}
	if !found {
		t.Fatal("not enabled by default")
	}
	draft := EcommerceDraft{ProductName: "咖啡", Category: "咖啡", ImageType: "detail", Platform: "taobao"}
	block, calls, err := svc.ecommerceManagedSkillBlock(draft, nil)
	if err != nil {
		t.Fatal(err)
	}
	found = false
	for _, call := range calls {
		found = found || call.ID == id
	}
	if !found || !strings.Contains(block, "不虚构卖点") {
		t.Fatal("installed method not selected", calls)
	}
	if err := svc.RenameEcommerceSkill(user, id, "新名称"); err == nil {
		t.Fatal("non-admin renamed")
	}
	if err := svc.RenameEcommerceSkill(admin, id, "我的咖啡摄影"); err != nil {
		t.Fatal(err)
	}
	// Simulate an upstream replacement through the same optimistic update path.
	if err := svc.updateEcommerceInstalledSkill(id, func(item *ecommerceInstalledSkill) {
		item.Name = "upstream name"
		item.Instructions = "更新后的咖啡方法"
		item.Version = "v2"
	}); err != nil {
		t.Fatal(err)
	}
	installed, _ = svc.ecommerceInstalledSkills()
	if installed[0].Name != "我的咖啡摄影" || installed[0].Version != "v2" {
		t.Fatal("update lost custom name", installed)
	}
	if err := svc.SetEcommerceManagedSkillEnabled(admin, id, false); err != nil {
		t.Fatal(err)
	}
	if err := svc.InstallEcommerceSkillUpload(admin, upload); err != nil {
		t.Fatal(err)
	}
	installed, err = svc.ecommerceInstalledSkills()
	if err != nil || len(installed) != 1 || installed[0].ID != id || installed[0].Name != "我的咖啡摄影" {
		t.Fatal("reinstall lost identity or alias", installed, err)
	}
	_, calls, err = svc.ecommerceManagedSkillBlock(draft, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, call := range calls {
		if call.ID == id {
			t.Fatal("disabled method selected")
		}
	}
	big := *upload
	big.Size = EcommerceSkillMaxBytes + 1
	if err := svc.InstallEcommerceSkillUpload(admin, &big); err == nil || !strings.Contains(err.Error(), "文件太大") {
		t.Fatal("missing size error", err)
	}
}

func TestEcommerceSkillArchiveReferencesAndPathLimits(t *testing.T) {
	makeZip := func(entries map[string]string) string {
		t.Helper()
		filename := filepath.Join(t.TempDir(), "skill.zip")
		file, err := os.Create(filename)
		if err != nil {
			t.Fatal(err)
		}
		writer := zip.NewWriter(file)
		for name, body := range entries {
			f, err := writer.Create(name)
			if err != nil {
				t.Fatal(err)
			}
			_, _ = f.Write([]byte(body))
		}
		_ = writer.Close()
		_ = file.Close()
		return filename
	}
	filename := makeZip(map[string]string{"repo/SKILL.md": "# 摄影\n[方法](references/method.md)", "repo/references/method.md": "引用摄影规则", "repo/assets/photo.bin": "binary"})
	body, _, err := readEcommerceSkillPackage(filename, "")
	if err != nil || !strings.Contains(string(body), "引用摄影规则") {
		t.Fatal(string(body), err)
	}
	for _, entries := range []map[string]string{
		{"SKILL.md": "safe", "../escape": "bad"},
		{"SKILL.md": "[missing](missing.md)"},
		{"one/SKILL.md": "one", "two/SKILL.md": "two"},
		{"SKILL.md": strings.Repeat("a", 32001)},
	} {
		if _, _, err := readEcommerceSkillPackage(makeZip(entries), ""); err == nil {
			t.Fatal("invalid package accepted", entries)
		}
	}
	if EcommerceSkillMaxBytes <= 500<<20 {
		t.Fatal("ecommerce upload still limited to 500MB")
	}
}
