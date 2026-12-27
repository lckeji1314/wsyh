package handler

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func RegisterRemakeMediaRoutes(api *gin.RouterGroup, svc *service.Service) {
	api.POST("/remake/media", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var input struct {
			ResourceID   string `json:"resourceId"`
			ExtractAudio bool   `json:"extractAudio"`
		}
		if err = decodeStrictJSON(c, &input, 4096); err != nil {
			failBind(c, err)
			return
		}
		job, err := svc.AnalyzeRemakeMedia(user.ID, input.ResourceID, input.ExtractAudio)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, job)
	})
	status := func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		job, err := svc.RemakeMediaStatus(user.ID, c.Param("id"), c.Request.Method == http.MethodDelete)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, job)
	}
	api.GET("/remake/media/:id", status)
	api.DELETE("/remake/media/:id", status)
}
