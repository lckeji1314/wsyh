package handler

import (
	"time"

	"github.com/gin-gonic/gin"

	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerEcommerceTranslationAdmissionRoutes(r *gin.RouterGroup, svc *service.Service) {
	r.POST("/ecommerce/translations/:id/quote", withUser(svc, func(c *gin.Context, user *model.User) {
		policy, ready := loadRuntimePolicy(c, svc)
		if !ready || !enforceRateLimit(c, "ecommerce-translation-quote:"+user.ID, policy.Request.TaskCreatePerMinute, time.Minute) {
			return
		}
		var req service.EcommerceTranslationQuoteRequest
		if err := decodeStrictJSON(c, &req, 2<<20); err != nil {
			failBind(c, err)
			return
		}
		quote, err := svc.QuoteEcommerceTranslation(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, quote)
	}))
	r.POST("/ecommerce/translations/:id/submit", withUser(svc, func(c *gin.Context, user *model.User) {
		policy, ready := loadRuntimePolicy(c, svc)
		if !ready || !enforceRateLimit(c, "tasks:"+user.ID, policy.Request.TaskCreatePerMinute, time.Minute) {
			return
		}
		var req service.EcommerceTranslationSubmitRequest
		if err := decodeStrictJSON(c, &req, 2<<20); err != nil {
			failBind(c, err)
			return
		}
		req.Request.TraceID, req.Request.RequestID = TraceID(c), RequestID(c)
		task, err := svc.SubmitEcommerceTranslation(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"task": task})
	}))
}
