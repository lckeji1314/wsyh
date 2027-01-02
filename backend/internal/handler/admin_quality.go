package handler

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func adminQualityIssueFilter(c *gin.Context) service.AdminQualityIssueQuery {
	return service.AdminQualityIssueQuery{
		Source: c.Query("source"), Status: c.Query("status"), Severity: c.Query("severity"),
		ProjectID: c.Query("projectId"), Code: c.Query("code"),
	}
}

func RegisterAdminQualityRoutes(r *gin.RouterGroup, svc *service.Service) {
	group := r.Group("/admin/quality-issues", func(c *gin.Context) {
		c.Header("Cache-Control", "private, no-store")
	})
	group.GET("", withUser(svc, func(c *gin.Context, user *model.User) {
		query := adminQualityIssueFilter(c)
		page, pageSize, err := parsePaginationQuery(c, 20)
		if err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		query.Page, query.PageSize = page, pageSize
		list, err := svc.AdminQualityIssues(c.Request.Context(), user, query)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, list)
	}))
	group.GET("/summary", withUser(svc, func(c *gin.Context, user *model.User) {
		summary, err := svc.AdminQualityIssueSummary(c.Request.Context(), user, adminQualityIssueFilter(c))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, summary)
	}))
	group.GET("/:id", withUser(svc, func(c *gin.Context, user *model.User) {
		issue, err := svc.AdminQualityIssue(c.Request.Context(), user, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"issue": issue})
	}))
	for _, action := range []string{"ack", "fix", "verify", "dismiss"} {
		group.POST("/:id/"+action, withUser(svc, func(c *gin.Context, user *model.User) {
			var req service.AdminQualityIssueAction
			if err := decodeStrictJSON(c, &req, 4<<10); err != nil {
				failBind(c, err)
				return
			}
			issue, err := svc.AdminChangeQualityIssue(c.Request.Context(), user, c.Param("id"), action, req)
			if err != nil {
				failService(c, err)
				return
			}
			ok(c, gin.H{"issue": issue})
		}))
	}
}
