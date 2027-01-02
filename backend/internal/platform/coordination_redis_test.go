package platform

import (
	"context"
	"crypto/rand"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
)

// 只运行本测试拉起的临时 Redis，不读取 REDIS_URL，不连接部署环境。
func TestRuntimeCoordinatorRedisLeasePreservesLongestTTL(t *testing.T) {
	binary, err := exec.LookPath("redis-server")
	if err != nil {
		t.Skip("redis-server unavailable; real Redis lease integration not run")
	}
	// macOS 的 Unix socket 路径有长度限制，不使用包含长测试名的 t.TempDir。
	dir, err := os.MkdirTemp("", "canvas-redis-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "r.sock")
	cmd := exec.Command(binary, "--port", "0", "--unixsocket", socket, "--unixsocketperm", "700", "--save", "", "--appendonly", "no", "--dir", dir)
	options := &redis.Options{Network: "unix", Addr: socket, MaxRetries: -1, ContextTimeoutEnabled: true}
	timeout := 5 * time.Second
	if runtime.GOOS == "windows" {
		// MSYS2 的 Unix socket 与原生 Windows Go 不互通。由系统分配回环端口，
		// 通过标准输入传入一次性口令，抢占端口的其他实例无法通过本次身份校验。
		listener, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		addr := listener.Addr().(*net.TCPAddr)
		options.Network, options.Addr, options.Password = "tcp", addr.String(), rand.Text()
		cmd = exec.Command(binary, "-")
		cmd.Dir = dir
		cmd.Stdin = strings.NewReader(fmt.Sprintf("bind 127.0.0.1\nport %d\nprotected-mode yes\nrequirepass %s\nsave \"\"\nappendonly no\nmaxclients 256\n", addr.Port, options.Password))
		if err := listener.Close(); err != nil {
			t.Fatal(err)
		}
		timeout = 25 * time.Second
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	client := redis.NewClient(options)
	t.Cleanup(func() { _ = client.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	for client.Ping(ctx).Err() != nil {
		if ctx.Err() != nil {
			t.Fatal("temporary Redis did not start")
		}
		time.Sleep(20 * time.Millisecond)
	}
	c := &Coordinator{redis: client, instanceID: "isolated-test"}
	long, ok, err := c.AcquireLease(ctx, "workers", 2, 45*time.Minute)
	if err != nil || !ok {
		t.Fatalf("legacy lease: %v %v", ok, err)
	}
	defer long.Release()
	short, ok, err := c.AcquireLease(ctx, "workers", 2, time.Minute)
	if err != nil || !ok {
		t.Fatalf("new lease: %v %v", ok, err)
	}
	defer short.Release()
	key := "canvas:slots:workers"
	assertLongestTTL := func() {
		t.Helper()
		ttl, err := client.PTTL(ctx, key).Result()
		if err != nil || ttl < 44*time.Minute {
			t.Fatalf("short lease truncated shared key TTL: %s %v", ttl, err)
		}
	}
	assertLongestTTL()
	if err := short.Renew(ctx); err != nil {
		t.Fatal(err)
	}
	assertLongestTTL()
	if _, ok, err := c.AcquireLease(ctx, "workers", 2, time.Minute); err != nil || ok {
		t.Fatalf("global capacity exceeded: %v %v", ok, err)
	}
	if err := client.ZAdd(ctx, key, redis.Z{Score: float64(time.Now().Add(-time.Second).UnixMilli()), Member: short.token}).Err(); err != nil {
		t.Fatal(err)
	}
	if err := short.Renew(ctx); err == nil {
		t.Fatal("expired Redis lease resurrected")
	}
	replacement, ok, err := c.AcquireLease(ctx, "workers", 2, time.Minute)
	if err != nil || !ok {
		t.Fatalf("abandoned slot not reclaimed: %v %v", ok, err)
	}
	defer replacement.Release()
	short.Release()
	short.Release()
	if err := replacement.Renew(ctx); err != nil {
		t.Fatalf("old release removed new owner: %v", err)
	}
	assertLongestTTL()
}
