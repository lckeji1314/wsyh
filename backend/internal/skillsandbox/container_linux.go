//go:build linux

package skillsandbox

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	dockerPath  = "/usr/bin/docker"
	sandboxUser = "65532:65532"
	scratch     = "rw,nosuid,nodev,noexec,size=67108864,mode=1777"
	maxMemory   = 256 << 20
	maxPIDs     = 64
)

var (
	localImageID = regexp.MustCompile("^sha256:[a-f0-9]{64}$")
	containerID  = regexp.MustCompile("^[a-f0-9]{64}$")
)

// 仅在独立的 Linux 执行器使用本机无根引擎。既不查 PATH，也不继承用户的
// Docker context、代理设置、云端凭据或业务进程环境。
type rootlessEngine struct{ socket string }

func trustedBinary(path string) bool {
	for p := path; ; p = filepath.Dir(p) {
		entry, err := os.Lstat(p)
		if err != nil || entry.Mode()&0022 != 0 || entry.Sys().(*syscall.Stat_t).Uid != 0 {
			return false
		}
		if p == path {
			if !entry.Mode().IsRegular() || entry.Mode().Perm()&0111 == 0 || entry.Mode()&(os.ModeSetuid|os.ModeSetgid) != 0 {
				return false
			}
		} else if !entry.IsDir() {
			return false
		}
		if p == "/" {
			return true
		}
	}
}

func (d rootlessEngine) ready(ctx context.Context) bool {
	socket, err := os.Lstat(d.socket)
	if err != nil || socket.Mode()&os.ModeSocket == 0 || int64(socket.Sys().(*syscall.Stat_t).Uid) != int64(os.Geteuid()) || !trustedBinary(dockerPath) {
		return false
	}
	var info struct {
		OSType, CgroupVersion, CgroupDriver string
		SecurityOptions                     []string
		MemoryLimit, SwapLimit, PidsLimit   bool
		CpuCfsQuota, CpuCfsPeriod           bool
		Runtimes                            map[string]struct {
			Path        string
			RuntimeArgs []string
		}
	}
	raw, err := d.run(ctx, "info", "--format", "{{json .}}")
	if err != nil || json.Unmarshal(raw, &info) != nil || info.OSType != "linux" ||
		!slices.Contains(info.SecurityOptions, "name=rootless") || info.CgroupVersion != "2" || info.CgroupDriver != "systemd" ||
		!info.MemoryLimit || !info.SwapLimit || !info.PidsLimit || !info.CpuCfsQuota || !info.CpuCfsPeriod {
		return false
	}
	runtime := info.Runtimes["runsc"]
	if (runtime.Path != "/usr/bin/runsc" && runtime.Path != "/usr/local/bin/runsc") || !trustedBinary(runtime.Path) {
		return false
	}
	for _, flag := range runtime.RuntimeArgs {
		if flag != "--systemd-cgroup" && flag != "--systemd-cgroup=true" && flag != "--network=none" {
			return false
		}
	}
	return true
}

func (d rootlessEngine) command(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, dockerPath, append([]string{"--config=/nonexistent/yingce-sandbox", "--host=unix://" + d.socket}, args...)...)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=/nonexistent"}
	cmd.Dir = "/"
	cmd.WaitDelay = 250 * time.Millisecond
	return cmd
}

// stdout 绝不能在截断后当成成功结果。拒绝将子进程输出带入错误信息。
type cappedOutput struct {
	data   bytes.Buffer
	limit  int
	cancel context.CancelFunc
}

func (o *cappedOutput) Write(p []byte) (int, error) {
	if len(p) > o.limit-o.data.Len() {
		o.cancel()
		return 0, errExecution
	}
	return o.data.Write(p)
}

func (d rootlessEngine) run(parent context.Context, args ...string) ([]byte, error) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	cmd := d.command(ctx, args...)
	out := cappedOutput{limit: 256 << 10, cancel: cancel}
	cmd.Stdout = &out
	cmd.Stderr = &cappedOutput{limit: 16 << 10, cancel: cancel}
	if cmd.Run() != nil || ctx.Err() != nil {
		return nil, errExecution
	}
	return out.data.Bytes(), nil
}

type sandboxInspect struct {
	ID, Image string
	State     struct {
		Status string
		Pid    int
	}
	Config struct {
		User, WorkingDir string
		Tty, OpenStdin   bool
		Volumes          map[string]json.RawMessage
	}
	Mounts     []struct{ Type, Destination string }
	HostConfig struct {
		Runtime, NetworkMode, PidMode, IpcMode, UTSMode, CgroupnsMode string
		ReadonlyRootfs, Privileged, AutoRemove, PublishAllPorts       bool
		CapAdd, CapDrop, SecurityOpt, Binds, VolumesFrom              []string
		Devices, DeviceRequests, DeviceCgroupRules                    []json.RawMessage
		Tmpfs                                                         map[string]string
		Memory, MemorySwap, PidsLimit, NanoCpus                       int64
		LogConfig                                                     struct{ Type string }
	}
}

func (d rootlessEngine) inspect(ctx context.Context, id, image string) (sandboxInspect, bool) {
	var result sandboxInspect
	raw, err := d.run(ctx, "container", "inspect", "--format", "{{json .}}", id)
	if err != nil || json.Unmarshal(raw, &result) != nil || result.ID != id || result.Image != image {
		return result, false
	}
	for _, m := range result.Mounts {
		if m.Type != "tmpfs" || m.Destination != "/tmp" {
			return result, false
		}
	}
	c, h := result.Config, result.HostConfig
	ok := c.User == sandboxUser && c.WorkingDir == "/tmp" && !c.Tty && c.OpenStdin && len(c.Volumes) == 0 &&
		h.Runtime == "runsc" && h.NetworkMode == "none" && !h.PublishAllPorts && h.IpcMode == "none" &&
		h.PidMode == "" && h.UTSMode == "" && h.CgroupnsMode == "private" &&
		h.ReadonlyRootfs && !h.Privileged && h.AutoRemove && h.LogConfig.Type == "none" &&
		len(h.CapAdd) == 0 && slices.Contains(h.CapDrop, "ALL") &&
		len(h.SecurityOpt) == 1 && (h.SecurityOpt[0] == "no-new-privileges=true" || h.SecurityOpt[0] == "no-new-privileges") &&
		len(h.Devices)+len(h.DeviceRequests)+len(h.DeviceCgroupRules)+len(h.Binds)+len(h.VolumesFrom) == 0 &&
		len(h.Tmpfs) == 1 && h.Tmpfs["/tmp"] == scratch &&
		h.Memory == maxMemory && h.MemorySwap == maxMemory && h.NanoCpus == 500000000 && h.PidsLimit == maxPIDs
	return result, ok
}

// 引擎可能接受资源参数却没有得到相应控制器的委派。只在容器已启动、
// 且运行进程实际属于本任务限额的 scope 时才发送脚本和输入。
func appliedLimits(pid int, id string) bool {
	if pid <= 1 || !containerID.MatchString(id) {
		return false
	}
	raw, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cgroup")
	name, ok := strings.CutPrefix(strings.TrimSpace(string(raw)), "0::")
	if err != nil || !ok || !filepath.IsAbs(name) || filepath.Clean(name) != name || strings.Contains(name, "\n") {
		return false
	}
	dir := filepath.Join("/sys/fs/cgroup", name)
	for filepath.Base(dir) != "docker-"+id+".scope" && filepath.Base(dir) != "runsc-"+id+".scope" {
		if dir == "/sys/fs/cgroup" || dir == "/" {
			return false
		}
		dir = filepath.Dir(dir)
	}
	read := func(file string) string {
		value, err := os.ReadFile(filepath.Join(dir, file))
		if err != nil {
			return ""
		}
		return strings.TrimSpace(string(value))
	}
	cpu := strings.Fields(read("cpu.max"))
	if len(cpu) != 2 || read("memory.swap.max") != "0" {
		return false
	}
	positive := func(s string) int64 {
		n, err := strconv.ParseInt(s, 10, 64)
		if err != nil || n <= 0 {
			return 0
		}
		return n
	}
	quota, period := positive(cpu[0]), positive(cpu[1])
	memory, pids := positive(read("memory.max")), positive(read("pids.max"))
	return quota > 0 && quota <= period/2 && memory > 0 && memory <= maxMemory && pids > 0 && pids <= maxPIDs
}

func (d rootlessEngine) verifyStarted(parent context.Context, id, image string) bool {
	ctx, cancel := context.WithTimeout(parent, 5*time.Second)
	defer cancel()
	for {
		result, ok := d.inspect(ctx, id, image)
		if !ok {
			return false
		}
		switch result.State.Status {
		case "running":
			return appliedLimits(result.State.Pid, id)
		case "created":
			select {
			case <-ctx.Done():
				return false
			case <-time.After(100 * time.Millisecond):
			}
		default:
			return false
		}
	}
}

// RunContainer 在一次性容器中执行已经过审批和内容校验的请求。
// 无任何宿主解释器或其他运行时回退路径。
func RunContainer(parent context.Context, image string, payload []byte) ([]byte, error) {
	if !Enabled() {
		return nil, ErrUnavailable
	}
	if parent.Err() != nil || os.Geteuid() == 0 || os.Getuid() != os.Geteuid() ||
		!localImageID.MatchString(image) || len(payload) == 0 || len(payload) > maxWire || !json.Valid(payload) {
		return nil, errExecution
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	d := rootlessEngine{socket: "/run/user/" + strconv.Itoa(os.Geteuid()) + "/docker.sock"}
	if !d.ready(ctx) {
		return nil, ErrUnavailable
	}

	// 创建过程中若被取消，可能还没有拿到 ID。以服务端随机名称清理，
	// 与 --rm 及镜像内独立超时一起覆盖中断和执行器退出的情形。
	name := "yingce-skill-" + strings.ToLower(rand.Text())
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), 2*time.Second)
		defer stop()
		_, _ = d.run(cleanup, "container", "rm", "--force", "--volumes", name)
	}()
	raw, err := d.run(ctx, "container", "create",
		"--name="+name, "--pull=never", "--rm", "--interactive", "--runtime=runsc",
		"--network=none", "--ipc=none", "--cgroupns=private", "--user="+sandboxUser,
		"--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges=true",
		"--tmpfs=/tmp:"+scratch, "--workdir=/tmp", "--log-driver=none", "--no-healthcheck",
		"--cpus=0.5", "--memory=256m", "--memory-swap=256m", "--pids-limit=64",
		"--ulimit=nproc=32:32", "--ulimit=nofile=64:64", "--ulimit=core=0:0",
		"--ulimit=fsize=16777216:16777216", image)
	id := strings.TrimSpace(string(raw))
	if err != nil || !containerID.MatchString(id) {
		return nil, errExecution
	}
	created, ok := d.inspect(ctx, id, image)
	if !ok || created.State.Status != "created" {
		return nil, errExecution
	}

	cmd := d.command(ctx, "container", "start", "--attach", "--interactive", id)
	out := cappedOutput{limit: maxOutput, cancel: cancel}
	cmd.Stdout = &out
	cmd.Stderr = &cappedOutput{limit: 16 << 10, cancel: cancel}
	stdin, err := cmd.StdinPipe()
	if err != nil || cmd.Start() != nil {
		return nil, errExecution
	}
	var sendErr error
	if d.verifyStarted(ctx, id, image) {
		_, sendErr = io.Copy(stdin, bytes.NewReader(payload))
	} else {
		sendErr = errExecution
	}
	if sendErr != nil {
		cancel()
	}
	closeErr := stdin.Close()
	if cmd.Wait() != nil || sendErr != nil || closeErr != nil || ctx.Err() != nil || !json.Valid(out.data.Bytes()) {
		return nil, errExecution
	}
	return out.data.Bytes(), nil
}
