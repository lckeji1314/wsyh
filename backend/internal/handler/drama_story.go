package handler

import (
	"yingce/backend/internal/model"
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func registerDramaStory(r *gin.RouterGroup, svc *service.Service) {
	const path = "/dramas/:id/facts"
	r.GET(path, dramaRoute(svc, 0, func(c *gin.Context, userID string) (any, error) {
		return svc.DramaStoryFacts(userID, c.Param("id"), c.Query("episodeId"))
	}))
	r.GET(path+"/:factId/history", dramaRoute(svc, 0, func(c *gin.Context, userID string) (any, error) {
		return svc.DramaStoryHistory(userID, c.Param("id"), c.Param("factId"))
	}))
	write := withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.DramaStoryFactRequest
		if err := decodeStrictJSON(c, &req, 16<<10); err != nil {
			failBind(c, err)
			return
		}
		fact, err := svc.WriteDramaStoryFact(user.ID, c.Param("id"), c.Param("factId"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, fact)
	})
	r.POST(path, write)
	r.PATCH(path+"/:factId", write)
}
