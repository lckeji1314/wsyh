package app

import (
	"encoding/json"
	"testing"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

func TestPaginationJSONUsesPageSizeCamelCase(t *testing.T) {
	payloads := []any{
		SkillList{TotalCount: 3, HasMore: true, NextOffset: 20, Page: 1, PageSize: 20},
		AdminUserPage{Total: 1, Page: 1, Limit: 20},
		WalletSummary{Total: 1, Page: 1, Limit: 30},
		adminUserLedgerSummary{Total: 1, Page: 1, Limit: 30},
		APICallLogPage{Total: 1, Page: 1, Limit: 50},
	}
	for _, payload := range payloads {
		body, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		var object map[string]json.RawMessage
		if err := json.Unmarshal(body, &object); err != nil {
			t.Fatal(err)
		}
		for _, key := range []string{"page_size", "total_count", "has_more", "next_offset", "limit"} {
			if _, found := object[key]; found {
				t.Fatalf("%T still encodes %s: %s", payload, key, body)
			}
		}
		if _, found := object["pageSize"]; !found {
			t.Fatalf("%T missing pageSize: %s", payload, body)
		}
	}
}

func TestWalletEntryKeepsActualChargeSeparateFromAuthorization(t *testing.T) {
	createdAt := time.Date(2026, 11, 10, 13, 0, 0, 0, time.UTC)
	settledAt := createdAt.Add(time.Minute)
	for _, tc := range []struct {
		name       string
		status     model.BillingStatus
		reserved   int64
		actual     int64
		refund     int64
		amount     int64
		supplement int64
	}{
		{"token difference", model.BillingStatusSettled, 4332, 124, 4208, -124, 0},
		{"fixed price", model.BillingStatusSettled, 1000000, 1000000, 0, -1000000, 0},
		{"supplement", model.BillingStatusSettled, 1000000, 1200000, 0, -1200000, 200000},
		{"zero charge", model.BillingStatusSettled, 1000000, 0, 1000000, 0, 0},
		{"full release", model.BillingStatusRefunded, 1000000, 0, 1000000, 0, 0},
		{"reserved", model.BillingStatusReserved, 1000000, 0, 0, 0, 0},
		{"running", model.BillingStatusRunning, 1000000, 0, 0, 0, 0},
		{"uncertain observed usage", model.BillingStatusUncertain, 1000000, 1200000, 0, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			order := model.BillingOrder{ID: "order-1", Status: tc.status, Model: "test-model", Scene: "text",
				AmountMicrocredits: tc.reserved, ReservedAmountMicrocredits: tc.reserved,
				ActualAmountMicrocredits: tc.actual, RefundedAmountMicrocredits: tc.refund,
				CreatedAt: createdAt, SettledAt: &settledAt, RefundedAt: &settledAt}
			entry := walletEntry(repository.WalletActivity{Order: &order})
			if entry.ID != "billing:order-1" || entry.Type != "billing" || entry.BillingOrderID != order.ID || entry.AmountMicrocredits != tc.amount {
				t.Fatalf("wallet entry = %+v", entry)
			}
			billing := entry.Billing
			charged := int64(0)
			if tc.status == model.BillingStatusSettled {
				charged = tc.actual
			}
			if billing == nil || billing.Status != tc.status || billing.ReservedMicrocredits != tc.reserved || billing.ChargedMicrocredits != charged || billing.RefundedMicrocredits != tc.refund || billing.SupplementMicrocredits != tc.supplement {
				t.Fatalf("billing = %+v", billing)
			}
			wantAt := createdAt
			if tc.status == model.BillingStatusSettled || tc.status == model.BillingStatusRefunded {
				wantAt = settledAt
			}
			if !entry.CreatedAt.Equal(wantAt) || order.ActualAmountMicrocredits != tc.actual {
				t.Fatalf("unexpected event time or order mutation: entry=%+v order=%+v", entry, order)
			}
		})
	}
}

func TestWalletEntryKeepsIndependentIncome(t *testing.T) {
	ledger := model.CreditLedgerEntry{ID: "topup-1", Type: model.CreditLedgerPaymentTopup, AmountMicrocredits: 1234567}
	entry := walletEntry(repository.WalletActivity{Entry: &ledger, Note: "充值到账", PaymentProviderID: "wechat-native"})
	if entry.ID != ledger.ID || entry.Type != "payment_topup" || entry.AmountMicrocredits != 1234567 || entry.Billing != nil || entry.PaymentProviderID != "wechat-native" {
		t.Fatalf("income entry = %+v", entry)
	}
	body, err := json.Marshal(WalletSummary{Entries: []WalletEntry{entry}, Total: 1, Page: 1, Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	var response struct {
		Entries []map[string]json.RawMessage `json:"entries"`
	}
	if err := json.Unmarshal(body, &response); err != nil {
		t.Fatal(err)
	}
	if _, exists := response.Entries[0]["billing"]; exists {
		t.Fatalf("independent income acquired billing details: %s", body)
	}
	if string(response.Entries[0]["paymentProviderId"]) != `"wechat-native"` {
		t.Fatalf("payment source is missing from wallet response: %s", body)
	}
}
