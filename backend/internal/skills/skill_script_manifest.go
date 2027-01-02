// 技能脚本清单：技能包用 scripts/manifest.json 声明哪些脚本可被平台调用、
// 遵循哪种输入输出协议、需要哪些运行环境、运行时可以读取哪些包内文本资源。
//
// 协议版本全站统一（skillsandbox.ProtocolVersion），每个技能包只声明自己的实例。
// 未在清单声明的脚本文件可以留在包里供阅读，但不能执行。
// 所有归档入口（上传、内置加载、GitHub 同步、编辑保存）都经过 finalizeSkillArchive，
// 在那里调用 ValidateSkillScriptManifest 完成上传期校验；执行前由 SkillScriptSource
// 按冻结版本重新读取并核对摘要。

package skills

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"path"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/skillsandbox"
)

const (
	// SkillScriptManifestPath 是技能包内脚本清单的固定位置。
	SkillScriptManifestPath = "scripts/manifest.json"

	maxSkillScriptManifestBytes = 64 << 10
	maxSkillScripts             = 32
	// 可在隔离沙箱执行的脚本受协议单次源码上限约束；声明了运行环境依赖、
	// 不会进入沙箱的脚本仍可声明，只限制为可读取的文本大小。
	maxSkillScriptSourceBytes   = 128 << 10
	maxSkillScriptPackageBytes  = 512 << 10
	maxSkillScriptResources     = 16
	maxSkillScriptResourceBytes = 128 << 10
	maxSkillScriptResourceTotal = 256 << 10
	maxSkillScriptTitleRunes    = 60
	maxSkillScriptPathLength    = 200
)

var (
	skillScriptPathPattern = regexp.MustCompile(`^scripts/([a-z0-9_-]+/)*[a-z0-9_-]+\.py$`)
	skillScriptTypePattern = regexp.MustCompile(`^[a-z][a-z0-9_]{0,47}$`)
)

// 隔离沙箱镜像只内置 Python 标准库；声明了其他运行环境的脚本仍可上传，
// 但不会在隔离沙箱中执行，预检直接返回统一文案。
var skillScriptRequiresAllowed = map[string]bool{
	"ffmpeg": true, "ffprobe": true, "pillow": true, "node": true, "remotion": true, "chromium": true, "imagemagick": true,
}

// SkillScriptManifest 对应 scripts/manifest.json。
type SkillScriptManifest struct {
	Protocol string                   `json:"protocol"`
	Scripts  []SkillScriptDeclaration `json:"scripts"`
}

// SkillScriptDeclaration 是一个可调用脚本的声明。Path 只用于包内定位，
// 对外目录只暴露脚本 ID、标题与协议类型。
type SkillScriptDeclaration struct {
	Path             string   `json:"path"`
	Title            string   `json:"title"`
	Type             string   `json:"type"`
	Requires         []string `json:"requires"`
	ReadPackageFiles []string `json:"readPackageFiles"`
	Adapter          string   `json:"adapter,omitempty"`
	Stages           []string `json:"stages,omitempty"`
	When             string   `json:"when,omitempty"`
}

// 未指定阶段的旧清单没有授权在短剧或复刻里后台执行。电商只从其专用目录选取。
func (d SkillScriptDeclaration) AllowsStage(stage string) bool {
	if len(d.Stages) != 0 {
		return slices.Contains(d.Stages, stage)
	}
	switch stage {
	case "agent", "ecommerce_plan", "ecommerce_video":
		return true
	case "drama_prompt":
		return d.Adapter == skillsandbox.AdapterH3Lint
	default:
		return false
	}
}

// 只认手册中精确的文件名或脚本类型。提到更长名称或测试程序不代表选中了它。
func (d SkillScriptDeclaration) Documented(text string) bool {
	for _, word := range strings.FieldsFunc(text, func(c rune) bool {
		return !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-' || c == '.' || c == '/')
	}) {
		name := strings.TrimRight(strings.TrimPrefix(word, "./"), ".")
		if name != "" && (name == d.Path || name == path.Base(d.Path) || name == d.Type) {
			return true
		}
	}
	return false
}

// SkillScriptResource 是随脚本注入沙箱的包内文本资源，内容已按冻结版本核对摘要。
type SkillScriptResource struct {
	Path    string
	SHA256  string
	Content string
}

// SkillScriptSource 是冻结版本里一次脚本调用所需的全部内容。
type SkillScriptSource struct {
	SkillID     string
	VersionID   string
	Declaration SkillScriptDeclaration
	SHA256      string
	Source      string
	Resources   []SkillScriptResource
}

// Script 按包内路径查找清单声明。
func (m *SkillScriptManifest) Script(scriptPath string) (SkillScriptDeclaration, bool) {
	if m == nil {
		return SkillScriptDeclaration{}, false
	}
	for _, declaration := range m.Scripts {
		if declaration.Path == scriptPath {
			return declaration, true
		}
	}
	return SkillScriptDeclaration{}, false
}

// SandboxReady 表示脚本只依赖 Python 标准库，可在隔离沙箱中执行。
func (d SkillScriptDeclaration) SandboxReady() bool {
	return len(d.Requires) == 0
}

// ParseSkillScriptManifest 严格解析并校验清单结构；与包内文件的一致性由
// ValidateSkillScriptManifest 与 SkillScriptSource 校验。
func ParseSkillScriptManifest(raw []byte) (*SkillScriptManifest, error) {
	var manifest SkillScriptManifest
	if !skillsandbox.DecodeStrictObject(raw, maxSkillScriptManifestBytes, &manifest) {
		return nil, kernel.BadAuthRequest("脚本清单 scripts/manifest.json 包含未知或无效字段")
	}
	if manifest.Protocol != skillsandbox.ProtocolVersion {
		return nil, kernel.BadAuthRequest("脚本清单协议版本不受支持，当前只支持版本 " + skillsandbox.ProtocolVersion)
	}
	if len(manifest.Scripts) == 0 || len(manifest.Scripts) > maxSkillScripts {
		return nil, kernel.BadAuthRequest("脚本清单必须声明 1-32 个脚本")
	}
	seenPath := make(map[string]bool, len(manifest.Scripts))
	seenType := make(map[string]bool, len(manifest.Scripts))
	for index := range manifest.Scripts {
		declaration := &manifest.Scripts[index]
		if len(declaration.Path) > maxSkillScriptPathLength || strings.HasPrefix(declaration.Path, "scripts/tests/") || !skillScriptPathPattern.MatchString(declaration.Path) {
			return nil, kernel.BadAuthRequest("脚本路径必须是 scripts/ 下的小写 .py 文件，且不能位于 scripts/tests/")
		}
		if seenPath[declaration.Path] {
			return nil, kernel.BadAuthRequest("脚本清单存在重复的脚本路径")
		}
		seenPath[declaration.Path] = true
		declaration.Title = strings.TrimSpace(declaration.Title)
		if declaration.Title == "" || utf8.RuneCountInString(declaration.Title) > maxSkillScriptTitleRunes || !skillScriptPlainText(declaration.Title) {
			return nil, kernel.BadAuthRequest("脚本标题必须是 1-60 个字符的纯文本")
		}
		if !skillScriptTypePattern.MatchString(declaration.Type) {
			return nil, kernel.BadAuthRequest("脚本 type 只能包含小写字母、数字和下划线，且以字母开头")
		}
		if seenType[declaration.Type] {
			return nil, kernel.BadAuthRequest("脚本清单存在重复的脚本类型")
		}
		seenType[declaration.Type] = true
		declaration.When = strings.TrimSpace(declaration.When)
		if !skillScriptPlainText(declaration.When) || utf8.RuneCountInString(declaration.When) > 240 {
			return nil, kernel.BadAuthRequest("脚本适用说明须为不超过 240 字的文本")
		}
		for i, stage := range declaration.Stages {
			switch stage {
			case "agent", "ecommerce_plan", "ecommerce_video", "drama_prompt", "remake_analysis":
			default:
				return nil, kernel.BadAuthRequest("脚本适用阶段无效")
			}
			if slices.Contains(declaration.Stages[:i], stage) {
				return nil, kernel.BadAuthRequest("脚本适用阶段不能重复")
			}
		}
		if declaration.Requires == nil {
			declaration.Requires = []string{}
		}
		if len(declaration.Requires) > 8 {
			return nil, kernel.BadAuthRequest("脚本依赖项过多")
		}
		for i, requirement := range declaration.Requires {
			if !skillScriptRequiresAllowed[requirement] {
				return nil, kernel.BadAuthRequest("脚本依赖不在支持范围内：" + requirement)
			}
			if i > 0 && requirement <= declaration.Requires[i-1] {
				return nil, kernel.BadAuthRequest("脚本依赖必须按字母顺序排列且不能重复")
			}
		}
		if declaration.ReadPackageFiles == nil {
			declaration.ReadPackageFiles = []string{}
		}
		if len(declaration.ReadPackageFiles) > maxSkillScriptResources {
			return nil, kernel.BadAuthRequest("脚本最多声明 16 个可读资源文件")
		}
		for i, resourcePath := range declaration.ReadPackageFiles {
			if !skillsandbox.ValidResourcePath(resourcePath) {
				return nil, kernel.BadAuthRequest("脚本可读资源只能位于 references/ 或 assets/ 目录")
			}
			if i > 0 && resourcePath <= declaration.ReadPackageFiles[i-1] {
				return nil, kernel.BadAuthRequest("脚本可读资源必须按路径排序且不能重复")
			}
		}
		switch declaration.Adapter {
		case skillsandbox.AdapterNone:
		case skillsandbox.AdapterH3Lint:
			if !strings.HasSuffix(declaration.Path, "/h3_lint.py") || declaration.Type != skillsandbox.AdapterH3Lint {
				return nil, kernel.BadAuthRequest("h3_lint 适配器只能用于类型为 h3_lint 的 scripts/h3_lint.py")
			}
		default:
			return nil, kernel.BadAuthRequest("脚本适配器不受支持：" + declaration.Adapter)
		}
	}
	return &manifest, nil
}

// ValidateSkillScriptManifest 校验归档内的脚本清单：没有清单返回 nil, nil；
// 有清单时核对声明的脚本与可读资源都存在、是文本且不超过大小限制。
func ValidateSkillScriptManifest(files map[string][]byte) (*SkillScriptManifest, error) {
	return ReadSkillScriptManifest(func(name string, _ int) ([]byte, bool, error) {
		content, ok := files[name]
		return content, ok, nil
	})
}

// ReadSkillScriptManifest 让大包按需读取声明的文件。read 只在文件缺失时返回 false 且无错误。
func ReadSkillScriptManifest(read func(name string, limit int) ([]byte, bool, error)) (*SkillScriptManifest, error) {
	raw, ok, err := read(SkillScriptManifestPath, maxSkillScriptManifestBytes)
	if err != nil || !ok {
		return nil, err
	}
	manifest, err := ParseSkillScriptManifest(raw)
	if err != nil {
		return nil, err
	}
	for _, declaration := range manifest.Scripts {
		limit := maxSkillScriptPackageBytes
		if declaration.SandboxReady() {
			limit = maxSkillScriptSourceBytes
		}
		content, ok, err := read(declaration.Path, limit)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, kernel.BadAuthRequest("脚本清单声明的脚本不存在：" + declaration.Path)
		}
		if len(content) == 0 || len(content) > limit || !utf8.Valid(content) || bytes.IndexByte(content, 0) >= 0 {
			return nil, kernel.BadAuthRequest("脚本清单声明的脚本超过大小限制或不是有效文本：" + declaration.Path)
		}
		total := 0
		for _, resourcePath := range declaration.ReadPackageFiles {
			content, ok, err := read(resourcePath, maxSkillScriptResourceBytes)
			if err != nil {
				return nil, err
			}
			if !ok {
				return nil, kernel.BadAuthRequest("脚本清单声明的资源文件不存在：" + resourcePath)
			}
			if !skillScriptTextFile(resourcePath) || len(content) == 0 || len(content) > maxSkillScriptResourceBytes || !skillScriptPlainText(string(content)) {
				return nil, kernel.BadAuthRequest("脚本资源必须是 1-128KB 的纯文本文件：" + resourcePath)
			}
			total += len(content)
			if total > maxSkillScriptResourceTotal {
				return nil, kernel.BadAuthRequest("单个脚本声明的资源文件总大小不能超过 256KB")
			}
		}
	}
	return manifest, nil
}

// SkillScriptManifestForVersion 读取指定冻结版本的脚本清单；没有清单返回 nil, nil。
// 调用方负责先确认当前用户或本轮运行可见该技能。
func (s *Service) SkillScriptManifestForVersion(skillID string, versionID string) (*SkillScriptManifest, error) {
	skill, err := s.repo.Skill(skillID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.BadAuthRequest("技能不存在或已删除")
	}
	if err != nil {
		return nil, err
	}
	snapshot, err := s.skillPackageManifest(skill, versionID)
	if err != nil {
		return nil, err
	}
	return s.skillScriptManifest(snapshot)
}

// SkillScriptPackageEntry 是后台审核时单个脚本声明与文件信息的核对结果。
type SkillScriptPackageEntry struct {
	Declaration SkillScriptDeclaration
	SHA256      string
	Size        int64
	Available   bool
}

// SkillScriptPackage 是某个冻结版本的脚本清单审核快照。
type SkillScriptPackage struct {
	SkillID        string
	VersionID      string
	VersionLabel   string
	ManifestSHA256 string
	Manifest       *SkillScriptManifest
	Entries        []SkillScriptPackageEntry
}

// SkillScriptPackageForVersion 读取指定冻结版本的脚本清单、清单摘要和每个声明脚本的文件信息；
// 没有清单返回 nil, nil。调用方负责管理员权限校验，脚本原始字节仍由 SkillScriptSourceForVersion 核对。
func (s *Service) SkillScriptPackageForVersion(skillID string, versionID string) (*SkillScriptPackage, error) {
	skill, err := s.repo.SkillAnyStatus(skillID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.BadAuthRequest("技能不存在或已删除")
	}
	if err != nil {
		return nil, err
	}
	snapshot, err := s.skillPackageManifest(skill, versionID)
	if err != nil {
		return nil, err
	}
	manifest, digest, err := s.skillScriptManifestWithDigest(snapshot)
	if err != nil || manifest == nil {
		return nil, err
	}
	byPath := make(map[string]*model.SkillFile, len(snapshot.files))
	for index := range snapshot.files {
		byPath[snapshot.files[index].Path] = &snapshot.files[index]
	}
	pkg := &SkillScriptPackage{
		SkillID: skill.ID, VersionID: snapshot.version.ID, VersionLabel: snapshot.version.VersionLabel,
		ManifestSHA256: digest, Manifest: manifest, Entries: make([]SkillScriptPackageEntry, 0, len(manifest.Scripts)),
	}
	for _, declaration := range manifest.Scripts {
		entry := SkillScriptPackageEntry{Declaration: declaration}
		limit := maxSkillScriptPackageBytes
		if declaration.SandboxReady() {
			limit = maxSkillScriptSourceBytes
		}
		if file, ok := byPath[declaration.Path]; ok {
			entry.SHA256 = file.SHA256
			entry.Size = file.Size
			entry.Available = file.SkillVersionID == snapshot.version.ID && file.Kind == "code" && file.Size > 0 && file.Size <= int64(limit)
		}
		pkg.Entries = append(pkg.Entries, entry)
	}
	return pkg, nil
}

// SkillScriptSource 从技能当前冻结版本读取清单声明的脚本源码、协议类型与全部可读资源。
// 未在 scripts/manifest.json 声明的脚本不可执行；资源内容按冻结版本的摘要逐一核对。
func (s *Service) SkillScriptSource(userID string, skillID string, scriptPath string) (*SkillScriptSource, error) {
	snapshot, err := s.loadSkillPackageSnapshot(userID, skillID)
	if err != nil {
		return nil, err
	}
	return s.skillScriptSourceFromSnapshot(snapshot, scriptPath)
}

// SkillScriptSourceForVersion 从指定冻结版本读取清单声明的脚本源码与可读资源，供后台审核、
// 导出执行器清单和同步探测使用；调用方负责管理员权限校验，运行期仍走 SkillScriptSource。
func (s *Service) SkillScriptSourceForVersion(skillID string, versionID string, scriptPath string) (*SkillScriptSource, error) {
	skill, err := s.repo.SkillAnyStatus(skillID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.BadAuthRequest("技能不存在或已删除")
	}
	if err != nil {
		return nil, err
	}
	snapshot, err := s.skillPackageManifest(skill, versionID)
	if err != nil {
		return nil, err
	}
	return s.skillScriptSourceFromSnapshot(snapshot, scriptPath)
}

func (s *Service) skillScriptSourceFromSnapshot(snapshot *skillPackageSnapshot, scriptPath string) (*SkillScriptSource, error) {
	manifest, err := s.skillScriptManifest(snapshot)
	if err != nil {
		return nil, err
	}
	if manifest == nil {
		return nil, kernel.BadAuthRequest("该技能未提供可执行脚本清单")
	}
	declaration, ok := manifest.Script(scriptPath)
	if !ok {
		return nil, kernel.BadAuthRequest("脚本未在技能清单中声明")
	}
	byPath := make(map[string]*model.SkillFile, len(snapshot.files))
	for index := range snapshot.files {
		byPath[snapshot.files[index].Path] = &snapshot.files[index]
	}
	limit := maxSkillScriptPackageBytes
	if declaration.SandboxReady() {
		limit = maxSkillScriptSourceBytes
	}
	scriptFile, ok := byPath[declaration.Path]
	if !ok || scriptFile.Kind != "code" || scriptFile.Size <= 0 || scriptFile.Size > int64(limit) {
		return nil, kernel.BadAuthRequest("技能清单声明的脚本不可用")
	}
	content, err := s.readSkillPackageSnapshotEntry(snapshot, declaration.Path)
	if err != nil {
		return nil, err
	}
	if len(content) == 0 || len(content) > limit || !utf8.Valid(content) || bytes.IndexByte(content, 0) >= 0 {
		return nil, kernel.BadAuthRequest("技能脚本不可用，请检查文件类型、大小与编码")
	}
	digest := sha256.Sum256(content)
	if hex.EncodeToString(digest[:]) != scriptFile.SHA256 {
		return nil, fmt.Errorf("技能 %s 脚本摘要不一致", snapshot.skill.ID)
	}
	resources := make([]SkillScriptResource, 0, len(declaration.ReadPackageFiles))
	total := 0
	for _, resourcePath := range declaration.ReadPackageFiles {
		file, ok := byPath[resourcePath]
		if !ok || !skillScriptTextFile(resourcePath) || file.Size <= 0 || file.Size > maxSkillScriptResourceBytes {
			return nil, kernel.BadAuthRequest("技能脚本声明的资源文件不可用")
		}
		data, err := s.readSkillPackageSnapshotEntry(snapshot, resourcePath)
		if err != nil {
			return nil, err
		}
		if len(data) == 0 || len(data) > maxSkillScriptResourceBytes || !skillScriptPlainText(string(data)) {
			return nil, kernel.BadAuthRequest("技能脚本声明的资源文件必须是纯文本")
		}
		sum := sha256.Sum256(data)
		resourceDigest := hex.EncodeToString(sum[:])
		if resourceDigest != file.SHA256 {
			return nil, fmt.Errorf("技能 %s 脚本资源摘要不一致", snapshot.skill.ID)
		}
		total += len(data)
		if total > maxSkillScriptResourceTotal {
			return nil, kernel.BadAuthRequest("技能脚本声明的资源文件总大小超过限制")
		}
		resources = append(resources, SkillScriptResource{Path: resourcePath, SHA256: resourceDigest, Content: string(data)})
	}
	return &SkillScriptSource{
		SkillID: snapshot.skill.ID, VersionID: snapshot.version.ID, Declaration: declaration,
		SHA256: scriptFile.SHA256, Source: string(content), Resources: resources,
	}, nil
}

func (s *Service) skillScriptManifest(snapshot *skillPackageSnapshot) (*SkillScriptManifest, error) {
	manifest, _, err := s.skillScriptManifestWithDigest(snapshot)
	return manifest, err
}

func (s *Service) skillScriptManifestWithDigest(snapshot *skillPackageSnapshot) (*SkillScriptManifest, string, error) {
	var manifestFile *model.SkillFile
	for index := range snapshot.files {
		if snapshot.files[index].Path == SkillScriptManifestPath {
			manifestFile = &snapshot.files[index]
			break
		}
	}
	if manifestFile == nil {
		return nil, "", nil
	}
	raw, err := s.readSkillPackageSnapshotEntry(snapshot, SkillScriptManifestPath)
	if err != nil {
		return nil, "", err
	}
	sum := sha256.Sum256(raw)
	if hex.EncodeToString(sum[:]) != manifestFile.SHA256 {
		return nil, "", fmt.Errorf("技能 %s 脚本清单摘要不一致", snapshot.skill.ID)
	}
	manifest, err := ParseSkillScriptManifest(raw)
	if err != nil {
		return nil, "", err
	}
	return manifest, manifestFile.SHA256, nil
}

// skillScriptPlainText 与沙箱协议的纯文本规则一致：拒绝除换行、回车、制表符外的控制字符。
func skillScriptPlainText(value string) bool {
	if !utf8.ValidString(value) {
		return false
	}
	for _, r := range value {
		if r == '\n' || r == '\r' || r == '\t' {
			continue
		}
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func skillScriptTextFile(filePath string) bool {
	switch skillFileKind(filePath) {
	case "markdown", "text", "code":
		return true
	default:
		return false
	}
}
