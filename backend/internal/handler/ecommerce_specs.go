package handler

import (
	"io"
	"log/slog"
	"mime"
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerEcommerceSpecRoutes(r *gin.RouterGroup, svc *service.Service) {
	group := r.Group("/ecommerce/specs", func(c *gin.Context) {
		c.Header("Cache-Control", "private, no-store")
	})
	group.POST("/preview", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.EcommerceSpecRequest
		if err := decodeStrictJSON(c, &req, 2<<20); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.PreviewEcommerceSpecs(c.Request.Context(), user.ID, req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))
	group.POST("/download", withUser(svc, func(c *gin.Context, user *model.User) {
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 7<<20)
		if err := c.Request.ParseForm(); err != nil {
			failBind(c, err)
			return
		}
		form := c.Request.PostForm
		part, err := strconv.Atoi(form.Get("part"))
		if err != nil {
			failBind(c, err)
			return
		}
		// The browser download manager posts the same JSON as a hidden form field.
		c.Request.Body = io.NopCloser(strings.NewReader(form.Get("request")))
		var req service.EcommerceSpecRequest
		if err := decodeStrictJSON(c, &req, 2<<20); err != nil {
			failBind(c, err)
			return
		}
		file, err := svc.PrepareEcommerceSpecs(c.Request.Context(), user.ID, req, part, form.Get("version"), form["entry"])
		if err != nil {
			failService(c, err)
			return
		}
		defer file.Close()
		c.Header("Content-Type", "application/zip")
		c.Header("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": file.Filename}))
		c.Header("Content-Length", strconv.FormatInt(file.Bytes, 10))
		c.Header("X-Content-Type-Options", "nosniff")
		c.Header("X-Accel-Buffering", "no")
		c.Status(http.StatusOK)
		if _, err := io.Copy(c.Writer, file); err != nil {
			slog.Warn("ecommerce spec download interrupted")
		}
	}))
}
