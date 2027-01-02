package handler

import (
	"github.com/gin-gonic/gin"

	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerDramaPriority(r *gin.RouterGroup, svc *service.Service) {
	r.GET("/dramas/:id/jobs/:jobId/priority", dramaRoute(svc, 0, func(c *gin.Context, userID string) (any, error) {
		return svc.DramaJobPriority(userID, c.Param("id"), c.Param("jobId"))
	}))
	r.PATCH("/dramas/:id/jobs/priority", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.DramaPriorityRequest
		if err := decodeStrictJSON(c, &req, 32<<10); err != nil {
			failBind(c, err)
			return
		}
		count, err := svc.SetDramaJobPriority(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"count": count})
	}))
}
