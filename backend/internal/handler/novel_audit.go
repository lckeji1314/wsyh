package handler

import (
	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func RegisterNovelAuditRoutes(r *gin.RouterGroup, svc *service.Service) {
	const chapter = "/novels/:id/chapters/:chapterId/audit"
	const report = "/novels/:id/audit/reports/:reportId"
	r.GET(chapter, novelReferenceRead(svc, func(userID string, c *gin.Context) (any, error) {
		return svc.NovelAuditReports(userID, c.Param("id"), c.Param("chapterId"))
	}))
	r.POST(chapter+"/preview", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.GenerateNovelAuditRequest) (any, error) {
		return svc.PreviewNovelAudit(userID, c.Param("id"), c.Param("chapterId"), req)
	}))
	r.POST(chapter+"/generate", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.GenerateNovelAuditRequest) (any, error) {
		return svc.GenerateNovelAudit(userID, c.Param("id"), c.Param("chapterId"), req)
	}))
	r.GET(report, novelReferenceRead(svc, func(userID string, c *gin.Context) (any, error) {
		return svc.NovelAuditReport(userID, c.Param("id"), c.Param("reportId"))
	}))
	r.PUT(report+"/issues/:issueId", novelPlanningJSON(svc, func(userID string, c *gin.Context, req service.UpdateNovelAuditIssueRequest) (any, error) {
		return svc.UpdateNovelAuditIssue(userID, c.Param("id"), c.Param("reportId"), c.Param("issueId"), req)
	}))
	r.POST(report+"/reprocess", novelPlanningJSON(svc, func(userID string, c *gin.Context, _ struct{}) (any, error) {
		return svc.ReprocessNovelAudit(userID, c.Param("id"), c.Param("reportId"))
	}))
}
