package handler

import (
	"github.com/gin-gonic/gin"
	"net/http"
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
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 4096)
		if err = c.ShouldBindJSON(&input); err != nil {
			fail(c, http.StatusBadRequest, err)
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
