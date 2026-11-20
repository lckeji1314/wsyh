package app

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"slices"
	"strings"

	"yingce/backend/internal/protocol"
	"yingce/backend/internal/repository"
)

// BindLegacyChannelModelProtocolReleases must run before plugin bootstrap replaces
// the registry's current packages. Historical releases are not evidence of which
// package an unbound model used before this upgrade.
func BindLegacyChannelModelProtocolReleases(repo *repository.Repository, dataDir string) error {
	return repo.BindLegacyChannelModelProtocolReleases(func(protocolIDs []string) (map[string]string, error) {
		center := &pluginRuntime{registryPath: filepath.Join(dataDir, "plugin_registry.json"), packageDir: filepath.Join(dataDir, "plugin-packages")}
		records, err := center.readRegistry()
		if err != nil {
			return nil, err
		}
		wanted := make(map[string]bool, len(protocolIDs))
		for _, id := range protocolIDs {
			wanted[strings.TrimSpace(id)] = true
		}
		byProvider := make(map[string]string)
		for _, record := range records {
			var stored protocol.Manifest
			if err := json.Unmarshal(record.Raw, &stored); err != nil {
				return nil, fmt.Errorf("读取升级前插件 %s 清单：%w", record.ID, err)
			}
			relevant := false
			declared := make([]string, 0, len(stored.Contributes.Providers))
			for _, provider := range stored.Contributes.Providers {
				declared = append(declared, provider.ID)
				relevant = relevant || wanted[provider.ID]
			}
			if !relevant {
				continue
			}
			if record.ID != stored.Metadata.ID || record.Withdrawn || record.PackageSHA256 == "" || record.PackagePath != record.PackageSHA256+".yingce-plugin" {
				return nil, fmt.Errorf("升级前插件 %s 的当前发行包记录无效；请恢复原 registry 和归档", record.ID)
			}
			verified, err := center.verifiedRequestManifest(record.ID, requestPackageVersion{Version: stored.Metadata.Version, SHA256: record.PackageSHA256}, stored.Metadata.Enabled)
			if err != nil {
				return nil, fmt.Errorf("校验升级前插件 %s：%w", record.ID, err)
			}
			raw, err := json.Marshal(verified)
			if err != nil {
				return nil, err
			}
			adapters, err := protocol.LoadInstalledProviders(raw, nil)
			if err != nil {
				return nil, fmt.Errorf("解析升级前插件 %s：%w", record.ID, err)
			}
			actual := make([]string, 0, len(adapters))
			for _, adapter := range adapters {
				actual = append(actual, adapter.Metadata().ID)
			}
			slices.Sort(declared)
			slices.Sort(actual)
			if !slices.Equal(declared, actual) {
				return nil, fmt.Errorf("升级前插件 %s 的 registry 协议与原包不一致", record.ID)
			}
			for _, id := range actual {
				if !wanted[id] {
					continue
				}
				if _, exists := byProvider[id]; exists {
					return nil, fmt.Errorf("升级前协议 %s 对应多个当前插件包，不能确定原版本", id)
				}
				byProvider[id] = record.PackageSHA256
			}
		}
		bindings := make(map[string]string, len(protocolIDs))
		for _, id := range protocolIDs {
			digest := byProvider[strings.TrimSpace(id)]
			if digest == "" {
				return nil, fmt.Errorf("协议 %s 没有可核验的升级前当前发行包；请恢复原 registry 和归档", id)
			}
			bindings[id] = digest
		}
		return bindings, nil
	})
}
