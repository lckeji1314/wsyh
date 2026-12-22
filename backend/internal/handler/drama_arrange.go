package handler

import (
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func registerDramaArrangeRoutes(r *gin.RouterGroup, svc *service.Service) {
	r.POST("/dramas/:id/episodes/:episodeId/arrange", dramaRoute(svc, 1<<20, func(c *gin.Context, userID string) (any, error) {
		var req service.DramaArrangeRequest
		if err := bindDramaJSON(c, &req); err != nil {
			return nil, err
		}
		return svc.ArrangeDramaShots(userID, c.Param("id"), c.Param("episodeId"), req)
	}))
}
