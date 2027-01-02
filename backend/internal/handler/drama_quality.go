package handler

import (
	"strconv"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerDramaQuality(r *gin.RouterGroup, svc *service.Service) {
	const path = "/dramas/:id/quality-issues"
	r.GET(path, dramaRoute(svc, 0, func(c *gin.Context, userID string) (any, error) {
		offset, err := strconv.Atoi(c.DefaultQuery("offset", "0"))
		if err != nil || offset < 0 {
			return nil, service.BadAuthRequest("质检起始位置无效")
		}
		limit, err := parsePositiveQueryInt(c.Query("limit"), 50)
		if err != nil || limit > 100 {
			return nil, service.BadAuthRequest("每页最多读取 100 条质检报告")
		}
		return svc.DramaQualityIssues(userID, c.Param("id"), c.Query("episodeId"), offset, limit)
	}))
	r.POST(path+"/scan", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.DramaQualityScanRequest
		if err := decodeStrictJSON(c, &req, 2<<10); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.ScanDramaQuality(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))
	r.POST(path+"/:reportId/review", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.DramaQualityReviewRequest
		if err := decodeStrictJSON(c, &req, 4<<10); err != nil {
			failBind(c, err)
			return
		}
		report, err := svc.ReviewDramaQuality(user.ID, c.Param("id"), c.Param("reportId"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, report)
	}))
}
