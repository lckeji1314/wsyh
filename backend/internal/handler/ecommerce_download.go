package handler

import (
	"log/slog"
	"mime"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"yingce/backend/internal/model"
	"yingce/backend/internal/service"
)

func registerEcommerceDownloadRoutes(r *gin.RouterGroup, svc *service.Service) {
	delivery := r.Group("/ecommerce/batches/:id/delivery", func(c *gin.Context) {
		c.Header("Cache-Control", "private, no-store")
	})
	delivery.POST("/preview", withUser(svc, func(c *gin.Context, user *model.User) {
		var req service.EcommerceBatchArchiveRequest
		if err := decodeStrictJSON(c, &req, 256<<10); err != nil {
			failBind(c, err)
			return
		}
		result, err := svc.PreviewEcommerceBatchArchive(c.Request.Context(), user.ID, c.Param("id"), req)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	}))
	// Stream directly to the download manager without buffering a whole volume.
	delivery.POST("/download", withUser(svc, func(c *gin.Context, user *model.User) {
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 128<<10)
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
		approved, err := strconv.ParseBool(form.Get("approvedOnly"))
		if err != nil {
			failBind(c, err)
			return
		}
		req := service.EcommerceBatchArchiveRequest{ItemIDs: form["itemId"], ApprovedOnly: approved}
		files, name, err := svc.PrepareEcommerceBatchArchive(c.Request.Context(), user.ID, c.Param("id"), req, part, form.Get("version"))
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Content-Type", "application/zip")
		c.Header("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
		c.Header("X-Content-Type-Options", "nosniff")
		c.Header("X-Accel-Buffering", "no")
		c.Status(http.StatusOK)
		c.Writer.Flush()
		if err := svc.WriteEcommerceDownload(c.Request.Context(), user.ID, files, c.Writer); err != nil {
			slog.Warn("ecommerce batch download interrupted", "error", err)
		}
	}))
}
