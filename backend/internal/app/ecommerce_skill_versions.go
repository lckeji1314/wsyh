package app

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"yingce/backend/internal/kernel"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

// 历史保留实际采用的完整方法或已校验的文件包引用。列表只读轻量索引，
// 避免访问历史页时一次打开所有大包、长手册和脚本。
type ecommerceSkillRevision struct {
	Curated   *ecommerceCuratedState   `json:"curated,omitempty"`
	Installed *ecommerceInstalledSkill `json:"installed,omitempty"`
}

type ecommerceHistoryIndex struct {
	Version AdminSkillVersionItem `json:"version"`
	Digest  string                `json:"digest"`
}

func (item ecommerceInstalledSkill) revisionID() string {
	if item.StorageRevision != "" {
		return item.StorageRevision
	}
	// 老安装时间标签只有秒精度，使用原始包身份区分同秒上传。
	return creationHash([]string{item.ID, item.PackageKey, item.ContentHash, item.Version})[:32]
}

func (v ecommerceSkillRevision) versionID() string {
	if v.Curated != nil {
		return v.Curated.Revision
	}
	return v.Installed.revisionID()
}

func (v ecommerceSkillRevision) summary() AdminSkillVersionItem {
	if item := v.Installed; item != nil {
		return AdminSkillVersionItem{ID: v.versionID(), VersionLabel: item.Version, ContentHash: item.ContentHash,
			SourceCommit: item.SourceCommit, FileCount: item.PackageFiles, TotalBytes: item.PackageBytes, CreatedAt: item.LastSyncedAt}
	}
	method := v.Curated.Adopted.Method
	return AdminSkillVersionItem{ID: v.versionID(), VersionLabel: method.Version, ContentHash: method.ContentHash,
		SourceCommit: method.SourceCommit, FileCount: 1, TotalBytes: int64(len(method.Instructions)), CreatedAt: v.Curated.AdoptedAt}
}

func (s *Service) currentEcommerceVersion(id string) (*model.SystemSetting, ecommerceSkillRevision, error) {
	var v ecommerceSkillRevision
	var key string
	switch {
	case strings.HasPrefix(id, "installed-"):
		key = ecommerceInstalledPrefix + id
	case strings.HasPrefix(id, "ecom-"):
		key = ecommerceCuratedPrefix + id
	default:
		return nil, v, kernel.BadAuthRequest("请指定电商技能")
	}
	row, err := s.repo.SystemSettingOptional(key)
	if err != nil {
		return nil, v, err
	}
	if row == nil && strings.HasPrefix(id, "ecom-") {
		states, err := s.ecommerceCuratedStates()
		if err != nil {
			return nil, v, err
		}
		if state, ok := states[id]; ok && state.Adopted != nil {
			v.Curated = &state
			return &model.SystemSetting{Key: key}, v, nil
		}
	}
	if row == nil {
		return nil, v, kernel.NotFound("电商技能不存在或尚未启用")
	}
	if strings.HasPrefix(id, "installed-") {
		item := new(ecommerceInstalledSkill)
		if json.Unmarshal([]byte(row.ValueJSON), item) != nil || item.ID != id {
			return nil, v, kernel.NewAppError(http.StatusConflict, "无法核对当前电商技能")
		}
		v.Installed = item
	} else {
		state := new(ecommerceCuratedState)
		if json.Unmarshal([]byte(row.ValueJSON), state) != nil || state.Revision == "" {
			return nil, v, kernel.NewAppError(http.StatusConflict, "电商内置版本尚未核对")
		}
		if state.Adopted != nil {
			if _, err := state.Adopted.Restore(id); err != nil {
				return nil, v, err
			}
		}
		v.Curated = state
	}
	return row, v, nil
}

// 系统设置表的键最长 80 字节。
func ecommerceVersionSuffix(id string) string {
	return creationHash(id)[:32] + "."
}

func (v ecommerceSkillRevision) available() bool {
	return v.Curated == nil || v.Curated.Adopted != nil
}

func (v ecommerceSkillRevision) archive(tx *repository.Repository, id string) error {
	if !v.available() {
		return nil
	}
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	index, err := json.Marshal(ecommerceHistoryIndex{Version: v.summary(), Digest: creationHash(v)})
	if err != nil {
		return err
	}
	key := ecommerceVersionSuffix(id) + v.versionID()
	for _, entry := range []struct {
		prefix string
		data   []byte
	}{{"ecom.history.", raw}, {"ecom.meta.", index}} {
		if saved, err := tx.CompareAndSwapEcommerceSkill(entry.prefix+key, "", string(entry.data)); err != nil {
			return err
		} else if !saved {
			return kernel.NewAppError(http.StatusConflict, "该电商版本已归档，请刷新")
		}
	}
	return nil
}

func (s *Service) adoptEcommerceVersion(c *model.SkillUpdateCandidate, next ecommerceSkillRevision) (string, error) {
	row, prev, err := s.currentEcommerceVersion(c.SkillID)
	if err != nil {
		return "", err
	}
	hash := ""
	if prev.Curated != nil {
		hash = prev.Curated.currentHash()
	} else {
		hash = prev.Installed.ContentHash
	}
	if hash != c.CurrentContentHash || prev.versionID() != c.CurrentVersionID || next.versionID() != c.CandidateVersionID {
		return "", kernel.NewAppError(http.StatusConflict, "电商技能版本已变化，请重新检查")
	}
	return s.replaceEcommerceVersion(c.SkillID, row, prev, next, nil)
}

func (s *Service) replaceEcommerceVersion(id string, row *model.SystemSetting, prev, next ecommerceSkillRevision, audit *model.AdminAuditEvent) (string, error) {
	if (prev.Installed == nil) != (next.Installed == nil) || (next.Installed == nil) == (next.Curated == nil) || !next.available() || next.versionID() == "" || prev.versionID() == next.versionID() {
		return "", kernel.BadAuthRequest("技能版本无效")
	}
	now := time.Now().UTC()
	var value any
	if item := next.Installed; item != nil {
		cur := prev.Installed
		if item.ID != id || item.SourceURL != cur.SourceURL || item.Subdir != cur.Subdir || item.SourceRef != cur.SourceRef ||
			item.SourceURL == "" && item.SourcePath != cur.SourcePath {
			return "", kernel.NewAppError(http.StatusConflict, "电商技能来源已改变，请刷新")
		}
		if err := s.verifyEcommerceInstalledVersion(item); err != nil {
			return "", err
		}
		item.CustomName, item.InstalledBy, item.AutoUpdate = cur.CustomName, cur.InstalledBy, cur.AutoUpdate
		item.LastCheckedAt, item.LastSyncedAt, item.SyncError = now, now, ""
		value = item
	} else {
		if _, err := next.Curated.Adopted.Restore(id); err != nil {
			return "", err
		}
		next.Curated.AdoptedAt, next.Curated.LastCheckedAt, next.Curated.SyncError = now, now, ""
		value = next.Curated
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	var superseded []model.SkillUpdateCandidate
	err = s.repo.Transaction(func(tx *repository.Repository) error {
		swapped, err := tx.CompareAndSwapEcommerceSkill(row.Key, row.ValueJSON, string(raw))
		if err != nil {
			return err
		}
		if !swapped {
			return kernel.NewAppError(http.StatusConflict, "电商技能已变化，请刷新后重试")
		}
		if err := prev.archive(tx, id); err != nil {
			return err
		}
		if audit == nil {
			return nil
		}
		var ok bool
		superseded, ok, err = tx.RetireEcommerceSkillUpdateCandidates(id)
		if err != nil {
			return err
		}
		if !ok {
			return kernel.NewAppError(http.StatusConflict, "该技能正在更新，请稍后再回滚")
		}
		return tx.AppendAdminAudit(audit)
	})
	if err != nil {
		return "", err
	}
	for i := range superseded {
		s.removeStagedEcommerceFile(&superseded[i])
	}
	return next.versionID(), nil
}

func (s *Service) AdminEcommerceSkillVersions(actor *model.User, id string, page, pageSize int) (*AdminSkillVersionList, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	id = strings.TrimSpace(id)
	_, cur, err := s.currentEcommerceVersion(id)
	if err != nil {
		return nil, err
	}
	if !cur.available() {
		return nil, kernel.NewAppError(http.StatusConflict, "该电商技能尚无可用版本")
	}
	prefix := "ecom.meta." + ecommerceVersionSuffix(id)
	rows, err := s.repo.SystemSettingsWithPrefix(prefix, -1)
	if err != nil {
		return nil, err
	}
	page, pageSize = normalizeAdminPage(page, pageSize)
	total := len(rows) + 1
	result := &AdminSkillVersionList{SkillID: id, CurrentVersionID: cur.versionID(), Total: int64(total), Page: page, PageSize: pageSize, Items: []AdminSkillVersionItem{}}
	if page-1 > (total-1)/pageSize {
		return result, nil
	}
	start := (page - 1) * pageSize
	for i := start; i < min(start+pageSize, total); i++ {
		if i == 0 {
			result.Items = append(result.Items, cur.summary())
			continue
		}
		var index ecommerceHistoryIndex
		if err := json.Unmarshal([]byte(rows[i-1].ValueJSON), &index); err != nil {
			return nil, err
		}
		if rows[i-1].Key != prefix+index.Version.ID {
			return nil, kernel.NewAppError(http.StatusConflict, "电商历史版本索引不一致")
		}
		result.Items = append(result.Items, index.Version)
	}
	return result, nil
}

func (s *Service) AdminRollbackEcommerceSkillVersion(actor *model.User, id string, req AdminSkillRollbackRequest) (*AdminSkillRollbackResult, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	id = strings.TrimSpace(id)
	row, cur, err := s.currentEcommerceVersion(id)
	if err != nil {
		return nil, err
	}
	if !cur.available() || req.CurrentVersionID != cur.versionID() {
		return nil, kernel.NewAppError(http.StatusConflict, "当前电商版本已变化，请刷新")
	}
	if req.VersionID == req.CurrentVersionID || len(req.VersionID) != 32 {
		return nil, kernel.BadAuthRequest("请选择历史版本")
	}
	key := ecommerceVersionSuffix(id) + req.VersionID
	index, err := s.repo.SystemSettingOptional("ecom.meta." + key)
	if err != nil {
		return nil, err
	}
	history, err := s.repo.SystemSettingOptional("ecom.history." + key)
	if err != nil {
		return nil, err
	}
	if history == nil || index == nil {
		return nil, kernel.NotFound("未找到该技能的历史版本")
	}
	var target ecommerceSkillRevision
	var meta ecommerceHistoryIndex
	if json.Unmarshal([]byte(history.ValueJSON), &target) != nil || json.Unmarshal([]byte(index.ValueJSON), &meta) != nil ||
		(target.Installed == nil) == (target.Curated == nil) || !target.available() || target.versionID() != req.VersionID || meta.Version.ID != req.VersionID || creationHash(target) != meta.Digest {
		return nil, kernel.NewAppError(http.StatusConflict, "历史技能内容与记录不一致")
	}
	fresh := kernel.NewID()
	if target.Curated != nil {
		target.Curated.Revision = fresh
	} else {
		target.Installed.StorageRevision = fresh
	}
	audit, err := newAdminAuditEvent(actor, "ecommerce.skill.rollback", "ecommerce_skill", id, "回滚电商技能版本", map[string]string{"currentVersionId": req.CurrentVersionID, "targetVersionId": req.VersionID, "versionId": fresh})
	if err != nil {
		return nil, err
	}
	if _, err = s.replaceEcommerceVersion(id, row, cur, target, audit); err != nil {
		return nil, err
	}
	return &AdminSkillRollbackResult{SkillID: id, VersionID: fresh}, nil
}
