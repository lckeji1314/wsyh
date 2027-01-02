package handler

import (
	"errors"

	"yingce/backend/internal/model"
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func RegisterVideoSeriesRoutes(api *gin.RouterGroup, svc *service.Service) {
	api.POST("/digital-human/audio/analyze", withUser(svc, func(c *gin.Context, user *model.User) {
		var input struct {
			ResourceID string `json:"resourceId"`
		}
		if err := decodeStrictJSON(c, &input, 4<<10); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.AnalyzeNarrationAudio(c.Request.Context(), user.ID, input.ResourceID)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))
	api.POST("/digital-human/narrations/quote", withUser(svc, func(c *gin.Context, user *model.User) {
		var plan service.VideoSeriesPlan
		if err := decodeStrictJSON(c, &plan, 2<<20); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.QuoteNarration(c.Request.Context(), user.ID, plan)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))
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
		if action == "retake" {
			var request struct {
				Version   int64 `json:"version"`
				PartIndex *int  `json:"partIndex"`
			}
			if err := decodeStrictJSON(c, &request, 4<<10); err != nil {
				failBind(c, err)
				return
			}
			if request.Version < 1 || request.PartIndex == nil {
				failBind(c, errors.New("请选择分段及制作版本"))
				return
			}
			view, err := svc.QuoteNarrationRetake(user.ID, c.Param("id"), request.Version, *request.PartIndex)
			if err != nil {
				failService(c, err)
				return
			}
			ok(c, view)
			return
		}
		if action != "start" && action != "pause" && action != "requote" && action != "cancel" && action != "revoke" {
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
