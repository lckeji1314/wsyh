package handler

import (
	"github.com/gin-gonic/gin"

	"yingce/backend/internal/service"
)

func registerDramaRetakes(r *gin.RouterGroup, svc *service.Service) {
	const path = "/dramas/:id/retakes"
	r.GET(path, dramaRoute(svc, 0, func(c *gin.Context, userID string) (any, error) {
		return svc.ListDramaRetakes(userID, c.Param("id"), c.Query("segmentId"))
	}))
	r.POST(path+"/estimate", dramaRoute(svc, 48<<10, func(c *gin.Context, userID string) (any, error) {
		var req service.DramaRetakeDraft
		if err := decodeStrictJSON(c, &req, 48<<10); err != nil {
			return nil, service.BadAuthRequest("补拍估价请求格式错误")
		}
		return svc.EstimateDramaRetake(userID, c.Param("id"), req)
	}))
	r.POST(path, dramaRoute(svc, 48<<10, func(c *gin.Context, userID string) (any, error) {
		var req service.CreateDramaRetakeRequest
		if err := decodeStrictJSON(c, &req, 48<<10); err != nil {
			return nil, service.BadAuthRequest("补拍请求格式错误")
		}
		return svc.CreateDramaRetake(userID, c.Param("id"), req)
	}))
	r.POST(path+"/:retakeId/adopt", dramaRoute(svc, 4<<10, func(c *gin.Context, userID string) (any, error) {
		var req service.AdoptDramaRetakeRequest
		if err := decodeStrictJSON(c, &req, 4<<10); err != nil {
			return nil, service.BadAuthRequest("补拍采用请求格式错误")
		}
		return svc.AdoptDramaRetake(userID, c.Param("id"), c.Param("retakeId"), req)
	}))
}
