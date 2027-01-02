package handler

import (
	"time"

	"github.com/gin-gonic/gin"

	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerEcommercePlanningAdmissionRoutes(r *gin.RouterGroup, svc *service.Service) {
	r.POST("/ecommerce/planning/quote", withUser(svc, func(c *gin.Context, user *model.User) {
		policy, okPolicy := loadRuntimePolicy(c, svc)
		if !okPolicy || !enforceRateLimit(c, "ecommerce-planning-quote:"+user.ID, policy.Request.TaskCreatePerMinute, time.Minute) {
			return
		}
		var req service.EcommercePlanningQuoteRequest
		if err := decodeStrictJSON(c, &req, 2<<20); err != nil {
			failBind(c, err)
			return
		}
		quote, err := svc.QuoteEcommercePlanning(user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, quote)
	}))
	r.POST("/ecommerce/planning/tasks", withUser(svc, func(c *gin.Context, user *model.User) {
		policy, okPolicy := loadRuntimePolicy(c, svc)
		if !okPolicy || !enforceRateLimit(c, "tasks:"+user.ID, policy.Request.TaskCreatePerMinute, time.Minute) {
			return
		}
		var req service.EcommercePlanningSubmitRequest
		if err := decodeStrictJSON(c, &req, 2<<20); err != nil {
			failBind(c, err)
			return
		}
		req.Request.TraceID, req.Request.RequestID = TraceID(c), RequestID(c)
		task, err := svc.SubmitEcommercePlanning(user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, task)
	}))
}
