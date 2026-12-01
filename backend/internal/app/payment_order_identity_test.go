package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"yingce/backend/internal/auth"
	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestPaymentProductRevisionConflictAndOldOrderRecovery(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.TopupProduct{}, &model.PaymentOrder{}, &model.AdminAuditEvent{}); err != nil {
		t.Fatal(err)
	}
	svc := &Service{repo: repository.New(db)}
	product := model.TopupProduct{ID: "product", Name: "Storage", Kind: model.TopupProductKindStorage, Enabled: true, AmountFen: 100, StorageBytes: 10 << 30, Revision: 2}
	if err := db.Create(&product).Error; err != nil {
		t.Fatal(err)
	}
	actor := &model.User{ID: "user"}
	for _, revision := range []int64{0, 1} {
		_, err := svc.CreatePaymentOrder(context.Background(), actor, CreatePaymentOrderRequest{ProductID: product.ID, ProductRevision: revision, ProviderID: "none", IdempotencyKey: "new"})
		var conflict *AppError
		if !errors.As(err, &conflict) || conflict.Status != 409 || conflict.Reason != "payment_product_changed" {
			t.Fatalf("revision=%d err=%v", revision, err)
		}
	}
	order := model.PaymentOrder{ID: "old", ProductID: product.ID, ProductRevision: 1, UserID: actor.ID, IdempotencyKey: "existing", MerchantOrderNo: "old", ProviderID: "none", AmountFen: 80, ReferenceAmountFen: 100, PromotionDisplay: model.TopupPromotionAmount, StorageBytes: 12 << 30, BonusStorageBytes: 2 << 30}
	if err := db.Create(&order).Error; err != nil {
		t.Fatal(err)
	}
	got, err := svc.CreatePaymentOrder(context.Background(), actor, CreatePaymentOrderRequest{ProductID: product.ID, ProductRevision: 2, ProviderID: "none", IdempotencyKey: "existing"})
	if err != nil || got.ID != "old" || got.AmountFen != 80 || got.ProductRevision != 1 || got.ReferenceAmountFen != 100 || got.BonusStorageBytes != 2<<30 {
		t.Fatalf("existing snapshot=%+v err=%v", got, err)
	}
	admin := &model.User{ID: "admin", Role: model.UserRoleAdmin}
	input := TopupProductRequest{Revision: 1, Name: product.Name, Kind: product.Kind, AmountFen: 100, Currency: "CNY", StorageBytes: 10 << 30, Enabled: true}
	if _, err := svc.UpdateTopupProduct(admin, product.ID, input); err == nil {
		t.Fatal("stale administrator update accepted")
	}
	input.Revision = 2
	input.BadgeText, input.BadgeColor = "推荐", "#A17FC3"
	updated, err := svc.UpdateTopupProduct(admin, product.ID, input)
	if err != nil || updated.Revision != 3 || updated.BadgeText != "推荐" || updated.BadgeColor != "#A17FC3" {
		t.Fatalf("updated=%+v err=%v", updated, err)
	}
}

func TestPaymentOrderRetryRecoversConcurrentCommitBeforeRevisionConflict(t *testing.T) {
	for _, scenario := range []string{"same-selection", "disabled-product", "omitted-method", "different-product", "different-provider", "different-method"} {
		t.Run(scenario, func(t *testing.T) {
			db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
			if err != nil {
				t.Fatal(err)
			}
			sqlDB, _ := db.DB()
			t.Cleanup(func() { _ = sqlDB.Close() })
			if err := db.AutoMigrate(&model.TopupProduct{}, &model.PaymentOrder{}); err != nil {
				t.Fatal(err)
			}
			product := model.TopupProduct{ID: "product", Kind: model.TopupProductKindStorage, Enabled: scenario != "disabled-product", Revision: 2, AmountFen: 100, StorageBytes: 10 << 30}
			if err := db.Create(&product).Error; err != nil {
				t.Fatal(err)
			}
			original := model.PaymentOrder{ID: "original", UserID: "user", ProductID: "product", ProductRevision: 1, IdempotencyKey: "retry-key", MerchantOrderNo: "original", ProviderID: "provider", PaymentMethod: "card", ProductKind: model.TopupProductKindStorage, AmountFen: 80, ReferenceAmountFen: 100, StorageBytes: 12 << 30, BonusStorageBytes: 2 << 30, PromotionDisplay: model.TopupPromotionAmount}
			switch scenario {
			case "different-product":
				original.ProductID = "other-product"
			case "different-provider":
				original.ProviderID = "other-provider"
			case "different-method":
				original.PaymentMethod = "other-method"
			}
			missing, committed := false, false
			callback := "test:payment-retry-concurrent-commit"
			if err := db.Callback().Query().After("gorm:query").Register(callback, func(tx *gorm.DB) {
				if tx.Statement.Table == "payment_orders" && errors.Is(tx.Error, gorm.ErrRecordNotFound) {
					missing = true
				}
				if tx.Statement.Table != "topup_products" || !missing || committed {
					return
				}
				committed = true
				if err := tx.Session(&gorm.Session{NewDB: true}).Create(&original).Error; err != nil {
					tx.AddError(err)
				}
			}); err != nil {
				t.Fatal(err)
			}
			defer db.Callback().Query().Remove(callback)
			method := "card"
			if scenario == "omitted-method" {
				method = ""
			}
			svc := &Service{repo: repository.New(db)}
			got, err := svc.CreatePaymentOrder(context.Background(), &model.User{ID: "user"}, CreatePaymentOrderRequest{ProductID: "product", ProductRevision: 1, ProviderID: "provider", Method: method, IdempotencyKey: "retry-key"})
			if !missing || !committed {
				t.Fatal("concurrent-commit window was not exercised")
			}
			if strings.HasPrefix(scenario, "different-") {
				var conflict *AppError
				if !errors.As(err, &conflict) || conflict.Status != 409 || conflict.Reason == "payment_product_changed" || got != nil {
					t.Fatalf("wrong retry conflict: %+v %v", got, err)
				}
			} else if err != nil || got == nil || got.ID != original.ID || got.ProductRevision != 1 || got.AmountFen != 80 || got.StorageBytes != 12<<30 || got.BonusStorageBytes != 2<<30 {
				t.Fatalf("original snapshot was not recovered: %+v %v", got, err)
			}
			var count int64
			if err := db.Model(&model.PaymentOrder{}).Count(&count).Error; err != nil || count != 1 {
				t.Fatalf("duplicate order created: %d %v", count, err)
			}
		})
	}
}

func TestPaymentInvoiceValidationPrivateFileAndExplicitDelivery(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.PaymentOrder{}, &model.PaymentInvoiceRequest{}, &model.SystemSetting{}, &model.EmailLog{}); err != nil {
		t.Fatal(err)
	}
	repo := repository.New(db)
	domain := auth.New(repo, nil, nil)
	svc := &Service{repo: repo, dataDir: t.TempDir(), auth: domain}
	owner, other, admin := &model.User{ID: "owner"}, &model.User{ID: "other"}, &model.User{ID: "admin", Role: model.UserRoleAdmin}
	paid := model.PaymentOrder{ID: "paid", UserID: owner.ID, IdempotencyKey: "paid", MerchantOrderNo: "paid", ProductName: "套餐", ProductKind: model.TopupProductKindStorage, Status: model.PaymentOrderCredited, ChargeAmountFen: 999, ChargeCurrency: "USD"}
	if err := db.Create(&paid).Error; err != nil {
		t.Fatal(err)
	}
	input := PaymentInvoiceApplication{BuyerType: "personal", InvoiceType: "ordinary", Title: "测试抬头", Email: "invoice@example.invalid", Note: "第一行\n第二行"}
	for _, mutate := range []func(*PaymentInvoiceApplication){
		func(r *PaymentInvoiceApplication) { r.InvoiceType = "special" },
		func(r *PaymentInvoiceApplication) { r.Email = "a@example.invalid\r\nBcc:bad@example.invalid" },
		func(r *PaymentInvoiceApplication) { r.BuyerType = "company" },
		func(r *PaymentInvoiceApplication) { r.Title = "" },
	} {
		invalid := input
		mutate(&invalid)
		if _, err := svc.SavePaymentInvoice(owner, paid.ID, invalid); err == nil {
			t.Fatal("invalid invoice accepted")
		}
	}
	row, err := svc.SavePaymentInvoice(owner, paid.ID, input)
	if err != nil || row.Order.ChargeCurrency != "USD" || row.Note != input.Note {
		t.Fatalf("request=%+v %v", row, err)
	}
	if _, err := svc.PaymentInvoiceForOrder(other, paid.ID); err == nil {
		t.Fatal("foreign request readable")
	}
	if _, err := svc.AdminPaymentInvoice(owner, row.ID); err == nil {
		t.Fatal("non-admin read allowed")
	}
	makeUpload := func(contents string) *multipart.FileHeader {
		t.Helper()
		var body bytes.Buffer
		writer := multipart.NewWriter(&body)
		part, err := writer.CreateFormFile("file", "invoice.pdf")
		if err != nil {
			t.Fatal(err)
		}
		if _, err = part.Write([]byte(contents)); err != nil {
			t.Fatal(err)
		}
		if err = writer.Close(); err != nil {
			t.Fatal(err)
		}
		request, err := http.NewRequest(http.MethodPost, "http://example.invalid", &body)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Content-Type", writer.FormDataContentType())
		if err = request.ParseMultipartForm(1 << 20); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = request.MultipartForm.RemoveAll() })
		return request.MultipartForm.File["file"][0]
	}
	pdf := "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF"
	issue := PaymentInvoiceIssue{Revision: row.Revision, InvoiceNumber: "INV001", InvoiceDate: "2026-12-01", InvoiceAmountFen: 7000}
	if _, err := svc.IssuePaymentInvoice(admin, row.ID, issue, makeUpload(pdf)); err == nil {
		t.Fatal("pending request was issued")
	}
	row, err = svc.ReviewPaymentInvoice(admin, row.ID, PaymentInvoiceReview{Revision: row.Revision, Status: "processing"})
	if err != nil {
		t.Fatal(err)
	}
	issue.Revision = row.Revision
	if _, err := svc.IssuePaymentInvoice(admin, row.ID, issue, makeUpload("not a pdf")); err == nil {
		t.Fatal("fake PDF accepted")
	}
	row, err = svc.IssuePaymentInvoice(admin, row.ID, issue, makeUpload(pdf))
	if err != nil || row.Status != "issued" || row.InvoiceAmountFen != 7000 || row.Order.ChargeAmountFen != 999 {
		t.Fatalf("issued=%+v %v", row, err)
	}
	if _, err := svc.SavePaymentInvoice(owner, paid.ID, PaymentInvoiceApplication{Revision: row.Revision, BuyerType: "personal", InvoiceType: "ordinary", Title: "Changed", Email: input.Email}); err == nil {
		t.Fatal("issued title mutable")
	}
	file, err := svc.PaymentInvoiceFile(owner, paid.ID)
	if err != nil || string(file.Data) != pdf {
		t.Fatalf("download=%+v %v", file, err)
	}
	if _, err := svc.PaymentInvoiceFile(other, paid.ID); err == nil {
		t.Fatal("foreign file exposed")
	}
	serialized, _ := json.Marshal(row)
	if bytes.Contains(serialized, []byte("fileKey")) || bytes.Contains(serialized, []byte(row.FileKey)) || bytes.Contains(serialized, []byte(row.FileHash)) {
		t.Fatal("private file metadata exposed")
	}
	encoded, _ := json.Marshal(auth.EmailSettingValue{Enabled: true, Host: "smtp.example.invalid", Port: 587, FromEmail: "noreply@example.invalid"})
	if err := db.Create(&model.SystemSetting{Key: "email", ValueJSON: string(encoded)}).Error; err != nil {
		t.Fatal(err)
	}
	sends := 0
	domain.SetMailSender(func(_ auth.EmailSettingValue, recipient string, message auth.OutgoingMail) error {
		sends++
		if recipient != input.Email || len(message.Attachments) != 1 || string(message.Attachments[0].Data) != pdf {
			t.Fatal("incorrect invoice delivery")
		}
		if sends == 1 {
			return errors.New("private SMTP error")
		}
		return nil
	})
	row, err = svc.SendPaymentInvoice(admin, row.ID, row.Revision)
	if err != nil || row.DeliveryStatus != "failed" || strings.Contains(row.DeliveryError, "private") {
		t.Fatalf("failed=%+v %v", row, err)
	}
	failedRevision := row.Revision
	row, err = svc.SendPaymentInvoice(admin, row.ID, failedRevision)
	if err != nil || row.DeliveryStatus != "sent" || sends != 2 {
		t.Fatalf("sent=%+v %v", row, err)
	}
	if _, err := svc.SendPaymentInvoice(admin, row.ID, failedRevision); err == nil || sends != 2 {
		t.Fatal("stale send duplicated mail")
	}
	stored, err := repo.PaymentInvoice(row.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(svc.dataDir, "payment-invoices", stored.FileKey), []byte("modified"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.PaymentInvoiceFile(owner, paid.ID); err == nil {
		t.Fatal("tampered PDF served")
	}
}

func TestPaymentOrderIdentityOnlyInAdminList(t *testing.T) {
	base := PaymentOrderView{ID: "order", UserID: "user", MerchantOrderNo: "merchant"}
	ordinary, err := json.Marshal(base)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(ordinary), `"user":`) || strings.Contains(string(ordinary), `"email":`) {
		t.Fatalf("ordinary response includes identity: %s", ordinary)
	}
	admin, err := json.Marshal(AdminPaymentOrderView{PaymentOrderView: base, User: &AdminPaymentOrderUser{ID: "user", Username: "alice", DisplayName: "小林", Email: "alice@example.com"}})
	if err != nil {
		t.Fatal(err)
	}
	var result struct {
		ID   string                 `json:"id"`
		User *AdminPaymentOrderUser `json:"user"`
	}
	if err := json.Unmarshal(admin, &result); err != nil {
		t.Fatal(err)
	}
	if result.ID != "order" || result.User == nil || result.User.Email != "alice@example.com" {
		t.Fatalf("invalid admin response: %s", admin)
	}
	missing, err := json.Marshal(AdminPaymentOrderView{PaymentOrderView: base})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(missing), `"user":null`) || !strings.Contains(string(missing), `"userId":"user"`) {
		t.Fatalf("missing user loses original identity: %s", missing)
	}
}
