package app

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"mime/multipart"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"yingce/backend/internal/ecommerceskills"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/outbound"
	"yingce/backend/internal/skills"
)

const ecommerceInstalledPrefix = "ecommerce_installed_skill."
const EcommerceSkillMaxBytes int64 = 1 << 30
const ecommerceSkillSyncInterval = 6 * time.Hour

func ecommerceInstalledTerms(text string) []string {
	result := []string{}
	seen := map[string]bool{}
	add := func(term string) {
		if len([]rune(term)) >= 2 && !seen[term] && len(result) < 200 {
			seen[term] = true
			result = append(result, term)
		}
	}
	text = strings.ToLower(text)
	for _, word := range strings.FieldsFunc(text, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsNumber(r) }) {
		runes := []rune(word)
		if len(runes) < 30 {
			add(word)
		}
		for i := 0; i+1 < len(runes); i++ {
			if unicode.Is(unicode.Han, runes[i]) && unicode.Is(unicode.Han, runes[i+1]) {
				add(string(runes[i : i+2]))
			}
		}
	}
	return result
}

type ecommerceInstalledSkill struct {
	ecommerceskills.ManagedSkill
	StorageRevision string                      `json:"storageRevision,omitempty"`
	InstalledBy     string                      `json:"installedBy"`
	CustomName      string                      `json:"customName"`
	AutoUpdate      bool                        `json:"autoUpdate"`
	SourceRef       string                      `json:"sourceRef"`
	Subdir          string                      `json:"subdir"`
	LastCheckedAt   time.Time                   `json:"lastCheckedAt"`
	LastSyncedAt    time.Time                   `json:"lastSyncedAt"`
	SyncError       string                      `json:"syncError"`
	PackageKey      string                      `json:"packageKey"`
	ScriptManifest  *skills.SkillScriptManifest `json:"scriptManifest,omitempty"`
	PackageFiles    int                         `json:"packageFiles,omitempty"`
	PackageBytes    int64                       `json:"packageBytes,omitempty"`
}

func (s *Service) ecommerceInstalledSkills() ([]ecommerceInstalledSkill, error) {
	rows, err := s.repo.SystemSettingsWithPrefix(ecommerceInstalledPrefix, 10000)
	if err != nil {
		return nil, err
	}
	result := make([]ecommerceInstalledSkill, 0, len(rows))
	for _, row := range rows {
		var item ecommerceInstalledSkill
		if err := json.Unmarshal([]byte(row.ValueJSON), &item); err != nil {
			return nil, err
		}
		if item.CustomName != "" {
			item.Name = item.CustomName
		}
		result = append(result, item)
	}
	return result, nil
}

func (s *Service) saveEcommerceInstalledSkill(item ecommerceInstalledSkill) error {
	raw, err := json.Marshal(item)
	if err != nil {
		return err
	}
	return s.repo.SaveSystemSetting(&model.SystemSetting{Key: ecommerceInstalledPrefix + item.ID, ValueJSON: string(raw), UpdatedBy: item.InstalledBy})
}

func (s *Service) updateEcommerceInstalledSkill(id string, change func(*ecommerceInstalledSkill)) error {
	return s.updateEcommerceInstalledSkillChecked(id, func(item *ecommerceInstalledSkill) error {
		change(item)
		return nil
	})
}

// updateEcommerceInstalledSkillChecked 在乐观锁重试中执行变更；change 返回错误时立即中止，不再重试。
func (s *Service) updateEcommerceInstalledSkillChecked(id string, change func(*ecommerceInstalledSkill) error) error {
	for attempt := 0; attempt < 5; attempt++ {
		row, err := s.repo.SystemSettingOptional(ecommerceInstalledPrefix + id)
		if err != nil {
			return err
		}
		if row == nil {
			return BadAuthRequest("用户安装的技能不存在")
		}
		var current ecommerceInstalledSkill
		if err := json.Unmarshal([]byte(row.ValueJSON), &current); err != nil {
			return err
		}
		if err := change(&current); err != nil {
			return err
		}
		raw, err := json.Marshal(current)
		if err != nil {
			return err
		}
		saved, err := s.repo.CompareAndSwapEcommerceSkill(row.Key, row.ValueJSON, string(raw))
		if err != nil {
			return err
		}
		if saved {
			return nil
		}
	}
	return BadAuthRequest("技能正在更新，请稍后重试")
}

func (s *Service) commitEcommerceInstallation(item ecommerceInstalledSkill) error {
	items, err := s.ecommerceInstalledSkills()
	if err != nil {
		return err
	}
	for _, existing := range items {
		same := item.SourceURL != "" && item.SourceURL == existing.SourceURL && item.Subdir == existing.Subdir
		same = same || item.SourceURL == "" && existing.SourceURL == "" && item.SourcePath != "" && item.SourcePath == existing.SourcePath
		if !same {
			continue
		}
		// 同来源再次安装是版本更新，不能用上传覆盖已采用的技能和历史包。
		return s.stageEcommerceInstalledCandidate(context.Background(), existing, item)
	}
	return s.saveEcommerceInstalledSkill(item)
}

type ecommerceSkillArchive struct {
	entry          string
	instructions   string
	scriptManifest *skills.SkillScriptManifest
	scriptFiles    map[string][]byte
	fileCount      int
	totalBytes     int64
}

func readEcommerceSkillPackage(filename, subdir string) (*ecommerceSkillArchive, error) {
	reader, err := zip.OpenReader(filename)
	if err != nil {
		return nil, BadAuthRequest("ZIP 技能包无效")
	}
	defer reader.Close()
	return parseEcommerceSkillPackage(&reader.Reader, subdir)
}

func readEcommerceZipFile(entry *zip.File, limit int, oversized string) ([]byte, error) {
	if entry.UncompressedSize64 > uint64(limit) {
		return nil, BadAuthRequest(oversized)
	}
	f, err := entry.Open()
	if err != nil {
		return nil, BadAuthRequest("无法解压技能包内文件")
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, int64(limit)+1))
	if err != nil {
		return nil, BadAuthRequest("技能包内文件损坏")
	}
	if len(b) > limit {
		return nil, BadAuthRequest(oversized)
	}
	return b, nil
}

func parseEcommerceSkillPackage(reader *zip.Reader, subdir string) (*ecommerceSkillArchive, error) {
	if len(reader.File) > 50000 {
		return nil, BadAuthRequest("技能包文件数量超过 50000")
	}
	var total uint64
	manifests := []string{}
	entries := map[string]*zip.File{}
	for _, entry := range reader.File {
		name := strings.TrimPrefix(strings.ReplaceAll(entry.Name, "\\", "/"), "./")
		if name == "" && entry.Name == "./" && entry.Mode().Type() == fs.ModeDir {
			continue
		}
		if !fs.ValidPath(strings.TrimSuffix(name, "/")) || strings.ContainsAny(name, ":\x00") || (!entry.Mode().IsRegular() && entry.Mode().Type() != fs.ModeDir) {
			return nil, BadAuthRequest("技能包包含不安全路径、软链接或特殊文件")
		}
		if entry.FileInfo().IsDir() {
			continue
		}
		if entries[name] != nil {
			return nil, BadAuthRequest("技能包包含重复路径")
		}
		entries[name] = entry
		if entry.UncompressedSize64 > uint64(EcommerceSkillMaxBytes)-total {
			return nil, BadAuthRequest("文件太大，技能包解压后不能超过 1GB")
		}
		total += entry.UncompressedSize64
		if path.Base(name) == "SKILL.md" && (subdir == "" || strings.HasSuffix(path.Dir(name), "/"+subdir) || path.Dir(name) == subdir) {
			manifests = append(manifests, name)
		}
	}
	if len(manifests) != 1 {
		return nil, BadAuthRequest("请选择仅含一个 SKILL.md 的技能目录；合集请指定子目录")
	}
	root := strings.TrimSuffix(manifests[0], "SKILL.md")
	pkg := &ecommerceSkillArchive{scriptFiles: make(map[string][]byte)}
	files := map[string]bool{}
	for name, entry := range entries {
		rel, inside := strings.CutPrefix(name, root)
		if !inside {
			continue
		}
		pkg.fileCount++
		pkg.totalBytes += int64(entry.UncompressedSize64)
		if strings.HasPrefix(strings.ToLower(rel), "scripts/") {
			continue
		}
		ext := strings.ToLower(path.Ext(rel))
		if ext == ".md" || ext == ".txt" || ext == ".markdown" {
			files[rel] = true
		}
	}
	// 电商 ZIP 允许大型素材。脚本和资源按通用清单限额逐项校验，不进入策划正文。
	manifest, err := skills.ReadSkillScriptManifest(func(name string, limit int) ([]byte, bool, error) {
		entry := entries[root+name]
		if entry == nil {
			return nil, false, nil
		}
		b, err := readEcommerceZipFile(entry, limit, "脚本清单、脚本或声明资源超过大小限制")
		if err == nil {
			pkg.scriptFiles[name] = b
		}
		return b, true, err
	})
	if err != nil {
		return nil, err
	}
	pkg.scriptManifest = manifest
	queue := []string{"SKILL.md"}
	scheduled := map[string]bool{"SKILL.md": true}
	blocks := []string{}
	remaining := ecommerceskills.MaxPlanningTextBytes
	for len(queue) > 0 {
		name := queue[0]
		queue = queue[1:]
		if !files[name] {
			return nil, BadAuthRequest("技能引用缺失或不是策划文本：" + name)
		}
		b, err := readEcommerceZipFile(entries[root+name], remaining, "技能及引用正文合计不能超过 8 MiB")
		if err != nil {
			return nil, err
		}
		if !utf8.Valid(b) {
			return nil, BadAuthRequest("技能文本不是 UTF-8：" + name)
		}
		remaining -= len(b)
		body := string(b)
		if name == "SKILL.md" {
			pkg.entry = body
		}
		blocks = append(blocks, "文件 "+name+"：\n"+body)
		for _, ref := range skillTextReferences(name, body, files) {
			if scheduled[ref] || strings.HasPrefix(strings.ToLower(ref), "scripts/") {
				continue
			}
			if len(scheduled) >= ecommerceskills.MaxPlanningTextFiles {
				return nil, BadAuthRequest("含 SKILL.md 在内最多读取 64 个文本文件")
			}
			scheduled[ref] = true
			queue = append(queue, ref)
		}
	}
	pkg.instructions = strings.Join(blocks, "\n\n")
	return pkg, nil
}

func (s *Service) installEcommerceReader(reader io.Reader, filename, subdir string) (ecommerceInstalledSkill, error) {
	var item ecommerceInstalledSkill
	dir := filepath.Join(s.dataDir, "ecommerce-skill-packages")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return item, err
	}
	f, err := os.CreateTemp(dir, "package-*")
	if err != nil {
		return item, err
	}
	temp := f.Name()
	defer os.Remove(temp)
	hash := sha256.New()
	isZip := strings.EqualFold(filepath.Ext(filename), ".zip")
	limit := EcommerceSkillMaxBytes
	if !isZip {
		limit = ecommerceskills.MaxPlanningTextBytes
	}
	n, err := io.Copy(io.MultiWriter(f, hash), io.LimitReader(reader, limit+1))
	closeErr := f.Close()
	if err != nil {
		return item, err
	}
	if closeErr != nil {
		return item, closeErr
	}
	if n == 0 || n > EcommerceSkillMaxBytes {
		return item, BadAuthRequest("文件太大或为空，电商 Skills 最大支持 1GB")
	}
	var pkg *ecommerceSkillArchive
	if isZip {
		pkg, err = readEcommerceSkillPackage(temp, subdir)
		if err != nil {
			return item, err
		}
	} else {
		if n > limit {
			return item, BadAuthRequest("Markdown 正文不能超过 8 MiB，大型附件请使用 ZIP")
		}
		body, err := os.ReadFile(temp)
		if err != nil {
			return item, err
		}
		text := string(body)
		pkg = &ecommerceSkillArchive{entry: text, instructions: text, fileCount: 1, totalBytes: n}
	}
	if !utf8.ValidString(pkg.instructions) || strings.TrimSpace(pkg.entry) == "" {
		return item, BadAuthRequest("技能正文必须是 UTF-8 文本")
	}
	name := strings.TrimSuffix(filepath.Base(filename), filepath.Ext(filename))
	description := "用户安装的电商策划方法"
	// Accept the common scalar frontmatter without treating it as executable config.
	for line := range strings.Lines(pkg.entry) {
		if strings.HasPrefix(line, "name:") {
			name = strings.Trim(strings.TrimSpace(strings.TrimPrefix(line, "name:")), "\"'")
		}
		if strings.HasPrefix(line, "description:") {
			description = strings.Trim(strings.TrimSpace(strings.TrimPrefix(line, "description:")), "\"'")
		}
	}
	if len([]rune(name)) > 80 || name == "" {
		return item, BadAuthRequest("技能名称必须为 1-80 个字符")
	}
	if len([]rune(description)) > 500 {
		description = string([]rune(description)[:500])
	}
	id := "installed-" + kernel.NewID()
	key := id + filepath.Ext(filename)
	if err := os.Rename(temp, filepath.Join(dir, key)); err != nil {
		return item, err
	}
	now := time.Now().UTC()
	item = ecommerceInstalledSkill{
		ManagedSkill: ecommerceskills.ManagedSkill{ID: id, Name: name, Description: description, Group: "用户安装", Origin: "user-installed", Version: now.Format("20060102.150405"), Instructions: pkg.instructions, ContentHash: hex.EncodeToString(hash.Sum(nil)), Priority: 12, PureProduct: true, Terms: ecommerceInstalledTerms(name + " " + description), Types: []string{}, Categories: []string{}, Platforms: []string{}},
		PackageKey:   key, StorageRevision: kernel.NewID(), LastCheckedAt: now, LastSyncedAt: now,
		ScriptManifest: pkg.scriptManifest, PackageFiles: pkg.fileCount, PackageBytes: pkg.totalBytes,
	}
	return item, nil
}

func (s *Service) InstallEcommerceSkillUpload(actor *model.User, header *multipart.FileHeader) error {
	if err := s.RequireAdmin(actor); err != nil {
		return err
	}
	if header.Size > EcommerceSkillMaxBytes {
		return BadAuthRequest("文件太大，电商 Skills 不能超过 1GB")
	}
	ext := strings.ToLower(filepath.Ext(header.Filename))
	if ext != ".zip" && ext != ".md" && ext != ".markdown" {
		return BadAuthRequest("请选择 ZIP 或 Markdown 技能文件")
	}
	f, err := header.Open()
	if err != nil {
		return err
	}
	defer f.Close()
	item, err := s.installEcommerceReader(f, header.Filename, "")
	if err != nil {
		return err
	}
	item.InstalledBy = actor.ID
	item.SourcePath = header.Filename
	if err := s.commitEcommerceInstallation(item); err != nil {
		os.Remove(filepath.Join(s.dataDir, "ecommerce-skill-packages", item.PackageKey))
		return err
	}
	return nil
}

func (s *Service) fetchEcommerceGitHub(ctx context.Context, userID, url, ref, subdir string) (ecommerceInstalledSkill, error) {
	var empty ecommerceInstalledSkill
	discovery, err := s.DiscoverGitHubSkills(ctx, userID, SkillGitHubDiscoverRequest{URL: url, Ref: ref, Subdir: subdir})
	if err != nil {
		return empty, err
	}
	if len(discovery.Skills) != 1 {
		return empty, BadAuthRequest("仓库包含多个 Skills，请指定技能子目录")
	}
	subdir = discovery.Skills[0].Subdir
	repo := strings.TrimPrefix(discovery.SourceURL, "https://github.com/")
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://codeload.github.com/"+repo+"/zip/"+discovery.SourceCommit, nil)
	if err != nil {
		return empty, err
	}
	client := &http.Client{Timeout: 15 * time.Minute, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		return fmt.Errorf("不允许技能下载重定向")
	}}
	response, err := client.Do(request)
	if err != nil {
		return empty, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return empty, BadAuthRequest("GitHub 技能下载失败，请稍后重试")
	}
	if response.ContentLength > EcommerceSkillMaxBytes {
		return empty, BadAuthRequest("文件太大，GitHub 技能仓库 ZIP 不能超过 1GB")
	}
	item, err := s.installEcommerceReader(response.Body, "github.zip", subdir)
	if err != nil {
		return empty, err
	}
	item.SourceURL, item.SourceRef, item.SourceCommit, item.Subdir = discovery.SourceURL, discovery.SourceRef, discovery.SourceCommit, subdir
	item.InstalledBy, item.AutoUpdate = userID, true
	return item, nil
}

func (s *Service) InstallEcommerceSkillGitHub(ctx context.Context, actor *model.User, url, subdir string) error {
	if err := s.RequireAdmin(actor); err != nil {
		return err
	}
	item, err := s.fetchEcommerceGitHub(ctx, actor.ID, url, "", subdir)
	if err != nil {
		return err
	}
	if err := s.commitEcommerceInstallation(item); err != nil {
		os.Remove(filepath.Join(s.dataDir, "ecommerce-skill-packages", item.PackageKey))
		return err
	}
	return nil
}

func (s *Service) RenameEcommerceSkill(actor *model.User, id, name string) error {
	if err := s.RequireAdmin(actor); err != nil {
		return err
	}
	name = strings.TrimSpace(name)
	if name == "" || len([]rune(name)) > 80 {
		return BadAuthRequest("技能名称必须为 1-80 个字符")
	}
	return s.updateEcommerceInstalledSkill(id, func(item *ecommerceInstalledSkill) { item.CustomName = name })
}

func (s *Service) startEcommerceSkillSyncWorker(ctx context.Context) {
	s.runWorkerLoop(func(ctx context.Context) {
		client := outbound.OutboundHTTPClient(30 * time.Second)
		client.CheckRedirect = func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }
		ticker := time.NewTicker(time.Hour)
		defer ticker.Stop()
		for {
			if err := s.syncEcommerceCuratedSkills(ctx, client, time.Now().UTC()); err != nil && ctx.Err() == nil {
				slog.Error("电商内置技能同步失败", "error", err)
			}
			items, err := s.ecommerceInstalledSkills()
			if err == nil {
				for _, item := range items {
					if ctx.Err() != nil {
						return
					}
					if !item.AutoUpdate || time.Since(item.LastCheckedAt) < ecommerceSkillSyncInterval {
						continue
					}
					now := time.Now().UTC()
					discovery, err := s.DiscoverGitHubSkills(ctx, item.InstalledBy, SkillGitHubDiscoverRequest{URL: item.SourceURL, Ref: item.SourceRef, Subdir: item.Subdir})
					var updated ecommerceInstalledSkill
					changed := err == nil && discovery.SourceCommit != item.SourceCommit
					if changed {
						updated, err = s.fetchEcommerceGitHub(ctx, item.InstalledBy, item.SourceURL, item.SourceRef, item.Subdir)
					}
					// 检测到新版本只登记待审核候选，在线版本在管理员审核通过后才切换。
					var stageErr error
					if changed && err == nil {
						stageErr = s.stageEcommerceInstalledCandidate(ctx, item, updated)
					}
					if stageErr != nil {
						_ = s.updateEcommerceInstalledSkill(item.ID, func(current *ecommerceInstalledSkill) { current.SyncError = stageErr.Error() })
						continue
					}
					_ = s.updateEcommerceInstalledSkill(item.ID, func(current *ecommerceInstalledSkill) {
						current.LastCheckedAt = now
						if err != nil {
							current.SyncError = err.Error()
							return
						}
						current.SyncError = ""
					})
				}
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	})
}
