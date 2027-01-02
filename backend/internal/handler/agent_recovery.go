package handler

import (
	"time"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerAgentRecoveryRoutes(r *gin.RouterGroup, svc *service.Service) {
	r.POST("/agent/runs/:id/recovery", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.CloudAgentRecoveryRequest
		if err := decodeStrictJSON(c, &req, 4<<10); err != nil {
			failBind(c, err)
			return
		}
		policy, available := loadRuntimePolicy(c, svc)
		if !available || !enforceRateLimit(c, "agent-recovery:"+user.ID, policy.Request.TaskCreatePerMinute, time.Minute) {
			return
		}
		result, err := svc.RecoverCloudAgentRun(c.Request.Context(), user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))
}
