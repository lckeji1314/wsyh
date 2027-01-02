package handler

import (
	"time"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerEcommerceVideoQualityRoutes(r *gin.RouterGroup, svc *service.Service) {
	type endpoint func(string, string, service.EcommerceVideoQualityRequest) (*service.EcommerceVideoQualityView, error)
	for action, run := range map[string]endpoint{
		"status":   svc.EcommerceVideoQualityStatus,
		"quote":    svc.QuoteEcommerceVideoQuality,
		"submit":   svc.SubmitEcommerceVideoQuality,
		"decision": svc.DecideEcommerceVideoQuality,
	} {
		r.POST("/ecommerce/projects/:id/video-quality/"+action, withUser(svc, func(c *gin.Context, user *model.User) {
			if action == "submit" || action == "quote" {
				policy, available := loadRuntimePolicy(c, svc)
				scope := "tasks:"
				if action == "quote" {
					scope = "ecommerce-video-quote:"
				}
				if !available || !enforceRateLimit(c, scope+user.ID, policy.Request.TaskCreatePerMinute, time.Minute) {
					return
				}
			}
			var req service.EcommerceVideoQualityRequest
			if err := decodeStrictJSON(c, &req, 1<<20); err != nil {
				failBind(c, err)
				return
			}
			view, err := run(user.ID, c.Param("id"), req)
			if err != nil {
				failService(c, err)
				return
			}
			c.Header("Cache-Control", "private, no-store")
			ok(c, view)
		}))
	}
}
