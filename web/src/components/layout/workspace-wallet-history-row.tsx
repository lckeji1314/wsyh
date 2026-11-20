import { ChevronDown, Coins, CreditCard } from "lucide-react";
import { useTranslation } from "react-i18next";

import { formatCredits } from "@/constant/credits";
import { currentLocale } from "@/i18n";
import { generationErrorMessage } from "@/lib/generation-error";
import { cn } from "@/lib/utils";
import type { CreditLedgerEntry, WalletEntry } from "@/services/api/wallet";

const ledgerTitleKeys = {
    consume: "account.wallet.ledger.consume",
    refund: "account.wallet.ledger.refund",
    payment_topup: "account.wallet.ledger.paymentTopup",
    redeem: "account.wallet.ledger.redeem",
    referral_commission: "account.wallet.ledger.referral",
    admin_grant: "account.wallet.ledger.adminAdjustment",
    admin_adjustment: "account.wallet.ledger.adminAdjustment",
    signup_bonus: "account.wallet.ledger.signupBonus",
    team_transfer: "account.wallet.ledger.teamTransfer",
    checkin_bonus: "account.wallet.ledger.checkinBonus",
} satisfies Record<CreditLedgerEntry["type"], string>;

export function WalletHistoryRow({ entry }: { entry: WalletEntry }) {
    const { t } = useTranslation();
    const positive = entry.amountMicrocredits > 0;
    // 方舟素材组费用不是模型调用：标题按场景显示，说明只展示组名或退回原因。
    const arkGroup = entry.scene === "ark_asset_group";
    const note = entry.note && entry.type !== "team_transfer" ? (arkGroup ? entry.note : generationErrorMessage(entry.note)) : "";
    const title = arkGroup ? t("account.wallet.ledger.arkAssetGroup") : entry.type === "billing" ? t("account.wallet.ledger.consume") : t(ledgerTitleKeys[entry.type]);
    const providerName = entry.type === "payment_topup" ? entry.paymentProviderName || entry.paymentProviderId : undefined;
    const source = providerName ? t("account.wallet.ledger.paymentSource", { channel: providerName }) : "";
    const description = (arkGroup ? [note] : [source, entry.scene, entry.model, note]).filter(Boolean).join(" · ") || t("account.wallet.ledger.change");
    const createdAt = new Date(entry.createdAt).toLocaleString(currentLocale(), { hour12: false });
    if (entry.type === "billing" && entry.billing) {
        const billing = entry.billing;
        const settled = billing.status === "settled";
        const refunded = billing.status === "refunded";
        const status = settled ? t("account.wallet.ledger.actualCharge") : refunded ? t("account.wallet.ledger.released") : billing.status === "uncertain" ? t("account.wallet.ledger.pendingReview") : t("account.wallet.ledger.held");
        const amount = settled ? entry.amountMicrocredits : refunded ? 0 : billing.reservedMicrocredits;
        return (
            <details className="workspace-wallet-billing">
                <summary className="workspace-wallet-ledger-row workspace-wallet-billing-summary">
                    <span className="workspace-wallet-ledger-icon is-consume">
                        <CreditCard aria-hidden="true" />
                    </span>
                    <span className="workspace-wallet-ledger-info">
                        <span className="workspace-wallet-billing-title">
                            <strong>{title}</strong>
                            <span className="workspace-wallet-billing-toggle">
                                {t("account.wallet.ledger.details")}
                                <ChevronDown aria-hidden="true" />
                            </span>
                        </span>
                        <span>{description}</span>
                    </span>
                    <time dateTime={entry.createdAt}>{createdAt}</time>
                    <span className="workspace-wallet-billing-amount">
                        <span>{status}</span>
                        <b className="is-consume">{formatCredits(amount, 6)}</b>
                    </span>
                </summary>
                <dl className="workspace-wallet-billing-detail">
                    <dt>{t("account.wallet.ledger.preauthorized")}</dt>
                    <dd>{formatCredits(billing.reservedMicrocredits, 6)}</dd>
                    <dt>{t("account.wallet.ledger.actualCharge")}</dt>
                    <dd>{settled || refunded ? formatCredits(billing.chargedMicrocredits, 6) : t("account.wallet.ledger.pendingSettlement")}</dd>
                    {billing.refundedMicrocredits > 0 && (
                        <>
                            <dt>{t("account.wallet.ledger.releasedAmount")}</dt>
                            <dd>{formatCredits(billing.refundedMicrocredits, 6)}</dd>
                        </>
                    )}
                    {billing.supplementMicrocredits > 0 && (
                        <>
                            <dt>{t("account.wallet.ledger.supplement")}</dt>
                            <dd>{formatCredits(billing.supplementMicrocredits, 6)}</dd>
                        </>
                    )}
                    <dt>{t("account.wallet.ledger.orderId")}</dt>
                    <dd>{entry.billingOrderId}</dd>
                </dl>
            </details>
        );
    }
    return (
        <article className="workspace-wallet-ledger-row">
            <span className={cn("workspace-wallet-ledger-icon", positive ? "is-income" : "is-consume")}>{positive ? <Coins /> : <CreditCard />}</span>
            <div>
                <strong>{title}</strong>
                <span>{description}</span>
            </div>
            <time dateTime={entry.createdAt}>{createdAt}</time>
            <b className={positive ? "is-income" : "is-consume"}>
                {positive ? "+" : ""}
                {formatCredits(entry.amountMicrocredits, 6)}
            </b>
        </article>
    );
}
