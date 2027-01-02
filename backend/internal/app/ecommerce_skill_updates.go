package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"yingce/backend/internal/ecommerceskills"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/skills"
)

const ecommerceSkillPackagePrefix = "ecommerce-skill-packages/"

// Release 指随发行包升级，候选绑定模板、规则、选章与许可的完整摘要。
type ecommerceCuratedUpdate struct {
	Commit   string `json:"commit"`
	Manifest string `json:"manifest,omitempty"`
	Release  bool   `json:"release,omitempty"`
	Seed     string `json:"seed"`
}

func shortEcommerceCommit(value string) string {
	if len(value) <= 12 {
		return value
	}
	return value[:12]
}

func (update ecommerceCuratedUpdate) snapshot(seed ecommerceskills.ManagedSkill) (ecommerceskills.ManagedSnapshot, error) {
	if update.Seed != creationHash(seed.Snapshot()) || update.Release && (update.Commit != seed.SourceCommit || update.Manifest != "") {
		return ecommerceskills.ManagedSnapshot{}, kernel.NewAppError(http.StatusConflict, "内置方法已变化，请重新检查更新")
	}
	if update.Release {
		return seed.Snapshot(), nil
	}
	if seed.Offline {
		return ecommerceskills.ManagedSnapshot{}, kernel.NewAppError(http.StatusConflict, "离线电商方法仅允许采用随版更新")
	}
	if update.Manifest == "" {
		return ecommerceskills.ManagedSnapshot{}, kernel.BadAuthRequest("上游方法缺少原文")
	}
	method, err := seed.WithSource([]byte(update.Manifest), update.Commit)
	if err != nil {
		return ecommerceskills.ManagedSnapshot{}, err
	}
	return method.Snapshot(), nil
}

func (s *Service) stageEcommerceCuratedCandidate(ctx context.Context, seed ecommerceskills.ManagedSkill, state ecommerceCuratedState, update ecommerceCuratedUpdate) error {
	update.Seed = creationHash(seed.Snapshot())
	snapshot, err := update.snapshot(seed)
	if err != nil {
		return err
	}
	payload, err := json.Marshal(update)
	if err != nil {
		return err
	}
	note := "上游电商策划方法有更新，审核后切换"
	if update.Release {
		note = "本次发版包含新版电商方法，审核前保留原版本"
		if state.Adopted == nil && seed.Offline {
			note = "本次发版新增离线电商方法，审核后启用"
		} else if state.Adopted == nil {
			note = "缺少可核对的上一版方法，已暂停使用，请审核后启用"
		}
	}
	summary, err := json.Marshal(skills.SkillUpdateSummary{Note: note})
	if err != nil {
		return err
	}
	candidate := &model.SkillUpdateCandidate{
		ID: kernel.NewID(), SkillID: seed.ID, SkillName: seed.Name, Source: model.SkillUpdateSourceEcommerceCurated,
		CurrentVersionID: state.Revision, CurrentContentHash: state.currentHash(),
		CandidateVersionID: kernel.NewID(), CandidateContentHash: creationHash(snapshot), CandidateCommit: update.Commit,
		CandidateVersionLabel: shortEcommerceCommit(update.Commit), FileCount: 1, TotalBytes: int64(len(snapshot.Method.Instructions)),
		SummaryJSON: string(summary), PayloadJSON: string(payload), Status: model.SkillUpdateCandidatePending, DetectedAt: time.Now().UTC(),
	}
	_, created, err := s.repo.UpsertEcommerceSkillUpdateCandidate(candidate, ecommerceCuratedPrefix+seed.ID, state.previous)
	if err != nil || !created {
		return err
	}
	s.notifyAdmin(ctx, adminNotice{
		Kind: "skill_update", DedupeKey: "skill_update:" + candidate.ID,
		Title:      "技能有新版本待审核：" + seed.Name,
		Body:       note + "。候选版本：" + candidate.CandidateVersionLabel,
		TargetType: "skill_update", TargetID: candidate.ID, Link: "/admin/skill-updates",
	})
	return nil
}

func (s *Service) applyEcommerceCuratedCandidate(candidate *model.SkillUpdateCandidate) (string, error) {
	var update ecommerceCuratedUpdate
	if err := json.Unmarshal([]byte(candidate.PayloadJSON), &update); err != nil ||
		update.Commit != candidate.CandidateCommit || candidate.CandidateVersionID == "" {
		return "", kernel.NewAppError(http.StatusConflict, "更新候选内容无效，请重新检查更新")
	}
	for _, seed := range ecommerceskills.ManagedCatalog() {
		if seed.ID != candidate.SkillID {
			continue
		}
		snapshot, err := update.snapshot(seed)
		if err != nil || creationHash(snapshot) != candidate.CandidateContentHash {
			return "", kernel.NewAppError(http.StatusConflict, "候选方法基线或内容已变化，请重新检查更新")
		}
		next := ecommerceCuratedState{
			Revision: candidate.CandidateVersionID, Adopted: &snapshot, Commit: update.Commit,
			Seed: update.Seed, AdoptedAt: time.Now().UTC(), LastCheckedAt: time.Now().UTC(),
		}
		return s.adoptEcommerceVersion(candidate, ecommerceSkillRevision{Curated: &next})
	}
	return "", kernel.NewAppError(http.StatusConflict, "内置技能已不在当前版本清单中")
}

// ecommercePackagePath 把电商技能包的相对文件名解析到数据目录，拒绝任何路径分隔符。
func (s *Service) ecommercePackagePath(key string) (string, error) {
	key = strings.TrimSpace(key)
	if key == "" || key == "." || key == ".." || strings.ContainsAny(key, `/\`) || strings.Contains(key, ":") {
		return "", kernel.BadAuthRequest("技能包路径无效")
	}
	return filepath.Join(s.dataDir, "ecommerce-skill-packages", key), nil
}

// removeStagedEcommerceFile 清理电商技能候选的暂存包，只处理电商技能包前缀，避免误删在线包。
func (s *Service) removeStagedEcommerceFile(candidate *model.SkillUpdateCandidate) {
	if candidate == nil {
		return
	}
	key := strings.TrimSpace(candidate.PackageKey)
	if !strings.HasPrefix(key, ecommerceSkillPackagePrefix) {
		return
	}
	absolute, err := s.ecommercePackagePath(strings.TrimPrefix(key, ecommerceSkillPackagePrefix))
	if err != nil {
		return
	}
	_ = os.Remove(absolute)
}

// stageEcommerceInstalledCandidate 把新抓取的电商已安装技能包登记为待审核候选。
// 未创建候选（重复检测或写入失败）时删除刚抓取的暂存包；被新候选取代的旧候选暂存包一并清理。
func (s *Service) stageEcommerceInstalledCandidate(ctx context.Context, item, updated ecommerceInstalledSkill) error {
	removeFetched := func() {
		if updated.PackageKey != "" {
			if absolute, err := s.ecommercePackagePath(updated.PackageKey); err == nil {
				_ = os.Remove(absolute)
			}
		}
	}
	if item.PackageKey != "" && item.PackageKey == updated.PackageKey {
		return kernel.NewAppError(http.StatusConflict, "候选包不能与当前版本共用文件")
	}
	if updated.PackageKey == "" || updated.ContentHash == "" {
		removeFetched()
		return kernel.WrapAppError(http.StatusConflict, "技能更新包无效，请稍后重试", nil)
	}
	row, err := s.repo.SystemSetting(ecommerceInstalledPrefix + item.ID)
	if err != nil {
		removeFetched()
		return err
	}
	var online ecommerceInstalledSkill
	if json.Unmarshal([]byte(row.ValueJSON), &online) != nil || online.ID != item.ID ||
		online.revisionID() != item.revisionID() || online.ContentHash != item.ContentHash {
		removeFetched()
		return kernel.NewAppError(http.StatusConflict, "当前版本已变化，请重新检查")
	}
	if item.ContentHash == updated.ContentHash && item.SourceCommit == updated.SourceCommit {
		removeFetched()
		return nil
	}
	updated.ID, updated.CustomName, updated.InstalledBy = item.ID, item.CustomName, item.InstalledBy
	updated.StorageRevision = kernel.NewID()
	payload, err := json.Marshal(updated)
	if err != nil {
		removeFetched()
		return err
	}
	note := "电商策划方法有更新"
	if updated.ScriptManifest != nil {
		note = fmt.Sprintf("候选包声明了 %d 个脚本，需单独审核并启用后按条件运行", len(updated.ScriptManifest.Scripts))
	}
	summary, err := json.Marshal(skills.SkillUpdateSummary{Note: note})
	if err != nil {
		removeFetched()
		return err
	}
	now := time.Now().UTC()
	candidate := &model.SkillUpdateCandidate{
		ID: kernel.NewID(), SkillID: item.ID, SkillName: item.Name, Source: model.SkillUpdateSourceEcommerceInstalled,
		CurrentVersionID: item.revisionID(), CandidateVersionID: updated.StorageRevision,
		CurrentContentHash: item.ContentHash, CandidateContentHash: updated.ContentHash,
		CandidateVersionLabel: strings.TrimSpace(updated.Version), CandidateCommit: updated.SourceCommit,
		PackageKey: ecommerceSkillPackagePrefix + updated.PackageKey, FileCount: updated.PackageFiles, TotalBytes: updated.PackageBytes,
		SummaryJSON: string(summary),
		PayloadJSON: string(payload), Status: model.SkillUpdateCandidatePending, DetectedAt: now,
	}
	superseded, created, err := s.repo.UpsertEcommerceSkillUpdateCandidate(candidate, row.Key, row.ValueJSON)
	if err != nil || !created {
		removeFetched()
		return err
	}
	for index := range superseded {
		s.removeStagedEcommerceFile(&superseded[index])
	}
	s.notifyAdmin(ctx, adminNotice{
		Kind: "skill_update", DedupeKey: "skill_update:" + candidate.ID,
		Title:      "技能有新版本待审核：" + item.Name,
		Body:       "电商已安装技能检测到新版本，等待管理员审核后才会生效；候选版本：" + candidate.CandidateVersionLabel,
		TargetType: "skill_update", TargetID: candidate.ID, Link: "/admin/skill-updates",
	})
	return nil
}

// applyEcommerceInstalledCandidate 在审核通过后把电商已安装技能切换到候选包，返回已应用的版本标识。
func (s *Service) applyEcommerceInstalledCandidate(candidate *model.SkillUpdateCandidate) (string, error) {
	var updated ecommerceInstalledSkill
	if err := json.Unmarshal([]byte(candidate.PayloadJSON), &updated); err != nil || updated.PackageKey == "" || updated.ContentHash == "" {
		return "", kernel.WrapAppError(http.StatusConflict, "更新候选内容无效，请重新检查更新", nil)
	}
	if ecommerceSkillPackagePrefix+updated.PackageKey != strings.TrimSpace(candidate.PackageKey) ||
		updated.ID != candidate.SkillID || updated.ContentHash != candidate.CandidateContentHash || updated.SourceCommit != candidate.CandidateCommit ||
		updated.StorageRevision == "" || updated.StorageRevision != candidate.CandidateVersionID {
		return "", kernel.WrapAppError(http.StatusConflict, "更新候选内容无效，请重新检查更新", nil)
	}
	return s.adoptEcommerceVersion(candidate, ecommerceSkillRevision{Installed: &updated})
}

func (s *Service) verifyEcommerceInstalledVersion(updated *ecommerceInstalledSkill) error {
	pkg, err := s.checkedEcommercePackage(context.Background(), *updated)
	if err != nil {
		return kernel.WrapAppError(http.StatusConflict, "电商技能包内容校验失败，请重新检查", err)
	}
	updated.ScriptManifest, updated.PackageFiles, updated.PackageBytes = pkg.scriptManifest, pkg.fileCount, pkg.totalBytes
	return nil
}
