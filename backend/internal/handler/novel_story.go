package handler

import (
	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func RegisterNovelStoryRoutes(r *gin.RouterGroup, svc *service.Service) {
	const base = "/novels/:id/story"
	r.GET(base, novelReferenceRead(svc, func(userID string, c *gin.Context) (any, error) { return svc.NovelStory(userID, c.Param("id")) }))
	r.GET(base+"/analyses/:analysisId", novelReferenceRead(svc, func(userID string, c *gin.Context) (any, error) {
		return svc.NovelStoryAnalysis(userID, c.Param("id"), c.Param("analysisId"))
	}))
	r.POST("/novels/:id/chapters/:chapterId/story/preview", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.GenerateNovelStoryRequest) (any, error) {
		return svc.PreviewNovelStoryAnalysis(userID, c.Param("id"), c.Param("chapterId"), req)
	}))
	r.POST("/novels/:id/chapters/:chapterId/story/generate", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.GenerateNovelStoryRequest) (any, error) {
		return svc.GenerateNovelStoryAnalysis(userID, c.Param("id"), c.Param("chapterId"), req)
	}))
	r.PUT(base+"/analyses/:analysisId", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.SaveNovelStoryAnalysisRequest) (any, error) {
		return svc.SaveNovelStoryAnalysis(userID, c.Param("id"), c.Param("analysisId"), req)
	}))
	r.POST(base+"/analyses/:analysisId/review", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.NovelRevisionRequest) (any, error) {
		return svc.ReviewNovelStoryAnalysis(userID, c.Param("id"), c.Param("analysisId"), req)
	}))
	r.POST(base+"/analyses/:analysisId/reprocess", novelPlanningJSON(svc, func(userID string, c *gin.Context, _ struct{}) (any, error) {
		return svc.ReprocessNovelStoryAnalysis(userID, c.Param("id"), c.Param("analysisId"))
	}))
}
