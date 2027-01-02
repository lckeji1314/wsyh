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

func TestAgentMemoryProposalHTTPVersionAndOwnership(t *testing.T) {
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
	for _, row := range []any{
		&model.User{ID: "memory-user", Username: "memory-user", Role: model.UserRoleUser, Status: model.UserStatusActive},
		&model.AuthSession{ID: "memory-session", UserID: "memory-user", TokenHash: auth.HashToken("test-token"), ExpiresAt: time.Now().Add(time.Hour)},
		&model.CloudAgentExecution{ID: "foreign-run", UserID: "other", Status: "completed"},
		&model.CloudAgentExecution{ID: "working-run", UserID: "memory-user", Status: "running"},
		&model.AgentMemoryProposal{ID: "owned", UserID: "memory-user", Status: model.AgentMemoryProposalPending, Version: 2, InputJSON: "[]", ChangesJSON: "[]", SummaryJSON: "{}"},
		&model.AgentMemoryProposal{ID: "foreign", UserID: "other", Status: model.AgentMemoryProposalPending, Version: 2, InputJSON: "[]", ChangesJSON: "[]", SummaryJSON: "{}"},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	svc := service.New(repository.New(db), t.TempDir())
	previous := runtimeService
	ConfigureRuntime(svc)
	t.Cleanup(func() { ConfigureRuntime(previous) })
	router := gin.New()
	RegisterAgentMemoryRoutes(router.Group("/api"), svc)
	RegisterAgentRoutes(router.Group("/api"), svc)
	for _, tc := range []struct {
		method, path, body string
		authenticated      bool
		status             int
	}{
		{"GET", "/api/agent/project-memories?runId=r&level=canvas", "", false, 401},
		{"GET", "/api/agent/project-memories/m/revisions?runId=r&level=project", "", false, 401},
		{"POST", "/api/agent/project-memories", "{}", false, 401},
		{"GET", "/api/agent/project-memories?runId=foreign-run&level=project", "", true, 404},
		{"GET", "/api/agent/project-memories/m/revisions?runId=foreign-run&level=canvas", "", true, 404},
		{"GET", "/api/agent/project-memories?runId=working-run&level=canvas", "", true, 409},
		{"POST", "/api/agent/project-memories", `{"runId":"working-run","level":"canvas","action":"propose","expectedRevision":0,"subjectKind":"project","facet":"description","value":"场景时间为清晨","idempotencyKey":"first-proposal"}`, true, 409},
		{"POST", "/api/agent/project-memories", `{"runId":"foreign-run","level":"canvas","action":"delete","id":"other","expectedRevision":2,"idempotencyKey":"wrong-owner"}`, true, 404},
		{"POST", "/api/agent/runs", `{"branchId":"foreign-run"}`, true, 400},
		{"POST", "/api/agent/runs", `{"memoryScope":"foreign-scope"}`, true, 400},
		{"POST", "/api/agent/runs", `{"targetScope":{"binding":"foreign"}}`, true, 400},
		{"POST", "/api/agent/runs", `{"targetScope":{"digest":"forged"}}`, true, 400},
		{"POST", "/api/agent/runs", `{"targetScope":{"snapshotHash":"forged"}}`, true, 400},
		{"POST", "/api/agent/runs", `{"targetScope":{"currentRevision":5}}`, true, 400},
		{"GET", "/api/agent/skills/usage?runId=one&runId=two", "", true, 400},
		{"GET", "/api/agent/skills/usage?runId=", "", true, 400},
		{"POST", "/api/agent/runs/working-run/recovery", `{}`, false, 401},
		{"POST", "/api/agent/runs/working-run/recovery", `{}`, true, 400},
		{"POST", "/api/agent/runs/working-run/recovery", `{"action":"recheck","expectedRevision":1,"idempotencyKey":"f","taskId":"fake"}`, true, 400},
		{"POST", "/api/agent/runs/working-run/recovery", `{"action":"query_original","expectedRevision":1,"idempotencyKey":"f","orderId":"fake"}`, true, 400},
		{"POST", "/api/agent/runs/working-run/recovery", `{"action":"prepare_rework","expectedRevision":1,"idempotencyKey":"f","maxCredits":90}`, true, 400},
		{"POST", "/api/agent/runs/working-run/recovery", `{"action":"purchase","expectedRevision":1,"idempotencyKey":"f"}`, true, 400},
		{"POST", "/api/agent/runs/foreign-run/recovery", `{"action":"query_original","expectedRevision":1,"idempotencyKey":"q","callId":"original"}`, true, 404},
		{"POST", "/api/agent/runs", `{"branchFrom":{"runId":"r","revision":2,"approvalId":"ok"}}`, true, 400},
		{"POST", "/api/agent/runs", `{"branchFrom":{"runId":"r","revision":2},"permissionMode":"auto"}`, true, 400},
		{"POST", "/api/agent/runs/working-run/messages", `{"branchFrom":{"runId":"r","revision":2}}`, true, 400},
		{"GET", "/api/agent/project-memories?runId=r&level=project&branchId=other", "", true, 400},
		{"GET", "/api/agent/project-memories?runId=r&level=canvas&level=project", "", true, 400},
		{"GET", "/api/agent/project-memories?runId=r&level=user", "", true, 400},
		{"GET", "/api/agent/project-memories/m/revisions?runId=&level=project", "", true, 400},
		{"GET", "/api/agent/project-memories/m/revisions?runId=r&runId=other&level=canvas", "", true, 400},
		{"POST", "/api/agent/project-memories", `{"action":"propose","level":"project","runId":"r"}`, true, 400},
		{"POST", "/api/agent/project-memories", `{"action":"propose","expectedRevision":null}`, true, 400},
		{"POST", "/api/agent/project-memories", `{"expectedRevision":-1}`, true, 400},
		{"POST", "/api/agent/project-memories", `{"expectedRevision":0,"userId":"other"}`, true, 400},
		{"POST", "/api/agent/project-memories", `{"expectedRevision":0,"source":{"type":"manual","evidence":"observed"}}`, true, 400},
		{"POST", "/api/agent/project-memories", `{"expectedRevision":0}{}`, true, 400},
		{"GET", "/api/agent/memories/proposals", "", false, 401},
		{"GET", "/api/agent/memories/proposals", "", true, 200},
		{"GET", "/api/agent/memories/revisions", "", true, 200},
		{"POST", "/api/agent/memories/proposals/foreign/decide", `{"decision":"reject","version":2}`, true, 404},
		{"POST", "/api/agent/memories/proposals/owned/decide", `{"decision":"reject"}`, true, 400},
		{"POST", "/api/agent/memories/proposals/owned/decide", `{"decision":"reject","version":1}`, true, 409},
		{"POST", "/api/agent/memories/proposals/owned/decide", `{"decision":"reject","version":2,"userId":"other"}`, true, 400},
		{"POST", "/api/agent/memories/proposals/owned/decide", `{"decision":"reject","version":2}`, true, 200},
		{"POST", "/api/agent/memories/proposals/owned/decide", `{"decision":"approve","version":2}`, true, 409},
		{"POST", "/api/agent/memories/revisions/missing/restore", `{"version":1}`, true, 404},
	} {
		r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		r.Header.Set("Content-Type", "application/json")
		if tc.authenticated {
			r.AddCookie(&http.Cookie{Name: service.SessionCookieName, Value: "memory-session.test-token"})
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Fatalf("%s %s: %d expected %d: %s", tc.method, tc.path, w.Code, tc.status, w.Body.String())
		}
	}
}
