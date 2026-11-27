package handler

import (
	"net/http"
	"strconv"
	"strings"

	"yingce/backend/internal/model"
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func RegisterCreationTemplateRoutes(r *gin.RouterGroup, svc *service.Service) {
	r.GET("/creation-templates", func(c *gin.Context) {
		limit := 24
		if raw := strings.TrimSpace(c.Query("limit")); raw != "" {
			parsed, err := strconv.Atoi(raw)
			if err != nil || parsed < 1 {
				fail(c, http.StatusBadRequest, service.BadAuthRequest("模板数量无效"))
				return
			}
			limit = parsed
		}
		homepage := c.Query("homepage") == "true" || c.Query("homepage") == "1"
		templates, err := svc.PublicCreationTemplates(homepage, c.Query("area"), c.Query("q"), limit)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"templates": templates})
	})
	r.GET("/creation-templates/:id", func(c *gin.Context) {
		// 公开详情本身不含私有资源；画布模板的复制仍由登录态分享接口校验。
		item, err := svc.PublicCreationTemplate(optionalCurrentUser(c, svc), c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"template": item})
	})

	mine := r.Group("/my/creation-templates")
	mine.GET("", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		items, err := svc.MyCreationTemplates(user)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"templates": items})
	})
	mine.POST("", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var req service.CreationTemplateUserInput
		if err := decodeWorkbenchJSON(c, &req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		item, err := svc.CreateMyCreationTemplate(user, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"template": item})
	})
	mine.PATCH("/:id", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var req service.CreationTemplateUserInput
		if err := decodeWorkbenchJSON(c, &req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		item, err := svc.UpdateMyCreationTemplate(user, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"template": item})
	})
	mine.DELETE("/:id", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		if err := svc.DeleteMyCreationTemplate(user, c.Param("id")); err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"id": c.Param("id")})
	})

	admin := r.Group("/admin/creation-templates")
	admin.GET("", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		items, err := svc.AdminCreationTemplates(user)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"templates": items})
	})
	admin.POST("", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var req service.CreationTemplateInput
		if err := decodeWorkbenchJSON(c, &req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		item, err := svc.CreateCreationTemplate(user, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"template": item})
	})
	admin.PATCH("/:id", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var req service.CreationTemplateInput
		if err := decodeWorkbenchJSON(c, &req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		item, err := svc.UpdateCreationTemplate(user, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"template": item})
	})
	admin.POST("/:id/publish", func(c *gin.Context) { setCreationTemplateState(c, svc, true) })
	admin.POST("/:id/unpublish", func(c *gin.Context) { setCreationTemplateState(c, svc, false) })
	admin.POST("/:id/approve", func(c *gin.Context) { reviewCreationTemplate(c, svc, true) })
	admin.POST("/:id/reject", func(c *gin.Context) { reviewCreationTemplate(c, svc, false) })
	admin.DELETE("/:id", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		if err := svc.DeleteCreationTemplate(user, c.Param("id")); err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"id": c.Param("id")})
	})
}

func setCreationTemplateState(c *gin.Context, svc *service.Service, enabled bool) {
	user, err := currentUser(c, svc)
	if err != nil {
		failService(c, err)
		return
	}
	if err := svc.SetCreationTemplateEnabled(user, c.Param("id"), enabled); err != nil {
		failService(c, err)
		return
	}
	ok(c, gin.H{"id": c.Param("id"), "enabled": enabled})
}

func reviewCreationTemplate(c *gin.Context, svc *service.Service, approve bool) {
	user, err := currentUser(c, svc)
	if err != nil {
		failService(c, err)
		return
	}
	var req struct {
		Note string `json:"note"`
	}
	if c.Request.ContentLength != 0 {
		if err := decodeWorkbenchJSON(c, &req); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
	}
	item, err := svc.ReviewCreationTemplate(user, c.Param("id"), approve, req.Note)
	if err != nil {
		failService(c, err)
		return
	}
	ok(c, gin.H{"template": item})
}

func optionalCurrentUser(c *gin.Context, svc *service.Service) *model.User {
	user, err := svc.CurrentUser(sessionCookie(c))
	if err != nil {
		return nil
	}
	if expected := c.GetHeader("X-Canvas-Expected-User"); expected != "" && expected != user.ID {
		return nil
	}
	return user
}
