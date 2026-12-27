package handler

import (
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func registerMCPTrustRoutes(access *gin.RouterGroup, svc *service.Service) {
	group := access.Group("/trust")
	// 同源策略由 /mcp-access 统一执行。信任决定只接受网站会话。
	group.Use(func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			c.Abort()
			return
		}
		if c.Request.Method == http.MethodPost && !enforceRateLimit(c, "mcp-trust-write:"+user.ID, 60, time.Minute) {
			c.Abort()
			return
		}
		c.Set("mcpTrustActor", user.ID)
		c.Next()
	})
	reply := func(c *gin.Context, result any, err error) {
		if err != nil {
			failService(c, service.MCPPublicError(err))
			return
		}
		ok(c, result)
	}
	group.GET("", func(c *gin.Context) {
		result, err := svc.MCPClientTrust(c.Request.Context(), c.GetString("mcpTrustActor"))
		reply(c, result, err)
	})
	group.POST("/requests/:id/decision", func(c *gin.Context) {
		var req struct {
			Decision      string `json:"decision"`
			TokenRevision int64  `json:"tokenRevision"`
		}
		if err := decodeStrictJSON(c, &req, 2<<10); err != nil {
			failBind(c, err)
			return
		}
		if req.TokenRevision < 1 || req.Decision == "" {
			failService(c, service.BadAuthRequest("请核对授权版本和处理方式"))
			return
		}
		err := svc.DecideMCPClientTrust(c.Request.Context(), c.GetString("mcpTrustActor"), c.Param("id"), req.Decision, req.TokenRevision)
		reply(c, gin.H{"ok": true}, err)
	})
	group.POST("/requests/:id/revoke", func(c *gin.Context) {
		var req struct {
			TokenRevision int64 `json:"tokenRevision"`
		}
		if err := decodeStrictJSON(c, &req, 2<<10); err != nil {
			failBind(c, err)
			return
		}
		if req.TokenRevision < 1 {
			failService(c, service.BadAuthRequest("请核对授权版本"))
			return
		}
		err := svc.RevokeMCPClientGrant(c.Request.Context(), c.GetString("mcpTrustActor"), c.Param("id"), req.TokenRevision)
		reply(c, gin.H{"ok": true}, err)
	})
	group.POST("/clients/:credentialId/revoke", func(c *gin.Context) {
		var req struct {
			TokenID       string `json:"tokenId"`
			TokenRevision int64  `json:"tokenRevision"`
		}
		if err := decodeStrictJSON(c, &req, 2<<10); err != nil {
			failBind(c, err)
			return
		}
		if req.TokenRevision < 1 || req.TokenID == "" {
			failService(c, service.BadAuthRequest("请核对授权编号和版本"))
			return
		}
		err := svc.RevokeMCPTrustedClient(c.Request.Context(), c.GetString("mcpTrustActor"), req.TokenID, c.Param("credentialId"), req.TokenRevision)
		reply(c, gin.H{"ok": true}, err)
	})
}
