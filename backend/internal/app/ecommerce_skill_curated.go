package app

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"yingce/backend/internal/ecommerceskills"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/repository"
)

const ecommerceCuratedPrefix = "ecommerce_curated_source."

type ecommerceCuratedState struct {
	Seed          string                           `json:"seed"`
	Commit        string                           `json:"commit,omitempty"`
	Manifest      string                           `json:"manifest,omitempty"`
	Adopted       *ecommerceskills.ManagedSnapshot `json:"adopted,omitempty"`
	Revision      string                           `json:"revision,omitempty"`
	AdoptedAt     time.Time                        `json:"adoptedAt,omitempty"`
	LastCheckedAt time.Time                        `json:"lastCheckedAt"`
	SyncError     string                           `json:"syncError,omitempty"`
	previous      string
}

func (s *Service) ecommerceCuratedStates() (map[string]ecommerceCuratedState, error) {
	return s.ecommerceCuratedStatesFor(ecommerceskills.ManagedCatalog(), false)
}

func (s *Service) ensureEcommerceCuratedBaselines() error {
	_, err := s.ecommerceCuratedStatesFor(ecommerceskills.ManagedCatalog(), true)
	return err
}

// 只有新装的首批方法可以直接使用。旧版只有提交号和方法摘要时，
// 仅在旧基线仍与随包版本匹配时可重建；没有可核验正文的条目先停用。
func (s *Service) ecommerceCuratedStatesFor(catalog []ecommerceskills.ManagedSkill, bootstrap bool) (map[string]ecommerceCuratedState, error) {
	rows, err := s.repo.SystemSettingsWithPrefix(ecommerceCuratedPrefix, 1000)
	if err != nil {
		return nil, err
	}
	states := make(map[string]ecommerceCuratedState, len(rows))
	for _, row := range rows {
		var state ecommerceCuratedState
		if err := json.Unmarshal([]byte(row.ValueJSON), &state); err != nil {
			return nil, fmt.Errorf("解析电商技能同步记录 %s：%w", row.Key, err)
		}
		state.previous = row.ValueJSON
		states[strings.TrimPrefix(row.Key, ecommerceCuratedPrefix)] = state
	}
	fresh := len(rows) == 0
	if fresh && bootstrap {
		used, err := s.repo.EcommerceCatalogPreviouslyUsed(ecommerceBuiltinSourceID("KB15"), ecommerceInstalledPrefix)
		if err != nil {
			return nil, err
		}
		fresh = !used
	}
	baselines := make(map[string]ecommerceCuratedState)
	for _, seed := range catalog {
		state := states[seed.ID]
		if state.Revision != "" {
			continue
		}
		state.AdoptedAt, state.Revision = time.Now().UTC(), kernel.NewID()
		if fresh || !seed.Offline && state.Seed == seed.SourceCommit+":"+seed.ContentHash {
			method := seed
			if state.Manifest != "" {
				method, err = seed.WithSource([]byte(state.Manifest), state.Commit)
				if err != nil {
					return nil, err
				}
			}
			snapshot := method.Snapshot()
			state.Adopted, state.Commit = &snapshot, method.SourceCommit
			state.Seed, state.Manifest = creationHash(seed.Snapshot()), ""
			state.Revision = creationHash(snapshot)[:32]
		}
		baselines[seed.ID] = state
		states[seed.ID] = state
	}
	if bootstrap && len(baselines) != 0 {
		err = s.repo.Transaction(func(tx *repository.Repository) error {
			for _, seed := range catalog {
				state, ok := baselines[seed.ID]
				if !ok {
					continue
				}
				key := ecommerceCuratedPrefix + seed.ID
				raw, err := json.Marshal(state)
				if err != nil {
					return err
				}
				saved, err := tx.CompareAndSwapEcommerceSkill(key, state.previous, string(raw))
				if err != nil {
					return err
				}
				if !saved {
					row, err := tx.SystemSetting(key)
					if err != nil {
						return err
					}
					state = ecommerceCuratedState{}
					if err := json.Unmarshal([]byte(row.ValueJSON), &state); err != nil {
						return err
					}
					raw = []byte(row.ValueJSON)
				}
				state.previous = string(raw)
				states[seed.ID] = state
			}
			return nil
		})
	}
	return states, err
}

func (state ecommerceCuratedState) currentHash() string {
	if state.Adopted == nil {
		return creationHash(state.Seed)
	}
	return creationHash(state.Adopted)
}

func (s *Service) ecommerceCuratedSkills() ([]EcommerceManagedSkill, error) {
	states, err := s.ecommerceCuratedStates()
	if err != nil {
		return nil, err
	}
	catalog := ecommerceskills.ManagedCatalog()
	items := make([]EcommerceManagedSkill, 0, len(catalog))
	for _, seed := range catalog {
		state := states[seed.ID]
		if state.Adopted == nil {
			continue
		}
		skill, err := state.Adopted.Restore(seed.ID)
		if err != nil {
			return nil, err
		}
		item := EcommerceManagedSkill{ManagedSkill: skill, AutoUpdate: !seed.Offline, SyncError: state.SyncError, CurrentVersionID: state.Revision}
		if item.AutoUpdate && !state.LastCheckedAt.IsZero() {
			item.LastCheckedAt = state.LastCheckedAt.UTC().Format("2006-01-02 15:04 UTC")
		}
		items = append(items, item)
	}
	return items, nil
}

type ecommerceBranchHead struct {
	commit string
	err    error
}

type ecommerceSourceBatch struct {
	client   *http.Client
	heads    map[string]ecommerceBranchHead
	licenses map[string]error
}

func ecommerceSourceFile(ctx context.Context, client *http.Client, target, accept string, maxSize int64) ([]byte, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Accept", accept)
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GitHub 返回 HTTP %d", response.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, maxSize+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxSize {
		return nil, fmt.Errorf("GitHub 返回的文件超过 %d 字节", maxSize)
	}
	return data, nil
}

func ecommerceBranchRevision(ctx context.Context, client *http.Client, api, ref string) ecommerceBranchHead {
	body, err := ecommerceSourceFile(ctx, client, api+"/commits/"+url.PathEscape(ref), "application/vnd.github.sha", 100)
	if err != nil {
		return ecommerceBranchHead{err: err}
	}
	commit := strings.TrimSpace(string(body))
	decoded, err := hex.DecodeString(commit)
	if err != nil || len(decoded) != 20 {
		return ecommerceBranchHead{err: fmt.Errorf("GitHub 分支 %s 的提交号无效", ref)}
	}
	return ecommerceBranchHead{commit: commit}
}

func (batch ecommerceSourceBatch) refresh(ctx context.Context, seed ecommerceskills.ManagedSkill, state *ecommerceCuratedState) (ecommerceCuratedUpdate, error) {
	api := "https://api.github.com/repos/" + strings.TrimPrefix(seed.SourceURL, "https://github.com/")
	branch := api + "@" + seed.SourceRef
	head, seen := batch.heads[branch]
	if !seen {
		head = ecommerceBranchRevision(ctx, batch.client, api, seed.SourceRef)
		batch.heads[branch] = head
	}
	if head.err != nil {
		return ecommerceCuratedUpdate{}, head.err
	}
	if head.commit == state.Commit || state.Commit == "" && head.commit == seed.SourceCommit {
		return ecommerceCuratedUpdate{}, nil
	}
	licenseURL := api + "/contents/LICENSE?ref=" + head.commit
	licenseErr, checked := batch.licenses[licenseURL]
	if !checked {
		var license []byte
		license, licenseErr = ecommerceSourceFile(ctx, batch.client, licenseURL, "application/vnd.github.raw+json", 32000)
		if licenseErr == nil && !seed.AcceptsLicense(license) {
			licenseErr = fmt.Errorf("上游许可内容已变更，需复核后更新")
		}
		batch.licenses[licenseURL] = licenseErr
	}
	if licenseErr != nil {
		return ecommerceCuratedUpdate{}, licenseErr
	}
	manifest, err := ecommerceSourceFile(ctx, batch.client, api+"/contents/"+seed.SourcePath+"?ref="+head.commit, "application/vnd.github.raw+json", ecommerceskills.MaxPlanningTextBytes)
	if err != nil {
		return ecommerceCuratedUpdate{}, err
	}
	if _, err := seed.WithSource(manifest, head.commit); err != nil {
		return ecommerceCuratedUpdate{}, err
	}
	return ecommerceCuratedUpdate{Commit: head.commit, Manifest: string(manifest)}, nil
}

func (s *Service) syncEcommerceCuratedSkills(ctx context.Context, client *http.Client, now time.Time) error {
	return s.syncEcommerceCuratedCatalog(ctx, client, now, ecommerceskills.ManagedCatalog())
}

func (s *Service) syncEcommerceCuratedCatalog(ctx context.Context, client *http.Client, now time.Time, catalog []ecommerceskills.ManagedSkill) error {
	states, err := s.ecommerceCuratedStatesFor(catalog, true)
	if err != nil {
		return err
	}
	policy, err := s.ecommerceManagedSkillPolicy()
	if err != nil {
		return err
	}
	batch := ecommerceSourceBatch{client: client, heads: map[string]ecommerceBranchHead{}, licenses: map[string]error{}}
	for _, seed := range catalog {
		state := states[seed.ID]
		if state.Adopted == nil || state.Seed != creationHash(seed.Snapshot()) {
			// 随版更新待审期间不抓取远端，避免新选章或新许可覆盖已有候选。
			if err := s.stageEcommerceCuratedCandidate(ctx, seed, state, ecommerceCuratedUpdate{Commit: seed.SourceCommit, Release: true}); err != nil {
				return err
			}
			continue
		}
		if seed.Offline {
			continue
		}
		if enabled, set := policy[seed.ID]; set && !enabled || now.Sub(state.LastCheckedAt) < ecommerceSkillSyncInterval {
			continue
		}
		update, syncErr := batch.refresh(ctx, seed, &state)
		if err := ctx.Err(); err != nil {
			return err
		}
		var stageErr error
		if syncErr == nil && update.Commit != "" {
			stageErr = s.stageEcommerceCuratedCandidate(ctx, seed, state, update)
		}
		switch {
		case stageErr != nil:
			// 暂存失败不记录检查时间，下一轮继续重试。
			state.SyncError = stageErr.Error()
		case syncErr != nil:
			state.SyncError = syncErr.Error()
			state.LastCheckedAt = now
		default:
			state.SyncError = ""
			state.LastCheckedAt = now
		}
		raw, err := json.Marshal(state)
		if err != nil {
			return err
		}
		if _, err := s.repo.CompareAndSwapEcommerceSkill(ecommerceCuratedPrefix+seed.ID, state.previous, string(raw)); err != nil {
			return err
		}
	}
	return nil
}
