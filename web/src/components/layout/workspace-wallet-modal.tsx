import { useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, Popover, Skeleton } from "antd";
import { ChevronDown, ChevronLeft, ChevronRight, CircleAlert, HardDrive, History, RefreshCw } from "lucide-react";
import { CreditStar } from "@/components/ui/credit-star";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";

import { WalletTopupPanel, topupProductPurchasable } from "@/components/layout/workspace-wallet-topup";
import { WalletHistoryRow } from "@/components/layout/workspace-wallet-history-row";
import { PaymentInvoiceDialog } from "@/components/payment/payment-invoice-dialog";
import { usePaymentOrderFlow } from "@/components/payment/use-payment-order-flow";
import { PaymentOrdersPanel, paymentOrdersQueryKey } from "@/components/payment/payment-orders-panel";
import { AppModal } from "@/components/ui/product/app-modal";
import { EmptyState } from "@/components/ui/product/empty-state";
import { formatCredits } from "@/constant/credits";
import { useAccountFileStorageUsage } from "@/hooks/use-account-file-storage-usage";
import { accountFileStorageUsageQueryKey, accountStorageMeter } from "@/lib/account-storage-usage";
import { estimatePaymentCharge, paymentOptionsFromProviders, type PaymentOption } from "@/lib/payment-options";
import { getPaymentSettings, listPaymentProviders, listTopupProducts, type PaymentOrder, type TopupProduct, type TopupProductKind } from "@/services/api/payments";
import { getWallet, redeemCredits, resolveGeneralCreditSources, totalAvailableMicrocredits, totalReservedMicrocredits, type CreditAccount, type WalletHistoryType, type WalletSummary } from "@/services/api/wallet";
import { openWorkspaceWallet, WORKSPACE_WALLET_OPEN_EVENT, type WorkspaceWalletOpenDetail } from "@/lib/workspace-wallet";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useUserStore } from "@/stores/use-user-store";

type WalletModalTab = "topup" | "redeem" | "income" | "history" | "orders";

const PAYMENT_CATALOG_REFRESH_INTERVAL_MS = 30_000;

export function WorkspaceWalletHost() {
    const creditsEnabled = useUserStore((state) => state.features.creditsEnabled);
    const loggedIn = useUserStore((state) => Boolean(state.user));
    const { pathname, search } = useLocation();
    const navigate = useNavigate();
    const [open, setOpen] = useState(false);
    const [openDetail, setOpenDetail] = useState<WorkspaceWalletOpenDetail>({});

    // 积分关闭时仍要能打开充值页购买存储空间，只是隐藏积分余额、兑换和积分记录。
    const applyOpen = (detail: WorkspaceWalletOpenDetail = {}) => {
        setOpenDetail(detail);
        setOpen(true);
    };

    useEffect(() => {
        const handleOpen = (raw: Event) => {
            applyOpen((raw as CustomEvent<WorkspaceWalletOpenDetail>).detail || {});
        };
        window.addEventListener(WORKSPACE_WALLET_OPEN_EVENT, handleOpen);
        return () => window.removeEventListener(WORKSPACE_WALLET_OPEN_EVENT, handleOpen);
    }, []);

    useEffect(() => {
        if (pathname !== "/wallet") return;
        const params = new URLSearchParams(search);
        const tabParam = params.get("tab");
        const categoryParam = params.get("category");
        openWorkspaceWallet({
            tab: tabParam === "topup" || tabParam === "redeem" || tabParam === "income" || tabParam === "history" || tabParam === "orders" ? tabParam : undefined,
            category: categoryParam === "credits" || categoryParam === "storage" ? categoryParam : undefined,
            paymentOrderId: params.get("paymentOrder") || undefined,
            paymentInvalid: params.get("payment") === "invalid",
        });
        navigate("/", { replace: true });
    }, [navigate, pathname, search]);

    if (!loggedIn) return null;
    return (
        <WorkspaceWalletModal
            open={open}
            creditsEnabled={creditsEnabled}
            initialTab={openDetail.tab}
            initialCategory={openDetail.category}
            pendingPaymentOrderId={openDetail.paymentOrderId}
            paymentInvalid={openDetail.paymentInvalid}
            onClose={() => {
                setOpen(false);
                setOpenDetail({});
            }}
        />
    );
}

export function WorkspaceWalletModal({
    open,
    onClose,
    creditsEnabled = true,
    initialTab,
    initialCategory,
    pendingPaymentOrderId,
    paymentInvalid,
}: {
    open: boolean;
    onClose: () => void;
    creditsEnabled?: boolean;
    initialTab?: WalletModalTab;
    initialCategory?: TopupProductKind;
    pendingPaymentOrderId?: string;
    paymentInvalid?: boolean;
}) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const redeemPurchaseUrl = useAppearanceStore((state) => state.appearance.redeemPurchaseUrl).trim();
    const redeemEnabled = creditsEnabled && Boolean(redeemPurchaseUrl);
    const [invoiceOrderId, setInvoiceOrderId] = useState("");
    const [tab, setTab] = useState<WalletModalTab>("topup");
    const userId = useUserStore((state) => state.user?.id);
    const [activeKind, setActiveKind] = useState<TopupProductKind>(initialCategory === "storage" || !creditsEnabled ? "storage" : "credits");
    const [walletResult, setWalletResult] = useState<{ type: WalletHistoryType; data: WalletSummary } | null>(null);
    const [walletLoading, setWalletLoading] = useState(false);
    const [walletError, setWalletError] = useState("");
    const sheetRef = useRef<HTMLDivElement>(null);
    const [scrolled, setScrolled] = useState(false);
    const [balanceDetailsOpen, setBalanceDetailsOpen] = useState(false);
    const [page, setPage] = useState(1);
    const [products, setProducts] = useState<TopupProduct[]>([]);
    const [paymentOptions, setPaymentOptions] = useState<PaymentOption[]>([]);
    const [usdCnyRate, setUsdCnyRate] = useState("");
    const [paymentsLoading, setPaymentsLoading] = useState(false);
    const [paymentsError, setPaymentsError] = useState("");
    const [selectedOptionKey, setSelectedOptionKey] = useState("");
    const [code, setCode] = useState("");
    const [redeeming, setRedeeming] = useState(false);
    const requestSequence = useRef(0);
    const configSequence = useRef(0);
    const pendingConfigSequence = useRef<number | null>(null);
    const storageQuery = useAccountFileStorageUsage(open);
    const storageUsage = storageQuery.isError ? undefined : storageQuery.data;
    const storageMeter = accountStorageMeter(storageUsage);
    const redeemTabRef = useRef<HTMLButtonElement>(null);

    const selectedOption = useMemo(() => paymentOptions.find((item) => item.key === selectedOptionKey), [paymentOptions, selectedOptionKey]);
    const activeTab: WalletModalTab = tab === "redeem" && !redeemEnabled ? "topup" : creditsEnabled || tab === "orders" ? tab : "topup";
    const historyType = activeTab === "income" ? "income" : "expenses";
    const wallet = walletResult?.data;
    const historyWallet = walletResult?.type === historyType ? wallet : undefined;

    const reloadWallet = async (targetPage = page, targetType: WalletHistoryType = historyType) => {
        if (!creditsEnabled) return;
        const sequence = ++requestSequence.current;
        setWalletLoading(true);
        setWalletError("");
        try {
            const result = await getWallet(targetPage, 20, targetType);
            if (sequence === requestSequence.current) setWalletResult({ type: targetType, data: result });
        } catch (error) {
            if (sequence === requestSequence.current) setWalletError(error instanceof Error ? error.message : t("account.wallet.loadFailed"));
        } finally {
            if (sequence === requestSequence.current) setWalletLoading(false);
        }
    };

    const openHistory = (nextTab: "income" | "history") => {
        setTab(nextTab);
        setPage(1);
        void reloadWallet(1, nextTab === "income" ? "income" : "expenses");
    };

    const reloadPaymentConfig = async (background = false) => {
        if (background && pendingConfigSequence.current !== null) return;
        const sequence = ++configSequence.current;
        pendingConfigSequence.current = sequence;
        if (!background) {
            setPaymentsLoading(true);
            setPaymentsError("");
        }
        try {
            const [productResult, providerResult, settingsResult] = await Promise.all([listTopupProducts(), listPaymentProviders(), getPaymentSettings()]);
            if (sequence !== configSequence.current) return;
            setPaymentsError("");
            const now = Date.now();
            const enabledProducts = productResult.products.filter((item) => item.enabled && topupProductPurchasable(item, now));
            const usableProviders = providerResult.providers.filter((item) => item.enabled && item.pluginEnabled && item.configured);
            const options = paymentOptionsFromProviders(usableProviders);
            setProducts(enabledProducts);
            setPaymentOptions(options);
            setUsdCnyRate(settingsResult.settings.usdCnyRate || "");
            setSelectedOptionKey((current) => (current && options.some((item) => item.key === current) ? current : options[0]?.key || ""));
        } catch (error) {
            if (sequence === configSequence.current) setPaymentsError(error instanceof Error ? error.message : t("account.wallet.configLoadFailed"));
        } finally {
            if (pendingConfigSequence.current === sequence) pendingConfigSequence.current = null;
            if (sequence === configSequence.current) setPaymentsLoading(false);
        }
    };
    const reloadPaymentConfigRef = useRef(reloadPaymentConfig);
    reloadPaymentConfigRef.current = reloadPaymentConfig;

    useEffect(() => {
        setInvoiceOrderId("");
        setCode("");
        setBalanceDetailsOpen(false);
    }, [userId, open]);

    useEffect(() => {
        if (!open) return;
        const kind = initialCategory === "storage" || !creditsEnabled ? "storage" : "credits";
        setActiveKind(kind);
        setTab(initialTab || "topup");
        setPage(1);
        setWalletResult(null);
        setProducts([]);
        void reloadWallet(1, initialTab === "income" ? "income" : "expenses");
        void reloadPaymentConfig();
        return () => {
            requestSequence.current += 1;
            configSequence.current += 1;
            pendingConfigSequence.current = null;
        };
    }, [open, userId, initialCategory, initialTab, creditsEnabled]);

    useEffect(() => {
        if (!open || !paymentInvalid) return;
        message.error(t("account.wallet.paymentInvalid"));
    }, [open, paymentInvalid]);

    const announceWalletUpdated = async () => {
        setPage(1);
        await reloadWallet(1);
        window.dispatchEvent(new CustomEvent("wallet:updated"));
    };

    const announceGranted = async (order: PaymentOrder) => {
        if (order.productKind === "storage") {
            await Promise.all([queryClient.invalidateQueries({ queryKey: accountFileStorageUsageQueryKey }), reloadPaymentConfig()]);
            return;
        }
        await Promise.all([announceWalletUpdated(), reloadPaymentConfig()]);
    };

    const payment = usePaymentOrderFlow({ active: open, onGranted: announceGranted, onProductChanged: reloadPaymentConfig });

    useEffect(() => {
        if (!open || !userId || activeTab !== "topup" || payment.creating) return;
        let stopped = false;
        let refreshing = false;
        let timer: number | undefined;
        const schedule = () => {
            window.clearTimeout(timer);
            if (!stopped && document.visibilityState !== "hidden") timer = window.setTimeout(refresh, PAYMENT_CATALOG_REFRESH_INTERVAL_MS);
        };
        const refresh = async () => {
            if (stopped || refreshing || document.visibilityState === "hidden") return;
            refreshing = true;
            try {
                await reloadPaymentConfigRef.current(true);
            } finally {
                refreshing = false;
                schedule();
            }
        };
        const handleVisibility = () => {
            window.clearTimeout(timer);
            if (document.visibilityState !== "hidden") void refresh();
        };
        // The catalog omits upcoming and unavailable offers, so their next opening time is unknown locally.
        schedule();
        document.addEventListener("visibilitychange", handleVisibility);
        return () => {
            stopped = true;
            window.clearTimeout(timer);
            document.removeEventListener("visibilitychange", handleVisibility);
        };
    }, [open, userId, activeTab, payment.creating]);

    useEffect(() => {
        if (payment.order) void queryClient.invalidateQueries({ queryKey: paymentOrdersQueryKey });
    }, [payment.order, queryClient]);

    useEffect(() => {
        if (!open) return;
        if (sheetRef.current) sheetRef.current.scrollTop = 0;
        setScrolled(false);
    }, [open, activeTab, activeKind, page]);

    // 商品币种可能不同。仅当当前分类没有任何套餐可用此渠道结算时，才切换渠道。
    useEffect(() => {
        if (payment.creating) return;
        const payable = (option: PaymentOption) => products.some((product) => product.kind === activeKind && estimatePaymentCharge(product.amountFen, product.currency, option.settlementCurrency, usdCnyRate));
        if (selectedOption && payable(selectedOption)) return;
        const next = paymentOptions.find(payable);
        if (next) setSelectedOptionKey(next.key);
    }, [activeKind, products, paymentOptions, selectedOption, usdCnyRate, payment.creating]);

    useEffect(() => {
        if (!open || !pendingPaymentOrderId) return;
        void payment.showOrder(pendingPaymentOrderId);
    }, [open, pendingPaymentOrderId]);

    const redeem = async () => {
        if (!redeemEnabled || redeeming) return;
        const normalized = code.trim().toLowerCase();
        if (normalized.length !== 32) {
            message.error(t("account.wallet.redeemCodeInvalid"));
            return;
        }
        setRedeeming(true);
        try {
            await redeemCredits(normalized);
            setCode("");
            await announceWalletUpdated();
            message.success(t("account.wallet.redeemSuccess"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("account.wallet.redeemFailed"));
        } finally {
            setRedeeming(false);
        }
    };

    const startPayment = async (product: TopupProduct) => {
        if (paymentsLoading || paymentsError || payment.creating || !selectedOption) return;
        if (product.kind !== activeKind || !topupProductPurchasable(product, Date.now())) {
            message.error(t("account.wallet.productUnavailable"));
            void reloadPaymentConfig();
            return;
        }
        if (!estimatePaymentCharge(product.amountFen, product.currency, selectedOption.settlementCurrency, usdCnyRate)) return;
        await payment.start(product.id, selectedOption.providerId, selectedOption.method, product.revision);
    };

    const focusProducts = (kind: TopupProductKind) => {
        if (payment.creating) return;
        setTab("topup");
        setActiveKind(kind);
    };

    const tabs: { id: WalletModalTab; label: string }[] = [
        { id: "topup", label: t("account.wallet.tabTopup") },
        { id: "orders", label: t("account.payment.ordersTitle") },
    ];
    if (creditsEnabled) tabs.push({ id: "income", label: t("account.wallet.tabIncome") }, { id: "history", label: t("account.wallet.tabHistory") });
    if (redeemEnabled) tabs.push({ id: "redeem", label: t("account.wallet.tabRedeem") });

    const account = wallet?.account;
    const available = totalAvailableMicrocredits(account);
    const walletInitialLoading = walletLoading && !account && !walletError;
    const walletInitialError = Boolean(walletError) && !account;
    const walletStale = Boolean(walletError) && Boolean(account);
    const totalPages = Math.max(1, Math.ceil((historyWallet?.total || 0) / 20));

    return (
        <>
            <AppModal
                flush
                open={open}
                title={creditsEnabled ? t("nav.tools.wallet") : t("account.wallet.titleStorage")}
                classNames={{ header: "sr-only", mask: "workspace-wallet-mask" }}
                footer={null}
                closable={false}
                mask={{ closable: true, blur: false }}
                transitionName=""
                maskTransitionName=""
                width="100vw"
                onCancel={onClose}
                rootClassName="workspace-wallet-modal"
            >
                <div
                    ref={sheetRef}
                    className="workspace-wallet-shell"
                    data-canvas-no-zoom=""
                    data-canvas-wheel-scroll=""
                    onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}
                    onKeyDown={(event) => {
                        if (event.key === "Escape" && balanceDetailsOpen) {
                            event.stopPropagation();
                            setBalanceDetailsOpen(false);
                        }
                    }}
                >
                    <header className="workspace-wallet-header" data-scrolled={scrolled}>
                        <div
                            className="workspace-wallet-tabs"
                            role="tablist"
                            aria-label={t("nav.tools.wallet")}
                            onKeyDown={(event) => {
                                const index = tabs.findIndex((tab) => tab.id === activeTab);
                                let next: number;
                                switch (event.key) {
                                    case "ArrowLeft":
                                        next = (index + tabs.length - 1) % tabs.length;
                                        break;
                                    case "ArrowRight":
                                        next = (index + 1) % tabs.length;
                                        break;
                                    case "Home":
                                        next = 0;
                                        break;
                                    case "End":
                                        next = tabs.length - 1;
                                        break;
                                    default:
                                        return;
                                }
                                event.preventDefault();
                                const button = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next];
                                button.focus();
                                button.click();
                            }}
                        >
                            {tabs.map(({ id, label }) => (
                                <button
                                    type="button"
                                    key={id}
                                    ref={id === "redeem" ? redeemTabRef : undefined}
                                    id={`wallet-tab-${id}`}
                                    role="tab"
                                    aria-selected={activeTab === id}
                                    aria-controls="wallet-tab-panel"
                                    tabIndex={activeTab === id ? 0 : -1}
                                    onClick={() => (id === "income" || id === "history" ? openHistory(id) : setTab(id))}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>
                        <div className="workspace-wallet-stats">
                            {creditsEnabled ? (
                                <Popover
                                    trigger="click"
                                    placement="bottomRight"
                                    arrow={false}
                                    destroyOnHidden
                                    open={balanceDetailsOpen && open && Boolean(account)}
                                    onOpenChange={setBalanceDetailsOpen}
                                    content={account ? <WalletBalanceDetails account={account} /> : null}
                                >
                                    <button type="button" className="workspace-wallet-balance is-credits" disabled={!account} aria-expanded={balanceDetailsOpen}>
                                        <CreditStar monochrome className="size-3.5" />
                                        <span className="sr-only">{t("shell.account.availableCredits")}</span>
                                        <strong data-testid="wallet-balance-value">{account ? formatCredits(available, 2) : walletInitialLoading ? t("nav.sidebar.loading") : "--"}</strong>
                                        {account ? <span className="workspace-wallet-credit-unit">{t("shell.credits")}</span> : null}
                                        {walletInitialLoading ? (
                                            <small data-testid="wallet-balance-loading" className="sr-only">
                                                {t("account.layout.state.loading")}
                                            </small>
                                        ) : null}
                                        {walletInitialError || walletStale ? (
                                            <span role={walletStale ? "status" : "alert"} className="workspace-wallet-balance-notice" title={walletError}>
                                                <CircleAlert aria-hidden="true" className="size-3.5" />
                                                <small className="sr-only" data-testid={walletStale ? "wallet-balance-stale" : "wallet-balance-error"}>
                                                    {walletStale ? "当前展示为上次结果" : t("account.wallet.loadFailed")}：{walletError}
                                                </small>
                                            </span>
                                        ) : null}
                                        {account ? <ChevronDown className="workspace-wallet-balance-caret size-3" aria-hidden="true" /> : null}
                                    </button>
                                </Popover>
                            ) : null}
                            <button
                                type="button"
                                className="workspace-wallet-balance is-storage"
                                title={t(storageQuery.isError ? "account.layout.storage.retryTitle" : "account.wallet.viewStorage")}
                                aria-busy={storageQuery.isFetching}
                                disabled={storageQuery.isError && storageQuery.isFetching}
                                onClick={() => (storageQuery.isError ? void storageQuery.refetch() : focusProducts("storage"))}
                            >
                                <HardDrive className="size-3.5" aria-hidden="true" />
                                <span className="sr-only">{t(storageQuery.isError ? "account.layout.storage.retryLabel" : "account.wallet.viewStorage")}</span>
                                <strong>{storageQuery.isError ? t("common.retry") : storageUsage ? `${storageMeter.usedLabel} / ${storageMeter.totalLabel}` : "--"}</strong>
                                {storageUsage ? (
                                    <small className="sr-only">
                                        {storageMeter.state === "read_only"
                                            ? t("account.wallet.storageReadOnly")
                                            : storageMeter.state === "grace"
                                              ? t("account.wallet.storageGrace")
                                              : storageMeter.purchasedLabel
                                                ? t("account.wallet.storagePurchased", { size: storageMeter.purchasedLabel })
                                                : t("account.layout.storage.remaining", { size: storageMeter.remainingLabel })}
                                    </small>
                                ) : null}
                            </button>
                        </div>
                    </header>

                    <div className="workspace-wallet-stage" role="tabpanel" id="wallet-tab-panel" aria-labelledby={`wallet-tab-${activeTab}`}>
                        {activeTab === "orders" ? (
                            <PaymentOrdersPanel onOpen={(id) => void payment.showOrder(id)} onInvoice={setInvoiceOrderId} />
                        ) : activeTab === "topup" ? (
                            <WalletTopupPanel
                                loading={paymentsLoading}
                                error={paymentsError}
                                products={products}
                                creditsEnabled={creditsEnabled}
                                paymentOptions={paymentOptions}
                                usdCnyRate={usdCnyRate}
                                activeKind={activeKind}
                                onKindChange={focusProducts}
                                selectedOptionKey={selectedOptionKey}
                                onSelectOption={setSelectedOptionKey}
                                creating={payment.creating}
                                onPay={startPayment}
                                onRefresh={() => void reloadPaymentConfig()}
                                storageUsage={storageUsage}
                                onRedeem={
                                    redeemEnabled
                                        ? () => {
                                              setTab("redeem");
                                              redeemTabRef.current?.focus();
                                          }
                                        : undefined
                                }
                                onCleanAssets={() => {
                                    onClose();
                                    navigate("/assets");
                                }}
                            />
                        ) : activeTab === "redeem" && redeemEnabled ? (
                            <form
                                className="workspace-wallet-content is-redeem"
                                onSubmit={(event) => {
                                    event.preventDefault();
                                    void redeem();
                                }}
                            >
                                <h2>{t("account.wallet.redeemTitle")}</h2>
                                <p>{t("account.wallet.redeemDescription")}</p>
                                <Input
                                    size="large"
                                    value={code}
                                    maxLength={32}
                                    aria-label={t("account.wallet.redeemTitle")}
                                    autoComplete="off"
                                    spellCheck={false}
                                    placeholder={t("account.wallet.redeemPlaceholder")}
                                    onChange={(event) => setCode(event.target.value.replace(/\s/g, ""))}
                                />
                                <Button type="primary" htmlType="submit" size="large" loading={redeeming} disabled={code.trim().length !== 32}>
                                    {t("account.wallet.redeemSubmit")}
                                </Button>
                                <a className="workspace-wallet-redeem-link" href={redeemPurchaseUrl} target="_blank" rel="noopener noreferrer">
                                    {t("account.wallet.redeemGet")}
                                </a>
                            </form>
                        ) : (
                            <div className="workspace-wallet-content is-history">
                                <div className="workspace-wallet-history-toolbar">
                                    <h3 className="sr-only">{t(activeTab === "income" ? "account.wallet.tabIncome" : "account.wallet.tabHistory")}</h3>
                                    <Button size="small" icon={<RefreshCw className="size-3.5" />} loading={walletLoading} onClick={() => void reloadWallet(page)}>
                                        {t("common.refresh")}
                                    </Button>
                                </div>
                                <div className="workspace-wallet-history-scroll">
                                    <div className="workspace-wallet-ledger-surface">
                                        {walletError ? (
                                            <div className="workspace-wallet-inline-state is-error">
                                                <CircleAlert />
                                                <div>
                                                    <strong>{t("account.wallet.historyLoadFailed")}</strong>
                                                    <span>{walletError}</span>
                                                </div>
                                                <Button size="small" onClick={() => void reloadWallet(page)}>
                                                    {t("common.retry")}
                                                </Button>
                                            </div>
                                        ) : walletLoading && !historyWallet ? (
                                            <div className="workspace-wallet-ledger-skeleton">
                                                <Skeleton active paragraph={{ rows: 5 }} />
                                            </div>
                                        ) : historyWallet?.entries.length ? (
                                            <>
                                                <div className="workspace-wallet-ledger-head" aria-hidden="true">
                                                    <span />
                                                    <span>{t("account.wallet.ledger.columns.item")}</span>
                                                    <span>{t("account.wallet.ledger.columns.time")}</span>
                                                    <span>{t("account.wallet.ledger.columns.delta")}</span>
                                                </div>
                                                <div className="workspace-wallet-ledger">
                                                    {historyWallet.entries.map((entry) => (
                                                        <WalletHistoryRow key={`${entry.type}:${entry.id}`} entry={entry} onInvoice={setInvoiceOrderId} />
                                                    ))}
                                                </div>
                                            </>
                                        ) : (
                                            <EmptyState
                                                icon={History}
                                                title={t(activeTab === "income" ? "account.wallet.incomeEmpty" : "account.wallet.historyEmpty")}
                                                description={t(activeTab === "income" ? "account.wallet.incomeEmptyHint" : "account.wallet.historyEmptyHint")}
                                            />
                                        )}
                                    </div>
                                </div>
                                <div className="workspace-wallet-pagination">
                                    <span>{t("account.wallet.pageOf", { page, total: totalPages })}</span>
                                    <button
                                        type="button"
                                        disabled={page <= 1 || walletLoading}
                                        aria-label={t("account.layout.pagination.prev")}
                                        onClick={() => {
                                            const next = page - 1;
                                            setPage(next);
                                            void reloadWallet(next);
                                        }}
                                    >
                                        <ChevronLeft />
                                    </button>
                                    <button
                                        type="button"
                                        disabled={page >= totalPages || walletLoading}
                                        aria-label={t("account.layout.pagination.next")}
                                        onClick={() => {
                                            const next = page + 1;
                                            setPage(next);
                                            void reloadWallet(next);
                                        }}
                                    >
                                        <ChevronRight />
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            </AppModal>

            {invoiceOrderId ? (
                <PaymentInvoiceDialog
                    key={`${userId}:${invoiceOrderId}`}
                    orderId={invoiceOrderId}
                    onClose={() => setInvoiceOrderId("")}
                    onSaved={async () => {
                        await Promise.all([queryClient.invalidateQueries({ queryKey: paymentOrdersQueryKey }), reloadWallet(page)]);
                    }}
                />
            ) : null}
            {payment.dialog}
        </>
    );
}

function WalletBalanceDetails({ account }: { account: CreditAccount }) {
    const { t } = useTranslation();
    const generalSources = resolveGeneralCreditSources(account);
    const pools = [
        { label: "通用", available: account.availableMicrocredits, reserved: account.reservedMicrocredits },
        { label: "仅图片", available: account.imageAvailableMicrocredits ?? 0, reserved: account.imageReservedMicrocredits ?? 0 },
        { label: "仅视频", available: account.videoAvailableMicrocredits ?? 0, reserved: account.videoReservedMicrocredits ?? 0 },
    ];
    const availablePools = pools.filter((pool, index) => index === 0 || pool.available > 0);
    const reservedPools = pools.filter((pool, index) => index === 0 || pool.reserved > 0);

    return (
        <div className="grid max-h-[50dvh] w-[min(20rem,calc(100vw-4rem))] gap-2 overflow-y-auto text-xs tabular-nums">
            <div data-testid="wallet-balance-pools">
                <strong>
                    {t("shell.account.availableCredits")} <span data-testid="wallet-balance-precise">{formatCredits(totalAvailableMicrocredits(account), 6)}</span>
                </strong>
                {availablePools.length > 1 ? <div>{availablePools.map((pool) => `${pool.label} ${formatCredits(pool.available, 6)}`).join(" · ")}</div> : null}
            </div>
            <div data-testid="wallet-balance-reserved-pools">
                <strong data-testid="wallet-balance-reserved">{t("account.wallet.reserved", { amount: formatCredits(totalReservedMicrocredits(account), 6) })}</strong>
                {reservedPools.length > 1 ? <div>{reservedPools.map((pool) => `${pool.label} ${formatCredits(pool.reserved, 6)}`).join(" · ")}</div> : null}
            </div>
            <div data-testid="wallet-credit-source-breakdown">
                {generalSources.status === "ready" ? (
                    <>
                        <strong>通用积分来源</strong>
                        <div className="text-foreground/60">已含于通用，勿重复计入总可用</div>
                        {[
                            { label: "赠送", available: generalSources.giftAvailableMicrocredits, reserved: generalSources.giftReservedMicrocredits },
                            { label: "充值", available: generalSources.topupAvailableMicrocredits, reserved: generalSources.topupReservedMicrocredits },
                            { label: "历史未拆分", available: generalSources.legacyAvailableMicrocredits, reserved: generalSources.legacyReservedMicrocredits },
                        ].map((source) => (
                            <div key={source.label}>
                                {source.label} {formatCredits(source.available, 6)}
                                {source.reserved > 0 ? ` (冻结 ${formatCredits(source.reserved, 6)})` : ""}
                            </div>
                        ))}
                        {reservedPools.length > 1 ? <div className="text-foreground/60">仅拆通用冻结，不含专用冻结</div> : null}
                    </>
                ) : generalSources.reason === "mismatch" ? (
                    "通用来源分布暂不可用（余额与分桶不一致）"
                ) : (
                    "通用来源分布暂不可用"
                )}
            </div>
        </div>
    );
}
