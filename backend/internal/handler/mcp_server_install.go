package handler

import (
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func mcpInstallationOrigin(c *gin.Context) (string, error) {
	if value := c.GetHeader("Origin"); value != "" {
		if !mcpSameOrigin(c) {
			return "", service.Forbidden("安装请求来源未获允许")
		}
		origin, err := url.Parse(value)
		if err != nil || origin.User != nil || origin.RawQuery != "" || origin.Fragment != "" || origin.Host == "" || origin.Path != "" {
			return "", service.BadAuthRequest("站点来源格式无效")
		}
		return origin.Scheme + "://" + origin.Host, nil
	}
	scheme := "http"
	if c.Request.TLS != nil || strings.EqualFold(c.GetHeader("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	host := c.Request.Host
	if forwarded := c.GetHeader("X-Forwarded-Host"); forwarded != "" {
		host = forwarded
	}
	if strings.ContainsAny(host, "/\\\r\n\t ,@?#") {
		return "", service.BadAuthRequest("站点地址格式无效")
	}
	return scheme + "://" + host, nil
}

func registerMCPInstallationRoutes(api *gin.RouterGroup, svc *service.Service) {
	api.GET("/mcp-install/guide/:name", func(c *gin.Context) {
		guide, digest := service.MCPInstallationGuide()
		if c.Param("name") != digest+".md" {
			c.AbortWithStatus(http.StatusNotFound)
			return
		}
		c.Header("Cache-Control", "public, max-age=31536000, immutable")
		c.Header("X-Content-Type-Options", "nosniff")
		c.Header("ETag", `"`+digest+`"`)
		c.Header("Content-Disposition", `inline; filename="wsyh-mcp-install.md"`)
		c.Data(http.StatusOK, "text/markdown; charset=utf-8", []byte(guide))
	})
	api.POST("/mcp-install/redeem", func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		if !mcpSameOrigin(c) {
			failService(c, service.Forbidden("安装请求来源未获允许"))
			return
		}
		if !enforceRateLimit(c, "mcp-install-redeem-global", 120, time.Minute) {
			return
		}
		if !enforceRateLimit(c, "mcp-install-redeem:"+c.GetHeader("X-Visitor-IP"), 20, time.Minute) {
			return
		}
		scheme, ticket, found := strings.Cut(c.GetHeader("Authorization"), " ")
		if !found || !strings.EqualFold(scheme, "Bearer") || ticket == "" || strings.TrimSpace(ticket) != ticket {
			failService(c, service.Unauthorized("缺少一次性安装凭证"))
			return
		}
		var req service.MCPInstallationClaim
		if err := decodeAgentJSON(c, &req, 4096); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		result, err := svc.RedeemMCPInstallation(c.Request.Context(), ticket, c.GetHeader("X-Visitor-IP"), req)
		if err != nil {
			failService(c, service.MCPPublicError(err))
			return
		}
		ok(c, result)
	})
	group := api.Group("/mcp-access")
	group.Use(func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		if !mcpSameOrigin(c) {
			failService(c, service.Forbidden("安装请求来源未获允许"))
			c.Abort()
			return
		}
		c.Next()
	})
	group.GET("/network", func(c *gin.Context) {
		if _, err := currentUser(c, svc); err != nil {
			failService(c, err)
			return
		}
		ip, err := netip.ParseAddr(c.GetHeader("X-Visitor-IP"))
		if err != nil || ip.Zone() != "" {
			ok(c, gin.H{"visitorIP": "", "recognized": false})
			return
		}
		ok(c, gin.H{"visitorIP": ip.Unmap().String(), "recognized": true})
	})
	group.POST("/installations", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		if !enforceRateLimit(c, "mcp-install-create:"+user.ID, 10, time.Minute) {
			return
		}
		var req service.MCPInstallationInput
		if err := decodeAgentJSON(c, &req, 8192); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		origin, err := mcpInstallationOrigin(c)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.CreateMCPInstallation(c.Request.Context(), user.ID, req, origin)
		if err != nil {
			failService(c, service.MCPPublicError(err))
			return
		}
		ok(c, result)
	})
	group.GET("/installations/:id", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.MCPInstallationStatus(user.ID, c.Param("id"))
		if err != nil {
			failService(c, service.MCPPublicError(err))
			return
		}
		ok(c, result)
	})
}
