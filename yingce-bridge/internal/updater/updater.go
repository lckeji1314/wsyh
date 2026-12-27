package updater

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// VerifySHA256 checks a downloaded artifact against a SHA256SUMS manifest line.
func VerifySHA256(filePath, filename, checksumsBody string) error {
	expected := ""
	for _, line := range strings.Split(checksumsBody, "\n") {
		fields := strings.Fields(strings.TrimSpace(line))
		if len(fields) >= 2 && strings.TrimPrefix(fields[1], "*") == filename {
			expected = strings.ToLower(fields[0])
			break
		}
	}
	if expected == "" {
		return fmt.Errorf("SHA256SUMS 中未找到 %s", filename)
	}
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	got := hex.EncodeToString(h.Sum(nil))
	if got != expected {
		return fmt.Errorf("SHA256 校验失败: got %s want %s", got, expected)
	}
	return nil
}

// FetchText downloads a small release metadata file over HTTPS (or HTTP loopback in dev).
func FetchText(url string) (string, error) {
	client := &http.Client{Timeout: 20 * time.Second}
	resp, err := client.Get(url)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("下载失败 HTTP %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

func SelfUpdateHint(baseURL, version string) string {
	hint := fmt.Sprintf("当前版本 v%s。此命令仅提供更新指引。请在网站「MCP 接入 → 本地设备」查看可用的安装包和命令。", version)
	base, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || base.Scheme != "https" || base.Hostname() == "" || base.User != nil || base.RawQuery != "" || base.ForceQuery || base.Fragment != "" {
		return hint + "\n请使用不含凭据、查询参数和片段的 HTTPS 下载目录。"
	}
	return hint + "\n可在安装前核对所指定目录的校验清单 " + base.JoinPath("SHA256SUMS").String()
}

func ReplaceBinary(newBinaryPath string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if runtime.GOOS == "windows" {
		old := exe + ".old"
		_ = os.Remove(old)
		if err := os.Rename(exe, old); err != nil {
			return errors.New("Windows 正在运行中的可执行文件无法直接覆盖，请通过桌面安装包升级")
		}
		if err := copyFile(newBinaryPath, exe, 0o755); err != nil {
			_ = os.Rename(old, exe)
			return err
		}
		return nil
	}
	tmp := filepath.Join(filepath.Dir(exe), ".yingce-bridge.new")
	if err := copyFile(newBinaryPath, tmp, 0o755); err != nil {
		return err
	}
	return os.Rename(tmp, exe)
}

func copyFile(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	defer out.Close()
	_, err = io.Copy(out, in)
	return err
}
