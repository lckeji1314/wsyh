package handler

import (
	"github.com/gin-gonic/gin"
	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerEcommerceTranslationOCR(r *gin.RouterGroup, svc *service.Service) {
	r.POST("/ecommerce/translations/ocr", withUser(svc, func(c *gin.Context, user *model.User) {
		var req struct {
			ResourceID string `json:"resourceId"`
		}
		if err := decodeStrictJSON(c, &req, 4<<10); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.EcommerceTranslationOCR(c.Request.Context(), user.ID, req.ResourceID)
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, result)
	}))
}
