package handler

import (
	"github.com/gin-gonic/gin"
	"net/http"
	"strings"
	"time"
	"yingce/backend/internal/service"
)

func registerWorkbenchRunRoutes(r *gin.RouterGroup, svc *service.Service) {
	registerWorkbenchAgentRoutes(r, svc)
	r = r.Group("", func(c *gin.Context) {
		if c.Request.Method == http.MethodGet {
			c.Next()
			return
		}
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			c.Abort()
			return
		}
		policy, ready := loadRuntimePolicy(c, svc)
		if !ready || !enforceRateLimit(c, "workbench-runs:"+user.ID, policy.Request.TaskCreatePerMinute, time.Minute) {
			c.Abort()
			return
		}
		limit := int64(1 << 20)
		if strings.HasSuffix(c.FullPath(), "/steps/prepare") {
			limit = 2 << 20
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, limit)
		c.Next()
	})
	r.GET("/workbench/definitions", func(c *gin.Context) {
		if _, err := currentUser(c, svc); err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"definitions": svc.WorkbenchDefinitions()})
	})
	r.GET("/workbench/runs", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.ListWorkbenchRuns(user.ID, c.Query("ecommerceProjectId"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	r.POST("/workbench/runs", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var req service.CreateWorkbenchRunRequest
		if err = decodeWorkbenchJSON(c, &req); err != nil {
			failService(c, service.BadAuthRequest(err.Error()))
			return
		}
		result, err := svc.CreateWorkbenchRun(user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	r.GET("/workbench/runs/:id", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.GetWorkbenchRun(user.ID, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	r.PATCH("/workbench/runs/:id/plan", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var req service.WorkbenchRunPlanRequest
		if err = decodeWorkbenchJSON(c, &req); err != nil {
			failService(c, service.BadAuthRequest(err.Error()))
			return
		}
		result, err := svc.SaveWorkbenchRunPlan(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	r.POST("/workbench/runs/:id/steps/prepare", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var req service.PrepareWorkbenchRunStepsRequest
		if err = decodeWorkbenchJSON(c, &req); err != nil {
			failService(c, service.BadAuthRequest(err.Error()))
			return
		}
		result, err := svc.PrepareWorkbenchRunSteps(user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	for _, action := range []string{"approve", "adopt"} {
		r.POST("/workbench/runs/:id/steps/:stepId/"+action, func(c *gin.Context) {
			user, err := currentUser(c, svc)
			if err != nil {
				failService(c, err)
				return
			}
			var req service.WorkbenchRunRevisionRequest
			if err = decodeWorkbenchJSON(c, &req); err != nil {
				failService(c, service.BadAuthRequest(err.Error()))
				return
			}
			execute := svc.ApproveWorkbenchRunStep
			if action == "adopt" {
				execute = svc.AdoptWorkbenchRunStep
			}
			result, err := execute(user.ID, c.Param("id"), c.Param("stepId"), req)
			if err != nil {
				failService(c, err)
				return
			}
			ok(c, result)
		})
	}
	for _, action := range []string{"cancel", "resume", "plan/approve"} {
		action := action
		r.POST("/workbench/runs/:id/"+action, func(c *gin.Context) {
			user, err := currentUser(c, svc)
			if err != nil {
				failService(c, err)
				return
			}
			var req service.WorkbenchRunRevisionRequest
			if err = decodeWorkbenchJSON(c, &req); err != nil {
				failService(c, service.BadAuthRequest(err.Error()))
				return
			}
			var result any
			if action == "plan/approve" {
				result, err = svc.ApproveWorkbenchRunPlan(user.ID, c.Param("id"), req)
			} else {
				result, err = svc.ChangeWorkbenchRun(user.ID, c.Param("id"), action, req)
			}
			if err != nil {
				failService(c, err)
				return
			}
			ok(c, result)
		})
	}
}
