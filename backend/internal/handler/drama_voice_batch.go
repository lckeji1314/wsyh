package handler

import (
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func registerDramaVoiceBatch(r *gin.RouterGroup, svc *service.Service) {
	group := r.Group("/dramas/:id/voice-batches")
	group.GET("", dramaRoute(svc, 0, func(c *gin.Context, uid string) (any, error) {
		return svc.DramaVoiceBatchList(uid, c.Param("id"), c.Query("episodeId"))
	}))
	group.POST("/estimate", dramaVoiceWrite(svc, 4<<20, func(c *gin.Context, uid string, req service.DramaVoiceBatchRequest) (any, error) {
		return svc.EstimateDramaVoiceBatch(uid, c.Param("id"), req)
	}))
	group.POST("", dramaVoiceWrite(svc, 4<<20, func(c *gin.Context, uid string, req service.DramaVoiceBatchRequest) (any, error) {
		return svc.CreateDramaVoiceBatch(uid, c.Param("id"), req)
	}))
	group.POST("/:batchId/cancel", dramaVoiceWrite(svc, 1024, func(c *gin.Context, uid string, _ struct{}) (any, error) {
		return svc.CancelDramaVoiceBatch(uid, c.Param("id"), c.Param("batchId"))
	}))
	group.POST("/:batchId/adopt", dramaVoiceWrite(svc, 4096, func(c *gin.Context, uid string, req service.DramaVoiceAdoption) (any, error) {
		return svc.AdoptDramaVoiceLine(uid, c.Param("id"), c.Param("batchId"), req)
	}))
}

func dramaVoiceWrite[T any](svc *service.Service, limit int64, write func(*gin.Context, string, T) (any, error)) gin.HandlerFunc {
	return func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var req T
		if err := decodeStrictJSON(c, &req, limit); err != nil {
			failBind(c, err)
			return
		}
		data, err := write(c, user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, data)
	}
}
