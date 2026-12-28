package app

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io"
	"mime/multipart"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"yingce/backend/internal/ecommerceskills"
	"yingce/backend/internal/model"
)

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

func TestEcommerceSkillLargeMarkdownIsStoredInFull(t *testing.T) {
	svc := &Service{dataDir: t.TempDir()}
	text := "---\nname: 商品摄影\ndescription: 长手册\n---\n" + strings.Repeat("商品色彩与光线\n", 4000) + "末尾核对"
	item, err := svc.installEcommerceReader(strings.NewReader(text), "photo.md", "")
	if err != nil || item.Instructions != text || item.Name != "商品摄影" {
		t.Fatalf("large Markdown: got %d of %d bytes, name %q, error %v", len(item.Instructions), len(text), item.Name, err)
	}
	oversized := io.LimitReader(ecommerceZeroReader{}, ecommerceskills.MaxPlanningTextBytes+1)
	if _, err := svc.installEcommerceReader(oversized, "huge.md", ""); err == nil {
		t.Fatal("oversized Markdown accepted")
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
	// Follow more than twelve files, including a long inline reference and a
	// cycle back to the entry point. Each source must appear exactly once.
	files := map[string]string{"SKILL.md": strings.Repeat("图", 12000) + " `chapter.md`\n[一](section-1.txt)", "chapter.md": strings.Repeat("文", 15000) + "正文结尾\n[一](section-1.txt)"}
	for i := 1; i <= ecommerceskills.MaxPlanningTextFiles-2; i++ {
		files[fmt.Sprintf("section-%d.txt", i)] = fmt.Sprintf("[下一章](section-%d.txt)", i+1)
	}
	last := fmt.Sprintf("section-%d.txt", ecommerceskills.MaxPlanningTextFiles-2)
	files[last] = "手册末章\n[入口](SKILL.md)"
	data, manifest, err := readEcommerceSkillPackage(makeZip(files), "")
	if err != nil || manifest != files["SKILL.md"] || bytes.Count(data, []byte("文件 ")) != ecommerceskills.MaxPlanningTextFiles || !bytes.Contains(data, []byte("正文结尾")) || !bytes.Contains(data, []byte("手册末章")) {
		t.Fatalf("incomplete referenced text: %d bytes, %v", len(data), err)
	}
	files[last] += "\n[额外](extra.txt)"
	files["extra.txt"] = "额外章节"
	for index, entries := range []map[string]string{
		files,
		{"SKILL.md": "safe", "../escape": "bad"},
		{"SKILL.md": "[missing](missing.md)"},
		{"one/SKILL.md": "one", "two/SKILL.md": "two"},
		{"SKILL.md": strings.Repeat("a", ecommerceskills.MaxPlanningTextBytes+1)},
		{"SKILL.md": "`large.txt`", "large.txt": strings.Repeat("a", ecommerceskills.MaxPlanningTextBytes)},
		{"SKILL.md": "[资料](bad.txt)", "bad.txt": "\xff"},
	} {
		if _, _, err := readEcommerceSkillPackage(makeZip(entries), ""); err == nil {
			t.Fatalf("invalid package accepted (case %d)", index)
		}
	}
	if EcommerceSkillMaxBytes <= 500<<20 {
		t.Fatal("ecommerce upload still limited to 500MB")
	}
}
