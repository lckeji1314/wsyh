package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"yingce/backend/internal/protocol"
)

// 仅保存核验所需的身份信息，不将原包或解压后的大文件带入下一轮。
type verifiedPaymentCache struct {
	pluginID, version   string
	packageDir, digest  string
	archive, runtimeDir os.FileInfo
	entries             map[string]os.FileInfo
}

var errPaymentCacheChanged = errors.New("支付运行缓存身份、内容或结构不符")

// OpenRoot 允许指向根内的软链接。逐级检查并比对目录句柄，连根内别名也不接收。
func openPaymentCacheRoot(dir string) (*os.Root, error) {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir {
		return nil, errPaymentCacheChanged
	}
	base := filepath.VolumeName(dir) + string(os.PathSeparator)
	root, err := os.OpenRoot(base)
	if err != nil {
		return nil, err
	}
	for _, name := range strings.Split(strings.TrimPrefix(dir, base), string(os.PathSeparator)) {
		next, err := paymentCacheChild(root, name)
		root.Close()
		if err != nil {
			return nil, err
		}
		root = next
	}
	return root, nil
}

func paymentCacheChild(root *os.Root, name string) (*os.Root, error) {
	expected, err := root.Lstat(name)
	if err != nil || !expected.IsDir() || expected.Mode()&os.ModeSymlink != 0 {
		return nil, errPaymentCacheChanged
	}
	child, err := root.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	actual, err := child.Stat(".")
	if err != nil || !os.SameFile(expected, actual) {
		child.Close()
		return nil, errPaymentCacheChanged
	}
	return child, nil
}

func paymentCacheFile(root *os.Root, name string, info os.FileInfo, limit int64) ([]byte, error) {
	if !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > limit {
		return nil, errPaymentCacheChanged
	}
	f, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if opened, err := f.Stat(); err != nil || !sameOfficialPluginFile(info, opened) {
		return nil, errPaymentCacheChanged
	}
	data := make([]byte, info.Size())
	if _, err := io.ReadFull(f, data); err != nil {
		return nil, err
	}
	after, err := root.Lstat(name)
	if err != nil || !sameOfficialPluginFile(info, after) {
		return nil, errPaymentCacheChanged
	}
	return data, nil
}

// 只解压当前平台的标准入口。贡献表还需检查原始键，防止将未知扩展当成纯支付包。
func (v *verifiedPaymentCache) expectedFiles(data []byte) (map[string][]byte, error) {
	if pluginHash(data) != v.digest {
		return nil, errPaymentCacheChanged
	}
	const entry = "backend/provider"
	candidates := protocol.PaymentRPCBackendCandidates(entry, runtime.GOOS, runtime.GOARCH)
	pkg, err := protocol.ParsePluginPackageFiles(data, func(name string) bool { return slices.Contains(candidates, name) })
	if err != nil {
		return nil, err
	}
	m := pkg.Manifest
	var raw struct {
		Contributes map[string]json.RawMessage `json:"contributes"`
	}
	if json.Unmarshal(pkg.ManifestRaw, &raw) != nil || len(raw.Contributes) != 1 || raw.Contributes["paymentProviders"] == nil ||
		m.Runtime.Backend != "rpc" || m.Runtime.BackendEntry != entry || m.Entry != "" || m.Runtime.Web != "" || len(m.Contributes.PaymentProviders) == 0 {
		return nil, errPaymentCacheChanged
	}
	files := map[string][]byte{paymentRuntimeReadyFile: []byte(v.digest + "\n")}
	for name, content := range pkg.Files {
		if !strings.HasPrefix(name, "backend/") {
			continue
		}
		if !protocol.IsPaymentRPCBackendArtifact(entry, name) {
			return nil, errPaymentCacheChanged
		}
		if !slices.Contains(candidates, name) {
			continue
		}
		if len(content) == 0 {
			return nil, errPaymentCacheChanged
		}
		files[name] = content
		for parent := path.Dir(name); parent != "."; parent = path.Dir(parent) {
			files[parent] = nil
		}
	}
	if len(files) == 1 {
		return nil, errPaymentCacheChanged
	}
	v.pluginID, v.version = m.Metadata.ID, m.Metadata.Version
	return files, nil
}

// os.Root 会穿越挂载点。Linux 上不进入挂到缓存中的卷，包括同一文件系统的绑定挂载。
func paymentCacheUnmounted(dir string) error {
	if runtime.GOOS != "linux" {
		return nil
	}
	data, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return err
	}
	unescape := strings.NewReplacer("\\040", " ", "\\011", "\t", "\\012", "\n", "\\134", "\\")
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 6 {
			return errPaymentCacheChanged
		}
		mount := unescape.Replace(fields[4])
		if mount == dir || strings.HasPrefix(mount, dir+"/") {
			return errPaymentCacheChanged
		}
	}
	return nil
}

func verifyPaymentCache(packageDir, digest string) (*verifiedPaymentCache, error) {
	v := &verifiedPaymentCache{packageDir: packageDir, digest: digest, entries: make(map[string]os.FileInfo)}
	if err := v.check(false); err != nil {
		return nil, err
	}
	return v, nil
}

// 上层持锁并检查引用。清理前重新打开路径，复核全部身份和内容，移除时只用白名单内的相对路径。
func (v *verifiedPaymentCache) remove() error { return v.check(true) }

func (v *verifiedPaymentCache) check(remove bool) error {
	if v == nil || !paymentCacheDigest(v.digest) {
		return errPaymentCacheChanged
	}
	if err := paymentCacheUnmounted(filepath.Join(v.packageDir, "runtime", v.digest)); err != nil {
		return err
	}
	packages, err := openPaymentCacheRoot(v.packageDir)
	if err != nil {
		return err
	}
	defer packages.Close()
	archive := v.digest + ".yingce-plugin"
	info, err := packages.Lstat(archive)
	if err != nil || remove && !sameOfficialPluginFile(v.archive, info) {
		return errPaymentCacheChanged
	}
	data, err := paymentCacheFile(packages, archive, info, protocol.PluginPackageMaxBytes)
	if err != nil {
		return err
	}
	expected, err := v.expectedFiles(data)
	if err != nil {
		return err
	}
	runtimes, err := paymentCacheChild(packages, "runtime")
	if err != nil {
		return err
	}
	defer runtimes.Close()
	parent, err := runtimes.Stat(".")
	if err != nil || remove && !os.SameFile(v.runtimeDir, parent) {
		return errPaymentCacheChanged
	}
	if !remove {
		v.archive, v.runtimeDir = info, parent
	}
	root, err := paymentCacheChild(runtimes, v.digest)
	if err != nil {
		return err
	}
	defer root.Close()
	var names []string
	err = fs.WalkDir(root.FS(), ".", func(name string, _ fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		current, err := root.Lstat(name)
		if err != nil || current.Mode()&os.ModeSymlink != 0 {
			return errPaymentCacheChanged
		}
		if remove {
			before := v.entries[name]
			if !sameOfficialPluginFile(before, current) || before.Mode() != current.Mode() {
				return errPaymentCacheChanged
			}
		} else {
			v.entries[name] = current
		}
		if name == "." {
			return nil
		}
		content, ok := expected[name]
		if !ok || current.IsDir() != (content == nil) {
			return errPaymentCacheChanged
		}
		if !current.IsDir() {
			file, err := paymentCacheFile(root, name, current, int64(len(content)))
			if err != nil || !bytes.Equal(file, content) {
				return errPaymentCacheChanged
			}
		}
		delete(expected, name)
		names = append(names, name)
		return nil
	})
	if err != nil {
		return err
	}
	if len(expected) != 0 || len(names)+1 != len(v.entries) {
		return errPaymentCacheChanged
	}
	if !remove {
		return nil
	}
	if now, err := packages.Lstat(archive); err != nil || !sameOfficialPluginFile(info, now) {
		return errPaymentCacheChanged
	}
	// WalkDir 逆序保证先文件后目录。未核验的文件即使在复查后刚被创建也不会被递归删除。
	for i := len(names) - 1; i >= 0; i-- {
		name := names[i]
		now, err := root.Lstat(name)
		before := v.entries[name]
		if err != nil || !os.SameFile(now, before) || !before.IsDir() && !sameOfficialPluginFile(now, before) {
			return errPaymentCacheChanged
		}
		if err := root.Remove(name); err != nil {
			return err
		}
	}
	if err := root.Close(); err != nil {
		return err
	}
	now, err := runtimes.Lstat(v.digest)
	if err != nil || !os.SameFile(now, v.entries["."]) {
		return errPaymentCacheChanged
	}
	return runtimes.Remove(v.digest)
}
