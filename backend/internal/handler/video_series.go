package handler

import (
	"errors"

	"yingce/backend/internal/model"
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func RegisterVideoSeriesRoutes(api *gin.RouterGroup, svc *service.Service) {
	series := api.Group("/video-series")
	series.GET("", withUser(svc, func(c *gin.Context, user *model.User) {
		page, err := parsePositiveQueryInt(c.Query("page"), 1)
		if err != nil {
			failBind(c, err)
			return
		}
		items, err := svc.ListVideoSeries(user.ID, c.Query("source"), c.Query("projectId"), page)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, items)
	}))
	series.GET("/:id", withUser(svc, func(c *gin.Context, user *model.User) {
		view, err := svc.GetVideoSeries(user.ID, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, view)
	}))
	series.POST("/quote", withUser(svc, func(c *gin.Context, user *model.User) {
		var plan service.VideoSeriesPlan
		if err := decodeStrictJSON(c, &plan, 2<<20); err != nil {
			failBind(c, err)
			return
		}
		view, err := svc.QuoteVideoSeries(user.ID, plan)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, view)
	}))
	series.POST("/:id/:action", withUser(svc, func(c *gin.Context, user *model.User) {
		action := c.Param("action")
		if action != "start" && action != "pause" && action != "requote" {
			failBind(c, errors.New("不支持的长视频操作"))
			return
		}
		var input struct {
			Version int64 `json:"version"`
		}
		if err := decodeStrictJSON(c, &input, 4<<10); err != nil {
			failBind(c, err)
			return
		}
		if input.Version < 1 {
			failBind(c, errors.New("缺少有效的长视频版本号"))
			return
		}
		view, err := svc.ControlVideoSeries(user.ID, c.Param("id"), action, input.Version)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, view)
	}))
}
