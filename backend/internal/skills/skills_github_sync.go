package skills

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"yingce/backend/builtin"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
)

type githubBranchHead struct {
	commit string
	err    error
}

type githubBranchHeads map[[2]string]githubBranchHead

func (heads githubBranchHeads) resolve(ctx context.Context, client *http.Client, spec githubSkillSpec) (string, error) {
	key := [2]string{strings.ToLower(spec.Owner + "/" + spec.Repo), spec.Ref}
	if head, ok := heads[key]; ok {
		return head.commit, head.err
	}
	commit, _, err := resolveGitHubSkillRef(ctx, client, spec)
	if heads != nil {
		heads[key] = githubBranchHead{commit: commit, err: err}
	}
	return commit, err
}

func matchesCuratedSkill(skill *model.Skill) (bool, error) {
	if skill.Source != 3 || skill.SourceType != "github" || skill.OwnerID != "yingce-system" {
		return false, nil
	}
	entries, err := builtin.CuratedSkills()
	if err != nil {
		return false, err
	}
	for _, entry := range entries {
		if entry.Key == skill.ID && skill.SourceURL == "https://github.com/"+entry.Repo && skill.SourceRef == entry.Ref && skill.SourceSubdir == entry.Subdir {
			return true, nil
		}
	}
	return false, kernel.Forbidden("技能来源与平台行业目录不符")
}

func (s *Service) syncGitHubSkillPackage(ctx context.Context, skill *model.Skill, curated bool, heads githubBranchHeads) error {
	spec, err := parseGitHubSkillURL(skill.SourceURL, skill.SourceRef, skill.SourceSubdir)
	if err != nil {
		return err
	}
	client := &http.Client{Timeout: 2 * time.Minute}
	commit, err := heads.resolve(ctx, client, spec)
	if err != nil {
		return err
	}
	now := time.Now()
	updates := map[string]any{"sync_status": "synced", "sync_error": "", "last_checked_at": now}
	saveCheck := func() error {
		pending, err := s.repo.WithContext(ctx).HasPendingSkillPackageUpdate(skill)
		if err != nil {
			return err
		}
		if pending {
			updates["sync_status"] = "update_available"
		}
		_, err = s.repo.ApplyGitHubSkillSync(skill, updates, nil, nil, "", "")
		return err
	}
	if commit == skill.SourceCommit {
		return saveCheck()
	}
	var archive skillPackageArchive
	if curated {
		archive, err = fetchCuratedGitHubSkillAtCommit(ctx, client, spec, skill.ID, commit)
	} else {
		archive, err = fetchGitHubSkillAtCommit(ctx, client, spec, commit)
	}
	if err != nil {
		return err
	}
	updates["source_commit"], updates["last_synced_at"] = commit, now
	if archive.ContentHash == skill.ContentHash {
		return saveCheck()
	}
	// 内容有变化时只暂存候选并提醒管理员，审核通过前不改动在线版本。
	if err := s.stagePackageUpdateCandidate(ctx, skill, archive, model.SkillUpdateSourceGitHub, commit); err != nil {
		return err
	}
	return saveCheck()
}

func fetchCuratedGitHubSkillAtCommit(ctx context.Context, client *http.Client, spec githubSkillSpec, key, commit string) (skillPackageArchive, error) {
	tree, err := fetchGitHubRepositoryTree(ctx, client, spec, commit)
	if err != nil {
		return skillPackageArchive{}, err
	}
	var rootFiles []string
	for _, entry := range tree.Tree {
		if entry.Type != "tree" && !strings.Contains(entry.Path, "/") {
			rootFiles = append(rootFiles, entry.Path)
		}
	}
	names, err := builtin.ReviewedCuratedLegalFileNames(key, rootFiles)
	if err != nil {
		return skillPackageArchive{}, err
	}
	archive, err := fetchGitHubSkillTree(ctx, client, spec, commit, spec.Subdir, tree)
	if err != nil {
		return skillPackageArchive{}, err
	}
	for _, name := range names {
		content, err := fetchCuratedLegalFile(ctx, client, spec, commit, name)
		if err != nil {
			return skillPackageArchive{}, err
		}
		if err := builtin.ValidateCuratedLegalFile(key, name, content); err != nil {
			return skillPackageArchive{}, err
		}
		if nested, exists := archive.Files[name]; exists {
			if err := builtin.ValidateCuratedLegalFile(key, name, nested); err != nil {
				return skillPackageArchive{}, fmt.Errorf("技能子目录与仓库根目录的 %s 有冲突：%w", name, err)
			}
		}
		archive.Files[name] = content
	}
	archive.ContentHash, archive.TotalBytes = contentHashAndSize(archive.Files)
	if len(archive.Files) > maxSkillPackageFiles || archive.TotalBytes > maxSkillPackageBytes {
		return skillPackageArchive{}, kernel.BadAuthRequest("含许可的技能包超过文件数或大小限制")
	}
	return archive, nil
}

func fetchCuratedLegalFile(ctx context.Context, client *http.Client, spec githubSkillSpec, commit, name string) ([]byte, error) {
	response, _, err := openGitHubSkillFile(ctx, client, spec, commit, name, true)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	switch response.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound, http.StatusGone:
		return nil, fmt.Errorf("GitHub 根目录缺少许可文件 %s，需要重新审核", name)
	default:
		return nil, fmt.Errorf("读取 GitHub 根目录许可文件 %s 失败 HTTP %d", name, response.StatusCode)
	}
	content, err := io.ReadAll(io.LimitReader(response.Body, maxSkillFileBytes+1))
	if err != nil {
		return nil, err
	}
	if len(content) > maxSkillFileBytes {
		return nil, fmt.Errorf("许可文件 %s 超过 8MB，需要重新审核", name)
	}
	return content, nil
}
