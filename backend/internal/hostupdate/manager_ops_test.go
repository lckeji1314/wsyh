package hostupdate

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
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
	sources := Sources{GitHubSource: "direct", ImageSource: "ghcr"}
	release, err := manager.latestRelease(context.Background(), sources)
	if err != nil || release.Version != version {
		t.Fatalf("release=%v err=%v", release, err)
	}
	compose, err := manager.prepareTargetCompose(version, sources)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(compose)
	if err != nil || string(data) != "services: {}\n" {
		t.Fatalf("Compose=%q err=%v", data, err)
	}
	data, err = manager.downloadReleaseAssetForSources(version, "SHA256SUMS", 100, sources)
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
		if _, err := manager.downloadReleaseAssetForSources("v1.8.3.2", "SHA256SUMS", 100, Sources{GitHubSource: "direct", ImageSource: "ghcr"}); err == nil {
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

func TestLatestReleaseSkipsContentOnlyPages(t *testing.T) {
	const repository = "example-org/canvas"
	requests := 0
	transport := sourceTransport(func(request *http.Request) (*http.Response, error) {
		requests++
		wantPage := ""
		if requests > 1 {
			wantPage = strconv.Itoa(requests)
		}
		query := request.URL.Query()
		if request.URL.Scheme != "https" || request.URL.Host != "api.github.com" || request.URL.Path != "/repos/"+repository+"/releases" || query.Get("per_page") != "30" || query.Get("page") != wantPage {
			return nil, fmt.Errorf("unexpected URL for page %d: %s", requests, request.URL)
		}
		var body string
		switch requests {
		case 1, 2:
			content := make([]string, 30)
			for index := range content {
				content[index] = fmt.Sprintf(`{"tag_name":"inspirations-v1-%d"}`, (requests-1)*30+index+1)
			}
			body = "[" + strings.Join(content, ",") + "]"
		case 3:
			body = `[{"tag_name":"v2.9.0"},{"tag_name":"v3.0.0-preview.2","prerelease":true},
				{"tag_name":"v8.0.0","draft":true},{"tag_name":"9.0.0"},
				{"tag_name":"v3.0.0-preview.10","prerelease":true}]`
		default:
			return nil, fmt.Errorf("requested page %d after finding an application release", requests)
		}
		response := sourceResponse(http.StatusOK, body)
		response.Header.Set("Link", `<https://untrusted.example/page/100>; rel="last", <https://untrusted.example/page/99>; rel="next"`)
		return response, nil
	})
	manager := &Manager{config: Config{Repository: repository}, httpClient: &http.Client{Transport: transport}}
	release, err := manager.latestRelease(context.Background(), Sources{"direct", "ghcr"})
	if err != nil {
		t.Fatal(err)
	}
	if requests != 3 || release == nil || release.Version != "v3.0.0-preview.10" || !release.Prerelease {
		t.Fatalf("after %d requests, got release %#v", requests, release)
	}
}

func TestLatestReleaseStopsWithoutNextLink(t *testing.T) {
	requests := 0
	transport := sourceTransport(func(request *http.Request) (*http.Response, error) {
		requests++
		if requests > 1 {
			return nil, fmt.Errorf("requested another page without a next link: %s", request.URL)
		}
		response := sourceResponse(http.StatusOK, `[{"tag_name":"inspirations-v1-1"}]`)
		response.Header.Set("Link", `<https://api.github.com/repos/example-org/canvas/releases?page=3>; rel="last"`)
		return response, nil
	})
	manager := &Manager{config: Config{Repository: "example-org/canvas"}, httpClient: &http.Client{Transport: transport}}
	release, err := manager.latestRelease(context.Background(), Sources{"direct", "ghcr"})
	if release != nil || err == nil || err.Error() != "GitHub 尚未发布可用 Release" || requests != 1 {
		t.Fatalf("after %d requests, got release %#v and error %v", requests, release, err)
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
		if strings.Contains(joined, "run --rm --no-deps --pull never -T --user root --entrypoint tar backend -C /data --exclude=./database-backups -cf - .") {
			return
		}
	}
	t.Fatalf("backend data backup did not use root: %#v", runner.calls)
}

func newBackupRetentionManager(t *testing.T) *Manager {
	t.Helper()
	directory := t.TempDir()
	manager, err := NewManager(Config{
		InstallDir: directory, StateDir: filepath.Join(directory, "state"),
		BackupDir: filepath.Join(directory, "backups"), StableWindow: time.Nanosecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	for path, data := range map[string]string{
		manager.envPath():     "CANVAS_IMAGE_TAG=1.0.0\nPOSTGRES_USER=canvas\nPOSTGRES_DB=canvas\n",
		manager.composePath(): "services: {}\n",
	} {
		if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	manager.runner = &recordingRunner{}
	return manager
}

func TestCleanupOldBackupsKeepsCurrentAndUnrelatedFiles(t *testing.T) {
	manager := newBackupRetentionManager(t)
	current, err := manager.createBackup("v1.0.0")
	if err != nil {
		t.Fatal(err)
	}
	oldNames := []string{"backup-20200101-010203.zip", "backup-20200202-020304.zip"}
	keepNames := []string{"manual.zip", "backup-not-a-date.zip", "backup-20201301-000000.zip", "backup-20200101-010203.zip.partial", "backup-20200101-010203.zip.saved"}
	for _, name := range append(append([]string(nil), oldNames...), keepNames...) {
		if err := os.WriteFile(filepath.Join(manager.config.BackupDir, name), []byte(name), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	nested := filepath.Join(manager.config.BackupDir, "backup-20200303-030405.zip")
	if err := os.Mkdir(nested, 0o700); err != nil {
		t.Fatal(err)
	}
	nestedFile := filepath.Join(nested, oldNames[0])
	if err := os.WriteFile(nestedFile, []byte("keep nested file"), 0o600); err != nil {
		t.Fatal(err)
	}
	removed, err := manager.cleanupOldBackups(current)
	if err != nil || removed != len(oldNames) {
		t.Fatalf("removed=%d err=%v", removed, err)
	}
	if err := verifyZipBackup(current.Path, current.Checksum); err != nil {
		t.Fatalf("current rollback backup was damaged: %v", err)
	}
	for _, name := range oldNames {
		if _, err := os.Lstat(filepath.Join(manager.config.BackupDir, name)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("old backup %s remains: %v", name, err)
		}
	}
	for _, name := range keepNames {
		data, err := os.ReadFile(filepath.Join(manager.config.BackupDir, name))
		if err != nil || string(data) != name {
			t.Errorf("unrelated file %s was changed: %v", name, err)
		}
	}
	if _, err := os.Stat(nestedFile); err != nil {
		t.Fatalf("nested file was removed: %v", err)
	}
	if removed, err := manager.cleanupOldBackups(current); removed != 0 || err != nil {
		t.Fatalf("repeated cleanup removed=%d err=%v", removed, err)
	}
}

func TestCleanupOldBackupsRequiresValidCurrentBackup(t *testing.T) {
	for _, scenario := range []string{"missing", "corrupt", "outside", "wrong checksum", "directory", "symlink"} {
		t.Run(scenario, func(t *testing.T) {
			manager := newBackupRetentionManager(t)
			current, err := manager.createBackup("v1.0.0")
			if err != nil {
				t.Fatal(err)
			}
			oldPath := filepath.Join(manager.config.BackupDir, "backup-20200101-010203.zip")
			if err := os.WriteFile(oldPath, []byte("keep old backup"), 0o600); err != nil {
				t.Fatal(err)
			}
			switch scenario {
			case "missing", "directory":
				if err := os.Remove(current.Path); err != nil {
					t.Fatal(err)
				}
				if scenario == "directory" {
					if err := os.Mkdir(current.Path, 0o700); err != nil {
						t.Fatal(err)
					}
				}
			case "corrupt":
				if err := os.WriteFile(current.Path, []byte("broken"), 0o600); err != nil {
					t.Fatal(err)
				}
			case "outside", "symlink":
				outside := filepath.Join(t.TempDir(), filepath.Base(current.Path))
				if err := os.Rename(current.Path, outside); err != nil {
					t.Fatal(err)
				}
				if scenario == "symlink" {
					if err := os.Symlink(outside, current.Path); err != nil {
						t.Skipf("symlinks unavailable: %v", err)
					}
				} else {
					current.Path = outside
				}
			case "wrong checksum":
				current.Checksum = "sha256:" + strings.Repeat("0", 64)
			}
			if removed, err := manager.cleanupOldBackups(current); removed != 0 || err == nil {
				t.Fatalf("unsafe cleanup removed=%d err=%v", removed, err)
			}
			if data, err := os.ReadFile(oldPath); err != nil || string(data) != "keep old backup" {
				t.Fatalf("old backup was changed: %v", err)
			}
		})
	}
}

func TestCleanupOldBackupsSkipsSymlinks(t *testing.T) {
	manager := newBackupRetentionManager(t)
	current, err := manager.createBackup("v1.0.0")
	if err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(manager.config.BackupDir, "backup-20200101-010203.zip")
	if err := os.Symlink(current.Path, link); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if removed, err := manager.cleanupOldBackups(current); removed != 0 || err != nil {
		t.Fatalf("symlink cleanup removed=%d err=%v", removed, err)
	}
	if info, err := os.Lstat(link); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("symlink was changed: %v", err)
	}
}

type backupRetentionRunner func([]string, io.Writer) error

func (run backupRetentionRunner) Run(_ context.Context, _ string, args, _ []string, stdout, _ io.Writer) error {
	return run(args, stdout)
}

func imageCleanupTestCurrent(repository string) (deploymentImages, map[string]string) {
	prefix := "ghcr.io/" + repository
	current := deploymentImages{
		backend: prefix + "-backend@sha256:" + strings.Repeat("a", 64),
		web:     prefix + "-web@sha256:" + strings.Repeat("b", 64),
		agent:   prefix + "-yingce-agent@sha256:" + strings.Repeat("c", 64),
	}
	return current, map[string]string{
		current.backend: "sha256:" + strings.Repeat("d", 64),
		current.web:     "sha256:" + strings.Repeat("e", 64),
		current.agent:   "sha256:" + strings.Repeat("f", 64),
	}
}

type imageCleanupTestEntry struct {
	Repository string
	Tag        string
	Digest     string
	ID         string
}

func TestCleanupOldImagesKeepsCurrentReferencedAndOtherRepositories(t *testing.T) {
	for _, repository := range []string{"ddcat-ai/open-ai-canvas", "example/open-ai-canvas-private"} {
		t.Run(repository, func(t *testing.T) {
			current, currentIDs := imageCleanupTestCurrent(repository)
			prefix := "ghcr.io/" + repository
			entries := []imageCleanupTestEntry{
				{prefix + "-backend", "1.0.0", "1", "1"},
				{prefix + "-backend", "1.0.0", "1", "1"},
				{prefix + "-backend", "sha-old", "1", "1"},
				{prefix + "-web", "1.0.0", "2", "2"},
				{prefix + "-yingce-agent", "<none>", "3", "3"},
				{prefix + "-backend", "2.0.0", "a", "d"},
				{prefix + "-backend", "1.9.0", "a", "d"},
				{prefix + "-backend", "<none>", "a", "d"},
				{prefix + "-web", "2.0.0", "b", "e"},
				{prefix + "-yingce-agent", "2.0.0", "c", "f"},
				{prefix + "-backend", "running-container", "4", "4"},
				{prefix + "-web", "stopped-container", "5", "5"},
				{"postgres", "17-alpine", "6", "6"},
				{"redis", "7.4-alpine", "7", "7"},
				{"ghcr.io/another/project-backend", "1.0.0", "1", "1"},
				{prefix + "-backend-extra", "1.0.0", "8", "8"},
				{"<none>", "<none>", "<none>", "9"},
				{prefix + "-backend", "<none>", "<none>", "0"},
			}
			for i := range entries {
				entries[i].ID = "sha256:" + strings.Repeat(entries[i].ID, 64)
				if entries[i].Digest != "<none>" {
					entries[i].Digest = "sha256:" + strings.Repeat(entries[i].Digest, 64)
				}
			}
			var removedRefs []string
			queries := map[string]int{}
			manager := &Manager{config: Config{Repository: repository, StepTimeout: time.Minute}}
			manager.runner = backupRetentionRunner(func(args []string, stdout io.Writer) error {
				switch {
				case len(args) == 5 && args[0] == "image" && args[1] == "inspect" && args[3] == "--format" && args[4] == "{{.Id}}":
					id, ok := currentIDs[args[2]]
					if !ok {
						t.Fatalf("inspected unexpected current image: %v", args)
					}
					_, err := fmt.Fprintln(stdout, id)
					return err
				case strings.Join(args, " ") == "image ls --all --digests --no-trunc --format {{json .}}":
					for _, entry := range entries {
						if err := json.NewEncoder(stdout).Encode(entry); err != nil {
							return err
						}
					}
					return nil
				case len(args) == 6 && strings.Join(args[:5], " ") == "container ls --all --quiet --filter":
					id := strings.TrimPrefix(args[5], "ancestor=")
					queries[id]++
					if id == "sha256:"+strings.Repeat("4", 64) || id == "sha256:"+strings.Repeat("5", 64) {
						_, err := io.WriteString(stdout, "container-id\n")
						return err
					}
					return nil
				case len(args) == 3 && args[0] == "image" && args[1] == "rm":
					removedRefs = append(removedRefs, args[2])
					return nil
				default:
					t.Fatalf("unexpected or unsafe Docker command: %v", args)
					return nil
				}
			})
			removed, err := manager.cleanupOldImages(current)
			want := []string{prefix + "-backend:1.0.0", prefix + "-backend:sha-old", prefix + "-web:1.0.0", prefix + "-yingce-agent@sha256:" + strings.Repeat("3", 64)}
			if err != nil || removed != len(want) || strings.Join(removedRefs, "\n") != strings.Join(want, "\n") {
				t.Fatalf("removed=%d refs=%v err=%v; want %v", removed, removedRefs, err, want)
			}
			if len(queries) != 5 {
				t.Fatalf("queried protected or unrelated images: %v", queries)
			}
			for id, count := range queries {
				if count != 1 {
					t.Errorf("image %s queried %d times", id, count)
				}
			}
		})
	}
}

func TestCleanupOldImagesContinuesAfterRemovalFailure(t *testing.T) {
	const repository = "example/private"
	current, currentIDs := imageCleanupTestCurrent(repository)
	var attempted []string
	manager := &Manager{config: Config{Repository: repository, StepTimeout: time.Minute}}
	manager.runner = backupRetentionRunner(func(args []string, stdout io.Writer) error {
		switch {
		case len(args) > 2 && args[0] == "image" && args[1] == "inspect":
			_, err := fmt.Fprintln(stdout, currentIDs[args[2]])
			return err
		case len(args) > 1 && args[0] == "image" && args[1] == "ls":
			for _, value := range []string{"3", "1", "2"} {
				entry := imageCleanupTestEntry{Repository: "ghcr.io/" + repository + "-backend", Tag: "1.0." + value, Digest: "<none>", ID: "sha256:" + strings.Repeat(value, 64)}
				if err := json.NewEncoder(stdout).Encode(entry); err != nil {
					return err
				}
			}
			return nil
		case len(args) > 1 && args[0] == "container" && args[1] == "ls":
			return nil
		case len(args) == 3 && args[0] == "image" && args[1] == "rm":
			attempted = append(attempted, args[2])
			if strings.HasSuffix(args[2], ":1.0.1") || strings.HasSuffix(args[2], ":1.0.3") {
				return fmt.Errorf("cannot remove %s", args[2])
			}
			return nil
		default:
			t.Fatalf("unexpected or unsafe Docker command: %v", args)
			return nil
		}
	})
	removed, err := manager.cleanupOldImages(current)
	if removed != 1 || err == nil || len(attempted) != 3 {
		t.Fatalf("removed=%d attempted=%v err=%v", removed, attempted, err)
	}
	for i, ref := range attempted {
		if !strings.HasSuffix(ref, fmt.Sprintf(":1.0.%d", i+1)) {
			t.Errorf("unexpected removal order: %v", attempted)
		}
	}
	if !strings.Contains(err.Error(), ":1.0.1") || !strings.Contains(err.Error(), ":1.0.3") {
		t.Fatalf("removal failures were not both reported: %v", err)
	}
}

func TestCleanupOldImagesStopsOnUnreliableInventory(t *testing.T) {
	for _, scenario := range []string{"inspect failure", "empty current ID", "invalid current ID", "list failure", "malformed list", "invalid listed ID", "container failure"} {
		t.Run(scenario, func(t *testing.T) {
			const repository = "example/private"
			current, currentIDs := imageCleanupTestCurrent(repository)
			removals, queries := 0, 0
			manager := &Manager{config: Config{Repository: repository, StepTimeout: time.Minute}}
			manager.runner = backupRetentionRunner(func(args []string, stdout io.Writer) error {
				switch {
				case len(args) > 2 && args[0] == "image" && args[1] == "inspect":
					if args[2] == current.agent {
						switch scenario {
						case "inspect failure":
							return errors.New("image inspect failed")
						case "empty current ID":
							return nil
						case "invalid current ID":
							_, err := io.WriteString(stdout, "sha256:bad\n")
							return err
						}
					}
					_, err := fmt.Fprintln(stdout, currentIDs[args[2]])
					return err
				case len(args) > 1 && args[0] == "image" && args[1] == "ls":
					for _, value := range []string{"1", "2"} {
						entry := imageCleanupTestEntry{Repository: "ghcr.io/" + repository + "-backend", Tag: "1.0." + value, Digest: "<none>", ID: "sha256:" + strings.Repeat(value, 64)}
						if scenario == "invalid listed ID" && value == "2" {
							entry.ID = "invalid"
						}
						if err := json.NewEncoder(stdout).Encode(entry); err != nil {
							return err
						}
					}
					if scenario == "list failure" {
						return errors.New("image list failed")
					}
					if scenario == "malformed list" {
						_, err := io.WriteString(stdout, "{broken JSON\n")
						return err
					}
					return nil
				case len(args) > 1 && args[0] == "container" && args[1] == "ls":
					queries++
					return errors.New("container list failed")
				case len(args) == 3 && args[0] == "image" && args[1] == "rm":
					removals++
					return nil
				default:
					t.Fatalf("unexpected or unsafe Docker command: %v", args)
					return nil
				}
			})
			removed, err := manager.cleanupOldImages(current)
			if removed != 0 || err == nil || removals != 0 {
				t.Fatalf("unsafe cleanup removed=%d attempts=%d err=%v", removed, removals, err)
			}
			wantQueries := 0
			if scenario == "container failure" {
				wantQueries = 1
			}
			if queries != wantQueries {
				t.Fatalf("container queries=%d want=%d", queries, wantQueries)
			}
		})
	}
}

func TestCleanupOldImagesRejectsInvalidCurrentReferences(t *testing.T) {
	for _, ref := range []string{"", "ghcr.io/another/project-yingce-agent@sha256:" + strings.Repeat("c", 64), "ghcr.io/example/private-yingce-agent@sha256:bad"} {
		t.Run(ref, func(t *testing.T) {
			current, _ := imageCleanupTestCurrent("example/private")
			current.agent = ref
			manager := &Manager{config: Config{Repository: "example/private", StepTimeout: time.Minute}}
			manager.runner = backupRetentionRunner(func(args []string, stdout io.Writer) error {
				if len(args) > 1 && args[0] == "image" && args[1] == "inspect" {
					_, err := fmt.Fprintln(stdout, "sha256:"+strings.Repeat("d", 64))
					return err
				}
				t.Fatalf("invalid current references allowed cleanup command: %v", args)
				return nil
			})
			if removed, err := manager.cleanupOldImages(current); removed != 0 || err == nil {
				t.Fatalf("invalid current reference %q: removed=%d err=%v", ref, removed, err)
			}
		})
	}
}

func TestRunUpdateCleansBackupsAndImagesOnlyAfterSuccess(t *testing.T) {
	for _, scenario := range []string{"success", "backup failure", "migration failure", "state failure", "cleanup failure", "image cleanup failure"} {
		t.Run(scenario, func(t *testing.T) {
			manager := newBackupRetentionManager(t)
			oldPath := filepath.Join(manager.config.BackupDir, "backup-20200101-010203.zip")
			if err := os.WriteFile(oldPath, []byte("old backup"), 0o600); err != nil {
				t.Fatal(err)
			}
			imageLists, imageRemovals := 0, 0
			healthVerified := false
			manager.runner = backupRetentionRunner(func(args []string, stdout io.Writer) error {
				if len(args) > 2 && args[0] == "image" && args[1] == "inspect" {
					if args[len(args)-1] == "{{.Id}}" {
						_, err := fmt.Fprintln(stdout, "sha256:"+strings.Repeat("a", 64))
						return err
					}
					return json.NewEncoder(stdout).Encode([]string{strings.Split(args[2], ":")[0] + "@sha256:" + strings.Repeat("a", 64)})
				}
				if len(args) > 1 && args[0] == "image" && args[1] == "ls" {
					imageLists++
					if !healthVerified {
						t.Fatal("image cleanup started before health verification")
					}
					return json.NewEncoder(stdout).Encode(imageCleanupTestEntry{Repository: "ghcr.io/" + manager.config.Repository + "-backend", Tag: "1.0.0", Digest: "<none>", ID: "sha256:" + strings.Repeat("1", 64)})
				}
				if len(args) > 1 && args[0] == "container" && args[1] == "ls" {
					return nil
				}
				if len(args) > 1 && args[0] == "image" && args[1] == "rm" {
					imageRemovals++
					if scenario == "image cleanup failure" {
						return errors.New("injected image removal failure")
					}
					return nil
				}
				command := strings.Join(args, " ")
				if (scenario == "backup failure" && strings.Contains(command, "pg_dump")) || (scenario == "migration failure" && strings.Contains(command, "run --rm migrate")) {
					return errors.New("injected failure")
				}
				_, err := io.WriteString(stdout, "backup fixture")
				return err
			})
			injected := false
			manager.httpClient = &http.Client{Transport: githubTestTransport(func(request *http.Request) (*http.Response, error) {
				if request.URL.Host == "api.github.com" {
					return githubTestResponse(request, 200, "services: {}\n"), nil
				}
				if _, err := os.Stat(oldPath); err != nil {
					t.Fatalf("old backup removed before health verification completed: %v", err)
				}
				if imageLists != 0 || imageRemovals != 0 {
					t.Fatal("images were cleaned before health verification completed")
				}
				if !injected && manager.state.Operation.Phase == PhaseVerifying {
					injected = true
					healthVerified = true
					switch scenario {
					case "state failure":
						if err := os.Remove(manager.statePath()); err != nil {
							t.Fatal(err)
						}
						if err := os.Mkdir(manager.statePath(), 0o700); err != nil {
							t.Fatal(err)
						}
					case "cleanup failure":
						if err := os.Remove(manager.state.LastBackup.Path); err != nil {
							t.Fatal(err)
						}
					}
				}
				return githubTestResponse(request, 200, `{"code":0,"data":{}}`), nil
			})}
			manager.runUpdate("v1.0.0", "v1.1.0", Sources{GitHubSource: "direct", ImageSource: "ghcr"})
			wantPhase := PhaseSucceeded
			if scenario == "backup failure" {
				wantPhase = PhaseFailed
			} else if scenario == "migration failure" {
				// The fake runner deliberately cannot execute pg_restore's stdin path.
				wantPhase = PhaseManualIntervention
			}
			if manager.state.Operation.Phase != wantPhase {
				t.Fatalf("phase=%s want=%s error=%s", manager.state.Operation.Phase, wantPhase, manager.state.Operation.Error)
			}
			_, oldErr := os.Stat(oldPath)
			if scenario == "success" || scenario == "image cleanup failure" {
				if !errors.Is(oldErr, os.ErrNotExist) {
					t.Fatalf("old backup was not cleaned: %v", oldErr)
				}
				var persisted persistedState
				data, err := os.ReadFile(manager.statePath())
				if err != nil || json.Unmarshal(data, &persisted) != nil || persisted.LastBackup == nil {
					t.Fatalf("new rollback backup was not persisted: %v", err)
				}
				if err := verifyZipBackup(persisted.LastBackup.Path, persisted.LastBackup.Checksum); err != nil {
					t.Fatalf("persisted rollback backup is invalid: %v", err)
				}
			} else if oldErr != nil {
				t.Fatalf("failure deleted old backup: %v", oldErr)
			}
			wantImageCleanup := 0
			if scenario == "success" || scenario == "cleanup failure" || scenario == "image cleanup failure" {
				wantImageCleanup = 1
			}
			if imageLists != wantImageCleanup || imageRemovals != wantImageCleanup {
				t.Fatalf("image inventories=%d removals=%d want=%d", imageLists, imageRemovals, wantImageCleanup)
			}
			if scenario == "state failure" || scenario == "cleanup failure" || scenario == "image cleanup failure" {
				if manager.state.Operation.AutomaticRollback || manager.state.Operation.Error != "" {
					t.Fatalf("cleanup problem triggered update failure: %+v", manager.state.Operation)
				}
				if !strings.Contains(fmt.Sprint(manager.state.Operation.Logs), "清理") {
					t.Fatal("cleanup problem was not logged")
				}
				if scenario == "image cleanup failure" && !strings.Contains(fmt.Sprint(manager.state.Operation.Logs), "镜像") {
					t.Fatal("image cleanup problem was not logged")
				}
			}
		})
	}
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
