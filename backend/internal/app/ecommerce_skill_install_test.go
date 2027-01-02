package app

import (
	"archive/zip"
	"bytes"
	"context"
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
	const bodyMarker = "依据咖啡产品证据安排细节"
	block := chooseEcommerceTestMethods(t, svc, draft, installed[0].Name)
	if !strings.Contains(block, bodyMarker) || strings.Contains(block, "跨屏沿用字体") {
		t.Fatal("expected just the installed method")
	}
	block, _ = svc.selectEcommerceAgentMethods(t.Context(), draft, "咖啡细节", func(_ context.Context, prompt string) (string, error) {
		if !strings.Contains(prompt, "咖啡产品场景与咖啡详情设计") || strings.Contains(prompt, bodyMarker) {
			t.Fatal("selection must use the installed description without its instructions")
		}
		return `{"choices":[]}`, nil
	})
	if block != "" {
		t.Fatal("installed method bypassed an empty selection")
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
	block, _ = svc.selectEcommerceAgentMethods(t.Context(), draft, "咖啡细节", func(_ context.Context, prompt string) (string, error) {
		if strings.Contains(prompt, "我的咖啡摄影") || strings.Contains(prompt, "咖啡产品场景与咖啡详情设计") {
			t.Fatal("disabled method sent to selector")
		}
		return `{"choices":[1]}`, nil
	})
	if strings.Contains(block, bodyMarker) {
		t.Fatal("disabled method selected")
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

func TestEcommerceScriptManifestReviewedUpdate(t *testing.T) {
	svc, _ := knowledgeTestService(t)
	svc.dataDir = t.TempDir()
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin, Status: model.UserStatusActive}
	current := ecommerceInstalledSkill{
		ManagedSkill: ecommerceskills.ManagedSkill{ID: "installed-review", Name: "商品校验", ContentHash: "previous", Instructions: "原方法"},
		InstalledBy:  admin.ID, AutoUpdate: true,
	}
	if err := svc.saveEcommerceInstalledSkill(current); err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	writer := zip.NewWriter(&buf)
	for name, body := range map[string]string{
		"SKILL.md":              "新方法",
		"scripts/manifest.json": `{"protocol":"1","scripts":[{"path":"scripts/check.py","type":"check","title":"校验"}]}`,
		"scripts/check.py":      "source_never_used_as_instructions",
	} {
		f, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = io.WriteString(f, body); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	updated, err := svc.installEcommerceReader(&buf, "updated.zip", "")
	if err != nil {
		t.Fatal(err)
	}
	updated.SourceCommit = strings.Repeat("b", 40)
	if err = svc.stageEcommerceInstalledCandidate(t.Context(), current, updated); err != nil {
		t.Fatal(err)
	}
	pending, err := svc.repo.PendingSkillUpdateCandidates(current.ID, model.SkillUpdateSourceEcommerceInstalled)
	if err != nil || len(pending) != 1 || pending[0].FileCount != 3 || strings.Contains(pending[0].PayloadJSON, "source_never_used_as_instructions") {
		t.Fatalf("invalid update summary or script leaked to candidate: %v", err)
	}
	find := func() EcommerceManagedSkill {
		t.Helper()
		items, err := svc.EcommerceManagedSkills(admin)
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range items {
			if item.ID == current.ID {
				return item
			}
		}
		t.Fatal("skill missing from admin list")
		return EcommerceManagedSkill{}
	}
	if before := find(); before.ScriptManifest != nil || before.Instructions != "原方法" {
		t.Fatal("pending manifest visible before approval")
	}
	if _, err = svc.AdminApproveSkillUpdate(admin, pending[0].ID, AdminSkillUpdateReviewRequest{}); err != nil {
		t.Fatal(err)
	}
	after := find()
	if after.ScriptManifest == nil || len(after.ScriptManifest.Scripts) != 1 || after.ScriptManifest.Scripts[0].Type != "check" ||
		!strings.Contains(after.Instructions, "新方法") || strings.Contains(after.Instructions, "source_never_used_as_instructions") {
		t.Fatal("reviewed manifest or planning text does not match archive")
	}
}

func TestEcommerceScriptApprovalAndExecutionSource(t *testing.T) {
	s, admin := skillGovernanceFixture(t)
	const manifest = `{"protocol":"1","scripts":[
		{"path":"scripts/check.py","title":"商品策划检查","type":"product_check","stages":["ecommerce_plan"],"when":"主图有规格文案时","readPackageFiles":["references/limits.txt"]},
		{"path":"scripts/optional.py","title":"未引用","type":"optional"},
		{"path":"scripts/remake.py","title":"仅复刻","type":"remake","stages":["remake_analysis"]},
		{"path":"scripts/video.py","title":"外部依赖","type":"video","requires":["ffmpeg"]}]}`
	const source = "print('private_program')"
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for name, body := range map[string]string{
		"SKILL.md":              "# 商品策划\n有规格时检查 scripts/check.py。视频使用 video.py，复刻使用 remake.py。",
		"scripts/manifest.json": manifest,
		"scripts/check.py":      source, "scripts/optional.py": "pass", "scripts/remake.py": "pass", "scripts/video.py": "pass",
		"references/limits.txt": "禁止夸大", "assets/other.txt": "不在授权清单",
	} {
		f, err := w.Create("bundle/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(f, body); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := s.InstallEcommerceSkillUpload(admin, ecommerceTestUpload(t, "review.zip", buf.String())); err != nil {
		t.Fatal(err)
	}
	items, err := s.ecommerceInstalledSkills()
	if err != nil || len(items) != 1 {
		t.Fatalf("installed skills: %d, %v", len(items), err)
	}
	item := items[0]
	id := item.ID
	list, err := s.AdminSkillScriptList(admin, AdminSkillScriptListRequest{SkillID: id})
	if err != nil || len(list.Items) != 4 || list.PendingCount != 4 {
		t.Fatalf("admin script list: %+v, %v", list, err)
	}
	row := list.Items[0]
	if row.Source != "ecommerce" || row.SkillID != id || row.Type != "product_check" || row.When != "主图有规格文案时" ||
		len(row.Stages) != 1 || row.Stages[0] != "ecommerce_plan" || row.VersionID == item.Version || row.Executable {
		t.Fatalf("unexpected draft: %+v", row)
	}
	approve := func(row AdminSkillScriptItem, decision string) error {
		t.Helper()
		_, err := s.AdminSkillScriptReview(admin, AdminSkillScriptReviewRequest{
			SkillID: row.SkillID, VersionID: row.VersionID, Path: row.Path, SHA256: row.SHA256, Decision: decision,
		})
		return err
	}
	for _, ineligible := range list.Items[1:] {
		if err := approve(ineligible, "approve"); err == nil {
			t.Errorf("approved ineligible script %s", ineligible.Type)
		}
	}
	noAccess := func() {
		t.Helper()
		if _, options := s.ecommerceScriptOptions(t.Context(), id); len(options) != 0 {
			t.Errorf("script still selectable: %+v", options)
		}
		if src, _, err := s.ecommerceScriptSource(t.Context(), id, row.VersionID, row.Type); err == nil || src != nil {
			t.Fatal("inactive script was readable")
		}
	}
	noAccess()
	if err := approve(row, "approve"); err == nil {
		t.Fatal("script approval must stay paused")
	}
	// 模拟暂停前已审核的旧记录。后台仍能查看归档，但不能导出执行许可。
	historical := &model.SkillScriptApproval{
		ID: newID(), SkillID: id, VersionID: row.VersionID, Path: row.Path, SHA256: row.SHA256,
		ManifestSHA256: row.ManifestSHA256, Status: model.SkillScriptApprovalApproved, ReviewedBy: admin.ID,
	}
	if err := s.repo.UpsertSkillScriptApproval(historical); err != nil {
		t.Fatal(err)
	}
	list, err = s.AdminSkillScriptList(admin, AdminSkillScriptListRequest{SkillID: id})
	if err != nil || list.ApprovedCount != 1 || len(list.Items) == 0 || list.Items[0].Executable || list.FeatureEnabled || list.SandboxEnabled {
		t.Fatalf("historical approval re-enabled execution: %v", err)
	}
	version, options := s.ecommerceScriptOptions(t.Context(), id, item.ManagedSkill)
	if len(options) != 1 || options[0].Type != row.Type || version != row.VersionID {
		t.Fatalf("missing approved option: %s %+v", version, options)
	}
	stale := item.ManagedSkill
	stale.Instructions += "另一个版本"
	if _, options := s.ecommerceScriptOptions(t.Context(), id, stale); len(options) != 0 {
		t.Fatal("selection for another document was accepted")
	}
	src, hash, err := s.ecommerceScriptSource(t.Context(), id, version, row.Type)
	if err != nil || hash != row.ManifestSHA256 || src.Source != source || src.SHA256 != row.SHA256 ||
		src.SkillID != id || src.VersionID != version || len(src.Resources) != 1 || src.Resources[0].Content != "禁止夸大" {
		t.Fatalf("incorrect source or resource binding: %v", err)
	}
	const imageID = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
	if policy, err := s.AdminSkillScriptExecutorManifest(admin, imageID); err == nil || policy != nil {
		t.Fatal("paused script returned a host policy")
	}
	if result, err := s.AdminSkillScriptSyncCheck(t.Context(), admin, imageID); err == nil || result != nil {
		t.Fatal("paused script requested worker sync")
	}
	if err := s.SetEcommerceManagedSkillEnabled(admin, id, false); err != nil {
		t.Fatal(err)
	}
	noAccess()
	if _, err := s.AdminSkillScriptExecutorManifest(admin, imageID); err == nil {
		t.Fatal("disabled script in host policy")
	}
	if err := s.SetEcommerceManagedSkillEnabled(admin, id, true); err != nil {
		t.Fatal(err)
	}
	historical.Status = model.SkillScriptApprovalRejected
	if err := s.repo.UpsertSkillScriptApproval(historical); err != nil {
		t.Fatal(err)
	}
	noAccess()
	historical.Status = model.SkillScriptApprovalApproved
	if err := s.repo.UpsertSkillScriptApproval(historical); err != nil {
		t.Fatal(err)
	}
	// 仅附加一个字节，清单和 Python 内容都未变，整包摘要仍应失配。
	file := filepath.Join(s.dataDir, "ecommerce-skill-packages", item.PackageKey)
	if err := os.WriteFile(file, append(buf.Bytes(), 0), 0600); err != nil {
		t.Fatal(err)
	}
	noAccess()
	if err := os.WriteFile(file, buf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.updateEcommerceInstalledSkill(id, func(item *ecommerceInstalledSkill) { item.StorageRevision = newID() }); err != nil {
		t.Fatal(err)
	}
	noAccess()
	if err := approve(row, "approve"); err == nil {
		t.Fatal("old approval survived a revision change")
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
	pkg, err := readEcommerceSkillPackage(filename, "")
	if err != nil || !strings.Contains(pkg.instructions, "引用摄影规则") || pkg.scriptManifest != nil {
		t.Fatal(pkg, err)
	}
	const manifestJSON = `{"protocol":"1","scripts":[{"path":"scripts/check.py","type":"check","title":"图片校验","requires":[],"readPackageFiles":["references/limits.txt"]}]}`
	source := map[string]string{
		"repo/skill/SKILL.md":              "# 商品图\n[步骤](references/method.md) [脚本注记](scripts/notes.md)",
		"repo/skill/references/method.md":  "引用规则",
		"repo/skill/scripts/manifest.json": manifestJSON,
		"repo/skill/scripts/check.py":      "script_source_marker",
		"repo/skill/scripts/notes.md":      "private_notes_marker",
		"repo/skill/references/limits.txt": "script_resource_marker",
		"repo/other/SKILL.md":              "其他技能",
	}
	pkg, err = readEcommerceSkillPackage(makeZip(source), "skill")
	if err != nil || pkg.scriptManifest == nil || len(pkg.scriptManifest.Scripts) != 1 || pkg.scriptManifest.Scripts[0].Title != "图片校验" || pkg.fileCount != 6 {
		t.Fatalf("selected subdirectory lost script declarations: %#v %v", pkg, err)
	}
	if !strings.Contains(pkg.instructions, "引用规则") || strings.Contains(pkg.instructions, "_marker") || strings.Contains(pkg.instructions, "图片校验") {
		t.Fatalf("wrong planning text: %s", pkg.instructions)
	}
	for _, invalid := range []map[string]string{
		{"scripts/manifest.json": `{"protocol":"0","scripts":[]}`},
		{"scripts/manifest.json": strings.Replace(manifestJSON, `"path"`, `"Path"`, 1), "scripts/check.py": "pass", "references/limits.txt": "valid"},
		{"scripts/manifest.json": manifestJSON, "references/limits.txt": "valid"},
		{"scripts/manifest.json": manifestJSON, "scripts/check.py": "pass"},
		{"scripts/manifest.json": manifestJSON, "scripts/check.py": "pass", "references/limits.txt": strings.Repeat("x", 128<<10+1)},
		{"scripts/manifest.json": manifestJSON, "scripts/check.py": "pass", "references/limits.txt": "\x00"},
		{"scripts/manifest.json": manifestJSON, "scripts/check.py": strings.Repeat("x", 128<<10+1), "references/limits.txt": "valid"},
	} {
		invalid["SKILL.md"] = "方法"
		if _, err := readEcommerceSkillPackage(makeZip(invalid), ""); err == nil {
			t.Fatal("invalid script package accepted")
		}
	}
	// Follow more than twelve files, including a long inline reference and a
	// cycle back to the entry point. Each source must appear exactly once.
	files := map[string]string{"SKILL.md": strings.Repeat("图", 12000) + " `chapter.md`\n[一](section-1.txt)", "chapter.md": strings.Repeat("文", 15000) + "正文结尾\n[一](section-1.txt)"}
	for i := 1; i <= ecommerceskills.MaxPlanningTextFiles-2; i++ {
		files[fmt.Sprintf("section-%d.txt", i)] = fmt.Sprintf("[下一章](section-%d.txt)", i+1)
	}
	last := fmt.Sprintf("section-%d.txt", ecommerceskills.MaxPlanningTextFiles-2)
	files[last] = "手册末章\n[入口](SKILL.md)"
	pkg, err = readEcommerceSkillPackage(makeZip(files), "")
	if err != nil || pkg.entry != files["SKILL.md"] || strings.Count(pkg.instructions, "文件 ") != ecommerceskills.MaxPlanningTextFiles || !strings.Contains(pkg.instructions, "正文结尾") || !strings.Contains(pkg.instructions, "手册末章") {
		t.Fatalf("incomplete referenced text: %v", err)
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
		if _, err := readEcommerceSkillPackage(makeZip(entries), ""); err == nil {
			t.Fatalf("invalid package accepted (case %d)", index)
		}
	}
	if EcommerceSkillMaxBytes <= 500<<20 {
		t.Fatal("ecommerce upload still limited to 500MB")
	}
}
