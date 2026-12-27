import { PaymentBrandIcon } from "@/components/payment-brand-icons";
import { Callout } from "@/pages/admin/ui/controls";
import { App, Button, ColorPicker, DatePicker, Form, Input, InputNumber, Tabs, Typography } from "antd";
import { AdminDrawer } from "@/pages/admin/ui/overlays";
import { AdminFieldTag, AdminRecordCell, AdminRecordFacts, AdminRecordTime } from "../ui/record";
import { Switch } from "@/pages/admin/ui/controls";
import type { ColumnsType } from "antd/es/table";
import dayjs, { type Dayjs } from "dayjs";
import { Eye, Plus, RefreshCw, Search, Settings2, TicketCheck, XCircle } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";

import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { PaginationBar } from "@/pages/admin/components/admin-ui";
import { WalletProductPreviewCard } from "@/components/layout/workspace-wallet-topup";
import { paymentOrderGrantLabel } from "@/lib/payment-order-grant";
import { normalizeTopupCardTheme, topupBadgeForeground } from "@/lib/topup-product";
import {
    closeAdminPaymentOrder,
    exportAdminPaymentOrders,
    exportAdminPaymentReconciliations,
    exportAdminPaymentReconciliationItems,
    createAdminTopupProduct,
    formatPaymentAmount,
    getAdminPaymentSettings,
    updateAdminPaymentSettings,
    type PaymentCurrency,
    listAdminPaymentOrders,
    listAdminPaymentProviders,
    listAdminPaymentReconciliationItems,
    listAdminPaymentReconciliations,
    listAdminTopupProducts,
    queryAdminPaymentOrder,
    runAdminPaymentReconciliation,
    updateAdminPaymentProvider,
    updateAdminTopupProduct,
    type AdminPaymentProvider,
    type AdminPaymentOrder,
    type PaymentOrder,
    type PaymentOrderFilters,
    type PaymentReconciliationFilters,
    type PaymentReconciliationItem,
    type PaymentReconciliationRun,
    type TopupCardTheme,
    type TopupProduct,
    type TopupProductInput,
    type TopupPromotionDisplay,
} from "@/services/api/payments";

import { AdminPageFrame } from "../components/admin-shell";
import { AdminDataTable, AdminExportButton, AdminFilterChip, AdminFilterField, AdminFilterPopover, AdminRowActions, AdminStatusBadge, AdminTableEmpty, configuredSecretText } from "../components/admin-ui";
import { AdminUserDetailDrawer } from "../components/admin-user-detail-drawer";
import { PaymentInvoicesPanel } from "./payment-invoices-panel";
import "./payments-page.css";
import { MembershipCardsPanel } from "./membership-cards-panel";
import { Select } from "@/components/ui/base/select";

const RedemptionCodesPanel = lazy(() => import("../components/redemption-codes-panel"));
const PAYMENT_TAB_KEYS = new Set(["providers", "products", "membership", "redemption", "orders", "invoices", "reconciliation"]);

type ProviderFormValues = {
    enabled: boolean;
    closeAfterMinutes: number;
    values: Record<string, string>;
};

type ProductFormValues = {
    name: string;
    kind: TopupProduct["kind"];
    currency: PaymentCurrency;
    /** 售价主单位（元 / 美元），提交时换算为最小单位。 */
    amountYuan: number;
    credits?: number;
    bonusCredits?: number;
    storageGB?: number;
    bonusStorageGB?: number;
    referenceAmountYuan?: number;
    promotionDisplay: TopupPromotionDisplay;
    badgeText?: string;
    badgeColor?: string;
    featured: boolean;
    cardTheme: TopupCardTheme;
    subtitle?: string;
    perksText?: string;
    urgencyText?: string;
    showUnitValue: boolean;
    storageDurationMode?: "permanent" | "days";
    storageDurationDays?: number;
    enabled: boolean;
    sortOrder: number;
    saleStrategy: TopupProduct["saleStrategy"];
    periodDays?: number;
    periodPurchaseLimit?: number;
    stockTotal?: number;
    saleStartAt?: Dayjs;
    saleEndAt?: Dayjs;
};

function splitConfigList(value?: string) {
    return (value || "")
        .split(/[,，\n]/)
        .map((item) => item.trim())
        .filter(Boolean);
}

const paymentOrderStatus: Record<string, { label: string; tone: "neutral" | "success" | "warning" | "error" | "info" }> = {
    created: { label: "创建中", tone: "info" },
    pending: { label: "待支付", tone: "warning" },
    closing: { label: "关单中", tone: "warning" },
    closed: { label: "已关闭", tone: "neutral" },
    credited: { label: "已入账", tone: "success" },
    create_failed: { label: "下单失败", tone: "error" },
};

const reconciliationResult: Record<string, { label: string; tone: "neutral" | "success" | "warning" | "error" | "info" }> = {
    unchecked: { label: "待核对", tone: "neutral" },
    invalid_bill_record: { label: "账单明细异常", tone: "error" },
    matched: { label: "一致", tone: "success" },
    recovered: { label: "已自动补发", tone: "info" },
    local_order_not_found: { label: "本地订单缺失", tone: "error" },
    provider_record_missing: { label: "渠道记录缺失", tone: "error" },
    amount_mismatch: { label: "金额不一致", tone: "error" },
    trade_no_mismatch: { label: "交易号不一致", tone: "error" },
    credit_failed: { label: "补发失败", tone: "error" },
};

function reconciliationStatus(run: PaymentReconciliationRun) {
    if (run.status === "running") return { label: "执行中", tone: "info" } as const;
    if (run.status === "failed") return { label: run.billImportedAt ? "核对未完成" : "账单未导入", tone: "error" } as const;
    return { label: run.errorItems ? "核对完成，有差异" : "核对完成，无差异", tone: run.errorItems ? "warning" : "success" } as const;
}

export default function AdminPaymentsPage() {
    const { message, modal } = App.useApp();
    const location = useLocation();
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const tabParam = searchParams.get("tab");
    const activeTab = location.pathname.endsWith("/redemption-codes") ? "redemption" : tabParam && PAYMENT_TAB_KEYS.has(tabParam) ? tabParam : "providers";
    const setActiveTab = (nextTab: string) => {
        const query = nextTab === "providers" ? "" : `?tab=${encodeURIComponent(nextTab)}`;
        if (location.pathname.endsWith("/redemption-codes")) {
            navigate(`/admin/payments${query}`, { replace: true });
            return;
        }
        const next = new URLSearchParams(searchParams);
        if (nextTab === "providers") next.delete("tab");
        else next.set("tab", nextTab);
        setSearchParams(next, { replace: true });
    };
    const [redeemCreateOpen, setRedeemCreateOpen] = useState(false);
    const [redeemCreateBlocked, setRedeemCreateBlocked] = useState(false);
    const [providers, setProviders] = useState<AdminPaymentProvider[]>([]);
    const [products, setProducts] = useState<TopupProduct[]>([]);
    const [loading, setLoading] = useState(true);
    const [defaultCurrency, setDefaultCurrency] = useState<PaymentCurrency>("USD");
    const [usdCnyRate, setUsdCnyRate] = useState("");
    const [rateDraft, setRateDraft] = useState("");
    const [currencySaving, setCurrencySaving] = useState(false);

    const [providerDrawer, setProviderDrawer] = useState<AdminPaymentProvider>();
    const [providerSaving, setProviderSaving] = useState(false);
    const [providerForm] = Form.useForm<ProviderFormValues>();

    const [productDrawer, setProductDrawer] = useState<TopupProduct | null | undefined>();
    const [productPreviewCollapsed, setProductPreviewCollapsed] = useState(false);
    const [productSaving, setProductSaving] = useState(false);
    const [productForm] = Form.useForm<ProductFormValues>();
    const selectedPromotion = Form.useWatch("promotionDisplay", productForm) || "none";
    const selectedProductStrategy = Form.useWatch("saleStrategy", productForm) || "unlimited";
    const selectedProductKind = Form.useWatch("kind", productForm) || "credits";
    const selectedStorageDurationMode = Form.useWatch("storageDurationMode", productForm) || "permanent";
    const selectedProductCurrency: PaymentCurrency = Form.useWatch("currency", productForm) || defaultCurrency;
    const watchedProductValues = Form.useWatch([], productForm);

    const [orders, setOrders] = useState<AdminPaymentOrder[]>([]);
    const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
    const [selectedOrder, setSelectedOrder] = useState<AdminPaymentOrder | null>(null);
    const [orderTotal, setOrderTotal] = useState(0);
    const [orderPage, setOrderPage] = useState(1);
    const [orderPageSize, setOrderPageSize] = useState(30);
    const [orderStatusFilter, setOrderStatusFilter] = useState("all");
    const [orderKeyword, setOrderKeyword] = useState("");
    const [orderProviderFilter, setOrderProviderFilter] = useState("all");
    const [orderTimeField, setOrderTimeField] = useState<"created" | "paid" | "credited">("created");
    const [orderDates, setOrderDates] = useState<[Dayjs | null, Dayjs | null] | null>(null);
    const [appliedOrders, setAppliedOrders] = useState<PaymentOrderFilters>({ timeField: "created" });
    const [ordersReady, setOrdersReady] = useState(false);
    const orderRequest = useRef<AbortController | null>(null);
    const [ordersLoading, setOrdersLoading] = useState(false);
    const [orderActionId, setOrderActionId] = useState("");

    const [runs, setRuns] = useState<PaymentReconciliationRun[]>([]);
    const [runTotal, setRunTotal] = useState(0);
    const [runPage, setRunPage] = useState(1);
    const [runPageSize, setRunPageSize] = useState(30);
    const [runsLoading, setRunsLoading] = useState(false);
    const [runProviderFilter, setRunProviderFilter] = useState("all");
    const [runStatusFilter, setRunStatusFilter] = useState("all");
    const [runDates, setRunDates] = useState<[Dayjs | null, Dayjs | null] | null>(null);
    const [appliedRuns, setAppliedRuns] = useState<PaymentReconciliationFilters>({});
    const [runsReady, setRunsReady] = useState(false);
    const runRequest = useRef<AbortController | null>(null);
    const [runningBill, setRunningBill] = useState(false);
    const [billProviderId, setBillProviderId] = useState("");
    const [billDate, setBillDate] = useState<Dayjs>(dayjs().subtract(1, "day"));
    const [detailRun, setDetailRun] = useState<PaymentReconciliationRun>();
    const [detailItems, setDetailItems] = useState<PaymentReconciliationItem[]>([]);
    const [detailTotal, setDetailTotal] = useState(0);
    const [detailPage, setDetailPage] = useState(1);
    const [detailPageSize, setDetailPageSize] = useState(50);
    const [detailResult, setDetailResult] = useState("all");
    const [detailLoading, setDetailLoading] = useState(false);
    const [detailReady, setDetailReady] = useState(false);
    const detailRequest = useRef<AbortController | null>(null);

    const debouncedOrderKeyword = useDebouncedValue(orderKeyword);
    const orderFrom = orderDates?.[0]?.format("YYYY-MM-DD");
    const orderTo = orderDates?.[1]?.format("YYYY-MM-DD");
    const runFrom = runDates?.[0]?.format("YYYY-MM-DD");
    const runTo = runDates?.[1]?.format("YYYY-MM-DD");
    const orderFilters: PaymentOrderFilters = useMemo(
        () => ({
            timeField: orderTimeField,
            status: orderStatusFilter === "all" ? undefined : orderStatusFilter,
            keyword: debouncedOrderKeyword.trim() || undefined,
            providerId: orderProviderFilter === "all" ? undefined : orderProviderFilter,
            from: orderFrom,
            to: orderTo,
        }),
        [debouncedOrderKeyword, orderFrom, orderProviderFilter, orderStatusFilter, orderTimeField, orderTo],
    );
    const runFilters: PaymentReconciliationFilters = useMemo(
        () => ({
            providerId: runProviderFilter === "all" ? undefined : runProviderFilter,
            status: runStatusFilter === "all" ? undefined : runStatusFilter,
            from: runFrom,
            to: runTo,
        }),
        [runFrom, runProviderFilter, runStatusFilter, runTo],
    );
    const hasOrderDateFilter = Boolean(orderFrom || orderTo || orderTimeField !== "created");
    const hasOrderFilters = Boolean(orderKeyword.trim() || orderStatusFilter !== "all" || orderProviderFilter !== "all" || hasOrderDateFilter);
    const hasRunFilters = Boolean(runProviderFilter !== "all" || runStatusFilter !== "all" || runFrom || runTo);
    const resetOrderFilters = () => {
        setOrderKeyword("");
        setOrderStatusFilter("all");
        setOrderProviderFilter("all");
        setOrderTimeField("created");
        setOrderDates(null);
    };
    const resetRunFilters = () => {
        setRunProviderFilter("all");
        setRunStatusFilter("all");
        setRunDates(null);
    };

    const loadBase = async () => {
        setLoading(true);
        try {
            const [providerResult, productResult, settingsResult] = await Promise.all([listAdminPaymentProviders(), listAdminTopupProducts(), getAdminPaymentSettings()]);
            setProviders(providerResult.providers);
            setProducts(productResult.products);
            setDefaultCurrency(settingsResult.settings.defaultCurrency);
            setUsdCnyRate(settingsResult.settings.usdCnyRate || "");
            setRateDraft(settingsResult.settings.usdCnyRate || "");
            setBillProviderId((current) => current || providerResult.providers.find((item) => item.configured)?.id || providerResult.providers[0]?.id || "");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "读取支付配置失败");
        } finally {
            setLoading(false);
        }
    };

    const loadOrders = async (page = orderPage, pageSize = orderPageSize, filters = appliedOrders) => {
        orderRequest.current?.abort();
        const controller = new AbortController();
        orderRequest.current = controller;
        setOrdersLoading(true);
        setOrdersReady(false);
        try {
            const result = await listAdminPaymentOrders({ ...filters, page, pageSize }, controller.signal);
            if (controller.signal.aborted) return;
            setOrders(result.orders);
            setOrderTotal(result.total);
            setOrderPage(result.page);
            setOrderPageSize(result.pageSize);
            setAppliedOrders(filters);
            setOrdersReady(true);
        } catch (error) {
            if (!controller.signal.aborted) message.error(error instanceof Error ? error.message : "读取支付订单失败");
        } finally {
            if (!controller.signal.aborted) setOrdersLoading(false);
        }
    };

    const loadRuns = async (page = runPage, pageSize = runPageSize, filters = appliedRuns) => {
        runRequest.current?.abort();
        const controller = new AbortController();
        runRequest.current = controller;
        setRunsLoading(true);
        setRunsReady(false);
        try {
            const result = await listAdminPaymentReconciliations({ ...filters, page, pageSize }, controller.signal);
            if (controller.signal.aborted) return;
            setRuns(result.runs);
            setRunTotal(result.total);
            setRunPage(result.page);
            setRunPageSize(result.pageSize);
            setAppliedRuns(filters);
            setRunsReady(true);
        } catch (error) {
            if (!controller.signal.aborted) message.error(error instanceof Error ? error.message : "读取对账记录失败");
        } finally {
            if (!controller.signal.aborted) setRunsLoading(false);
        }
    };

    useEffect(() => {
        void loadBase();
        return () => {
            orderRequest.current?.abort();
            runRequest.current?.abort();
            detailRequest.current?.abort();
        };
    }, []);

    useEffect(() => {
        void loadOrders(1, orderPageSize, orderFilters);
    }, [orderFilters]);

    useEffect(() => {
        void loadRuns(1, runPageSize, runFilters);
    }, [runFilters]);

    const refresh = async () => {
        if (activeTab === "orders") await loadOrders();
        else if (activeTab === "reconciliation") await loadRuns();
        else await loadBase();
    };

    const openProvider = (provider: AdminPaymentProvider) => {
        providerForm.resetFields();
        const configValues = { ...(provider.values || {}) };
        for (const field of provider.configFields) {
            if (!configValues[field.name] && field.default !== undefined && field.default !== null) configValues[field.name] = String(field.default);
        }
        providerForm.setFieldsValue({ enabled: provider.configEnabled, closeAfterMinutes: provider.closeAfterMinutes || 30, values: configValues });
        setProviderDrawer(provider);
    };

    const saveProvider = async () => {
        if (!providerDrawer) return;
        const values = await providerForm.validateFields();
        setProviderSaving(true);
        try {
            await updateAdminPaymentProvider(providerDrawer.id, {
                enabled: values.enabled,
                closeAfterMinutes: values.closeAfterMinutes,
                values: Object.fromEntries(Object.entries(values.values || {}).map(([key, value]) => [key, String(value || "")])),
            });
            message.success(`${providerDrawer.name}配置已保存为新版本`);
            setProviderDrawer(undefined);
            await loadBase();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存支付渠道失败");
        } finally {
            setProviderSaving(false);
        }
    };

    const openProduct = (product?: TopupProduct) => {
        productForm.resetFields();
        productForm.setFieldsValue(
            product
                ? {
                      name: product.name,
                      kind: product.kind || "credits",
                      currency: product.currency || "CNY",
                      amountYuan: product.amountFen / 100,
                      credits: product.kind === "storage" ? undefined : (product.creditsMicrocredits - product.bonusCreditsMicrocredits) / 1_000_000,
                      bonusCredits: product.bonusCreditsMicrocredits / 1_000_000,
                      storageGB: product.kind === "storage" ? (product.storageBytes - product.bonusStorageBytes) / 1024 ** 3 : undefined,
                      bonusStorageGB: product.bonusStorageBytes / 1024 ** 3,
                      referenceAmountYuan: product.referenceAmountFen ? product.referenceAmountFen / 100 : undefined,
                      promotionDisplay: product.promotionDisplay,
                      badgeText: product.badgeText,
                      badgeColor: product.badgeColor || "#D5B574",
                      featured: product.featured,
                      cardTheme: normalizeTopupCardTheme(product.cardTheme),
                      subtitle: product.subtitle || "",
                      perksText: (product.perks || []).join("\n"),
                      urgencyText: product.urgencyText || "",
                      showUnitValue: Boolean(product.showUnitValue),
                      storageDurationMode: product.storageDurationDays ? "days" : "permanent",
                      storageDurationDays: product.storageDurationDays || undefined,
                      enabled: product.enabled,
                      sortOrder: product.sortOrder,
                      saleStrategy: product.saleStrategy || "unlimited",
                      periodDays: product.periodDays,
                      periodPurchaseLimit: product.periodPurchaseLimit,
                      stockTotal: product.stockTotal,
                      saleStartAt: product.saleStartAt ? dayjs(product.saleStartAt) : undefined,
                      saleEndAt: product.saleEndAt ? dayjs(product.saleEndAt) : undefined,
                  }
                : {
                      kind: "credits",
                      currency: defaultCurrency,
                      enabled: true,
                      sortOrder: products.length * 10,
                      amountYuan: 10,
                      credits: 10,
                      bonusCredits: 0,
                      storageGB: 10,
                      bonusStorageGB: 0,
                      promotionDisplay: "none",
                      badgeText: "",
                      badgeColor: "#D5B574",
                      featured: false,
                      cardTheme: "standard",
                      subtitle: "",
                      perksText: "",
                      urgencyText: "",
                      showUnitValue: true,
                      storageDurationMode: "days",
                      storageDurationDays: 30,
                      saleStrategy: "unlimited",
                  },
        );
        setProductDrawer(product || null);
    };

    const saveProduct = async () => {
        if (productDrawer === undefined) return;
        const values = await productForm.validateFields().catch(() => undefined);
        if (!values) return;
        const input = productInputFromValues(values, productDrawer?.revision || 0, defaultCurrency);
        setProductSaving(true);
        try {
            if (productDrawer) await updateAdminTopupProduct(productDrawer.id, input);
            else await createAdminTopupProduct(input);
            message.success(productDrawer ? "充值商品已更新" : "充值商品已创建");
            setProductDrawer(undefined);
            await loadBase();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存充值商品失败");
        } finally {
            setProductSaving(false);
        }
    };

    // 充值设置整体保存：默认货币与汇率一起提交，避免只改一项时清空另一项。
    const savePaymentSettings = async (next: { defaultCurrency: PaymentCurrency; usdCnyRate: string }, successText: string) => {
        const previous = { defaultCurrency, usdCnyRate };
        setDefaultCurrency(next.defaultCurrency);
        setCurrencySaving(true);
        try {
            const result = await updateAdminPaymentSettings(next);
            setDefaultCurrency(result.settings.defaultCurrency);
            setUsdCnyRate(result.settings.usdCnyRate || "");
            setRateDraft(result.settings.usdCnyRate || "");
            message.success(successText);
        } catch (error) {
            setDefaultCurrency(previous.defaultCurrency);
            setRateDraft(previous.usdCnyRate);
            message.error(error instanceof Error ? error.message : "保存充值设置失败");
        } finally {
            setCurrencySaving(false);
        }
    };

    const saveDefaultCurrency = (currency: PaymentCurrency) => savePaymentSettings({ defaultCurrency: currency, usdCnyRate }, `默认充值货币已切换为 ${currency}`);

    const saveUsdCnyRate = () => {
        const rate = rateDraft.trim();
        if (rate === usdCnyRate) return;
        void savePaymentSettings({ defaultCurrency, usdCnyRate: rate }, rate ? `汇率已更新为 1 USD = ${rate} CNY` : "已清除汇率，跨币种渠道将不可下单");
    };

    const queryOrder = async (order: PaymentOrder) => {
        setOrderActionId(order.id);
        try {
            await queryAdminPaymentOrder(order.id);
            message.success("已向支付渠道查单");
            await loadOrders();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "查单失败");
        } finally {
            setOrderActionId("");
        }
    };

    const closeOrder = (order: PaymentOrder) => {
        modal.confirm({
            title: "关闭未支付订单？",
            content: "系统会先向支付渠道查单；若渠道已支付则立即入账，否则执行关单。",
            okText: "查单并关单",
            cancelText: "取消",
            onOk: async () => {
                setOrderActionId(order.id);
                try {
                    await closeAdminPaymentOrder(order.id);
                    message.success("订单状态已更新");
                    await loadOrders();
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "关单失败");
                    throw error;
                } finally {
                    setOrderActionId("");
                }
            },
        });
    };

    const runReconciliation = async () => {
        if (!billProviderId || !billDate) return;
        setRunningBill(true);
        try {
            const result = await runAdminPaymentReconciliation({ providerId: billProviderId, billDate: billDate.format("YYYY-MM-DD") });
            if (result.run.status === "running") {
                message.info("该渠道与账单日期的对账正在执行，请稍后刷新查看结果");
            } else {
                message.success(result.run.recoveredItems ? `对账完成，自动补发 ${result.run.recoveredItems} 笔` : "对账完成");
            }
            await loadRuns(1, runPageSize);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "执行对账失败");
            await loadRuns(1, runPageSize);
        } finally {
            setRunningBill(false);
        }
    };

    const openRunDetails = async (run: PaymentReconciliationRun, page = 1, pageSize = detailPageSize, result = detailResult) => {
        detailRequest.current?.abort();
        const controller = new AbortController();
        detailRequest.current = controller;
        setDetailRun(run);
        setDetailResult(result);
        setDetailLoading(true);
        setDetailReady(false);
        try {
            const response = await listAdminPaymentReconciliationItems(run.id, { result: result === "all" ? undefined : result, page, pageSize }, controller.signal);
            if (controller.signal.aborted) return;
            setDetailRun(response.run);
            setDetailItems(response.items);
            setDetailTotal(response.total);
            setDetailPage(response.page);
            setDetailPageSize(response.pageSize);
            setDetailReady(true);
        } catch (error) {
            if (!controller.signal.aborted) message.error(error instanceof Error ? error.message : "读取对账明细失败");
        } finally {
            if (!controller.signal.aborted) setDetailLoading(false);
        }
    };

    const providerNames = useMemo(() => Object.fromEntries(providers.map((item) => [item.id, item.name])), [providers]);

    const providerColumns: ColumnsType<AdminPaymentProvider> = [
        {
            title: "支付渠道",
            key: "provider",
            render: (_, provider) => (
                <div className="flex items-center gap-3">
                    <PaymentBrandIcon providerId={provider.id} />
                    <AdminRecordCell primary={provider.name} secondary={provider.id} />
                </div>
            ),
        },
        { title: "支付方式", dataIndex: "checkoutMode", width: 120, render: (value) => <AdminFieldTag>{value === "qr_code" ? "扫码支付" : "网站跳转"}</AdminFieldTag> },
        {
            title: "状态",
            key: "status",
            width: 180,
            align: "center",
            render: (_, provider) => (
                <div className="flex flex-col items-center gap-2">
                    <AdminStatusBadge label={provider.enabled ? "可用" : "不可用"} tone={provider.enabled ? "success" : "neutral"} />
                    <span className="text-xs text-foreground/45">
                        插件{provider.pluginEnabled ? "已开放" : "已停用"} · 配置{provider.configEnabled ? "已启用" : "已停用"}
                    </span>
                </div>
            ),
        },
        { title: "未支付自动关闭", dataIndex: "closeAfterMinutes", width: 150, align: "center", render: (value) => `${value || 30} 分钟` },
        { title: "配置版本", dataIndex: "version", width: 105, align: "center", render: (value) => (value ? `v${value}` : "未配置") },
        {
            title: "操作",
            key: "actions",
            width: 100,
            align: "center",
            render: (_, provider) => (
                <Button size="small" icon={<Settings2 className="size-3.5" />} onClick={() => openProvider(provider)}>
                    配置
                </Button>
            ),
        },
    ];

    const productColumns: ColumnsType<TopupProduct> = [
        {
            title: "商品",
            key: "name",
            render: (_, product) => <AdminRecordCell primary={product.name} />,
        },
        { title: "售价", dataIndex: "amountFen", width: 130, align: "right", render: (value, product) => <span className="font-medium tabular-nums">{formatPaymentAmount(value, product.currency)}</span> },
        {
            title: "权益",
            key: "grant",
            width: 180,
            align: "right",
            render: (_, product) => <span className="tabular-nums">{paymentOrderGrantLabel({ ...product, productKind: product.kind })}</span>,
        },
        {
            title: "上架策略",
            key: "strategy",
            width: 180,
            render: (_, product) => {
                const strategy = product.saleStrategy || "unlimited";
                const label =
                    strategy === "periodic"
                        ? `周期 ${product.periodDays} 天 / ${product.periodPurchaseLimit} 次`
                        : strategy === "inventory"
                          ? `库存 ${product.stockRemaining ?? 0} / ${product.stockTotal ?? 0}`
                          : strategy === "timed"
                            ? `${product.saleStatus === "upcoming" ? "待发售" : product.saleStatus === "ended" ? "已结束" : "限时"}`
                            : "不限量";
                return <AdminFieldTag>{label}</AdminFieldTag>;
            },
        },
        {
            title: "状态",
            dataIndex: "enabled",
            width: 120,
            align: "center",
            render: (value, product) => {
                const status = product.saleStatus;
                const label = !value ? "已停用" : status === "upcoming" ? "待发售" : status === "ended" ? "已结束" : status === "sold_out" ? "已售罄" : "销售中";
                return <AdminStatusBadge label={label} tone={label === "销售中" ? "success" : label === "已售罄" || label === "已结束" ? "warning" : "neutral"} />;
            },
        },
        { title: "排序", dataIndex: "sortOrder", width: 75, align: "right" },
        {
            title: "操作",
            key: "actions",
            width: 90,
            align: "center",
            render: (_, product) => (
                <Button size="small" onClick={() => openProduct(product)}>
                    编辑
                </Button>
            ),
        },
    ];

    const orderColumns: ColumnsType<AdminPaymentOrder> = [
        { title: "创建时间", dataIndex: "createdAt", width: 115, render: (value: string) => <AdminRecordTime value={value} /> },
        {
            title: "商品 / 订单号",
            key: "order",
            width: 215,
            render: (_, order) => (
                <AdminRecordCell
                    primary={
                        <button type="button" className="admin-table-primary-link" title={order.productName} onClick={() => setSelectedOrder(order)}>
                            {order.productName}
                        </button>
                    }
                    secondary={
                        <Typography.Text className="font-mono text-xs" title={order.merchantOrderNo} copyable={{ text: order.merchantOrderNo }}>
                            {order.merchantOrderNo.length > 20 ? `${order.merchantOrderNo.slice(0, 10)}…${order.merchantOrderNo.slice(-6)}` : order.merchantOrderNo}
                        </Typography.Text>
                    }
                />
            ),
        },
        {
            title: "用户",
            key: "user",
            width: 205,
            render: (_, { user, userId }) =>
                user ? (
                    <AdminRecordCell
                        primary={
                            <button type="button" className="admin-table-primary-link" title={user.displayName || user.username} onClick={() => setSelectedUserId(user.id)}>
                                {user.displayName || user.username}
                            </button>
                        }
                        secondary={`@${user.username} · ${user.email || "未填写邮箱"}`}
                    />
                ) : (
                    <AdminRecordCell primary="用户不存在" secondary={userId && <Typography.Text className="text-xs" title={userId} copyable={{ text: userId }}>{`${userId.slice(0, 8)}…${userId.slice(-6)}`}</Typography.Text>} />
                ),
        },
        {
            title: "渠道",
            dataIndex: "providerId",
            width: 150,
            render: (value) => (
                <span className="inline-flex items-center gap-2">
                    <PaymentBrandIcon providerId={value} compact />
                    {providerNames[value] || value}
                </span>
            ),
        },
        {
            title: "金额 / 权益",
            key: "amount",
            width: 170,
            align: "right",
            render: (_, order) => (
                <div>
                    <div className="font-medium tabular-nums">{formatPaymentAmount(order.amountFen, order.currency)}</div>
                    {order.chargeCurrency && (order.chargeCurrency !== order.currency || order.chargeAmountFen !== order.amountFen) ? (
                        <div className="text-xs tabular-nums text-foreground/60" title={order.exchangeRate ? `1 USD = ${order.exchangeRate} CNY` : undefined}>
                            实收 {formatPaymentAmount(order.chargeAmountFen, order.chargeCurrency)}
                        </div>
                    ) : null}
                    <div className="text-xs text-foreground/45">{paymentOrderGrantLabel(order)}</div>
                </div>
            ),
        },
        { title: "状态", dataIndex: "status", width: 110, align: "center", render: (value) => <AdminStatusBadge {...(paymentOrderStatus[value] || { label: value, tone: "neutral" as const })} /> },
        {
            title: "操作",
            key: "actions",
            width: 220,
            fixed: "right",
            align: "center",
            // 只显示当前状态下能执行的操作：已到账或已关闭的订单只剩“详情”，不再出现一排禁用按钮或“更多”。
            render: (_, order) => (
                <AdminRowActions
                    primary={{ label: "详情", icon: <Eye className="size-3.5" />, onClick: () => setSelectedOrder(order) }}
                    actions={[
                        ...(!["credited", "closed"].includes(order.status) ? [{ key: "sync", label: "同步状态", icon: <RefreshCw className="size-3.5" />, disabled: Boolean(orderActionId), onClick: () => queryOrder(order) }] : []),
                        ...(["created", "pending", "create_failed", "closing"].includes(order.status)
                            ? [{ key: "close", label: "关闭", icon: <XCircle className="size-3.5" />, danger: true, disabled: Boolean(orderActionId), onClick: () => closeOrder(order) }]
                            : []),
                    ]}
                />
            ),
        },
    ];

    const runColumns: ColumnsType<PaymentReconciliationRun> = [
        { title: "账单日期", dataIndex: "billDate", width: 120, render: (value: string) => <AdminRecordCell primary={value} /> },
        {
            title: "渠道",
            dataIndex: "providerId",
            width: 190,
            render: (value) => (
                <span className="inline-flex items-center gap-2">
                    <PaymentBrandIcon providerId={value} compact />
                    {providerNames[value] || value}
                </span>
            ),
        },
        {
            title: "状态",
            dataIndex: "status",
            width: 130,
            align: "center",
            render: (_, run) => <AdminStatusBadge {...reconciliationStatus(run)} />,
        },
        { title: "一致", dataIndex: "matchItems", width: 80, align: "right" },
        { title: "自动补发", dataIndex: "recoveredItems", width: 100, align: "right", render: (value) => <span className={value ? "font-medium text-status-success" : ""}>{value}</span> },
        { title: "异常", dataIndex: "errorItems", width: 80, align: "right", render: (value) => <span className={value ? "font-medium text-status-error" : ""}>{value}</span> },
        { title: "完成时间", dataIndex: "completedAt", width: 125, render: (value?: string) => (value ? <AdminRecordTime value={value} /> : "—") },
        {
            title: "明细",
            key: "actions",
            width: 90,
            align: "center",
            render: (_, run) => (
                <Button type="text" size="small" icon={<Eye className="size-3.5" />} onClick={() => void openRunDetails(run, 1, detailPageSize, "all")}>
                    查看
                </Button>
            ),
        },
    ];

    const detailColumns: ColumnsType<PaymentReconciliationItem> = [
        {
            title: "商户订单号",
            dataIndex: "merchantOrderNo",
            width: 250,
            render: (value: string) =>
                value ? (
                    <Typography.Text className="break-all font-mono text-xs" copyable>
                        {value}
                    </Typography.Text>
                ) : (
                    "—"
                ),
        },
        {
            title: "渠道交易号",
            dataIndex: "providerTradeNo",
            width: 220,
            render: (value?: string) =>
                value ? (
                    <Typography.Text className="break-all font-mono text-xs" copyable>
                        {value}
                    </Typography.Text>
                ) : (
                    "—"
                ),
        },
        { title: "金额", dataIndex: "amountFen", width: 110, align: "right", render: (value, item) => `${item.currency} ${(value / 100).toFixed(2)}` },
        { title: "结果", dataIndex: "result", width: 135, render: (value) => <AdminStatusBadge {...(reconciliationResult[value] || { label: value, tone: "neutral" as const })} /> },
        { title: "说明", dataIndex: "detail", render: (value, item) => value || (item.result === "matched" ? "账单与本地订单一致" : "—") },
    ];

    return (
        <AdminPageFrame
            title="支付与兑换"
            description="管理系统支付渠道、充值商品、会员卡、兑换码批次与 T+1 对账"
            actions={
                <>
                    <Button icon={<RefreshCw className="size-4" />} loading={loading || ordersLoading || runsLoading} onClick={() => void refresh()}>
                        刷新
                    </Button>
                    {activeTab === "products" ? (
                        <Button type="primary" icon={<Plus className="size-4" />} onClick={() => openProduct()}>
                            新增商品
                        </Button>
                    ) : null}
                    {activeTab === "redemption" ? (
                        <Button type="primary" disabled={redeemCreateBlocked} title={redeemCreateBlocked ? "请先核对上一次结果不确定的生成请求" : undefined} icon={<TicketCheck className="size-4" />} onClick={() => setRedeemCreateOpen(true)}>
                            生成批次
                        </Button>
                    ) : null}
                </>
            }
            scroll
        >
            {activeTab !== "redemption" ? (
                <Callout className="my-3" tone="info" title="平台不提供支付退款">
                    管理端仅提供查单、关单和对账。关单前始终先向渠道查单；对账发现已支付未入账订单时会幂等补发积分。
                </Callout>
            ) : null}
            <Tabs
                activeKey={activeTab}
                onChange={setActiveTab}
                items={[
                    {
                        key: "providers",
                        label: "支付渠道",
                        children: <AdminDataTable table={{ rowKey: "id", loading, columns: providerColumns, dataSource: providers, pagination: false, scroll: { x: 980 } }} empty={<AdminTableEmpty title="没有发现支付渠道插件" />} />,
                    },
                    {
                        key: "products",
                        label: "充值商品",
                        children: (
                            <AdminDataTable
                                toolbar={
                                    <label className="flex flex-wrap items-center gap-2 text-sm" title="新建商品默认使用该货币，用户充值面板优先展示该货币的商品；已有商品价格不会被改写。">
                                        <span className="text-foreground/65">默认充值货币</span>
                                        <Select
                                            className="w-36"
                                            aria-label="默认充值货币"
                                            value={defaultCurrency}
                                            disabled={currencySaving}
                                            options={[
                                                { value: "CNY", label: "CNY 人民币" },
                                                { value: "USD", label: "USD 美元" },
                                            ]}
                                            onChange={(value) => void saveDefaultCurrency(value as PaymentCurrency)}
                                        />
                                        <span className="ml-2 text-foreground/65">1 USD =</span>
                                        <Input
                                            className="w-28"
                                            aria-label="USD/CNY 汇率"
                                            inputMode="decimal"
                                            value={rateDraft}
                                            disabled={currencySaving}
                                            placeholder="未配置"
                                            title="商品货币与支付渠道结算货币不同时，按此汇率换算实收金额并写入订单；留空则跨币种渠道不可下单。已创建订单不受影响。"
                                            onChange={(event) => setRateDraft(event.target.value)}
                                            onBlur={saveUsdCnyRate}
                                            onPressEnter={saveUsdCnyRate}
                                        />
                                        <span className="text-foreground/65">CNY</span>
                                    </label>
                                }
                                table={{ rowKey: "id", loading, columns: productColumns, dataSource: products.filter((p) => p.kind !== "membership"), pagination: false, scroll: { x: 820 } }}
                                empty={<AdminTableEmpty title="还没有充值商品" />}
                            />
                        ),
                    },
                    {
                        key: "membership",
                        label: "会员卡",
                        children: <MembershipCardsPanel products={products} loading={loading} defaultCurrency={defaultCurrency} reload={loadBase} />,
                    },
                    {
                        key: "redemption",
                        label: "兑换码",
                        children: (
                            <Suspense fallback={<div className="py-12 text-center text-sm text-foreground/50">正在读取兑换码批次...</div>}>
                                <RedemptionCodesPanel createOpen={redeemCreateOpen} onCreateOpenChange={setRedeemCreateOpen} onCreateBlockedChange={setRedeemCreateBlocked} />
                            </Suspense>
                        ),
                    },
                    {
                        key: "orders",
                        label: "支付订单",
                        children: (
                            <AdminDataTable
                                toolbarActive={hasOrderFilters}
                                onReset={resetOrderFilters}
                                toolbar={
                                    <Input
                                        className="app-list-search"
                                        allowClear
                                        prefix={<Search className="size-4 text-foreground/40" />}
                                        value={orderKeyword}
                                        placeholder="搜索名称、用户名、邮箱、订单号"
                                        title="支持名称、用户名、邮箱、订单号、渠道交易号和完整用户 ID"
                                        onChange={(event) => setOrderKeyword(event.target.value)}
                                    />
                                }
                                toolbarFilters={
                                    <>
                                        <Select
                                            className="w-32"
                                            aria-label="订单状态"
                                            value={orderStatusFilter}
                                            onChange={setOrderStatusFilter}
                                            options={[{ value: "all", label: "全部状态" }, ...Object.entries(paymentOrderStatus).map(([value, item]) => ({ value, label: item.label }))]}
                                        />
                                        <Select
                                            className="w-40"
                                            aria-label="订单支付渠道"
                                            value={orderProviderFilter}
                                            onChange={setOrderProviderFilter}
                                            options={[{ value: "all", label: "全部支付渠道" }, ...providers.map((provider) => ({ value: provider.id, label: provider.name }))]}
                                        />
                                        <AdminFilterPopover
                                            activeCount={Number(hasOrderDateFilter)}
                                            onReset={() => {
                                                setOrderTimeField("created");
                                                setOrderDates(null);
                                            }}
                                        >
                                            <AdminFilterField label="时间口径">
                                                <Select
                                                    aria-label="订单时间口径"
                                                    value={orderTimeField}
                                                    onChange={setOrderTimeField}
                                                    options={[
                                                        { value: "created", label: "创建时间" },
                                                        { value: "paid", label: "支付时间" },
                                                        { value: "credited", label: "入账时间" },
                                                    ]}
                                                />
                                            </AdminFilterField>
                                            <AdminFilterField label="日期范围（北京时间）">
                                                <DatePicker.RangePicker value={orderDates} onChange={setOrderDates} placeholder={["开始日期", "结束日期"]} />
                                            </AdminFilterField>
                                        </AdminFilterPopover>
                                    </>
                                }
                                toolbarActiveFilters={
                                    hasOrderDateFilter ? (
                                        <AdminFilterChip
                                            label={`${orderTimeField === "paid" ? "支付" : orderTimeField === "credited" ? "入账" : "创建"}：${orderFrom || "不限"} 至 ${orderTo || "不限"}`}
                                            onRemove={() => {
                                                setOrderTimeField("created");
                                                setOrderDates(null);
                                            }}
                                        />
                                    ) : undefined
                                }
                                trailing={
                                    <span title="导出筛选后的全部订单，最多 10000 行">
                                        <AdminExportButton
                                            label="导出 CSV"
                                            disabled={!ordersReady || ordersLoading || orderTotal === 0}
                                            exportFile={() => exportAdminPaymentOrders(appliedOrders)}
                                            fileName={() => `支付订单-${dayjs().format("YYYYMMDD-HHmmss")}.csv`}
                                        />
                                    </span>
                                }
                                table={{ rowKey: "id", loading: ordersLoading, columns: orderColumns, dataSource: orders, pagination: false, tableLayout: "fixed", scroll: { x: 1110 } }}
                                empty={<AdminTableEmpty filtered={hasOrderFilters} title="没有支付订单" />}
                                footer={<PaginationBar alwaysShow current={orderPage} pageSize={orderPageSize} total={orderTotal} onChange={(page, size) => void loadOrders(size !== orderPageSize ? 1 : page, size, orderFilters)} />}
                            />
                        ),
                    },
                    {
                        key: "invoices",
                        label: "发票申请",
                        children: <PaymentInvoicesPanel active={activeTab === "invoices"} />,
                    },
                    {
                        key: "reconciliation",
                        label: "支付对账",
                        children: (
                            <div className="space-y-4">
                                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-card p-3">
                                    <Select
                                        className="min-w-52"
                                        value={billProviderId || undefined}
                                        placeholder="选择支付渠道"
                                        onChange={setBillProviderId}
                                        options={providers.map((provider) => ({ value: provider.id, label: provider.name, disabled: !provider.configured }))}
                                    />
                                    <DatePicker value={billDate} allowClear={false} disabledDate={(date) => !date.isBefore(dayjs(), "day") || date.isBefore(dayjs().subtract(3, "month"), "day")} onChange={(date) => date && setBillDate(date)} />
                                    <Button type="primary" loading={runningBill} disabled={!billProviderId} onClick={() => void runReconciliation()}>
                                        执行对账
                                    </Button>
                                    <span className="text-xs text-foreground/45">每日 10:15 后核对昨日账单，并补跑近三个月内未完成的支付宝账单。</span>
                                </div>
                                <AdminDataTable
                                    toolbarActive={hasRunFilters}
                                    onReset={resetRunFilters}
                                    toolbar={
                                        <Select
                                            className="w-44"
                                            aria-label="对账支付渠道"
                                            value={runProviderFilter}
                                            onChange={setRunProviderFilter}
                                            options={[{ value: "all", label: "全部支付渠道" }, ...providers.map((provider) => ({ value: provider.id, label: provider.name }))]}
                                        />
                                    }
                                    toolbarFilters={
                                        <>
                                            <Select
                                                className="w-32"
                                                aria-label="对账执行状态"
                                                value={runStatusFilter}
                                                onChange={setRunStatusFilter}
                                                options={[
                                                    { value: "all", label: "全部状态" },
                                                    { value: "running", label: "执行中" },
                                                    { value: "completed", label: "已完成" },
                                                    { value: "failed", label: "失败" },
                                                ]}
                                            />
                                            <DatePicker.RangePicker value={runDates} onChange={setRunDates} placeholder={["账单开始日期", "账单结束日期"]} />
                                        </>
                                    }
                                    trailing={
                                        <span title="导出筛选后的全部对账汇总，含失败原因，最多 10000 行">
                                            <AdminExportButton
                                                label="导出汇总 CSV"
                                                disabled={!runsReady || runsLoading || runTotal === 0}
                                                exportFile={() => exportAdminPaymentReconciliations(appliedRuns)}
                                                fileName={() => `支付对账汇总-${dayjs().format("YYYYMMDD-HHmmss")}.csv`}
                                            />
                                        </span>
                                    }
                                    table={{ rowKey: "id", loading: runsLoading, columns: runColumns, dataSource: runs, pagination: false, scroll: { x: 1000 } }}
                                    empty={<AdminTableEmpty filtered={hasRunFilters} title="还没有对账记录" />}
                                    footer={<PaginationBar alwaysShow current={runPage} pageSize={runPageSize} total={runTotal} onChange={(page, size) => void loadRuns(size !== runPageSize ? 1 : page, size, runFilters)} />}
                                />
                            </div>
                        ),
                    },
                ]}
            />

            <AdminDrawer detail title="支付订单详情" open={Boolean(selectedOrder)} onClose={() => setSelectedOrder(null)}>
                {selectedOrder && (
                    <div className="admin-record-layout">
                        <AdminRecordFacts
                            title="订单概要"
                            entries={[
                                ["商品", selectedOrder.productName],
                                ["状态", <AdminStatusBadge {...(paymentOrderStatus[selectedOrder.status] || { label: selectedOrder.status, tone: "neutral" })} />],
                                ["订单金额", formatPaymentAmount(selectedOrder.amountFen, selectedOrder.currency)],
                                ["到账权益", paymentOrderGrantLabel(selectedOrder)],
                                ...(selectedOrder.membershipStartsAt && selectedOrder.membershipEndsAt
                                    ? [["会员权益时段", `${formatDateTime(selectedOrder.membershipStartsAt)} – ${formatDateTime(selectedOrder.membershipEndsAt)}`] as [string, string]]
                                    : []),
                                [
                                    "用户",
                                    selectedOrder.user ? (
                                        <button
                                            type="button"
                                            className="admin-table-primary-link"
                                            onClick={() => {
                                                setSelectedUserId(selectedOrder.user!.id);
                                                setSelectedOrder(null);
                                            }}
                                        >
                                            {selectedOrder.user.displayName || selectedOrder.user.username} · @{selectedOrder.user.username}
                                        </button>
                                    ) : (
                                        "用户不存在"
                                    ),
                                ],
                                ["邮箱", selectedOrder.user?.email || "未填写邮箱"],
                                ["用户 ID", selectedOrder.userId ? <Typography.Text copyable>{selectedOrder.userId}</Typography.Text> : "—"],
                            ]}
                        />
                        <div className="space-y-6">
                            <AdminRecordFacts
                                title="交易信息"
                                entries={[
                                    ["商户订单号", <Typography.Text copyable>{selectedOrder.merchantOrderNo}</Typography.Text>],
                                    ["渠道交易号", selectedOrder.providerTradeNo ? <Typography.Text copyable>{selectedOrder.providerTradeNo}</Typography.Text> : "—"],
                                    ["支付渠道", `${providerNames[selectedOrder.providerId] || selectedOrder.providerId}${selectedOrder.paymentMethod ? ` · ${selectedOrder.paymentMethod}` : ""}`],
                                    ["实收金额", `${formatPaymentAmount(selectedOrder.chargeAmountFen, selectedOrder.chargeCurrency || selectedOrder.currency)}${selectedOrder.exchangeRate ? `（1 USD = ${selectedOrder.exchangeRate} CNY）` : ""}`],
                                ]}
                            />
                            <AdminRecordFacts
                                title="订单时间"
                                entries={(
                                    [
                                        ["createdAt", "创建时间"],
                                        ["providerPaidAt", "支付时间"],
                                        ["creditedAt", "入账时间"],
                                        ["expiresAt", "过期时间"],
                                        ["closedAt", "关闭时间"],
                                    ] as const
                                ).map(([key, label]) => [label, selectedOrder[key] ? formatDateTime(selectedOrder[key]) : "—"])}
                            />
                        </div>
                    </div>
                )}
            </AdminDrawer>
            <AdminUserDetailDrawer userId={selectedUserId} onClose={() => setSelectedUserId(null)} />

            <AdminDrawer
                title={providerDrawer ? `配置 ${providerDrawer.name}` : "配置支付渠道"}
                width={620}
                open={Boolean(providerDrawer)}
                destroyOnHidden
                onClose={() => setProviderDrawer(undefined)}
                extra={
                    <Button type="primary" loading={providerSaving} onClick={() => void saveProvider()}>
                        保存新版本
                    </Button>
                }
            >
                {providerDrawer ? (
                    <Form form={providerForm} layout="vertical" requiredMark="optional">
                        <Callout
                            className="mb-4"
                            tone={providerDrawer.pluginEnabled ? "info" : "warning"}
                            title={providerDrawer.pluginEnabled ? "密钥会加密保存，历史订单固定使用创建时的配置版本。" : "该宿主插件当前已在插件管理中停用；保存配置后仍需开放插件才能接受新订单。"}
                        />
                        <Form.Item name="enabled" label="渠道配置启用" valuePropName="checked">
                            <Switch />
                        </Form.Item>
                        <Form.Item name="closeAfterMinutes" label="未支付订单自动关闭时间（分钟）" rules={[{ required: true }, { type: "number", min: 5, max: 1440 }]}>
                            <InputNumber min={5} max={1440} precision={0} className="w-full" />
                        </Form.Item>
                        {providerDrawer.configFields.map((field) => {
                            const secretReady = Boolean(providerDrawer.secretConfigured[field.name]);
                            const rules = field.required && !secretReady ? [{ required: true, message: `请输入${field.label || field.name}` }] : undefined;
                            const placeholder = field.secret && secretReady ? configuredSecretText : field.description || undefined;
                            const options = (field.values || []).map((value) => ({ value, label: value }));
                            if (field.type === "multiselect") {
                                // 多选值以逗号分隔字符串保存；允许输入清单外的值（如易支付自定义通道 bank:网银）。
                                return (
                                    <Form.Item
                                        key={field.name}
                                        name={["values", field.name]}
                                        label={field.label || field.name}
                                        extra={field.description}
                                        rules={rules}
                                        getValueProps={(value: string | undefined) => ({ value: splitConfigList(value) })}
                                        normalize={(value: string[] | undefined) =>
                                            (value || [])
                                                .map((item) => item.trim())
                                                .filter(Boolean)
                                                .join(",")
                                        }
                                    >
                                        <Select mode="tags" options={options} tokenSeparators={[",", "，"]} placeholder={placeholder} />
                                    </Form.Item>
                                );
                            }
                            const input =
                                field.type === "textarea" ? (
                                    <Input.TextArea autoSize={{ minRows: 4, maxRows: 10 }} placeholder={placeholder} autoComplete="off" />
                                ) : field.type === "password" || field.secret ? (
                                    <Input.Password placeholder={placeholder} autoComplete="new-password" />
                                ) : options.length ? (
                                    <Select options={options} placeholder={placeholder} />
                                ) : (
                                    <Input placeholder={placeholder} />
                                );
                            return (
                                <Form.Item key={field.name} name={["values", field.name]} label={field.label || field.name} extra={field.description} rules={rules}>
                                    {input}
                                </Form.Item>
                            );
                        })}
                    </Form>
                ) : null}
            </AdminDrawer>

            <AdminDrawer
                title={productDrawer ? "编辑套餐" : "新增套餐"}
                width={620}
                rootClassName="admin-payment-product-drawer"
                open={productDrawer !== undefined}
                destroyOnHidden
                onClose={() => setProductDrawer(undefined)}
                extra={
                    <Button type="primary" loading={productSaving} onClick={() => void saveProduct()}>
                        保存
                    </Button>
                }
            >
                <div className="admin-product-editor">
                    <aside className="admin-product-live-preview is-sticky" aria-label="前台卡片实时预览">
                        <div className="admin-product-live-preview-head">
                            <span className="admin-product-live-preview-label">前台卡片实时预览 · 修改任意字段即时同步</span>
                            <Button size="small" type="text" onClick={() => setProductPreviewCollapsed((prev) => !prev)}>
                                {productPreviewCollapsed ? "展开预览" : "收起预览"}
                            </Button>
                        </div>
                        {!productPreviewCollapsed ? (
                            <div className="admin-product-live-preview-stage wallet-topup">
                                <WalletProductPreviewCard product={previewTopupProductFromValues(watchedProductValues, productDrawer || undefined, defaultCurrency)} selected now={Date.now()} />
                            </div>
                        ) : null}
                    </aside>
                    <Form form={productForm} layout="vertical" requiredMark="optional" className="admin-product-form">
                        <section className="admin-product-section" aria-labelledby="product-information">
                            <h2 id="product-information">商品信息</h2>
                            <Form.Item name="name" label="套餐名称" rules={[{ required: true, max: 120, whitespace: true, message: "请输入120字以内的套餐名称" }]}>
                                <Input placeholder="例如：创作积分包 / 素材空间包" maxLength={120} />
                            </Form.Item>
                            <Form.Item name="kind" label="套餐类型" rules={[{ required: true }]} extra={productDrawer ? "类型创建后不能修改。" : "存储空间独立销售，不依赖积分功能开关。"}>
                                <Select
                                    disabled={Boolean(productDrawer)}
                                    options={[
                                        { value: "credits", label: "积分充值" },
                                        { value: "storage", label: "存储空间扩容" },
                                    ]}
                                />
                            </Form.Item>
                        </section>
                        <section className="admin-product-section" aria-labelledby="product-price">
                            <h2 id="product-price">售价与到账</h2>
                            <div className="admin-product-fields">
                                <Form.Item name="currency" label="售价货币" rules={[{ required: true }]}>
                                    <Select
                                        options={[
                                            { value: "CNY", label: "CNY 人民币" },
                                            { value: "USD", label: "USD 美元" },
                                        ]}
                                    />
                                </Form.Item>
                                <Form.Item name="amountYuan" label={selectedProductCurrency === "USD" ? "售价（美元）" : "售价（元）"} rules={[{ required: true }, { type: "number", min: 0.01, max: 1_000_000 }]}>
                                    <InputNumber min={0.01} max={1_000_000} precision={2} className="w-full" />
                                </Form.Item>
                            </div>
                            {selectedProductKind === "storage" ? (
                                <>
                                    <div className="admin-product-fields">
                                        <Form.Item
                                            name="storageGB"
                                            label="基础容量（GB）"
                                            dependencies={["bonusStorageGB"]}
                                            rules={[
                                                { required: true },
                                                { type: "integer", min: 1, max: 100_000 },
                                                { validator: (_, value) => (Number(value) + Number(productForm.getFieldValue("bonusStorageGB") || 0) <= 100_000 ? Promise.resolve() : Promise.reject(new Error("基础与赠送合计不能超过100000 GB"))) },
                                            ]}
                                        >
                                            <InputNumber min={1} max={100_000} precision={0} className="w-full" />
                                        </Form.Item>
                                        <Form.Item name="bonusStorageGB" label="赠送容量（GB）" rules={[{ type: "integer", min: 0, max: 99_999 }]}>
                                            <InputNumber min={0} max={99_999} precision={0} className="w-full" />
                                        </Form.Item>
                                    </div>
                                    <div className="admin-product-fields">
                                        <Form.Item name="storageDurationMode" label="有效期" rules={[{ required: true }]}>
                                            <Select
                                                options={[
                                                    { value: "days", label: "按天数" },
                                                    { value: "permanent", label: "永久有效" },
                                                ]}
                                            />
                                        </Form.Item>
                                        {selectedStorageDurationMode === "days" ? (
                                            <Form.Item name="storageDurationDays" label="有效天数" rules={[{ required: true }, { type: "integer", min: 1, max: 3650 }]}>
                                                <InputNumber min={1} max={3650} precision={0} className="w-full" />
                                            </Form.Item>
                                        ) : null}
                                    </div>
                                    <p>基础与赠送容量一次到账，使用同一有效期；从到账时刻起算，每次购买独立生效。</p>
                                </>
                            ) : (
                                <>
                                    <div className="admin-product-fields">
                                        <Form.Item
                                            name="credits"
                                            label="基础积分"
                                            dependencies={["bonusCredits"]}
                                            rules={[
                                                { required: true },
                                                {
                                                    validator: (_, value) => {
                                                        const base = Number(value),
                                                            total = Math.round((base + Number(productForm.getFieldValue("bonusCredits") || 0)) * 1_000_000);
                                                        return Number.isFinite(base) && base > 0 && total <= 1_000_000_000_000_000 && Number.isSafeInteger(total) ? Promise.resolve() : Promise.reject(new Error("基础积分须大于0，合计最多10亿积分"));
                                                    },
                                                },
                                            ]}
                                        >
                                            <InputNumber min={0.000001} max={1_000_000_000} precision={6} className="w-full" />
                                        </Form.Item>
                                        <Form.Item name="bonusCredits" label="赠送积分" rules={[{ type: "number", min: 0, max: 1_000_000_000 }]}>
                                            <InputNumber min={0} max={1_000_000_000} precision={6} className="w-full" />
                                        </Form.Item>
                                    </div>
                                    <p>基础与赠送积分合并为总到账数量，一次发放；不另设到期或消费规则。</p>
                                </>
                            )}
                        </section>
                        <section className="admin-product-section" aria-labelledby="product-marketing">
                            <h2 id="product-marketing">展示营销</h2>
                            <Form.Item name="promotionDisplay" label="优惠展示方式">
                                <PromotionDisplayControl />
                            </Form.Item>
                            {selectedPromotion !== "none" ? (
                                <Form.Item
                                    name="referenceAmountYuan"
                                    label={`参考价（${selectedProductCurrency === "USD" ? "美元" : "元"}）`}
                                    dependencies={["amountYuan"]}
                                    extra="填写真实参考价，货币与售价一致。"
                                    rules={[
                                        { required: true },
                                        { type: "number", max: 1_000_000 },
                                        { validator: (_, value) => (Number(value) > Number(productForm.getFieldValue("amountYuan")) ? Promise.resolve() : Promise.reject(new Error("参考价必须高于售价"))) },
                                    ]}
                                >
                                    <InputNumber min={0.01} max={1_000_000} precision={2} className="w-full" />
                                </Form.Item>
                            ) : null}
                            <Form.Item name="badgeText" label="徽章文字" rules={[{ max: 12, message: "徽章最多12个字" }]}>
                                <Input maxLength={12} placeholder="例如：限时优惠 / 创作者推荐" />
                            </Form.Item>
                            <Form.Item
                                name="badgeColor"
                                label="徽章颜色"
                                dependencies={["badgeText"]}
                                rules={[{ validator: (_, value) => ((!productForm.getFieldValue("badgeText")?.trim() && !value) || topupBadgeForeground(value || "") ? Promise.resolve() : Promise.reject(new Error("请输入完整的 #RRGGBB 色值"))) }]}
                            >
                                <ProductBadgeColorControl />
                            </Form.Item>
                            <Form.Item name="featured" label="推荐套餐" valuePropName="checked" extra="突出展示该套餐，不代表销量或成交排名。">
                                <Switch />
                            </Form.Item>
                            <div className="admin-product-fields">
                                <Form.Item name="cardTheme" label="卡面视觉主题" extra="黑金尊享适合高客单大额档，限时秒杀适合促销档。">
                                    <Select
                                        options={[
                                            { value: "standard", label: "标准雅致卡" },
                                            { value: "popular", label: "主推琥珀流光卡" },
                                            { value: "vip", label: "黑金尊享卡（高价值档）" },
                                            { value: "flash", label: "限时秒杀卡（大促氛围）" },
                                        ]}
                                    />
                                </Form.Item>
                                <Form.Item name="showUnitValue" label="自动展示划算度折算" valuePropName="checked" extra="开启后自动显示「多送 +XX%」与单价折算。">
                                    <Switch />
                                </Form.Item>
                            </div>
                            <Form.Item name="subtitle" label="价值副标题" extra="把抽象积分转化为具象创作产出，最多 60 字。" rules={[{ max: 60, message: "副标题最多 60 个字" }]}>
                                <Input maxLength={60} placeholder="例如：约可生成 150 条高清短剧镜头 · 高频创作者首选" />
                            </Form.Item>
                            <Form.Item
                                name="perksText"
                                label="权益卖点清单（每行一条，最多 4 条）"
                                extra="前端以精致勾选列表展示，建议填写永久有效、赠金秒到账、支持开票等承诺。"
                                rules={[
                                    {
                                        validator: (_, value?: string) => {
                                            const lines = parsePerksLines(value);
                                            if (lines.length > 4) return Promise.reject(new Error("最多填写 4 条权益卖点"));
                                            if (lines.some((line) => [...line].length > 24)) return Promise.reject(new Error("每条卖点最多 24 个字"));
                                            return Promise.resolve();
                                        },
                                    },
                                ]}
                            >
                                <Input.TextArea autoSize={{ minRows: 2, maxRows: 4 }} placeholder={"全站影视与生图模型通用\n积分永久有效不清零\n赠送积分支付后立即到账"} />
                            </Form.Item>
                            <Form.Item name="urgencyText" label="紧迫感/促销短语" extra="显示在卡片底部，最多 24 字。" rules={[{ max: 24, message: "促销短语最多 24 个字" }]}>
                                <Input maxLength={24} placeholder="例如：首充必选 · 充得多省得多" />
                            </Form.Item>
                        </section>
                        <section className="admin-product-section" aria-labelledby="product-availability">
                            <h2 id="product-availability">销售限制</h2>
                            <Form.Item name="saleStrategy" label="销售方式" rules={[{ required: true }]}>
                                <Select
                                    options={[
                                        { value: "unlimited", label: "不限量" },
                                        { value: "periodic", label: "每人周期限购" },
                                        { value: "inventory", label: "限量库存" },
                                        { value: "timed", label: "限时销售" },
                                    ]}
                                />
                            </Form.Item>
                            {selectedProductStrategy === "periodic" ? (
                                <div className="admin-product-fields">
                                    <Form.Item name="periodDays" label="周期天数" rules={[{ required: true }, { type: "integer", min: 1, max: 3650 }]}>
                                        <InputNumber min={1} max={3650} precision={0} className="w-full" />
                                    </Form.Item>
                                    <Form.Item name="periodPurchaseLimit" label="每人可购买次数" rules={[{ required: true }, { type: "integer", min: 1, max: 100000 }]}>
                                        <InputNumber min={1} max={100000} precision={0} className="w-full" />
                                    </Form.Item>
                                    <p className="admin-product-full">按过去N天滚动计算，未关闭的待付款订单也占用名额。</p>
                                </div>
                            ) : null}
                            {selectedProductStrategy === "inventory" ? (
                                <Form.Item name="stockTotal" label="平台总库存" extra="未支付订单会预留库存；总库存不能低于已成交及正在预留的数量。" rules={[{ required: true }, { type: "integer", min: 1, max: 9_000_000_000 }]}>
                                    <InputNumber min={1} max={9_000_000_000} precision={0} className="w-full" />
                                </Form.Item>
                            ) : null}
                            {selectedProductStrategy === "timed" ? (
                                <div className="admin-product-fields">
                                    <Form.Item name="saleStartAt" label="发售时间" rules={[{ required: true, message: "请选择发售时间" }]}>
                                        <DatePicker
                                            showTime={{ format: "HH:mm" }}
                                            format="YYYY-MM-DD HH:mm"
                                            inputReadOnly
                                            allowClear
                                            className="w-full"
                                            classNames={{ popup: { root: "admin-product-date-popup" } }}
                                            popupAlign={{ offset: [0, 0], htmlRegion: "visible", overflow: { adjustX: true, adjustY: true, shiftX: true, shiftY: true } }}
                                        />
                                    </Form.Item>
                                    <Form.Item
                                        name="saleEndAt"
                                        label="结束时间"
                                        dependencies={["saleStartAt"]}
                                        rules={[
                                            { required: true, message: "请选择结束时间" },
                                            {
                                                validator: (_, value: Dayjs | null) =>
                                                    !value || !productForm.getFieldValue("saleStartAt") || value.isAfter(productForm.getFieldValue("saleStartAt")) ? Promise.resolve() : Promise.reject(new Error("结束时间必须晚于发售时间")),
                                            },
                                        ]}
                                    >
                                        <DatePicker
                                            showTime={{ format: "HH:mm" }}
                                            format="YYYY-MM-DD HH:mm"
                                            inputReadOnly
                                            allowClear
                                            className="w-full"
                                            classNames={{ popup: { root: "admin-product-date-popup" } }}
                                            popupAlign={{ offset: [0, 0], htmlRegion: "visible", overflow: { adjustX: true, adjustY: true, shiftX: true, shiftY: true } }}
                                        />
                                    </Form.Item>
                                </div>
                            ) : null}
                            <div className="admin-product-fields">
                                <Form.Item name="sortOrder" label="展示排序" rules={[{ required: true }]}>
                                    <InputNumber precision={0} className="w-full" />
                                </Form.Item>
                                <Form.Item name="enabled" label="上架销售" valuePropName="checked">
                                    <Switch />
                                </Form.Item>
                            </div>
                        </section>
                    </Form>
                </div>
            </AdminDrawer>

            <AdminDrawer
                detail
                title={detailRun ? `${providerNames[detailRun.providerId] || detailRun.providerId} · ${detailRun.billDate} 对账明细` : "对账明细"}
                open={Boolean(detailRun)}
                destroyOnHidden
                onClose={() => {
                    detailRequest.current?.abort();
                    setDetailReady(false);
                    setDetailRun(undefined);
                    setDetailItems([]);
                }}
            >
                {detailRun && (
                    <div className="admin-record-layout">
                        <AdminRecordFacts
                            title="账单概要"
                            entries={[
                                ["账单日期", detailRun.billDate],
                                ["支付渠道", providerNames[detailRun.providerId] || detailRun.providerId],
                                ["执行状态", <AdminStatusBadge {...reconciliationStatus(detailRun)} />],
                                ["开始时间", formatDateTime(detailRun.startedAt)],
                                ["完成时间", detailRun.completedAt ? formatDateTime(detailRun.completedAt) : "—"],
                                ["交易总数", detailRun.totalItems],
                                ["一致", detailRun.matchItems],
                                ["自动补发", detailRun.recoveredItems],
                                ["异常", detailRun.errorItems],
                            ]}
                        />
                        <section className="admin-record-section">
                            <h2>交易明细</h2>
                            {detailRun?.error ? (
                                <Callout className="mb-4" tone="error" title={detailRun.status === "running" ? "上次执行失败" : "本次对账未完成"}>
                                    {detailRun.error}
                                </Callout>
                            ) : null}
                            <AdminDataTable
                                toolbar={
                                    <Select
                                        className="w-44"
                                        aria-label="对账结果"
                                        value={detailResult}
                                        onChange={(value) => {
                                            setDetailResult(value);
                                            if (detailRun) void openRunDetails(detailRun, 1, detailPageSize, value);
                                        }}
                                        options={[{ value: "all", label: "全部结果" }, { value: "abnormal", label: "仅异常" }, ...Object.entries(reconciliationResult).map(([value, item]) => ({ value, label: item.label }))]}
                                    />
                                }
                                trailing={
                                    <div className="flex items-center gap-2">
                                        <Button loading={detailLoading} onClick={() => detailRun && void openRunDetails(detailRun)}>
                                            刷新
                                        </Button>
                                        <span title={detailRun?.status === "running" ? "对账执行中，完成后可导出" : "导出当前账单及结果筛选下的全部明细，最多 10000 行"}>
                                            <AdminExportButton
                                                label="导出明细 CSV"
                                                disabled={!detailReady || detailLoading || runningBill || detailRun?.status !== "completed" || detailTotal === 0}
                                                exportFile={() => exportAdminPaymentReconciliationItems(detailRun!.id, detailResult === "all" ? undefined : detailResult)}
                                                fileName={() => `支付对账明细-${detailRun?.providerId}-${detailRun?.billDate}-${dayjs().format("YYYYMMDD-HHmmss")}.csv`}
                                            />
                                        </span>
                                    </div>
                                }
                                table={{ rowKey: "id", loading: detailLoading, columns: detailColumns, dataSource: detailItems, pagination: false, scroll: { x: 950 } }}
                                empty={<AdminTableEmpty title={detailRun?.status === "failed" ? "本次对账未生成明细" : "账单没有交易记录"} />}
                                footer={
                                    <PaginationBar
                                        alwaysShow
                                        current={detailPage}
                                        pageSize={detailPageSize}
                                        total={detailTotal}
                                        onChange={(page, size) => detailRun && void openRunDetails(detailRun, size !== detailPageSize ? 1 : page, size, detailResult)}
                                    />
                                }
                            />
                        </section>
                    </div>
                )}
            </AdminDrawer>
        </AdminPageFrame>
    );
}

function formatDateTime(value: string) {
    return dayjs(value).format("YYYY-MM-DD HH:mm:ss");
}

function parsePerksLines(value?: string) {
    return (value || "")
        .split(/\r?\n/)
        .map((item) => item.trim())
        .filter(Boolean);
}

function previewTopupProductFromValues(values: Partial<ProductFormValues> | undefined, existing: TopupProduct | undefined, defaultCurrency: PaymentCurrency): TopupProduct {
    const input = productInputFromValues(values || {}, existing?.revision || 1, defaultCurrency);
    const totalStock = input.stockTotal || 100;
    return {
        id: existing?.id || "preview",
        revision: input.revision || 1,
        name: input.name || "套餐预览",
        kind: input.kind,
        amountFen: Math.max(1, input.amountFen || 1000),
        referenceAmountFen: input.referenceAmountFen,
        promotionDisplay: input.promotionDisplay,
        badgeText: input.badgeText,
        badgeColor: input.badgeColor,
        featured: input.featured,
        cardTheme: input.cardTheme,
        subtitle: input.subtitle,
        perks: input.perks,
        urgencyText: input.urgencyText,
        showUnitValue: input.showUnitValue,
        currency: input.currency,
        creditsMicrocredits: input.kind === "credits" ? Math.max(1_000_000, input.creditsMicrocredits || 10_000_000) : 0,
        bonusCreditsMicrocredits: input.bonusCreditsMicrocredits,
        storageBytes: input.kind === "storage" ? Math.max(1024 ** 3, input.storageBytes || 10 * 1024 ** 3) : 0,
        bonusStorageBytes: input.bonusStorageBytes,
        storageDurationDays: input.storageDurationDays,
        enabled: true,
        sortOrder: input.sortOrder,
        saleStrategy: input.saleStrategy,
        periodDays: input.periodDays,
        periodPurchaseLimit: input.periodPurchaseLimit,
        stockTotal: totalStock,
        stockRemaining: existing?.saleStrategy === "inventory" && existing.stockRemaining !== undefined ? existing.stockRemaining : Math.max(1, Math.round(totalStock * 0.35)),
        saleStartAt: input.saleStartAt,
        saleEndAt: input.saleEndAt,
        saleStatus: "on_sale",
        canPurchase: true,
        createdBy: existing?.createdBy || "admin",
        updatedBy: "admin",
        createdAt: existing?.createdAt || "",
        updatedAt: existing?.updatedAt || "",
    };
}

function productInputFromValues(values: Partial<ProductFormValues>, revision: number, defaultCurrency: PaymentCurrency): TopupProductInput {
    const storage = values.kind === "storage";
    const bonusCreditsMicrocredits = storage ? 0 : Math.round((values.bonusCredits || 0) * 1_000_000);
    const bonusStorageBytes = storage ? Math.round(values.bonusStorageGB || 0) * 1024 ** 3 : 0;
    return {
        revision,
        name: values.name?.trim() || "",
        kind: storage ? "storage" : "credits",
        amountFen: Math.round((values.amountYuan || 0) * 100),
        currency: values.currency || defaultCurrency,
        referenceAmountFen: values.promotionDisplay && values.promotionDisplay !== "none" ? Math.round((values.referenceAmountYuan || 0) * 100) : 0,
        promotionDisplay: values.promotionDisplay || "none",
        badgeText: values.badgeText?.trim() || "",
        badgeColor: values.badgeColor?.trim().toUpperCase() || "",
        featured: Boolean(values.featured),
        cardTheme: normalizeTopupCardTheme(values.cardTheme),
        subtitle: values.subtitle?.trim() || "",
        perks: parsePerksLines(values.perksText).slice(0, 4),
        urgencyText: values.urgencyText?.trim() || "",
        showUnitValue: Boolean(values.showUnitValue),
        creditsMicrocredits: storage ? 0 : Math.round((values.credits || 0) * 1_000_000) + bonusCreditsMicrocredits,
        bonusCreditsMicrocredits,
        storageBytes: storage ? Math.round(values.storageGB || 0) * 1024 ** 3 + bonusStorageBytes : 0,
        bonusStorageBytes,
        storageDurationDays: storage && values.storageDurationMode === "days" ? values.storageDurationDays || 0 : 0,
        enabled: Boolean(values.enabled),
        sortOrder: values.sortOrder || 0,
        saleStrategy: values.saleStrategy || "unlimited",
        periodDays: values.periodDays || 0,
        periodPurchaseLimit: values.periodPurchaseLimit || 0,
        stockTotal: values.stockTotal || 0,
        saleStartAt: values.saleStartAt?.isValid() ? values.saleStartAt.toISOString() : undefined,
        saleEndAt: values.saleEndAt?.isValid() ? values.saleEndAt.toISOString() : undefined,
    };
}

function PromotionDisplayControl({ value = "none", onChange }: { value?: TopupPromotionDisplay; onChange?: (value: TopupPromotionDisplay) => void }) {
    return (
        <div className="admin-product-display-options" role="group" aria-label="优惠展示方式">
            {(
                [
                    { value: "none", label: "不展示" },
                    { value: "amount", label: "直减金额" },
                    { value: "discount", label: "折扣比例" },
                ] as const
            ).map((item) => (
                <Button key={item.value} aria-pressed={value === item.value} onClick={() => onChange?.(item.value)}>
                    {item.label}
                </Button>
            ))}
        </div>
    );
}

function ProductBadgeColorControl({ value = "", onChange, id }: { value?: string; onChange?: (value: string) => void; id?: string }) {
    const [open, setOpen] = useState(false);
    const trigger = useRef<ComponentRef<typeof Button>>(null);
    const valid = topupBadgeForeground(value);
    const color = valid ? value : "#D5B574";
    return (
        <div className="admin-product-color-control">
            <ColorPicker
                value={color}
                format="hex"
                disabledFormat
                disabledAlpha
                mode="single"
                open={open}
                onOpenChange={setOpen}
                onChange={(next) => onChange?.(next.toHexString().toUpperCase())}
                panelRender={(panel) => (
                    <div
                        onKeyDown={(event) => {
                            if (event.key === "Escape") {
                                event.stopPropagation();
                                setOpen(false);
                                trigger.current?.focus();
                            }
                        }}
                    >
                        {panel}
                    </div>
                )}
            >
                <Button ref={trigger} aria-label="选择套餐徽章颜色" aria-haspopup="dialog" aria-expanded={open}>
                    <span className="admin-product-color-swatch" style={{ background: color }} aria-hidden="true" />
                    取色
                </Button>
            </ColorPicker>
            <Input id={id} aria-label="套餐徽章 HEX 色值" value={value} maxLength={7} placeholder="#RRGGBB" onChange={(event) => onChange?.(event.target.value.toUpperCase())} />
        </div>
    );
}
