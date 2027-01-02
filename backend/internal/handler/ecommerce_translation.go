package handler

import (
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerEcommerceTranslationRoutes(r *gin.RouterGroup, svc *service.Service) {
	registerEcommerceTranslationOCR(r, svc)
	registerEcommerceTranslationAdmissionRoutes(r, svc)

	group := r.Group("/ecommerce/translations", func(c *gin.Context) { c.Header("Cache-Control", "private, no-store") })
	group.GET("", withUser(svc, func(c *gin.Context, user *model.User) {
		rows, err := svc.EcommerceTranslations(user.ID)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"batches": rows})
	}))
	group.GET("/:id", withUser(svc, func(c *gin.Context, user *model.User) {
		row, err := svc.EcommerceTranslation(user.ID, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"batch": row})
	}))
	group.POST("", withUser(svc, func(c *gin.Context, user *model.User) {
		policy, available := loadRuntimePolicy(c, svc)
		if !available || !enforceRateLimit(c, "ecommerce-translation:"+user.ID, policy.Request.TaskCreatePerMinute, time.Minute) {
			return
		}
		var req service.CreateEcommerceTranslationRequest
		if err := decodeStrictJSON(c, &req, 16<<20); err != nil {
			failBind(c, err)
			return
		}
		row, err := svc.CreateEcommerceTranslation(user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"batch": row})
	}))
	group.PUT("/:id", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.UpdateEcommerceTranslationRequest
		if err := decodeStrictJSON(c, &req, 16<<20); err != nil {
			failBind(c, err)
			return
		}
		row, err := svc.UpdateEcommerceTranslation(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"batch": row})
	}))
	group.DELETE("/:id", withUser(svc, func(c *gin.Context, user *model.User) {
		revision, err := strconv.ParseInt(c.Query("revision"), 10, 64)
		if err != nil {
			failBind(c, err)
			return
		}
		if err := svc.DeleteEcommerceTranslation(user.ID, c.Param("id"), revision); err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"deleted": true})
	}))
}
