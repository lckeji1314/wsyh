package handler

import (
	"github.com/gin-gonic/gin"
	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerEcommerceDeliveryRoutes(r *gin.RouterGroup, svc *service.Service) {
	const path = "/ecommerce/projects/:id/deliverables"
	r.GET(path, withUser(svc, func(c *gin.Context, user *model.User) {
		items, err := svc.EcommerceDeliverables(user.ID, c.Param("id"), c.Query("before"))
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, items)
	}))
	r.POST(path, withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.SaveEcommerceDeliverableRequest
		if err := decodeStrictJSON(c, &req, 128<<10); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.SaveEcommerceDeliverable(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))
	r.POST(path+"/verify", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.VerifyEcommerceDeliveryRequest
		if err := decodeStrictJSON(c, &req, 1<<20); err != nil {
			failBind(c, err)
			return
		}
		if err := svc.VerifyEcommerceDeliverySelection(user.ID, c.Param("id"), req); err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, gin.H{"valid": true})
	}))
	r.POST(path+"/adopt", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.AdoptEcommerceDeliverableRequest
		if err := decodeStrictJSON(c, &req, 4<<10); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.AdoptEcommerceDeliverable(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))
}
