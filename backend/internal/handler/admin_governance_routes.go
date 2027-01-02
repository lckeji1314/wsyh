// 管理端技能更新审核与后台提醒接口：查看待审核的技能更新候选、审核通过或拒绝，以及管理员提醒收件箱。
//
// 所有接口在 service 层通过 RequireAdmin 校验身份；这里只做参数解析与响应封装。
package handler

import (
	"net/http"

	"yingce/backend/internal/model"
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func RegisterAdminGovernanceRoutes(r *gin.RouterGroup, svc *service.Service) {
	r = r.Group("", requireSkillAdministration(svc))

	r.POST("/admin/skills/check-updates", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.AdminSkillCheckRequest
		if err := decodeStrictJSON(c, &req, 1<<10); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.AdminCheckSkillUpdates(c.Request.Context(), user, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))

	r.GET("/admin/skills/:id/versions", withUser(svc, func(c *gin.Context, user *model.User) {
		page, pageSize, err := parsePaginationQuery(c, 20)
		if err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		result, err := svc.AdminSkillVersions(user, c.Param("id"), page, pageSize)
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, result)
	}))

	r.POST("/admin/skills/:id/rollback", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.AdminSkillRollbackRequest
		if err := decodeStrictJSON(c, &req, 1<<10); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.AdminRollbackSkillVersion(user, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))

	r.GET("/admin/skill-updates", withUser(svc, func(c *gin.Context, user *model.User) {
		page, pageSize, err := parsePaginationQuery(c, 20)
		if err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		list, err := svc.AdminSkillUpdateCandidates(user, service.AdminSkillUpdateListRequest{
			Status: c.Query("status"), Source: c.Query("source"), SkillID: c.Query("skillId"), Page: page, PageSize: pageSize,
		})
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, list)
	}))

	r.POST("/admin/skill-updates/:id/approve", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.AdminSkillUpdateReviewRequest
		if err := decodeStrictJSON(c, &req, 4<<10); err != nil {
			failBind(c, err)
			return
		}
		item, err := svc.AdminApproveSkillUpdate(user, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"candidate": item})
	}))

	r.POST("/admin/skill-updates/:id/reject", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.AdminSkillUpdateReviewRequest
		if err := decodeStrictJSON(c, &req, 4<<10); err != nil {
			failBind(c, err)
			return
		}
		item, err := svc.AdminRejectSkillUpdate(user, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"candidate": item})
	}))

	r.GET("/admin/notifications", withUser(svc, func(c *gin.Context, user *model.User) {
		page, pageSize, err := parsePaginationQuery(c, 20)
		if err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		list, err := svc.AdminNotifications(user, service.AdminNotificationListRequest{
			Status: c.Query("status"), Kind: c.Query("kind"), Page: page, PageSize: pageSize,
		})
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, list)
	}))

	r.POST("/admin/notifications/read-all", withUser(svc, func(c *gin.Context, user *model.User) {
		result, err := svc.AdminMarkAllNotificationsRead(user)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))

	r.POST("/admin/notifications/:id/read", withUser(svc, func(c *gin.Context, user *model.User) {
		result, err := svc.AdminMarkNotificationRead(user, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))
}

// RegisterAdminSkillScriptRoutes 注册后台技能脚本审核接口：脚本清单与审核状态、批准/拒绝、
// 执行器清单导出、执行器同步探测和运行审计列表。管理员权限在 service 层校验。
func RegisterAdminSkillScriptRoutes(r *gin.RouterGroup, svc *service.Service) {
	r = r.Group("", requireSkillAdministration(svc))

	r.GET("/admin/skill-scripts", withUser(svc, func(c *gin.Context, user *model.User) {
		page, pageSize, err := parsePaginationQuery(c, 20)
		if err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		list, err := svc.AdminSkillScriptList(user, service.AdminSkillScriptListRequest{
			Status: c.Query("status"), Keyword: c.Query("keyword"), SkillID: c.Query("skillId"), Page: page, PageSize: pageSize,
		})
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, list)
	}))

	r.POST("/admin/skill-scripts/review", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.AdminSkillScriptReviewRequest
		if err := decodeStrictJSON(c, &req, 8<<10); err != nil {
			failBind(c, err)
			return
		}
		item, err := svc.AdminSkillScriptReview(user, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"item": item})
	}))

	r.GET("/admin/skill-scripts/executor-manifest", withUser(svc, func(c *gin.Context, user *model.User) {
		manifest, err := svc.AdminSkillScriptExecutorManifest(user, c.Query("image"))
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, manifest)
	}))

	r.POST("/admin/skill-scripts/sync-check", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.AdminSkillScriptSyncCheckRequest
		if err := decodeStrictJSON(c, &req, 1<<10); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.AdminSkillScriptSyncCheck(c.Request.Context(), user, req.Image)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))

	r.GET("/admin/skill-scripts/runs", withUser(svc, func(c *gin.Context, user *model.User) {
		page, pageSize, err := parsePaginationQuery(c, 20)
		if err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		list, err := svc.AdminSkillScriptRuns(user, service.AdminSkillScriptRunListRequest{
			Status: c.Query("status"), SkillID: c.Query("skillId"), Page: page, PageSize: pageSize,
		})
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, list)
	}))
}
