package skills

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

// AdminNotice 是技能域向后台管理员发出的提醒，由组合根负责持久化和外部推送。
type AdminNotice struct {
	Kind       string
	DedupeKey  string
	Title      string
	Body       string
	TargetType string
	TargetID   string
	Link       string
}

func (s *Service) notifyAdmin(ctx context.Context, notice AdminNotice) {
	if s.adminNotifier == nil {
		return
	}
	s.adminNotifier(ctx, notice)
}

// SkillUpdateSummary 描述候选包相对在线版本的文件变化，供管理员审核时快速判断影响范围。
type SkillUpdateSummary struct {
	Added         []string `json:"added,omitempty"`
	Modified      []string `json:"modified,omitempty"`
	Removed       []string `json:"removed,omitempty"`
	AddedCount    int      `json:"addedCount"`
	ModifiedCount int      `json:"modifiedCount"`
	RemovedCount  int      `json:"removedCount"`
	Note          string   `json:"note,omitempty"`
}

const skillUpdateSummaryPathLimit = 50

func skillUpdateSourceLabel(source string) string {
	switch source {
	case model.SkillUpdateSourceGitHub:
		return "GitHub 技能"
	case model.SkillUpdateSourceBuiltin:
		return "内置技能包"
	case model.SkillUpdateSourceEcommerceCurated:
		return "电商内置技能"
	case model.SkillUpdateSourceEcommerceInstalled:
		return "电商已安装技能"
	default:
		return "技能"
	}
}

// SkillUpdateSourceLabel 返回更新来源的展示名称，供组合根审核接口复用。
func SkillUpdateSourceLabel(source string) string {
	return skillUpdateSourceLabel(source)
}

func skillUpdateNoticeBody(source string, candidate *model.SkillUpdateCandidate, summary SkillUpdateSummary) string {
	parts := []string{skillUpdateSourceLabel(source) + "检测到新版本，等待管理员审核后才会生效。"}
	if candidate.CandidateVersionLabel != "" {
		parts = append(parts, "候选版本："+candidate.CandidateVersionLabel)
	}
	if candidate.CandidateCommit != "" {
		parts = append(parts, "提交："+shortCommit(candidate.CandidateCommit))
	}
	if summary.Note != "" {
		parts = append(parts, summary.Note)
	} else {
		parts = append(parts, "文件变化：新增 "+itoa(summary.AddedCount)+" 个，修改 "+itoa(summary.ModifiedCount)+" 个，删除 "+itoa(summary.RemovedCount)+" 个")
	}
	return strings.Join(parts, "；")
}

func itoa(value int) string {
	if value == 0 {
		return "0"
	}
	negative := value < 0
	if negative {
		value = -value
	}
	digits := make([]byte, 0, 12)
	for value > 0 {
		digits = append([]byte{byte('0' + value%10)}, digits...)
		value /= 10
	}
	if negative {
		return "-" + string(digits)
	}
	return string(digits)
}

func (s *Service) skillUpdateSummary(skill *model.Skill, archive skillPackageArchive) SkillUpdateSummary {
	summary := SkillUpdateSummary{}
	current := map[string]string{}
	if skill.CurrentVersionID != "" {
		if files, err := s.repo.SkillFiles(skill.CurrentVersionID); err == nil {
			for _, file := range files {
				current[file.Path] = file.SHA256
			}
		}
	}
	for _, filePath := range sortedSkillPaths(archive.Files) {
		digest := sha256.Sum256(archive.Files[filePath])
		hash := hex.EncodeToString(digest[:])
		oldHash, exists := current[filePath]
		if !exists {
			summary.AddedCount++
			if len(summary.Added) < skillUpdateSummaryPathLimit {
				summary.Added = append(summary.Added, filePath)
			}
			continue
		}
		if oldHash != hash {
			summary.ModifiedCount++
			if len(summary.Modified) < skillUpdateSummaryPathLimit {
				summary.Modified = append(summary.Modified, filePath)
			}
		}
	}
	for filePath := range current {
		if _, exists := archive.Files[filePath]; exists {
			continue
		}
		summary.RemovedCount++
		if len(summary.Removed) < skillUpdateSummaryPathLimit {
			summary.Removed = append(summary.Removed, filePath)
		}
	}
	sort.Strings(summary.Removed)
	return summary
}

// stagePackageUpdateCandidate 把候选包写到暂存位置并登记待审核候选；在线版本保持不变。
// 只有新建候选时才通知管理员，重复检测到同一内容不会重复提醒。
func (s *Service) stagePackageUpdateCandidate(ctx context.Context, skill *model.Skill, archive skillPackageArchive, source string, commit string) error {
	// 大包在落盘前先排除已知内容，入库时仍会在同一事务中锁定并复核线上版本。
	known, err := s.repo.WithContext(ctx).HasSkillUpdateCandidate(skill.ID, source, skill.CurrentVersionID, skill.ContentHash, archive.ContentHash)
	if err != nil || known {
		return err
	}
	versionID := kernel.NewID()
	packageKey, _, _, err := s.persistSkillArchive(skill.ID, versionID, archive, commit)
	if err != nil {
		return err
	}
	label := archive.Metadata.Version
	if label == "" {
		label = "1"
		if commit != "" {
			label = shortCommit(commit)
		}
	}
	summary := s.skillUpdateSummary(skill, archive)
	summaryJSON, err := json.Marshal(summary)
	if err != nil {
		_ = os.Remove(filepath.Join(s.dataDir, "skill-packages", filepath.FromSlash(packageKey)))
		return err
	}
	candidate := &model.SkillUpdateCandidate{
		ID: kernel.NewID(), SkillID: skill.ID, SkillName: skill.Name, Source: source,
		CurrentVersionID: skill.CurrentVersionID, CurrentContentHash: skill.ContentHash,
		CandidateVersionID: versionID, CandidateVersionLabel: label,
		CandidateContentHash: archive.ContentHash, CandidateCommit: commit,
		PackageKey: "skill-packages/" + packageKey, FileCount: len(archive.Files), TotalBytes: archive.TotalBytes,
		SummaryJSON: string(summaryJSON), PayloadJSON: "{}",
		Status: model.SkillUpdateCandidatePending, DetectedAt: time.Now().UTC(),
	}
	superseded, created, err := s.repo.UpsertSkillUpdateCandidate(candidate)
	if err != nil {
		s.removeStagedSkillUpdateFile(candidate)
		return err
	}
	if !created {
		s.removeStagedSkillUpdateFile(candidate)
		return nil
	}
	for index := range superseded {
		s.removeStagedSkillUpdateFile(&superseded[index])
	}
	s.notifyAdmin(ctx, AdminNotice{
		Kind: "skill_update", DedupeKey: "skill_update:" + candidate.ID,
		Title:      "技能有新版本待审核：" + skill.Name,
		Body:       skillUpdateNoticeBody(source, candidate, summary),
		TargetType: "skill_update", TargetID: candidate.ID, Link: "/admin/skill-updates",
	})
	return nil
}

func (s *Service) removeStagedSkillUpdateFile(candidate *model.SkillUpdateCandidate) {
	if candidate == nil {
		return
	}
	key := strings.TrimSpace(candidate.PackageKey)
	if !strings.HasPrefix(key, "skill-packages/") {
		return
	}
	clean := path.Clean(strings.ReplaceAll(key, "\\", "/"))
	if clean == ".." || strings.HasPrefix(clean, "../") || strings.HasPrefix(clean, "/") {
		return
	}
	_ = os.Remove(filepath.Join(s.dataDir, filepath.FromSlash(clean)))
}

// RemoveStagedSkillUpdateFile 供审核拒绝时清理候选暂存包。
func (s *Service) RemoveStagedSkillUpdateFile(candidate *model.SkillUpdateCandidate) {
	s.removeStagedSkillUpdateFile(candidate)
}

func (s *Service) readStagedSkillArchive(candidate *model.SkillUpdateCandidate) (skillPackageArchive, error) {
	key := strings.TrimSpace(candidate.PackageKey)
	if !strings.HasPrefix(key, "skill-packages/") {
		return skillPackageArchive{}, kernel.WrapAppError(http.StatusConflict, "更新候选暂存包缺失，请重新检查更新", nil)
	}
	clean := path.Clean(strings.ReplaceAll(key, "\\", "/"))
	if clean == ".." || strings.HasPrefix(clean, "../") || strings.HasPrefix(clean, "/") {
		return skillPackageArchive{}, kernel.WrapAppError(http.StatusConflict, "更新候选暂存包无效，请重新检查更新", nil)
	}
	data, err := os.ReadFile(filepath.Join(s.dataDir, filepath.FromSlash(clean)))
	if errors.Is(err, os.ErrNotExist) {
		return skillPackageArchive{}, kernel.WrapAppError(http.StatusConflict, "更新候选暂存包缺失，请重新检查更新", nil)
	}
	if err != nil {
		return skillPackageArchive{}, err
	}
	archive, err := archiveFromZip(data, "")
	if err != nil {
		return skillPackageArchive{}, kernel.WrapAppError(http.StatusConflict, "更新候选暂存包无效，请重新检查更新", err)
	}
	if archive.ContentHash != candidate.CandidateContentHash {
		return skillPackageArchive{}, kernel.WrapAppError(http.StatusConflict, "更新候选内容校验不一致，请重新检查更新", nil)
	}
	return archive, nil
}

// ApplySkillUpdateCandidate 把已审核通过的技能包候选切换为在线版本。
// 以候选检测时记录的当前版本为基线做乐观锁，基线变化时返回冲突，不会覆盖管理员的手工修改。
func (s *Service) ApplySkillUpdateCandidate(actor *model.User, candidate *model.SkillUpdateCandidate) (*model.Skill, error) {
	if err := s.requireSkillAdmin(actor); err != nil {
		return nil, err
	}
	if candidate == nil {
		return nil, kernel.BadAuthRequest("更新候选不存在")
	}
	sourceType := ""
	switch candidate.Source {
	case model.SkillUpdateSourceGitHub:
		sourceType = "github"
	case model.SkillUpdateSourceBuiltin:
		sourceType = "builtin"
	default:
		return nil, kernel.BadAuthRequest("该更新候选不支持技能包审核")
	}
	skill, err := s.repo.SkillAnyStatus(candidate.SkillID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NotFound("技能不存在或已删除")
	}
	if err != nil {
		return nil, err
	}
	if skill.CurrentVersionID != candidate.CurrentVersionID || skill.ContentHash != candidate.CurrentContentHash {
		return nil, kernel.WrapAppError(http.StatusConflict, "技能当前版本已变化，请重新检查更新后再审核", nil)
	}
	commit := candidate.CandidateCommit
	if candidate.Source == model.SkillUpdateSourceBuiltin && skill.SourceType == "github" {
		curated, checkErr := matchesCuratedSkill(skill)
		if checkErr != nil || !curated {
			return nil, kernel.NewAppError(http.StatusConflict, "内置技能来源已变化，请重新检查")
		}
		sourceType = skill.SourceType
	}
	if skill.SourceType != sourceType || candidate.CandidateVersionID == "" || strings.ContainsAny(candidate.CandidateVersionID, "/\\:") ||
		candidate.PackageKey != "skill-packages/"+skill.ID+"/"+candidate.CandidateVersionID+".zip" {
		return nil, kernel.WrapAppError(http.StatusConflict, "更新来源或暂存版本已变化，请重新检查", nil)
	}
	if candidate.Source == model.SkillUpdateSourceBuiltin && skill.AdminContentEditedAt != nil {
		return nil, kernel.WrapAppError(http.StatusConflict, "技能内容已被管理员手动编辑，不能覆盖", nil)
	}
	archive, err := s.readStagedSkillArchive(candidate)
	if err != nil {
		return nil, err
	}
	versionID := strings.TrimSpace(candidate.CandidateVersionID)
	if versionID == "" {
		return nil, kernel.WrapAppError(http.StatusConflict, "更新候选缺少暂存版本，请重新检查更新", nil)
	}
	packageKey := strings.TrimPrefix(strings.TrimSpace(candidate.PackageKey), "skill-packages/")
	label := strings.TrimSpace(candidate.CandidateVersionLabel)
	if label == "" {
		label = "1"
		if candidate.CandidateCommit != "" {
			label = shortCommit(candidate.CandidateCommit)
		}
	}
	version := &model.SkillVersion{
		ID: versionID, SkillID: skill.ID, VersionLabel: label, ContentHash: archive.ContentHash,
		EntryPath: "SKILL.md", PackageKey: packageKey, FileCount: len(archive.Files), TotalBytes: archive.TotalBytes,
		SourceCommit: commit,
	}
	files := skillVersionFiles(versionID, archive.Files)
	write := repository.SkillVersionWrite{BaseVersionID: skill.CurrentVersionID, BaseSourceType: skill.SourceType, BaseContentHash: skill.ContentHash}
	skill.Instruction = string(archive.Files["SKILL.md"])
	applySkillArchiveVersion(skill, version, archive, sourceType, skill.SourceURL, skill.SourceRef, skill.SourceSubdir, commit, skill.AutoUpdate)
	applied, err := s.repo.CommitSkillVersion(skill, version, files, write)
	if err != nil {
		return nil, err
	}
	if !applied {
		return nil, kernel.WrapAppError(http.StatusConflict, "技能当前版本已变化，请重新检查更新后再审核", nil)
	}
	return skill, nil
}

// CheckSkillUpdates 复用定时检测流程，允许管理员检查没有开启自动检测的 GitHub 技能。
func (s *Service) CheckSkillUpdates(ctx context.Context, actor *model.User, id string) (bool, error) {
	skill, err := s.adminSkill(actor, id)
	if err != nil {
		return false, err
	}
	if skill.SourceType != "github" || skill.Status != model.SkillStatusEnabled {
		return false, kernel.BadAuthRequest("请选择已启用的 GitHub 技能")
	}
	if err := s.syncGitHubSkillWithContext(ctx, skill, nil); err != nil {
		return false, kernel.WrapAppError(http.StatusBadGateway, "检查 GitHub 技能更新失败，请稍后重试", err)
	}
	current, err := s.adminSkill(actor, id)
	if err != nil {
		return false, err
	}
	if current.CurrentVersionID != skill.CurrentVersionID || current.ContentHash != skill.ContentHash {
		return false, skillVersionConflict(current.CurrentVersionID)
	}
	return s.repo.HasPendingSkillPackageUpdate(current)
}

func (s *Service) rollbackArchive(skill *model.Skill, targetID string) (skillPackageArchive, string, error) {
	var empty skillPackageArchive
	invalid := kernel.NewAppError(http.StatusConflict, "历史版本缺失、归属不符或未通过完整性校验")
	snapshot, err := s.skillPackageManifest(skill, targetID)
	if err != nil || snapshot.legacy {
		return empty, "", invalid
	}
	version := snapshot.version
	if version.PackageKey != skill.ID+"/"+targetID+".zip" || strings.ContainsAny(skill.ID+targetID, "/\\:") || skill.ID == ".." || skill.ID == "." {
		return empty, "", invalid
	}
	contents, err := readSkillArchiveEntries(s.dataDir, version.PackageKey)
	if err != nil || len(contents) != len(snapshot.files) {
		return empty, "", invalid
	}
	for _, file := range snapshot.files {
		content, ok := contents[file.Path]
		if !ok || verifySkillFileContents(skill.ID, file, content) != nil {
			return empty, "", invalid
		}
	}
	archive, err := finalizeSkillArchive(contents, skillPackageMetadata{Name: skill.Name, Description: skill.Description, Version: version.VersionLabel})
	if err != nil || archive.ContentHash != version.ContentHash || archive.TotalBytes != version.TotalBytes {
		return empty, "", invalid
	}
	return archive, version.SourceCommit, nil
}

// 回滚复制已校验的内容，分配新版本及文件标识。旧版本的脚本执行审批不能在回滚后重新生效。
func (s *Service) RollbackSkillVersion(actor *model.User, id, currentID, targetID string, audit *model.AdminAuditEvent) (string, error) {
	skill, err := s.adminSkill(actor, id)
	if err != nil {
		return "", err
	}
	if currentID == "" || targetID == "" || currentID == targetID || audit == nil {
		return "", kernel.BadAuthRequest("请指定当前版本和不同的历史版本")
	}
	if skill.CurrentVersionID != currentID {
		return "", skillVersionConflict(skill.CurrentVersionID)
	}
	archive, commit, err := s.rollbackArchive(skill, targetID)
	if err != nil {
		return "", err
	}
	if archive.ContentHash == skill.ContentHash {
		return "", kernel.NewAppError(http.StatusConflict, "所选版本与在线内容一致，无需回滚")
	}
	key, version, files, err := s.persistSkillArchive(skill.ID, kernel.NewID(), archive, commit)
	if err != nil {
		return "", err
	}
	write := repository.SkillVersionWrite{BaseVersionID: currentID, BaseSourceType: skill.SourceType, BaseContentHash: skill.ContentHash}
	version.VersionLabel = archive.Metadata.Version
	skill.Instruction = string(archive.Files["SKILL.md"])
	applySkillArchiveVersion(skill, version, archive, skill.SourceType, skill.SourceURL, skill.SourceRef, skill.SourceSubdir, commit, skill.AutoUpdate)
	var retired []model.SkillUpdateCandidate
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		applied, err := tx.CommitSkillVersion(skill, version, files, write)
		if err != nil {
			return err
		}
		if !applied {
			return skillVersionConflict("")
		}
		var ok bool
		retired, ok, err = tx.RetireSkillUpdateCandidates(skill.ID)
		if err != nil {
			return err
		}
		if !ok {
			return kernel.NewAppError(http.StatusConflict, "技能更新正在审核，请稍后重试")
		}
		return tx.AppendAdminAudit(audit)
	})
	if err != nil {
		_ = os.Remove(filepath.Join(s.dataDir, "skill-packages", filepath.FromSlash(key)))
		return "", err
	}
	for i := range retired {
		s.removeStagedSkillUpdateFile(&retired[i])
	}
	return version.ID, nil
}
