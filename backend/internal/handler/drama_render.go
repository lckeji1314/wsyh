package handler

import (
	"github.com/gin-gonic/gin"

	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerDramaRender(r *gin.RouterGroup, svc *service.Service) {
	const route = "/dramas/:id/episodes/:episodeId/render"
	r.GET(route, dramaRoute(svc, 0, func(c *gin.Context, userID string) (any, error) {
		return svc.DramaRender(userID, c.Param("id"), c.Param("episodeId"))
	}))
	r.POST(route, withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.DramaRenderRequest
		if err := decodeStrictJSON(c, &req, 4096); err != nil {
			failBind(c, err)
			return
		}
		view, err := svc.ChangeDramaRender(user.ID, c.Param("id"), c.Param("episodeId"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, view)
	}))
}
