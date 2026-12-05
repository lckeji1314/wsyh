package auth

import (
	"bytes"
	"encoding/base64"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/mail"
	"net/textproto"
	"strings"
	"testing"
	"time"

	"yingce/backend/internal/model"
)

func TestBuildMIMEMessageHasRequiredHeadersAndBothParts(t *testing.T) {
	setting := EmailSettingValue{FromEmail: "noreply@example.com", FromName: "影策", Host: "smtp.example.com"}
	raw := string(buildMIMEMessage(setting, "reader@example.com", OutgoingMail{Subject: "123456 是你的影策注册验证码", Text: "验证码：123456", HTML: "<p>123456</p>"}, time.Date(2026, 11, 6, 10, 0, 0, 0, time.UTC)))
	for _, want := range []string{"\r\nDate: Fri, 06 Nov 2026 10:00:00 +0000\r\n", "\r\nMessage-ID: <", "@example.com>\r\n", "multipart/alternative; boundary=", "Content-Type: text/plain; charset=UTF-8", "Content-Type: text/html; charset=UTF-8", "Auto-Submitted: auto-generated"} {
		if !strings.Contains(raw, want) {
			t.Fatalf("MIME message missing %q:\n%s", want, raw)
		}
	}
	if strings.Contains(raw, "验证码") || !strings.Contains(raw, "Subject: =?UTF-8?q?") {
		t.Fatal("subject must be Q-encoded and body base64-encoded")
	}
}

func TestBuildMIMEMessagePreservesBodyAndPDFAttachment(t *testing.T) {
	pdf := append([]byte("%PDF-1.7\n"), bytes.Repeat([]byte{0, 1, 128, 255}, 40)...)
	for _, html := range []string{"", "<p>发票见附件</p>"} {
		item := OutgoingMail{Subject: "你的发票", Text: "发票见附件", HTML: html, Attachments: []MailAttachment{{Name: "发票 2026.pdf", ContentType: "application/pdf", Data: pdf}}}
		raw := buildMIMEMessage(EmailSettingValue{FromEmail: "sender@example.com", Host: "smtp.example.com"}, "reader@example.com", item, time.Now())
		message, err := mail.ReadMessage(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		kind, params, err := mime.ParseMediaType(message.Header.Get("Content-Type"))
		if err != nil || kind != "multipart/mixed" {
			t.Fatalf("mixed MIME missing: %s, %v", kind, err)
		}
		mixed := multipart.NewReader(message.Body, params["boundary"])
		body, err := mixed.NextPart()
		if err != nil {
			t.Fatal(err)
		}
		bodyKind, bodyParams, err := mime.ParseMediaType(body.Header.Get("Content-Type"))
		if err != nil {
			t.Fatal(err)
		}
		checkPart := func(reader io.Reader, want string) {
			t.Helper()
			got, err := io.ReadAll(base64.NewDecoder(base64.StdEncoding, reader))
			if err != nil || string(got) != want {
				t.Fatalf("body changed: %q, %v", got, err)
			}
		}
		if html == "" {
			if bodyKind != "text/plain" {
				t.Fatalf("plain body changed: %s", bodyKind)
			}
			checkPart(body, item.Text)
		} else {
			if bodyKind != "multipart/alternative" {
				t.Fatalf("alternative body missing: %s", bodyKind)
			}
			alternative := multipart.NewReader(body, bodyParams["boundary"])
			for _, expected := range []struct{ kind, text string }{{"text/plain", item.Text}, {"text/html", item.HTML}} {
				part, err := alternative.NextPart()
				if err != nil {
					t.Fatal(err)
				}
				kind, _, err := mime.ParseMediaType(part.Header.Get("Content-Type"))
				if err != nil || kind != expected.kind {
					t.Fatalf("body type = %s, %v", kind, err)
				}
				checkPart(part, expected.text)
			}
			if _, err := alternative.NextPart(); err != io.EOF {
				t.Fatalf("unexpected alternative part: %v", err)
			}
		}
		attachment, err := mixed.NextPart()
		if err != nil {
			t.Fatal(err)
		}
		kind, params, err = mime.ParseMediaType(attachment.Header.Get("Content-Disposition"))
		if err != nil || kind != "attachment" || params["filename"] != item.Attachments[0].Name {
			t.Fatalf("filename changed: %v, %v", params, err)
		}
		kind, _, err = mime.ParseMediaType(attachment.Header.Get("Content-Type"))
		if err != nil || kind != "application/pdf" || attachment.Header.Get("Content-Transfer-Encoding") != "base64" {
			t.Fatalf("PDF headers invalid: %v", attachment.Header)
		}
		encoded, err := io.ReadAll(attachment)
		if err != nil {
			t.Fatal(err)
		}
		for _, line := range strings.Split(strings.TrimSpace(string(encoded)), "\r\n") {
			if len(line) > 76 {
				t.Fatalf("base64 line exceeds MIME limit: %d", len(line))
			}
		}
		decoded, err := io.ReadAll(base64.NewDecoder(base64.StdEncoding, bytes.NewReader(encoded)))
		if err != nil || !bytes.Equal(decoded, pdf) {
			t.Fatal("PDF attachment bytes changed")
		}
		if _, err := mixed.NextPart(); err != io.EOF {
			t.Fatalf("unexpected mixed part: %v", err)
		}
	}
}

func TestInvoiceEmailDeliveryPreservesAttachmentsAndLogsUnknown(t *testing.T) {
	svc, db := newPasswordResetTestService(t)
	pdf := []byte("%PDF-1.7\nprivate invoice bytes")
	item := OutgoingMail{Subject: "发票已开具", Text: "请查收附件", HTML: "<p>请查收附件</p>", Attachments: []MailAttachment{{Name: "发票.pdf", ContentType: "application/pdf", Data: pdf}}}
	sends := 0
	svc.SetMailSender(func(_ EmailSettingValue, recipient string, got OutgoingMail) error {
		sends++
		if recipient != "reader@example.com" || got.HTML != item.HTML || len(got.Attachments) != 1 || !bytes.Equal(got.Attachments[0].Data, pdf) {
			t.Fatal("mail hook lost invoice contents")
		}
		return &smtpStageError{stage: "finish_data", err: errors.New("lost reply with private invoice bytes")}
	})
	delivery := EmailDelivery{Purpose: EmailPurposePaymentInvoice, UserID: "member", Recipient: "reader@example.com", Mail: item}
	if err := svc.SendSystemEmail(delivery); !EmailDeliveryUncertain(err) {
		t.Fatalf("expected unknown outcome: %v", err)
	}
	page, err := svc.AdminEmailLogs(&model.User{Role: model.UserRoleAdmin}, EmailLogQuery{Purpose: EmailPurposePaymentInvoice, Status: "unknown"}, 1, 20)
	if err != nil || page.Total != 1 || len(page.Logs) != 1 {
		t.Fatalf("unknown log unavailable: %+v, %v", page, err)
	}
	entry := page.Logs[0]
	if entry.UserID != "member" || entry.Stage != "finish_data" || entry.Status != "unknown" || strings.Contains(entry.Reason, "private") || strings.Contains(entry.Reason, item.Attachments[0].Name) {
		t.Fatalf("unsafe or incorrect log: %+v", entry)
	}
	for _, tc := range []struct {
		name   string
		mutate func(*EmailDelivery)
	}{
		{"purpose", func(d *EmailDelivery) { d.Purpose = EmailPurposeTest }},
		{"header", func(d *EmailDelivery) { d.Mail.Attachments[0].Name = "invoice\r\nBcc:other.pdf" }},
		{"path", func(d *EmailDelivery) { d.Mail.Attachments[0].Name = "../invoice.pdf" }},
		{"type", func(d *EmailDelivery) { d.Mail.Attachments[0].ContentType = "text/html" }},
		{"content", func(d *EmailDelivery) { d.Mail.Attachments[0].Data = []byte("not pdf") }},
		{"size", func(d *EmailDelivery) { d.Mail.Attachments[0].Data = append([]byte("%PDF-"), make([]byte, 10<<20)...) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			invalid := delivery
			invalid.Mail.Attachments = append([]MailAttachment(nil), item.Attachments...)
			tc.mutate(&invalid)
			if err := svc.SendSystemEmail(invalid); err == nil || EmailDeliveryUncertain(err) {
				t.Fatalf("invalid attachment accepted: %v", err)
			}
		})
	}
	if sends != 1 {
		t.Fatalf("invalid attachments reached sender: %d", sends)
	}
	var total int64
	if err := db.Model(&model.EmailLog{}).Count(&total).Error; err != nil || total != 7 {
		t.Fatalf("delivery logs = %d, %v", total, err)
	}
}

func TestEmailDeliveryUncertainKeepsSMTPRefusalsDefinite(t *testing.T) {
	for _, tc := range []struct {
		stage   string
		err     error
		unknown bool
	}{
		{"connect", io.EOF, false}, {"data", io.EOF, false}, {"write_body", io.ErrUnexpectedEOF, true}, {"finish_data", io.EOF, true},
		{"finish_data", &textproto.Error{Code: 451, Msg: "try later"}, false}, {"finish_data", &textproto.Error{Code: 550, Msg: "rejected"}, false},
	} {
		if got := EmailDeliveryUncertain(&smtpStageError{stage: tc.stage, err: tc.err}); got != tc.unknown {
			t.Fatalf("stage=%s, error=%v: unknown=%v", tc.stage, tc.err, got)
		}
	}
	if EmailDeliveryUncertain(nil) || EmailDeliveryUncertain(errors.New("connection lost before send")) {
		t.Fatal("unclassified error treated as uncertain delivery")
	}
}

func TestImplicitTLSPortOverridesStartTLS(t *testing.T) {
	for _, tc := range []struct {
		port       int
		encryption string
		want       string
	}{{465, "starttls", "tls"}, {465, "none", "none"}, {587, "starttls", "starttls"}, {587, "tls", "tls"}} {
		if got := smtpEncryption(EmailSettingValue{Port: tc.port, Encryption: tc.encryption}); got != tc.want {
			t.Fatalf("port %d %s => %s, want %s", tc.port, tc.encryption, got, tc.want)
		}
	}
}

func TestPasswordResetRecordsSkipReasonsAndDeliveries(t *testing.T) {
	svc, db := newPasswordResetTestService(t)
	hash, err := HashPassword("old-password")
	if err != nil {
		t.Fatal(err)
	}
	users := []model.User{
		{ID: "oauth-user", Username: "oauth-user", Email: "oauth@example.com", Status: model.UserStatusActive},
		{ID: "member", Username: "member", Email: "member@example.com", Status: model.UserStatusActive, PasswordHash: hash},
		{ID: "broken", Username: "broken", Email: "broken@example.com", Status: model.UserStatusActive, PasswordHash: hash},
	}
	if err := db.Create(&users).Error; err != nil {
		t.Fatal(err)
	}
	svc.SetMailSender(func(_ EmailSettingValue, recipient string, _ OutgoingMail) error {
		if recipient == "broken@example.com" {
			return errors.New("550 mailbox unavailable")
		}
		return nil
	})
	for _, email := range []string{"missing@example.com", "oauth@example.com", "member@example.com", "member@example.com", "broken@example.com"} {
		if err := svc.SendPasswordResetEmailCode(EmailCodeRequest{Email: email}); err != nil {
			t.Fatalf("send %s: %v", email, err)
		}
	}
	var logs []model.EmailLog
	if err := db.Order("created_at, id").Find(&logs).Error; err != nil {
		t.Fatal(err)
	}
	got := map[string][]string{}
	for _, entry := range logs {
		if entry.Purpose != EmailPurposePasswordReset {
			t.Fatalf("purpose = %q", entry.Purpose)
		}
		if strings.ContainsAny(entry.Subject, "0123456789") {
			t.Fatalf("log subject leaks code: %q", entry.Subject)
		}
		got[entry.Recipient] = append(got[entry.Recipient], entry.Status+":"+entry.Reason)
	}
	expect := func(recipient, prefix string, index int) {
		t.Helper()
		if len(got[recipient]) <= index || !strings.HasPrefix(got[recipient][index], prefix) {
			t.Fatalf("%s log[%d] = %v, want prefix %q", recipient, index, got[recipient], prefix)
		}
	}
	expect("missing@example.com", "skipped:该邮箱未绑定任何账号", 0)
	expect("oauth@example.com", "skipped:账号未设置密码", 0)
	expect("member@example.com", "sent:", 0)
	expect("member@example.com", "skipped:60 秒内已发送过", 1)
	expect("broken@example.com", "failed:550 mailbox unavailable", 0)
}
