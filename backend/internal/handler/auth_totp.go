package handler

import (
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

const (
	totpCookieName = "open_ai_canvas_totp"
	totpCookiePath = "/api/auth/totp"
)

func protectTOTP(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	c.Header("Referrer-Policy", "no-referrer")
	if c.GetHeader("Sec-Fetch-Site") == "cross-site" {
		failService(c, service.Forbidden("请从本站发起两步验证"))
		c.Abort()
	}
}

func registerTOTPRoutes(r *gin.RouterGroup, svc *service.Service) {
	login := r.Group("/auth/totp", protectTOTP)
	login.GET("/challenge", func(c *gin.Context) {
		cookie, _ := c.Cookie(totpCookieName)
		result, err := svc.TOTPChallenge(cookie)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	login.POST("/verify", rejectedLoginAudit(svc, "verification"), func(c *gin.Context) {
		policy, available := loadRuntimePolicy(c, svc)
		if !available || !enforceRateLimit(c, "totp-login:"+c.GetHeader("X-Visitor-IP"), policy.Request.LoginIPPerTenMinutes, 10*time.Minute) {
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 2<<10)
		var req struct {
			Code string `json:"code" binding:"required"`
		}
		if c.ShouldBindJSON(&req) != nil {
			failService(c, service.BadAuthRequest("请输入动态验证码或恢复码"))
			return
		}
		cookie, _ := c.Cookie(totpCookieName)
		c.Set("login_audit_handled", true)
		result, err := svc.VerifyTOTPLogin(cookie, req.Code, loginRequestContext(c))
		if err != nil {
			failService(c, err)
			return
		}
		respondLogin(c, result, "")
	})

	settings := r.Group("/admin/settings/totp", protectTOTP)
	settings.GET("", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.AdminTOTPPolicy(actor)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	settings.PUT("", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 2<<10)
		var req struct {
			Enabled          *bool `json:"enabled" binding:"required"`
			RequireAdmin     *bool `json:"requireAdmin" binding:"required"`
			RequireUser      *bool `json:"requireUser" binding:"required"`
			AllowUserDisable *bool `json:"allowUserDisable" binding:"required"`
		}
		if c.ShouldBindJSON(&req) != nil {
			failService(c, service.BadAuthRequest("请完整提交两步验证策略"))
			return
		}
		result, err := svc.UpdateTOTPPolicy(actor, service.TOTPPolicy{
			Enabled: *req.Enabled, RequireAdmin: *req.RequireAdmin,
			RequireUser: *req.RequireUser, AllowUserDisable: *req.AllowUserDisable,
		})
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
}
