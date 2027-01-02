package skills

import (
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"log"
	"maps"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	builtinAssets "yingce/backend/builtin"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

var builtinSkillFiles = builtinAssets.FS

var builtinCoverPath = regexp.MustCompile(`^/([a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+\.(webp|png|jpe?g|avif)$`)

var builtinSkillCovers = sync.OnceValues(func() (map[string]string, error) {
	data, err := builtinSkillFiles.ReadFile("curated/covers.json")
	if err != nil {
		return nil, err
	}
	var covers map[string]string
	if err := json.Unmarshal(data, &covers); err != nil {
		return nil, err
	}
	for skillID, cover := range covers {
		if !builtinCoverPath.MatchString(cover) {
			return nil, fmt.Errorf("内置技能 %s 的封面路径无效: %q", skillID, cover)
		}
	}
	return covers, nil
})

type builtinSkillMetadata struct {
	Name             string
	Description      string
	SkillID          string
	Version          string
	Author           string
	Owner            string
	AuthorAvatarURL  string
	Tag              string
	SortWeight       int
	Source           int
	CreatedAt        time.Time
	UpdatedAt        time.Time
	InitialLike      int64
	InitialAdded     int64
	ExtraInfo        string
	ShowcaseMediaRaw string
}

type builtinSkillPackage struct {
	skill   model.Skill
	archive skillPackageArchive
}

const curatedReleaseSetting = "skills.curated.release-content-v1"

// EnsureBuiltinSkills syncs embedded Markdown packages to the catalog and version tables.
// User relationships remain in their own table and are not changed by catalog updates.
func (s *Service) EnsureBuiltinSkills() error {
	packages, err := loadBuiltinSkillPackages(nil)
	if err != nil {
		return err
	}
	if len(packages) == 0 {
		return fmt.Errorf("内置技能目录为空")
	}
	if s.repo == nil {
		return nil
	}

	ids := make([]string, 0, len(packages))
	release := make(map[string]string)
	for _, item := range packages {
		ids = append(ids, item.skill.ID)
		if item.skill.SourceType == "github" {
			release[item.skill.ID] = item.archive.ContentHash
		}
	}
	// 精选包有发行版与远端两条来源。单独记住已检查的发行内容，避免服务重启后
	// 把原内置包误报为已采用的 GitHub 版本或管理员回滚版本的更新。
	stamp, err := s.repo.SystemSettingOptional(curatedReleaseSetting)
	if err != nil {
		return err
	}
	var previous map[string]string
	if stamp != nil {
		if err := json.Unmarshal([]byte(stamp.ValueJSON), &previous); err != nil || previous == nil {
			return fmt.Errorf("内置精选技能发行记录无效")
		}
	}
	existing, err := s.repo.SkillsByIDsAnyStatus(ids)
	if err != nil {
		return fmt.Errorf("读取内置技能目录失败: %w", err)
	}
	stored := make(map[string]model.Skill, len(existing))
	for _, skill := range existing {
		stored[skill.ID] = skill
	}
	for _, item := range packages {
		current, exists := stored[item.skill.ID]
		if !exists {
			deleted, err := s.repo.BuiltinSkillTombstoned(item.skill.ID)
			if err != nil {
				return err
			}
			if !deleted {
				if err := s.createSeedSkill(item); err != nil {
					return fmt.Errorf("初始化内置技能 %s 失败: %w", item.skill.ID, err)
				}
			}
			continue
		}
		if current.OwnerID != item.skill.OwnerID || current.Source != item.skill.Source || current.SourceType != item.skill.SourceType {
			continue
		}
		if current.AdminInfoEditedAt == nil && current.ShowcaseMediaJSON != item.skill.ShowcaseMediaJSON {
			if err := s.repo.BackfillBuiltinSkillShowcase(item.skill); err != nil {
				return err
			}
		}
		// 旧库可能只有正文，没有版本行。先冻结原文，不能借补齐档案直接采用新脚本。
		if current.CurrentVersionID == "" && current.AdminContentEditedAt == nil && strings.TrimSpace(current.Instruction) != "" {
			legacy, err := archiveFromMarkdown([]byte(current.Instruction), item.skill.Name, item.skill.Description)
			if err != nil {
				return fmt.Errorf("读取内置技能 %s 原文失败: %w", current.ID, err)
			}
			if err := s.addSkillArchiveVersion(&current, legacy, current.SourceType, current.SourceURL, current.SourceRef, current.SourceSubdir, current.SourceCommit, current.AutoUpdate, repository.SkillVersionWrite{RequireUneditedContent: true}); err != nil {
				return fmt.Errorf("保留内置技能 %s 原文失败: %w", current.ID, err)
			}
		}
		if item.skill.SourceType == "github" {
			if err := s.repo.UpdateCuratedSkillInfo(item.skill); err != nil {
				return err
			}
			if previous[current.ID] == item.archive.ContentHash && current.CurrentVersionID != "" {
				continue
			}
			if previous[current.ID] == "" && current.ContentHash != item.archive.ContentHash {
				// 首次升级还没有发行记录，已存在于历史中的内置包不能倒推成新版本。
				known, err := s.repo.SkillHasVersionContent(current.ID, item.archive.ContentHash)
				if err != nil {
					return err
				}
				if known {
					continue
				}
			}
		} else if err := s.repo.UpdateBuiltinSkill(&item.skill); err != nil {
			return err
		}
		if current.AdminInfoEditedAt == nil {
			// 展示信息已按内置定义刷新，候选提醒沿用管理员此刻看到的名称和简介。
			current.Name, current.Description = item.skill.Name, item.skill.Description
		}
		if current.ContentHash == item.archive.ContentHash && current.CurrentVersionID != "" {
			continue
		}
		if current.AdminContentEditedAt != nil {
			continue
		}
		if current.CurrentVersionID == "" {
			// 没有任何历史正文或版本时才初始化首个文件包。
			current.Instruction = item.skill.Instruction
			if err := s.addSkillArchiveVersion(&current, item.archive, current.SourceType, current.SourceURL, current.SourceRef, current.SourceSubdir, item.skill.SourceCommit, current.AutoUpdate, repository.SkillVersionWrite{RequireUneditedContent: true}); err != nil {
				return fmt.Errorf("同步内置技能 %s 文件包失败: %w", item.skill.ID, err)
			}
			continue
		}
		// 内置技能包有变化时只暂存候选并提醒管理员，审核通过前保持在线版本不变。
		if err := s.stagePackageUpdateCandidate(context.Background(), &current, item.archive, model.SkillUpdateSourceBuiltin, item.skill.SourceCommit); err != nil {
			return fmt.Errorf("暂存内置技能 %s 更新候选失败: %w", item.skill.ID, err)
		}
	}
	if !maps.Equal(previous, release) {
		raw, err := json.Marshal(release)
		if err != nil {
			return err
		}
		if err := s.repo.SaveSystemSetting(&model.SystemSetting{Key: curatedReleaseSetting, ValueJSON: string(raw), UpdatedBy: "yingce-system"}); err != nil {
			return err
		}
	}
	return s.repo.RetireBuiltinSkillCatalog("skills.retired-pre-curated-catalog-v1", retiredBuiltinSkillIDs)
}

func (s *Service) createSeedSkill(item builtinSkillPackage) error {
	skill := &item.skill
	packageKey, version, files, err := s.persistSkillArchive(skill.ID, kernel.NewID(), item.archive, skill.SourceCommit)
	if err != nil {
		return err
	}
	version.VersionLabel = item.archive.Metadata.Version
	if version.VersionLabel == "" {
		version.VersionLabel = shortCommit(skill.SourceCommit)
	}
	applySkillArchiveVersion(skill, version, item.archive, skill.SourceType, skill.SourceURL, skill.SourceRef, skill.SourceSubdir, skill.SourceCommit, skill.AutoUpdate)
	skill.LastCheckedAt, skill.LastSyncedAt = nil, nil
	created, err := s.repo.CreateSeedSkillWithPackage(skill, version, files)
	if err != nil || !created {
		_ = os.Remove(filepath.Join(s.dataDir, "skill-packages", filepath.FromSlash(packageKey)))
	}
	return err
}

func loadBuiltinSkillPackages(tombstones interface {
	BuiltinSkillTombstoned(string) (bool, error)
}) ([]builtinSkillPackage, error) {
	packages, err := loadBuiltinSkillPackagesFromFS(builtinSkillFiles, tombstones)
	if err != nil {
		return nil, err
	}
	entries, err := builtinAssets.CuratedSkills()
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if tombstones != nil {
			deleted, err := tombstones.BuiltinSkillTombstoned(entry.Key)
			if err != nil {
				return nil, err
			}
			if deleted {
				continue
			}
		}
		base := path.Join("curated/packages", entry.Key)
		files, err := readBuiltinSkillFiles(builtinSkillFiles, base)
		if err != nil {
			return nil, fmt.Errorf("读取行业技能 %s 失败: %w", entry.Key, err)
		}
		if len(files["LICENSE"]) == 0 {
			return nil, fmt.Errorf("行业技能 %s 缺少 LICENSE", entry.Key)
		}
		metadata := parseSkillPackageMetadata(files["SKILL.md"])
		metadata.Name, metadata.Description = entry.Name, entry.Description
		archive, err := finalizeSkillArchive(files, metadata)
		if err != nil {
			return nil, fmt.Errorf("行业技能 %s 文件包无效: %w", entry.Key, err)
		}
		source := "https://github.com/" + entry.Repo
		packages = append(packages, builtinSkillPackage{skill: model.Skill{
			ID: entry.Key, OwnerID: "yingce-system", AuthorName: strings.SplitN(entry.Repo, "/", 2)[0], Name: entry.Name, Description: entry.Description,
			Instruction: string(files["SKILL.md"]), SourceType: "github", SourceURL: source, SourceRef: entry.Ref, SourceSubdir: entry.Subdir, SourceCommit: entry.Commit,
			Status: skillStatusEnabled, Source: 3, Tag: entry.Category, AutoUpdate: true, MarkdownURL: source,
		}, archive: archive})
	}
	covers, err := builtinSkillCovers()
	if err != nil {
		return nil, err
	}
	for index := range packages {
		skill := &packages[index].skill
		cover, ok := covers[skill.ID]
		if !ok {
			return nil, fmt.Errorf("内置技能 %s 缺少展示图", skill.ID)
		}
		media, err := json.Marshal([]SkillShowcaseMedia{{Type: "image", ShowcaseURL: cover}})
		if err != nil {
			return nil, err
		}
		skill.ShowcaseMediaJSON = string(media)
	}
	return packages, nil
}

func loadBuiltinSkillPackagesFromFS(filesystem fs.FS, tombstones interface {
	BuiltinSkillTombstoned(string) (bool, error)
}) ([]builtinSkillPackage, error) {
	entries, err := fs.ReadDir(filesystem, ".")
	if err != nil {
		return nil, fmt.Errorf("读取内置技能目录失败: %w", err)
	}
	packages := make([]builtinSkillPackage, 0, len(entries))
	seen := make(map[string]struct{}, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() || entry.Name() == "curated" {
			continue
		}
		skillID := strings.TrimSpace(entry.Name())
		if skillID == "" || utf8.RuneCountInString(skillID) > 80 || strings.ContainsAny(skillID, `/\\`) {
			return nil, fmt.Errorf("内置技能目录名非法: %q", entry.Name())
		}
		if _, exists := seen[skillID]; exists {
			return nil, fmt.Errorf("内置技能目录重复: %s", skillID)
		}
		seen[skillID] = struct{}{}

		base := skillID
		body, err := fs.ReadFile(filesystem, path.Join(base, "SKILL.md"))
		if err != nil {
			return nil, fmt.Errorf("读取内置技能 %s 入口文件失败: %w", skillID, err)
		}
		metadata, err := parseBuiltinSkillMetadata(body)
		if err != nil {
			return nil, fmt.Errorf("内置技能 %s 元数据无效: %w", skillID, err)
		}
		if metadata.SkillID != "" && metadata.SkillID != skillID {
			// The directory is a readable slug; skillId is the stable database key.
			stableID := metadata.SkillID
			if len(stableID) > 36 {
				return nil, fmt.Errorf("内置技能 %s 的 skillId 过长", skillID)
			}
			if _, exists := seen[stableID]; exists {
				return nil, fmt.Errorf("内置技能稳定 ID 重复: %s", stableID)
			}
			seen[stableID] = struct{}{}
			skillID = stableID
		}
		if tombstones != nil {
			deleted, err := tombstones.BuiltinSkillTombstoned(skillID)
			if err != nil {
				return nil, fmt.Errorf("检查内置技能 %s 删除记录失败: %w", skillID, err)
			}
			if deleted {
				continue
			}
		}
		metadata, err = normalizeBuiltinSkillMetadata(skillID, metadata)
		if err != nil {
			return nil, err
		}

		files, err := readBuiltinSkillFiles(filesystem, base)
		if err != nil {
			return nil, fmt.Errorf("读取内置技能 %s 文件失败: %w", skillID, err)
		}
		archive, err := finalizeSkillArchive(files, skillPackageMetadata{Name: metadata.Name, Description: metadata.Description, Version: metadata.Version})
		if err != nil {
			return nil, fmt.Errorf("内置技能 %s 文件包无效: %w", skillID, err)
		}

		showcaseMedia, err := parseBuiltinShowcaseMedia(metadata.ShowcaseMediaRaw)
		if err != nil {
			log.Printf("内置技能 %s 展示媒体无效，跳过加载: %v", skillID, err)
			continue
		}
		mediaJSON, err := json.Marshal(showcaseMedia)
		if err != nil {
			return nil, err
		}
		packages = append(packages, builtinSkillPackage{
			skill: model.Skill{
				ID: skillID, OwnerID: metadata.Owner, AuthorName: metadata.Author, AuthorAvatarURL: metadata.AuthorAvatarURL,
				Name: metadata.Name, Description: metadata.Description, Instruction: string(body),
				SourceType: "builtin", Status: skillStatusEnabled, Source: metadata.Source, Tag: metadata.Tag, SortWeight: metadata.SortWeight,
				IsPrivate: false, MarkdownURL: base + "/SKILL.md", ShowcaseMediaJSON: string(mediaJSON), ExtraInfo: metadata.ExtraInfo,
				InitialLikeCount: metadata.InitialLike, InitialAddedCount: metadata.InitialAdded,
				CreatedAt: metadata.CreatedAt, UpdatedAt: metadata.UpdatedAt,
			},
			archive: archive,
		})
	}
	return packages, nil
}

func readBuiltinSkillFiles(filesystem fs.FS, base string) (map[string][]byte, error) {
	files := make(map[string][]byte)
	err := fs.WalkDir(filesystem, base, func(filePath string, item fs.DirEntry, walkErr error) error {
		if walkErr != nil || item.IsDir() {
			return walkErr
		}
		relative, err := normalizeSkillPath(strings.TrimPrefix(filePath, base+"/"))
		if err != nil {
			return err
		}
		files[relative], err = fs.ReadFile(filesystem, filePath)
		return err
	})
	return files, err
}

func parseBuiltinShowcaseMedia(raw string) ([]SkillShowcaseMedia, error) {
	items := []SkillShowcaseMedia{}
	if strings.TrimSpace(raw) == "" {
		return items, nil
	}
	if !strings.HasPrefix(strings.TrimSpace(raw), "[") {
		return nil, fmt.Errorf("showcaseMedia 必须是数组")
	}
	var entries []map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &entries); err != nil {
		return nil, err
	}
	for index, entry := range entries {
		for _, field := range []struct{ snake, camel string }{
			{"showcase_uri", "showcaseUri"}, {"showcase_url", "showcaseUrl"},
		} {
			legacy, exists := entry[field.snake]
			if !exists {
				continue
			}
			if current, exists := entry[field.camel]; exists {
				var a, b string
				if err := json.Unmarshal(legacy, &a); err != nil {
					return nil, err
				}
				if err := json.Unmarshal(current, &b); err != nil {
					return nil, err
				}
				if a != b {
					return nil, fmt.Errorf("showcaseMedia[%d] 的 %s 与 %s 冲突", index, field.snake, field.camel)
				}
			}
			entry[field.camel] = legacy
		}
		data, err := json.Marshal(entry)
		if err != nil {
			return nil, err
		}
		var item SkillShowcaseMedia
		if err := json.Unmarshal(data, &item); err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, nil
}

func normalizeBuiltinSkillMetadata(skillID string, metadata builtinSkillMetadata) (builtinSkillMetadata, error) {
	if metadata.Owner == "" {
		metadata.Owner = "yingce-system"
	}
	if metadata.Author == "" {
		metadata.Author = "影策"
	}
	if metadata.Tag == "" {
		metadata.Tag = "others"
	}
	if metadata.Source == 0 {
		metadata.Source = 3
	}
	if metadata.Version == "" {
		metadata.Version = "1.0.0"
	}
	if metadata.CreatedAt.IsZero() {
		metadata.CreatedAt = time.Now().UTC()
	}
	if metadata.UpdatedAt.IsZero() {
		metadata.UpdatedAt = metadata.CreatedAt
	}
	if metadata.Name == "" || metadata.Description == "" {
		return metadata, fmt.Errorf("内置技能 %s 缺少 name 或 description", skillID)
	}
	if _, ok := skillCategoryLabels[metadata.Tag]; !ok {
		return metadata, fmt.Errorf("内置技能 %s 分类无效: %s", skillID, metadata.Tag)
	}
	if metadata.AuthorAvatarURL != "" && !validSkillURL(metadata.AuthorAvatarURL) {
		return metadata, fmt.Errorf("内置技能 %s 作者头像地址无效", skillID)
	}
	return metadata, nil
}

func parseBuiltinSkillMetadata(body []byte) (builtinSkillMetadata, error) {
	lines := strings.Split(strings.ReplaceAll(string(body), "\r\n", "\n"), "\n")
	if len(lines) < 3 || strings.TrimSpace(lines[0]) != "---" {
		return builtinSkillMetadata{}, fmt.Errorf("缺少 frontmatter")
	}
	metadata := builtinSkillMetadata{}
	inMetadata := false
	closed := false
	for index := 1; index < len(lines); index++ {
		line := lines[index]
		if strings.TrimSpace(line) == "---" {
			closed = true
			break
		}
		trimmed := strings.TrimSpace(line)
		key, value, ok := strings.Cut(trimmed, ":")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		value = yamlScalar(value)
		indent := len(line) - len(strings.TrimLeft(line, " \t"))
		if indent == 0 {
			inMetadata = key == "metadata"
			switch key {
			case "name":
				metadata.Name = value
			case "description":
				metadata.Description = value
			case "skillId":
				metadata.SkillID = value
			}
			continue
		}
		if !inMetadata {
			continue
		}
		switch key {
		case "skillId":
			metadata.SkillID = value
		case "version":
			metadata.Version = value
		case "author":
			metadata.Author = value
		case "owner":
			metadata.Owner = value
		case "authorAvatarUrl":
			metadata.AuthorAvatarURL = value
		case "tag":
			metadata.Tag = value
		case "sortWeight":
			metadata.SortWeight, _ = strconv.Atoi(value)
		case "source":
			metadata.Source, _ = strconv.Atoi(value)
		case "createdAt":
			metadata.CreatedAt = parseBuiltinTime(value)
		case "updatedAt":
			metadata.UpdatedAt = parseBuiltinTime(value)
		case "initialLikeCount":
			metadata.InitialLike, _ = strconv.ParseInt(value, 10, 64)
		case "initialAddedCount":
			metadata.InitialAdded, _ = strconv.ParseInt(value, 10, 64)
		case "extraInfo":
			metadata.ExtraInfo = value
		case "showcaseMedia":
			metadata.ShowcaseMediaRaw = value
		}
	}
	if !closed {
		return builtinSkillMetadata{}, fmt.Errorf("frontmatter 未闭合")
	}
	return metadata, nil
}

func parseBuiltinTime(value string) time.Time {
	value = strings.TrimSpace(value)
	if value == "" {
		return time.Time{}
	}
	if milliseconds, err := strconv.ParseInt(value, 10, 64); err == nil {
		return time.UnixMilli(milliseconds)
	}
	parsed, _ := time.Parse(time.RFC3339, value)
	return parsed
}

var builtinSeedSkillIDs = sync.OnceValues(func() ([]string, error) {
	packages, err := loadBuiltinSkillPackages(nil)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(packages))
	for _, item := range packages {
		ids = append(ids, item.skill.ID)
	}
	if len(ids) == 0 {
		return nil, kernel.BadAuthRequest("内置技能不能为空")
	}
	return ids, nil
})
