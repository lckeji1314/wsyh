package handler

import (
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func registerMCPWorkRoutes(access *gin.RouterGroup, svc *service.Service) {
	group := access.Group("/works")
	group.Use(func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			c.Abort()
			return
		}
		if c.Request.Method == "POST" && !enforceRateLimit(c, "mcp-work-decision:"+user.ID, 120, time.Minute) {
			c.Abort()
			return
		}
		c.Set("mcpWorkActor", user.ID)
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
		page, err := strconv.Atoi(c.DefaultQuery("page", "1"))
		if err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.ListMCPWork(c.Request.Context(), c.GetString("mcpWorkActor"), c.Query("status"), page)
		reply(c, result, err)
	})
	group.GET("/:id", func(c *gin.Context) {
		result, err := svc.GetMCPWork(c.Request.Context(), c.GetString("mcpWorkActor"), c.Param("id"))
		reply(c, result, err)
	})
	group.POST("/:id/decision", func(c *gin.Context) {
		var req struct {
			Decision      string `json:"decision"`
			Fingerprint   string `json:"fingerprint"`
			Amount        *int64 `json:"amountMicrocredits"`
			Cap           *int64 `json:"capMicrocredits"`
			PersonConsent bool   `json:"personConsent"`
		}
		if err := decodeStrictJSON(c, &req, 4096); err != nil {
			failBind(c, err)
			return
		}
		if req.Amount == nil || req.Cap == nil || strings.TrimSpace(req.Fingerprint) == "" {
			failService(c, service.BadAuthRequest("审批需要核对工作单版本、金额和上限"))
			return
		}
		result, err := svc.DecideMCPWork(c.Request.Context(), c.GetString("mcpWorkActor"), c.Param("id"), req.Decision, req.Fingerprint, *req.Amount, *req.Cap, req.PersonConsent)
		reply(c, result, err)
	})
	group.POST("/:id/finish", func(c *gin.Context) {
		var req struct {
			Receipt map[string]any `json:"receipt"`
			Cancel  bool           `json:"cancel"`
		}
		if err := decodeStrictJSON(c, &req, 8192); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.FinishMCPWork(c.Request.Context(), c.GetString("mcpWorkActor"), c.Param("id"), req.Receipt, req.Cancel)
		reply(c, result, err)
	})
}
