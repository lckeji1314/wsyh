package handler

import (
	"net/http"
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
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, (2<<20)+4096)
		var input service.CreativeRecordInput
		if err := c.ShouldBindJSON(&input); err != nil {
			fail(c, http.StatusBadRequest, nil)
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
			fail(c, http.StatusBadRequest, nil)
			return
		}
		if err := svc.DeleteCreativeRecord(user.ID, c.Param("id"), version); err != nil {
			failService(c, err)
			return
		}
		ok(c, nil)
	})
}
