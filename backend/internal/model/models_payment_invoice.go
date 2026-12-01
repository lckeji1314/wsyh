package model

import "time"

type PaymentInvoiceOrder struct {
	ID              string             `json:"id"`
	MerchantOrderNo string             `json:"merchantOrderNo"`
	ProductName     string             `json:"productName"`
	ChargeAmountFen int64              `json:"chargeAmountFen"`
	ChargeCurrency  string             `json:"chargeCurrency"`
	Status          PaymentOrderStatus `json:"status"`
}

type PaymentInvoiceSummary struct {
	ID             string `json:"id"`
	PaymentOrderID string `json:"paymentOrderId"`
	Revision       int64  `json:"revision"`
	Status         string `json:"status"`
	DeliveryStatus string `json:"deliveryStatus"`
}

// Invoice requests belong to the paying user; a company title grants no team access.
type PaymentInvoiceRequest struct {
	ID               string               `json:"id" gorm:"primaryKey;size:36"`
	PaymentOrderID   string               `json:"paymentOrderId" gorm:"size:36;not null;uniqueIndex"`
	UserID           string               `json:"userId" gorm:"size:36;not null;index"`
	Revision         int64                `json:"revision" gorm:"not null;default:1"`
	BuyerType        string               `json:"buyerType" gorm:"size:16;not null"`
	InvoiceType      string               `json:"invoiceType" gorm:"size:16;not null"`
	Title            string               `json:"title" gorm:"size:200;not null"`
	TaxNumber        string               `json:"taxNumber" gorm:"size:40"`
	Address          string               `json:"address" gorm:"size:300"`
	Phone            string               `json:"phone" gorm:"size:60"`
	BankName         string               `json:"bankName" gorm:"size:200"`
	BankAccount      string               `json:"bankAccount" gorm:"size:80"`
	Email            string               `json:"email" gorm:"size:254;not null"`
	Note             string               `json:"note" gorm:"size:1000"`
	Status           string               `json:"status" gorm:"size:16;not null;index"`
	RejectionReason  string               `json:"rejectionReason" gorm:"size:1000"`
	InvoiceNumber    string               `json:"invoiceNumber" gorm:"size:80"`
	InvoiceDate      string               `json:"invoiceDate" gorm:"size:10"`
	InvoiceAmountFen int64                `json:"invoiceAmountFen" gorm:"not null;default:0"`
	FileKey          string               `json:"-" gorm:"size:80"`
	FileHash         string               `json:"-" gorm:"size:64"`
	FileName         string               `json:"fileName" gorm:"size:160"`
	FileSize         int64                `json:"fileSize" gorm:"not null;default:0"`
	ProcessedBy      string               `json:"-" gorm:"size:36"`
	DeliveryStatus   string               `json:"deliveryStatus" gorm:"size:16;not null;index"`
	DeliveryError    string               `json:"deliveryError" gorm:"size:500"`
	SendingToken     string               `json:"-" gorm:"size:36"`
	SendingAt        *time.Time           `json:"-" gorm:"index"`
	IssuedAt         *time.Time           `json:"issuedAt,omitempty"`
	SentAt           *time.Time           `json:"sentAt,omitempty"`
	CreatedAt        time.Time            `json:"createdAt"`
	UpdatedAt        time.Time            `json:"updatedAt"`
	Order            *PaymentInvoiceOrder `json:"order" gorm:"-"`
}
