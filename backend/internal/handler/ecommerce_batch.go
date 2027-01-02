package handler

import (
	"time"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerEcommerceBatchRoutes(r *gin.RouterGroup, svc *service.Service) {
	batches := r.Group("/ecommerce/batches", func(c *gin.Context) {
		c.Header("Cache-Control", "private, no-store")
	})
	batches.GET("", withUser(svc, func(c *gin.Context, user *model.User) {
		rows, err := svc.EcommerceBatches(user.ID)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"batches": rows})
	}))
	batches.GET("/:id", withUser(svc, func(c *gin.Context, user *model.User) {
		row, err := svc.EcommerceBatch(user.ID, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"batch": row})
	}))
	batches.POST("/quote", withUser(svc, func(c *gin.Context, user *model.User) {
		// 整批询价单独限频，实际派单再逐项占用任务创建额度。
		policy, available := loadRuntimePolicy(c, svc)
		if !available || !enforceRateLimit(c, "ecommerce-batch-quote:"+user.ID, policy.Request.TaskCreatePerMinute, time.Minute) {
			return
		}
		var req service.EcommerceBatchQuoteRequest
		if err := decodeStrictJSON(c, &req, 16<<20); err != nil {
			failBind(c, err)
			return
		}
		row, err := svc.QuoteEcommerceBatch(user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"batch": row})
	}))
	batches.POST("/:id/control", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.EcommerceBatchControlRequest
		if err := decodeStrictJSON(c, &req, 4<<10); err != nil {
			failBind(c, err)
			return
		}
		row, err := svc.ControlEcommerceBatch(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"batch": row})
	}))
}
