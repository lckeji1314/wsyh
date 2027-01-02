package handler

import (
	"github.com/gin-gonic/gin"
	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerEcommerceQualityRoutes(r *gin.RouterGroup, svc *service.Service) {
	type endpoint func(string, string, service.EcommerceQualityRequest) (*service.EcommerceQualityView, error)
	for action, run := range map[string]endpoint{
		"status": svc.EcommerceQualityStatus, "quote": svc.QuoteEcommerceQuality,
		"submit": svc.SubmitEcommerceQuality, "decision": svc.DecideEcommerceQuality,
	} {
		r.POST("/ecommerce/projects/:id/quality/"+action, withUser(svc, func(c *gin.Context, user *model.User) {
			var request service.EcommerceQualityRequest
			if err := decodeStrictJSON(c, &request, 16<<10); err != nil {
				failBind(c, err)
				return
			}
			data, err := run(user.ID, c.Param("id"), request)
			if err != nil {
				failService(c, err)
				return
			}
			c.Header("Cache-Control", "private, no-store")
			ok(c, data)
		}))
	}
}
