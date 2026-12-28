//go:build linux

package skillsandbox

import (
	"bytes"
	"context"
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

func Execute(parent context.Context, req Request) (json.RawMessage, error) {
	worker, ok := configuredUID("CANVAS_SKILL_PYTHON_WORKER_UID")
	if os.Getenv("CANVAS_SKILL_PYTHON_ENABLED") != "true" || !ok {
		return nil, ErrUnavailable
	}
	if _, ok := req.verified(); !ok {
		return nil, ErrDenied
	}
	wire, err := json.Marshal(req)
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
	if _, err = io.Copy(conn, bytes.NewReader(wire)); err != nil || conn.CloseWrite() != nil {
		return nil, ErrUnavailable
	}
	// A one-byte status keeps untrusted stdout out of error messages.
	data, err := readLimited(conn, maxWire+1)
	if err != nil {
		return nil, ErrUnavailable
	}
	switch data[0] {
	case 'D':
		return nil, ErrDenied
	case 'E':
		return nil, errExecution
	case 'O':
		if !ValidObject(data[1:], maxWire) {
			return nil, errExecution
		}
		return data[1:], nil
	}
	return nil, ErrUnavailable
}

type policy struct {
	Image string     `json:"image"`
	Allow []approval `json:"allow"`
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
	data, err := readLimited(c, maxWire)
	var req Request
	if err != nil || !strictObject(data, &req) {
		return
	}
	p, err := loadPolicy()
	if err != nil || !p.authorize(req) {
		_, _ = c.Write([]byte{'D'})
		return
	}
	// No package identifiers, filenames or host paths reach the container.
	payload, err := json.Marshal(struct {
		Source string          `json:"source"`
		Input  json.RawMessage `json:"input"`
	}{req.Source, req.Input})
	if err != nil || len(payload) > maxWire || ctx.Err() != nil {
		return
	}
	out, err := RunContainer(ctx, p.Image, payload)
	if err != nil || ctx.Err() != nil || !ValidObject(out, maxWire) {
		_, _ = c.Write([]byte{'E'})
		return
	}
	if _, err = c.Write([]byte{'O'}); err == nil {
		_, _ = io.Copy(c, bytes.NewReader(out))
	}
}

func Serve(ctx context.Context) error {
	client, ok := configuredUID("CANVAS_SKILL_PYTHON_CLIENT_UID")
	if !ok || os.Geteuid() == 0 || os.Getuid() != os.Geteuid() || os.Getenv("CANVAS_SKILL_PYTHON_ENABLED") != "true" {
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
