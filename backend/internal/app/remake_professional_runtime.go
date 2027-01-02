package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	remakeruntime "yingce/backend/remake-runtime"
)

var (
	errRemakeUnavailable = errors.New("专业分析环境未启用或依赖不可用")
	errRemakeUntrusted   = errors.New("专业分析无法核实来源、帧序或安全采样，请人工复核")
	professionalSlot     = make(chan struct{}, 1)
)

func remakeInterpreter() string {
	return trustedRemakeInterpreter(os.Getenv("CANVAS_REMAKE_PYTHON"))
}

func ocrInterpreter() string {
	if path := os.Getenv("CANVAS_OCR_PYTHON"); path != "" {
		return trustedRemakeInterpreter(path)
	}
	return remakeInterpreter()
}

// The deployment selects a trusted absolute executable. Never resolve a client
// value, an activated shell, a working-directory script or an online launcher.
func trustedRemakeInterpreter(path string) string {
	path = strings.TrimSpace(path)
	if !filepath.IsAbs(path) || strings.HasPrefix(filepath.VolumeName(path), `\\`) {
		return ""
	}
	if runtime.GOOS != "windows" && runtime.GOOS != "linux" {
		return ""
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	return filepath.Clean(path)
}

// runRemakeProfessional is the single supervised boundary for both workers.
// The caller supplies a fresh private jobDir with relative media names, owns
// its cleanup and must not take another media lock. product_ocr/worker.py runs
// as __main__ in jobDir. Read request.json and atomically replace result.json.
func runRemakeProfessional(ctx context.Context, operation string, jobDir string, request []byte) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if (operation != "video" && operation != "product_ocr") || len(request) > 1<<20 || !json.Valid(request) {
		return nil, errRemakeUntrusted
	}
	dir, err := filepath.Abs(jobDir)
	if err != nil || jobDir == "" {
		return nil, errRemakeUntrusted
	}
	st, err := os.Lstat(dir)
	if err != nil || !st.IsDir() || st.Mode()&os.ModeSymlink != 0 || runtime.GOOS != "windows" && st.Mode().Perm()&0077 != 0 {
		return nil, errRemakeUntrusted
	}
	result := filepath.Join(dir, "result.json")
	if _, err = os.Lstat(result); !os.IsNotExist(err) {
		return nil, errRemakeUntrusted
	}
	var python string
	args := []string{"-I", "-B"}
	if operation == "product_ocr" {
		python = ocrInterpreter()
		args = append(args, "-S")
	} else {
		python = remakeInterpreter()
	}
	if python == "" || remakeruntime.Version() == "" {
		return nil, errRemakeUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Minute)
	defer cancel()
	select {
	case professionalSlot <- struct{}{}:
		defer func() { <-professionalSlot }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	runner := filepath.Join(dir, "runner")
	if err = remakeruntime.Install(runner); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(dir, "request.json"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return nil, err
	}
	_, err = f.Write(request)
	closeErr := f.Close()
	if err != nil || closeErr != nil {
		return nil, errRemakeUntrusted
	}
	args = append(args, "-X", "utf8", filepath.Join(runner, "worker.py"), operation)
	cmd := hideCommandWindow(exec.Command(python, args...))
	cmd.Dir = dir
	cmd.Env = []string{"PATH=" + filepath.Dir(python), "TMP=" + dir, "TEMP=" + dir, "TMPDIR=" + dir, "HOME=" + dir,
		"WSYH_JOB_TMP=" + dir, "WSYH_CANCEL_FILE=" + filepath.Join(dir, "cancel"),
		"OPENBLAS_NUM_THREADS=1", "OMP_NUM_THREADS=1", "MKL_NUM_THREADS=1", "OPENCV_FOR_THREADS_NUM=1", "OPENCV_OPENCL_RUNTIME=disabled"}
	if runtime.GOOS == "windows" {
		cmd.Env = append(cmd.Env, "SystemRoot="+os.Getenv("SystemRoot"))
	}
	if operation == "video" {
		ffmpeg, e := renderFfmpegBinary()
		probe, p := exec.LookPath("ffprobe")
		if e != nil || p != nil || !filepath.IsAbs(ffmpeg) || !filepath.IsAbs(probe) {
			return nil, errRemakeUnavailable
		}
		cmd.Env = append(cmd.Env, "WSYH_FFMPEG="+ffmpeg, "WSYH_FFPROBE="+probe)
	} else if profile := os.Getenv("WSYH_F51_OCR_CONFIG"); filepath.IsAbs(profile) {
		cmd.Env = append(cmd.Env, "WSYH_F51_OCR_CONFIG="+profile)
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	release, err := startRemakeProcess(cmd)
	if err != nil {
		return nil, errRemakeUnavailable
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err = <-done:
		release()
	case <-ctx.Done():
		release()
		<-done
		return nil, ctx.Err()
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		// 78 is reserved for preflight only. Tool/clock/receipt failures
		// after the engine starts are not permission to use another plan.
		if cmd.ProcessState.ExitCode() == 78 {
			return nil, errRemakeUnavailable
		}
		return nil, fmt.Errorf("%w (%d)", errRemakeUntrusted, cmd.ProcessState.ExitCode())
	}
	st, err = os.Lstat(result)
	if err != nil || !st.Mode().IsRegular() || st.Size() <= 0 || st.Size() > 4<<20 {
		return nil, errRemakeUntrusted
	}
	out, err := os.ReadFile(result)
	if err != nil || !json.Valid(out) {
		return nil, errRemakeUntrusted
	}
	return out, nil
}
