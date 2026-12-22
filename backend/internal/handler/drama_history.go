package handler

import (
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func registerDramaHistoryRoutes(r *gin.RouterGroup, svc *service.Service) {
	const path = "/dramas/:id/episodes/:episodeId/history"
	r.GET(path, dramaRoute(svc, 0, func(c *gin.Context, userID string) (any, error) {
		return svc.DramaHistory(userID, c.Param("id"), c.Param("episodeId"), c.Query("chapterId"))
	}))
	r.GET(path+"/:versionId", dramaRoute(svc, 0, func(c *gin.Context, userID string) (any, error) {
		return svc.DramaHistoryDetail(userID, c.Param("id"), c.Param("episodeId"), c.Query("chapterId"), c.Param("versionId"))
	}))
	write := dramaRoute(svc, 4<<10, func(c *gin.Context, userID string) (any, error) {
		var req service.DramaHistoryRequest
		if err := bindDramaJSON(c, &req); err != nil {
			return nil, err
		}
		return svc.WriteDramaHistory(userID, c.Param("id"), c.Param("episodeId"), c.Param("versionId"), req)
	})
	r.POST(path, write)
	r.POST(path+"/:versionId/restore", write)
}
