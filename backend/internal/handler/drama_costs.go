package handler

import (
	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func registerDramaCosts(r *gin.RouterGroup, svc *service.Service) {
	r.GET("/dramas/:id/costs", dramaRoute(svc, 0, func(c *gin.Context, userID string) (any, error) {
		return svc.DramaCosts(userID, c.Param("id"))
	}))
	r.POST("/dramas/:id/costs/accept", dramaRoute(svc, 4<<10, func(c *gin.Context, userID string) (any, error) {
		var input struct {
			QuoteRevision string `json:"quoteRevision"`
		}
		if err := bindDramaJSON(c, &input); err != nil {
			return nil, err
		}
		return svc.AcceptDramaPrice(userID, c.Param("id"), input.QuoteRevision)
	}))
}
