package handler

import (
	"github.com/gin-gonic/gin"
	"net/http"
	"yingce/backend/internal/service"
)

func novelReferenceRead(svc *service.Service, action func(string, *gin.Context) (any, error)) gin.HandlerFunc {
	return func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := action(user.ID, c)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}
}
func registerNovelReferenceRoutes(r *gin.RouterGroup, svc *service.Service) {
	const base = "/novels/:id/references"
	r.GET(base, novelReferenceRead(svc, func(userID string, c *gin.Context) (any, error) { return svc.NovelReferences(userID, c.Param("id")) }))
	r.GET(base+"/books/:bookId", novelReferenceRead(svc, func(userID string, c *gin.Context) (any, error) {
		return svc.NovelReferenceBook(userID, c.Param("id"), c.Param("bookId"))
	}))
	r.GET(base+"/books/:bookId/chapters/:chapterId", novelReferenceRead(svc, func(userID string, c *gin.Context) (any, error) {
		return svc.NovelReferenceChapter(userID, c.Param("id"), c.Param("bookId"), c.Param("chapterId"))
	}))
	r.GET(base+"/entries/:entryId", novelReferenceRead(svc, func(userID string, c *gin.Context) (any, error) {
		return svc.NovelReferenceEntry(userID, c.Param("id"), c.Param("entryId"))
	}))
	r.POST(base+"/books", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<20)
		var req service.ImportNovelReferenceRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		result, err := svc.ImportNovelReference(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	r.POST(base+"/books/:bookId/preview", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.AnalyzeNovelReferenceRequest) (any, error) {
		return svc.PreviewNovelReferenceAnalysis(userID, c.Param("id"), c.Param("bookId"), req)
	}))
	r.POST(base+"/books/:bookId/analyze", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.AnalyzeNovelReferenceRequest) (any, error) {
		return svc.AnalyzeNovelReference(userID, c.Param("id"), c.Param("bookId"), req)
	}))
	r.PUT(base+"/entries/:entryId", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.SaveNovelReferenceEntryRequest) (any, error) {
		return svc.SaveNovelReferenceEntry(userID, c.Param("id"), c.Param("entryId"), req)
	}))
	r.POST(base+"/entries/:entryId/review", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.NovelRevisionRequest) (any, error) {
		return svc.ReviewNovelReferenceEntry(userID, c.Param("id"), c.Param("entryId"), req)
	}))
	r.POST(base+"/runs/:runId/reprocess", novelPlanningJSON(svc, func(userID string, c *gin.Context, _ struct{}) (any, error) {
		return svc.ReprocessNovelReferenceRun(userID, c.Param("id"), c.Param("runId"))
	}))
	r.POST(base+"/runs/:runId/cancel", novelPlanningJSON(svc, func(userID string, c *gin.Context, _ struct{}) (any, error) {
		return svc.CancelNovelReferenceRun(c.Request.Context(), userID, c.Param("id"), c.Param("runId"))
	}))
}
