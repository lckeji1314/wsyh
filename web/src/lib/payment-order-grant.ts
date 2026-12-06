import { formatCredits } from "@/constant/credits";
import { formatStorageCapacity } from "@/lib/account-storage-usage";
import { topupGrantParts } from "@/lib/topup-product";
import type { PaymentOrder } from "@/services/api/payments";
import { translate } from "@/i18n";

/** 订单发放的权益描述：积分数量或扩容容量与有效期。 */
export function paymentOrderGrantLabel(
    order: Pick<PaymentOrder, "productKind" | "creditsMicrocredits" | "storageBytes" | "storageDurationDays" | "membershipDays" | "membershipGroup"> & Partial<Pick<PaymentOrder, "bonusCreditsMicrocredits" | "bonusStorageBytes">>,
) {
    if (order.productKind === "membership") return translate("membership.offer", { days: order.membershipDays, group: order.membershipGroup, credits: formatCredits(order.creditsMicrocredits, 6) });
    const parts = topupGrantParts({ ...order, kind: order.productKind });
    if (order.productKind === "storage") {
        const bonus = parts.bonus > 0 ? `（含赠送 ${formatStorageCapacity(parts.bonus)}）` : "";
        return `${formatStorageCapacity(parts.total)} 存储空间${bonus} · ${order.storageDurationDays ? `${order.storageDurationDays} 天，到账起算` : "永久有效"}`;
    }
    return `${formatCredits(parts.total, 6)} 积分${parts.bonus > 0 ? `（含赠送 ${formatCredits(parts.bonus, 6)}）` : ""}`;
}
