package app

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/mail"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gorm.io/gorm"
	"yingce/backend/internal/auth"
	"yingce/backend/internal/emailtpl"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

const MaxPaymentInvoicePDFBytes int64 = 10 << 20
const maxInvoiceNumber int64 = 9_007_199_254_740_991

var invoiceFileKeyPattern = regexp.MustCompile(`^[a-f0-9]{32}\.pdf$`)
var invoiceTaxNumberPattern = regexp.MustCompile(`^[A-Z0-9]{15,20}$`)

type PaymentInvoiceApplication struct {
	Revision    int64  `json:"revision"`
	BuyerType   string `json:"buyerType"`
	InvoiceType string `json:"invoiceType"`
	Title       string `json:"title"`
	TaxNumber   string `json:"taxNumber"`
	Address     string `json:"address"`
	Phone       string `json:"phone"`
	BankName    string `json:"bankName"`
	BankAccount string `json:"bankAccount"`
	Email       string `json:"email"`
	Note        string `json:"note"`
}

type PaymentInvoiceReview struct {
	Revision        int64  `json:"revision"`
	Status          string `json:"status"`
	RejectionReason string `json:"rejectionReason"`
}

type PaymentInvoiceIssue struct {
	Revision         int64
	InvoiceNumber    string
	InvoiceDate      string
	InvoiceAmountFen int64
}

type PaymentInvoicePage struct {
	Invoices []model.PaymentInvoiceRequest `json:"invoices"`
	Total    int64                         `json:"total"`
	Page     int                           `json:"page"`
	PageSize int                           `json:"pageSize"`
}

type PaymentInvoiceForOrder struct {
	Order   model.PaymentInvoiceOrder    `json:"order"`
	Invoice *model.PaymentInvoiceRequest `json:"invoice"`
}

type PaymentInvoiceFile struct {
	Name string
	Data []byte
}

func invoiceError(err error) error {
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return NotFound("订单或发票申请不存在")
	}
	if errors.Is(err, repository.ErrInvoiceChanged) {
		return &AppError{Status: 409, Code: 409, Reason: "invoice_changed", Message: err.Error()}
	}
	if errors.Is(err, repository.ErrInvoiceState) || errors.Is(err, repository.ErrInvoiceOrder) {
		return &AppError{Status: 409, Code: 409, Reason: "invoice_state_conflict", Message: err.Error()}
	}
	return err
}

func invoiceText(value string, limit int, required bool) (string, error) {
	value = strings.TrimSpace(value)
	if (required && value == "") || utf8.RuneCountInString(value) > limit || strings.IndexFunc(value, unicode.IsControl) >= 0 {
		return "", BadAuthRequest("发票资料为空、过长或包含无效字符")
	}
	return value, nil
}

func normalizeInvoiceApplication(input PaymentInvoiceApplication) (model.PaymentInvoiceRequest, error) {
	row := model.PaymentInvoiceRequest{BuyerType: input.BuyerType, InvoiceType: input.InvoiceType}
	if input.Revision < 0 || input.Revision >= maxInvoiceNumber {
		return row, BadAuthRequest("发票申请版本无效")
	}
	if row.BuyerType != "personal" && row.BuyerType != "company" {
		return row, BadAuthRequest("请选择个人或企业抬头")
	}
	if row.InvoiceType != "ordinary" && row.InvoiceType != "special" || row.BuyerType == "personal" && row.InvoiceType != "ordinary" {
		return row, BadAuthRequest("个人仅支持普通发票，企业可选普通或专用发票")
	}
	for _, field := range []struct {
		input    string
		target   *string
		limit    int
		required bool
	}{
		{input.Title, &row.Title, 200, true}, {input.Email, &row.Email, 254, true},
		{input.TaxNumber, &row.TaxNumber, 40, row.BuyerType == "company"}, {input.Address, &row.Address, 300, false},
		{input.Phone, &row.Phone, 60, false}, {input.BankName, &row.BankName, 200, false}, {input.BankAccount, &row.BankAccount, 80, false},
	} {
		value, err := invoiceText(field.input, field.limit, field.required)
		if err != nil {
			return row, err
		}
		*field.target = value
	}
	row.Note = strings.TrimSpace(input.Note)
	if utf8.RuneCountInString(row.Note) > 1000 || strings.IndexFunc(row.Note, func(char rune) bool { return unicode.IsControl(char) && char != '\r' && char != '\n' }) >= 0 {
		return row, BadAuthRequest("发票备注过长或包含无效字符")
	}
	address, err := mail.ParseAddress(row.Email)
	if err != nil || address.Name != "" || address.Address != row.Email || !strings.Contains(row.Email, "@") {
		return row, BadAuthRequest("请填写有效的收票邮箱")
	}
	if row.BuyerType == "personal" {
		if row.TaxNumber != "" || row.Address != "" || row.Phone != "" || row.BankName != "" || row.BankAccount != "" {
			return row, BadAuthRequest("个人发票不填写企业资料")
		}
	} else {
		row.TaxNumber = strings.ToUpper(row.TaxNumber)
		if !invoiceTaxNumberPattern.MatchString(row.TaxNumber) {
			return row, BadAuthRequest("企业税号需为15至20位字母或数字")
		}
	}
	return row, nil
}

func (s *Service) PaymentInvoiceForOrder(actor *model.User, orderID string) (*PaymentInvoiceForOrder, error) {
	if actor == nil {
		return nil, Unauthorized("请先登录")
	}
	order, err := s.repo.PaymentOrderForUser(actor.ID, orderID)
	if err != nil {
		return nil, invoiceError(err)
	}
	result := &PaymentInvoiceForOrder{Order: model.PaymentInvoiceOrder{ID: order.ID, MerchantOrderNo: order.MerchantOrderNo, ProductName: order.ProductName, ChargeAmountFen: order.ChargeAmountFen, ChargeCurrency: order.ChargeCurrency, Status: order.Status}}
	result.Invoice, err = s.repo.PaymentInvoiceForOrder(actor.ID, order.ID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return result, nil
	}
	return result, invoiceError(err)
}

func (s *Service) SavePaymentInvoice(actor *model.User, orderID string, input PaymentInvoiceApplication) (*model.PaymentInvoiceRequest, error) {
	if actor == nil {
		return nil, Unauthorized("请先登录")
	}
	row, err := normalizeInvoiceApplication(input)
	if err != nil {
		return nil, err
	}
	result, err := s.repo.SavePaymentInvoiceApplication(actor.ID, strings.TrimSpace(orderID), input.Revision, row)
	return result, invoiceError(err)
}

func (s *Service) AdminPaymentInvoice(actor *model.User, id string) (*model.PaymentInvoiceRequest, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	row, err := s.repo.PaymentInvoice(strings.TrimSpace(id))
	return row, invoiceError(err)
}

func (s *Service) AdminPaymentInvoices(actor *model.User, page, pageSize int, status string) (*PaymentInvoicePage, error) {
	if err := s.RequireAdmin(actor); err != nil {
		return nil, err
	}
	if status != "" && status != "pending" && status != "processing" && status != "rejected" && status != "issued" {
		return nil, BadAuthRequest("发票状态无效")
	}
	page, pageSize = normalizeAdminPage(page, pageSize)
	items, total, err := s.repo.PaymentInvoices(status, (page-1)*pageSize, pageSize)
	if err != nil {
		return nil, err
	}
	return &PaymentInvoicePage{Invoices: items, Total: total, Page: page, PageSize: pageSize}, nil
}

func (s *Service) ReviewPaymentInvoice(actor *model.User, id string, input PaymentInvoiceReview) (*model.PaymentInvoiceRequest, error) {
	row, err := s.AdminPaymentInvoice(actor, id)
	if err != nil {
		return nil, err
	}
	if row.Revision != input.Revision {
		return nil, invoiceError(repository.ErrInvoiceChanged)
	}
	if row.Status != "pending" && row.Status != "processing" {
		return nil, invoiceError(repository.ErrInvoiceState)
	}
	if input.Status != "processing" && input.Status != "rejected" {
		return nil, BadAuthRequest("管理员只能接单或退回申请")
	}
	reason, err := invoiceText(input.RejectionReason, 1000, input.Status == "rejected")
	if err != nil {
		return nil, err
	}
	if input.Status == "processing" {
		reason = ""
	}
	err = s.repo.UpdatePaymentInvoice(row.ID, input.Revision, []string{"pending", "processing"}, map[string]any{"status": input.Status, "rejection_reason": reason, "processed_by": actor.ID})
	if err != nil {
		return nil, invoiceError(err)
	}
	return s.AdminPaymentInvoice(actor, row.ID)
}

func (s *Service) IssuePaymentInvoice(actor *model.User, id string, input PaymentInvoiceIssue, header *multipart.FileHeader) (*model.PaymentInvoiceRequest, error) {
	row, err := s.AdminPaymentInvoice(actor, id)
	if err != nil {
		return nil, err
	}
	if row.Revision != input.Revision {
		return nil, invoiceError(repository.ErrInvoiceChanged)
	}
	if row.Status != "processing" {
		return nil, invoiceError(repository.ErrInvoiceState)
	}
	number, err := invoiceText(input.InvoiceNumber, 80, true)
	if err != nil {
		return nil, err
	}
	date, err := time.Parse("2006-01-02", input.InvoiceDate)
	if err != nil || date.Format("2006-01-02") != input.InvoiceDate {
		return nil, BadAuthRequest("开票日期格式应为 YYYY-MM-DD")
	}
	if input.InvoiceAmountFen <= 0 || input.InvoiceAmountFen > maxInvoiceNumber {
		return nil, BadAuthRequest("人民币开票金额必须是有效的正整数分")
	}
	if header == nil || header.Size <= 0 || header.Size > MaxPaymentInvoicePDFBytes || !strings.EqualFold(filepath.Ext(header.Filename), ".pdf") {
		return nil, BadAuthRequest("请上传10MB以内的PDF发票")
	}
	file, err := header.Open()
	if err != nil {
		return nil, err
	}
	defer file.Close()
	pdf, err := io.ReadAll(io.LimitReader(file, MaxPaymentInvoicePDFBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(pdf)) > MaxPaymentInvoicePDFBytes || len(pdf) == 0 || !bytes.HasPrefix(pdf, []byte("%PDF-")) || http.DetectContentType(pdf) != "application/pdf" {
		return nil, BadAuthRequest("上传内容不是有效的PDF文件")
	}
	key := newID() + ".pdf"
	path := filepath.Join(s.dataDir, "payment-invoices", key)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	destination, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, err
	}
	_, writeErr := destination.Write(pdf)
	closeErr := destination.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		_ = os.Remove(path)
		return nil, err
	}
	digest, now := sha256.Sum256(pdf), time.Now().UTC()
	err = s.repo.UpdatePaymentInvoice(row.ID, input.Revision, []string{"processing"}, map[string]any{
		"status": "issued", "invoice_number": number, "invoice_date": input.InvoiceDate, "invoice_amount_fen": input.InvoiceAmountFen,
		"file_key": key, "file_hash": hex.EncodeToString(digest[:]), "file_name": "invoice-" + row.ID + ".pdf", "file_size": len(pdf),
		"issued_at": now, "processed_by": actor.ID, "rejection_reason": "", "delivery_status": "not_sent",
	})
	if err != nil {
		_ = os.Remove(path)
		return nil, invoiceError(err)
	}
	return s.AdminPaymentInvoice(actor, row.ID)
}

func (s *Service) paymentInvoicePDF(row *model.PaymentInvoiceRequest) (*PaymentInvoiceFile, error) {
	if row.Status != "issued" || !invoiceFileKeyPattern.MatchString(row.FileKey) {
		return nil, invoiceError(repository.ErrInvoiceState)
	}
	path := filepath.Join(s.dataDir, "payment-invoices", row.FileKey)
	info, err := os.Lstat(path)
	if err != nil {
		return nil, NotFound("发票文件暂不可用")
	}
	if !info.Mode().IsRegular() || info.Size() != row.FileSize || info.Size() <= 0 || info.Size() > MaxPaymentInvoicePDFBytes {
		return nil, NewAppError(409, "发票文件校验失败")
	}
	pdf, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(pdf)
	if hex.EncodeToString(digest[:]) != row.FileHash {
		return nil, NewAppError(409, "发票文件校验失败")
	}
	return &PaymentInvoiceFile{Name: row.FileName, Data: pdf}, nil
}

func (s *Service) PaymentInvoiceFile(actor *model.User, orderID string) (*PaymentInvoiceFile, error) {
	view, err := s.PaymentInvoiceForOrder(actor, orderID)
	if err != nil {
		return nil, err
	}
	if view.Invoice == nil {
		return nil, NotFound("尚未开具发票")
	}
	return s.paymentInvoicePDF(view.Invoice)
}

func (s *Service) AdminPaymentInvoiceFile(actor *model.User, id string) (*PaymentInvoiceFile, error) {
	row, err := s.AdminPaymentInvoice(actor, id)
	if err != nil {
		return nil, err
	}
	return s.paymentInvoicePDF(row)
}

func (s *Service) SendPaymentInvoice(actor *model.User, id string, revision int64) (*model.PaymentInvoiceRequest, error) {
	row, err := s.AdminPaymentInvoice(actor, id)
	if err != nil {
		return nil, err
	}
	if row.Revision != revision {
		return nil, invoiceError(repository.ErrInvoiceChanged)
	}
	if row.Status != "issued" || row.DeliveryStatus == "sending" {
		return nil, invoiceError(repository.ErrInvoiceState)
	}
	file, err := s.paymentInvoicePDF(row)
	if err != nil {
		return nil, err
	}
	mailItem, err := emailtpl.RenderNotice(emailtpl.NoticeEmail{
		Brand: s.authDomain().EmailBrandName(), Subject: "您的电子发票", Heading: "电子发票已开具",
		Lines: []string{"订单：" + row.Order.MerchantOrderNo, "发票号码：" + row.InvoiceNumber, fmt.Sprintf("开票金额：CNY %d.%02d", row.InvoiceAmountFen/100, row.InvoiceAmountFen%100)},
		Tip:   "发票PDF见附件，请妥善保存。",
	})
	if err != nil {
		return nil, err
	}
	claimed, err := s.repo.ClaimPaymentInvoiceDelivery(row.ID, revision)
	if err != nil {
		return nil, invoiceError(err)
	}
	deliveryErr := s.authDomain().SendSystemEmail(auth.EmailDelivery{Purpose: auth.EmailPurposePaymentInvoice, UserID: row.UserID, Recipient: row.Email,
		Mail: auth.OutgoingMail{Subject: mailItem.Subject, Text: mailItem.Text, HTML: mailItem.HTML, Attachments: []auth.MailAttachment{{Name: file.Name, ContentType: "application/pdf", Data: file.Data}}},
	})
	status, detail := "sent", ""
	if deliveryErr != nil {
		status, detail = "failed", "邮件发送失败，请核对邮箱和邮件服务后重试"
		if auth.EmailDeliveryUncertain(deliveryErr) {
			status, detail = "unknown", "邮件发送结果不确定，请核对收件箱后再决定是否重发"
		}
	}
	if err := s.repo.FinishPaymentInvoiceDelivery(row.ID, claimed.SendingToken, status, detail); err != nil {
		return nil, invoiceError(err)
	}
	return s.AdminPaymentInvoice(actor, row.ID)
}
