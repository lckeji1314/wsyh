package repository

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	_ "modernc.org/sqlite"
	"yingce/backend/internal/model"
)

func TestDirectUploadReservationLifecycle(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			// Force GORM's automatic timestamp to carry precision PostgreSQL cannot retain.
			automaticTime := time.Now().UTC().Add(-time.Second).Truncate(time.Microsecond).Add(123 * time.Nanosecond)
			config := &gorm.Config{NowFunc: func() time.Time { return automaticTime }}
			var dialector gorm.Dialector = sqlite.Dialector{DriverName: "sqlite", DSN: ":memory:"}
			if driver == "postgres" {
				dsn := os.Getenv("CANVAS_TEST_POSTGRES_DSN")
				if dsn == "" {
					t.Skip("set CANVAS_TEST_POSTGRES_DSN to an isolated test database")
				}
				parsed, err := url.Parse(dsn)
				if err != nil {
					t.Fatal(err)
				}
				admin, err := gorm.Open(postgres.Open(dsn), config)
				if err != nil {
					t.Fatal(err)
				}
				adminDB, err := admin.DB()
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = adminDB.Close() })
				schema := fmt.Sprintf("direct_upload_%d", time.Now().UnixNano())
				if err := admin.Exec("CREATE SCHEMA " + schema).Error; err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() {
					if err := admin.Exec("DROP SCHEMA " + schema + " CASCADE").Error; err != nil {
						t.Error(err)
					}
				})
				query := parsed.Query()
				query.Set("search_path", schema)
				parsed.RawQuery = query.Encode()
				dialector = postgres.Open(parsed.String())
			}
			db, err := gorm.Open(dialector, config)
			if err != nil {
				t.Fatal(err)
			}
			testDirectUploadReservationLifecycle(t, db)
		})
	}
}

func testDirectUploadReservationLifecycle(t *testing.T, db *gorm.DB) {
	t.Helper()
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.Resource{}, &model.UploadReservation{}, &model.UploadStorageLock{}, &model.UserDailyUploadUsage{}, &model.ResourceDeletionJob{}); err != nil {
		t.Fatal(err)
	}
	repo := New(db)
	assertClaim := func(t *testing.T, claim *model.Resource) {
		t.Helper()
		stored, err := repo.Resource(claim.ID)
		if err != nil {
			t.Fatal(err)
		}
		if !stored.UpdatedAt.Equal(claim.UpdatedAt) || stored.Status != claim.Status || stored.ObjectKey != claim.ObjectKey {
			t.Fatalf("claim differs from persisted lease: memory=%s database=%s status=%s/%s object=%s/%s", claim.UpdatedAt.Format(time.RFC3339Nano), stored.UpdatedAt.Format(time.RFC3339Nano), claim.Status, stored.Status, claim.ObjectKey, stored.ObjectKey)
		}
	}
	create := func(t *testing.T, id string) *model.Resource {
		t.Helper()
		identity := id
		resource := &model.Resource{ID: id, UserID: "user", Provider: "s3", ObjectKey: "final/" + id, UploadKey: &identity, Size: 7, Status: model.ResourceStatusDirectPending}
		reservation := &model.UploadReservation{ID: id, UserID: "user", Size: 7, ExpiresAt: time.Now().Add(time.Hour)}
		job := model.ResourceDeletionJob{ID: id, UserID: "user", ResourceID: id, ObjectKey: "stage/" + id}
		result, err := repo.CreateDirectUpload(resource, reservation, job, 1000, 1000, 32)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	first := create(t, "first")
	if reused := create(t, "first"); reused.ID != first.ID {
		t.Fatal("idempotency created a second resource")
	}
	if used, _ := repo.DailyUploadBytes("user", time.Now().UTC().Format("2006-01-02")); used != 7 {
		t.Fatalf("duplicate reservation=%d", used)
	}
	if _, _, err := repo.DirectUpload("other", first.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatal("other user could read session")
	}
	claimed, err := repo.ClaimDirectUpload("user", first.ID, model.ResourceStatusDirectPending, model.ResourceStatusDirectFinalizing)
	if err != nil {
		t.Fatal(err)
	}
	assertClaim(t, claimed)
	if _, err := repo.ClaimDirectUpload("user", first.ID, model.ResourceStatusDirectPending, model.ResourceStatusDirectFallback); !errors.Is(err, ErrDirectUploadBusy) {
		t.Fatal("fallback raced finalization")
	}
	ready, completed, err := repo.CompleteDirectUpload(claimed, model.ResourceStatusDirectFinalizing, 1000, 1000)
	if err != nil || !completed || ready.Status != model.ResourceStatusReady {
		t.Fatalf("complete=%+v %v %v", ready, completed, err)
	}
	if _, completed, err := repo.CompleteDirectUpload(claimed, model.ResourceStatusDirectFinalizing, 1000, 1000); err != nil || completed {
		t.Fatalf("completion replay=%v %v", completed, err)
	}
	if err := repo.CancelDirectUpload("user", first.ID, model.ResourceDeletionJob{ID: "ready-cancel"}); err != nil {
		t.Fatal(err)
	}
	if stored, _ := repo.Resource(first.ID); stored.Status != model.ResourceStatusReady {
		t.Fatal("cancel removed completed upload")
	}
	second := create(t, "second")
	if _, err := repo.ClaimDirectUpload("user", second.ID, model.ResourceStatusDirectPending, model.ResourceStatusDirectFallback); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.ClaimDirectUpload("user", second.ID, model.ResourceStatusDirectPending, model.ResourceStatusDirectFinalizing); !errors.Is(err, ErrDirectUploadBusy) {
		t.Fatal("late direct completion beat fallback")
	}
	if err := repo.CancelDirectUpload("user", second.ID, model.ResourceDeletionJob{ID: "cancel-second"}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := repo.DirectUpload("user", second.ID); !errors.Is(err, ErrDirectUploadClosed) {
		t.Fatalf("cancelled session reopened: %v", err)
	}
	if used, _ := repo.DailyUploadBytes("user", time.Now().UTC().Format("2006-01-02")); used != 7 {
		t.Fatalf("cancel did not release exactly once: %d", used)
	}
	third := create(t, "third")
	if err := db.Model(&model.UploadReservation{}).Where("id = ?", third.ID).Update("expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := repo.ClaimDirectUpload("user", third.ID, model.ResourceStatusDirectPending, model.ResourceStatusDirectFinalizing); !errors.Is(err, ErrUploadReservationExpired) {
		t.Fatalf("expired session claimed: %v", err)
	}
	if retired, err := repo.RetireExpiredDirectUpload("user", third.ID); err != nil || !retired {
		t.Fatalf("expired identity was not released: %v %v", retired, err)
	}
	if _, err := repo.ResourceByUploadKey("user", "third"); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("expired identity still blocks retry: %v", err)
	}
	if retired, err := repo.RetireExpiredDirectUpload("user", second.ID); err != nil || retired {
		t.Fatalf("explicit cancellation was reopened: %v %v", retired, err)
	}
	fourth := create(t, "lease")
	oldClaim, err := repo.ClaimDirectUpload("user", fourth.ID, model.ResourceStatusDirectPending, model.ResourceStatusDirectFinalizing)
	if err != nil {
		t.Fatal(err)
	}
	oldClaim.UpdatedAt = time.Now().UTC().Add(-DirectUploadLease - time.Minute).Truncate(time.Microsecond)
	if err := db.Model(&model.Resource{}).Where("id = ?", fourth.ID).Update("updated_at", oldClaim.UpdatedAt).Error; err != nil {
		t.Fatal(err)
	}
	newClaim, err := repo.ClaimDirectUpload("user", fourth.ID, model.ResourceStatusDirectPending, model.ResourceStatusDirectFinalizing)
	if err != nil || newClaim.ObjectKey == oldClaim.ObjectKey {
		t.Fatalf("crashed operation did not recover with its own object: %+v %v", newClaim, err)
	}
	if err := repo.ResetDirectUpload("user", fourth.ID, oldClaim.UpdatedAt, model.ResourceStatusDirectFinalizing, model.ResourceStatusDirectPending); err != nil {
		t.Fatal(err)
	}
	if stored, _ := repo.Resource(fourth.ID); stored.Status != model.ResourceStatusDirectFinalizing || !stored.UpdatedAt.Equal(newClaim.UpdatedAt) {
		t.Fatal("stale operation released a new claim")
	}
	if _, _, err := repo.CompleteDirectUpload(oldClaim, model.ResourceStatusDirectFinalizing, 1000, 1000); !errors.Is(err, ErrDirectUploadBusy) {
		t.Fatalf("stale operation published: %v", err)
	}
	if _, completed, err := repo.CompleteDirectUpload(newClaim, model.ResourceStatusDirectFinalizing, 1000, 1000); err != nil || !completed {
		t.Fatalf("recovered operation failed: %v", err)
	}
	fifth := create(t, "cleanup-race")
	claimed, err = repo.ClaimDirectUpload("user", fifth.ID, model.ResourceStatusDirectPending, model.ResourceStatusDirectFinalizing)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.ResourceDeletionJob{}).Where("resource_id = ? AND object_key = ?", fifth.ID, claimed.ObjectKey).Update("status", model.ResourceDeletionStatusProcessing).Error; err != nil {
		t.Fatal(err)
	}
	if _, _, err := repo.CompleteDirectUpload(claimed, model.ResourceStatusDirectFinalizing, 1000, 1000); !errors.Is(err, ErrDirectUploadBusy) {
		t.Fatalf("published an object already claimed for deletion: %v", err)
	}
	if stored, _ := repo.Resource(fifth.ID); stored.Status == model.ResourceStatusReady {
		t.Fatal("failed finalization committed ready status")
	}
	t.Run("fallback-completion", func(t *testing.T) {
		resource := create(t, "fallback")
		fallback, err := repo.ClaimDirectUpload("user", resource.ID, model.ResourceStatusDirectPending, model.ResourceStatusDirectFallback)
		if err != nil {
			t.Fatal(err)
		}
		assertClaim(t, fallback)
		claimed, err := repo.ClaimDirectUpload("user", resource.ID, model.ResourceStatusDirectFallback, model.ResourceStatusDirectUploading)
		if err != nil {
			t.Fatal(err)
		}
		assertClaim(t, claimed)
		ready, completed, err := repo.CompleteDirectUpload(claimed, model.ResourceStatusDirectUploading, 1000, 1000)
		if err != nil || !completed || ready.Status != model.ResourceStatusReady {
			t.Fatalf("fallback complete=%+v %v %v", ready, completed, err)
		}
		if _, completed, err := repo.CompleteDirectUpload(claimed, model.ResourceStatusDirectUploading, 1000, 1000); err != nil || completed {
			t.Fatalf("fallback completion replay=%v %v", completed, err)
		}
	})
}

func uploadReservationTestDB(t *testing.T) (*gorm.DB, *Repository, *Repository) {
	t.Helper()
	dsn := filepath.Join(t.TempDir(), "uploads.db") + "?_busy_timeout=5000&_journal_mode=WAL"
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.UploadReservation{}, &model.UploadStorageLock{}, &model.UserDailyUploadUsage{}, &model.Resource{}); err != nil {
		t.Fatal(err)
	}
	peer, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	for _, conn := range []*gorm.DB{db, peer} {
		sqlDB, _ := conn.DB()
		t.Cleanup(func() { _ = sqlDB.Close() })
	}
	return db, New(db), New(peer)
}

func TestUploadReservationConcurrentAdmission(t *testing.T) {
	for _, tc := range []struct {
		name                     string
		size, daily, stored      int64
		sessions, attempts, want int
		wantCross                int64
		denied                   error
	}{
		{"sessions", 1, 1000, 1000, 32, 40, 32, 0, ErrUploadSessionLimit},
		{"storage", 60, 1000, 100, 32, 3, 2, 1, ErrUploadStorageLimit},
		{"daily", 60, 100, 1000, 32, 2, 1, 0, ErrDailyUploadLimitExceeded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db, first, second := uploadReservationTestDB(t)
			start := make(chan struct{})
			results := make(chan error, tc.attempts)
			var wg sync.WaitGroup
			for i := 0; i < tc.attempts; i++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					<-start
					repo := []*Repository{first, second}[i%2]
					results <- repo.ReserveUploadSession(&model.UploadReservation{ID: fmt.Sprint(i), UserID: "user", Size: tc.size, ExpiresAt: time.Now().Add(time.Hour)}, tc.daily, tc.stored, tc.sessions)
				}()
			}
			close(start)
			wg.Wait()
			close(results)
			accepted := 0
			for err := range results {
				if err == nil {
					accepted++
				} else if !errors.Is(err, tc.denied) {
					t.Fatalf("unexpected denial: %v", err)
				}
			}
			if accepted != tc.want {
				t.Fatalf("accepted=%d want=%d", accepted, tc.want)
			}
			if used, err := first.DailyUploadBytes("user", time.Now().UTC().Format("2006-01-02")); err != nil || used != int64(tc.want)*tc.size {
				t.Fatalf("reserved bytes=%d err=%v", used, err)
			}
			var crossing int64
			if err := db.Model(&model.UploadReservation{}).Where("user_id = ? AND allow_cross_limit = ?", "user", true).Count(&crossing).Error; err != nil || crossing != tc.wantCross {
				t.Fatalf("crossing reservations=%d want=%d err=%v", crossing, tc.wantCross, err)
			}
		})
	}
}

func TestUploadReservationConcurrentCrossingOnlyOneWins(t *testing.T) {
	db, first, second := uploadReservationTestDB(t)
	limit := int64(100)
	if err := db.Create(&model.Resource{ID: "stored", UserID: "user", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "stored", Size: limit}).Error; err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	results := make(chan error, 12)
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			<-start
			repo := []*Repository{first, second}[index%2]
			results <- repo.ReserveUploadReservation(&model.UploadReservation{ID: fmt.Sprint("cross-", index), UserID: "user", Size: 1, ExpiresAt: time.Now().Add(time.Hour)}, 1000, limit)
		}(i)
	}
	close(start)
	wg.Wait()
	close(results)
	accepted := 0
	for err := range results {
		if err == nil {
			accepted++
		} else if !errors.Is(err, ErrUploadStorageLimit) {
			t.Fatalf("unexpected denial: %v", err)
		}
	}
	if accepted != 1 {
		t.Fatalf("accepted=%d want=1", accepted)
	}
	var crossing int64
	if err := db.Model(&model.UploadReservation{}).Where("user_id = ? AND allow_cross_limit = ?", "user", true).Count(&crossing).Error; err != nil || crossing != 1 {
		t.Fatalf("crossing reservations=%d err=%v", crossing, err)
	}
}

func TestUploadAndChunkReservationsShareCrossingEntitlement(t *testing.T) {
	db, first, second := uploadReservationTestDB(t)
	limit := int64(100)
	if err := db.Create(&model.Resource{ID: "stored", UserID: "user", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "stored", Size: limit}).Error; err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	results := make(chan error, 8)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			<-start
			repo := []*Repository{first, second}[index%2]
			reservation := &model.UploadReservation{ID: fmt.Sprint("shared-", index), UserID: "user", Size: 1, ExpiresAt: time.Now().Add(time.Hour)}
			if index%2 == 0 {
				results <- repo.ReserveUploadReservation(reservation, 1000, limit)
			} else {
				results <- repo.ReserveUploadSession(reservation, 1000, limit, 32)
			}
		}(i)
	}
	close(start)
	wg.Wait()
	close(results)
	accepted := 0
	for err := range results {
		if err == nil {
			accepted++
		} else if !errors.Is(err, ErrUploadStorageLimit) {
			t.Fatalf("unexpected denial: %v", err)
		}
	}
	if accepted != 1 {
		t.Fatalf("accepted=%d want=1", accepted)
	}
	var crossing int64
	if err := db.Model(&model.UploadReservation{}).Where("user_id = ? AND allow_cross_limit = ?", "user", true).Count(&crossing).Error; err != nil || crossing != 1 {
		t.Fatalf("crossing reservations=%d err=%v", crossing, err)
	}
}

func TestUploadReservationAtomicCapacityCommit(t *testing.T) {
	db, first, second := uploadReservationTestDB(t)
	start := make(chan struct{})
	results := make(chan error, 2)
	var wg sync.WaitGroup
	for i, repo := range []*Repository{first, second} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			results <- repo.SaveResourceWithinStorageLimit(&model.Resource{ID: fmt.Sprint(i), UserID: "user", ObjectKey: fmt.Sprint(i), Status: model.ResourceStatusReady, Size: 60}, 100, 1000, "")
		}()
	}
	close(start)
	wg.Wait()
	close(results)
	accepted := 0
	for err := range results {
		if err == nil {
			accepted++
		} else if !errors.Is(err, ErrUploadStorageLimit) {
			t.Fatal(err)
		}
	}
	if accepted != 1 {
		t.Fatalf("committed=%d want=1", accepted)
	}
	var count int64
	if err := db.Model(&model.Resource{}).Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("resource rows=%d err=%v", count, err)
	}
}

func TestUploadReservationAllowsOneCrossLimitAtCapacity(t *testing.T) {
	db, r, _ := uploadReservationTestDB(t)
	limit := int64(100)
	if err := db.Create(&model.Resource{ID: "stored", UserID: "user", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "stored", Size: 90}).Error; err != nil {
		t.Fatal(err)
	}
	fit := &model.UploadReservation{ID: "fit", UserID: "user", Size: 10, ExpiresAt: time.Now().Add(time.Hour)}
	if err := r.ReserveUploadReservation(fit, 1000, limit); err != nil {
		t.Fatal(err)
	}
	if fit.AllowCrossLimit {
		t.Fatal("exact-fit reservation consumed crossing entitlement")
	}
	if err := r.ReleaseUploadSession("user", fit.ID); err != nil {
		t.Fatal(err)
	}
	crossing := &model.UploadReservation{ID: "crossing", UserID: "user", Size: 11, ExpiresAt: time.Now().Add(time.Hour)}
	if err := r.ReserveUploadReservation(crossing, 1000, limit); err != nil {
		t.Fatal(err)
	}
	if !crossing.AllowCrossLimit {
		t.Fatal("crossing reservation did not claim entitlement")
	}
	second := &model.UploadReservation{ID: "second", UserID: "user", Size: 1, ExpiresAt: time.Now().Add(time.Hour)}
	if err := r.ReserveUploadReservation(second, 1000, limit); !errors.Is(err, ErrUploadStorageLimit) {
		t.Fatalf("second crossing reservation: %v", err)
	}
	if err := r.ReleaseUploadSession("user", crossing.ID); err != nil {
		t.Fatal(err)
	}
	again := &model.UploadReservation{ID: "again", UserID: "user", Size: 11, ExpiresAt: time.Now().Add(time.Hour)}
	if err := r.ReserveUploadReservation(again, 1000, limit); err != nil || !again.AllowCrossLimit {
		t.Fatalf("crossing entitlement not reacquired: %+v err=%v", again, err)
	}
}

func TestGeneratedReservationStaysStrictAtExactFit(t *testing.T) {
	db, r, _ := uploadReservationTestDB(t)
	limit := int64(100)
	if err := db.Create(&model.Resource{ID: "stored", UserID: "user", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "stored", Size: 90}).Error; err != nil {
		t.Fatal(err)
	}
	exact := &model.UploadReservation{ID: "exact", UserID: "user", Size: 10, ExpiresAt: time.Now().Add(time.Hour)}
	if err := r.ReserveGeneratedUploadReservation(exact, 1000, limit); !errors.Is(err, ErrUploadStorageLimit) {
		t.Fatalf("generated exact fit accepted: %v", err)
	}
	fits := &model.UploadReservation{ID: "fits", UserID: "user", Size: 9, ExpiresAt: time.Now().Add(time.Hour)}
	if err := r.ReserveGeneratedUploadReservation(fits, 1000, limit); err != nil {
		t.Fatal(err)
	}
	pending := &model.UploadReservation{ID: "pending", UserID: "user", Size: 1, ExpiresAt: time.Now().Add(time.Hour)}
	if err := r.ReserveGeneratedUploadReservation(pending, 1000, limit); !errors.Is(err, ErrUploadStorageLimit) {
		t.Fatalf("generated reservation ignored pending bytes: %v", err)
	}
}

func TestUploadReservationCommitHonorsAdmittedCrossingRegardlessOfOrder(t *testing.T) {
	db, r, _ := uploadReservationTestDB(t)
	limit := int64(100)
	if err := db.Create(&model.Resource{ID: "stored", UserID: "user", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "stored", Size: 90}).Error; err != nil {
		t.Fatal(err)
	}
	fit := &model.UploadReservation{ID: "fit", UserID: "user", Size: 10, ExpiresAt: time.Now().Add(time.Hour)}
	crossing := &model.UploadReservation{ID: "crossing", UserID: "user", Size: 10, ExpiresAt: time.Now().Add(time.Hour)}
	if err := r.ReserveUploadReservation(fit, 1000, limit); err != nil {
		t.Fatal(err)
	}
	if err := r.ReserveUploadReservation(crossing, 1000, limit); err != nil {
		t.Fatal(err)
	}
	if fit.AllowCrossLimit || !crossing.AllowCrossLimit {
		t.Fatalf("unexpected crossing flags: fit=%v crossing=%v", fit.AllowCrossLimit, crossing.AllowCrossLimit)
	}
	// 先提交未跨线的预留：若保存阶段仍按剩余空间严格拒绝，这个已经准入的
	// 文件会在落库后失败。跨线预留随后提交，最多只允许这一次越线。
	first := &model.Resource{ID: "fit-resource", UserID: "user", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "fit", Size: 10}
	if err := r.SaveResourceWithinStorageLimit(first, limit, 1000, fit.ID); err != nil {
		t.Fatal(err)
	}
	second := &model.Resource{ID: "cross-resource", UserID: "user", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "cross", Size: 10}
	if err := r.SaveResourceWithinStorageLimit(second, limit, 1000, crossing.ID); err != nil {
		t.Fatal(err)
	}
	stored, pending, err := r.UploadStorageSnapshot("user")
	if err != nil {
		t.Fatal(err)
	}
	if stored != 110 || pending != 0 {
		t.Fatalf("stored=%d pending=%d", stored, pending)
	}
	third := &model.UploadReservation{ID: "third", UserID: "user", Size: 1, ExpiresAt: time.Now().Add(time.Hour)}
	if err := r.ReserveUploadReservation(third, 1000, limit); !errors.Is(err, ErrUploadStorageLimit) {
		t.Fatalf("upload after committed crossing: %v", err)
	}
}

func TestUploadReplayReservationHoldsNoCapacity(t *testing.T) {
	db, r, _ := uploadReservationTestDB(t)
	if err := db.Create(&model.Resource{ID: "stored", UserID: "user", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "stored", Size: 100}).Error; err != nil {
		t.Fatal(err)
	}
	replay := &model.UploadReservation{ID: "replay", UserID: "user", ExpiresAt: time.Now().Add(time.Hour)}
	if err := r.ReserveUploadReplaySession(replay, 32); err != nil {
		t.Fatal(err)
	}
	if replay.Size != 0 || replay.Kind != model.UploadReservationKindReplay || replay.AllowCrossLimit {
		t.Fatalf("replay reservation = %+v", replay)
	}
	resource := &model.Resource{ID: "replay-resource", UserID: "user", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "replay", Size: 0}
	if err := r.SaveResourceWithinStorageLimit(resource, 100, 1000, replay.ID); !errors.Is(err, ErrUploadReservationExpired) {
		t.Fatalf("replay reservation committed bytes: %v", err)
	}
	if err := r.ReleaseUploadSession("user", replay.ID); err != nil {
		t.Fatal(err)
	}
	if used, err := r.DailyUploadBytes("user", time.Now().UTC().Format("2006-01-02")); err != nil || used != 0 {
		t.Fatalf("replay charged daily quota=%d err=%v", used, err)
	}
}

func TestExpiredCrossingReservationFreesEntitlement(t *testing.T) {
	db, r, peer := uploadReservationTestDB(t)
	limit := int64(100)
	if err := db.Create(&model.Resource{ID: "stored", UserID: "user", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "stored", Size: limit}).Error; err != nil {
		t.Fatal(err)
	}
	expired := &model.UploadReservation{ID: "expired", UserID: "user", Size: 1, ExpiresAt: time.Now().Add(50 * time.Millisecond)}
	if err := r.ReserveUploadReservation(expired, 1000, limit); err != nil {
		t.Fatal(err)
	}
	time.Sleep(120 * time.Millisecond)
	next := &model.UploadReservation{ID: "next", UserID: "user", Size: 1, ExpiresAt: time.Now().Add(time.Hour)}
	if err := peer.ReserveUploadReservation(next, 1000, limit); err != nil || !next.AllowCrossLimit {
		t.Fatalf("expired crossing reservation not freed: %+v err=%v", next, err)
	}
	var expiredCount int64
	if err := db.Model(&model.UploadReservation{}).Where("id = ?", "expired").Count(&expiredCount).Error; err != nil || expiredCount != 0 {
		t.Fatalf("expired rows=%d err=%v", expiredCount, err)
	}
}

func TestUploadReservationCommitAndExpiry(t *testing.T) {
	db, r, peer := uploadReservationTestDB(t)
	old := model.UploadReservation{ID: "old", UserID: "user", Size: 60, Day: "2026-10-04", ExpiresAt: time.Now().Add(-time.Hour)}
	if err := db.Create(&old).Error; err != nil {
		t.Fatal(err)
	}
	if err := r.ReserveDailyUpload("user", old.Day, 60, 1000); err != nil {
		t.Fatal(err)
	}
	lease := model.UploadReservation{ID: "new", UserID: "user", Size: 60, Day: "2026-10-05", ExpiresAt: time.Now().Add(time.Hour)}
	if err := peer.ReserveUploadSession(&lease, 1000, 100, 1); err != nil {
		t.Fatal(err)
	}
	if used, _ := r.DailyUploadBytes("user", old.Day); used != 0 {
		t.Fatalf("expired previous-day bytes=%d", used)
	}
	if err := r.ReleaseUploadSession("other", lease.ID); err != nil {
		t.Fatal(err)
	}
	other := model.Resource{ID: "other", UserID: "user", Size: 40, Status: model.ResourceStatusReady, ObjectKey: "other"}
	if err := r.SaveResourceWithinStorageLimit(&other, 100, 1000, ""); !errors.Is(err, ErrUploadStorageLimit) {
		t.Fatalf("ordinary upload ignored reserved capacity: %v", err)
	}
	resource := model.Resource{ID: "resource", UserID: "user", Size: 59, Status: model.ResourceStatusReady, ObjectKey: "resource"}
	if err := r.SaveResourceWithinStorageLimit(&resource, 100, 1000, lease.ID); !errors.Is(err, ErrUploadReservationExpired) {
		t.Fatalf("mismatched lease: %v", err)
	}
	resource.Size = 60
	if err := r.SaveResourceWithinStorageLimit(&resource, 100, 1000, lease.ID); err != nil {
		t.Fatal(err)
	}
	if err := peer.ReleaseUploadSession("user", lease.ID); err != nil {
		t.Fatal(err)
	}
	if used, _ := r.DailyUploadBytes("user", lease.Day); used != 60 {
		t.Fatalf("committed daily bytes=%d", used)
	}
	if err := r.SaveResourceWithinStorageLimit(&resource, 100, 1000, lease.ID); !errors.Is(err, ErrUploadReservationExpired) {
		t.Fatalf("lease reused: %v", err)
	}
	resource.ID = "expired"
	if err := r.SaveResourceWithinStorageLimit(&resource, 100, 1000, old.ID); !errors.Is(err, ErrUploadReservationExpired) {
		t.Fatalf("expired lease accepted: %v", err)
	}
}

func TestUploadReplayReservationHonorsSessionLimit(t *testing.T) {
	db, r, _ := uploadReservationTestDB(t)
	day := time.Now().UTC().Format("2006-01-02")
	for i := 0; i < 32; i++ {
		active := model.UploadReservation{ID: fmt.Sprint("active-", i), UserID: "user", Size: 1, Day: day, Kind: model.UploadReservationKindChunk, ExpiresAt: time.Now().Add(time.Hour)}
		if err := db.Create(&active).Error; err != nil {
			t.Fatal(err)
		}
	}
	replay := &model.UploadReservation{ID: "replay", UserID: "user", ExpiresAt: time.Now().Add(time.Hour)}
	if err := r.ReserveUploadReplaySession(replay, 32); !errors.Is(err, ErrUploadSessionLimit) {
		t.Fatalf("replay ignored session limit: %v", err)
	}
	var count int64
	if err := db.Model(&model.UploadReservation{}).Where("id = ?", replay.ID).Count(&count).Error; err != nil || count != 0 {
		t.Fatalf("replay row count=%d err=%v", count, err)
	}
	if err := db.Delete(&model.UploadReservation{}, "id = ?", "active-0").Error; err != nil {
		t.Fatal(err)
	}
	if err := r.ReserveUploadReplaySession(replay, 32); err != nil {
		t.Fatalf("replay rejected with free session slot: %v", err)
	}
	if replay.Size != 0 || replay.Day != "" || replay.Kind != model.UploadReservationKindReplay || replay.AllowCrossLimit {
		t.Fatalf("replay reservation = %+v", replay)
	}
	if used, err := r.DailyUploadBytes("user", day); err != nil || used != 0 {
		t.Fatalf("replay charged daily quota=%d err=%v", used, err)
	}
}

func TestUploadStorageSnapshotLockedCountsPending(t *testing.T) {
	db, r, _ := uploadReservationTestDB(t)
	if err := db.Create(&model.Resource{ID: "stored", UserID: "user", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "stored", Size: 30}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.UploadReservation{ID: "pending", UserID: "user", Size: 40, Day: time.Now().UTC().Format("2006-01-02"), Kind: model.UploadReservationKindUpload, ExpiresAt: time.Now().Add(time.Hour)}).Error; err != nil {
		t.Fatal(err)
	}
	var stored, pending int64
	err := r.WithCanvasTransferStorageLock("user", func(tx *Repository) error {
		var err error
		stored, pending, err = tx.UploadStorageSnapshotLocked("user")
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	if stored != 30 || pending != 40 {
		t.Fatalf("stored=%d pending=%d", stored, pending)
	}
}

func TestUploadReservationCommitAcrossUTCDay(t *testing.T) {
	db, r, _ := uploadReservationTestDB(t)
	today := time.Now().UTC().Format("2006-01-02")
	yesterday := time.Now().UTC().Add(-24 * time.Hour).Format("2006-01-02")
	lease := model.UploadReservation{ID: "midnight", UserID: "user", Size: 15, Day: yesterday, ExpiresAt: time.Now().Add(time.Hour)}
	if err := db.Create(&lease).Error; err != nil {
		t.Fatal(err)
	}
	if err := r.ReserveDailyUpload("user", yesterday, 15, 100); err != nil {
		t.Fatal(err)
	}
	if err := r.ReserveDailyUpload("user", today, 90, 100); err != nil {
		t.Fatal(err)
	}
	resource := model.Resource{ID: "midnight", UserID: "user", Size: 15, ObjectKey: "midnight", Status: model.ResourceStatusReady}
	if err := r.SaveResourceWithinStorageLimit(&resource, 1000, 100, lease.ID); !errors.Is(err, ErrDailyUploadLimitExceeded) {
		t.Fatalf("new-day quota bypassed: %v", err)
	}
	if used, _ := r.DailyUploadBytes("user", yesterday); used != 15 {
		t.Fatalf("failed commit refunded reservation: %d", used)
	}
	if err := r.ReleaseDailyUpload("user", today, 90); err != nil {
		t.Fatal(err)
	}
	if err := r.SaveResourceWithinStorageLimit(&resource, 1000, 100, lease.ID); err != nil {
		t.Fatal(err)
	}
	if used, _ := r.DailyUploadBytes("user", today); used != 15 {
		t.Fatalf("new-day usage=%d", used)
	}
	if used, _ := r.DailyUploadBytes("user", yesterday); used != 0 {
		t.Fatalf("old-day reservation=%d", used)
	}
	if resource.UploadChargedDay != today {
		t.Fatalf("charged day = %q, want %q", resource.UploadChargedDay, today)
	}
	other := model.UploadReservation{ID: "same-size", UserID: "user", Size: resource.Size, ExpiresAt: time.Now().Add(time.Hour)}
	if err := r.ReserveUploadReservation(&other, 100, 1000); err != nil {
		t.Fatal(err)
	}
	if err := r.RollbackCopiedUpload("other", &resource); !errors.Is(err, gorm.ErrInvalidData) {
		t.Fatalf("cross-user rollback: %v", err)
	}
	if err := r.RollbackCopiedUpload("user", &resource); err != nil {
		t.Fatal(err)
	}
	if err := r.RollbackCopiedUpload("user", &resource); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("duplicate rollback: %v", err)
	}
	if stored, pending, err := r.UploadStorageSnapshot("user"); err != nil || stored != 0 || pending != other.Size {
		t.Fatalf("rollback stored=%d pending=%d err=%v", stored, pending, err)
	}
	if used, err := r.DailyUploadBytes("user", today); err != nil || used != other.Size {
		t.Fatalf("rollback changed another reservation: used=%d err=%v", used, err)
	}
}
