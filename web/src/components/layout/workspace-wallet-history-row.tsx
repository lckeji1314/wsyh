import { ArrowLeftRight, LockOpen, ReceiptText, SlidersHorizontal, Sparkles, Ticket } from "lucide-react";
import { useTranslation } from "react-i18next";

import { PaymentInvoiceAction } from "@/components/payment/payment-invoice-dialog";
import { StatusBadge } from "@/components/ui/base/badges";
import { CreditStar } from "@/components/ui/credit-star";
import { formatCredits } from "@/constant/credits";
import { currentLocale } from "@/i18n";
import { generationErrorMessage } from "@/lib/generation-error";
import { cn } from "@/lib/utils";
import type { WalletCreditEntry, WalletHistoryEntry } from "@/services/api/wallet";

const ledgerTitleKeys = {
    consume: "account.wallet.ledger.consume",
    skill_purchase: "account.wallet.ledger.skillPurchase",
    refund: "account.wallet.ledger.refund",
    payment_topup: "account.wallet.ledger.paymentTopup",
    redeem: "account.wallet.ledger.redeem",
    referral_commission: "account.wallet.ledger.referral",
    admin_grant: "account.wallet.ledger.adminAdjustment",
    admin_adjustment: "account.wallet.ledger.adminAdjustment",
    signup_bonus: "account.wallet.ledger.signupBonus",
    team_transfer: "account.wallet.ledger.teamTransfer",
    checkin_bonus: "account.wallet.ledger.checkinBonus",
} satisfies Record<WalletCreditEntry["type"], string>;

const ledgerSceneKeys: Record<string, string> = {
    image: "account.wallet.ledger.scenes.image",
    video: "account.wallet.ledger.scenes.video",
    text: "account.wallet.ledger.scenes.text",
    audio: "account.wallet.ledger.scenes.audio",
    media_parse: "account.wallet.ledger.scenes.media_parse",
    drama: "account.wallet.ledger.scenes.drama",
    ecommerce: "account.wallet.ledger.scenes.ecommerce",
    skill_purchase: "account.wallet.ledger.scenes.skill_purchase",
};

export function WalletHistoryRow({ entry, onInvoice }: { entry: WalletHistoryEntry; onInvoice?: (orderId: string) => void }) {
    const { t } = useTranslation();
    const billing = entry.type === "billing" ? entry : null;
    const positive = entry.type !== "billing" && entry.amountMicrocredits > 0;
    const arkGroup = entry.scene === "ark_asset_group";
    const skillPurchase = entry.type === "skill_purchase" || entry.scene === "skill_purchase";
    const note = entry.note && entry.type !== "team_transfer" ? (arkGroup || skillPurchase ? entry.note : generationErrorMessage(entry.note)) : "";
    const title = arkGroup ? t("account.wallet.ledger.arkAssetGroup") : skillPurchase ? t("account.wallet.ledger.skillPurchase") : entry.type === "billing" ? t("account.wallet.ledger.consume") : t(ledgerTitleKeys[entry.type]);
    let summary = "";
    let detail = "";
    if (billing) {
        const reserved = formatCredits(billing.reservedMicrocredits, 6);
        switch (billing.billingStatus) {
            case "settled":
                summary = t("account.wallet.ledger.actualCharge", { amount: formatCredits(billing.chargedMicrocredits, 6) });
                detail =
                    billing.refundedMicrocredits > 0
                        ? t("account.wallet.ledger.releasedDetail", { reserved, released: formatCredits(billing.refundedMicrocredits, 6) })
                        : billing.chargedMicrocredits > billing.reservedMicrocredits
                          ? t("account.wallet.ledger.supplementDetail", { reserved, supplement: formatCredits(billing.chargedMicrocredits - billing.reservedMicrocredits, 6) })
                          : t("account.wallet.ledger.reservedDetail", { reserved });
                break;
            case "refunded":
                summary = t("account.wallet.ledger.refundedNoCharge");
                detail = t("account.wallet.ledger.releasedDetail", { reserved, released: formatCredits(billing.refundedMicrocredits, 6) });
                break;
            case "uncertain":
                summary = t("account.wallet.ledger.uncertain");
                detail = t("account.wallet.ledger.uncertainDetail", { reserved });
                break;
            case "reserved":
            case "running":
                summary = t("account.wallet.ledger.pending");
                detail = t("account.wallet.ledger.pendingDetail", { reserved });
                break;
        }
    }
    const providerName = entry.type === "payment_topup" ? entry.paymentProviderName || entry.paymentProviderId : undefined;
    const source = providerName ? t("account.wallet.ledger.paymentSource", { channel: providerName }) : "";
    const sceneKey = !arkGroup && entry.scene ? ledgerSceneKeys[entry.scene] : undefined;
    const sceneLabel = !arkGroup && entry.scene ? (sceneKey ? t(sceneKey) : entry.scene) : "";
    const modelLabel = !arkGroup && entry.model ? entry.model : "";
    const hasMeta = Boolean(source || sceneLabel || modelLabel || note);
    const icon =
        entry.type === "redeem" ? (
            <Ticket />
        ) : entry.type === "team_transfer" ? (
            <ArrowLeftRight />
        ) : entry.type === "admin_grant" || entry.type === "admin_adjustment" ? (
            <SlidersHorizontal />
        ) : skillPurchase ? (
            <LockOpen />
        ) : positive ? (
            <CreditStar monochrome />
        ) : billing ? (
            <Sparkles />
        ) : (
            <ReceiptText />
        );

    return (
        <article className={cn("workspace-wallet-ledger-row", billing && "is-billing")}>
            <span className={cn("workspace-wallet-ledger-icon", positive ? "is-income" : "is-consume")} aria-hidden="true">
                {icon}
            </span>
            <div className="workspace-wallet-ledger-body">
                <strong>{summary ? `${title} · ${summary}` : title}</strong>
                {hasMeta ? (
                    <div className="workspace-wallet-ledger-meta">
                        {source ? <span>{source}</span> : null}
                        {sceneLabel ? <span className="workspace-wallet-scene-chip">{sceneLabel}</span> : null}
                        {modelLabel ? <code className="workspace-wallet-model-tag">{modelLabel}</code> : null}
                        {note ? <span>{note}</span> : null}
                    </div>
                ) : null}
                {detail ? <span className="workspace-wallet-ledger-detail">{detail}</span> : null}
            </div>
            <time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString(currentLocale(), { hour12: false })}</time>
            <div className="workspace-wallet-ledger-actions">
                {entry.type === "billing" ? (
                    entry.billingStatus === "settled" ? (
                        <b className="is-consume">{entry.chargedMicrocredits > 0 ? `-${formatCredits(entry.chargedMicrocredits, 6)}` : "0"}</b>
                    ) : entry.billingStatus === "refunded" ? (
                        <StatusBadge size="sm" tone="neutral" label="0" />
                    ) : (
                        <StatusBadge size="sm" tone="warning" label={t(entry.billingStatus === "uncertain" ? "account.wallet.ledger.uncertain" : "account.wallet.ledger.pending")} />
                    )
                ) : (
                    <>
                        <b className={positive ? "is-income" : "is-consume"}>
                            {positive ? "+" : ""}
                            {formatCredits(entry.amountMicrocredits, 6)}
                        </b>
                        {entry.type === "payment_topup" && entry.paymentOrderId && onInvoice ? (
                            <PaymentInvoiceAction eligible={Boolean(entry.invoiceEligible)} status={entry.invoiceStatus} deliveryStatus={entry.invoiceDeliveryStatus} onOpen={() => onInvoice(entry.paymentOrderId!)} />
                        ) : null}
                    </>
                )}
            </div>
        </article>
    );
}
