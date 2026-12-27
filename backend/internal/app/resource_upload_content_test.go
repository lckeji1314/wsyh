package app

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestDirectUploadEndToEndAndFallback(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	var mu sync.Mutex
	objects := map[string][]byte{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		body, exists := objects[r.URL.Path]
		switch r.Method {
		case http.MethodHead, http.MethodGet:
			if !exists {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", `"upload-etag"`)
			w.Header().Set("Content-Length", strconv.Itoa(len(body)))
			if r.Method == http.MethodGet {
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(body)
			}
		case http.MethodPut:
			if source := r.Header.Get("X-Amz-Copy-Source"); source != "" {
				source, _ = url.PathUnescape(source)
				if r.Header.Get("X-Amz-Copy-Source-If-Match") != `"upload-etag"` {
					t.Error("copy is not pinned")
				}
				objects[r.URL.Path] = append([]byte(nil), objects["/"+source]...)
				_, _ = io.WriteString(w, `<CopyObjectResult><ETag>"final-etag"</ETag></CopyObjectResult>`)
			} else {
				body, _ := io.ReadAll(r.Body)
				objects[r.URL.Path] = body
				w.Header().Set("ETag", `"upload-etag"`)
			}
		case http.MethodDelete:
			delete(objects, r.URL.Path)
		}
	}))
	defer server.Close()
	db, err := gorm.Open(sqlite.Dialector{DriverName: "sqlite", DSN: ":memory:"}, &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.SystemSetting{}, &model.UserOSSSetting{}, &model.StorageLocation{}, &model.UserDailyUploadUsage{}, &model.Resource{}, &model.ResourceDeletionJob{}, &model.UploadReservation{}, &model.UploadStorageLock{}, &model.UserStorageGrant{}, &model.UserStorageState{}, &model.UserDailyActivity{}); err != nil {
		t.Fatal(err)
	}
	svc := &Service{repo: repository.New(db), dataDir: t.TempDir()}
	if err := os.WriteFile(filepath.Join(svc.dataDir, ".settings-key"), make([]byte, 32), 0600); err != nil {
		t.Fatal(err)
	}
	setting := ossSettingValue{Enabled: true, Provider: s3Provider, Region: "cn-nb2", Endpoint: server.URL, Bucket: "bucket", AccessKeyID: "id", AccessKeySecret: "secret", StorageLocationID: "s3-original"}
	encoded, _ := json.Marshal(setting)
	if err := db.Create(&model.StorageLocation{ID: "s3-original", Scope: "platform", Provider: s3Provider, ValueJSON: string(encoded)}).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.SaveSystemSetting(&model.SystemSetting{Key: ossSettingKey, ValueJSON: string(encoded)}); err != nil {
		t.Fatal(err)
	}
	payload := mediaTestPNG(t)
	input := DirectUploadInput{FileName: "image.png", Kind: "file", MimeType: "image/png", Size: int64(len(payload)), Width: 512, Height: 512}
	first, err := svc.BeginDirectUpload("user", input, "direct-image")
	if err != nil || first.Transport != "direct" {
		t.Fatalf("begin=%+v %v", first, err)
	}
	// A platform configuration change must not move an admitted upload.
	if err := svc.repo.SaveSystemSetting(&model.SystemSetting{Key: ossSettingKey, ValueJSON: `{"enabled":false}`}); err != nil {
		t.Fatal(err)
	}
	replayed, err := svc.BeginDirectUpload("user", input, "direct-image")
	if err != nil || replayed.UploadID != first.UploadID || replayed.Transport != "direct" {
		t.Fatalf("bound replay=%+v %v", replayed, err)
	}
	if _, err := svc.DirectUploadStatus("other", first.UploadID); err == nil {
		t.Fatal("cross-user session access")
	}
	request, _ := http.NewRequest(http.MethodPut, first.URL, bytes.NewReader(payload))
	for name, value := range first.Headers {
		request.Header.Set(name, value)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	ready, err := svc.CompleteDirectUpload(context.Background(), "user", first.UploadID)
	if err != nil || ready.Kind != "image" || ready.MimeType != "image/png" {
		t.Fatalf("complete=%+v %v", ready, err)
	}
	assertOriginalDimensions(t, ready, 2, 3)
	again, err := svc.BeginDirectUpload("user", input, "direct-image")
	if err != nil || again.Transport != "complete" || again.Resource.ID != ready.ID {
		t.Fatalf("file-kind replay=%+v %v", again, err)
	}
	if err := svc.repo.SaveSystemSetting(&model.SystemSetting{Key: ossSettingKey, ValueJSON: string(encoded)}); err != nil {
		t.Fatal(err)
	}
	second, err := svc.BeginDirectUpload("user", input, "server-image")
	if err != nil {
		t.Fatal(err)
	}
	fallback, err := svc.FallbackDirectUpload("user", second.UploadID)
	if err != nil || fallback.UploadID != second.UploadID {
		t.Fatalf("fallback=%+v %v", fallback, err)
	}
	if _, err := svc.CompleteDirectUpload(context.Background(), "user", second.UploadID); err == nil {
		t.Fatal("late direct completion took over server upload")
	}
	ready, err = svc.UploadDirectFallbackFile(context.Background(), "user", second.UploadID, "server-image", int64(len(payload)), bytes.NewReader(payload))
	if err != nil || ready.ID != second.UploadID {
		t.Fatalf("server completion=%+v %v", ready, err)
	}
	assertOriginalDimensions(t, ready, 2, 3)
	used, _ := svc.repo.DailyUploadBytes("user", time.Now().UTC().Format("2006-01-02"))
	if used != int64(2*len(payload)) {
		t.Fatal(fmt.Sprintf("fallback double-counted quota: %d", used))
	}
	third, err := svc.BeginDirectUpload("user", input, "cancel-image")
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.CancelDirectUpload("user", third.UploadID); err != nil {
		t.Fatal(err)
	}
	state, err := svc.DirectUploadStatus("user", third.UploadID)
	if err != nil || state.Status != "failed" {
		t.Fatalf("cancel status=%+v %v", state, err)
	}
	if _, err := svc.BeginDirectUpload("user", input, "cancel-image"); err == nil {
		t.Fatal("explicit cancellation reopened")
	}
	expired, err := svc.BeginDirectUpload("user", input, "offline-image")
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.UploadReservation{}).Where("id = ?", expired.UploadID).Update("expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	renewed, err := svc.BeginDirectUpload("user", input, "offline-image")
	if err != nil || renewed.Transport != "direct" || renewed.UploadID == expired.UploadID {
		t.Fatalf("offline retry=%+v %v", renewed, err)
	}
	legacyKey := normalizedResourceUploadKey([]string{"legacy-image"})
	if err := db.Create(&model.Resource{ID: "legacy", UserID: "user", Provider: s3Provider, Kind: input.Kind, Size: input.Size, Status: model.ResourceStatusFailed, UploadKey: legacyKey}).Error; err != nil {
		t.Fatal(err)
	}
	legacy, err := svc.BeginDirectUpload("user", input, "legacy-image")
	if err != nil || legacy.Transport != "server" || legacy.UploadID != "" {
		t.Fatalf("legacy retry=%+v %v", legacy, err)
	}
}

func contentUploadHeader(t *testing.T, data []byte) *multipart.FileHeader {
	t.Helper()
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", `form-data; name="file"; filename="picture.png"`)
	h.Set("Content-Type", "image/png")
	p, err := w.CreatePart(h)
	if err != nil {
		t.Fatal(err)
	}
	p.Write(data)
	w.Close()
	form, err := multipart.NewReader(&buf, w.Boundary()).ReadForm(1 << 20)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { form.RemoveAll() })
	return form.File["file"][0]
}

func TestUploadContentImportSocket(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	png := mediaTestPNG(t)
	var payload atomic.Value
	payload.Store(png)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(payload.Load().([]byte))
	}))
	defer server.Close()
	for _, status := range []model.ResourceStatus{model.ResourceStatusReady, model.ResourceStatusFailed} {
		t.Run(string(status), func(t *testing.T) {
			s := newResourceTestService(t)
			payload.Store(png)
			r, err := s.ImportResourceURL("user", server.URL+"/picture.png", "image", 0, 0, 0, "identity")
			if err != nil {
				t.Fatal(err)
			}
			r.Status = status
			if err := s.repo.SaveResource(r); err != nil {
				t.Fatal(err)
			}
			payload.Store([]byte("<html>" + strings.Repeat(" ", len(png)-6)))
			if _, err := s.ImportResourceURL("user", server.URL+"/picture.png", "image", 0, 0, 0, "identity"); err == nil {
				t.Fatal("changed import content accepted")
			}
			fresh, err := s.ImportResourceURL("user", server.URL+"/picture.png", "image", 0, 0, 0, "fresh-identity")
			if err != nil || fresh.MimeType != "text/html" || fresh.Kind != "file" {
				t.Fatalf("spoofed import: %+v %v", fresh, err)
			}
		})
	}
}

func TestUploadContentDetection(t *testing.T) {
	data := []byte("<html><script>alert(1)</script></html>")
	s := newResourceTestService(t)
	r, err := s.UploadResource("user", contentUploadHeader(t, data), "image", 0, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if r.MimeType != "text/html" || r.Kind != "file" {
		t.Fatalf("spoofed content stored as MIME=%s kind=%s", r.MimeType, r.Kind)
	}
}

func TestUploadContentRetryConsistency(t *testing.T) {
	for _, status := range []model.ResourceStatus{model.ResourceStatusReady, model.ResourceStatusFailed} {
		for _, chunked := range []bool{false, true} {
			name := string(status)
			if chunked {
				name += "/chunked"
			} else {
				name += "/multipart"
			}
			t.Run(name, func(t *testing.T) {
				s := newResourceTestService(t)
				png := mediaTestPNG(t)
				r, err := s.UploadResource("user", contentUploadHeader(t, png), "image", 0, 0, 0, "identity")
				if err != nil {
					t.Fatal(err)
				}
				r.Status = status
				if err := s.repo.SaveResource(r); err != nil {
					t.Fatal(err)
				}
				data := []byte("<html>" + strings.Repeat(" ", len(png)-6))
				if chunked {
					_, err = s.UploadResourceFile("user", "picture.png", int64(len(data)), "image", 0, 0, 0, bytes.NewReader(data), "identity")
				} else {
					_, err = s.UploadResource("user", contentUploadHeader(t, data), "image", 0, 0, 0, "identity")
				}
				if err == nil {
					t.Fatal("changed upload content accepted under existing identity")
				}
				stored, err := s.repo.ResourceForUser("user", r.ID)
				if err != nil || stored.Status != status || stored.MimeType != "image/png" {
					t.Fatalf("rejected retry changed resource: %+v %v", stored, err)
				}
				var same *model.Resource
				if chunked {
					same, err = s.UploadResourceFile("user", "picture.png", int64(len(png)), "image", 0, 0, 0, bytes.NewReader(png), "identity")
				} else {
					same, err = s.UploadResource("user", contentUploadHeader(t, png), "image", 0, 0, 0, "identity")
				}
				if err != nil || same.ID != r.ID || same.Status != model.ResourceStatusReady {
					t.Fatalf("valid retry failed: %+v %v", same, err)
				}
			})
		}
	}
}

func TestUploadContentAcceptsAttachments(t *testing.T) {
	for _, tc := range []struct {
		name     string
		data     []byte
		mimeType string
	}{
		{"pdf", []byte("%PDF-1.7\nexample"), "application/pdf"},
		{"svg", []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`), "image/svg+xml"},
		{"unknown", []byte{0, 1, 0, 2, 0, 3}, "application/octet-stream"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newResourceTestService(t)
			r, err := s.UploadResourceFile("user", "picture.png", int64(len(tc.data)), "image", 0, 0, 0, bytes.NewReader(tc.data))
			if err != nil {
				t.Fatal(err)
			}
			if r.MimeType != tc.mimeType || r.Kind != "file" {
				t.Fatalf("attachment detection: %+v", r)
			}
			_, body, err := s.OpenResource("user", r.ID)
			if err != nil {
				t.Fatal(err)
			}
			defer body.Close()
			got, err := io.ReadAll(body)
			if err != nil || !bytes.Equal(got, tc.data) {
				t.Fatalf("stored bytes changed: %v", err)
			}
		})
	}
}
