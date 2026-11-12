package handler

import (
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func registerEcommerceVideoRoutes(r *gin.RouterGroup, svc *service.Service) {
	r.POST("/ecommerce/video/quote", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var req service.EcommerceVideoRequest
		if err := decodeWorkbenchJSON(c, &req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		quote, err := svc.QuoteEcommerceVideo(user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"quote": quote})
	})
	r.POST("/ecommerce/video/runs", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		policy, available := loadRuntimePolicy(c, svc)
		if !available || !enforceRateLimit(c, "tasks:"+user.ID, policy.Request.TaskCreatePerMinute, time.Minute) {
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var req service.EcommerceVideoCreateRequest
		if err := decodeWorkbenchJSON(c, &req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		run, err := svc.CreateEcommerceVideoRun(user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"run": run})
	})
	r.GET("/ecommerce/video/runs", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		limit, err := parsePositiveQueryInt(c.Query("limit"), 50)
		if err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		runs, err := svc.EcommerceVideoRuns(user.ID, c.Query("projectId"), c.Query("before"), limit)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"runs": runs})
	})
	r.GET("/ecommerce/video/runs/:id", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		run, err := svc.EcommerceVideoRun(user.ID, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"run": run})
	})
	for _, action := range []string{"retry", "stop"} {
		r.POST("/ecommerce/video/runs/:id/"+action, func(c *gin.Context) {
			user, err := currentUser(c, svc)
			if err != nil {
				failService(c, err)
				return
			}
			var run *service.EcommerceVideoRunView
			if action == "retry" {
				run, err = svc.RetryEcommerceVideoRun(user.ID, c.Param("id"))
			} else {
				run, err = svc.StopEcommerceVideoRun(user.ID, c.Param("id"))
			}
			if err != nil {
				failService(c, err)
				return
			}
			ok(c, gin.H{"run": run})
		})
	}
}
