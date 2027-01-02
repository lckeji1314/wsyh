package runtime

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestRunParentRemovesDirectoryAfterExitCancellationAndKill(t *testing.T) {
	for _, mode := range []string{"normal", "cancel", "kill"} {
		t.Run(mode, func(t *testing.T) {
			script := `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
for await (const chunk of process.stdin) {}
if (process.platform === "win32") {
  const runDir = process.env.YINGCE_AGENT_RUN_DIR;
  const marker = JSON.parse(readFileSync(join(runDir, ".yingce-run.json"), "utf8"));
  if (process.env.YINGCE_AGENT_WINDOWS_PARENT !== String(process.ppid) ||
    marker.parentPID !== process.ppid || marker.childPID !== process.pid ||
    process.env.TEMP !== runDir || process.env.TMP !== runDir || process.env.USERPROFILE !== runDir) {
    throw new Error("Windows runtime did not inherit its verified parent and private directory");
  }
}
writeFileSync(join(process.env.YINGCE_AGENT_RUN_DIR, "ready"), "private session");
`
			if mode == "normal" {
				script += `process.stdout.write('{"event":"settled"}\n');`
			} else {
				script += `setInterval(() => {}, 1000);`
			}
			fakeRuntime(t, script)
			root := os.Getenv("YINGCE_AGENT_TEMP_DIR")
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			finished := make(chan struct{})
			result := make(chan error, 1)
			go func() {
				defer close(finished)
				result <- Run(ctx, ProcessRequest{Model: map[string]any{"id": "m"}}, noopBridge())
			}()
			t.Cleanup(func() { cancel(); <-finished })
			if mode != "normal" {
				var directory string
				deadline := time.Now().Add(5 * time.Second)
				for time.Now().Before(deadline) {
					entries, _ := os.ReadDir(root)
					for _, entry := range entries {
						candidate := filepath.Join(root, entry.Name())
						if _, err := os.Stat(filepath.Join(candidate, "ready")); err == nil {
							directory = candidate
						}
					}
					if directory != "" {
						break
					}
					time.Sleep(10 * time.Millisecond)
				}
				if directory == "" {
					t.Fatal("runtime never became ready")
				}
				if mode == "cancel" {
					cancel()
				} else {
					raw, err := os.ReadFile(filepath.Join(directory, runDirectoryMarker))
					if err != nil {
						t.Fatal(err)
					}
					var owner runDirectoryOwner
					if err := json.Unmarshal(raw, &owner); err != nil {
						t.Fatal(err)
					}
					process, err := os.FindProcess(owner.ChildPID)
					if err != nil {
						t.Fatal(err)
					}
					if err := process.Kill(); err != nil {
						t.Fatal(err)
					}
				}
			}
			if err := <-result; (err == nil) != (mode == "normal") {
				t.Fatalf("mode %s runtime result: %v", mode, err)
			}
			entries, err := os.ReadDir(root)
			if err != nil || len(entries) != 0 {
				t.Fatalf("parent left runtime files after %s: %v %v", mode, entries, err)
			}
		})
	}
}

func linkRunTestDirectory(t *testing.T, outside, alias string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		// Junctions are reparse points available without developer mode.
		ps := filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
		cmd := exec.Command(ps, "-WindowStyle", "Hidden", "-NoProfile", "-NonInteractive", "-Command",
			"New-Item -ItemType Junction -Path $env:AGENT_TEST_ALIAS -Target $env:AGENT_TEST_TARGET -ErrorAction Stop")
		cmd.Env = append(os.Environ(), "AGENT_TEST_ALIAS="+alias, "AGENT_TEST_TARGET="+outside)
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("create test junction: %v %s", err, output)
		}
	} else if err := os.Symlink(outside, alias); err != nil {
		t.Fatal(err)
	}
}

func TestRunDirectoryRejectsSymlinkedRoot(t *testing.T) {
	outside := t.TempDir()
	root := filepath.Join(t.TempDir(), "alias")
	linkRunTestDirectory(t, outside, root)
	t.Setenv("YINGCE_AGENT_TEMP_DIR", root)
	if directory, err := createRunDirectory(); err == nil {
		directory.cleanup()
		t.Fatal("symlinked runtime root was accepted")
	}
	if children, err := os.ReadDir(outside); err != nil || len(children) > 0 {
		t.Fatalf("symlink target changed: %v %v", children, err)
	}
}

func TestRunDirectoryRejectsSharedRoot(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runs")
	t.Setenv("YINGCE_AGENT_TEMP_DIR", root)
	if err := ensureRunRoot(root); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" {
		icacls := filepath.Join(os.Getenv("SystemRoot"), "System32", "icacls.exe")
		if output, err := exec.Command(icacls, root, "/grant", "*S-1-1-0:(OI)(CI)(RX)").CombinedOutput(); err != nil {
			t.Fatalf("set test ACL: %v %s", err, output)
		}
	} else if err := os.Chmod(root, 0o755); err != nil {
		t.Fatal(err)
	}
	if directory, err := createRunDirectory(); err == nil {
		directory.cleanup()
		t.Fatal("shared runtime root was accepted")
	}
}

func TestOrphanCleanupPreservesActiveOwnersAndSymlinks(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runs")
	t.Setenv("YINGCE_AGENT_TEMP_DIR", root)
	directory, err := createRunDirectory()
	if err != nil {
		t.Fatal(err)
	}
	defer directory.cleanup()
	old := time.Now().Add(-48 * time.Hour).UnixMilli()
	writeOwner := func(path string, owner runDirectoryOwner) {
		t.Helper()
		raw, err := json.Marshal(owner)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(path, runDirectoryMarker), raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	makeDirectory := func(name string, childPID int) string {
		t.Helper()
		path := filepath.Join(root, name)
		if err := os.Mkdir(path, 0o700); err != nil {
			t.Fatal(err)
		}
		writeOwner(path, runDirectoryOwner{Version: 1, ParentPID: os.Getpid(), ChildPID: childPID, CreatedAt: old})
		return path
	}
	orphan := makeDirectory("run-orphan", 0)
	liveChild := makeDirectory("run-live", os.Getpid())
	writeOwner(directory.path, runDirectoryOwner{Version: 1, ParentPID: os.Getpid(), CreatedAt: old})
	unknown := filepath.Join(root, "run-unknown")
	if err := os.Mkdir(unknown, 0o700); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	writeOwner(outside, runDirectoryOwner{Version: 1, ParentPID: os.Getpid(), CreatedAt: old})
	linkRunTestDirectory(t, outside, filepath.Join(root, "run-symlink"))
	if err := sweepRunDirectories(root, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("orphan was retained: %v", err)
	}
	for _, path := range []string{directory.path, liveChild, unknown, outside} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("protected directory was removed: %s %v", path, err)
		}
	}
}
