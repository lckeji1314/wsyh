package app

import (
	"archive/zip"
	"bytes"
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"yingce/backend/internal/hostupdate"
	"yingce/backend/internal/model"
	"yingce/backend/internal/protocol"
)

func TestPaymentRuntimeCacheUsesCompletePackageDigest(t *testing.T) {
	packageA := paymentRuntimePackage(t, []byte("provider-a"))
	packageB := paymentRuntimePackage(t, []byte("provider-b"))
	if pluginHash(packageA) == pluginHash(packageB) {
		t.Fatal("payment packages with different providers have the same digest")
	}

	pkgA, err := protocol.ParsePluginPackage(packageA)
	if err != nil {
		t.Fatal(err)
	}
	pkgB, err := protocol.ParsePluginPackage(packageB)
	if err != nil {
		t.Fatal(err)
	}
	packageDir := t.TempDir()
	runtimeA, err := materializePaymentBackend(packageDir, pluginHash(packageA), pkgA)
	if err != nil {
		t.Fatal(err)
	}
	runtimeB, err := materializePaymentBackend(packageDir, pluginHash(packageB), pkgB)
	if err != nil {
		t.Fatal(err)
	}
	if runtimeA == runtimeB {
		t.Fatalf("different package contents reused runtime path %q", runtimeA)
	}
	assertPaymentRuntimeProvider(t, runtimeA, []byte("provider-a"))
	assertPaymentRuntimeProvider(t, runtimeB, []byte("provider-b"))
}

func TestPaymentRuntimeReplacesInterruptedExtraction(t *testing.T) {
	packageData := paymentRuntimePackage(t, []byte("complete-provider"))
	pkg, err := protocol.ParsePluginPackage(packageData)
	if err != nil {
		t.Fatal(err)
	}
	digest := pluginHash(packageData)
	packageDir := t.TempDir()
	interruptedRoot := filepath.Join(packageDir, "runtime", digest)
	if err := os.MkdirAll(filepath.Join(interruptedRoot, "backend"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(interruptedRoot, "backend", "provider"), []byte("partial-provider"), 0o700); err != nil {
		t.Fatal(err)
	}

	runtimeDir, err := materializePaymentBackend(packageDir, digest, pkg)
	if err != nil {
		t.Fatal(err)
	}
	if runtimeDir != interruptedRoot {
		t.Fatalf("runtime directory = %q, want %q", runtimeDir, interruptedRoot)
	}
	assertPaymentRuntimeProvider(t, runtimeDir, []byte("complete-provider"))
	ready, err := os.ReadFile(filepath.Join(runtimeDir, paymentRuntimeReadyFile))
	if err != nil {
		t.Fatal(err)
	}
	if string(ready) != digest+"\n" {
		t.Fatalf("runtime ready marker = %q", ready)
	}
	if err := os.Remove(filepath.Join(runtimeDir, "backend", "provider")); err != nil {
		t.Fatal(err)
	}
	if _, err := materializePaymentBackend(packageDir, digest, pkg); err != nil {
		t.Fatal(err)
	}
	assertPaymentRuntimeProvider(t, runtimeDir, []byte("complete-provider"))
}

func TestBuiltInPaymentPackageUpgradeSelectsNewRuntimeDigest(t *testing.T) {
	oldPackage := paymentRuntimePackage(t, []byte("old-provider"))
	newPackage := paymentRuntimePackage(t, []byte("new-provider"))
	oldDigest := pluginHash(oldPackage)
	newDigest := pluginHash(newPackage)
	oldPkg, err := protocol.ParsePluginPackage(oldPackage)
	if err != nil {
		t.Fatal(err)
	}

	dataDir := t.TempDir()
	packageDir := filepath.Join(dataDir, "plugin-packages")
	if err := os.MkdirAll(packageDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(packageDir, oldDigest+".yingce-plugin"), oldPackage, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := materializePaymentBackend(packageDir, oldDigest, oldPkg); err != nil {
		t.Fatal(err)
	}
	registry := []pluginRegistryRecord{{
		ID: "test-payment-runtime", Raw: oldPkg.ManifestRaw, Source: PluginOriginOfficial,
		FileName: "test-payment-runtime.yingce-plugin", PackagePath: oldDigest + ".yingce-plugin", PackageSHA256: oldDigest,
	}}
	if err := (&pluginRuntime{registryPath: filepath.Join(dataDir, "plugin_registry.json")}).writeRegistry(registry); err != nil {
		t.Fatal(err)
	}

	officialDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(officialDir, "test-payment-runtime.yingce-plugin"), newPackage, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CANVAS_OFFICIAL_PLUGIN_DIR", officialDir)
	center, err := newPluginRuntime(dataDir)
	if err != nil {
		t.Fatal(err)
	}

	assertPaymentRuntimeProvider(t, filepath.Join(packageDir, "runtime", newDigest), []byte("new-provider"))
	for _, plugin := range center.list() {
		if plugin.Manifest.ID == "test-payment-runtime" {
			if plugin.SHA256 != newDigest {
				t.Fatalf("upgraded plugin digest = %q, want %q", plugin.SHA256, newDigest)
			}
			return
		}
	}
	t.Fatal("upgraded payment plugin is missing")
}

func TestPaymentRuntimeRejectsInvalidDigest(t *testing.T) {
	pkg := protocol.PluginPackage{Files: map[string][]byte{"backend/provider": []byte("provider")}}
	if _, err := materializePaymentBackend(t.TempDir(), "../outside", pkg); err == nil {
		t.Fatal("invalid package digest was accepted")
	}
}

func TestPaymentRuntimeReadyAcceptsTaggedBackend(t *testing.T) {
	packageData := paymentRuntimePackageFiles(t, map[string][]byte{"backend/provider-darwin-arm64": []byte("darwin-provider")})
	pkg, err := protocol.ParsePluginPackage(packageData)
	if err != nil {
		t.Fatal(err)
	}
	packageDir := t.TempDir()
	runtimeDir, err := materializePaymentBackend(packageDir, pluginHash(packageData), pkg)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(runtimeDir, "backend", "provider")); !os.IsNotExist(err) {
		t.Fatalf("canonical provider should be absent: %v", err)
	}
	actual, err := os.ReadFile(filepath.Join(runtimeDir, "backend", "provider-darwin-arm64"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(actual, []byte("darwin-provider")) {
		t.Fatalf("tagged runtime provider = %q", actual)
	}
	if !paymentRuntimeReady(runtimeDir, pluginHash(packageData), "backend/provider") {
		t.Fatal("tagged payment runtime was not marked ready")
	}
}

// 启动时从插件包落盘支付运行目录只解压本机平台的可执行文件，其余平台产物不写盘；
// 已就绪的同摘要目录直接复用，不重新解压。
func TestPaymentRuntimeFromPackageExtractsOnlyHostArtifacts(t *testing.T) {
	host := "backend/provider-" + runtime.GOOS + "-" + runtime.GOARCH
	other := "backend/provider-plan9-386"
	packageData := paymentRuntimePackageFiles(t, map[string][]byte{host: []byte("host-provider"), other: []byte("other-provider")})
	packageDir := t.TempDir()
	digest := pluginHash(packageData)
	root, err := materializePaymentBackendFromPackage(packageDir, digest, "backend/provider", packageData)
	if err != nil {
		t.Fatal(err)
	}
	actual, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(host)))
	if err != nil || string(actual) != "host-provider" {
		t.Fatalf("host provider = %q err=%v", actual, err)
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(other))); !os.IsNotExist(err) {
		t.Fatalf("non-host provider must not be extracted: %v", err)
	}
	if !paymentRuntimeReady(root, digest, "backend/provider") {
		t.Fatal("runtime must be marked ready")
	}
	// 就绪后即使传入损坏的包字节也直接复用：摘要与就绪标记一一对应，调用方已对原始字节校验摘要。
	again, err := materializePaymentBackendFromPackage(packageDir, digest, "backend/provider", []byte("not a zip"))
	if err != nil || again != root {
		t.Fatalf("ready runtime was not reused: root=%q err=%v", again, err)
	}
}

func TestPaymentRuntimeLinksOnlyIdenticalHostExecutables(t *testing.T) {
	tag := runtime.GOOS + "-" + runtime.GOARCH
	onHost, nested := "backend/provider-"+tag, "backend/"+tag+"/provider"
	if runtime.GOOS == "windows" {
		onHost += ".exe"
		nested += ".exe"
	}
	files := map[string][]byte{
		"backend/provider": []byte("provider-A"),
		onHost:             []byte("provider-A"),
		nested:             []byte("provider-B"),
		"backend/config":   []byte("provider-A"),
	}
	data := paymentRuntimePackageFiles(t, files)
	dir := t.TempDir()
	root, err := materializePaymentBackendFromPackage(dir, pluginHash(data), "backend/provider", data)
	if err != nil {
		t.Fatal(err)
	}
	stats := make(map[string]os.FileInfo)
	for name, want := range files {
		path := filepath.Join(root, filepath.FromSlash(name))
		actual, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(actual, want) {
			t.Fatalf("%s = %q, want %q, err=%v", name, actual, want, err)
		}
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if runtime.GOOS != "windows" && info.Mode().Perm() != 0o700 {
			t.Fatalf("%s mode = %o", name, info.Mode().Perm())
		}
		stats[name] = info
	}
	main := stats["backend/provider"]
	if os.SameFile(main, stats[nested]) || os.SameFile(main, stats["backend/config"]) {
		t.Fatal("distinct provider or non-executable data shared the main file")
	}
	if !os.SameFile(main, stats[onHost]) {
		if err := os.Link(filepath.Join(root, "backend", "provider"), filepath.Join(dir, "probe")); err != nil {
			t.Skipf("filesystem does not support hard links: %v", err)
		}
		t.Fatal("identical host and main providers should share one file")
	}
}

func TestPaymentRuntimeLinkFailureFallsBackWithoutOverwriting(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "provider")
	// 源文件缺失可稳定触发链接失败，无须依赖特定文件系统。
	missing := filepath.Join(dir, "missing")
	if err := writePaymentRuntimeFile(target, []byte("original"), missing); err != nil {
		t.Fatal(err)
	}
	if err := writePaymentRuntimeFile(target, []byte("other"), missing); err == nil {
		t.Fatal("path collision overwrote an existing file")
	}
	got, err := os.ReadFile(target)
	if err != nil || string(got) != "original" {
		t.Fatalf("fallback content = %q, err=%v", got, err)
	}
}

func paymentRuntimePackage(t *testing.T, provider []byte) []byte {
	t.Helper()
	return paymentRuntimePackageFiles(t, map[string][]byte{"backend/provider": provider})
}

func paymentRuntimePackageFiles(t *testing.T, files map[string][]byte) []byte {
	t.Helper()
	manifest := []byte(`{"apiVersion":"yingce.plugin/v1","id":"test-payment-runtime","version":"1.0.0","name":"Test Payment Runtime","author":"Test","enabled":true,"runtime":{"backend":"rpc","backendEntry":"backend/provider"},"contributes":{"paymentProviders":[{"id":"test-payment","label":"Test Payment","icon":"brand:test","checkoutMode":"redirect","expiryPolicy":{"defaultMinutes":30,"minMinutes":5,"maxMinutes":1440}}]}}`)
	payload := map[string][]byte{"manifest.json": manifest}
	for name, content := range files {
		payload[name] = content
	}
	var buffer bytes.Buffer
	writer := zip.NewWriter(&buffer)
	for name, content := range payload {
		file, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := file.Write(content); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

func assertPaymentRuntimeProvider(t *testing.T, runtimeDir string, expected []byte) {
	t.Helper()
	actual, err := os.ReadFile(filepath.Join(runtimeDir, "backend", "provider"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(actual, expected) {
		t.Fatalf("runtime provider = %q, want %q", actual, expected)
	}
}

// 模拟重复启动时保留原包和线上注册表，仅清理非活动、可重建的支付运行副本。
func newPaymentCacheSweep(t *testing.T) (*Service, string, string, string) {
	t.Helper()
	s, _ := newPaymentLifecycleService(t, model.PaymentOrderCredited)
	dir := t.TempDir()
	pkg := filepath.Join(dir, "plugin-packages")
	old, oldDir := verifiedPaymentCacheFixture(t, pkg, []byte("prior-payment"))
	live, _ := verifiedPaymentCacheFixture(t, pkg, []byte("current-payment"))
	source := t.TempDir()
	t.Setenv("CANVAS_OFFICIAL_PLUGIN_DIR", source)
	for _, hash := range []string{old, live} {
		b, err := os.ReadFile(filepath.Join(pkg, hash+".yingce-plugin"))
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(filepath.Join(source, "payment.yingce-plugin"), b, 0600); err != nil {
			t.Fatal(err)
		}
		s.pluginRuntime, err = newPluginRuntime(dir)
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := s.sweepPaymentCache(t.Context(), time.Now()); err != nil {
		t.Fatal(err)
	}
	return s, pkg, oldDir, live
}

func TestPaymentCacheGraceAndReferenceProtection(t *testing.T) {
	s, pkg, rollback, live := newPaymentCacheSweep(t)
	c := s.pluginRuntime
	stale, unused := verifiedPaymentCacheFixture(t, pkg, []byte("no-active-reference"))
	running, runningDir := verifiedPaymentCacheFixture(t, pkg, []byte("started-on-this-process"))
	historical, historyDir := verifiedPaymentCacheFixture(t, pkg, []byte("historical-binding"))
	c.loadedPayments[running] = true
	records, err := c.readRegistry()
	if err != nil {
		t.Fatal(err)
	}
	for i := range records {
		if records[i].PackageSHA256 == live {
			if records[i].PreviousPaymentSHA256 != filepath.Base(rollback) {
				t.Fatal("preceding package not pinned for rollback")
			}
			records[i].History = []requestPackageVersion{{Version: "0.9.0", SHA256: historical}}
		}
	}
	if err := c.writeRegistry(records); err != nil {
		t.Fatal(err)
	}
	// 即使是很久前留下的目录，也不能把 mtime 当作失去引用的起始时间。
	now := time.Now().UTC()
	ancient := now.Add(-365 * 24 * time.Hour)
	for _, dir := range []string{rollback, unused, runningDir, historyDir, filepath.Join(pkg, "runtime", live)} {
		if err := os.Chtimes(dir, ancient, ancient); err != nil {
			t.Fatal(err)
		}
	}
	run := func(when time.Time) {
		t.Helper()
		if err := s.sweepPaymentCache(t.Context(), when); err != nil {
			t.Fatal(err)
		}
	}
	run(now)
	run(now.Add(paymentCacheGrace - time.Second))
	if _, err := os.Stat(unused); err != nil {
		t.Fatal("premature cleanup", err)
	}
	run(now.Add(paymentCacheGrace))
	if _, err := os.Stat(unused); !os.IsNotExist(err) {
		t.Fatalf("unused cache still exists: %v", err)
	}
	run(now.Add(365 * 24 * time.Hour))
	for _, dir := range []string{rollback, runningDir, historyDir, filepath.Join(pkg, "runtime", live)} {
		if _, err := os.Stat(dir); err != nil {
			t.Errorf("removed protected runtime %s", dir)
		}
	}
	for _, digest := range []string{stale, live, historical, running, filepath.Base(rollback)} {
		if _, err := os.Stat(filepath.Join(pkg, digest+".yingce-plugin")); err != nil {
			t.Error("archive was changed", err)
		}
	}
}

func TestPaymentCacheSkipsActiveOrdersAndRechecksRegistry(t *testing.T) {
	s, pkg, _, _ := newPaymentCacheSweep(t)
	c := s.pluginRuntime
	hash, dir := verifiedPaymentCacheFixture(t, pkg, []byte("order"))
	now := time.Now().UTC()
	run := func(day int) {
		t.Helper()
		if err := s.sweepPaymentCache(t.Context(), now.AddDate(0, 0, day)); err != nil {
			t.Fatal(err)
		}
	}
	run(0)
	record, err := c.readRegistry()
	if err != nil {
		t.Fatal(err)
	}
	record = append(record, pluginRegistryRecord{ID: "withdrawn-protocol", PackagePath: hash + ".yingce-plugin", PackageSHA256: hash, Withdrawn: true})
	if err := c.writeRegistry(record); err != nil {
		t.Fatal(err)
	}
	// 两次扫描之间短暂恢复引用并再次下架，不能沿用第一次的观察日期。
	state, err := readCacheObservations(filepath.Join(pkg, paymentCacheStateFile))
	if err != nil || !state.Since[hash].IsZero() {
		t.Fatal("reference did not clear pending observation", err)
	}
	if err := c.writeRegistry(record[:len(record)-1]); err != nil {
		t.Fatal(err)
	}
	run(8)
	run(14)
	if _, err := os.Stat(dir); err != nil {
		t.Fatal("reappearing reference did not reset grace period")
	}

	db, err := s.repo.BackupSQLDB()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("UPDATE payment_orders SET status=?,plugin_id=?,plugin_version=? WHERE id=?", model.PaymentOrderPending, "test-payment-runtime", "", "active-order"); err != nil {
		t.Fatal(err)
	}
	run(15)
	if _, err := os.Stat(dir); err != nil {
		t.Fatal("unversioned active order lost its provider")
	}
	if _, err := db.Exec("UPDATE payment_orders SET status=? WHERE id=?", model.PaymentOrderCredited, "active-order"); err != nil {
		t.Fatal(err)
	}
	run(16)
	run(23)
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("cleanable after order settlement and grace period", err)
	}
}

type cacheMaintenanceStatus struct {
	UpdateManager
	state hostupdate.Status
}

func (m cacheMaintenanceStatus) Status(context.Context) (hostupdate.Status, error) {
	return m.state, nil
}

func TestPaymentCacheCleanupSkipsMaintenanceAndSharing(t *testing.T) {
	s, pkg, _, _ := newPaymentCacheSweep(t)
	c := s.pluginRuntime
	hash, dir := verifiedPaymentCacheFixture(t, pkg, []byte("skip-candidate"))
	now := time.Now().UTC()
	if err := os.Chtimes(dir, now.Add(-3*paymentCacheGrace), now.Add(-3*paymentCacheGrace)); err != nil {
		t.Fatal(err)
	}
	if err := s.sweepPaymentCache(t.Context(), now.Add(-2*paymentCacheGrace)); err != nil {
		t.Fatal(err)
	}
	user, peer := c.paymentCacheUseLock(), c.paymentCacheUseLock()
	if err := user.RLock(); err != nil {
		t.Fatal(err)
	}
	defer user.Close()
	if err := peer.RLock(); err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	try := func() {
		t.Helper()
		if err := s.tryPaymentCacheCleanup(t.Context(), user); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(dir); err != nil {
			t.Fatal("removed while in use", err)
		}
	}
	try()
	if err := peer.Unlock(); err != nil {
		t.Fatal(err)
	}
	c.mutationMu.Lock()
	try()
	c.mutationMu.Unlock()
	for _, phase := range []hostupdate.Phase{hostupdate.PhaseBackingUp, hostupdate.PhaseVerifying, hostupdate.PhaseRollingBack, hostupdate.PhaseManualIntervention} {
		s.updateManager = cacheMaintenanceStatus{state: hostupdate.Status{Connected: true, Operation: hostupdate.Operation{Phase: phase}}}
		try()
	}
	s.updateManager = nil
	if err := s.tryPaymentCacheCleanup(t.Context(), user); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("expected cleanup after maintenance")
	}
	if _, err := os.Stat(filepath.Join(pkg, hash+".yingce-plugin")); err != nil {
		t.Fatal(err)
	}
}

func TestPaymentCacheKeepsRareModelAndAllOriginalPackages(t *testing.T) {
	s, pkg, _, _ := newPaymentCacheSweep(t)
	c := s.pluginRuntime
	data := testPluginPackage(t, []byte(`{"apiVersion":"yingce.plugin/v1","id":"rare-model-plugin","version":"1.0.0","name":"Rare model","author":"Test","documentation":"# Rare Model","contributes":{"providers":[{"id":"rare-model-plugin","label":"Rare","capabilities":["video"],"scopes":["canvas"],"create":{"method":"POST","path":"/tasks","fields":{"prompt":"request.prompt"}},"response":{"statusPaths":["status"]}}]}}`))
	if _, err := c.install(data, "rare.yingce-plugin"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.setEnabled("rare-model-plugin", false); err != nil {
		t.Fatal(err)
	}
	digest := pluginHash(data)
	archive := filepath.Join(pkg, digest+".yingce-plugin")
	ancient := time.Now().UTC().Add(-365 * 24 * time.Hour)
	if err := os.Chtimes(archive, ancient, ancient); err != nil {
		t.Fatal(err)
	}
	if err := s.sweepPaymentCache(t.Context(), time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	if err := s.sweepPaymentCache(t.Context(), time.Now().UTC().Add(365*24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	contents, err := os.ReadFile(archive)
	if err != nil || !bytes.Equal(contents, data) {
		t.Fatal("unused disabled model archive changed", err)
	}
	if _, err := c.setEnabled("rare-model-plugin", true); err != nil {
		t.Fatal(err)
	}
	if !c.registrySnapshot().IsCapability("rare-model-plugin", protocol.CapabilityVideo) {
		t.Fatal("model unavailable after reactivation")
	}
}

func TestPaymentCachePreservesPreviousPackageOnReplacement(t *testing.T) {
	s, pkg, _, live := newPaymentCacheSweep(t)
	c := s.pluginRuntime
	data := paymentRuntimePackage(t, []byte("replacement-provider"))
	if _, err := c.install(data, "replacement.yingce-plugin"); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(filepath.Join(pkg, live+".yingce-plugin")); err != nil || pluginHash(b) != live {
		t.Fatal("upload discarded the rollback archive", err)
	}
	keep, err := c.protectedPaymentCaches()
	if err != nil || !keep[live] || !keep[pluginHash(data)] {
		t.Fatalf("current and previous packages not protected: %v", err)
	}
}
