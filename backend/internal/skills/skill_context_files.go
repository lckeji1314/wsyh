package skills

import (
	"archive/zip"
	"bytes"
	"io"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

var contextIDPattern = regexp.MustCompile(`^[\pL\pN_.-]{1,100}$`)

func validContextID(id string) bool {
	return id != "." && id != ".." && contextIDPattern.MatchString(id)
}

// PublicSkillDocumentPath applies the package delivery policy to text references.
func PublicSkillDocumentPath(name string) bool {
	return publicSkillFile(model.SkillFile{Path: name, Kind: skillFileKind(name)})
}

func (l *skillContextLoader) readable(name string) bool {
	if strings.Contains(name, ":") || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return false
	}
	lower := strings.ToLower(name)
	if internalSkillPath(lower) || l.publicOnly && !PublicSkillDocumentPath(lower) {
		return false
	}
	if l.profile != "drama" && l.profile != "ecommerce" && strings.HasPrefix(lower, "assets/") {
		return false
	}
	switch path.Ext(lower) {
	case ".md", ".mdx", ".txt", ".csv":
		return true
	case ".markdown", ".json", ".yaml", ".yml", ".toml":
		return l.profile != "drama"
	default:
		return false
	}
}

type skillContextPackage struct {
	entry      SkillContextEntry
	current    string
	root, auto bool
	files      map[string]model.SkillFile
	archive    *zip.ReadCloser
	entries    map[string]*zip.File
	legacy     map[string][]byte
}

func (l *skillContextLoader) close() {
	for _, pkg := range l.order {
		if pkg.archive != nil {
			pkg.archive.Close()
		}
	}
}

func (l *skillContextLoader) allowed(row repository.AgentSkillCatalogRow, root bool) bool {
	// 原短剧制作台允许显式选取当前用户可读的公开手册。自动依赖必须已加入且允许自动发现。
	if root && l.profile == "drama" {
		return true
	}
	if !row.Added && row.OwnerID != l.userID {
		return false
	}
	// 下架和停用有不同语义。已加入的原项目仍可点名读取下架版本，自动依赖和新编排只接受启用版本。
	if root && l.profile != "chain" && row.Status == model.SkillStatusRetired {
		return true
	}
	return row.Status == model.SkillStatusEnabled && (root || NormalizeSkillAgentMode(row.AgentMode) == model.UserSkillAgentModeAuto)
}

func (l *skillContextLoader) open(id string, root bool) (*skillContextPackage, error) {
	if pkg, seen := l.packages[id]; seen {
		return pkg, nil
	}
	if len(l.packages) >= maxContextPackages {
		l.warn("已达到技能包数量上限，未继续加载依赖")
		return nil, nil
	}
	rows, err := l.s.repo.AgentSkillCatalogRowsByIDs(l.userID, []string{id})
	if err != nil {
		return nil, err
	}
	if root && len(rows) == 1 && rows[0].PurchaseRequired {
		return nil, kernel.SkillPurchaseRequired()
	}
	if len(rows) != 1 || rows[0].PurchaseRequired || !l.allowed(rows[0], root) {
		if root {
			return nil, kernel.BadAuthRequest("请选择已加入且可用的技能")
		}
		l.packages[id] = nil // 未授权依赖按 ID 去重，不向请求者披露目录、正文或用户。
		l.warn(dependencyUnavailable)
		return nil, nil
	}
	row := rows[0]
	skill, err := l.s.repo.Skill(id)
	if err != nil {
		return nil, err
	}
	if skill.CurrentVersionID != row.CurrentVersionID || (skill.IsPrivate && skill.OwnerID != l.userID) {
		return nil, writingVersionUnavailable()
	}
	snapshot, err := l.s.skillPackageManifest(skill, skill.CurrentVersionID)
	if err != nil {
		return nil, err
	}
	if len(snapshot.files) > maxSkillPackageFiles || snapshot.version.TotalBytes > maxSkillPackageBytes {
		return nil, kernel.BadAuthRequest("技能包超过读取上限")
	}
	pkg := &skillContextPackage{
		root: root, auto: l.allowed(row, false), current: skill.CurrentVersionID,
		entry: SkillContextEntry{SkillID: id, Name: skill.Name, VersionID: snapshot.version.ID, Version: snapshot.version.VersionLabel, Files: []SkillContextFile{}},
		files: make(map[string]model.SkillFile, len(snapshot.files)),
	}
	l.packages[id] = pkg
	l.order = append(l.order, pkg)
	for _, file := range snapshot.files {
		if file.Size < 0 || file.Size > maxSkillFileBytes {
			return nil, kernel.BadAuthRequest("技能文件大小异常")
		}
		pkg.files[file.Path] = file
	}
	if snapshot.legacy {
		pkg.entry.VersionID = "legacy:" + snapshot.version.ContentHash
		pkg.legacy = snapshot.contents
		return pkg, nil
	}
	// 同一请求内每个包只打开一次。只解压实际选中的文件并校验其版本清单，禁止落盘展开。
	key := filepath.FromSlash(snapshot.version.PackageKey)
	if !filepath.IsLocal(key) {
		return nil, kernel.BadAuthRequest("无效的技能包位置")
	}
	pkg.archive, err = zip.OpenReader(filepath.Join(l.s.dataDir, "skill-packages", key))
	if err != nil || len(pkg.archive.File) > maxSkillPackageFiles+64 {
		return nil, kernel.BadAuthRequest("技能包无法读取，请检查版本")
	}
	pkg.entries = make(map[string]*zip.File, len(pkg.archive.File))
	for _, source := range pkg.archive.File {
		if pkg.entries[source.Name] != nil {
			return nil, kernel.BadAuthRequest("技能包中存在重复文件")
		}
		pkg.entries[source.Name] = source
	}
	return pkg, nil
}

func (p *skillContextPackage) read(file model.SkillFile) (string, error) {
	body := p.legacy[file.Path]
	if p.archive != nil {
		source := p.entries[file.Path]
		if source == nil || !source.Mode().IsRegular() || source.UncompressedSize64 != uint64(file.Size) {
			return "", kernel.BadAuthRequest("技能包文件清单不一致：" + file.Path)
		}
		reader, err := source.Open()
		if err != nil {
			return "", kernel.BadAuthRequest("技能文件无法打开：" + file.Path)
		}
		defer reader.Close()
		body, err = io.ReadAll(io.LimitReader(reader, file.Size+1))
		if err != nil {
			return "", kernel.BadAuthRequest("技能文件读取失败：" + file.Path)
		}
	}
	if err := verifySkillFileContents(p.entry.SkillID, file, body); err != nil {
		return "", writingVersionUnavailable()
	}
	if !utf8.Valid(body) || bytes.IndexByte(body, 0) >= 0 || len(bytes.TrimSpace(body)) == 0 {
		return "", kernel.BadAuthRequest("技能文件 " + file.Path + " 不是 UTF-8 文本或为空")
	}
	return string(body), nil
}

// 返回前再次核对版本和用户权限，避免将读取过程中被替换、撤销的版本混入同一批任务。
func (l *skillContextLoader) recheck() error {
	if err := l.s.RequireSkillAccess(l.userID); err != nil {
		return err
	}
	ids := make([]string, 0, len(l.order))
	for _, pkg := range l.order {
		ids = append(ids, pkg.entry.SkillID)
	}
	rows, err := l.s.repo.AgentSkillCatalogRowsByIDs(l.userID, ids)
	if err != nil {
		return err
	}
	if len(rows) != len(ids) {
		return writingVersionUnavailable()
	}
	for _, row := range rows {
		if row.PurchaseRequired {
			return kernel.SkillPurchaseRequired()
		}
		pkg := l.packages[row.ID]
		if pkg == nil || pkg.current != row.CurrentVersionID || !l.allowed(row, pkg.root) || (pkg.auto && !l.allowed(row, false)) {
			return writingVersionUnavailable()
		}
	}
	return nil
}
