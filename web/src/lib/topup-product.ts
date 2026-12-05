import type { PaymentCurrency, TopupCardTheme, TopupProductKind, TopupPromotionDisplay } from "@/services/api/payments";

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
    const base = Math.max(0, total - bonus);
    const bonusPercent = base > 0 && bonus > 0 ? Math.round((bonus / base) * 100) : 0;
    return { total, base, bonus, bonusPercent };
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

export function normalizeTopupCardTheme(theme?: string | null): TopupCardTheme {
    const normalized = (theme || "").trim().toLowerCase();
    if (normalized === "popular" || normalized === "vip" || normalized === "flash") return normalized;
    return "standard";
}

export function topupUnitPrice(product: GrantAmounts & { amountFen: number; currency: PaymentCurrency }) {
    if (!Number.isFinite(product.amountFen) || product.amountFen <= 0) return null;
    const majorAmount = product.amountFen / 100;
    if (product.kind === "storage") {
        const totalGB = (product.storageBytes || 0) / 1024 ** 3;
        if (totalGB <= 0) return null;
        return { unit: "GB" as const, value: majorAmount / totalGB, currency: product.currency };
    }
    const totalCredits = product.creditsMicrocredits / 1_000_000;
    if (totalCredits <= 0) return null;
    return { unit: "credit" as const, value: majorAmount / totalCredits, currency: product.currency };
}

export function topupTimedCountdownParts(targetIso: string | undefined, now: number) {
    if (!targetIso) return null;
    const target = Date.parse(targetIso);
    if (!Number.isFinite(target) || target <= now) return null;
    const totalSeconds = Math.max(1, Math.ceil((target - now) / 1000));
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const clock = `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
    return { totalSeconds, days, hours, minutes, seconds, clock };
}
