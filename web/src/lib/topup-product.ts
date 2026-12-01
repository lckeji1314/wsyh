import type { TopupProductKind, TopupPromotionDisplay } from "@/services/api/payments";

type GrantAmounts = {
    kind: TopupProductKind;
    creditsMicrocredits: number;
    storageBytes?: number;
    bonusCreditsMicrocredits?: number;
    bonusStorageBytes?: number;
};

/** The bonus is part of the total grant, never a second payment entitlement. */
export function topupGrantParts(product: GrantAmounts) {
    const total = product.kind === "storage" ? product.storageBytes || 0 : product.creditsMicrocredits;
    const bonus = product.kind === "storage" ? product.bonusStorageBytes || 0 : product.bonusCreditsMicrocredits || 0;
    return { total, base: total - bonus, bonus };
}

export function topupPromotion(product: { amountFen: number; referenceAmountFen?: number; promotionDisplay?: TopupPromotionDisplay }) {
    const referenceAmountFen = product.referenceAmountFen || 0;
    if (!product.promotionDisplay || product.promotionDisplay === "none" || !Number.isSafeInteger(referenceAmountFen) || !Number.isSafeInteger(product.amountFen) || product.amountFen <= 0 || referenceAmountFen <= product.amountFen) return null;
    const savingsAmountFen = referenceAmountFen - product.amountFen;
    const payRatioTenths = Math.ceil((product.amountFen / referenceAmountFen) * 100) / 10;
    if (product.promotionDisplay === "discount" && (payRatioTenths <= 0 || payRatioTenths >= 10)) return null;
    return { referenceAmountFen, savingsAmountFen, discountPercent: Math.floor((savingsAmountFen / referenceAmountFen) * 1000) / 10, payRatioTenths };
}

export function topupBadgeForeground(color: string) {
    if (!/^#[0-9a-f]{6}$/i.test(color)) return null;
    const linear = [1, 3, 5].map((offset) => {
        const value = Number.parseInt(color.slice(offset, offset + 2), 16) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    const luminance = linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
    return luminance > 0.179 ? "#000000" : "#FFFFFF";
}
