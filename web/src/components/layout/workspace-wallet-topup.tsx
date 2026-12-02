import { Button, Skeleton } from "antd";
import { Check, ChevronDown, CircleAlert, Coins, FolderOpen, HardDrive } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Trans, useTranslation } from "react-i18next";

import { PaymentBrandIcon } from "@/components/payment-brand-icons";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { Select } from "@/components/ui/base/select";
import { formatCredits } from "@/constant/credits";
import { currentLocale, translate } from "@/i18n";
import { accountStorageMeter, accountStorageStateMessage, formatStorageCapacity, formatStorageDate } from "@/lib/account-storage-usage";
import { estimatePaymentCharge, type PaymentOption } from "@/lib/payment-options";
import { topupBadgeForeground, topupGrantParts, topupPromotion } from "@/lib/topup-product";
import { cn } from "@/lib/utils";
import { formatPaymentAmount, type TopupProduct, type TopupProductKind } from "@/services/api/payments";
import type { AccountFileStorageUsage } from "@/services/api/resources";
import { storageGrantActive, type UserStorageGrant } from "@/services/api/storage-grants";
import "./workspace-wallet-topup.css";

const SALE_TIME_FORMAT: Intl.DateTimeFormatOptions = { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" };

export function topupProductValue(product: TopupProduct) {
    return product.kind === "storage" ? `+${formatStorageCapacity(product.storageBytes)}` : translate("account.wallet.topup.creditsValue", { amount: formatCredits(product.creditsMicrocredits, 6) });
}

/** A server sale window also closes locally at its boundary while the catalog refreshes. */
function saleState(product: TopupProduct, now: number) {
    if (product.saleStrategy !== "timed") return product.saleStatus;
    if (product.saleStartAt && Date.parse(product.saleStartAt) > now) return "upcoming";
    if (product.saleEndAt && Date.parse(product.saleEndAt) <= now) return "ended";
    return product.saleStatus;
}
export function topupProductPurchasable(product: TopupProduct, now: number) {
    const state = saleState(product, now);
    return product.canPurchase && state !== "upcoming" && state !== "ended" && state !== "sold_out";
}
function availabilityLabel(product: TopupProduct, now: number) {
    const state = saleState(product, now);
    const date = (value?: string) => (value ? new Date(value).toLocaleString(currentLocale(), SALE_TIME_FORMAT) : translate("account.wallet.topup.tbd"));
    if (state === "upcoming") return translate("account.wallet.topup.startsAt", { time: date(product.saleStartAt) });
    if (state === "ended") return translate("account.wallet.topup.ended");
    if (state === "sold_out") return translate("account.wallet.topup.soldOut");
    if (product.saleStrategy === "inventory") return translate("account.wallet.topup.stockRemaining", { count: product.stockRemaining ?? 0 });
    if (product.saleStrategy === "periodic") return translate("account.wallet.topup.periodicLimit", { days: product.periodDays, limit: product.periodPurchaseLimit });
    if (product.saleStrategy === "timed" && product.saleEndAt) return translate("account.wallet.topup.endsAt", { time: date(product.saleEndAt) });
    return !product.canPurchase ? translate("account.wallet.topup.notAvailable") : "";
}
function promotionLabel(product: TopupProduct) {
    const promotion = topupPromotion(product);
    if (!promotion) return "";
    return product.promotionDisplay === "discount"
        ? translate("account.wallet.topup.discountValue", { discount: (currentLocale() === "zh-CN" ? promotion.payRatioTenths : promotion.discountPercent).toLocaleString(currentLocale(), { maximumFractionDigits: 1 }) })
        : translate("account.wallet.topup.saveAmount", { amount: compactProductPrice(promotion.savingsAmountFen, product.currency) });
}
function compactProductPrice(amountFen: number, currency: string) {
    return new Intl.NumberFormat(currentLocale(), { style: "currency", currency, minimumFractionDigits: amountFen % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 }).format(amountFen / 100);
}
function grantPartValue(product: TopupProduct, amount: number) {
    return product.kind === "storage" ? formatStorageCapacity(amount) : translate("account.wallet.topup.creditsValue", { amount: formatCredits(amount, 6) });
}

function ProductCard({ product, selected, busy, now, onSelect }: { product: TopupProduct; selected: boolean; busy: boolean; now: number; onSelect: () => void }) {
    const { t } = useTranslation();
    const available = topupProductPurchasable(product, now);
    const availability = availabilityLabel(product, now);
    const grant = topupGrantParts(product);
    const promotion = topupPromotion(product);
    const badgeInk = topupBadgeForeground(product.badgeColor);
    const duration = product.kind === "storage" ? (product.storageDurationDays ? t("account.wallet.topup.storageTerm", { days: product.storageDurationDays }) : t("account.wallet.topup.permanent")) : "";
    const bonus = grant.bonus > 0 ? t("account.wallet.topup.bonusIncluded", { bonus: grantPartValue(product, grant.bonus) }) : "";
    const label = [product.name, compactProductPrice(product.amountFen, product.currency), topupProductValue(product), bonus, promotionLabel(product), duration, availability].filter(Boolean).join("，");
    return (
        <button type="button" className={cn("wallet-topup-card", product.featured && "is-featured", selected && "is-selected")} aria-label={label} aria-pressed={selected} disabled={!available || busy} onClick={onSelect}>
            <span className="wallet-topup-card-header">
                {product.badgeText ? (
                    <span className="wallet-topup-card-badges">
                        <span className="wallet-topup-chip is-custom" style={badgeInk ? ({ "--wallet-badge-bg": product.badgeColor, "--wallet-badge-fg": badgeInk } as CSSProperties) : undefined}>
                            {product.badgeText}
                        </span>
                    </span>
                ) : null}
                <span className="wallet-topup-card-status">
                    {product.featured ? <span className="wallet-topup-chip is-featured">{t("account.wallet.topup.recommended")}</span> : null}
                    <span className="wallet-topup-selection" aria-hidden="true">
                        {selected ? <Check /> : null}
                    </span>
                </span>
            </span>
            <span className="wallet-topup-price-line">
                <strong>{compactProductPrice(product.amountFen, product.currency)}</strong>
                {promotion ? <del aria-label={t("account.wallet.topup.referencePrice")}>{compactProductPrice(promotion.referenceAmountFen, product.currency)}</del> : null}
                {promotion ? <span className="wallet-topup-promotion">{promotionLabel(product)}</span> : null}
            </span>
            <span className="wallet-topup-card-grant">
                <span className="wallet-topup-card-value">{topupProductValue(product)}</span>
                {bonus ? <span className="wallet-topup-grant-bonus">{bonus}</span> : null}
            </span>
            {duration ? <span className="wallet-topup-duration">{duration}</span> : null}
            {availability ? <span className="wallet-topup-availability">{availability}</span> : null}
        </button>
    );
}

function StorageSummary({ usage, grants, onCleanAssets }: { usage?: AccountFileStorageUsage; grants: UserStorageGrant[]; onCleanAssets: () => void }) {
    const { t } = useTranslation();
    const meter = accountStorageMeter(usage);
    const stateMessage = accountStorageStateMessage(meter);
    const activeGrants = grants.filter((grant) => storageGrantActive(grant));
    return (
        <div className="wallet-topup-storage">
            <div className="wallet-topup-storage-usage">
                <span>
                    <Trans i18nKey="account.wallet.topup.used" values={{ used: usage ? meter.usedLabel : "--", total: usage ? meter.totalLabel : "--" }} components={{ b: <b /> }} />
                </span>
                <span
                    className={cn("wallet-topup-storage-track", meter.tone !== "ok" && `is-${meter.tone}`)}
                    role="progressbar"
                    aria-label={t("account.layout.storage.progress")}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(meter.percent)}
                >
                    <span style={{ width: `${meter.percent}%` }} />
                </span>
                <span>{meter.purchasedLabel ? t("account.wallet.topup.basePurchased", { base: meter.baseLabel, purchased: meter.purchasedLabel }) : t("account.wallet.topup.base", { size: meter.baseLabel })}</span>
            </div>
            {stateMessage ? (
                <div className="wallet-topup-storage-alert" role="status">
                    <CircleAlert aria-hidden="true" />
                    <span>{stateMessage}</span>
                    <Button size="small" icon={<FolderOpen />} onClick={onCleanAssets}>
                        {t("account.layout.storageNotice.cleanUp")}
                    </Button>
                </div>
            ) : null}
            {activeGrants.length ? (
                <details className="wallet-topup-grants">
                    <summary>
                        {t("account.wallet.topup.activeGrants")} <ChevronDown aria-hidden="true" />
                    </summary>
                    <ul>
                        {activeGrants.map((grant) => (
                            <li key={grant.id}>
                                +{formatStorageCapacity(grant.bytes)} · {grant.expiresAt ? t("account.wallet.topup.expiresAt", { date: formatStorageDate(grant.expiresAt) }) : t("account.wallet.topup.permanent")}
                            </li>
                        ))}
                    </ul>
                </details>
            ) : null}
        </div>
    );
}

export function WalletTopupPanel({
    loading,
    error,
    products,
    paymentOptions,
    usdCnyRate,
    activeKind,
    onKindChange,
    creditsEnabled,
    selectedProduct,
    onSelectProduct,
    selectedOptionKey,
    onSelectOption,
    creating,
    onPay,
    onRefresh,
    storageUsage,
    storageGrants,
    onCleanAssets,
}: {
    loading: boolean;
    error: string;
    products: TopupProduct[];
    paymentOptions: PaymentOption[];
    usdCnyRate?: string;
    activeKind: TopupProductKind;
    onKindChange: (kind: TopupProductKind) => void;
    creditsEnabled: boolean;
    selectedProduct?: TopupProduct;
    onSelectProduct: (id: string) => void;
    selectedOptionKey: string;
    onSelectOption: (key: string) => void;
    creating: boolean;
    onPay: () => void;
    onRefresh: () => void;
    storageUsage?: AccountFileStorageUsage;
    storageGrants: UserStorageGrant[];
    onCleanAssets: () => void;
}) {
    const { t } = useTranslation();
    const [now, setNow] = useState(Date.now);
    const onRefreshRef = useRef(onRefresh);
    onRefreshRef.current = onRefresh;
    useEffect(() => {
        const current = Date.now();
        setNow(current);
        const next = Math.min(
            ...products
                .filter((product) => product.saleStrategy === "timed")
                .flatMap((product) => [product.saleStartAt, product.saleEndAt])
                .map((value) => (value ? Date.parse(value) : NaN))
                .filter((value) => value > current),
        );
        if (!Number.isFinite(next)) return;
        const timer = window.setTimeout(
            () => {
                setNow(Date.now());
                onRefreshRef.current();
            },
            Math.min(next - current + 50, 2_147_000_000),
        );
        return () => window.clearTimeout(timer);
    }, [products]);
    const visible = products.filter((product) => product.kind === activeKind);
    const selected = selectedProduct?.kind === activeKind ? selectedProduct : undefined;
    const option = paymentOptions.find((item) => item.key === selectedOptionKey);
    const chargeFor = (item: PaymentOption) => (selected ? estimatePaymentCharge(selected.amountFen, selected.currency, item.settlementCurrency, usdCnyRate) : null);
    const charge = option ? chargeFor(option) : null;
    const canPay = Boolean(selected && topupProductPurchasable(selected, now) && charge && !error && !loading);
    return (
        <div className={cn("workspace-wallet-content", "wallet-topup", `is-${activeKind}`)}>
            <div className="wallet-topup-toolbar">
                <SegmentedControl
                    ariaLabel={t("account.wallet.topup.category")}
                    disabled={creating}
                    value={activeKind}
                    onChange={onKindChange}
                    options={[
                        ...(creditsEnabled ? [{ value: "credits" as const, label: t("account.wallet.topup.kinds.credits.group"), icon: <Coins aria-hidden="true" /> }] : []),
                        { value: "storage", label: t("account.wallet.topup.kinds.storage.group"), icon: <HardDrive aria-hidden="true" /> },
                    ]}
                />
            </div>
            {error ? (
                <div className="wallet-topup-error" role="alert">
                    <CircleAlert aria-hidden="true" />
                    <span>{error}</span>
                    <Button onClick={onRefresh} loading={loading}>
                        {t("common.retry")}
                    </Button>
                </div>
            ) : null}
            <div className="wallet-topup-body">
                <section className="wallet-topup-groups" aria-label={t(`account.wallet.topup.kinds.${activeKind}.group`)}>
                    {activeKind === "storage" ? <StorageSummary usage={storageUsage} grants={storageGrants} onCleanAssets={onCleanAssets} /> : null}
                    {loading && !products.length ? (
                        <Skeleton active paragraph={{ rows: 4 }} />
                    ) : visible.length ? (
                        <div className="wallet-topup-grid">
                            {visible.map((product) => (
                                <ProductCard key={product.id} product={product} selected={selected?.id === product.id} busy={creating || loading} now={now} onSelect={() => onSelectProduct(product.id)} />
                            ))}
                        </div>
                    ) : !error ? (
                        <div className="wallet-topup-group-empty">
                            <CircleAlert aria-hidden="true" />
                            <strong>{t(`account.wallet.topup.kinds.${activeKind}.empty`)}</strong>
                            <span>{t("account.wallet.topup.emptyCategoryHint")}</span>
                        </div>
                    ) : null}
                </section>
            </div>
            <div className="wallet-topup-payment">
                <footer className="wallet-topup-pay">
                    <div className="wallet-topup-pay-amount" aria-live="polite">
                        <span>{t("account.wallet.topup.totalDue")}</span>
                        <strong>{charge ? formatPaymentAmount(charge.amountFen, charge.currency) : "—"}</strong>
                    </div>
                    <div className="wallet-topup-pay-options">
                        <fieldset className="wallet-topup-payment-options" aria-label={t("account.wallet.topup.paymentMethod")}>
                            {paymentOptions.map((item) => (
                                <label key={item.key} className={cn(selectedOptionKey === item.key && "is-selected", (!chargeFor(item) || creating) && "is-disabled")}>
                                    <input type="radio" name="wallet-payment-option" value={item.key} checked={selectedOptionKey === item.key} disabled={creating || !selected || !chargeFor(item)} onChange={() => onSelectOption(item.key)} />
                                    <PaymentBrandIcon providerId={item.providerId} icon={item.icon} compact />
                                    <span>{item.name}</span>
                                </label>
                            ))}
                        </fieldset>
                        <Select
                            className="wallet-topup-payment-select"
                            ariaLabel={t("account.wallet.topup.paymentMethod")}
                            appearance="field"
                            size="large"
                            value={selectedOptionKey || undefined}
                            disabled={creating || !selected || !paymentOptions.length}
                            onChange={onSelectOption}
                            popupMatchSelectWidth={200}
                            options={paymentOptions.map((item) => ({ value: item.key, label: item.name, disabled: !chargeFor(item) }))}
                        />
                    </div>
                    <Button type="primary" size="large" loading={creating} disabled={!canPay} onClick={onPay}>
                        {t("account.wallet.topup.confirmPayment")}
                    </Button>
                </footer>
                {!paymentOptions.length ? <p className="wallet-topup-payment-note">{t("account.wallet.topup.noProvider")}</p> : null}
                {selected
                    ? paymentOptions
                          .filter((item) => !chargeFor(item))
                          .map((item) => (
                              <p key={item.key} className="wallet-topup-payment-note">
                                  {item.name}：{t("account.wallet.topup.currencyUnsupported", { settlement: item.settlementCurrency, currency: selected.currency })}
                              </p>
                          ))
                    : null}
                {charge && selected && charge.currency !== selected.currency ? <p className="wallet-topup-payment-note">{t("account.wallet.topup.convertedTitle", { rate: usdCnyRate })}</p> : null}
            </div>
        </div>
    );
}
