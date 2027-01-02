package handler

import (
	"yingce/backend/internal/model"
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func registerDramaPreflight(r *gin.RouterGroup, svc *service.Service) {
	r.POST("/dramas/:id/preflight", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.DramaPreflightRequest
		if err := decodeStrictJSON(c, &req, 4<<10); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.DramaPreflight(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))
	r.POST("/dramas/:id/preflight/review", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.ReviewDramaPreflightRequest
		if err := decodeStrictJSON(c, &req, 4<<10); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.ReviewDramaPreflight(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))
	r.GET("/dramas/:id/dependencies", dramaRoute(svc, 0, func(c *gin.Context, userID string) (any, error) {
		return svc.DramaDependencies(userID, c.Param("id"), c.Query("episodeId"), c.Query("segmentId"))
	}))
}
