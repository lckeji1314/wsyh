package handler

import (
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func productionPageParams(c *gin.Context) (string, int, bool) {
	query, err := url.ParseQuery(c.Request.URL.RawQuery)
	valid := err == nil
	for key, values := range query {
		if (key != "before" && key != "limit") || len(values) != 1 || values[0] == "" {
			valid = false
		}
	}
	limit := 50
	if raw := query.Get("limit"); raw != "" {
		limit, err = strconv.Atoi(raw)
		valid = valid && err == nil && limit >= 1 && limit <= 200
	}
	if !valid {
		fail(c, http.StatusBadRequest, errors.New("请使用唯一的分页位置和 1 至 200 的页大小"))
		return "", 0, false
	}
	return query.Get("before"), limit, true
}

func registerAgentProductionRoutes(r *gin.RouterGroup, svc *service.Service) {
	r.GET("/agent/productions", withUser(svc, func(c *gin.Context, user *model.User) {
		before, limit, valid := productionPageParams(c)
		if !valid {
			return
		}
		result, err := svc.AgentProductions(user.ID, before, limit)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))
	r.GET("/agent/productions/:id", withUser(svc, func(c *gin.Context, user *model.User) {
		before, limit, valid := productionPageParams(c)
		if !valid {
			return
		}
		result, err := svc.AgentProductionDetail(user.ID, c.Param("id"), before, limit)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))
	r.POST("/agent/productions/:id/control", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.AgentProductionControl
		if err := decodeStrictJSON(c, &req, 4<<10); err != nil {
			failBind(c, err)
			return
		}
		policy, available := loadRuntimePolicy(c, svc)
		if !available || !enforceRateLimit(c, "agent-production-control:"+user.ID, policy.Request.TaskCreatePerMinute, time.Minute) {
			return
		}
		result, err := svc.ControlAgentProduction(c.Request.Context(), user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"production": result})
	}))
}
