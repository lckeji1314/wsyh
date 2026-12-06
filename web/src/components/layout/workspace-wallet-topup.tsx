import { Button, Skeleton } from "antd";
import { Check, ChevronDown, CircleAlert, Clock, Crown, Flame, FolderOpen, Gift, ShieldCheck, Sparkles, Zap } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { Trans, useTranslation } from "react-i18next";

import { MembershipSchedule } from "@/components/payment/membership";
import type { MembershipStatus } from "@/services/api/membership";
import { paymentOrderGrantLabel } from "@/lib/payment-order-grant";
import { PaymentBrandIcon } from "@/components/payment-brand-icons";
import { Select } from "@/components/ui/base/select";
import { formatCredits } from "@/constant/credits";
import { currentLocale, translate } from "@/i18n";
import { accountStorageMeter, accountStorageStateMessage, formatStorageCapacity, formatStorageDate } from "@/lib/account-storage-usage";
import { estimatePaymentCharge, type PaymentOption } from "@/lib/payment-options";
import { normalizeTopupCardTheme, topupBadgeForeground, topupGrantParts, topupPromotion, topupTimedCountdownParts, topupUnitPrice } from "@/lib/topup-product";
import { cn } from "@/lib/utils";
import { formatPaymentAmount, type TopupProduct, type TopupProductKind } from "@/services/api/payments";
import type { AccountFileStorageUsage } from "@/services/api/resources";
import { storageGrantActive, type UserStorageGrant } from "@/services/api/storage-grants";
import "./workspace-wallet-topup.css";

const SALE_TIME_FORMAT: Intl.DateTimeFormatOptions = { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" };

export function topupProductValue(product: TopupProduct) {
    if (product.kind === "membership") {
        if (product.creditsMicrocredits > 0) return paymentOrderGrantLabel({ ...product, productKind: product.kind });
        return [translate("membership.duration", { days: product.membershipDays }), translate("membership.access", { group: product.membershipGroup })].join(" · ");
    }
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
    return product.canPurchase && state !== "upcoming" && state !== "ended" && state !== "sold_out" && state !== "limit_reached";
}
function availabilityLabel(product: TopupProduct, now: number) {
    const state = saleState(product, now);
    const date = (value?: string) => (value ? new Date(value).toLocaleString(currentLocale(), SALE_TIME_FORMAT) : translate("account.wallet.topup.tbd"));
    if (state === "upcoming") return translate("account.wallet.topup.startsAt", { time: date(product.saleStartAt) });
    if (state === "ended") return translate("account.wallet.topup.ended");
    if (state === "sold_out") return translate("account.wallet.topup.soldOut");
    if (product.saleStrategy === "inventory") return translate("account.wallet.topup.stockRemaining", { count: product.stockRemaining ?? 0 });
    if (product.saleStrategy === "periodic") return translate("account.wallet.topup.periodicLimit", { days: product.periodDays, limit: product.periodPurchaseLimit });
    if (product.saleStrategy === "timed" && product.saleEndAt) {
        const countdown = topupTimedCountdownParts(product.saleEndAt, now);
        if (countdown) {
            const timeText = countdown.days > 0 ? translate("account.wallet.topup.countdownDaysClock", { days: countdown.days, clock: countdown.clock }) : countdown.clock;
            return translate("account.wallet.topup.countdownEnds", { time: timeText });
        }
        return translate("account.wallet.topup.endsAt", { time: date(product.saleEndAt) });
    }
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
function formatUnitRate(value: number, currency: string) {
    const decimals = value < 0.1 ? 3 : 2;
    return new Intl.NumberFormat(currentLocale(), { style: "currency", currency, minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(value);
}
function grantPartValue(product: TopupProduct, amount: number) {
    return product.kind === "storage" ? formatStorageCapacity(amount) : translate("account.wallet.topup.creditsValue", { amount: formatCredits(amount, 6) });
}

export function WalletProductPreviewCard({ product, selected, busy = false, now, onSelect }: { product: TopupProduct; selected: boolean; busy?: boolean; now: number; onSelect?: () => void }) {
    const { t } = useTranslation();
    const available = topupProductPurchasable(product, now);
    const state = saleState(product, now);
    const availability = availabilityLabel(product, now);
    const grant = topupGrantParts(product);
    const promotion = topupPromotion(product);
    const badgeInk = topupBadgeForeground(product.badgeColor);
    const theme = normalizeTopupCardTheme(product.cardTheme);
    const duration = product.kind === "storage" ? (product.storageDurationDays ? t("account.wallet.topup.storageTerm", { days: product.storageDurationDays }) : t("account.wallet.topup.permanent")) : "";
    const bonus = grant.bonus > 0 ? t("account.wallet.topup.bonusIncluded", { bonus: grantPartValue(product, grant.bonus) }) : "";
    const unitRate = product.showUnitValue ? topupUnitPrice(product) : null;
    const unitRateLabel = unitRate ? t(unitRate.unit === "GB" ? "account.wallet.topup.unitPerGB" : "account.wallet.topup.unitPerCredit", { price: formatUnitRate(unitRate.value, unitRate.currency) }) : "";
    const bonusRateLabel = product.showUnitValue && grant.bonusPercent > 0 ? t("account.wallet.topup.bonusRate", { percent: grant.bonusPercent }) : "";
    const subtitle = product.subtitle?.trim() || "";
    const urgencyText = product.urgencyText?.trim() || "";
    const perks = (product.perks || [])
        .map((item) => item.trim())
        .filter(Boolean)
        .slice(0, 4);
    const stockRatio = product.saleStrategy === "inventory" && product.stockTotal && product.stockTotal > 0 && state !== "sold_out" ? Math.max(4, Math.min(100, Math.round(((product.stockRemaining ?? 0) / product.stockTotal) * 100))) : null;
    const timedActive = product.saleStrategy === "timed" && state !== "ended" && state !== "upcoming" && Boolean(product.saleEndAt);

    const handlePointerMove = (event: PointerEvent<HTMLButtonElement>) => {
        const rect = event.currentTarget.getBoundingClientRect();
        event.currentTarget.style.setProperty("--mx", `${event.clientX - rect.left}px`);
        event.currentTarget.style.setProperty("--my", `${event.clientY - rect.top}px`);
    };

    const label = [product.name, compactProductPrice(product.amountFen, product.currency), topupProductValue(product), bonus, promotionLabel(product), subtitle, duration, urgencyText, availability].filter(Boolean).join("，");
    const themeIcon = theme === "vip" ? <Crown aria-hidden="true" /> : theme === "flash" ? <Zap aria-hidden="true" /> : theme === "popular" || product.featured ? <Sparkles aria-hidden="true" /> : null;

    return (
        <button
            type="button"
            data-card-theme={theme}
            className={cn("wallet-topup-card", `is-theme-${theme}`, product.featured && "is-featured", selected && "is-selected", (perks.length > 0 || Boolean(subtitle)) && "has-merchandising")}
            aria-label={label}
            aria-pressed={selected}
            disabled={!available || busy}
            onPointerMove={handlePointerMove}
            onClick={onSelect}
        >
            <span className="wallet-topup-card-header">
                {product.badgeText ? (
                    <span className="wallet-topup-card-badges">
                        <span className="wallet-topup-chip is-custom" style={badgeInk ? ({ "--wallet-badge-bg": product.badgeColor, "--wallet-badge-fg": badgeInk } as CSSProperties) : undefined}>
                            {themeIcon}
                            {product.badgeText}
                        </span>
                    </span>
                ) : theme !== "standard" ? (
                    <span className="wallet-topup-card-badges">
                        <span className={cn("wallet-topup-chip", `is-theme-pill-${theme}`)}>
                            {themeIcon}
                            {theme === "vip" ? t("account.wallet.topup.themeVip") : theme === "flash" ? t("account.wallet.topup.themeFlash") : t("account.wallet.topup.recommended")}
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

            <span className="wallet-topup-card-core">
                <span className="wallet-topup-price-line">
                    <strong>{compactProductPrice(product.amountFen, product.currency)}</strong>
                    {promotion ? <del aria-label={t("account.wallet.topup.referencePrice")}>{compactProductPrice(promotion.referenceAmountFen, product.currency)}</del> : null}
                    {promotion ? <span className="wallet-topup-promotion">{promotionLabel(product)}</span> : null}
                </span>

                <span className="wallet-topup-card-grant">
                    <span className="wallet-topup-card-value">{topupProductValue(product)}</span>
                    {bonus ? <span className="wallet-topup-grant-bonus">{bonus}</span> : null}
                </span>

                {bonusRateLabel || unitRateLabel ? (
                    <span className="wallet-topup-value-pills">
                        {bonusRateLabel ? <span className="wallet-topup-rate-pill is-bonus">{bonusRateLabel}</span> : null}
                        {unitRateLabel ? <span className="wallet-topup-rate-pill is-unit">{unitRateLabel}</span> : null}
                    </span>
                ) : null}
            </span>

            {subtitle || perks.length ? (
                <span className="wallet-topup-card-detail">
                    {subtitle ? <span className="wallet-topup-subtitle">{subtitle}</span> : null}
                    {perks.length ? (
                        <span className="wallet-topup-perks">
                            {perks.map((perk, index) => (
                                <span key={`${index}:${perk}`} className="wallet-topup-perk-item">
                                    <Check aria-hidden="true" />
                                    <span>{perk}</span>
                                </span>
                            ))}
                        </span>
                    ) : null}
                </span>
            ) : null}

            {duration || urgencyText || availability ? (
                <span className="wallet-topup-card-meta">
                    {duration ? <span className="wallet-topup-duration">{duration}</span> : null}
                    {urgencyText ? (
                        <span className="wallet-topup-urgency">
                            <Flame aria-hidden="true" />
                            {urgencyText}
                        </span>
                    ) : null}
                    {availability ? (
                        <span className={cn("wallet-topup-availability", timedActive && "is-live-countdown")}>
                            {timedActive ? <Clock aria-hidden="true" /> : null}
                            {availability}
                        </span>
                    ) : null}
                    {stockRatio !== null ? (
                        <span className="wallet-topup-stock-bar" aria-hidden="true">
                            <span style={{ width: `${stockRatio}%` }} />
                        </span>
                    ) : null}
                </span>
            ) : null}
        </button>
    );
}

function MembershipCard({ product, selected, busy, onSelect }: { product: TopupProduct; selected: boolean; busy: boolean; onSelect: () => void }) {
    const { t } = useTranslation();
    return (
        <button type="button" className="wallet-membership-card" data-plan={product.id} aria-pressed={selected} disabled={busy || !product.canPurchase} onClick={onSelect}>
            <span className="wallet-membership-heading">
                <span className="wallet-membership-emblem" aria-hidden="true">
                    <Crown />
                </span>
                <strong>{product.name}</strong>
                <span className="wallet-membership-choice" aria-hidden="true">
                    {selected && <Check />}
                </span>
            </span>
            <span className="wallet-membership-rate">
                <b>{formatPaymentAmount(product.amountFen, product.currency)}</b>
                <span>/ {t("membership.duration", { days: product.membershipDays })}</span>
            </span>
            <span className="wallet-membership-benefits">
                <span>
                    <ShieldCheck aria-hidden="true" />
                    {t("membership.access", { group: product.membershipGroup })}
                </span>
                {product.creditsMicrocredits > 0 && (
                    <span>
                        <Gift aria-hidden="true" />
                        {t("membership.cardBonus", { credits: formatCredits(product.creditsMicrocredits, 6) })}
                    </span>
                )}
            </span>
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
    membership,
    membershipError,
    paymentOptions,
    usdCnyRate,
    activeKind,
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
    membership?: MembershipStatus;
    membershipError?: string;
    paymentOptions: PaymentOption[];
    usdCnyRate?: string;
    activeKind: TopupProductKind;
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

    const hasTimedProducts = products.some((product) => product.saleStrategy === "timed" && (product.saleStartAt || product.saleEndAt));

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

    useEffect(() => {
        if (!hasTimedProducts) return;
        const ticker = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(ticker);
    }, [hasTimedProducts]);

    const visible = products.filter((product) => product.kind === activeKind && topupProductPurchasable(product, now)).sort((a, b) => (activeKind === "membership" ? (a.membershipDays ?? a.sortOrder) - (b.membershipDays ?? b.sortOrder) : 0));
    const selected = selectedProduct?.kind === activeKind && topupProductPurchasable(selectedProduct, now) ? selectedProduct : visible[0];
    const selectedPromo = selected ? topupPromotion(selected) : null;
    const option = paymentOptions.find((item) => item.key === selectedOptionKey);
    const chargeFor = (item: PaymentOption) => (selected ? estimatePaymentCharge(selected.amountFen, selected.currency, item.settlementCurrency, usdCnyRate) : null);
    const charge = option ? chargeFor(option) : null;
    const canPay = Boolean(selected && topupProductPurchasable(selected, now) && charge && !error && !loading && (selected.kind !== "membership" || (membership?.salesEnabled && !membershipError)));
    const categoryKey = activeKind === "membership" ? "membership" : `account.wallet.topup.kinds.${activeKind}`;

    useEffect(() => {
        if (!visible.length) return;
        if (!selectedProduct || selectedProduct.kind !== activeKind || !topupProductPurchasable(selectedProduct, now)) {
            onSelectProduct(visible[0]!.id);
        }
    }, [activeKind, now, onSelectProduct, selectedProduct, visible]);

    return (
        <div className={cn("workspace-wallet-content", "wallet-topup", `is-${activeKind}`)}>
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
                <section className="wallet-topup-groups" aria-label={t(`${categoryKey}.group`)}>
                    {activeKind === "storage" ? <StorageSummary usage={storageUsage} grants={storageGrants} onCleanAssets={onCleanAssets} /> : null}
                    {activeKind === "membership" ? membershipError ? <p role="alert">{membershipError}</p> : membership && <MembershipSchedule state={membership} selected={selected} /> : null}
                    {loading && !products.length ? (
                        <Skeleton active paragraph={{ rows: 4 }} />
                    ) : visible.length ? (
                        <div className="wallet-topup-grid">
                            {visible.map((product) =>
                                product.kind === "membership" ? (
                                    <MembershipCard key={product.id} product={product} selected={selected?.id === product.id} busy={creating || loading} onSelect={() => onSelectProduct(product.id)} />
                                ) : (
                                    <WalletProductPreviewCard key={product.id} product={product} selected={selected?.id === product.id} busy={creating || loading} now={now} onSelect={() => onSelectProduct(product.id)} />
                                ),
                            )}
                        </div>
                    ) : !error ? (
                        <div className="wallet-topup-group-empty">
                            <CircleAlert aria-hidden="true" />
                            <strong>{t(`${categoryKey}.empty`)}</strong>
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
                        {selected && charge ? (
                            <span className="wallet-topup-pay-tags">
                                {selectedPromo ? <em className="wallet-topup-pay-saved">{t("account.wallet.topup.checkoutSaved", { amount: compactProductPrice(selectedPromo.savingsAmountFen, selected.currency) })}</em> : null}
                                <i className="wallet-topup-pay-grant">{t("account.wallet.topup.checkoutGrant", { grant: topupProductValue(selected) })}</i>
                            </span>
                        ) : null}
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
                    <Button type="primary" size="large" className="wallet-topup-submit-btn" loading={creating} disabled={!canPay} onClick={onPay}>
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
