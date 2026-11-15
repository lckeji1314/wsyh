package handler

import (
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

	"github.com/gin-gonic/gin"
)

func TestNovelChapterBatchJSONRejectsUnsupportedSources(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := database.Open(database.Config{Driver: "sqlite", DSN: ":memory:"})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := database.MigrateSchema(db); err != nil {
		t.Fatal(err)
	}
	for _, row := range []any{
		&model.User{ID: "batch-user", Username: "batch-user", Role: model.UserRoleUser, Status: model.UserStatusActive},
		&model.AuthSession{ID: "batch-session", UserID: "batch-user", TokenHash: auth.HashToken("test-token"), ExpiresAt: time.Now().Add(time.Hour)},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	svc := service.New(repository.New(db), t.TempDir())
	router := gin.New()
	called := 0
	router.POST("/batch", novelStrictJSON(svc, func(userID string, c *gin.Context, req service.GenerateNovelChapterBatchRequest) (any, error) {
		called++
		return map[string]bool{"accepted": true}, nil
	}))
	for _, scenario := range []struct {
		body   string
		status int
	}{
		{`{"sourceCandidate":{"id":"source","revision":1}}`, 400},
		{`{"sourceCandidate":null}`, 400},
		{`{"operation":{"kind":"generate","applicationMode":"replace_chapter","sourceCandidate":{}}}`, 400},
		{`{} {}`, 400},
		{`{"revision":1,"requestId":"batch","operation":{"kind":"generate","applicationMode":"replace_chapter"},"models":[{"model":{"channelId":"custom","modelKey":"text"},"config":{"arbitraryProviderOption":true}}]}`, 200},
	} {
		request := httptest.NewRequest(http.MethodPost, "/batch", strings.NewReader(scenario.body))
		request.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: "batch-session.test-token"})
		recorder := httptest.NewRecorder()
		router.ServeHTTP(recorder, request)
		if recorder.Code != scenario.status {
			t.Fatalf("status=%d expected=%d body=%s", recorder.Code, scenario.status, recorder.Body.String())
		}
	}
	if called != 1 {
		t.Fatalf("unsupported request reached generation: %d", called)
	}
	controls := 0
	router.POST("/control", novelStrictJSON(svc, func(userID string, c *gin.Context, req service.NovelWorkflowControlRequest) (any, error) {
		controls++
		return map[string]string{"action": req.Action}, nil
	}))
	for _, scenario := range []struct {
		body   string
		status int
	}{
		{`{"revision":1,"action":"resume","autoAdopt":true}`, 400},
		{`{"revision":1,"action":"stop"} {}`, 400},
		{`{"revision":1,"action":"resume","previewToken":"approved"}`, 200},
	} {
		request := httptest.NewRequest(http.MethodPost, "/control", strings.NewReader(scenario.body))
		request.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: "batch-session.test-token"})
		recorder := httptest.NewRecorder()
		router.ServeHTTP(recorder, request)
		if recorder.Code != scenario.status {
			t.Fatalf("workflow control status=%d expected=%d body=%s", recorder.Code, scenario.status, recorder.Body.String())
		}
	}
	if controls != 1 {
		t.Fatalf("unsupported workflow intent reached service: %d", controls)
	}
}

func TestRegisterCanvasAPIExposesOpenAPIAndProjects(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	RegisterCanvasAPI(router.Group("/api"), &service.Service{})

	wanted := map[string]bool{
		"POST /api/novels/:id/workflows/preview":                                      false,
		"POST /api/novels/:id/workflows":                                              false,
		"GET /api/novels/:id/workflows":                                               false,
		"GET /api/novels/:id/workflows/:workflowId":                                   false,
		"POST /api/novels/:id/workflows/:workflowId/preview":                          false,
		"POST /api/novels/:id/workflows/:workflowId/control":                          false,
		"GET /api/novels/:id/review":                                                  false,
		"GET /api/novels/:id/references":                                              false,
		"POST /api/novels/:id/references/books":                                       false,
		"GET /api/novels/:id/references/books/:bookId":                                false,
		"GET /api/novels/:id/references/books/:bookId/chapters/:chapterId":            false,
		"POST /api/novels/:id/references/books/:bookId/preview":                       false,
		"POST /api/novels/:id/references/books/:bookId/analyze":                       false,
		"GET /api/novels/:id/references/entries/:entryId":                             false,
		"PUT /api/novels/:id/references/entries/:entryId":                             false,
		"POST /api/novels/:id/references/entries/:entryId/review":                     false,
		"POST /api/novels/:id/references/runs/:runId/reprocess":                       false,
		"POST /api/novels/:id/references/runs/:runId/cancel":                          false,
		"GET /api/openapi.yaml":                                                       false,
		"GET /api/workbench/tools":                                                    false,
		"GET /api/workbench/tasks":                                                    false,
		"POST /api/workbench/tasks":                                                   false,
		"GET /api/projects":                                                           false,
		"POST /api/tasks":                                                             false,
		"POST /api/tasks/:id/recover-media":                                           false,
		"GET /api/resources":                                                          false,
		"GET /api/skills/presets":                                                     false,
		"GET /api/agent/skills/usage":                                                 false,
		"POST /api/novels/:id/chapters/:chapterId/preview":                            false,
		"POST /api/novels/:id/chapters/:chapterId/generate":                           false,
		"POST /api/novels/:id/chapters/:chapterId/batches/preview":                    false,
		"POST /api/novels/:id/chapters/:chapterId/batches":                            false,
		"GET /api/novels/:id/planning":                                                false,
		"POST /api/novels/:id/planning/nodes":                                         false,
		"GET /api/novels/:id/planning/nodes/:nodeId":                                  false,
		"PUT /api/novels/:id/planning/nodes/:nodeId":                                  false,
		"POST /api/novels/:id/planning/nodes/:nodeId/confirm":                         false,
		"POST /api/novels/:id/planning/nodes/:nodeId/apply-to-chapter":                false,
		"POST /api/novels/:id/planning/nodes/:nodeId/preview":                         false,
		"POST /api/novels/:id/planning/nodes/:nodeId/generate":                        false,
		"POST /api/novels/:id/planning/nodes/:nodeId/batches/preview":                 false,
		"POST /api/novels/:id/planning/nodes/:nodeId/batches":                         false,
		"PUT /api/novels/:id/planning/nodes/:nodeId/candidates/:candidateId":          false,
		"POST /api/novels/:id/planning/nodes/:nodeId/candidates/:candidateId/adopt":   false,
		"POST /api/novels/:id/planning/nodes/:nodeId/candidates/:candidateId/discard": false,
		"POST /api/novels/:id/planning/nodes/:nodeId/versions/:versionId/restore":     false,
	}
	for _, route := range router.Routes() {
		key := route.Method + " " + route.Path
		if _, exists := wanted[key]; exists {
			wanted[key] = true
		}
	}
	for route, found := range wanted {
		if !found {
			t.Errorf("route %s is not registered", route)
		}
	}

	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/openapi.yaml", nil))
	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), "openapi: 3.0.3") || !strings.Contains(recorder.Body.String(), "url: /api") {
		t.Fatalf("openapi.yaml status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	recorder = httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/skills/presets", nil))
	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), `"presets"`) {
		t.Fatalf("skills presets status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	recorder = httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/novels/foreign-project/review", nil))
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous novel review status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}
