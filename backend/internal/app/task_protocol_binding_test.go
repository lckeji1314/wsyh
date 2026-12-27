package app

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/protocol"
	"yingce/backend/internal/repository"
)

func TestModelReleaseSurvivesUpgradeAndRestart(t *testing.T) {
	allowLoopbackProviderTest(t)
	t.Setenv("REDIS_URL", "")
	t.Setenv("CANVAS_OFFICIAL_PLUGIN_DIR", t.TempDir())
	svc, db := newMediaRecoveryTestService(t)
	svc.dataDir = channelTestDataDir(t)
	var err error
	svc.coordinator, err = platform.NewCoordinator("sqlite")
	if err != nil {
		t.Fatal(err)
	}
	restart := func() {
		t.Helper()
		svc.pluginRuntime, err = newPluginRuntime(svc.dataDir)
		if err != nil {
			t.Fatal(err)
		}
	}
	restart()
	requests := []string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		requests = append(requests, req.Method+" "+req.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"id":"original-job","status":"processing"}`)
	}))
	defer server.Close()
	channel := model.ModelChannel{ID: "release-channel", Scope: model.ChannelScopeSystem, Enabled: true, BaseURL: server.URL, APIKey: "fixture"}
	if err := db.Create(&channel).Error; err != nil {
		t.Fatal(err)
	}
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	const providerID = "release-video"
	archive := func(version, path string) []byte {
		return testPluginPackage(t, []byte(fmt.Sprintf(`{"apiVersion":"yingce.plugin/v2","id":"release-family","version":%q,"name":"Release test","author":"Test","documentation":"# Test","contributes":{"providers":[{"id":"release-video","label":"Release video","capabilities":["video"],"scopes":["admin.system-channel","canvas"],"detachedPolling":true,"create":{"method":"POST","path":"/%[2]s/jobs","body":{"model":{"$ref":"request.model"}}},"poll":{"method":"GET","path":"/%[2]s/jobs/{{taskId}}"},"cancel":{"method":"DELETE","path":"/%[2]s/jobs/{{taskId}}"},"response":{"taskIdPaths":["id"],"statusPaths":["status"]}}]}}`, version, path)))
	}
	install := func(version, path string) PluginView {
		t.Helper()
		item, err := svc.InstallPluginForAdmin(admin, archive(version, path), "release.yingce-plugin")
		if err != nil {
			t.Fatal(err)
		}
		return item
	}
	save := func(key, digest string, previous *model.ChannelModel) *model.ChannelModel {
		t.Helper()
		req := ChannelModelRequest{ModelKey: key, Protocol: providerID, ProtocolRelease: digest, Capability: "video", CapabilityConfig: DefaultModelCapabilityConfigForModel(providerID, key), PriceTiers: []ChannelModelPriceTierRequest{{BillingMode: "fixed_request", PriceConfigured: true}}}
		id := ""
		if previous != nil {
			id, req.ExpectedUpdatedAt, req.ExpectedPriceVersion = previous.ID, previous.UpdatedAt, previous.PriceVersion
		}
		row, err := svc.SaveAdminChannelModel(admin, channel.ID, id, req)
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	userID := testGroupUserID(svc)
	taskRequest := func(key string) CreateTaskRequest {
		return CreateTaskRequest{Type: "canvas_video", Prompt: "test", Input: map[string]any{"mode": "video", "config": map[string]any{"channelId": channel.ID, "model": key, "protocolRelease": "client-value"}}}
	}
	create := func(key string) *model.Task {
		t.Helper()
		job, err := svc.CreateTask(userID, taskRequest(key))
		if err != nil {
			t.Fatal(err)
		}
		stored, err := svc.repo.Task(job.ID)
		if err != nil {
			t.Fatal(err)
		}
		return stored
	}
	run := func(task *model.Task) {
		t.Helper()
		_, _, err := svc.processTask(t.Context(), *task)
		var pending providerStatePendingError
		if !errors.As(err, &pending) || pending.TaskID != "original-job" {
			t.Fatalf("dispatch: %v", err)
		}
	}
	first := install("1.0.0", "first")
	oldSKU := save("standard", "", nil)
	unboundSKU := save("legacy-unbound", "", nil)
	if err := db.Model(unboundSKU).UpdateColumn("protocol_release", "").Error; err != nil {
		t.Fatal(err)
	}
	oldJob := create(oldSKU.ModelKey)
	var binding taskProtocolBinding
	if err := json.Unmarshal([]byte(oldJob.ProtocolBindingJSON), &binding); err != nil || binding.Digest != first.SHA256 || binding.PluginID != "release-family" || binding.ProviderID != providerID {
		t.Fatalf("bad admitted binding: %v %v", binding, err)
	}
	attempt, err := svc.beginTaskRouteAttempt(oldJob)
	if err != nil || attempt.ProtocolBindingJSON != oldJob.ProtocolBindingJSON || attempt.ChannelModelID != oldSKU.ID || attempt.ChannelID != channel.ID {
		t.Fatalf("attempt binding: %v", err)
	}
	run(oldJob)
	second := install("2.0.0", "second")
	if _, err := svc.InstallPluginForAdmin(admin, archive("1.0.0", "modified"), "changed.yingce-plugin"); err == nil {
		t.Fatal("replaced archived release")
	}
	if _, err := selectModelRelease(svc.protocolRegistry(), "other-provider", first.SHA256); err == nil {
		t.Fatal("accepted unrelated provider")
	}
	if _, err := svc.ResolveSystemProxyContract(providerID, strings.Repeat("0", 64)); err == nil {
		t.Fatal("unknown release fell back to the current version")
	}
	historical := *oldJob
	historical.ProtocolBindingJSON, historical.ProviderRequestID, historical.Status = "", "original-job", model.TaskStatusFailed
	if _, err := svc.queryFailedVideoTask(t.Context(), &historical, userID); err == nil || !strings.Contains(err.Error(), "历史任务缺少可核验的插件版本") {
		t.Fatalf("historical receipt without a snapshot used an ambiguous release: %v", err)
	}
	newSKU := save("flash", second.SHA256, nil)
	if first.SHA256 != save(oldSKU.ModelKey, "", oldSKU).ProtocolRelease {
		t.Fatal("ordinary edit upgraded the old model")
	}
	run(create(oldSKU.ModelKey))
	newJob := create(newSKU.ModelKey)
	run(newJob)
	catalog, err := svc.ModelCatalogForGuest()
	if err != nil {
		t.Fatal(err)
	}
	if len(catalog.Channels) != 1 || !slices.ContainsFunc(catalog.Channels[0].Models, func(item PublicChannelModel) bool {
		return item.ID == unboundSKU.ID && item.Available
	}) {
		t.Fatal("available unbound video model missing from public catalog")
	}
	queued := create(unboundSKU.ModelKey)
	queuedBinding, err := decodeTaskProtocolBinding(queued.ProtocolBindingJSON)
	if err != nil || queuedBinding.Digest != second.SHA256 || queuedBinding.Version != "2.0.0" {
		t.Fatalf("unbound model task did not pin the current release: %v, %v", queuedBinding, err)
	}
	storedSKU, err := svc.repo.ChannelModel(unboundSKU.ID)
	if err != nil || storedSKU.ProtocolRelease != "" {
		t.Fatalf("reading the catalog or admitting a task changed the unbound model: %v", err)
	}
	for _, target := range []struct {
		digest string
		path   string
	}{{first.SHA256, "/first/jobs"}, {second.SHA256, "/second/jobs"}} {
		contract, err := svc.ResolveSystemProxyContract(providerID, target.digest)
		if err != nil || !slices.Equal(contract.DeclaredPostPaths(), []string{target.path}) {
			t.Fatalf("proxy uses wrong release: %v %v", contract.DeclaredPostPaths(), err)
		}
		wantVersion := "1.0.0"
		if target.digest == second.SHA256 {
			wantVersion = "2.0.0"
		}
		if trace := contract.LogProtocol(); trace.ProtocolPluginVersion != wantVersion || trace.ProtocolPluginID != "release-family" || trace.ProtocolProviderID != providerID || trace.ProtocolPluginName != "Release test" {
			t.Fatalf("proxy protocol for %s = %+v", target.path, trace)
		}
	}
	oldSKU, err = svc.repo.ChannelModel(oldSKU.ID)
	if err != nil {
		t.Fatal(err)
	}
	save("standard-renamed", second.SHA256, oldSKU)
	restart()
	resumed, err := svc.repo.Task(oldJob.ID)
	if err != nil || resumed.ProviderRequestID != "original-job" {
		t.Fatalf("lost receipt: %v", err)
	}
	run(resumed)
	if want := []string{"POST /v1/first/jobs", "POST /v1/first/jobs", "POST /v1/second/jobs", "GET /v1/first/jobs/original-job"}; !slices.Equal(requests, want) {
		t.Fatal(requests)
	}
	page, err := svc.AdminAPICallLogs(admin, APICallLogQuery{})
	if err != nil {
		t.Fatal(err)
	}
	for _, sample := range []struct{ taskID, version string }{{oldJob.ID, "1.0.0"}, {newJob.ID, "2.0.0"}} {
		index := slices.IndexFunc(page.Logs, func(log model.ApiCallLog) bool { return log.TaskID == sample.taskID && log.RequestKind == "create" })
		if index < 0 {
			t.Fatalf("missing request for task %s", sample.taskID)
		}
		entry := page.Logs[index]
		want := model.APICallProtocol{ProtocolPluginID: "release-family", ProtocolPluginName: "Release test", ProtocolPluginVersion: sample.version, ProtocolProviderID: providerID}
		if entry.APICallProtocol != want || sample.taskID == oldJob.ID && entry.PollCount != 1 {
			t.Fatalf("request after upgrade and poll: protocol=%+v, polls=%d", entry.APICallProtocol, entry.PollCount)
		}
		detail, err := svc.AdminAPICallLog(admin, entry.ID)
		if err != nil || detail.APICallProtocol != want {
			t.Fatalf("request detail lost original release: %v, %v", detail, err)
		}
		data, err := svc.AdminAPICallLogsCSV(admin, APICallLogQuery{IDs: []string{entry.ID}})
		if err != nil {
			t.Fatal(err)
		}
		rows, err := csv.NewReader(bytes.NewReader(data)).ReadAll()
		if err != nil || len(rows) != 2 || len(rows[1]) < 4 || !slices.Equal(rows[1][len(rows[1])-4:], []string{want.ProtocolPluginID, want.ProtocolPluginName, want.ProtocolPluginVersion, want.ProtocolProviderID}) {
			t.Fatalf("CSV lost original release: %v, %v", rows, err)
		}
	}
	cancelInput, err := svc.providerCancellationInput(resumed)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.cancelProviderTask(t.Context(), cancelInput, resumed.ProviderRequestID); err != nil {
		t.Fatal(err)
	}
	if requests[len(requests)-1] != "DELETE /v1/first/jobs/original-job" {
		t.Fatal(requests)
	}
	if _, err := svc.SetPluginEnabled("release-family", false); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.providerCancellationInput(resumed); err == nil {
		t.Fatal("disabled release still executable")
	}
	if _, err := svc.SetPluginEnabled("release-family", true); err != nil {
		t.Fatal(err)
	}
	if err := svc.UninstallPlugin("release-family"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CreateTask(userID, taskRequest(unboundSKU.ModelKey)); err == nil {
		t.Fatal("unbound model admitted a new task after the plugin was withdrawn")
	}
	if _, _, err := svc.processTask(t.Context(), *queued); err == nil || !strings.Contains(err.Error(), "已撤下") {
		t.Fatalf("withdrawn release submitted queued task: %v", err)
	}
	if err := db.Model(resumed).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.QueryFailedVideoTask(t.Context(), userID, resumed.ID); err != nil {
		t.Fatal(err)
	}
	if requests[len(requests)-1] != "GET /v1/first/jobs/original-job" || len(requests) != 6 {
		t.Fatal(requests)
	}
	if err := db.Model(&channel).Update("base_url", server.URL+"/other-region").Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := svc.processTask(t.Context(), *resumed); err == nil || !strings.Contains(err.Error(), "原任务") || len(requests) != 6 {
		t.Fatalf("wrong region: %v %v", requests, err)
	}
	if err := os.WriteFile(filepath.Join(svc.pluginRuntime.packageDir, first.SHA256+".yingce-plugin"), []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := newPluginRuntime(svc.dataDir); err == nil || !strings.Contains(err.Error(), "摘要校验失败") {
		t.Fatalf("corrupt archive: %v", err)
	}
}

func newLegacyModelProtocolBindingFixture(t *testing.T) (*gorm.DB, *repository.Repository, string, string) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "binding.db")+"?_busy_timeout=5000&_journal_mode=WAL"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(4)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.SystemSetting{}, &model.ChannelModel{}); err != nil {
		t.Fatal(err)
	}
	dataDir := t.TempDir()
	packageDir := filepath.Join(dataDir, "plugin-packages")
	if err := os.MkdirAll(packageDir, 0o700); err != nil {
		t.Fatal(err)
	}
	data := testPluginPackage(t, []byte(`{"apiVersion":"yingce.plugin/v2","id":"legacy-package","version":"1.0.0","name":"Legacy","author":"Test","documentation":"# Original","contributes":{"providers":[{"id":"legacy-video","label":"Original video","capabilities":["video"],"scopes":["admin.system-channel","canvas"],"create":{"method":"POST","path":"/old/jobs","body":{"model":{"$ref":"request.model"}}},"response":{"taskIdPaths":["id"],"statusPaths":["status"]}}]}}`))
	digest := pluginHash(data)
	if err := os.WriteFile(filepath.Join(packageDir, digest+".yingce-plugin"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	pkg, err := protocol.InspectPluginPackage(data)
	if err != nil {
		t.Fatal(err)
	}
	center := &pluginRuntime{registryPath: filepath.Join(dataDir, "plugin_registry.json")}
	if err := center.writeRegistry([]pluginRegistryRecord{{ID: pkg.Manifest.Metadata.ID, Raw: pkg.ManifestRaw, Source: PluginOriginOfficial, PackagePath: digest + ".yingce-plugin", PackageSHA256: digest}}); err != nil {
		t.Fatal(err)
	}
	return db, repository.New(db), dataDir, digest
}

func TestLegacyModelProtocolBindingPreservesExistingConfiguration(t *testing.T) {
	db, repo, dataDir, digest := newLegacyModelProtocolBindingFixture(t)
	items := []model.ChannelModel{
		{ID: "null", ChannelID: "channel", ModelKey: "original", ProviderModelKey: "upstream", Protocol: "legacy-video", Capability: "video", Enabled: true, PriceConfigured: true, UnitPriceMicrocredits: 123, PriceVersion: 7, CapabilityVersion: 9, CapabilityConfigJSON: `{"video":{"custom":"keep"}}`},
		{ID: "empty", ChannelID: "channel", ModelKey: "disabled", Protocol: "legacy-video", Enabled: false},
		{ID: "pinned", ChannelID: "channel", ModelKey: "pinned", Protocol: "legacy-video", ProtocolRelease: strings.Repeat("a", 64)},
		{ID: "unconfigured", ChannelID: "channel", ModelKey: "unconfigured"},
	}
	if err := db.Create(&items).Error; err != nil {
		t.Fatal(err)
	}
	// PostgreSQL AddColumn leaves existing protocol_release cells as SQL NULL.
	if err := db.Model(&model.ChannelModel{}).Where("id = ?", "null").UpdateColumn("protocol_release", nil).Error; err != nil {
		t.Fatal(err)
	}
	var before []model.ChannelModel
	if err := db.Order("id").Find(&before).Error; err != nil {
		t.Fatal(err)
	}
	registryPath := filepath.Join(dataDir, "plugin_registry.json")
	registryBefore, err := os.ReadFile(registryPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := BindLegacyChannelModelProtocolReleases(repo, dataDir); err != nil {
		t.Fatal(err)
	}
	var after []model.ChannelModel
	if err := db.Order("id").Find(&after).Error; err != nil {
		t.Fatal(err)
	}
	for i := range before {
		if before[i].ID == "null" || before[i].ID == "empty" {
			before[i].ProtocolRelease = digest
		}
	}
	if !reflect.DeepEqual(before, after) {
		t.Fatal("migration changed configuration beyond the two missing release bindings")
	}
	registryAfter, err := os.ReadFile(registryPath)
	if err != nil || string(registryAfter) != string(registryBefore) {
		t.Fatalf("migration changed the source registry: %v", err)
	}
	archive, err := os.ReadFile(filepath.Join(dataDir, "plugin-packages", digest+".yingce-plugin"))
	if err != nil || pluginHash(archive) != digest {
		t.Fatalf("migration changed the original archive: %v", err)
	}
}

func TestLegacyModelProtocolBindingRejectsUnverifiableSourceAndRetries(t *testing.T) {
	for _, scenario := range []string{"missing_archive", "corrupt_archive", "wrong_version", "wrong_provider", "ambiguous_provider"} {
		t.Run(scenario, func(t *testing.T) {
			db, repo, dataDir, digest := newLegacyModelProtocolBindingFixture(t)
			row := model.ChannelModel{ID: "legacy", ChannelID: "channel", ModelKey: "legacy", Protocol: "legacy-video"}
			if err := db.Create(&row).Error; err != nil {
				t.Fatal(err)
			}
			center := &pluginRuntime{registryPath: filepath.Join(dataDir, "plugin_registry.json")}
			records, err := center.readRegistry()
			if err != nil {
				t.Fatal(err)
			}
			originalRaw := append([]byte(nil), records[0].Raw...)
			archivePath := filepath.Join(dataDir, "plugin-packages", digest+".yingce-plugin")
			originalArchive, err := os.ReadFile(archivePath)
			if err != nil {
				t.Fatal(err)
			}
			switch scenario {
			case "missing_archive":
				err = os.Remove(archivePath)
			case "corrupt_archive":
				err = os.WriteFile(archivePath, []byte("corrupt"), 0o600)
			case "wrong_version", "wrong_provider":
				var changed protocol.Manifest
				if err := json.Unmarshal(originalRaw, &changed); err != nil {
					t.Fatal(err)
				}
				if scenario == "wrong_version" {
					changed.Metadata.Version = "9.0.0"
				} else {
					changed.Contributes.Providers[0].ID = "other-video"
					if err := db.Model(&row).UpdateColumn("protocol", "other-video").Error; err != nil {
						t.Fatal(err)
					}
				}
				records[0].Raw, err = json.Marshal(changed)
				if err == nil {
					err = center.writeRegistry(records)
				}
			case "ambiguous_provider":
				err = center.writeRegistry(append(records, records[0]))
			}
			if err != nil {
				t.Fatal(err)
			}
			wantError := map[string]string{
				"missing_archive": "读取请求插件", "corrupt_archive": "摘要校验失败", "wrong_version": "与原包清单不符",
				"wrong_provider": "registry 协议与原包不一致", "ambiguous_provider": "对应多个当前插件包",
			}[scenario]
			if err := BindLegacyChannelModelProtocolReleases(repo, dataDir); err == nil || !strings.Contains(err.Error(), wantError) {
				t.Fatalf("unverifiable original package: want %q, got %v", wantError, err)
			}
			var markers int64
			if err := db.Model(&model.SystemSetting{}).Count(&markers).Error; err != nil || markers != 0 {
				t.Fatalf("failed migration left a completion record: %d %v", markers, err)
			}
			var stored model.ChannelModel
			if err := db.First(&stored, "id = ?", row.ID).Error; err != nil || stored.ProtocolRelease != "" {
				t.Fatalf("failed migration changed the model: %v", err)
			}
			records[0].Raw = originalRaw
			if err := center.writeRegistry(records[:1]); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(archivePath, originalArchive, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := db.Model(&row).UpdateColumn("protocol", "legacy-video").Error; err != nil {
				t.Fatal(err)
			}
			if err := BindLegacyChannelModelProtocolReleases(repo, dataDir); err != nil {
				t.Fatalf("repairing the original source did not allow retry: %v", err)
			}
		})
	}
}

func TestLegacyModelProtocolBindingRollsBackAllRows(t *testing.T) {
	db, repo, dataDir, digest := newLegacyModelProtocolBindingFixture(t)
	items := []model.ChannelModel{{ID: "a", ChannelID: "channel", ModelKey: "a", Protocol: "legacy-video"}, {ID: "b", ChannelID: "channel", ModelKey: "b", Protocol: "legacy-video"}}
	if err := db.Create(&items).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`CREATE TRIGGER reject_second_binding BEFORE UPDATE OF protocol_release ON channel_models WHEN NEW.id = 'b' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`).Error; err != nil {
		t.Fatal(err)
	}
	if err := BindLegacyChannelModelProtocolReleases(repo, dataDir); err == nil {
		t.Fatal("database write failure was swallowed")
	}
	var bound, markers int64
	if err := db.Model(&model.ChannelModel{}).Where("protocol_release <> ''").Count(&bound).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.SystemSetting{}).Count(&markers).Error; err != nil || bound != 0 || markers != 0 {
		t.Fatalf("migration was only partially rolled back: bound=%d markers=%d err=%v", bound, markers, err)
	}
	if err := db.Exec("DROP TRIGGER reject_second_binding").Error; err != nil {
		t.Fatal(err)
	}
	if err := BindLegacyChannelModelProtocolReleases(repo, dataDir); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ChannelModel{}).Where("protocol_release = ?", digest).Count(&bound).Error; err != nil || bound != 2 {
		t.Fatalf("retry did not bind both original models: %d %v", bound, err)
	}
}

func TestLegacyModelProtocolBindingCompletesEmptyAndRunsOnce(t *testing.T) {
	db, repo, dataDir, _ := newLegacyModelProtocolBindingFixture(t)
	if err := os.WriteFile(filepath.Join(dataDir, "plugin_registry.json"), []byte("unreadable registry"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := BindLegacyChannelModelProtocolReleases(repo, dataDir); err != nil {
		t.Fatalf("empty first installation read the registry: %v", err)
	}
	item := model.ChannelModel{ID: "new", ChannelID: "channel", ModelKey: "new", Protocol: "legacy-video"}
	if err := db.Create(&item).Error; err != nil {
		t.Fatal(err)
	}
	if err := BindLegacyChannelModelProtocolReleases(repo, dataDir); err != nil {
		t.Fatalf("completed migration read the registry again: %v", err)
	}
	if err := db.First(&item, "id = ?", item.ID).Error; err != nil || item.ProtocolRelease != "" {
		t.Fatalf("restart silently bound a newly created model: %v", err)
	}
	if err := db.Model(&model.SystemSetting{}).Where("key = ?", "legacy_channel_model_protocol_binding_v1").UpdateColumn("value_json", `{"version":1,"complete":false}`).Error; err != nil {
		t.Fatal(err)
	}
	if err := BindLegacyChannelModelProtocolReleases(repo, dataDir); err == nil || !strings.Contains(err.Error(), "绑定记录无效") {
		t.Fatalf("invalid receipt was treated as permission to choose a new package: %v", err)
	}
}

func TestLegacyModelProtocolBindingConcurrentClaim(t *testing.T) {
	db, repo, dataDir, digest := newLegacyModelProtocolBindingFixture(t)
	item := model.ChannelModel{ID: "legacy", ChannelID: "channel", ModelKey: "legacy", Protocol: "legacy-video"}
	if err := db.Create(&item).Error; err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	results := make(chan error, 2)
	for range 2 {
		go func() {
			<-start
			results <- BindLegacyChannelModelProtocolReleases(repo, dataDir)
		}()
	}
	close(start)
	for range 2 {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.First(&item, "id = ?", item.ID).Error; err != nil || item.ProtocolRelease != digest {
		t.Fatalf("concurrent startup lost the original binding: %v", err)
	}
	var receipt model.SystemSetting
	if err := db.First(&receipt, "key = ?", "legacy_channel_model_protocol_binding_v1").Error; err != nil || !strings.Contains(receipt.ValueJSON, `"bound":1`) {
		t.Fatalf("concurrent startup replaced the successful receipt: %s %v", receipt.ValueJSON, err)
	}
}
