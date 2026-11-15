package handler

import (
	"github.com/gin-gonic/gin"
	"net/http"
	"yingce/backend/internal/service"
)

func novelPlanningJSON[T any](svc *service.Service, action func(string, *gin.Context, T) (any, error)) gin.HandlerFunc {
	return func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var req T
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		result, err := action(user.ID, c, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}
}

func registerNovelPlanningRoutes(r *gin.RouterGroup, svc *service.Service) {
	const base = "/novels/:id/planning"
	r.GET(base, func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.NovelPlanning(user.ID, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	r.GET(base+"/nodes/:nodeId", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.NovelPlanWorkspace(user.ID, c.Param("id"), c.Param("nodeId"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	r.POST(base+"/nodes", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.CreateNovelPlanNodeRequest) (any, error) {
		return svc.CreateNovelPlanNode(userID, c.Param("id"), req)
	}))
	r.PUT(base+"/nodes/:nodeId", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.SaveNovelPlanNodeRequest) (any, error) {
		return svc.SaveNovelPlanNode(userID, c.Param("id"), c.Param("nodeId"), req)
	}))
	r.POST(base+"/nodes/:nodeId/confirm", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.ConfirmNovelPlanNodeRequest) (any, error) {
		return svc.ConfirmNovelPlanNode(userID, c.Param("id"), c.Param("nodeId"), req)
	}))
	r.POST(base+"/nodes/:nodeId/apply-to-chapter", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.ApplyNovelPlanChapterRequest) (any, error) {
		return svc.ApplyNovelPlanToChapter(userID, c.Param("id"), c.Param("nodeId"), req)
	}))
	r.POST(base+"/nodes/:nodeId/preview", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.GenerateNovelPlanRequest) (any, error) {
		return svc.PreviewNovelPlan(userID, c.Param("id"), c.Param("nodeId"), req)
	}))
	r.POST(base+"/nodes/:nodeId/generate", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.GenerateNovelPlanRequest) (any, error) {
		return svc.GenerateNovelPlan(userID, c.Param("id"), c.Param("nodeId"), req)
	}))
	r.POST(base+"/nodes/:nodeId/batches/preview", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.GenerateNovelPlanBatchRequest) (any, error) {
		return svc.PreviewNovelPlanBatch(userID, c.Param("id"), c.Param("nodeId"), req)
	}))
	r.POST(base+"/nodes/:nodeId/batches", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.GenerateNovelPlanBatchRequest) (any, error) {
		return svc.GenerateNovelPlanBatch(userID, c.Param("id"), c.Param("nodeId"), req)
	}))
	r.PUT(base+"/nodes/:nodeId/candidates/:candidateId", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.SaveNovelPlanCandidateRequest) (any, error) {
		return svc.SaveNovelPlanCandidate(userID, c.Param("id"), c.Param("nodeId"), c.Param("candidateId"), req)
	}))
	r.POST(base+"/nodes/:nodeId/candidates/:candidateId/adopt", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.AdoptNovelPlanCandidateRequest) (any, error) {
		return svc.AdoptNovelPlanCandidate(userID, c.Param("id"), c.Param("nodeId"), c.Param("candidateId"), req)
	}))
	r.POST(base+"/nodes/:nodeId/candidates/:candidateId/discard", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.NovelRevisionRequest) (any, error) {
		return svc.DiscardNovelPlanCandidate(userID, c.Param("id"), c.Param("nodeId"), c.Param("candidateId"), req)
	}))
	r.POST(base+"/nodes/:nodeId/versions/:versionId/restore", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.NovelRevisionRequest) (any, error) {
		return svc.RestoreNovelPlanVersion(userID, c.Param("id"), c.Param("nodeId"), c.Param("versionId"), req)
	}))
}
