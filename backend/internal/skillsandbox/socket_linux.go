//go:build linux

package skillsandbox

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"os"
	"strconv"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	socketDir      = "/run/yingce-skill-sandbox"
	socketPath     = socketDir + "/worker.sock"
	rulesPath      = "/etc/yingce/skill-sandbox.json"
	executionLimit = 15 * time.Second
)

func configuredUID(name string) (uint32, bool) {
	n, err := strconv.ParseUint(os.Getenv(name), 10, 32)
	return uint32(n), err == nil && n > 0 && n < 4294967295 && n != uint64(os.Geteuid())
}

// The socket is the only shared path. Check the kernel-supplied peer ID on
// both ends before sending source code or accepting work.
func peerAllowed(conn *net.UnixConn, uid uint32) bool {
	raw, err := conn.SyscallConn()
	if err != nil {
		return false
	}
	ok := false
	err = raw.Control(func(fd uintptr) {
		peer, e := unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
		ok = e == nil && peer != nil && peer.Uid == uid
	})
	return err == nil && ok
}

func readLimited(r io.Reader, limit int) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, int64(limit)+1))
	if err != nil || len(data) == 0 || len(data) > limit {
		return nil, ErrUnavailable
	}
	return data, nil
}

// A framed request keeps the client write side open. A disconnect cancels
// the job. Neither side can mistake a preflight for a legacy execution.
type exchange struct {
	Operation string  `json:"operation"`
	Request   Request `json:"request"`
	Policy    string  `json:"policy,omitempty"`
	Expires   int64   `json:"expires,omitempty"`
}

// 本版本暂停所有技能包程序。旧环境变量、站点配置和批准记录均不能启动执行器。
func Enabled() bool { return false }

func Check(ctx context.Context, req Request) (string, error) {
	data, err := send(ctx, exchange{Operation: "check", Request: req})
	return string(data), err
}

func Execute(parent context.Context, req Request, policyID string, expires int64) (json.RawMessage, error) {
	if len(policyID) != 64 || expires <= time.Now().Unix() {
		return nil, ErrDenied
	}
	return send(parent, exchange{Operation: "run", Request: req, Policy: policyID, Expires: expires})
}

func send(parent context.Context, job exchange) (json.RawMessage, error) {
	worker, ok := configuredUID("CANVAS_SKILL_PYTHON_WORKER_UID")
	if !Enabled() || !ok {
		return nil, ErrUnavailable
	}
	if _, ok := job.Request.verified(); !ok {
		return nil, ErrDenied
	}
	wire, err := json.Marshal(job)
	if err != nil || len(wire) > maxWire {
		return nil, ErrDenied
	}
	ctx, cancel := context.WithTimeout(parent, executionLimit)
	defer cancel()
	c, err := (&net.Dialer{Timeout: time.Second}).DialContext(ctx, "unix", socketPath)
	if err != nil {
		return nil, ErrUnavailable
	}
	defer c.Close()
	conn, ok := c.(*net.UnixConn)
	if !ok || !peerAllowed(conn, worker) {
		return nil, ErrUnavailable
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	deadline, _ := ctx.Deadline()
	if conn.SetDeadline(deadline) != nil {
		return nil, ErrUnavailable
	}
	if err = binary.Write(conn, binary.BigEndian, uint32(len(wire))); err != nil {
		return nil, ErrUnavailable
	}
	if _, err = io.Copy(conn, bytes.NewReader(wire)); err != nil {
		return nil, ErrUnavailable
	}
	// A one-byte status keeps untrusted stdout out of error messages.
	data, err := readLimited(conn, maxOutput+1)
	if err != nil {
		return nil, ErrUnavailable
	}
	switch data[0] {
	case 'D':
		return nil, ErrDenied
	case 'E':
		return nil, errExecution
	case 'C':
		if job.Operation == "check" && len(data) == 65 {
			if _, err := hex.DecodeString(string(data[1:])); err == nil {
				return data[1:], nil
			}
		}
		return nil, ErrDenied
	case 'O':
		if job.Operation != "run" || !job.Request.acceptsOutput(data[1:]) {
			return nil, errExecution
		}
		return data[1:], nil
	}
	return nil, ErrUnavailable
}

type policy struct {
	digest string
	Image  string     `json:"image"`
	Allow  []approval `json:"allow"`
}

// Read the offline approval list again for each job. A removal is effective
// without restarting the worker. The runner UID cannot grant approvals.
func loadPolicy() (*policy, error) {
	for _, dir := range []string{"/etc", "/etc/yingce"} {
		st, err := os.Lstat(dir)
		if err != nil || !st.IsDir() || st.Mode().Perm()&0022 != 0 || st.Sys().(*syscall.Stat_t).Uid != 0 {
			return nil, ErrDenied
		}
	}
	f, err := os.OpenFile(rulesPath, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, ErrDenied
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0022 != 0 || st.Sys().(*syscall.Stat_t).Uid != 0 {
		return nil, ErrDenied
	}
	body, err := readLimited(f, 256<<10)
	var p policy
	if err != nil || !strictObject(body, &p) || !localImageID.MatchString(p.Image) || len(p.Allow) == 0 || len(p.Allow) > 256 {
		return nil, ErrDenied
	}
	for _, a := range p.Allow {
		if !a.valid() {
			return nil, ErrDenied
		}
	}
	sum := sha256.Sum256(body)
	p.digest = hex.EncodeToString(sum[:])
	return &p, nil
}

func (p *policy) authorize(req Request) bool {
	key, ok := req.verified()
	if ok {
		for _, a := range p.Allow {
			if a == key {
				return true
			}
		}
	}
	return false
}

func serveOne(parent context.Context, c *net.UnixConn, client uint32) {
	defer c.Close()
	if !peerAllowed(c, client) {
		return
	}
	ctx, cancel := context.WithTimeout(parent, executionLimit)
	defer cancel()
	if c.SetReadDeadline(time.Now().Add(2*time.Second)) != nil {
		return
	}
	deadline, _ := ctx.Deadline()
	if c.SetWriteDeadline(deadline) != nil {
		return
	}
	var size uint32
	if binary.Read(c, binary.BigEndian, &size) != nil || size == 0 || size > maxWire {
		return
	}
	data := make([]byte, size)
	var job exchange
	if _, err := io.ReadFull(c, data); err != nil || !strictObject(data, &job) {
		return
	}
	req := job.Request
	p, err := loadPolicy()
	if err != nil || !p.authorize(req) {
		_, _ = c.Write([]byte{'D'})
		return
	}
	if job.Operation == "check" && job.Policy == "" && job.Expires == 0 {
		_, _ = io.WriteString(c, "C"+p.digest)
		return
	}
	if job.Operation != "run" || job.Policy != p.digest || job.Expires <= time.Now().Unix() {
		_, _ = c.Write([]byte{'D'})
		return
	}
	ctx, stop := context.WithDeadline(ctx, time.Unix(job.Expires, 0))
	defer stop()
	if c.SetReadDeadline(deadline) != nil {
		return
	}
	go func() { var b [1]byte; _, _ = c.Read(b[:]); stop() }()
	// No package identifiers, filenames or host paths reach the container.
	// Resource contents are input copies; the container mounts nothing.
	resources := req.Resources
	if resources == nil {
		resources = []Resource{}
	}
	payload, err := json.Marshal(struct {
		Source    string          `json:"source"`
		Input     json.RawMessage `json:"input"`
		Resources []Resource      `json:"resources"`
		Adapter   string          `json:"adapter"`
		Business  bool            `json:"business,omitempty"`
	}{Source: req.Source, Input: req.Input, Resources: resources, Adapter: req.Adapter, Business: req.Business})
	if err != nil || len(payload) > maxWire || ctx.Err() != nil {
		return
	}
	out, err := RunContainer(ctx, p.Image, payload)
	if err == ErrUnavailable {
		_, _ = c.Write([]byte{'U'})
		return
	}
	if err != nil || ctx.Err() != nil || !req.acceptsOutput(out) {
		_, _ = c.Write([]byte{'E'})
		return
	}
	if _, err = c.Write([]byte{'O'}); err == nil {
		_, _ = io.Copy(c, bytes.NewReader(out))
	}
}

func Serve(ctx context.Context) error {
	client, ok := configuredUID("CANVAS_SKILL_PYTHON_CLIENT_UID")
	if !Enabled() || !ok || os.Geteuid() == 0 || os.Getuid() != os.Geteuid() {
		return ErrUnavailable
	}
	st, err := os.Lstat(socketDir)
	if err != nil || !st.IsDir() || st.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) || st.Mode().Perm()&0027 != 0 {
		return ErrUnavailable
	}
	if _, err := loadPolicy(); err != nil {
		return err
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socketPath, Net: "unix"})
	if err != nil {
		return ErrUnavailable
	}
	defer listener.Close()
	if err = os.Chmod(socketPath, 0660); err != nil {
		return ErrUnavailable
	}
	stop := context.AfterFunc(ctx, func() { _ = listener.Close() })
	defer stop()
	slots := make(chan struct{}, 2)
	var jobs sync.WaitGroup
	defer jobs.Wait()
	for {
		conn, err := listener.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return ErrUnavailable
		}
		select {
		case slots <- struct{}{}:
			jobs.Add(1)
			go func() {
				defer jobs.Done()
				defer func() { <-slots }()
				serveOne(ctx, conn, client)
			}()
		default:
			_ = conn.Close()
		}
	}
}
