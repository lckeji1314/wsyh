package handler

import (
	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func registerNovelWorkflowRoutes(r *gin.RouterGroup, svc *service.Service) {
	routes := r.Group("/novels/:id/workflows")
	routes.Use(func(c *gin.Context) { c.Header("Cache-Control", "no-store") })
	routes.GET("", novelReferenceRead(svc, func(userID string, c *gin.Context) (any, error) {
		return svc.NovelWorkflows(userID, c.Param("id"))
	}))
	routes.GET("/:workflowId", novelReferenceRead(svc, func(userID string, c *gin.Context) (any, error) {
		return svc.NovelWorkflow(userID, c.Param("id"), c.Param("workflowId"))
	}))
	routes.POST("/preview", novelStrictJSON(svc, func(userID string, c *gin.Context, req service.NovelWorkflowRequest) (any, error) {
		return svc.PreviewNovelWorkflow(userID, c.Param("id"), req)
	}))
	routes.POST("", novelStrictJSON(svc, func(userID string, c *gin.Context, req service.NovelWorkflowRequest) (any, error) {
		return svc.StartNovelWorkflow(userID, c.Param("id"), req)
	}))
	routes.POST("/:workflowId/preview", novelStrictJSON(svc, func(userID string, c *gin.Context, req service.NovelWorkflowControlRequest) (any, error) {
		return svc.PreviewNovelWorkflowControl(userID, c.Param("id"), c.Param("workflowId"), req)
	}))
	routes.POST("/:workflowId/control", novelStrictJSON(svc, func(userID string, c *gin.Context, req service.NovelWorkflowControlRequest) (any, error) {
		return svc.ControlNovelWorkflow(userID, c.Param("id"), c.Param("workflowId"), req)
	}))
}
