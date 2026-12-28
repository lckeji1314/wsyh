package app

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/gofrs/flock"
	"yingce/backend/internal/hostupdate"
)

const (
	paymentCacheGrace     = 7 * 24 * time.Hour
	paymentCacheBatch     = 16
	paymentCacheStateFile = ".payment-cache-observations.json"
)

// 只用首次确认失去引用的时间，不看调用量、访问时间或安装时间。
// 清单中的键不直接作为删除目标，每次重新枚举实际目录。
type paymentCacheObservations struct {
	Since  map[string]time.Time `json:"since"`
	Cursor string               `json:"cursor,omitempty"`
}

func paymentCacheDigest(s string) bool {
	if len(s) != 64 || s != strings.ToLower(s) {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func (c *pluginRuntime) paymentCacheUseLock() *flock.Flock {
	return flock.New(filepath.Join(c.packageDir, ".payment-runtime-use.lock"))
}

func (c *pluginRuntime) guardPaymentCacheStartup() func() {
	guard := c.paymentCacheUseLock()
	if err := guard.RLock(); err != nil {
		c.cacheMaintenanceDisabled = true
		slog.Warn("插件目录不支持维护锁，保留全部运行缓存", "error", err)
		return func() {}
	}
	return func() { _ = guard.Close() }
}

// 安装、回滚或重载可发生在两次定时扫描之间。登记时即取消观察，不能仅靠下一轮扫描发现。
func (c *pluginRuntime) resetPaymentCacheObservations(records []pluginRegistryRecord) {
	if c.cacheMaintenanceDisabled || c.packageDir == "" {
		return
	}
	path := filepath.Join(c.packageDir, paymentCacheStateFile)
	state, err := readCacheObservations(path)
	if err == nil {
		before := len(state.Since)
		for _, r := range records {
			delete(state.Since, r.PackageSHA256)
			delete(state.Since, r.PreviousPaymentSHA256)
			for _, release := range r.History {
				delete(state.Since, release.SHA256)
			}
		}
		if before == len(state.Since) {
			return
		}
		err = state.save(path)
	}
	if err != nil {
		c.cacheMaintenanceDisabled = true
		slog.Warn("支付运行缓存观察记录不可用，暂停自动回收", "error", err)
	}
}

func (state paymentCacheObservations) save(path string) error {
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return writePluginFile(path, data)
}

// 所有运行中的服务持有共享锁。只有独占此数据目录的服务可以回收。
// 先争用维护锁再释放自己的共享锁，多个实例同时扫描也不会误判为单实例。
func (s *Service) startPaymentCacheCleanup() {
	c := s.pluginRuntime
	if c == nil || s.pluginRuntimeErr != nil || s.repo == nil || len(c.builtinPayments) == 0 {
		return
	}
	users := c.paymentCacheUseLock()
	if err := users.RLock(); err != nil {
		slog.Warn("支付插件运行缓存清理已跳过", "error", err)
		return
	}
	if !s.runWorkerLoop(func(ctx context.Context) {
		defer users.Close()
		timer := time.NewTimer(10 * time.Minute)
		defer timer.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
				if err := s.tryPaymentCacheCleanup(ctx, users); err != nil && ctx.Err() == nil {
					slog.Warn("支付插件运行缓存清理已推迟", "error", err)
				}
				timer.Reset(6 * time.Hour)
			}
		}
	}) {
		_ = users.Close()
	}
}

func (s *Service) paymentCacheMaintenanceAllowed(ctx context.Context) bool {
	if ctx.Err() != nil || s.IsDraining() {
		return false
	}
	if s.updateManager == nil {
		return true
	}
	status, err := s.updateManager.Status(ctx)
	return err == nil && status.Connected && !status.Operation.Phase.Active() && status.Operation.Phase != hostupdate.PhaseManualIntervention
}

func (s *Service) tryPaymentCacheCleanup(parent context.Context, users *flock.Flock) (err error) {
	ctx, cancel := context.WithTimeout(parent, 30*time.Second)
	defer cancel()
	if !s.paymentCacheMaintenanceAllowed(ctx) {
		return nil
	}
	c := s.pluginRuntime
	leader := flock.New(filepath.Join(c.packageDir, ".payment-cache-maintenance.lock"))
	if ok, err := leader.TryLock(); !ok || err != nil {
		return err
	}
	defer leader.Close()
	if err := users.Unlock(); err != nil {
		return err
	}
	defer func() { err = errors.Join(err, users.RLock()) }()
	if ok, err := users.TryLock(); !ok || err != nil {
		return err
	}
	defer users.Unlock()
	if !c.mutationMu.TryLock() {
		return nil
	}
	defer c.mutationMu.Unlock()
	if c.cacheMaintenanceDisabled {
		return nil
	}
	return s.sweepPaymentCache(ctx, time.Now().UTC())
}

func (c *pluginRuntime) protectedPaymentCaches() (map[string]bool, error) {
	records, err := c.readRegistry()
	if err != nil {
		return nil, err
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	if len(records) == 0 || len(c.builtinPayments) == 0 {
		return nil, errors.New("插件注册信息尚未就绪")
	}
	keep := map[string]bool{}
	for digest := range c.loadedPayments {
		keep[digest] = true
	}
	for _, digest := range c.builtinPayments {
		keep[digest] = true
	}
	seen := make(map[string]bool, len(records))
	for _, r := range records {
		if r.ID == "" || seen[r.ID] {
			return nil, errors.New("插件注册信息不完整")
		}
		seen[r.ID] = true
		if r.PackagePath != "" {
			if !paymentCacheDigest(r.PackageSHA256) || r.PackagePath != r.PackageSHA256+".yingce-plugin" {
				return nil, errors.New("插件引用信息不完整")
			}
			keep[r.PackageSHA256] = true
		}
		if r.PreviousPaymentSHA256 != "" {
			keep[r.PreviousPaymentSHA256] = true
		}
		for _, h := range r.History {
			keep[h.SHA256] = true
		}
		if !r.Withdrawn {
			active, ok := c.plugins[r.ID]
			if !ok || active.PackagePath != r.PackagePath || (r.PackagePath != "" && active.PackageSHA256 != r.PackageSHA256) {
				return nil, errors.New("插件注册信息与已加载版本不一致")
			}
		}
	}
	for id, r := range c.plugins {
		if !seen[id] || c.builtinPayments[id] != "" && r.Status == "invalid" {
			return nil, errors.New("插件尚未完整加载")
		}
		keep[r.PackageSHA256] = true
	}
	return keep, nil
}

func readCacheObservations(path string) (paymentCacheObservations, error) {
	var state paymentCacheObservations
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return state, nil
	}
	if err != nil {
		return state, err
	}
	if !info.Mode().IsRegular() || info.Size() > 4<<20 {
		return state, errors.New("缓存观察记录异常")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return state, err
	}
	if err = json.Unmarshal(data, &state); err != nil {
		return state, err
	}
	return state, nil
}

// 调用者已取得维护锁与插件变更锁。原始安装包只读，包括未能确定来源的旧包。
func (s *Service) sweepPaymentCache(ctx context.Context, now time.Time) error {
	c := s.pluginRuntime
	keep, err := c.protectedPaymentCaches()
	if err != nil {
		return err
	}
	root := filepath.Join(c.packageDir, "runtime")
	path := filepath.Join(c.packageDir, paymentCacheStateFile)
	previous, err := readCacheObservations(path)
	if err != nil {
		return err
	}
	for _, dir := range []string{c.packageDir, root} {
		st, e := os.Lstat(dir)
		if errors.Is(e, os.ErrNotExist) && dir == root {
			break
		}
		if e != nil {
			return e
		}
		if !st.IsDir() {
			return errors.New("插件运行目录不是普通目录")
		}
	}
	entries, err := os.ReadDir(root)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	next := paymentCacheObservations{Since: map[string]time.Time{}}
	var due []string
	for _, entry := range entries {
		digest := entry.Name()
		if !entry.IsDir() || !paymentCacheDigest(digest) || keep[digest] {
			continue
		}
		info, e := entry.Info()
		if e != nil || !info.IsDir() {
			continue
		}
		since := previous.Since[digest]
		// 新建或发生变化只会重置已有观察期，文件再旧也不能提前回收。
		if since.IsZero() || since.After(now) || info.ModTime().After(since) {
			since = now
		}
		next.Since[digest] = since
		if now.Sub(since) >= paymentCacheGrace {
			due = append(due, digest)
		}
	}
	// 游标轮转，无法重建的目录不能堵住后面的候选。每轮限制解包和磁盘开销。
	start, _ := slices.BinarySearch(due, previous.Cursor)
	if start < len(due) && due[start] == previous.Cursor {
		start++
	}
	removed, skipped := 0, 0
	for i := 0; i < min(paymentCacheBatch, len(due)); i++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		digest := due[(start+i)%len(due)]
		if len(due) > paymentCacheBatch {
			next.Cursor = digest
		}
		item, verifyErr := verifyPaymentCache(c.packageDir, digest)
		if verifyErr != nil || c.builtinPayments[item.pluginID] == "" {
			skipped++
			delete(next.Since, digest)
			continue
		}
		active, err := s.repo.WithContext(ctx).ActivePaymentOrderCountForPlugin(item.pluginID, item.version)
		if err != nil {
			return fmt.Errorf("核对支付订单：%w", err)
		}
		if active != 0 {
			delete(next.Since, digest)
			continue
		}
		if !s.paymentCacheMaintenanceAllowed(ctx) {
			return nil
		}
		latest, err := c.protectedPaymentCaches()
		if err != nil {
			return err
		}
		delete(next.Since, digest)
		if latest[digest] {
			continue
		}
		if err := item.remove(); err != nil {
			skipped++
			slog.Warn("支付运行缓存有变化或暂不可用，已跳过", "digest", digest, "error", err)
			continue
		}
		removed++
	}
	if !maps.Equal(previous.Since, next.Since) || previous.Cursor != next.Cursor {
		if err := next.save(path); err != nil {
			return err
		}
	}
	if removed+skipped > 0 || len(next.Since) != len(previous.Since) {
		slog.Info("支付插件运行缓存检查完成", "observing", len(next.Since), "removed", removed, "retained", skipped)
	}
	return nil
}
