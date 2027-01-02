package handler

import (
	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func RegisterRemakeProductRoutes(api *gin.RouterGroup, svc *service.Service) {
	api.POST("/remake/product-evidence", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var req service.RemakeProductRequest
		if err = decodeStrictJSON(c, &req, 64<<10); err != nil {
			failBind(c, err)
			return
		}
		evidence, err := svc.RemakeProductEvidence(c.Request.Context(), user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "no-store")
		ok(c, evidence)
	})
}
