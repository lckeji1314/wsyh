package handler

import (
	"github.com/gin-gonic/gin"
	"time"
	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerEcommerceQueueRoutes(r *gin.RouterGroup, svc *service.Service) {
	group := r.Group("/ecommerce/queues", func(c *gin.Context) { c.Header("Cache-Control", "private, no-store") })
	group.GET("", withUser(svc, func(c *gin.Context, user *model.User) {
		rows, err := svc.EcommerceQueues(user.ID, c.Query("kind"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"queues": rows})
	}))
	group.GET("/:id", withUser(svc, func(c *gin.Context, user *model.User) {
		row, err := svc.EcommerceQueue(user.ID, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"queue": row})
	}))
	group.POST("/planning-target", withUser(svc, func(c *gin.Context, user *model.User) {
		policy, available := loadRuntimePolicy(c, svc)
		if !available || !enforceRateLimit(c, "ecommerce-target:"+user.ID, policy.Request.TaskCreatePerMinute, time.Minute) {
			return
		}
		var req service.EcommercePlanningTargetRequest
		if err := decodeStrictJSON(c, &req, 2<<20); err != nil {
			failBind(c, err)
			return
		}
		target, err := svc.ClaimEcommercePlanningTarget(user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, target)
	}))
	group.POST("", withUser(svc, func(c *gin.Context, user *model.User) {
		policy, available := loadRuntimePolicy(c, svc)
		if !available || !enforceRateLimit(c, "ecommerce-queue:"+user.ID, policy.Request.TaskCreatePerMinute, time.Minute) {
			return
		}
		var req service.EcommerceQueueRequest
		if err := decodeStrictJSON(c, &req, 16<<20); err != nil {
			failBind(c, err)
			return
		}
		row, err := svc.CreateEcommerceQueue(user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"queue": row})
	}))
	group.POST("/:id/control", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.EcommerceQueueControlRequest
		if err := decodeStrictJSON(c, &req, 4<<10); err != nil {
			failBind(c, err)
			return
		}
		row, err := svc.ControlEcommerceQueue(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"queue": row})
	}))
}
