package handler

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

// Only the run and the requested level are client inputs. Project membership,
// canvas ownership and the branch boundary are resolved again in the service.
func agentProjectMemoryQuery(c *gin.Context) (string, string, bool) {
	q, err := url.ParseQuery(c.Request.URL.RawQuery)
	runID, level := strings.TrimSpace(q.Get("runId")), q.Get("level")
	if err != nil || len(q) != 2 || len(q["runId"]) != 1 || len(q["level"]) != 1 ||
		runID == "" || len(runID) > 80 || (level != "canvas" && level != "project") {
		fail(c, http.StatusBadRequest, errors.New("请指定唯一的运行记录和项目记忆范围"))
		return "", "", false
	}
	return runID, level, true
}

func registerAgentProjectMemoryRoutes(r *gin.RouterGroup, svc *service.Service) {
	r.GET("/agent/project-memories", withUser(svc, func(c *gin.Context, user *model.User) {
		runID, level, valid := agentProjectMemoryQuery(c)
		if !valid {
			return
		}
		items, err := svc.ListAgentProjectMemories(user.ID, runID, level)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"items": items})
	}))
	r.GET("/agent/project-memories/:id/revisions", withUser(svc, func(c *gin.Context, user *model.User) {
		runID, level, valid := agentProjectMemoryQuery(c)
		if !valid {
			return
		}
		items, err := svc.AgentProjectMemoryHistory(user.ID, runID, level, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"items": items})
	}))
	r.POST("/agent/project-memories", withUser(svc, func(c *gin.Context, user *model.User) {
		// A missing or null revision is not an explicit create at revision 0.
		var input struct {
			service.AgentMemoryChange
			ExpectedRevision *int64 `json:"expectedRevision"`
		}
		if err := decodeStrictJSON(c, &input, 16<<10); err != nil {
			failBind(c, err)
			return
		}
		if input.ExpectedRevision == nil || *input.ExpectedRevision < 0 {
			fail(c, http.StatusBadRequest, errors.New("请提供有效的记忆修订号"))
			return
		}
		input.AgentMemoryChange.ExpectedRevision = *input.ExpectedRevision
		policy, available := loadRuntimePolicy(c, svc)
		if !available {
			return
		}
		key := "agent-project-memory:" + user.ID
		if strings.EqualFold(strings.TrimSpace(input.Action), "inspect") {
			key = "tasks:" + user.ID
		}
		if !enforceRateLimit(c, key, policy.Request.TaskCreatePerMinute, time.Minute) {
			return
		}
		result, err := svc.ChangeAgentProjectMemory(c.Request.Context(), user.ID, input.AgentMemoryChange)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))
}
