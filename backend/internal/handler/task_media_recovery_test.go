package handler

import (
	"encoding/json"
	"github.com/gin-gonic/gin"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
	"yingce/backend/internal/auth"
	"yingce/backend/internal/database"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
	"yingce/backend/internal/service"
)

func TestDramaVoiceRecoveryHTTP(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := database.Open(database.Config{Driver: "sqlite", DSN: ":memory:"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	for _, item := range []any{
		&model.User{ID: "voice-owner", Username: "voice-owner", Email: "voice@example.invalid", Role: model.UserRoleUser, Status: model.UserStatusActive},
		&model.AuthSession{ID: "voice-session", UserID: "voice-owner", TokenHash: auth.HashToken("test-token"), ExpiresAt: time.Now().Add(time.Hour)},
		&model.Project{ID: "voice-project", UserID: "voice-owner", Type: "short-drama", Name: "配音"},
		&model.DramaProduction{ProjectID: "voice-project", UserID: "voice-owner", Status: model.DramaStatusDraft},
	} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	router := gin.New()
	svc := service.New(repository.New(db), t.TempDir())
	previous := runtimeService
	ConfigureRuntime(svc)
	t.Cleanup(func() { ConfigureRuntime(previous) })
	RegisterTaskRoutes(router.Group("/api"), svc)
	registerDramaRoutes(router.Group("/api"), svc)
	call := func(method, path, body string, login bool, status int) map[string]any {
		t.Helper()
		req := httptest.NewRequest(method, "/api"+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if login {
			req.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: "voice-session.test-token"})
		}
		resp := httptest.NewRecorder()
		router.ServeHTTP(resp, req)
		if resp.Code != status {
			t.Fatalf("%s %s returned %d (expected %d): %s", method, path, resp.Code, status, resp.Body.String())
		}
		var envelope struct {
			Code int            `json:"code"`
			Data map[string]any `json:"data"`
		}
		if err := json.Unmarshal(resp.Body.Bytes(), &envelope); err != nil || (status == 200) != (envelope.Code == 0) {
			t.Fatalf("invalid response: %s", resp.Body.String())
		}
		return envelope.Data
	}
	path := "/dramas/voice-project/voice-tasks/voice-1"
	call("GET", path, "", false, 401)
	call("GET", path, "", true, 404)
	body := `{"type":"canvas_audio","operation":"audio","projectId":"voice-project","idempotencyKey":"voice-1","model":"test-voice","prompt":"夜幕降临","input":{"mode":"audio","prompt":"夜幕降临","metadata":{"source":"drama-voice","clientOperationId":"voice-1","episodeId":"ep","shotId":"shot","lineId":"line"},"config":{"model":"test-voice","channelId":"","apiKey":"test","baseUrl":"https://example.invalid","audioMode":"tts","interfaceType":"evolink-seed-audio"}}}`
	id, _ := call("POST", "/tasks", body, true, 200)["id"].(string)
	if id == "" || call("POST", "/tasks", body, true, 200)["id"] != id || call("GET", path, "", true, 200)["taskId"] != id || call("GET", "/tasks/"+id, "", true, 200)["id"] != id {
		t.Fatal("voice task did not round-trip")
	}
	call("POST", "/tasks", strings.ReplaceAll(body, "夜幕降临", "窗外落雨"), true, 409)
	call("POST", "/tasks", strings.ReplaceAll(body, "voice-project", "missing"), true, 404)
}

func TestTaskMediaRecoveryHTTPAuthenticationAndOwnership(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := database.Open(database.Config{Driver: "sqlite", DSN: ":memory:"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	for _, item := range []any{
		&model.User{ID: "media-user", Username: "media-user", Email: "media@example.invalid", Role: model.UserRoleUser, Status: model.UserStatusActive},
		&model.AuthSession{ID: "media-session", UserID: "media-user", TokenHash: auth.HashToken("test-token"), ExpiresAt: time.Now().Add(time.Hour)},
		&model.Task{ID: "legacy-task", UserID: "media-user", Status: model.TaskStatusFailed},
		&model.Task{ID: "foreign-task", UserID: "other-user", Status: model.TaskStatusFailed},
	} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	router := gin.New()
	svc := service.New(repository.New(db), t.TempDir())
	previous := runtimeService
	ConfigureRuntime(svc)
	t.Cleanup(func() { ConfigureRuntime(previous) })
	RegisterTaskRoutes(router.Group("/api"), svc)
	for _, tc := range []struct {
		id   string
		auth bool
		want int
	}{
		{"legacy-task", false, http.StatusUnauthorized},
		{"legacy-task", true, http.StatusBadRequest},
		{"foreign-task", true, http.StatusNotFound},
		{"missing-task", true, http.StatusNotFound},
	} {
		r := httptest.NewRequest(http.MethodPost, "/api/tasks/"+tc.id+"/recover-media", nil)
		if tc.auth {
			r.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: "media-session.test-token"})
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Fatalf("%s auth=%v: %d %s", tc.id, tc.auth, w.Code, w.Body.String())
		}
	}
}
