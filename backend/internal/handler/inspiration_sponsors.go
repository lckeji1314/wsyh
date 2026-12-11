package handler

import (
	"crypto/rand"
	"encoding/hex"
	"github.com/gin-gonic/gin"
	"net/http"
	"strconv"
	"time"
	"yingce/backend/internal/kernel"
	"yingce/backend/internal/service"
)

const sponsorVisitorCookie = "yingce-sponsor-visitor"

func RegisterInspirationSponsorRoutes(r *gin.RouterGroup, svc *service.Service) {
	r.GET("/inspiration-sponsors", func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		cookie, _ := c.Cookie(sponsorVisitorCookie)
		if raw, err := hex.DecodeString(cookie); err != nil || len(raw) != 32 {
			raw := make([]byte, 32)
			if _, err := rand.Read(raw); err != nil {
				failService(c, kernel.NewAppError(500, "无法初始化访问状态"))
				return
			}
			http.SetCookie(c.Writer, &http.Cookie{Name: sponsorVisitorCookie, Value: hex.EncodeToString(raw), Path: "/api/inspiration-sponsors", MaxAge: 86400, HttpOnly: true, Secure: c.Request.TLS != nil || c.GetHeader("X-Forwarded-Proto") == "https", SameSite: http.SameSiteLaxMode})
		}
		entries, err := svc.InspirationSponsors()
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"entries": entries})
	})
	r.POST("/inspiration-sponsors/:id/events", func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		if !siteTrafficOriginAllowed(c) {
			failService(c, kernel.Forbidden("事件来源无效"))
			return
		}
		if !enforceRateLimit(c, "sponsor-events:all", 3000, time.Minute) || !enforceRateLimit(c, "sponsor:"+siteTrafficRateBucket(c.GetHeader("X-Visitor-IP")), 60, time.Minute) {
			return
		}
		var input struct {
			Revision int64  `json:"revision"`
			Type     string `json:"type"`
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1024)
		if decodeWorkbenchJSON(c, &input) != nil {
			failService(c, kernel.BadAuthRequest("赞助事件参数无效"))
			return
		}
		visitor, _ := c.Cookie(sponsorVisitorCookie)
		raw, err := hex.DecodeString(visitor)
		if err != nil || len(raw) != 32 {
			failService(c, kernel.BadAuthRequest("请先加载赞助列表"))
			return
		}
		accepted, err := svc.RecordInspirationSponsorEvent(c.Param("id"), input.Revision, input.Type, visitor)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"accepted": accepted})
	})
	admin := r.Group("/admin/inspiration-sponsors")
	admin.Use(func(c *gin.Context) { c.Header("Cache-Control", "private, no-store"); c.Next() })
	admin.GET("", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		page, e1 := strconv.Atoi(c.DefaultQuery("page", "1"))
		size, e2 := strconv.Atoi(c.DefaultQuery("pageSize", "20"))
		if e1 != nil || e2 != nil {
			failService(c, kernel.BadAuthRequest("分页参数无效"))
			return
		}
		result, err := svc.AdminInspirationSponsors(actor, page, size)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	save := func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
		var input service.InspirationSponsorInput
		if decodeWorkbenchJSON(c, &input) != nil {
			failService(c, kernel.BadAuthRequest("赞助参数无效"))
			return
		}
		result, err := svc.SaveInspirationSponsor(actor, c.Param("id"), input)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}
	admin.POST("", save)
	admin.PUT("/:id", save)
	admin.DELETE("/:id", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		revision, err := strconv.ParseInt(c.Query("revision"), 10, 64)
		if err != nil {
			failService(c, kernel.BadAuthRequest("版本无效"))
			return
		}
		if err := svc.DeleteInspirationSponsor(actor, c.Param("id"), revision); err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"deleted": true})
	})
	admin.GET("/:id/stats", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.InspirationSponsorStats(actor, c.Param("id"), c.Query("from"), c.Query("to"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"days": result, "timezone": "Asia/Shanghai"})
	})
}
