import { describe, expect, test } from "bun:test";

import { estimatePaymentCharge, parsePaymentRateMicros, paymentOptionsFromProviders } from "@/lib/payment-options";
import type { PaymentProvider } from "@/services/api/payments";
import { topupBadgeForeground, topupGrantParts, topupPromotion } from "@/lib/topup-product";
import { paymentOrderGrantLabel } from "@/lib/payment-order-grant";
import { createPaymentOrder } from "@/services/api/payments";
import { apiClient, ApiError } from "@/services/api/request";

const provider = (overrides: Partial<PaymentProvider>): PaymentProvider => ({
    id: "epay",
    pluginId: "official-payment-epay",
    name: "易支付",
    icon: "assets/icon.svg",
    checkoutMode: "redirect",
    enabled: true,
    pluginEnabled: true,
    configured: true,
    closeAfterMinutes: 10,
    ...overrides,
});

describe("topup offer presentation", () => {
    const credits = (id: string, amountFen: number, total: number) => ({
        id,
        kind: "credits" as const,
        currency: "CNY" as const,
        amountFen,
        creditsMicrocredits: total * 1_000_000,
        bonusCreditsMicrocredits: 0,
        storageBytes: 0,
        storageDurationDays: 0,
    });

    test("bonus remains a subset of a single total grant", () => {
        // 加赠比例以基础额度为分母；赠送仍包含在一次到账总额中。
        expect(topupGrantParts({ ...credits("offer", 1000, 1200), bonusCreditsMicrocredits: 200_000_000 })).toEqual({ total: 1_200_000_000, base: 1_000_000_000, bonus: 200_000_000, bonusPercent: 20 });
        expect(topupGrantParts(credits("no-bonus", 1000, 1000)).bonusPercent).toBe(0);
        expect(paymentOrderGrantLabel({ productKind: "credits", creditsMicrocredits: 1_200_000_000, bonusCreditsMicrocredits: 200_000_000 })).toBe("1,200 积分（含赠送 200）");
        expect(paymentOrderGrantLabel({ productKind: "storage", creditsMicrocredits: 0, storageBytes: 120 * 1024 ** 3, bonusStorageBytes: 20 * 1024 ** 3, storageDurationDays: 30 })).toBe("120 GB 存储空间（含赠送 20 GB） · 30 天，到账起算");
    });

    test("promotions require a real higher reference price and never exaggerate the percentage", () => {
        expect(topupPromotion({ amountFen: 750, referenceAmountFen: 1000, promotionDisplay: "amount" })).toEqual({ referenceAmountFen: 1000, savingsAmountFen: 250, discountPercent: 25, payRatioTenths: 7.5 });
        expect(topupPromotion({ amountFen: 200, referenceAmountFen: 300, promotionDisplay: "discount" })?.discountPercent).toBe(33.3);
        expect(topupPromotion({ amountFen: 750, referenceAmountFen: 1000, promotionDisplay: "none" })).toBeNull();
        expect(topupPromotion({ amountFen: 1000, referenceAmountFen: 750, promotionDisplay: "discount" })).toBeNull();
        expect(topupPromotion({ amountFen: 9999, referenceAmountFen: 10000, promotionDisplay: "discount" })).toBeNull();
    });

    test("badge colors choose readable black or white text and reject alpha", () => {
        for (const color of ["#FFFFFF", "#FFFFCC", "#ff6600"]) expect(topupBadgeForeground(color)).toBe("#000000");
        for (const color of ["#000000", "#123456"]) expect(topupBadgeForeground(color)).toBe("#FFFFFF");
        for (const color of ["", "red", "#FFF", "#12345678", "#12GG56"]) expect(topupBadgeForeground(color)).toBeNull();
    });

    test("checkout sends the confirmed product revision and exposes a changed-product conflict", async () => {
        const original = apiClient.request;
        let captured: unknown;
        apiClient.request = (async (config: unknown) => {
            captured = config;
            return { data: { code: 409, reason: "payment_product_changed", msg: "套餐已更新，请重新确认", data: null }, status: 409, headers: {} };
        }) as typeof apiClient.request;
        try {
            await createPaymentOrder({ productId: "offer", productRevision: 7, providerId: "epay", method: "alipay", idempotencyKey: "same-attempt" }).then(
                () => {
                    throw new Error("Expected revision conflict");
                },
                (error) => {
                    expect(error).toBeInstanceOf(ApiError);
                    expect(error.reason).toBe("payment_product_changed");
                },
            );
            expect(captured).toMatchObject({ method: "post", url: "/payments/orders", data: { productId: "offer", productRevision: 7, idempotencyKey: "same-attempt" } });
        } finally {
            apiClient.request = original;
        }
    });
});

describe("paymentOptionsFromProviders", () => {
    test("expands provider methods into individual options", () => {
        const options = paymentOptionsFromProviders([
            provider({
                settlementCurrency: "CNY",
                methods: [
                    { id: "alipay", name: "支付宝", icon: "brand:alipay" },
                    { id: "wxpay", name: "微信支付" },
                ],
            }),
            provider({ id: "wechat-native", name: "微信支付 Native", icon: "brand:wechat-pay" }),
        ]);
        expect(options.map((item) => item.key)).toEqual(["epay:alipay", "epay:wxpay", "wechat-native"]);
        expect(options[0]).toMatchObject({ providerId: "epay", method: "alipay", name: "支付宝", icon: "brand:alipay", settlementCurrency: "CNY" });
        expect(options[2]).toMatchObject({ providerId: "wechat-native", settlementCurrency: "CNY" });
        expect(options[2].method).toBeUndefined();
    });
});

describe("estimatePaymentCharge", () => {
    test("mirrors backend rounding", () => {
        expect(estimatePaymentCharge(999, "USD", "CNY", "7.2")).toEqual({ amountFen: 7193, currency: "CNY" });
        expect(estimatePaymentCharge(1000, "CNY", "USD", "7.2")).toEqual({ amountFen: 139, currency: "USD" });
        expect(estimatePaymentCharge(100_000_000, "USD", "CNY", "10000")).toEqual({ amountFen: 1_000_000_000_000, currency: "CNY" });
        expect(estimatePaymentCharge(500, "CNY", "CNY")).toEqual({ amountFen: 500, currency: "CNY" });
    });

    test("returns null when conversion is impossible", () => {
        expect(estimatePaymentCharge(999, "USD", "CNY", "")).toBeNull();
        expect(estimatePaymentCharge(1, "CNY", "USD", "10000")).toBeNull();
        expect(estimatePaymentCharge(100, "USD", "EUR", "7")).toBeNull();
    });

    test("parses rates like the backend", () => {
        expect(parsePaymentRateMicros("7.123456")).toBe(BigInt(7_123_456));
        expect(parsePaymentRateMicros("0.000001")).toBe(BigInt(1));
        for (const value of ["0", "1e3", "7.1234567", "10000.1", ".5", "-1"]) expect(parsePaymentRateMicros(value)).toBeNull();
    });
});
