package handler

import (
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func RegisterDirectUploadRoutes(r *gin.RouterGroup, svc *service.Service) {
	group := r.Group("/resources/direct-uploads")
	group.Use(func(c *gin.Context) { c.Header("Cache-Control", "no-store"); c.Next() })
	group.POST("", func(c *gin.Context) {
		owner, err := currentContentKey(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		policy, available := loadRuntimePolicy(c, svc)
		if !available || !enforceRateLimit(c, "resources-upload:"+owner, policy.Request.ResourceUploadPerMinute, time.Minute) {
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
		var input service.DirectUploadInput
		if err := c.ShouldBindJSON(&input); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		result, err := svc.BeginDirectUpload(owner, input, c.GetHeader("X-Idempotency-Key"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	group.GET("/:id", func(c *gin.Context) {
		owner, err := currentContentKey(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.DirectUploadStatus(owner, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	group.POST("/:id/complete", func(c *gin.Context) {
		owner, err := currentContentKey(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.CompleteDirectUpload(c.Request.Context(), owner, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"resource": result})
	})
	group.POST("/:id/fallback", func(c *gin.Context) {
		owner, err := currentContentKey(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.FallbackDirectUpload(owner, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	group.DELETE("/:id", func(c *gin.Context) {
		owner, err := currentContentKey(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		if err := svc.CancelDirectUpload(owner, c.Param("id")); err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{})
	})
}
