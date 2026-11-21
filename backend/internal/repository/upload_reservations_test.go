package repository

import (
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	_ "modernc.org/sqlite"
	"yingce/backend/internal/model"
)

func TestDirectUploadReservationLifecycle(t *testing.T) {
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: ":memory:"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.Resource{}, &model.UploadReservation{}, &model.UserDailyUploadUsage{}, &model.ResourceDeletionJob{}); err != nil {
		t.Fatal(err)
	}
	repo := New(db)
	create := func(id string) *model.Resource {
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
	first := create("first")
	if reused := create("first"); reused.ID != first.ID {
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
	second := create("second")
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
	third := create("third")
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
	fourth := create("lease")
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
	fifth := create("cleanup-race")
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
}

func uploadReservationTestDB(t *testing.T) (*gorm.DB, *Repository, *Repository) {
	t.Helper()
	dsn := filepath.Join(t.TempDir(), "uploads.db") + "?_busy_timeout=5000&_journal_mode=WAL"
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.UploadReservation{}, &model.UserDailyUploadUsage{}, &model.Resource{}); err != nil {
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
		denied                   error
	}{
		{"sessions", 1, 1000, 1000, 32, 40, 32, ErrUploadSessionLimit},
		{"storage", 60, 1000, 100, 32, 2, 1, ErrUploadStorageLimit},
		{"daily", 60, 100, 1000, 32, 2, 1, ErrDailyUploadLimitExceeded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, first, second := uploadReservationTestDB(t)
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
		})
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
}
