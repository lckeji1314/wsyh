package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/protocol"
	"yingce/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func newPaymentLifecycleService(t *testing.T, status model.PaymentOrderStatus) (*Service, protocol.Manifest) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+newID()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.PaymentOrder{}); err != nil {
		t.Fatal(err)
	}
	manifest := bundledPaymentPluginManifests()[0]
	manifest.Metadata.ID = "uploaded-payment"
	manifest.Metadata.Version = "1.0.0"
	manifest.Metadata.Enabled = true
	raw, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	center := &pluginRuntime{plugins: map[string]pluginRecord{
		manifest.Metadata.ID: {Raw: raw, Metadata: manifest.Metadata, Source: PluginOriginUploaded},
	}}
	order := model.PaymentOrder{ID: "active-order", UserID: "user", IdempotencyKey: "key", MerchantOrderNo: "merchant", ProviderID: manifest.Contributes.PaymentProviders[0].ID, PluginID: manifest.Metadata.ID, PluginVersion: manifest.Metadata.Version, Status: status}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	return &Service{repo: repository.New(db), pluginRuntime: center}, manifest
}

func TestPaymentPluginUpgradeBlockedByActiveOrders(t *testing.T) {
	svc, next := newPaymentLifecycleService(t, model.PaymentOrderPending)
	next.Metadata.Version = "2.0.0"
	if err := svc.ensurePaymentPluginLifecycle(next); err == nil || !strings.Contains(err.Error(), "未完成订单") {
		t.Fatalf("upgrade guard error = %v", err)
	}
}

func TestPaymentPluginRemovalAllowedAfterOrdersFinish(t *testing.T) {
	svc, manifest := newPaymentLifecycleService(t, model.PaymentOrderCredited)
	if err := svc.ensurePaymentPluginCanBeRemoved(manifest.Metadata.ID); err != nil {
		t.Fatalf("removal guard rejected completed order: %v", err)
	}
}

// 与真实加载路径共用打包、按平台提取和 .ready 生成逻辑。
func verifiedPaymentCacheFixture(t *testing.T, packageDir string, payload []byte) (digest, runtimeDir string) {
	t.Helper()
	data := paymentRuntimePackage(t, payload)
	digest = pluginHash(data)
	if err := os.MkdirAll(packageDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(packageDir, digest+".yingce-plugin"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	runtimeDir, err := materializePaymentBackendFromPackage(packageDir, digest, "backend/provider", data)
	if err != nil {
		t.Fatal(err)
	}
	return digest, runtimeDir
}

func TestPaymentCacheRemovalKeepsArchiveAndRebuilds(t *testing.T) {
	pkg := t.TempDir()
	payload := []byte("restore-me")
	digest, dir := verifiedPaymentCacheFixture(t, pkg, payload)
	// 文件系统可能立即复用已释放的目录 inode，明确区分两次物化的时间。
	stamp := time.Unix(1600000000, 0)
	if err := os.Chtimes(dir, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	verified, err := verifyPaymentCache(pkg, digest)
	if err != nil {
		t.Fatal(err)
	}
	if verified.pluginID != "test-payment-runtime" || verified.version != "1.0.0" {
		t.Fatalf("wrong plugin: %s %s", verified.pluginID, verified.version)
	}
	if err := verified.remove(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(dir); !os.IsNotExist(err) {
		t.Fatalf("cache still present: %v", err)
	}
	data, err := os.ReadFile(filepath.Join(pkg, digest+".yingce-plugin"))
	if err != nil || pluginHash(data) != digest {
		t.Fatalf("archive not preserved: %v", err)
	}
	restored, err := materializePaymentBackendFromPackage(pkg, digest, "backend/provider", data)
	if err != nil {
		t.Fatal(err)
	}
	assertPaymentRuntimeProvider(t, restored, payload)
	if err := verified.remove(); err == nil {
		t.Fatal("stale verification removed a rebuilt cache")
	}
	assertPaymentRuntimeProvider(t, restored, payload)
}

func TestPaymentCacheVerificationSkipsUnknownOrChangedFiles(t *testing.T) {
	for _, scenario := range []string{"extra", "extra-dir", "wrong-ready", "modified-provider", "wrong-package", "missing-package", "renamed-backend", "symlink-archive", "symlink-provider", "symlink-root", "symlink-package-dir"} {
		t.Run(scenario, func(t *testing.T) {
			pkg := filepath.Join(t.TempDir(), "plugin-packages")
			digest, dir := verifiedPaymentCacheFixture(t, pkg, []byte("unchanged"))
			result, err := verifyPaymentCache(pkg, digest)
			if err != nil {
				t.Fatal(err)
			}
			provider := filepath.Join(dir, "backend", "provider")
			archive := filepath.Join(pkg, digest+".yingce-plugin")
			original := provider
			switch scenario {
			case "extra":
				err = os.WriteFile(filepath.Join(dir, "user-notes"), []byte("keep"), 0o600)
			case "extra-dir":
				err = os.Mkdir(filepath.Join(dir, "backend", "user"), 0o700)
			case "wrong-ready":
				err = os.WriteFile(filepath.Join(dir, paymentRuntimeReadyFile), []byte(digest+"  "), 0o600)
			case "modified-provider":
				err = os.WriteFile(provider, []byte("tampered content"), 0o700)
			case "wrong-package":
				err = os.WriteFile(archive, paymentRuntimePackage(t, []byte("different")), 0o600)
			case "missing-package":
				err = os.Remove(archive)
			case "renamed-backend":
				err = os.Rename(filepath.Dir(provider), filepath.Join(dir, "other"))
				original = filepath.Join(dir, "other", "provider")
			default:
				link := map[string]string{"symlink-archive": archive, "symlink-provider": provider, "symlink-root": dir, "symlink-package-dir": pkg}[scenario]
				target := link + ".old"
				if err = os.Rename(link, target); err != nil {
					t.Fatal(err)
				}
				if err = os.Symlink(filepath.Base(target), link); err != nil {
					t.Skipf("cannot create symlinks: %v", err)
				}
				original = target
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err := verifyPaymentCache(pkg, digest); err == nil {
				t.Fatal("accepted unverifiable cache")
			}
			if err := result.remove(); err == nil {
				t.Fatal("removed changed cache")
			}
			if _, err := os.Lstat(original); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestPaymentCacheRejectsMissingOrExtraBackendFiles(t *testing.T) {
	for _, extra := range []bool{false, true} {
		pkg := t.TempDir()
		files := map[string][]byte{"backend/provider": []byte("data")}
		if extra {
			files["backend/provider-custom"] = []byte("user")
		}
		data := paymentRuntimePackageFiles(t, files)
		digest := pluginHash(data)
		if err := os.WriteFile(filepath.Join(pkg, digest+".yingce-plugin"), data, 0o600); err != nil {
			t.Fatal(err)
		}
		parsed, err := protocol.ParsePluginPackage(data)
		if err != nil {
			t.Fatal(err)
		}
		dir, err := materializePaymentBackend(pkg, digest, parsed)
		if err != nil {
			t.Fatal(err)
		}
		if !extra {
			if err := os.Remove(filepath.Join(dir, "backend", "provider")); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := verifyPaymentCache(pkg, digest); err == nil {
			t.Fatalf("accepted inconsistent files (extra=%v)", extra)
		}
	}
}

func TestPaymentCacheKeepsMixedContributions(t *testing.T) {
	payload := []byte("mixed")
	sample, err := protocol.ParsePluginPackage(paymentRuntimePackage(t, payload))
	if err != nil {
		t.Fatal(err)
	}
	sample.Manifest.Contributes.AICapabilities = []string{"image"}
	raw, err := json.Marshal(sample.Manifest)
	if err != nil {
		t.Fatal(err)
	}
	data := paymentRuntimePackageFiles(t, map[string][]byte{"backend/provider": payload, "manifest.json": raw})
	pkg := t.TempDir()
	digest := pluginHash(data)
	if err := os.WriteFile(filepath.Join(pkg, digest+".yingce-plugin"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	dir, err := materializePaymentBackendFromPackage(pkg, digest, "backend/provider", data)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifyPaymentCache(pkg, digest); err == nil {
		t.Fatal("accepted a mixed-contribution plugin")
	}
	assertPaymentRuntimeProvider(t, dir, payload)
}
