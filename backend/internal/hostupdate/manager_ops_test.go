package hostupdate

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type githubTestTransport func(*http.Request) (*http.Response, error)

func (f githubTestTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

func githubTestResponse(request *http.Request, status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body)), Request: request}
}

func TestPrivateGitHubDownloadsKeepCredentialsOnAPI(t *testing.T) {
	const repository = "example/open-ai-canvas-private"
	const version = "v1.8.3.2"
	var requests []string
	manager := &Manager{config: Config{Repository: repository, GitHubToken: "fixture-token", ComposeFile: "docker-compose.deploy.yml", StateDir: t.TempDir()}}
	manager.httpClient = &http.Client{Transport: githubTestTransport(func(request *http.Request) (*http.Response, error) {
		requests = append(requests, request.URL.Host+request.URL.Path)
		if request.URL.Host == "release-assets.githubusercontent.com" {
			if request.Header.Get("Authorization") != "" {
				t.Fatal("GitHub credential leaked to asset storage")
			}
			return githubTestResponse(request, 200, "checksum fixture"), nil
		}
		if request.URL.Host != "api.github.com" || request.Header.Get("Authorization") != "Bearer fixture-token" {
			t.Fatalf("missing API authentication: %s", request.URL.Host)
		}
		switch request.URL.Path {
		case "/repos/" + repository + "/releases":
			return githubTestResponse(request, 200, `[{"tag_name":"v9.0.0","draft":true},{"tag_name":"v9.0.0/../../other"},{"tag_name":"v1.8.3.2"},{"tag_name":"v1.8.3.1"}]`), nil
		case "/repos/" + repository + "/contents/docker-compose.deploy.yml":
			if request.URL.Query().Get("ref") != version || request.Header.Get("Accept") != "application/vnd.github.raw+json" {
				t.Fatal("Compose was not requested as raw content at the release tag")
			}
			return githubTestResponse(request, 200, "services: {}\n"), nil
		case "/repos/" + repository + "/releases/tags/" + version:
			return githubTestResponse(request, 200, `{"tag_name":"v1.8.3.2","assets":[{"id":42,"name":"SHA256SUMS"}]}`), nil
		case "/repos/" + repository + "/releases/assets/42":
			if request.Header.Get("Accept") != "application/octet-stream" {
				t.Fatal("asset was not requested as binary content")
			}
			response := githubTestResponse(request, 302, "")
			response.Header.Set("Location", "https://release-assets.githubusercontent.com/file?signature=fixture-secret")
			return response, nil
		default:
			t.Fatalf("unexpected GitHub API path: %s", request.URL.Path)
			return nil, nil
		}
	})}
	release, err := manager.latestRelease(context.Background())
	if err != nil || release.Version != version {
		t.Fatalf("release=%v err=%v", release, err)
	}
	compose, err := manager.prepareTargetCompose(version)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(compose)
	if err != nil || string(data) != "services: {}\n" {
		t.Fatalf("Compose=%q err=%v", data, err)
	}
	data, err = manager.downloadReleaseAsset(version, "SHA256SUMS", 100)
	if err != nil || string(data) != "checksum fixture" {
		t.Fatalf("asset=%q err=%v", data, err)
	}
	if len(requests) != 5 {
		t.Fatalf("expected 5 requests, got %v", requests)
	}
}

func TestGitHubDownloadRejectsUnsafeResponses(t *testing.T) {
	for _, test := range []struct {
		name     string
		status   int
		body     string
		location string
	}{
		{name: "unauthorized", status: 401},
		{name: "oversized", status: 200, body: "too long"},
		{name: "insecure redirect", status: 302, location: "http://release-assets.githubusercontent.com/file"},
		{name: "foreign redirect", status: 302, location: "https://example.com/file?secret=hidden"},
	} {
		t.Run(test.name, func(t *testing.T) {
			manager := &Manager{config: Config{Repository: "example/private", GitHubToken: "fixture-token"}}
			calls := 0
			manager.httpClient = &http.Client{Transport: githubTestTransport(func(request *http.Request) (*http.Response, error) {
				calls++
				response := githubTestResponse(request, test.status, test.body)
				response.Header.Set("Location", test.location)
				return response, nil
			})}
			_, err := manager.githubDownload(context.Background(), "/releases", "application/json", 3)
			if err == nil || calls != 1 {
				t.Fatalf("calls=%d err=%v", calls, err)
			}
			if strings.Contains(err.Error(), "hidden") || strings.Contains(err.Error(), "fixture-token") {
				t.Fatal("download error leaked credentials")
			}
		})
	}
}

func TestPrivateReleaseRequiresRequestedAsset(t *testing.T) {
	for _, body := range []string{
		`{"tag_name":"v1.8.3.2","assets":[]}`,
		`{"tag_name":"v1.8.3.2","draft":true,"assets":[{"id":42,"name":"SHA256SUMS"}]}`,
		`{"tag_name":"v1.8.3.3","assets":[{"id":42,"name":"SHA256SUMS"}]}`,
	} {
		manager := &Manager{config: Config{Repository: "example/private"}, httpClient: &http.Client{Transport: githubTestTransport(func(request *http.Request) (*http.Response, error) {
			return githubTestResponse(request, 200, body), nil
		})}}
		if _, err := manager.downloadReleaseAsset("v1.8.3.2", "SHA256SUMS", 100); err == nil {
			t.Fatalf("accepted unavailable asset: %s", body)
		}
	}
}

func TestUpdateSourceClearsCachedReleaseAndKeepsBackup(t *testing.T) {
	dir := t.TempDir()
	config := Config{Repository: "example/private", InstallDir: dir, StateDir: filepath.Join(dir, "state"), BackupDir: filepath.Join(dir, "backups")}
	manager, err := NewManager(config)
	if err != nil {
		t.Fatal(err)
	}
	manager.state.Repository = "ddcat-ai/open-ai-canvas"
	manager.state.LatestRelease = &Release{Version: "v9.0.0"}
	manager.state.LastBackup = &Backup{ID: "keep-backup"}
	if err := manager.saveStateLocked(); err != nil {
		t.Fatal(err)
	}
	manager, err = NewManager(config)
	if err != nil {
		t.Fatal(err)
	}
	if manager.state.LatestRelease != nil || manager.state.LastBackup.ID != "keep-backup" {
		t.Fatal("source change did not clear only the cached release")
	}
	manager.state.LatestRelease = &Release{Version: "v1.8.3.2"}
	manager.httpClient = &http.Client{Transport: githubTestTransport(func(*http.Request) (*http.Response, error) {
		return nil, errors.New("network failure with signed URL fixture-secret")
	})}
	if _, err := manager.Check(context.Background()); err == nil || strings.Contains(err.Error(), "fixture-secret") {
		t.Fatalf("unexpected download failure: %v", err)
	}
	if manager.state.LatestRelease != nil {
		t.Fatal("failed refresh retained a startable release")
	}
	data, err := os.ReadFile(manager.statePath())
	if err != nil {
		t.Fatal(err)
	}
	var state persistedState
	if err := json.Unmarshal(data, &state); err != nil || state.Repository != config.Repository {
		t.Fatalf("repository was not persisted: %v", err)
	}
}

func TestRepositoryAndPrivateImageNames(t *testing.T) {
	for _, repository := range []string{"https://github.com/example/private", "example/../private", "example/private?token=hidden", "example/private\n"} {
		if repository == strings.TrimSpace(repository) && repositoryPattern.MatchString(repository) {
			t.Fatalf("accepted invalid repository %q", repository)
		}
	}
	for _, repository := range []string{"ddcat-ai/open-ai-canvas", "example/open-ai-canvas-private"} {
		images := immutableImageRefs(repository, "v1.8.3.2")
		prefix := "ghcr.io/" + repository
		if images.backend != prefix+"-backend:1.8.3.2" || images.web != prefix+"-web:1.8.3.2" || images.agent != prefix+"-yingce-agent:1.8.3.2" {
			t.Fatalf("incorrect images for %s: %+v", repository, images)
		}
	}
	if !releaseVersionPattern.MatchString("v1.8.3.2") || CompareVersions("v1.8.3.2", "v1.8.3") <= 0 || CompareVersions("v1.8.4.3", "v1.8.3.2") <= 0 {
		t.Fatal("private version ordering is invalid")
	}
}

type recordingRunner struct {
	calls [][]string
}

func (r *recordingRunner) Run(_ context.Context, _ string, args, _ []string, stdout, _ io.Writer) error {
	r.calls = append(r.calls, append([]string(nil), args...))
	if stdout != nil {
		_, _ = io.WriteString(stdout, "backup-fixture")
	}
	return nil
}

func TestSetEnvValuePreservesOtherSettings(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, ".env")
	if err := os.WriteFile(path, []byte("# keep\nCANVAS_IMAGE_TAG=1.0.0\nPOSTGRES_DB=canvas\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := setEnvValue(path, "CANVAS_IMAGE_TAG", "1.2.2-preview.1"); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	value := string(data)
	if !strings.Contains(value, "# keep\n") || !strings.Contains(value, "POSTGRES_DB=canvas\n") || !strings.Contains(value, "CANVAS_IMAGE_TAG=1.2.2-preview.1\n") {
		t.Fatalf("unexpected env contents: %q", value)
	}
	stat, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if stat.Mode().Perm() != 0o640 {
		t.Fatalf("mode=%o, want 640", stat.Mode().Perm())
	}
}

func TestVerifyZipBackupRejectsCorruption(t *testing.T) {
	path := filepath.Join(t.TempDir(), "backup.zip")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	archive := zip.NewWriter(file)
	for name, content := range map[string]string{
		"metadata.json":    "{}",
		"database.dump":    "database",
		"backend-data.tar": "data",
	} {
		entry, createErr := archive.Create(name)
		if createErr != nil {
			t.Fatal(createErr)
		}
		if _, writeErr := io.WriteString(entry, content); writeErr != nil {
			t.Fatal(writeErr)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256(data)
	checksum := "sha256:" + hex.EncodeToString(hash[:])
	if err := verifyZipBackup(path, checksum); err != nil {
		t.Fatalf("valid backup rejected: %v", err)
	}
	if err := os.WriteFile(path, append(data, byte(1)), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := verifyZipBackup(path, checksum); err == nil {
		t.Fatal("corrupted backup was accepted")
	}
}

func TestCurrentVersionRejectsLatest(t *testing.T) {
	installDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(installDir, ".env"), []byte("CANVAS_IMAGE_TAG=latest\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	manager := &Manager{config: Config{InstallDir: installDir, EnvFile: ".env"}}
	if _, err := manager.currentVersion(); err == nil {
		t.Fatal("latest tag was accepted")
	}
}

func TestCreateBackupReadsBackendDataAsRoot(t *testing.T) {
	installDir := t.TempDir()
	backupDir := filepath.Join(installDir, "backups")
	if err := os.MkdirAll(backupDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installDir, ".env"), []byte("POSTGRES_USER=canvas\nPOSTGRES_DB=canvas\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runner := &recordingRunner{}
	manager := &Manager{
		config: Config{InstallDir: installDir, ComposeFile: "docker-compose.deploy.yml", EnvFile: ".env", BackupDir: backupDir},
		runner: runner,
	}
	if _, err := manager.createBackup("v1.2.2-preview.2"); err != nil {
		t.Fatal(err)
	}
	for _, call := range runner.calls {
		joined := strings.Join(call, " ")
		if strings.Contains(joined, "run --rm --no-deps --pull never -T --user root --entrypoint tar backend -C /data -cf - .") {
			return
		}
	}
	t.Fatalf("backend data backup did not use root: %#v", runner.calls)
}

func TestCheckWritableDirectory(t *testing.T) {
	directory := t.TempDir()
	if err := checkWritableDirectory(directory); err != nil {
		t.Fatalf("writable directory rejected: %v", err)
	}
	entries, err := os.ReadDir(directory)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("write probe was not cleaned up: %v", entries)
	}
	if err := checkWritableDirectory(filepath.Join(directory, "missing")); err == nil {
		t.Fatal("missing directory was accepted")
	}
}

func TestComposeProjectNameUsesInstallDirectory(t *testing.T) {
	cases := map[string]string{
		"/opt/yingce":           "yingce",
		"/srv/Open AI Canvas_2": "openaicanvas_2",
		"/":                     "open-ai-canvas",
		"/srv/!!!":              "open-ai-canvas",
	}
	for installDir, want := range cases {
		if got := composeProjectName(installDir); got != want {
			t.Errorf("composeProjectName(%q) = %q, want %q", installDir, got, want)
		}
	}
}

func TestWriteComposeEnvOverrideReplacesImageRefs(t *testing.T) {
	installDir := t.TempDir()
	stateDir := filepath.Join(installDir, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	envPath := filepath.Join(installDir, ".env")
	if err := os.WriteFile(envPath, []byte("CANVAS_BACKEND_IMAGE=old-backend\nCANVAS_WEB_IMAGE=old-web\nPOSTGRES_DB=canvas\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	manager := &Manager{config: Config{InstallDir: installDir, EnvFile: ".env", StateDir: stateDir}}
	path, err := manager.writeComposeEnvOverride(deploymentImages{backend: "new-backend", web: "new-web", agent: "new-agent"})
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(path)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	value := string(data)
	if !strings.Contains(value, "CANVAS_BACKEND_IMAGE=new-backend\n") || !strings.Contains(value, "CANVAS_WEB_IMAGE=new-web\n") || !strings.Contains(value, "CANVAS_YINGCE_AGENT_IMAGE=new-agent\n") || !strings.Contains(value, "POSTGRES_DB=canvas\n") {
		t.Fatalf("unexpected override env: %q", value)
	}
}

// v1.5.8.x 的 Host Updater 只注入 backend/web 镜像，也不会生成 Agent Token。
// 部署 Compose 中 Agent 相关变量必须有回退值，否则旧更新器的预检会直接失败。
func TestDeployComposeAgentVariablesFallbackForLegacyUpdater(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "docker-compose.deploy.yml"))
	if err != nil {
		t.Fatal(err)
	}
	compose := string(data)
	for _, required := range []string{"${CANVAS_YINGCE_AGENT_IMAGE:?", "${YINGCE_AGENT_TOKEN:?"} {
		if strings.Contains(compose, required) {
			t.Errorf("docker-compose.deploy.yml must not hard-require %s…}", required)
		}
	}
	for _, fallback := range []string{"${CANVAS_YINGCE_AGENT_IMAGE:-", "${YINGCE_AGENT_TOKEN:-${CANVAS_UPDATER_TOKEN:?"} {
		if !strings.Contains(compose, fallback) {
			t.Errorf("docker-compose.deploy.yml is missing fallback %s…}", fallback)
		}
	}
}
