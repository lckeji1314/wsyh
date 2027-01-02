package app

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"

	"yingce/backend/internal/ecommerceskills"
	"yingce/backend/internal/model"
	"yingce/backend/internal/skills"
)

const ecommerceScriptVersionPrefix = "ec-"

// 电商版本标签只精确到秒，且回滚会复用历史 ZIP。审核身份还要绑定本次采用记录。
func ecommerceScriptVersion(item ecommerceInstalledSkill) string {
	raw, _ := json.Marshal([]string{
		item.ID, item.StorageRevision, item.PackageKey, item.Version, item.ContentHash,
		item.SourceURL, item.SourceRef, item.SourceCommit, item.Subdir,
	})
	sum := sha256.Sum256(raw)
	return ecommerceScriptVersionPrefix + base64.RawURLEncoding.EncodeToString(sum[:])
}

func (s *Service) ecommerceScriptRecord(ctx context.Context, id string) (ecommerceInstalledSkill, bool, error) {
	var item ecommerceInstalledSkill
	if !strings.HasPrefix(id, "installed-") || len(id) > 64 || !skillScriptID.MatchString(id) {
		return item, false, BadAuthRequest("电商技能标识无效")
	}
	repo := s.repo.WithContext(ctx)
	row, err := repo.SystemSettingOptional(ecommerceInstalledPrefix + id)
	if err != nil {
		return item, false, err
	}
	if row == nil || json.Unmarshal([]byte(row.ValueJSON), &item) != nil || item.ID != id || item.Origin != "user-installed" || item.InstalledBy == "" || item.ScriptManifest == nil {
		return item, false, NotFound("未找到该电商技能脚本")
	}
	if item.CustomName != "" {
		item.Name = item.CustomName
	}
	policy, err := repo.SystemSettingOptional(ecommerceManagedSkillSettingPrefix + id)
	if err != nil {
		return item, false, err
	}
	if policy == nil {
		return item, true, nil
	}
	var toggle struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.Unmarshal([]byte(policy.ValueJSON), &toggle); err != nil {
		return item, false, err
	}
	return item, toggle.Enabled, nil
}

// 审核、回滚和执行都在同一受限目录内完成摘要校验与解析，不重新按路径打开文件。
func (s *Service) checkedEcommercePackage(ctx context.Context, item ecommerceInstalledSkill) (*ecommerceSkillArchive, error) {
	invalid := BadAuthRequest("电商技能包不可用或内容已变化，请重新核对")
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if item.Version == "" || !skillScriptHash.MatchString(item.ContentHash) || !filepath.IsLocal(item.PackageKey) ||
		filepath.Base(item.PackageKey) != item.PackageKey || strings.ContainsAny(item.PackageKey, "/\\:") {
		return nil, invalid
	}
	root, err := os.OpenRoot(filepath.Join(s.dataDir, "ecommerce-skill-packages"))
	if err != nil {
		return nil, invalid
	}
	defer root.Close()
	info, err := root.Lstat(item.PackageKey)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > EcommerceSkillMaxBytes {
		return nil, invalid
	}
	f, err := root.Open(item.PackageKey)
	if err != nil {
		return nil, invalid
	}
	defer f.Close()
	stop := context.AfterFunc(ctx, func() { _ = f.Close() })
	defer stop()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return nil, invalid
	}
	h := sha256.New()
	size, err := io.Copy(h, io.LimitReader(f, EcommerceSkillMaxBytes+1))
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil || size != info.Size() || hex.EncodeToString(h.Sum(nil)) != item.ContentHash {
		return nil, invalid
	}
	var archive *ecommerceSkillArchive
	switch strings.ToLower(filepath.Ext(item.PackageKey)) {
	case ".zip":
		reader, err := zip.NewReader(f, size)
		if err != nil {
			return nil, invalid
		}
		archive, err = parseEcommerceSkillPackage(reader, item.Subdir)
		if err != nil || archive.instructions != item.Instructions {
			return nil, invalid
		}
	case ".md", ".markdown":
		if size > ecommerceskills.MaxPlanningTextBytes || int64(len(item.Instructions)) != size ||
			sha256.Sum256([]byte(item.Instructions)) != [sha256.Size]byte(h.Sum(nil)) {
			return nil, invalid
		}
		archive = &ecommerceSkillArchive{entry: item.Instructions, instructions: item.Instructions, fileCount: 1, totalBytes: size}
	default:
		return nil, invalid
	}
	current, err := f.Stat()
	if err != nil || current.Size() != size || !current.ModTime().Equal(info.ModTime()) ||
		creationHash(archive.scriptManifest) != creationHash(item.ScriptManifest) {
		return nil, invalid
	}
	return archive, nil
}

func (s *Service) ecommerceScriptPackage(ctx context.Context, item ecommerceInstalledSkill) (*skills.SkillScriptPackage, map[string][]byte, error) {
	archive, err := s.checkedEcommercePackage(ctx, item)
	if err != nil {
		return nil, nil, err
	}
	if archive.scriptManifest == nil {
		return nil, nil, BadAuthRequest("电商技能没有可用脚本清单")
	}
	manifestHash := sha256.Sum256(archive.scriptFiles[skills.SkillScriptManifestPath])
	pkg := &skills.SkillScriptPackage{
		SkillID: item.ID, VersionID: ecommerceScriptVersion(item), VersionLabel: item.Version,
		ManifestSHA256: hex.EncodeToString(manifestHash[:]), Manifest: archive.scriptManifest,
	}
	for _, declaration := range pkg.Manifest.Scripts {
		body := archive.scriptFiles[declaration.Path]
		sum := sha256.Sum256(body)
		applicable := declaration.AllowsStage("ecommerce_plan") || declaration.AllowsStage("ecommerce_video")
		pkg.Entries = append(pkg.Entries, skills.SkillScriptPackageEntry{
			Declaration: declaration, SHA256: hex.EncodeToString(sum[:]), Size: int64(len(body)),
			Available: len(body) > 0 && applicable && declaration.Documented(item.Instructions),
		})
	}
	return pkg, archive.scriptFiles, nil
}

// 候选只用于选技，不授予执行权。未批准的包无需对每次策划重新计算大型附件摘要。
func (s *Service) ecommerceScriptOptions(ctx context.Context, skillID string, selected ...ecommerceskills.ManagedSkill) (string, []skills.SkillScriptDeclaration) {
	item, enabled, err := s.ecommerceScriptRecord(ctx, skillID)
	if err != nil || !enabled || len(selected) > 1 {
		return "", nil
	}
	if len(selected) == 1 {
		frozen := selected[0]
		if frozen.ID != item.ID || frozen.ContentHash != item.ContentHash || frozen.Version != item.Version || frozen.Instructions != item.Instructions {
			return "", nil
		}
	}
	approvals, err := s.repo.WithContext(ctx).SkillScriptApprovalsByVersions([]string{ecommerceScriptVersion(item)})
	if err != nil || len(approvals) == 0 {
		return "", nil
	}
	pkg, _, err := s.ecommerceScriptPackage(ctx, item)
	if err != nil {
		return "", nil
	}
	index := indexSkillScriptApprovals(approvals)
	var options []skills.SkillScriptDeclaration
	for _, entry := range pkg.Entries {
		d := entry.Declaration
		key := adminSkillScriptKey{pkg.SkillID, pkg.VersionID, d.Path, entry.SHA256, pkg.ManifestSHA256}
		if entry.Available && d.SandboxReady() && index[key].Status == model.SkillScriptApprovalApproved {
			options = append(options, d)
		}
	}
	if len(options) == 0 {
		return "", nil
	}
	return pkg.VersionID, options
}

func (s *Service) ecommerceScriptSource(ctx context.Context, skillID, versionID, scriptType string) (*skills.SkillScriptSource, string, error) {
	item, enabled, err := s.ecommerceScriptRecord(ctx, skillID)
	if err != nil {
		return nil, "", err
	}
	if !enabled || ecommerceScriptVersion(item) != versionID {
		return nil, "", creationConflict("电商技能已停用或版本已变化，请重新选择")
	}
	pkg, files, err := s.ecommerceScriptPackage(ctx, item)
	if err != nil {
		return nil, "", err
	}
	for _, entry := range pkg.Entries {
		d := entry.Declaration
		if !entry.Available || d.Type != scriptType || !d.SandboxReady() {
			continue
		}
		// 大包校验期间可能撤销、停用或切换版本，领取前再次核实。
		current, active, err := s.ecommerceScriptRecord(ctx, skillID)
		if err != nil || !active || ecommerceScriptVersion(current) != versionID {
			return nil, "", creationConflict("电商技能已停用或版本已变化，请重新选择")
		}
		approval, err := s.repo.WithContext(ctx).SkillScriptApproval(skillID, versionID, d.Path, entry.SHA256)
		if err != nil || approval.Status != model.SkillScriptApprovalApproved || approval.ManifestSHA256 != pkg.ManifestSHA256 {
			return nil, "", Forbidden("当前电商技能脚本未获批准")
		}
		source := &skills.SkillScriptSource{
			SkillID: skillID, VersionID: versionID, Declaration: d, Source: string(files[d.Path]), SHA256: entry.SHA256,
		}
		for _, path := range d.ReadPackageFiles {
			raw := files[path]
			sum := sha256.Sum256(raw)
			source.Resources = append(source.Resources, skills.SkillScriptResource{Path: path, SHA256: hex.EncodeToString(sum[:]), Content: string(raw)})
		}
		return source, pkg.ManifestSHA256, nil
	}
	return nil, "", Forbidden("未找到本次电商任务可用的脚本")
}
