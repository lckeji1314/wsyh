package repository

import (
	"errors"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"yingce/backend/internal/model"
)

var (
	ErrInvoiceChanged = errors.New("发票申请已更新，请刷新后重试")
	ErrInvoiceState   = errors.New("当前发票状态不允许此操作")
	ErrInvoiceOrder   = errors.New("只有本人已成功支付的订单可以申请发票")
)

const invoiceSendingLease = 90 * time.Second

// A crashed SMTP attempt is uncertain, never silently retried.
func expireInvoiceDelivery(query *gorm.DB, now time.Time) error {
	return query.Where("delivery_status = ? AND sending_at <= ?", "sending", now.Add(-invoiceSendingLease)).
		Updates(map[string]any{"delivery_status": "unknown", "delivery_error": "发送结果待确认，请核对收件箱后再决定是否重发", "revision": gorm.Expr("revision + 1"), "updated_at": now}).Error
}

func (r *Repository) PaymentInvoiceSummariesForOrders(userID string, ids []string) (map[string]model.PaymentInvoiceSummary, error) {
	result := make(map[string]model.PaymentInvoiceSummary)
	if userID == "" || len(ids) == 0 {
		return result, nil
	}
	query := r.db.Model(&model.PaymentInvoiceRequest{}).Where("user_id = ? AND payment_order_id IN ?", userID, ids)
	if err := expireInvoiceDelivery(query, time.Now().UTC()); err != nil {
		return nil, err
	}
	var rows []model.PaymentInvoiceSummary
	if err := r.db.Model(&model.PaymentInvoiceRequest{}).Select("id,payment_order_id,revision,status,delivery_status").Where("user_id = ? AND payment_order_id IN ?", userID, ids).Find(&rows).Error; err != nil {
		return nil, err
	}
	for _, row := range rows {
		result[row.PaymentOrderID] = row
	}
	return result, nil
}

func (r *Repository) PaymentInvoiceForOrder(userID, orderID string) (*model.PaymentInvoiceRequest, error) {
	if err := expireInvoiceDelivery(r.db.Model(&model.PaymentInvoiceRequest{}).Where("user_id = ? AND payment_order_id = ?", userID, orderID), time.Now().UTC()); err != nil {
		return nil, err
	}
	var row model.PaymentInvoiceRequest
	if err := r.db.Where("user_id = ? AND payment_order_id = ?", userID, orderID).First(&row).Error; err != nil {
		return nil, err
	}
	if err := r.attachInvoiceOrders([]*model.PaymentInvoiceRequest{&row}); err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) PaymentInvoice(id string) (*model.PaymentInvoiceRequest, error) {
	if err := expireInvoiceDelivery(r.db.Model(&model.PaymentInvoiceRequest{}).Where("id = ?", id), time.Now().UTC()); err != nil {
		return nil, err
	}
	var row model.PaymentInvoiceRequest
	if err := r.db.First(&row, "id = ?", id).Error; err != nil {
		return nil, err
	}
	if err := r.attachInvoiceOrders([]*model.PaymentInvoiceRequest{&row}); err != nil {
		return nil, err
	}
	return &row, nil
}

func (r *Repository) PaymentInvoices(status string, offset, limit int) ([]model.PaymentInvoiceRequest, int64, error) {
	if err := expireInvoiceDelivery(r.db.Model(&model.PaymentInvoiceRequest{}), time.Now().UTC()); err != nil {
		return nil, 0, err
	}
	query := r.db.Model(&model.PaymentInvoiceRequest{})
	if status != "" {
		query = query.Where("status = ?", status)
	}
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	rows := []model.PaymentInvoiceRequest{}
	if err := query.Order("created_at DESC,id DESC").Offset(offset).Limit(limit).Find(&rows).Error; err != nil {
		return nil, 0, err
	}
	pointers := make([]*model.PaymentInvoiceRequest, len(rows))
	for i := range rows {
		pointers[i] = &rows[i]
	}
	return rows, total, r.attachInvoiceOrders(pointers)
}

func (r *Repository) attachInvoiceOrders(rows []*model.PaymentInvoiceRequest) error {
	if len(rows) == 0 {
		return nil
	}
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		ids = append(ids, row.PaymentOrderID)
	}
	var orders []model.PaymentOrder
	if err := r.db.Select("id,user_id,merchant_order_no,product_name,charge_amount_fen,charge_currency,status").Where("id IN ?", ids).Find(&orders).Error; err != nil {
		return err
	}
	byID := make(map[string]model.PaymentOrder, len(orders))
	for _, order := range orders {
		byID[order.ID] = order
	}
	for _, row := range rows {
		order, ok := byID[row.PaymentOrderID]
		if !ok || order.UserID != row.UserID {
			return gorm.ErrRecordNotFound
		}
		row.Order = &model.PaymentInvoiceOrder{ID: order.ID, MerchantOrderNo: order.MerchantOrderNo, ProductName: order.ProductName, ChargeAmountFen: order.ChargeAmountFen, ChargeCurrency: order.ChargeCurrency, Status: order.Status}
	}
	return nil
}

func (r *Repository) SavePaymentInvoiceApplication(userID, orderID string, expectedRevision int64, input model.PaymentInvoiceRequest) (*model.PaymentInvoiceRequest, error) {
	if userID == "" || orderID == "" || expectedRevision < 0 {
		return nil, gorm.ErrInvalidData
	}
	err := r.db.Transaction(func(tx *gorm.DB) error {
		if tx.Dialector.Name() == "sqlite" {
			if err := tx.Exec("UPDATE payment_orders SET status = status WHERE 1 = 0").Error; err != nil {
				return err
			}
		}
		var order model.PaymentOrder
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&order, "id = ? AND user_id = ?", orderID, userID).Error; err != nil {
			return err
		}
		if order.Status != model.PaymentOrderCredited || order.ChargeAmountFen <= 0 || (order.ProductKind != model.TopupProductKindCredits && order.ProductKind != model.TopupProductKindStorage) {
			return ErrInvoiceOrder
		}
		var current model.PaymentInvoiceRequest
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&current, "payment_order_id = ?", orderID).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			if expectedRevision != 0 {
				return ErrInvoiceChanged
			}
			input.ID, input.PaymentOrderID, input.UserID = newRepositoryID(), orderID, userID
			input.Revision, input.Status, input.DeliveryStatus = 1, "pending", "not_sent"
			return tx.Create(&input).Error
		}
		if err != nil {
			return err
		}
		if current.UserID != userID {
			return gorm.ErrRecordNotFound
		}
		if current.Revision != expectedRevision {
			return ErrInvoiceChanged
		}
		if current.Status != "pending" && current.Status != "rejected" {
			return ErrInvoiceState
		}
		return tx.Model(&current).Updates(map[string]any{
			"buyer_type": input.BuyerType, "invoice_type": input.InvoiceType, "title": input.Title, "tax_number": input.TaxNumber,
			"address": input.Address, "phone": input.Phone, "bank_name": input.BankName, "bank_account": input.BankAccount, "email": input.Email, "note": input.Note,
			"status": "pending", "rejection_reason": "", "processed_by": "", "revision": current.Revision + 1, "updated_at": time.Now().UTC(),
		}).Error
	})
	if err != nil {
		return nil, err
	}
	return r.PaymentInvoiceForOrder(userID, orderID)
}

// The service supplies the allowed transition and validated fields.
func (r *Repository) UpdatePaymentInvoice(id string, revision int64, allowed []string, fields map[string]any) error {
	if revision < 1 {
		return ErrInvoiceChanged
	}
	fields["revision"], fields["updated_at"] = revision+1, time.Now().UTC()
	updated := r.db.Model(&model.PaymentInvoiceRequest{}).Where("id = ? AND revision = ? AND status IN ?", id, revision, allowed).Updates(fields)
	if updated.Error != nil {
		return updated.Error
	}
	if updated.RowsAffected != 1 {
		return ErrInvoiceChanged
	}
	return nil
}

func (r *Repository) ClaimPaymentInvoiceDelivery(id string, revision int64) (*model.PaymentInvoiceRequest, error) {
	if revision < 1 {
		return nil, ErrInvoiceChanged
	}
	now, token := time.Now().UTC(), newRepositoryID()
	updated := r.db.Model(&model.PaymentInvoiceRequest{}).Where("id = ? AND revision = ? AND status = ? AND delivery_status IN ?", id, revision, "issued", []string{"not_sent", "sent", "failed", "unknown"}).
		Updates(map[string]any{"delivery_status": "sending", "sending_at": now, "sending_token": token, "delivery_error": "", "revision": revision + 1, "updated_at": now})
	if updated.Error != nil {
		return nil, updated.Error
	}
	if updated.RowsAffected != 1 {
		return nil, ErrInvoiceChanged
	}
	return r.PaymentInvoice(id)
}

func (r *Repository) FinishPaymentInvoiceDelivery(id, token, status, detail string) error {
	if status != "sent" && status != "failed" && status != "unknown" {
		return gorm.ErrInvalidData
	}
	now := time.Now().UTC()
	fields := map[string]any{"delivery_status": status, "delivery_error": detail, "revision": gorm.Expr("revision + 1"), "updated_at": now}
	if status == "sent" {
		fields["sent_at"] = now
	}
	updated := r.db.Model(&model.PaymentInvoiceRequest{}).Where("id = ? AND sending_token = ? AND delivery_status = ?", id, token, "sending").Updates(fields)
	if updated.Error != nil {
		return updated.Error
	}
	if updated.RowsAffected != 1 {
		return ErrInvoiceChanged
	}
	return nil
}
