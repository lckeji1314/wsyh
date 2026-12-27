package handler

import (
	"strconv"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func RegisterCreativeLibraryRoutes(api *gin.RouterGroup, svc *service.Service) {
	library := api.Group("/creative-library")
	list := func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.ListCreativeRecords(user.ID, c.Query("kind"), c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}
	save := func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var input service.CreativeRecordInput
		if err := decodeStrictJSON(c, &input, (2<<20)+4096); err != nil {
			failBind(c, err)
			return
		}
		record, err := svc.SaveCreativeRecord(user.ID, c.Param("id"), input)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, record)
	}
	library.GET("", list)
	library.GET("/:id/versions", list)
	library.POST("", save)
	library.PUT("/:id", save)
	library.DELETE("/:id", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		version, err := strconv.ParseInt(c.Query("version"), 10, 64)
		if err != nil {
			failBind(c, err)
			return
		}
		if err := svc.DeleteCreativeRecord(user.ID, c.Param("id"), version); err != nil {
			failService(c, err)
			return
		}
		ok(c, nil)
	})
}
