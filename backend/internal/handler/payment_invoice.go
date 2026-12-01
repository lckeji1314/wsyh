package handler

import (
	"mime"
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
	"yingce/backend/internal/service"
)

func RegisterPaymentInvoiceRoutes(r *gin.RouterGroup, svc *service.Service) {
	r = r.Group("", func(c *gin.Context) {
		c.Header("Cache-Control", "private, no-store")
		c.Next()
	})
	r.GET("/payments/orders/:id/invoice", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.PaymentInvoiceForOrder(actor, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	r.PUT("/payments/orders/:id/invoice", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		if !enforceRateLimit(c, "invoice-apply:"+actor.ID, 20, time.Minute) {
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
		var input service.PaymentInvoiceApplication
		if err := c.ShouldBindJSON(&input); err != nil {
			failService(c, service.BadAuthRequest("发票申请格式无效"))
			return
		}
		result, err := svc.SavePaymentInvoice(actor, c.Param("id"), input)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"invoice": result})
	})
	r.GET("/payments/orders/:id/invoice/file", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		file, err := svc.PaymentInvoiceFile(actor, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		servePaymentInvoiceFile(c, file)
	})
	r.GET("/admin/payments/invoices", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		page, pageSize, err := parsePaginationQuery(c, 20)
		if err != nil {
			failService(c, service.BadAuthRequest(err.Error()))
			return
		}
		result, err := svc.AdminPaymentInvoices(actor, page, pageSize, c.Query("status"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, result)
	})
	r.GET("/admin/payments/invoices/:id", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		result, err := svc.AdminPaymentInvoice(actor, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"invoice": result})
	})
	r.PATCH("/admin/payments/invoices/:id", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 16<<10)
		var input service.PaymentInvoiceReview
		if err := c.ShouldBindJSON(&input); err != nil {
			failService(c, service.BadAuthRequest("发票处理参数无效"))
			return
		}
		result, err := svc.ReviewPaymentInvoice(actor, c.Param("id"), input)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"invoice": result})
	})
	r.POST("/admin/payments/invoices/:id/issue", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		if err := svc.RequireAdmin(actor); err != nil {
			failService(c, err)
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, service.MaxPaymentInvoicePDFBytes+(1<<20))
		if err := c.Request.ParseMultipartForm(1 << 20); err != nil {
			failService(c, service.BadAuthRequest("请上传10MB以内的PDF文件"))
			return
		}
		defer c.Request.MultipartForm.RemoveAll()
		revision, revisionErr := strconv.ParseInt(c.PostForm("revision"), 10, 64)
		amount, amountErr := strconv.ParseInt(c.PostForm("invoiceAmountFen"), 10, 64)
		if revisionErr != nil || amountErr != nil {
			failService(c, service.BadAuthRequest("版本与人民币金额必须是整数"))
			return
		}
		file, err := c.FormFile("file")
		if err != nil {
			failService(c, service.BadAuthRequest("请选择PDF发票"))
			return
		}
		result, err := svc.IssuePaymentInvoice(actor, c.Param("id"), service.PaymentInvoiceIssue{Revision: revision, InvoiceNumber: c.PostForm("invoiceNumber"), InvoiceDate: c.PostForm("invoiceDate"), InvoiceAmountFen: amount}, file)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"invoice": result})
	})
	r.POST("/admin/payments/invoices/:id/send", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		if err := svc.RequireAdmin(actor); err != nil {
			failService(c, err)
			return
		}
		if !enforceRateLimit(c, "invoice-send:"+actor.ID, 10, time.Minute) {
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<10)
		var input struct {
			Revision int64 `json:"revision"`
		}
		if err := c.ShouldBindJSON(&input); err != nil {
			failService(c, service.BadAuthRequest("发票发送参数无效"))
			return
		}
		result, err := svc.SendPaymentInvoice(actor, c.Param("id"), input.Revision)
		if err != nil {
			failService(c, err)
			return
		}
		ok(c, gin.H{"invoice": result})
	})
	r.GET("/admin/payments/invoices/:id/file", func(c *gin.Context) {
		actor, err := currentUser(c, svc)
		if err != nil {
			failService(c, err)
			return
		}
		file, err := svc.AdminPaymentInvoiceFile(actor, c.Param("id"))
		if err != nil {
			failService(c, err)
			return
		}
		servePaymentInvoiceFile(c, file)
	})
}

func servePaymentInvoiceFile(c *gin.Context, file *service.PaymentInvoiceFile) {
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Content-Security-Policy", "sandbox")
	c.Header("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": file.Name}))
	c.Data(http.StatusOK, "application/pdf", file.Data)
}
