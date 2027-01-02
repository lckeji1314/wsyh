import { Button, Skeleton } from "antd";
import { Check, CircleAlert, Clock, Crown, Flame, FolderOpen, HardDrive, LoaderCircle, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { PaymentBrandIcon } from "@/components/payment-brand-icons";
import { CreditStar } from "@/components/ui/credit-star";
import { ToggleGroup } from "@/components/ui/toggle-group-clean";
import { formatCredits } from "@/constant/credits";
import { currentLocale, translate } from "@/i18n";
import { accountStorageMeter, accountStorageStateMessage, formatStorageCapacity } from "@/lib/account-storage-usage";
import { estimatePaymentCharge, type PaymentOption } from "@/lib/payment-options";
import { normalizeTopupCardTheme, topupGrantParts, topupPromotion, topupStockProgress, topupTimedCountdownParts, topupUnitPrice, topupValueTier } from "@/lib/topup-product";
import { cn } from "@/lib/utils";
import { formatPaymentAmount, type TopupCardTheme, type TopupProduct, type TopupProductKind } from "@/services/api/payments";
import type { AccountFileStorageUsage } from "@/services/api/resources";
import "./workspace-wallet-topup.css";

const SALE_TIME_FORMAT: Intl.DateTimeFormatOptions = { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" };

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

function compactProductPrice(amountFen: number, currency: string) {
    return formatPaymentAmount(amountFen, currency).replace(/\.00$/, "");
}

function ThemeBadgeIcon({ theme }: { theme: TopupCardTheme }) {
    if (theme === "vip") return <Crown aria-hidden="true" />;
    if (theme === "flash") return <Flame aria-hidden="true" />;
    if (theme === "popular") return <Sparkles aria-hidden="true" />;
    return null;
}

export function WalletProductPreviewCard({
    product,
    now,
    preview = false,
    paymentOption,
    usdCnyRate,
    disabled,
    creating,
    onPay,
}: {
    product: TopupProduct;
    now: number;
    preview?: boolean;
    paymentOption?: PaymentOption;
    usdCnyRate?: string;
    disabled?: boolean;
    creating?: boolean;
    onPay?: (product: TopupProduct) => void;
}) {
    const { t } = useTranslation();
    const state = saleState(product, now);
    const availability = availabilityLabel(product, now);
    const grant = topupGrantParts(product);
    const promotion = topupPromotion(product);
    const cardTheme = normalizeTopupCardTheme(product.cardTheme);
    const valueTier = topupValueTier(grant.bonusPercent, promotion?.discountPercent ?? 0);
    const customBadge = product.badgeText?.trim() || "";
    const recommendedLabel = t("account.wallet.topup.recommended");
    const showFeaturedTag = product.featured && customBadge !== recommendedLabel;
    const primaryBadge = customBadge || (product.featured ? recommendedLabel : "");
    const showSecondaryFeatured = Boolean(customBadge) && showFeaturedTag;
    const duration = product.kind === "storage" ? (product.storageDurationDays ? t("account.wallet.topup.storageTerm", { days: product.storageDurationDays }) : t("account.wallet.topup.permanent")) : "";
    const total = product.kind === "storage" ? `+${formatStorageCapacity(grant.total)}` : t("account.wallet.topup.creditsValue", { amount: formatCredits(grant.total, 6) });
    const unitPrice = product.showUnitValue ? topupUnitPrice(product) : null;
    const unitPriceLabel = unitPrice ? (unitPrice.unit === "gb" ? t("account.wallet.topup.unitPriceGB", { price: unitPrice.formatted }) : t("account.wallet.topup.unitPriceCredit", { price: unitPrice.formatted })) : "";
    const perks = (product.perks ?? [])
        .map((perk) => perk.trim())
        .filter(Boolean)
        .slice(0, 4);
    const estimate = product.usageEstimate?.trim();
    const urgencyText = product.urgencyText?.trim();
    const activeCountdown = product.saleStrategy === "timed" && state !== "upcoming" && state !== "ended" ? topupTimedCountdownParts(product.saleEndAt, now) : null;
    const countdownLabel = activeCountdown
        ? t("account.wallet.topup.countdownEnds", {
              time: activeCountdown.days > 0 ? t("account.wallet.topup.countdownDaysClock", { days: activeCountdown.days, clock: activeCountdown.clock }) : activeCountdown.clock,
          })
        : "";
    const stockProgress = product.saleStrategy === "inventory" && state !== "sold_out" ? topupStockProgress(product.stockRemaining, product.stockTotal) : null;
    const showValuePills = grant.bonusPercent > 0 || Boolean(unitPriceLabel);

    // 标价与划线价始终同币种。按钮展示当前渠道实际结算的币种和金额。
    const charge = paymentOption ? estimatePaymentCharge(product.amountFen, product.currency, paymentOption.settlementCurrency, usdCnyRate) : null;
    const amount = preview ? product : charge;
    const action = amount ? `${t("account.wallet.topup.buyNow")} · ${compactProductPrice(amount.amountFen, amount.currency)}` : t("account.wallet.topup.notAvailable");
    const paymentNote =
        paymentOption && !charge
            ? t("account.wallet.topup.currencyUnsupported", { settlement: paymentOption.settlementCurrency, currency: product.currency })
            : charge && charge.currency !== product.currency
              ? t("account.wallet.topup.convertedTitle", { rate: usdCnyRate })
              : "";

    return (
        <article
            className={cn("wallet-topup-card", `is-theme-${cardTheme}`, product.featured && "is-featured", preview && "is-preview")}
            data-product-id={product.id}
            data-kind={product.kind}
            data-card-theme={cardTheme}
            data-value-tier={valueTier}
            aria-label={product.name}
        >
            <header className="wallet-topup-card-header">
                <div className="wallet-topup-heading">
                    <h3 className="wallet-topup-card-name">{product.name}</h3>
                    {primaryBadge || showSecondaryFeatured ? (
                        <div className="wallet-topup-badges">
                            {primaryBadge ? (
                                <span className="wallet-topup-chip">
                                    <ThemeBadgeIcon theme={cardTheme} />
                                    <span>{primaryBadge}</span>
                                </span>
                            ) : null}
                            {showSecondaryFeatured ? <span className="wallet-topup-featured-chip">{recommendedLabel}</span> : null}
                        </div>
                    ) : null}
                </div>
                <p className="wallet-topup-subtitle" title={product.subtitle}>
                    {product.subtitle}
                </p>
            </header>

            <div className="wallet-topup-card-core">
                <div className="wallet-topup-price-line">
                    <strong>{compactProductPrice(product.amountFen, product.currency)}</strong>
                    {promotion ? (
                        <>
                            <del aria-label={t("account.wallet.topup.referencePrice")}>{compactProductPrice(promotion.referenceAmountFen, product.currency)}</del>
                            <span className="wallet-topup-promotion" title={promotion.discountPercent > 0 ? t("account.wallet.topup.savePercent", { percent: promotion.discountPercent }) : undefined}>
                                {t("account.wallet.topup.saveAmount", { amount: compactProductPrice(promotion.savingsAmountFen, product.currency) })}
                            </span>
                        </>
                    ) : null}
                </div>
                <div className="wallet-topup-card-grant">
                    <span className="wallet-topup-card-value">{total}</span>
                    {grant.bonus > 0 ? <span className="wallet-topup-grant-bonus">{t("account.wallet.topup.bonusIncluded", { bonus: product.kind === "storage" ? formatStorageCapacity(grant.bonus) : formatCredits(grant.bonus, 6) })}</span> : null}
                    {duration ? <span className="wallet-topup-duration">{duration}</span> : null}
                </div>
                {showValuePills ? (
                    <div className="wallet-topup-value-pills">
                        {grant.bonusPercent > 0 ? <span className="wallet-topup-bonus-pill">{t("account.wallet.topup.bonusExtra", { percent: grant.bonusPercent })}</span> : null}
                        {unitPriceLabel ? <span className="wallet-topup-unit-pill">{unitPriceLabel}</span> : null}
                    </div>
                ) : null}
            </div>

            <ul className="wallet-topup-perks">
                {estimate ? (
                    <li className="wallet-topup-estimate">
                        <Check aria-hidden="true" />
                        <span>{estimate}</span>
                    </li>
                ) : null}
                {perks.map((perk, index) => (
                    <li key={index}>
                        <Check aria-hidden="true" />
                        <span>{perk}</span>
                    </li>
                ))}
            </ul>

            <footer className="wallet-topup-card-footer">
                {paymentNote ? <p className="wallet-topup-payment-note">{paymentNote}</p> : null}
                {urgencyText ? (
                    <p className="wallet-topup-urgency" title={urgencyText}>
                        <Flame aria-hidden="true" />
                        <span>{urgencyText}</span>
                    </p>
                ) : null}
                {countdownLabel ? (
                    <div className="wallet-topup-countdown-pill" title={countdownLabel}>
                        <Clock aria-hidden="true" />
                        <span>{countdownLabel}</span>
                    </div>
                ) : stockProgress ? (
                    <div className={cn("wallet-topup-stock-meter", stockProgress.low && "is-low")}>
                        <div className="wallet-topup-stock-head">
                            <span>{t("account.wallet.topup.stockRemaining", { count: stockProgress.remaining })}</span>
                        </div>
                        <div className="wallet-topup-stock-track" aria-hidden="true">
                            <div className="wallet-topup-stock-fill" style={{ width: `${stockProgress.percent}%` }} />
                        </div>
                    </div>
                ) : availability ? (
                    <span className="wallet-topup-availability" title={availability}>
                        {availability}
                    </span>
                ) : null}
                <button
                    type="button"
                    className="wallet-topup-submit-btn"
                    aria-label={`${action} · ${product.name}`}
                    aria-busy={creating}
                    disabled={preview || disabled || creating || !onPay || !charge || !topupProductPurchasable(product, now)}
                    onClick={() => onPay?.(product)}
                >
                    {creating ? <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" /> : null}
                    {action}
                </button>
            </footer>
        </article>
    );
}

export function WalletTopupPanel({
    loading,
    error,
    products,
    creditsEnabled,
    paymentOptions,
    usdCnyRate,
    activeKind,
    onKindChange,
    selectedOptionKey,
    onSelectOption,
    creating,
    onPay,
    onRefresh,
    storageUsage,
    onRedeem,
    onCleanAssets,
}: {
    loading: boolean;
    error: string;
    products: TopupProduct[];
    creditsEnabled: boolean;
    paymentOptions: PaymentOption[];
    usdCnyRate?: string;
    activeKind: TopupProductKind;
    onKindChange: (kind: TopupProductKind) => void;
    selectedOptionKey: string;
    onSelectOption: (key: string) => void;
    creating: boolean;
    onPay: (product: TopupProduct) => void;
    onRefresh: () => void;
    storageUsage?: AccountFileStorageUsage;
    onRedeem?: () => void;
    onCleanAssets: () => void;
}) {
    const { t } = useTranslation();
    const [pendingId, setPendingId] = useState<string>();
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

    const visible = products.filter((product) => product.kind === activeKind && topupProductPurchasable(product, now));
    const option = paymentOptions.find((item) => item.key === selectedOptionKey);
    const supportsCategory = (item: PaymentOption) => visible.some((product) => estimatePaymentCharge(product.amountFen, product.currency, item.settlementCurrency, usdCnyRate));
    const categoryKey = `account.wallet.topup.kinds.${activeKind}`;
    const storageStateMessage = activeKind === "storage" && storageUsage ? accountStorageStateMessage(accountStorageMeter(storageUsage)) : "";
    const buy = (product: TopupProduct) => {
        setPendingId(product.id);
        onPay(product);
    };

    return (
        <section className="workspace-wallet-content wallet-topup" aria-label={t(`${categoryKey}.group`)}>
            <div className="wallet-topup-toolbar">
                <div className="wallet-topup-category">
                    <ToggleGroup<TopupProductKind>
                        type="single"
                        variant="buttons"
                        size="lg"
                        aria-label={t("account.wallet.topup.category")}
                        disabled={creating}
                        value={activeKind}
                        onChange={(next) => {
                            if (next) onKindChange(next);
                        }}
                        items={[
                            ...(creditsEnabled ? [{ value: "credits" as const, label: t("account.wallet.topup.kinds.credits.group"), icon: <CreditStar monochrome /> }] : []),
                            { value: "storage", label: t("account.wallet.topup.kinds.storage.group"), icon: <HardDrive aria-hidden="true" /> },
                        ]}
                    />
                </div>
                {paymentOptions.length ? (
                    <div className="wallet-topup-payment-options">
                        <ToggleGroup
                            type="single"
                            variant="buttons"
                            size="lg"
                            aria-label={t("account.wallet.topup.paymentMethod")}
                            disabled={creating}
                            value={selectedOptionKey}
                            onChange={(next) => {
                                if (next) onSelectOption(next);
                            }}
                            items={paymentOptions.map((item) => ({
                                value: item.key,
                                label: item.name,
                                icon: <PaymentBrandIcon providerId={item.providerId} method={item.method} icon={item.icon} plain />,
                                disabled: !supportsCategory(item),
                            }))}
                        />
                    </div>
                ) : !loading && !error ? (
                    <p className="wallet-topup-payment-note">{t("account.wallet.topup.noProvider")}</p>
                ) : null}
            </div>
            {storageStateMessage ? (
                <div className="wallet-topup-storage-alert" role="status">
                    <CircleAlert aria-hidden="true" />
                    <span>{storageStateMessage}</span>
                    <Button size="small" icon={<FolderOpen />} onClick={onCleanAssets}>
                        {t("account.layout.storageNotice.cleanUp")}
                    </Button>
                </div>
            ) : null}
            {error ? (
                <div className="wallet-topup-error" role="alert">
                    <CircleAlert aria-hidden="true" />
                    <span>{error}</span>
                    <Button onClick={onRefresh} loading={loading}>
                        {t("common.retry")}
                    </Button>
                </div>
            ) : null}
            {loading && !products.length ? (
                <Skeleton active paragraph={{ rows: 4 }} />
            ) : visible.length ? (
                <div className="wallet-topup-grid" data-columns={Math.min(visible.length, 4)}>
                    {visible.map((product) => (
                        <WalletProductPreviewCard key={product.id} product={product} now={now} paymentOption={option} usdCnyRate={usdCnyRate} disabled={creating || loading || Boolean(error)} creating={creating && pendingId === product.id} onPay={buy} />
                    ))}
                </div>
            ) : !error ? (
                <div className="wallet-topup-group-empty">
                    <CircleAlert aria-hidden="true" />
                    <strong>{t(`${categoryKey}.empty`)}</strong>
                    <span>{t("account.wallet.topup.emptyCategoryHint")}</span>
                    {activeKind === "credits" && creditsEnabled && onRedeem ? (
                        <Button disabled={creating || loading} onClick={onRedeem}>
                            {t("account.wallet.tabRedeem")}
                        </Button>
                    ) : null}
                </div>
            ) : null}
        </section>
    );
}
