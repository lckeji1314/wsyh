import type { TopupCardTheme, TopupProductKind } from "@/services/api/payments";

type GrantAmounts = {
    kind: TopupProductKind;
    creditsMicrocredits: number;
    storageBytes?: number;
    bonusCreditsMicrocredits?: number;
    bonusStorageBytes?: number;
};

export function normalizeTopupCardTheme(theme?: string): TopupCardTheme {
    if (theme === "popular" || theme === "flash" || theme === "vip") return theme;
    return "standard";
}

export function topupValueTier(bonusPercent: number, discountPercent = 0): "base" | "mid" | "high" {
    if (bonusPercent >= 30 || discountPercent >= 25) return "high";
    if (bonusPercent >= 15 || discountPercent >= 15) return "mid";
    return "base";
}

export function topupStockProgress(stockRemaining?: number, stockTotal?: number) {
    if (!stockTotal || stockTotal <= 0) return null;
    const remaining = Math.max(0, Math.min(stockTotal, stockRemaining ?? 0));
    const ratio = remaining / stockTotal;
    const percent = Math.max(remaining > 0 ? 4 : 0, Math.min(100, Math.round(ratio * 100)));
    return { remaining, total: stockTotal, ratio, percent, low: ratio <= 0.2 };
}

function formatUnitMajor(value: number, currency?: string) {
    const symbol = currency === "USD" ? "$" : "¥";
    const digits = value >= 1 ? 2 : value >= 0.01 ? 3 : 4;
    const raw = value.toFixed(digits);
    const trimmed = digits > 2 ? raw.replace(/0+$/, "").replace(/\.(\d)$/, ".$10") : raw;
    return `${symbol}${trimmed}`;
}

export function topupUnitPrice(product: { kind: TopupProductKind; amountFen: number; currency?: string; creditsMicrocredits: number; storageBytes?: number }) {
    if (!Number.isFinite(product.amountFen) || product.amountFen <= 0) return null;
    const amountMajor = product.amountFen / 100;
    if (product.kind === "storage") {
        const gb = (product.storageBytes || 0) / 1024 ** 3;
        if (gb <= 0) return null;
        return { unit: "gb" as const, formatted: formatUnitMajor(amountMajor / gb, product.currency) };
    }
    const credits = product.creditsMicrocredits / 1_000_000;
    if (credits <= 0) return null;
    return { unit: "credit" as const, formatted: formatUnitMajor(amountMajor / credits, product.currency) };
}

/** The bonus is part of the total grant, never a second payment entitlement. */
export function topupGrantParts(product: GrantAmounts) {
    const total = product.kind === "storage" ? product.storageBytes || 0 : product.creditsMicrocredits;
    const bonus = product.kind === "storage" ? product.bonusStorageBytes || 0 : product.bonusCreditsMicrocredits || 0;
    const base = Math.max(0, total - bonus);
    const bonusPercent = base > 0 && bonus > 0 ? Math.round((bonus / base) * 100) : 0;
    return { total, base, bonus, bonusPercent };
}

export function topupPromotion(product: { amountFen: number; referenceAmountFen?: number }) {
    const referenceAmountFen = product.referenceAmountFen ?? 0;
    if (!Number.isSafeInteger(referenceAmountFen) || !Number.isSafeInteger(product.amountFen) || product.amountFen <= 0 || referenceAmountFen <= product.amountFen) return null;
    const savingsAmountFen = referenceAmountFen - product.amountFen;
    const payRatioTenths = Math.ceil((product.amountFen * 100) / referenceAmountFen) / 10;
    return { referenceAmountFen, savingsAmountFen, discountPercent: Math.floor((savingsAmountFen * 1000) / referenceAmountFen) / 10, payRatioTenths };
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
