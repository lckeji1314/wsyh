package handler

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func RegisterRemakeMediaRoutes(api *gin.RouterGroup, svc *service.Service) {
	api.POST("/remake/media/frames", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var req service.RemakeFrameSelectionRequest
		if err := decodeStrictJSON(c, &req, 4096); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.SelectRemakeFrames(c.Request.Context(), user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "no-store")
		ok(c, result)
	})
	api.POST("/remake/media", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		mode := "professional"
		input := struct {
			ResourceID         string  `json:"resourceId"`
			ExtractAudio       bool    `json:"extractAudio"`
			AnalysisMode       *string `json:"analysisMode"`
			RenderedResourceID string  `json:"renderedResourceId"`
		}{AnalysisMode: &mode}
		if err = decodeStrictJSON(c, &input, 4096); err != nil {
			failBind(c, err)
			return
		}
		if input.AnalysisMode == nil {
			mode = ""
		}
		job, err := svc.AnalyzeRemakeMediaMode(user.ID, input.ResourceID, input.ExtractAudio, mode, input.RenderedResourceID)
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
