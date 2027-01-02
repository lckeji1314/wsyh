package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func TestRegisterCanvasAPIExposesOpenAPIAndProjects(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	RegisterCanvasAPI(router.Group("/api"), &service.Service{})

	wanted := map[string]bool{
		"POST /api/digital-human/audio/analyze":                             false,
		"POST /api/digital-human/narrations/quote":                          false,
		"GET /api/creative-library":                                         false,
		"POST /api/creative-library":                                        false,
		"PUT /api/creative-library/:id":                                     false,
		"DELETE /api/creative-library/:id":                                  false,
		"GET /api/creative-library/:id/versions":                            false,
		"POST /api/remake/media":                                            false,
		"POST /api/remake/media/frames":                                     false,
		"GET /api/tasks/remake-analysis/:operationId":                       false,
		"GET /api/remake/media/:id":                                         false,
		"DELETE /api/remake/media/:id":                                      false,
		"GET /api/video-series":                                             false,
		"GET /api/video-series/:id":                                         false,
		"POST /api/video-series/quote":                                      false,
		"POST /api/video-series/:id/:action":                                false,
		"POST /api/agent/quote":                                             false,
		"POST /api/agent/analyze":                                           false,
		"POST /api/agent/recommend":                                         false,
		"POST /api/agent/generate":                                          false,
		"POST /api/agent/generate/stream":                                   false,
		"GET /api/openapi.yaml":                                             false,
		"GET /api/auth/settings":                                            false,
		"POST /api/auth/login":                                              false,
		"POST /api/auth/register":                                           false,
		"GET /api/admin/settings/captcha":                                   false,
		"PATCH /api/admin/settings/captcha":                                 false,
		"GET /api/admin/settings/database-backup":                           false,
		"PATCH /api/admin/settings/database-backup":                         false,
		"POST /api/admin/settings/database-backup/test-storage":             false,
		"POST /api/admin/database-backups/key":                              false,
		"GET /api/admin/database-backups/key/download":                      false,
		"POST /api/admin/database-backups":                                  false,
		"GET /api/admin/database-backups":                                   false,
		"POST /api/admin/database-backups/:id/cancel":                       false,
		"GET /api/admin/database-backups/:id/download":                      false,
		"GET /api/workbench/tools":                                          false,
		"GET /api/workbench/tasks":                                          false,
		"POST /api/workbench/tasks":                                         false,
		"GET /api/projects":                                                 false,
		"POST /api/dramas/:id/jobs/:jobId/cancel":                           false,
		"POST /api/dramas/:id/episodes/:episodeId/rewrite":                  false,
		"GET /api/teams":                                                    false,
		"GET /api/teams/credit-overview":                                    false,
		"POST /api/teams/:teamId/groups":                                    false,
		"POST /api/team-invitations/:id/accept":                             false,
		"GET /api/teams/:teamId/wallet":                                     false,
		"POST /api/teams/:teamId/asset-publications":                        false,
		"POST /api/teams/:teamId/workspace/tasks/quote":                     false,
		"PATCH /api/teams/:teamId/workspace/canvas-projects/:id/operations": false,
		"GET /api/teams/:teamId/workspace/assets":                           false,
		"POST /api/tasks":                                                   false,
		"GET /api/voice-profiles/library":                                   false,
		"POST /api/voice-profiles/sync":                                     false,
		"POST /api/voice-profiles/operations":                               false,
		"PUT /api/voice-profiles/rates":                                     false,
		"POST /api/tasks/:id/recover-media":                                 false,
		"GET /api/resources":                                                false,
		"GET /api/skills/presets":                                           false,
		"GET /api/agent/skills/usage":                                       false,
		"GET /api/admin/request-protocols":                                  false,
		"POST /api/admin/request-protocols":                                 false,
		"POST /api/admin/request-protocols/check":                           false,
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
	if recorder.Code != http.StatusUnauthorized || strings.Contains(recorder.Body.String(), `"presets"`) {
		t.Fatalf("skills presets status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestCreativeLibraryVersionAndOwner(t *testing.T) {
	f := newWP11Fixture(t)
	t.Cleanup(func() { _ = f.svc.Close() })
	api := f.router.Group("/api")
	RegisterCreativeLibraryRoutes(api, f.svc)
	RegisterRemakeMediaRoutes(api, f.svc)
	const path = "/api/creative-library"
	check := func(actor, method, url, body string, want int) []byte {
		t.Helper()
		rec := f.request(actor, method, url, body)
		if rec.Code != want {
			t.Fatalf("%s %s got %d, want %d: %s", method, url, rec.Code, want, rec.Body.String())
		}
		return rec.Body.Bytes()
	}
	check("", "GET", path+"?kind=persona", "", http.StatusUnauthorized)
	check("", "POST", "/api/remake/media", "{}", http.StatusUnauthorized)
	check("user", "POST", "/api/remake/media", `{"resourceId":"missing","unexpected":true}`, http.StatusBadRequest)
	check("user", "POST", "/api/remake/media", `{"resourceId":"missing"}`, http.StatusNotFound)
	for _, kind := range []string{"persona", "template", "remake", "performance"} {
		data := `{"source":"original","outfits":[],"title":"record"}`
		if kind == "performance" {
			data = `{"person":` + data + `}`
		}
		body := `{"kind":"` + kind + `","name":"one","data":` + data + `}`
		var created struct {
			Data struct {
				ID      string `json:"id"`
				Version int    `json:"version"`
			} `json:"data"`
		}
		if err := json.Unmarshal(check("user", "POST", path, body, 200), &created); err != nil || created.Data.ID == "" || created.Data.Version != 1 {
			t.Fatalf("create %s: %+v, %v", kind, created, err)
		}
		item := path + "/" + created.Data.ID
		check("admin", "GET", item+"/versions", "", 404)
		input := `{"kind":"` + kind + `","name":"two","version":1,"data":` + data + `}`
		check("admin", "PUT", item, input, 404)
		check("user", "PUT", item, input, 200)
		check("user", "PUT", item, input, 409)
		var history struct {
			Data []struct {
				Version int `json:"version"`
			} `json:"data"`
		}
		length := 1
		if kind == "persona" || kind == "template" {
			length = 2
		}
		if err := json.Unmarshal(check("user", "GET", item+"/versions", "", 200), &history); err != nil || len(history.Data) != length || history.Data[0].Version != 2 {
			t.Fatalf("%s history %+v, %v", kind, history, err)
		}
		check("user", "DELETE", item+"?version=1", "", 409)
		check("user", "DELETE", item+"?version=2", "", 200)
		check("user", "GET", item+"/versions", "", 404)
	}
}
