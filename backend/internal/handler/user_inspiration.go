package handler

import (
	"bytes"
	"errors"
	"net/http"
	"strconv"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/service"

	"github.com/gin-gonic/gin"
)

func RegisterUserInspirationRoutes(r *gin.RouterGroup, svc *service.Service) {
	registerAdminInspirationRoutes(r, svc)
	group := r.Group("/inspirations")
	group.Use(func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		c.Next()
	})
	list := func(c *gin.Context) {
		userID, err := userInspirationReaderID(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		query := model.InspirationQuery{Page: 1, PageSize: 24}
		var parseErr error
		if c.Request.Method == http.MethodPost {
			c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 400<<10)
			parseErr = decodeWorkbenchJSON(c, &query)
		} else {
			parseErr = c.ShouldBindQuery(&query)
		}
		if parseErr != nil {
			failService(c, service.BadAuthRequest("分页参数无效"))
			return
		}
		if query.Page < 1 || query.PageSize < 1 {
			failService(c, service.BadAuthRequest("分页参数无效"))
			return
		}
		entries, err := svc.UserInspirations(userID, query)
		if err != nil {
			failService(c, err)
			return
		}
		hasMore := len(entries) > query.PageSize
		if hasMore {
			entries = entries[:query.PageSize]
		}
		summaries := make([]gin.H, 0, len(entries))
		for _, entry := range entries {
			summaries = append(summaries, gin.H{
				"id": entry.ID, "ownerId": entry.OwnerID, "title": entry.Title,
				"category": entry.Category, "mode": entry.Mode, "image": entry.Image,
				"workUrl": entry.WorkURL, "workKind": entry.WorkKind,
				"hasCanvas": entry.HasCanvas, "hasReferences": entry.HasReferences,
				"status": entry.Status, "revision": entry.Revision, "author": entry.Author,
			})
		}
		ok(c, gin.H{"entries": summaries, "page": query.Page, "pageSize": query.PageSize, "hasMore": hasMore})
	}
	group.GET("", list)
	group.POST("/query", list)
	group.GET("/:id", func(c *gin.Context) {
		userID, err := userInspirationReaderID(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		entry, err := svc.UserInspiration(userID, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{
			"revision": entry.Revision, "status": entry.Status, "prompt": entry.Prompt, "references": entry.References,
			"canvasId": entry.CanvasID, "canvas": entry.Canvas, "canvasPrepared": entry.CanvasPrepared,
			"reviewNote":      entry.ReviewNote,
			"coverResourceId": entry.CoverResourceID, "workResourceId": entry.WorkResourceID,
			"workFromCanvas": entry.WorkFromCanvas, "coverFromCanvas": entry.CoverFromCanvas,
		})
	})
	group.GET("/:id/preview", func(c *gin.Context) {
		userID, err := userInspirationReaderID(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		entry, err := svc.UserInspiration(userID, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, entry)
	})
	group.GET("/:id/canvas", func(c *gin.Context) {
		actor, revision, valid := inspirationReadContext(c, svc, c.Query("revision"))
		if !valid {
			return
		}
		view, err := svc.InspirationCanvas(actor, c.Param("id"), revision)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, view)
	})
	group.POST("/:id/canvas/copy", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		if !enforceRateLimit(c, "inspiration-canvas-copy:"+actor.ID, 10, time.Minute) {
			return
		}
		var input struct {
			Revision int64 `json:"revision"`
		}
		if err := decodeWorkbenchJSON(c, &input); err != nil {
			failService(c, service.BadAuthRequest("画布版本无效"))
			return
		}
		project, err := svc.CopyInspirationCanvas(actor, c.Param("id"), input.Revision)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"project": project})
	})
	group.GET("/:id/author-avatar", func(c *gin.Context) {
		actor, revision, valid := inspirationReadContext(c, svc, c.Query("revision"))
		if !valid {
			return
		}
		data, err := svc.InspirationAuthorAvatar(actor, c.Param("id"), revision, c.Query("v"))
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Content-Type", "image/png")
		c.Header("X-Content-Type-Options", "nosniff")
		http.ServeContent(c.Writer, c.Request, "avatar.png", time.Time{}, bytes.NewReader(data))
	})
	group.POST("", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var input service.UserInspirationInput
		if err := decodeWorkbenchJSON(c, &input); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		entry, err := svc.CreateUserInspiration(user.ID, input)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, entry)
	})
	group.PUT("/:id", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
		var input service.UserInspirationInput
		if err := decodeWorkbenchJSON(c, &input); err != nil {
			fail(c, http.StatusBadRequest, err)
			return
		}
		entry, err := svc.UpdateUserInspiration(user.ID, c.Param("id"), input)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, entry)
	})
	group.DELETE("/:id", func(c *gin.Context) {
		user, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		if err := svc.DeleteUserInspiration(user.ID, c.Param("id")); err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"ok": true})
	})
}

func inspirationReadContext(c *gin.Context, svc *service.Service, rawRevision string) (*model.User, int64, bool) {
	actor, err := userInspirationReader(c, svc)
	if err != nil {
		failService(c, err)
		return nil, 0, false
	}
	revision, err := strconv.ParseInt(rawRevision, 10, 64)
	if err != nil || revision < 1 {
		failService(c, service.BadAuthRequest("灵感版本无效"))
		return nil, 0, false
	}
	return actor, revision, true
}

func registerAdminInspirationRoutes(r *gin.RouterGroup, svc *service.Service) {
	group := r.Group("/admin/inspirations")
	group.Use(func(c *gin.Context) { c.Header("Cache-Control", "private, no-store"); c.Next() })
	group.GET("", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		page, pageSize := 1, 20
		for _, value := range []struct {
			name   string
			target *int
		}{{"page", &page}, {"pageSize", &pageSize}} {
			if raw := c.Query(value.name); raw != "" {
				parsed, err := strconv.Atoi(raw)
				if err != nil || parsed < 1 {
					failService(c, service.BadAuthRequest("分页参数无效"))
					return
				}
				*value.target = parsed
			}
		}
		result, err := svc.AdminInspirations(actor, c.Query("status"), c.Query("q"), page, pageSize)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	group.GET("/:id", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		entry, err := svc.AdminInspiration(actor, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"entry": entry})
	})
	group.POST("/:id/review", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var input struct {
			Revision int64  `json:"revision"`
			Approved *bool  `json:"approved"`
			Note     string `json:"note"`
		}
		if err := decodeWorkbenchJSON(c, &input); err != nil || input.Approved == nil {
			failService(c, service.BadAuthRequest("审核参数无效"))
			return
		}
		entry, err := svc.ReviewInspiration(actor, c.Param("id"), input.Revision, *input.Approved, input.Note)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"entry": entry})
	})
	group.POST("/:id/prepare-canvas", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		var input struct {
			Revision int64 `json:"revision"`
		}
		if err := decodeWorkbenchJSON(c, &input); err != nil {
			failService(c, service.BadAuthRequest("画布版本无效"))
			return
		}
		entry, err := svc.PrepareInspirationCanvas(actor, c.Param("id"), input.Revision)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"entry": entry})
	})
}

func userInspirationReaderID(c *gin.Context, svc *service.Service) (string, error) {
	user, err := userInspirationReader(c, svc)
	if err != nil || user == nil {
		return "", err
	}
	return user.ID, nil
}

func userInspirationReader(c *gin.Context, svc *service.Service) (*model.User, error) {
	expectedUser := c.GetHeader("X-Canvas-Expected-User")
	allowGuest := expectedUser == "" || expectedUser == "guest"
	if allowGuest && sessionCookie(c) == "" {
		return nil, nil
	}
	user, err := currentUser(c, svc)
	// 公开读取可能仍携带旧 Cookie。指定账号、账号切换、禁用和服务异常均保留原错误。
	var appErr *service.AppError
	if allowGuest && errors.As(err, &appErr) && appErr.Status == http.StatusUnauthorized {
		return nil, nil
	}
	return user, err
}
