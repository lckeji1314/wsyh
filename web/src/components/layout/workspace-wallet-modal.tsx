import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Input, Popover, Skeleton } from "antd";
import { ChevronDown, ChevronLeft, ChevronRight, CircleAlert, CreditCard, Crown, HardDrive, History, RefreshCw, TicketCheck, WalletCards } from "lucide-react";
import { CreditStar } from "@/components/ui/credit-star";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";

import { WalletTopupPanel, topupProductPurchasable } from "@/components/layout/workspace-wallet-topup";
import { WalletHistoryRow } from "@/components/layout/workspace-wallet-history-row";
import { PaymentInvoiceDialog } from "@/components/payment/payment-invoice-dialog";
import { usePaymentOrderFlow } from "@/components/payment/use-payment-order-flow";
import { membershipQueryKey, refreshMembershipAccess } from "@/components/payment/membership";
import { getMembership } from "@/services/api/membership";
import { PaymentOrdersPanel, paymentOrdersQueryKey } from "@/components/payment/payment-orders-panel";
import { SegmentedControl } from "@/components/ui/base/segmented-control/segmented-control";
import { AppModal } from "@/components/ui/product/app-modal";
import { formatCredits } from "@/constant/credits";
import { useAccountFileStorageUsage } from "@/hooks/use-account-file-storage-usage";
import { accountFileStorageUsageQueryKey, accountStorageMeter } from "@/lib/account-storage-usage";
import { estimatePaymentCharge, paymentOptionsFromProviders, type PaymentOption } from "@/lib/payment-options";
import { getPaymentSettings, listPaymentProviders, listTopupProducts, type PaymentOrder, type TopupProduct, type TopupProductKind } from "@/services/api/payments";
import { listMyStorageGrants } from "@/services/api/storage-grants";
import { getWallet, redeemCredits, resolveGeneralCreditSources, totalAvailableMicrocredits, totalReservedMicrocredits, type CreditAccount, type WalletHistoryType, type WalletSummary } from "@/services/api/wallet";
import { openWorkspaceWallet, WORKSPACE_WALLET_OPEN_EVENT, type WorkspaceWalletOpenDetail } from "@/lib/workspace-wallet";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useUserStore } from "@/stores/use-user-store";

type WalletModalTab = "topup" | "redeem" | "income" | "history" | "orders";

const storageGrantsQueryKey = ["account-storage-grants"] as const;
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
            category: categoryParam === "credits" || categoryParam === "storage" || categoryParam === "membership" ? categoryParam : undefined,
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
    const [activeKind, setActiveKind] = useState<TopupProductKind>(initialCategory === "membership" ? "membership" : initialCategory === "storage" || !creditsEnabled ? "storage" : "credits");
    const activeKindRef = useRef(activeKind);
    const [walletResult, setWalletResult] = useState<{ type: WalletHistoryType; data: WalletSummary } | null>(null);
    const [walletLoading, setWalletLoading] = useState(false);
    const [walletError, setWalletError] = useState("");
    const [balanceDetailsOpen, setBalanceDetailsOpen] = useState(false);
    const [page, setPage] = useState(1);
    const [products, setProducts] = useState<TopupProduct[]>([]);
    const [paymentOptions, setPaymentOptions] = useState<PaymentOption[]>([]);
    const [usdCnyRate, setUsdCnyRate] = useState("");
    const [paymentsLoading, setPaymentsLoading] = useState(false);
    const [paymentsError, setPaymentsError] = useState("");
    const [selectedProductId, setSelectedProductId] = useState("");
    const [selectedOptionKey, setSelectedOptionKey] = useState("");
    const [code, setCode] = useState("");
    const [redeeming, setRedeeming] = useState(false);
    const requestSequence = useRef(0);
    const configSequence = useRef(0);
    const pendingConfigSequence = useRef<number | null>(null);
    const storageQuery = useAccountFileStorageUsage(open);
    const membershipEnd = useUserStore((state) => state.userGroup?.membershipEndsAt);
    const membership = useQuery({ queryKey: [...membershipQueryKey, userId], queryFn: getMembership, enabled: open && (Boolean(membershipEnd) || products.some((p) => p.kind === "membership")) });
    const grantsQuery = useQuery({ queryKey: storageGrantsQueryKey, queryFn: listMyStorageGrants, enabled: open });
    const storageMeter = accountStorageMeter(storageQuery.data);

    const selectedProduct = useMemo(() => products.find((item) => item.id === selectedProductId && item.kind === activeKind), [products, selectedProductId, activeKind]);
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
            const preferred = enabledProducts.filter((item) => item.kind === activeKindRef.current);
            setSelectedProductId((current) => (preferred.some((item) => item.id === current) ? current : preferred[0]?.id || ""));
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
        setBalanceDetailsOpen(false);
    }, [userId, open]);

    useEffect(() => {
        if (!open) return;
        const kind = initialCategory === "membership" ? "membership" : initialCategory === "storage" || !creditsEnabled ? "storage" : "credits";
        activeKindRef.current = kind;
        setActiveKind(kind);
        setTab(initialTab || "topup");
        setPage(1);
        setWalletResult(null);
        setProducts([]);
        setSelectedProductId("");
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
        if (order.productKind === "membership") {
            await Promise.all([announceWalletUpdated(), membership.refetch({ throwOnError: true }), refreshMembershipAccess(), queryClient.invalidateQueries({ queryKey: ["drama-models"] }), reloadPaymentConfig()]);
            return;
        }
        if (order.productKind === "storage") {
            await Promise.all([queryClient.invalidateQueries({ queryKey: accountFileStorageUsageQueryKey }), queryClient.invalidateQueries({ queryKey: storageGrantsQueryKey }), reloadPaymentConfig()]);
            return;
        }
        await Promise.all([announceWalletUpdated(), reloadPaymentConfig()]);
    };

    const payment = usePaymentOrderFlow({ onGranted: announceGranted, onProductChanged: reloadPaymentConfig });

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
        payment.resetIdempotency();
    }, [selectedProductId, selectedOptionKey]);

    // 换了套餐后，当前支付入口可能因币种无法换算而不可用，改选第一个可用入口。
    useEffect(() => {
        if (!selectedProduct || !paymentOptions.length) return;
        const payable = (option: PaymentOption) => Boolean(estimatePaymentCharge(selectedProduct.amountFen, selectedProduct.currency, option.settlementCurrency, usdCnyRate));
        if (selectedOption && payable(selectedOption)) return;
        const next = paymentOptions.find(payable);
        if (next) setSelectedOptionKey(next.key);
    }, [selectedProduct, paymentOptions, selectedOption, usdCnyRate]);

    useEffect(() => {
        if (!open || !pendingPaymentOrderId) return;
        void payment.showOrder(pendingPaymentOrderId);
    }, [open, pendingPaymentOrderId]);

    const redeem = async () => {
        if (!redeemEnabled) return;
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

    const startPayment = async () => {
        if (paymentsLoading || paymentsError || payment.creating) return;
        if (!selectedProduct || !selectedOption) {
            message.error(t("account.wallet.selectRequired"));
            return;
        }
        if (!topupProductPurchasable(selectedProduct, Date.now())) {
            message.error(t("account.wallet.productUnavailable"));
            void reloadPaymentConfig();
            return;
        }
        if (selectedProduct.kind === "membership" && (!membership.data?.salesEnabled || membership.isError)) {
            message.error(membership.error?.message || t("account.wallet.productUnavailable"));
            return;
        }
        await payment.start(selectedProduct.id, selectedOption.providerId, selectedOption.method, selectedProduct.revision, selectedProduct.kind === "membership" ? selectedProduct.updatedAt : undefined);
    };

    const focusProducts = (kind: TopupProductKind) => {
        if (payment.creating) return;
        setTab("topup");
        activeKindRef.current = kind;
        setActiveKind(kind);
        if (selectedProduct?.kind === kind) return;
        const next = products.find((item) => item.kind === kind && topupProductPurchasable(item, Date.now()));
        setSelectedProductId(next?.id || "");
    };

    const account = wallet?.account;
    const available = totalAvailableMicrocredits(account);
    const reserved = totalReservedMicrocredits(account);
    const walletInitialLoading = walletLoading && !account && !walletError;
    const walletInitialError = Boolean(walletError) && !account;
    const walletStale = Boolean(walletError) && Boolean(account);
    const totalPages = Math.max(1, Math.ceil((historyWallet?.total || 0) / 20));

    return (
        <>
            <AppModal flush open={open} title={null} footer={null} centered width="min(1160px, calc(100vw - 32px))" onCancel={onClose} rootClassName="workspace-wallet-modal">
                <div className={activeTab === "topup" ? "workspace-wallet-shell is-topup" : "workspace-wallet-shell"}>
                    <header className="workspace-wallet-header">
                        <div className="workspace-wallet-heading">
                            <h2>{creditsEnabled ? t("nav.tools.wallet") : t("account.wallet.titleStorage")}</h2>
                            <p>{creditsEnabled ? t("account.wallet.description") : t("account.wallet.descriptionStorage")}</p>
                        </div>
                        <div className="workspace-wallet-stats">
                            {creditsEnabled ? (
                                <Popover
                                    trigger="click"
                                    placement="bottomLeft"
                                    arrow={false}
                                    destroyOnHidden
                                    open={balanceDetailsOpen && open && Boolean(account)}
                                    onOpenChange={setBalanceDetailsOpen}
                                    content={account ? <WalletBalanceDetails account={account} /> : null}
                                >
                                    <button
                                        type="button"
                                        className="workspace-wallet-balance is-credits"
                                        disabled={!account}
                                        aria-expanded={balanceDetailsOpen}
                                        onKeyDown={(event) => {
                                            if (event.key !== "Escape" || !balanceDetailsOpen) return;
                                            event.stopPropagation();
                                            setBalanceDetailsOpen(false);
                                        }}
                                    >
                                        <span className="flex items-center gap-1">
                                            <CreditStar monochrome className="size-3.5" />
                                            {t("shell.account.availableCredits")}
                                            {account ? <ChevronDown className="ml-auto size-3" aria-hidden="true" /> : null}
                                        </span>
                                        <strong data-testid="wallet-balance-value">{account ? formatCredits(available, 6) : walletInitialLoading ? t("nav.sidebar.loading") : "--"}</strong>
                                        {account ? (
                                            <small data-testid="wallet-balance-reserved">{t("account.wallet.reserved", { amount: formatCredits(reserved, 6) })}</small>
                                        ) : walletInitialError ? (
                                            <small data-testid="wallet-balance-error" role="alert" className="max-w-44 truncate" title={walletError}>
                                                {t("account.wallet.loadFailed")}：{walletError}
                                            </small>
                                        ) : walletInitialLoading ? (
                                            <small data-testid="wallet-balance-loading">{t("account.layout.state.loading")}</small>
                                        ) : (
                                            <small>{t("account.wallet.reserved", { amount: "--" })}</small>
                                        )}
                                        {walletStale ? (
                                            <small data-testid="wallet-balance-stale" role="status" className="max-w-44 truncate" title={walletError}>
                                                当前展示为上次结果：{walletError}
                                            </small>
                                        ) : null}
                                    </button>
                                </Popover>
                            ) : null}
                            <button type="button" className="workspace-wallet-balance is-storage" aria-label={t("account.wallet.viewStorage")} onClick={() => focusProducts("storage")}>
                                <span>
                                    <HardDrive className="inline size-3 align-[-1px]" aria-hidden="true" /> {t("account.wallet.storage")}
                                </span>
                                <strong>{storageQuery.data ? `${storageMeter.usedLabel} / ${storageMeter.totalLabel}` : "--"}</strong>
                                <span className="wallet-topup-storage-track" aria-hidden="true">
                                    <span style={{ width: `${storageMeter.percent}%` }} />
                                </span>
                                <small>
                                    {storageMeter.state === "read_only"
                                        ? t("account.wallet.storageReadOnly")
                                        : storageMeter.state === "grace"
                                          ? t("account.wallet.storageGrace")
                                          : storageMeter.purchasedLabel
                                            ? t("account.wallet.storagePurchased", { size: storageMeter.purchasedLabel })
                                            : t("account.layout.storage.remaining", { size: storageMeter.remainingLabel })}
                                </small>
                            </button>
                        </div>
                    </header>

                    <div className="workspace-wallet-nav-row">
                        <div className="workspace-wallet-tabs" role="tablist" aria-label={t("nav.tools.wallet")}>
                            <button type="button" role="tab" aria-selected={activeTab === "topup"} onClick={() => setTab("topup")}>
                                <WalletCards />
                                {t("account.wallet.tabTopup")}
                            </button>
                            <button type="button" role="tab" aria-selected={activeTab === "orders"} onClick={() => setTab("orders")}>
                                <CreditCard />
                                {t("account.payment.ordersTitle")}
                            </button>
                            {creditsEnabled ? (
                                <>
                                    {redeemEnabled ? (
                                        <button type="button" role="tab" aria-selected={activeTab === "redeem"} onClick={() => setTab("redeem")}>
                                            <TicketCheck />
                                            {t("account.wallet.tabRedeem")}
                                        </button>
                                    ) : null}
                                    <button type="button" role="tab" aria-selected={activeTab === "income"} onClick={() => openHistory("income")}>
                                        <CreditStar monochrome />
                                        {t("account.wallet.tabIncome")}
                                    </button>
                                    <button type="button" role="tab" aria-selected={activeTab === "history"} onClick={() => openHistory("history")}>
                                        <History />
                                        {t("account.wallet.tabHistory")}
                                    </button>
                                </>
                            ) : null}
                        </div>
                        {activeTab === "topup" ? (
                            <div className="wallet-topup-toolbar">
                                <SegmentedControl
                                    ariaLabel={t("account.wallet.topup.category")}
                                    disabled={payment.creating}
                                    value={activeKind}
                                    onChange={focusProducts}
                                    options={[
                                        ...(creditsEnabled ? [{ value: "credits" as const, label: t("account.wallet.topup.kinds.credits.group"), icon: <CreditStar monochrome /> }] : []),
                                        ...(products.some((product) => product.kind === "membership") || membershipEnd || membership.data?.periods.length || membership.error
                                            ? [{ value: "membership" as const, label: t("membership.group"), icon: <Crown aria-hidden="true" /> }]
                                            : []),
                                        { value: "storage", label: t("account.wallet.topup.kinds.storage.group"), icon: <HardDrive aria-hidden="true" /> },
                                    ]}
                                />
                            </div>
                        ) : null}
                    </div>

                    {activeTab === "orders" ? (
                        <PaymentOrdersPanel onOpen={(id) => void payment.showOrder(id)} onInvoice={setInvoiceOrderId} />
                    ) : activeTab === "topup" ? (
                        <WalletTopupPanel
                            loading={paymentsLoading}
                            error={paymentsError}
                            products={products}
                            membership={membership.data}
                            membershipError={membership.error?.message}
                            paymentOptions={paymentOptions}
                            usdCnyRate={usdCnyRate}
                            activeKind={activeKind}
                            selectedProduct={selectedProduct}
                            onSelectProduct={setSelectedProductId}
                            selectedOptionKey={selectedOptionKey}
                            onSelectOption={setSelectedOptionKey}
                            creating={payment.creating}
                            onPay={() => void startPayment()}
                            onRefresh={() => void reloadPaymentConfig()}
                            storageUsage={storageQuery.data}
                            storageGrants={grantsQuery.data?.grants || []}
                            onCleanAssets={() => {
                                onClose();
                                navigate("/assets");
                            }}
                        />
                    ) : activeTab === "redeem" && redeemEnabled ? (
                        <div className="workspace-wallet-content is-redeem">
                            <section className="workspace-wallet-section is-redeem">
                                <div className="workspace-wallet-section-heading">
                                    <div>
                                        <h3>{t("account.wallet.redeemTitle")}</h3>
                                        <p>
                                            {t("account.wallet.redeemDescription")}
                                            {redeemPurchaseUrl ? (
                                                <a className="workspace-wallet-redeem-link" href={redeemPurchaseUrl} target="_blank" rel="noopener noreferrer">
                                                    {t("account.wallet.redeemGet")}
                                                </a>
                                            ) : null}
                                        </p>
                                    </div>
                                    <TicketCheck />
                                </div>
                                <div className="workspace-wallet-redeem-row">
                                    <Input size="large" value={code} maxLength={32} placeholder={t("account.wallet.redeemPlaceholder")} onChange={(event) => setCode(event.target.value.replace(/\s/g, ""))} onPressEnter={() => void redeem()} />
                                    <Button size="large" loading={redeeming} disabled={code.trim().length !== 32} onClick={() => void redeem()}>
                                        {t("account.wallet.redeemSubmit")}
                                    </Button>
                                </div>
                            </section>
                        </div>
                    ) : (
                        <div className="workspace-wallet-content is-history">
                            <div className="workspace-wallet-history-toolbar">
                                <div>
                                    <h3>{t(activeTab === "income" ? "account.wallet.tabIncome" : "account.wallet.tabHistory")}</h3>
                                    <p>{t(activeTab === "income" ? "account.wallet.incomeDescription" : "account.wallet.historyDescription")}</p>
                                </div>
                                <Button type="text" icon={<RefreshCw />} loading={walletLoading} onClick={() => void reloadWallet(page)}>
                                    {t("common.refresh")}
                                </Button>
                            </div>
                            <div className="workspace-wallet-history-scroll">
                                {walletError ? (
                                    <div className="workspace-wallet-inline-state is-error">
                                        <CircleAlert />
                                        <div>
                                            <strong>{t("account.wallet.historyLoadFailed")}</strong>
                                            <span>{walletError}</span>
                                        </div>
                                        <Button onClick={() => void reloadWallet(page)}>{t("common.retry")}</Button>
                                    </div>
                                ) : walletLoading && !historyWallet ? (
                                    <Skeleton active paragraph={{ rows: 6 }} />
                                ) : historyWallet?.entries.length ? (
                                    <div className="workspace-wallet-ledger">
                                        {historyWallet.entries.map((entry) => (
                                            <WalletHistoryRow key={`${entry.type}:${entry.id}`} entry={entry} onInvoice={setInvoiceOrderId} />
                                        ))}
                                    </div>
                                ) : (
                                    <div className="workspace-wallet-empty">
                                        <History />
                                        <strong>{t(activeTab === "income" ? "account.wallet.incomeEmpty" : "account.wallet.historyEmpty")}</strong>
                                        <span>{t(activeTab === "income" ? "account.wallet.incomeEmptyHint" : "account.wallet.historyEmptyHint")}</span>
                                    </div>
                                )}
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
            {availablePools.length > 1 ? (
                <div data-testid="wallet-balance-pools">
                    <strong>{t("shell.account.availableCredits")}</strong>
                    <div>{availablePools.map((pool) => `${pool.label} ${formatCredits(pool.available, 6)}`).join(" · ")}</div>
                </div>
            ) : null}
            {reservedPools.length > 1 ? (
                <div data-testid="wallet-balance-reserved-pools">
                    <strong>{t("account.wallet.reserved", { amount: formatCredits(totalReservedMicrocredits(account), 6) })}</strong>
                    <div>{reservedPools.map((pool) => `${pool.label} ${formatCredits(pool.reserved, 6)}`).join(" · ")}</div>
                </div>
            ) : null}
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
