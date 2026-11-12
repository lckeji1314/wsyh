package app

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"

	"yingce/backend/internal/ecommerceskills"
	"yingce/backend/internal/model"
	"yingce/backend/internal/workbench"
)

const ecommerceSkillPreviewLimit = 512 << 10

type EcommerceSkillItem struct {
	SkillID     string `json:"skillId"`
	SkillName   string `json:"skillName"`
	Description string `json:"description"`
	Version     string `json:"version"`
	ContentHash string `json:"contentHash"`
	IsAdded     bool   `json:"isAdded"`
	Enabled     bool   `json:"enabled"`
}

func (s *Service) EcommerceSkills(userID string) ([]EcommerceSkillItem, error) {
	if strings.TrimSpace(userID) == "" {
		return nil, Unauthorized("请先登录")
	}
	policy, err := s.ecommerceManagedSkillPolicy()
	if err != nil {
		return nil, err
	}
	installed, err := s.ecommerceInstalledSkills()
	if err != nil {
		return nil, err
	}
	added, err := s.repo.UserEcommerceSkills(userID)
	if err != nil {
		return nil, err
	}
	addedSet := map[string]bool{}
	for _, item := range added {
		addedSet[item.SkillID] = true
	}
	catalog := ecommerceskills.ManagedCatalog()
	for _, item := range installed {
		catalog = append(catalog, item.ManagedSkill)
	}
	result := make([]EcommerceSkillItem, 0, len(catalog))
	for _, skill := range catalog {
		enabled, exists := policy[skill.ID]
		if !exists {
			enabled = true
		}
		result = append(result, EcommerceSkillItem{SkillID: skill.ID, SkillName: skill.Name, Description: skill.Description, Version: skill.Version, ContentHash: skill.ContentHash, IsAdded: addedSet[skill.ID], Enabled: enabled})
	}
	return result, nil
}

func (s *Service) AddEcommerceSkill(userID, id string) (*EcommerceSkillItem, error) {
	items, err := s.EcommerceSkills(userID)
	if err != nil {
		return nil, err
	}
	for _, item := range items {
		if item.SkillID != id {
			continue
		}
		if !item.Enabled {
			return nil, BadAuthRequest("电商技能已停用")
		}
		if err := s.repo.AddUserEcommerceSkill(&model.UserEcommerceSkill{UserID: userID, SkillID: id, InstalledContentHash: item.ContentHash}); err != nil {
			return nil, err
		}
		item.IsAdded = true
		return &item, nil
	}
	return nil, NotFound("电商技能不存在")
}

// Managed packages stay in their existing store; only the requested text file is read.
func (s *Service) ecommerceSkillSource(id string) (*ecommerceInstalledSkill, error) {
	for _, skill := range ecommerceskills.ManagedCatalog() {
		if skill.ID == id {
			return &ecommerceInstalledSkill{ManagedSkill: skill}, nil
		}
	}
	items, err := s.ecommerceInstalledSkills()
	if err != nil {
		return nil, err
	}
	for _, item := range items {
		if item.ID == id {
			return &item, nil
		}
	}
	return nil, NotFound("电商技能不存在")
}

func (s *Service) requireEcommerceSkill(userID, id string) error {
	if strings.TrimSpace(userID) == "" {
		return Unauthorized("请先登录")
	}
	policy, err := s.ecommerceManagedSkillPolicy()
	if err != nil {
		return err
	}
	if enabled, exists := policy[id]; exists && !enabled {
		return BadAuthRequest("电商技能已停用")
	}
	added, err := s.repo.HasUserEcommerceSkill(userID, id)
	if err != nil {
		return err
	}
	if !added {
		err := BadAuthRequest("请先安装所选电商技能")
		err.Reason = "skill_not_installed"
		return err
	}
	return nil
}

func (s *Service) EcommerceSkillFiles(userID, id string) ([]SkillPackageFileItem, error) {
	if err := s.requireEcommerceSkill(userID, id); err != nil {
		return nil, err
	}
	return s.ecommerceSkillFiles(id)
}

func (s *Service) EcommerceSkillFile(userID, id, filePath string) (*SkillPackageFileContent, error) {
	if err := s.requireEcommerceSkill(userID, id); err != nil {
		return nil, err
	}
	return s.ecommerceSkillFile(id, filePath)
}

func (s *Service) AdminEcommerceSkillFiles(actor *model.User, id string) ([]SkillPackageFileItem, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	return s.ecommerceSkillFiles(id)
}

func (s *Service) AdminEcommerceSkillFile(actor *model.User, id, filePath string) (*SkillPackageFileContent, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	return s.ecommerceSkillFile(id, filePath)
}

func ecommerceTextFileItem(name string, size int64) SkillPackageFileItem {
	kind, mime := "text", "text/plain; charset=utf-8"
	if ext := strings.ToLower(path.Ext(name)); ext == ".md" || ext == ".markdown" {
		kind, mime = "markdown", "text/markdown; charset=utf-8"
	}
	return SkillPackageFileItem{Path: name, Kind: kind, MimeType: mime, Size: size}
}

func ecommerceReadableText(name string) bool {
	switch strings.ToLower(path.Ext(name)) {
	case ".md", ".markdown", ".txt":
		return true
	}
	return false
}

func (s *Service) ecommerceSkillArchive(item *ecommerceInstalledSkill) (*zip.ReadCloser, map[string]*zip.File, error) {
	if item.PackageKey == "" || filepath.Base(item.PackageKey) != item.PackageKey {
		return nil, nil, BadAuthRequest("技能包路径无效")
	}
	reader, err := zip.OpenReader(filepath.Join(s.dataDir, "ecommerce-skill-packages", item.PackageKey))
	if err != nil {
		return nil, nil, err
	}
	fail := func(err error) (*zip.ReadCloser, map[string]*zip.File, error) {
		_ = reader.Close()
		return nil, nil, err
	}
	if len(reader.File) > 50000 {
		return fail(BadAuthRequest("技能包文件数量超过限制"))
	}
	root, manifests := "", 0
	seen := map[string]bool{}
	var total uint64
	for _, entry := range reader.File {
		name := strings.ReplaceAll(entry.Name, "\\", "/")
		clean := path.Clean(name)
		if strings.HasPrefix(clean, "/") || clean == ".." || strings.HasPrefix(clean, "../") || strings.ContainsAny(clean, ":\x00") || entry.Mode()&os.ModeSymlink != 0 {
			return fail(BadAuthRequest("技能包包含不安全路径"))
		}
		if entry.FileInfo().IsDir() {
			continue
		}
		if seen[clean] {
			return fail(BadAuthRequest("技能包包含重复文件路径"))
		}
		seen[clean] = true
		if entry.UncompressedSize64 > uint64(EcommerceSkillMaxBytes)-total {
			return fail(BadAuthRequest("技能包解压后超过限制"))
		}
		total += entry.UncompressedSize64
		if path.Base(clean) == "SKILL.md" && (item.Subdir == "" || path.Dir(clean) == item.Subdir || strings.HasSuffix(path.Dir(clean), "/"+item.Subdir)) {
			root, manifests = path.Dir(clean), manifests+1
		}
	}
	if manifests != 1 {
		return fail(BadAuthRequest("技能包入口不唯一，请重新安装"))
	}
	files := map[string]*zip.File{}
	for _, entry := range reader.File {
		name := path.Clean(strings.ReplaceAll(entry.Name, "\\", "/"))
		if entry.FileInfo().IsDir() {
			continue
		}
		if root != "." {
			if !strings.HasPrefix(name, root+"/") {
				continue
			}
			name = strings.TrimPrefix(name, root+"/")
		}
		if ecommerceReadableText(name) && entry.UncompressedSize64 <= ecommerceSkillPreviewLimit {
			files[name] = entry
		}
	}
	return reader, files, nil
}

func (s *Service) ecommerceSkillFiles(id string) ([]SkillPackageFileItem, error) {
	item, err := s.ecommerceSkillSource(id)
	if err != nil {
		return nil, err
	}
	if !strings.EqualFold(filepath.Ext(item.PackageKey), ".zip") {
		file, err := s.ecommerceSkillFile(id, "SKILL.md")
		if err != nil {
			return nil, err
		}
		return []SkillPackageFileItem{file.File}, nil
	}
	reader, files, err := s.ecommerceSkillArchive(item)
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	result := make([]SkillPackageFileItem, 0, len(files))
	for name, entry := range files {
		result = append(result, ecommerceTextFileItem(name, int64(entry.UncompressedSize64)))
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Path < result[j].Path })
	return result, nil
}

func (s *Service) ecommerceSkillFile(id, filePath string) (*SkillPackageFileContent, error) {
	if filePath == "" || path.Clean(filePath) != filePath || strings.ContainsAny(filePath, "\\:\x00") || strings.HasPrefix(filePath, "/") || filePath == ".." || strings.HasPrefix(filePath, "../") {
		return nil, BadAuthRequest("技能文件路径无效")
	}
	item, err := s.ecommerceSkillSource(id)
	if err != nil {
		return nil, err
	}
	var data []byte
	if strings.EqualFold(filepath.Ext(item.PackageKey), ".zip") {
		reader, files, err := s.ecommerceSkillArchive(item)
		if err != nil {
			return nil, err
		}
		defer reader.Close()
		entry, exists := files[filePath]
		if !exists {
			return nil, BadAuthRequest("技能文件不存在、非文本或超过 512KB")
		}
		file, err := entry.Open()
		if err != nil {
			return nil, err
		}
		defer file.Close()
		data, err = io.ReadAll(io.LimitReader(file, ecommerceSkillPreviewLimit+1))
		if err != nil {
			return nil, err
		}
	} else {
		if filePath != "SKILL.md" {
			return nil, BadAuthRequest("技能文件不存在")
		}
		if item.PackageKey == "" {
			data = []byte(item.Instructions)
		} else {
			if filepath.Base(item.PackageKey) != item.PackageKey {
				return nil, BadAuthRequest("技能包路径无效")
			}
			file, err := os.Open(filepath.Join(s.dataDir, "ecommerce-skill-packages", item.PackageKey))
			if err != nil {
				return nil, err
			}
			defer file.Close()
			data, err = io.ReadAll(io.LimitReader(file, ecommerceSkillPreviewLimit+1))
			if err != nil {
				return nil, err
			}
		}
	}
	if len(data) > ecommerceSkillPreviewLimit || !utf8.Valid(data) {
		return nil, BadAuthRequest("技能文件超过 512KB 或不是 UTF-8 文本")
	}
	metadata := ecommerceTextFileItem(filePath, int64(len(data)))
	sum := sha256.Sum256(data)
	metadata.SHA256 = hex.EncodeToString(sum[:])
	return &SkillPackageFileContent{File: metadata, Content: string(data)}, nil
}

func skillSourceText(ref model.SkillSourceRef, file *SkillPackageFileContent) (string, error) {
	if file.Binary || strings.TrimSpace(file.Content) == "" {
		return "", BadAuthRequest("所选技能文件不是文本或为空")
	}
	if file.File.SHA256 != ref.FileSHA256 || (ref.Excerpt != "" && !strings.Contains(file.Content, ref.Excerpt)) {
		err := NewAppError(409, "技能文件已更新或所选片段已变化，请重新选择")
		err.Reason = "skill_source_changed"
		return "", err
	}
	if ref.Excerpt != "" {
		return ref.Excerpt, nil
	}
	return file.Content, nil
}

func (s *Service) ResolveSkillSourceRefs(userID string, refs []model.SkillSourceRef) (string, error) {
	refs, err := workbench.NormalizeSkillSourceRefs(refs)
	if err != nil {
		return "", err
	}
	parts := make([]string, 0, len(refs))
	total := 0
	for _, ref := range refs {
		var file *SkillPackageFileContent
		if ref.Source == "ecommerce" {
			file, err = s.EcommerceSkillFile(userID, ref.SkillID, ref.Path)
		} else {
			var skill *SkillItem
			skill, err = s.SkillDetail(userID, ref.SkillID)
			if err == nil && (!skill.IsAdded || skill.Status != 1) {
				missing := BadAuthRequest("请先安装并启用所选技能")
				missing.Reason = "skill_not_installed"
				err = missing
			}
			if err == nil {
				file, err = s.SkillPackageFile(userID, ref.SkillID, ref.Path)
			}
		}
		if err != nil {
			return "", err
		}
		body, err := skillSourceText(ref, file)
		if err != nil {
			return "", err
		}
		total += len(body)
		if total > 32000 {
			return "", BadAuthRequest("所选技能正文合计超过 32KB，请缩小片段或减少选择")
		}
		parts = append(parts, fmt.Sprintf("【技能来源 %s/%s · %s · SHA256 %s】\n%s", ref.Source, ref.SkillID, ref.Path, ref.FileSHA256, body))
	}
	return strings.Join(parts, "\n\n"), nil
}

func (s *Service) validateAdminSkillSourceRefs(actor *model.User, refs []model.SkillSourceRef) error {
	if err := s.RequireAdmin(actor); err != nil {
		return err
	}
	refs, err := workbench.NormalizeSkillSourceRefs(refs)
	if err != nil {
		return err
	}
	total := 0
	for _, ref := range refs {
		var file *SkillPackageFileContent
		if ref.Source == "ecommerce" {
			policy, policyErr := s.ecommerceManagedSkillPolicy()
			if policyErr != nil {
				return policyErr
			}
			if enabled, exists := policy[ref.SkillID]; exists && !enabled {
				return BadAuthRequest("工具不能绑定已停用的电商技能")
			}
			file, err = s.ecommerceSkillFile(ref.SkillID, ref.Path)
		} else {
			var skill *AdminSkillItem
			skill, err = s.AdminSkillDetail(actor, ref.SkillID)
			if err == nil && (skill.IsPrivate || !skill.Enabled) {
				return BadAuthRequest("工具只能绑定公开且启用的技能")
			}
			if err == nil {
				file, err = s.AdminSkillPackageFile(actor, ref.SkillID, ref.Path)
			}
		}
		if err != nil {
			return err
		}
		body, err := skillSourceText(ref, file)
		if err != nil {
			return err
		}
		total += len(body)
		if total > 32000 {
			return BadAuthRequest("技能正文合计超过 32KB，请缩小片段或减少选择")
		}
	}
	return nil
}

func (s *Service) validateWorkbenchToolSkills(actor *model.User, req WorkbenchToolInput) error {
	if err := s.validateAdminSkillSourceRefs(actor, req.SkillRefs); err != nil {
		return err
	}
	if req.Presets != nil {
		for _, preset := range *req.Presets {
			if err := s.validateAdminSkillSourceRefs(actor, workbench.MergeSkillSourceRefs(req.SkillRefs, preset.SkillRefs)); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Service) validateWorkbenchPresetSkills(actor *model.User, req WorkbenchPresetInput) error {
	if err := s.RequireAdmin(actor); err != nil {
		return err
	}
	tool, _, err := s.repo.WorkbenchToolAndPreset(req.ToolID, "", false)
	if err != nil {
		return BadAuthRequest("预设所属工具不存在")
	}
	refs := []model.SkillSourceRef{}
	if strings.TrimSpace(tool.SkillRefsJSON) != "" {
		if err := json.Unmarshal([]byte(tool.SkillRefsJSON), &refs); err != nil {
			return BadAuthRequest("工具技能配置无效")
		}
	}
	return s.validateAdminSkillSourceRefs(actor, workbench.MergeSkillSourceRefs(refs, req.SkillRefs))
}
