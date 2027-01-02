import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import type { CreditAccount, WalletHistoryEntry, WalletHistoryType, WalletSummary } from "../../src/services/api/wallet";
import type { PaymentMethod, PaymentOrder, TopupProduct } from "../../src/services/api/payments";
import type { InvoiceApplication, PaymentInvoice } from "../../src/services/api/payment-invoices";

const dom = new Window({ url: "https://canvas.example/" });
for (const [key, value] of Object.entries({
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    localStorage: dom.localStorage,
    HTMLElement: dom.HTMLElement,
    HTMLAnchorElement: dom.HTMLAnchorElement,
    HTMLBodyElement: dom.HTMLBodyElement,
    HTMLHtmlElement: dom.HTMLHtmlElement,
    SVGElement: dom.SVGElement,
    Element: dom.Element,
    ShadowRoot: dom.ShadowRoot,
    ResizeObserver: dom.ResizeObserver,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
mock.module("@/components/layout/workspace-account-menu", () => ({ WorkspaceAccountMenu: () => null }));
mock.module("@/components/layout/system-announcement-center", () => ({ SystemAnnouncementCenter: () => null }));
mock.module("@/components/layout/language-menu", () => ({ LanguageMenu: () => null }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("antd");
const { MemoryRouter } = await import("react-router");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { WorkspaceWalletModal } = await import("../../src/components/layout/workspace-wallet-modal");
const { apiClient, ApiError } = await import("../../src/services/api/request");
const { useUserStore } = await import("../../src/stores/use-user-store");
const { useAppearanceStore } = await import("../../src/stores/use-appearance-store");
const { useLocaleStore } = await import("../../src/stores/use-locale-store");
const { i18n } = await import("../../src/i18n");

const { WorkspaceTopBar } = await import("../../src/components/layout/workspace-top-bar");
const { WorkspaceSidebarCheckin } = await import("../../src/components/layout/workspace-sidebar-checkin");
const { WORKSPACE_WALLET_OPEN_EVENT } = await import("../../src/lib/workspace-wallet");

afterAll(() => dom.happyDOM.abort());

type WalletRequest = {
    type: WalletHistoryType;
    page: number;
    reply: (entries: WalletHistoryEntry[], total?: number, accountOverrides?: Partial<CreditAccount>) => void;
    fail: (message: string) => void;
};
const createdAt = "2026-11-17T10:47:32+08:00";
const billing: WalletHistoryEntry = {
    id: "billing",
    type: "billing",
    billingOrderId: "billing",
    billingStatus: "settled",
    reservedMicrocredits: 11_666,
    chargedMicrocredits: 3_904,
    refundedMicrocredits: 7_762,
    createdAt,
};
const income: WalletHistoryEntry = {
    id: "income",
    type: "payment_topup",
    amountMicrocredits: 1_000_000,
    paymentProviderId: "wechat-native",
    paymentProviderName: "微信支付",
    createdAt,
};

const basicProduct: TopupProduct = {
    id: "credits-basic",
    revision: 1,
    name: "基础积分",
    kind: "credits",
    amountFen: 1000,
    currency: "CNY",
    creditsMicrocredits: 100_000_000,
    referenceAmountFen: 0,
    badgeText: "",
    featured: false,
    bonusCreditsMicrocredits: 0,
    storageBytes: 0,
    bonusStorageBytes: 0,
    storageDurationDays: 0,
    enabled: true,
    sortOrder: 0,
    saleStrategy: "unlimited",
    saleStatus: "on_sale",
    canPurchase: true,
    createdBy: "admin",
    updatedBy: "admin",
    createdAt,
    updatedAt: createdAt,
};

async function renderWallet(
    initialTab: "topup" | "redeem" | "income" | "history" | "orders" = "history",
    options: {
        products?: TopupProduct[];
        catalog?: (requestNumber: number) => TopupProduct[] | Promise<TopupProduct[]>;
        initialCategory?: "credits" | "storage";
        creditsEnabled?: boolean;
        catalogErrorOnce?: boolean;
        storageErrorOnce?: boolean;
        changedProduct?: TopupProduct;
        settlementCurrency?: string;
        methods?: PaymentMethod[];
        usdCnyRate?: string;
        redeemPurchaseUrl?: string;
        createdOrder?: PaymentOrder;
    } = {},
) {
    const requests: WalletRequest[] = [];
    const orderRequests: number[] = [];
    const creates: { productId: string; productRevision: number; providerId: string; method?: string; idempotencyKey: string }[] = [];
    const invoiceSaves: InvoiceApplication[] = [];
    let invoice: PaymentInvoice | null = null;
    let catalogRequests = 0;
    let storageRequests = 0;
    const previousUser = useUserStore.getState().user;
    const previousAppearance = useAppearanceStore.getState().appearance;
    if (options.redeemPurchaseUrl !== undefined) useAppearanceStore.setState({ appearance: { ...previousAppearance, redeemPurchaseUrl: options.redeemPurchaseUrl } });
    if (options.products) useUserStore.getState().setUser({ id: "member", username: "member", displayName: "Member", role: "user", status: "active", createdAt, updatedAt: createdAt });
    apiClient.defaults.adapter = async (request) => {
        const response = (data: unknown) => ({ status: 200, statusText: "OK", headers: {}, config: request, data: { code: 0, data } });
        if (options.createdOrder && request.url === `/payments/orders/${options.createdOrder.id}/invoice`) {
            if (request.method === "put") {
                const application: InvoiceApplication = JSON.parse(request.data);
                invoiceSaves.push(application);
                invoice = {
                    ...application,
                    revision: application.revision + 1,
                    id: "invoice",
                    paymentOrderId: options.createdOrder.id,
                    userId: "member",
                    status: "pending",
                    rejectionReason: "",
                    invoiceNumber: "",
                    invoiceDate: "",
                    invoiceAmountFen: 0,
                    deliveryStatus: "not_sent",
                    deliveryError: "",
                    fileName: "",
                    fileSize: 0,
                    createdAt,
                    updatedAt: createdAt,
                    order: options.createdOrder,
                };
                return response({ invoice });
            }
            return response({ order: options.createdOrder, invoice });
        }
        if (request.url === "/wallet") {
            return new Promise((resolve, reject) => {
                requests.push({
                    type: request.params.type,
                    page: request.params.page,
                    reply: (entries, total = entries.length, accountOverrides) =>
                        resolve(
                            response({
                                account: {
                                    userId: "member",
                                    availableMicrocredits: 1_000_000,
                                    reservedMicrocredits: 0,
                                    version: 1,
                                    createdAt,
                                    updatedAt: createdAt,
                                    ...accountOverrides,
                                },
                                entries,
                                total,
                                page: request.params.page,
                                pageSize: request.params.pageSize,
                                policy: { signupBonusMicrocredits: 0, checkinBonusMicrocredits: 0, checkedInToday: false },
                            } satisfies WalletSummary),
                        ),
                    fail: (message) => reject(new Error(message)),
                });
            });
        }
        if (options.createdOrder && ["/payments/orders/" + options.createdOrder.id, "/payments/orders/" + options.createdOrder.id + "/query"].includes(request.url || "")) return response({ order: options.createdOrder });
        switch (request.url) {
            case "/payments/products":
                catalogRequests += 1;
                if (options.catalogErrorOnce && catalogRequests === 1) throw new Error("套餐读取失败，请重试");
                if (options.catalog) return response({ products: await options.catalog(catalogRequests) });
                return response({ products: options.changedProduct && creates.length ? [options.changedProduct] : options.products || [] });
            case "/payments/providers":
                return response({
                    providers: options.products
                        ? [
                              {
                                  id: options.createdOrder?.providerId || (options.methods ? "epay" : "wechat-native"),
                                  name: options.methods ? "易支付" : "微信支付",
                                  enabled: true,
                                  pluginEnabled: true,
                                  configured: true,
                                  settlementCurrency: options.settlementCurrency || "CNY",
                                  methods: options.methods,
                              },
                          ]
                        : [],
                });
            case "/payments/settings":
                return response({ settings: { defaultCurrency: "CNY", usdCnyRate: options.usdCnyRate || "" } });
            case "/payments/orders":
                if (request.method === "post") {
                    creates.push(JSON.parse(request.data));
                    if (options.createdOrder) return response({ order: options.createdOrder });
                    throw new ApiError("套餐已调整，请确认最新价格后重新支付", { code: 409, reason: "payment_product_changed" });
                }
                orderRequests.push(request.params.page);
                return response({
                    orders: options.createdOrder ? [{ ...options.createdOrder, invoiceStatus: invoice?.status, invoiceDeliveryStatus: invoice?.deliveryStatus }] : [],
                    total: options.createdOrder ? 1 : 0,
                    page: request.params.page,
                    pageSize: 20,
                });
            case "/resources/storage-grants":
                return response({ grants: [] });
            case "/resources/storage-usage":
                if (options.storageErrorOnce && ++storageRequests === 1) throw new ApiError("存储容量查询失败", { code: 503 });
                return response({ usage: { usedBytes: 0, totalBytes: 1024 ** 3, baseBytes: 1024 ** 3, purchasedBytes: 0, overLimit: false, readOnly: false } });
            default:
                throw new Error(`Unexpected request ${request.url}`);
        }
    };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const render = async (open: boolean) =>
        act(async () => {
            root.render(
                <MemoryRouter>
                    <QueryClientProvider client={queryClient}>
                        <App>
                            <WorkspaceWalletModal open={open} initialTab={initialTab} initialCategory={options.initialCategory} creditsEnabled={options.creditsEnabled} onClose={() => {}} />
                        </App>
                    </QueryClientProvider>
                </MemoryRouter>,
            );
        });
    await render(true);
    return {
        requests,
        orderRequests,
        creates,
        invoiceSaves,
        catalogRequests: () => catalogRequests,
        setOpen: render,
        close: async () => {
            await act(async () => root.unmount());
            queryClient.clear();
            host.remove();
            if (options.products) useUserStore.getState().setUser(previousUser);
            if (options.redeemPurchaseUrl !== undefined) useAppearanceStore.setState({ appearance: previousAppearance });
        },
    };
}

async function clickButton(label: string) {
    const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.replace(/\s/g, "") === label || item.getAttribute("aria-label") === label);
    expect(button).toBeDefined();
    expect(button!.disabled).toBe(false);
    await act(async () => button!.click());
}

function purchaseButton(product = basicProduct) {
    const button = document.querySelector<HTMLButtonElement>(`.wallet-topup-card[data-product-id="${product.id}"] .wallet-topup-submit-btn`);
    expect(button).not.toBeNull();
    return button!;
}

test("each package shows its price, grant and direct purchase action for the selected payment method", async () => {
    const recommended = {
        ...basicProduct,
        id: "credits-plus",
        name: "加量积分",
        badgeText: "限时加赠",
        featured: true,
        subtitle: "适合高频创作",
        usageEstimate: "约可生成 150 条高清短剧镜头",
        perks: ["全站影视模型通用", "赠金立即到账"],
        amountFen: 2000,
        creditsMicrocredits: 400_000_000,
        bonusCreditsMicrocredits: 50_000_000,
        referenceAmountFen: 4000,
    };
    const credits = [basicProduct, recommended, ...[3000, 5000, 10000, 20000, 50000].map((amountFen) => ({ ...basicProduct, id: `credits-${amountFen}`, name: `${amountFen / 100}元积分`, amountFen, creditsMicrocredits: amountFen * 100_000 }))];
    const storage = { ...basicProduct, id: "storage", name: "素材容量", kind: "storage" as const, storageBytes: 120 * 1024 ** 3, bonusStorageBytes: 20 * 1024 ** 3, storageDurationDays: 30, amountFen: 2000 };
    const modal = await renderWallet("topup", {
        products: [...credits, storage],
        initialCategory: "storage",
        methods: [
            { id: "wxpay", name: "微信支付" },
            { id: "alipay", name: "支付宝" },
        ],
    });
    try {
        const sheet = document.querySelector('[role="dialog"][aria-modal="true"] .workspace-wallet-shell')!;
        expect(sheet.querySelector(".workspace-wallet-back, .workspace-wallet-close, .workspace-wallet-header kbd, .workspace-wallet-stats .wallet-topup-storage-track")).toBeNull();
        expect(sheet.closest('[role="dialog"]')?.querySelector(".ant-modal-close")).toBeNull();
        const topup = sheet.querySelector(".wallet-topup")!;
        expect(topup.querySelector(".wallet-topup-title, .wallet-topup-credits-hint, .wallet-topup-storage-hint, .wallet-topup-pay, .wallet-topup-payment, .wallet-topup-selection, .wallet-topup-unit-price")).toBeNull();
        const categories = [...topup.querySelectorAll<HTMLButtonElement>(".wallet-topup-category button[aria-pressed]")];
        expect(categories.map((item) => item.textContent)).toEqual(["积分充值", "存储扩容"]);
        expect(categories.map((item) => item.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
        expect(topup.querySelectorAll('.wallet-topup-toolbar [data-variant="buttons"][data-size="lg"]')).toHaveLength(2);
        expect(topup.querySelector(".wallet-topup-grid")?.getAttribute("data-columns")).toBe("1");
        const storageCard = topup.querySelector(".wallet-topup-card")!;
        expect(storageCard.getAttribute("aria-label")).toBe(storage.name);
        expect(storageCard.querySelector(".wallet-topup-card-name")?.textContent).toBe(storage.name);
        expect(storageCard.querySelector(".wallet-topup-duration")?.textContent).toBe("到账起 30 天");
        expect(storageCard.querySelector(".wallet-topup-card-value")?.textContent).toBe("+120 GB");
        expect(storageCard.querySelector(".wallet-topup-grant-bonus")?.textContent).toBe("含赠 20 GB");
        expect(storageCard.querySelector(".wallet-topup-bonus-pill")?.textContent).toBe("多送 +20%");
        expect(purchaseButton(storage).textContent).toBe("立即购买 · ¥20");
        await clickButton("积分充值");
        expect(topup.querySelector(".wallet-topup-grid")?.getAttribute("data-columns")).toBe("4");
        expect(topup.querySelector(".wallet-topup-credits-hint, .wallet-topup-storage-hint")).toBeNull();
        await clickButton("积分充值");
        expect(categories.map((item) => item.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
        const featured = topup.querySelector(".wallet-topup-card.is-featured")!;
        expect(featured.querySelectorAll(".wallet-topup-chip")).toHaveLength(1);
        expect(featured.querySelector(".wallet-topup-chip")?.textContent).toBe(recommended.badgeText);
        expect(featured.querySelector(".wallet-topup-subtitle")?.textContent).toBe(recommended.subtitle);
        expect(featured.querySelector(".wallet-topup-card-value")?.textContent).toBe("400 积分");
        expect(featured.querySelector(".wallet-topup-grant-bonus")?.textContent).toBe("含赠 50");
        expect(featured.querySelector(".wallet-topup-bonus-pill")?.textContent).toBe("多送 +14%");
        expect([...featured.querySelectorAll(".wallet-topup-perks li")].map((item) => item.textContent)).toEqual([recommended.usageEstimate, ...recommended.perks]);
        expect(featured.querySelector("del")?.textContent).toBe("¥40");
        expect(featured.querySelector(".wallet-topup-promotion")?.textContent).toBe("立省 ¥20");
        expect(featured.querySelector(".wallet-topup-promotion")?.getAttribute("title")).toContain("50%");
        const previousLocale = useLocaleStore.getState().locale;
        const previousLanguage = i18n.language;
        try {
            await act(async () => {
                useLocaleStore.setState({ locale: "en-US" });
                await i18n.changeLanguage("en-US");
            });
            expect(featured.querySelector(".wallet-topup-promotion")?.textContent).toBe("Save ¥20");
            expect(featured.textContent).not.toContain("{{");
        } finally {
            await act(async () => {
                useLocaleStore.setState({ locale: previousLocale });
                await i18n.changeLanguage(previousLanguage);
            });
        }
        const cards = [...topup.querySelectorAll("article.wallet-topup-card")];
        expect(cards).toHaveLength(7);
        expect(cards[0]!.querySelector("del, .wallet-topup-grant-bonus, .wallet-topup-chip")).toBeNull();
        for (const [index, product] of credits.entries()) {
            const card = cards[index]!;
            const grant = `${(product.creditsMicrocredits / 1_000_000).toLocaleString("zh-CN")} 积分`;
            const price = `¥${product.amountFen / 100}`;
            expect(card.getAttribute("aria-label")).toBe(product.name);
            expect(card.querySelector(".wallet-topup-card-name")?.textContent).toBe(product.name);
            expect(card.querySelector(".wallet-topup-price-line strong")?.textContent).toBe(price);
            expect(card.querySelector(".wallet-topup-card-value")?.textContent).toBe(grant);
            const button = purchaseButton(product);
            expect(button.textContent).toBe(`立即购买 · ${price}`);
            expect(button.getAttribute("aria-label")).toContain(product.name);
            expect(button.disabled).toBe(false);
        }
        const methods = [...topup.querySelectorAll<HTMLButtonElement>(".wallet-topup-payment-options button[aria-pressed]")];
        expect(methods.map((item) => item.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
        await act(async () => methods[1]!.click());
        expect(modal.creates).toHaveLength(0);
        const buy = purchaseButton(recommended);
        await act(async () => {
            buy.click();
            buy.click();
        });
        expect(modal.creates).toHaveLength(1);
        expect(modal.creates[0]).toMatchObject({ productId: recommended.id, productRevision: recommended.revision, providerId: "epay", method: "alipay" });
    } finally {
        await modal.close();
    }
});

test("expired, sold-out, or limit-reached sales hide from user recharge grid while supported conversion shows the charge", async () => {
    for (const options of [
        { products: [{ ...basicProduct, saleStrategy: "timed" as const, saleEndAt: "2020-01-01T00:00:00Z" }] },
        { products: [{ ...basicProduct, saleStrategy: "inventory" as const, stockTotal: 10, stockRemaining: 0, saleStatus: "sold_out" as const, canPurchase: false }] },
        { products: [{ ...basicProduct, saleStrategy: "periodic" as const, periodDays: 30, periodPurchaseLimit: 1, saleStatus: "limit_reached" as const, canPurchase: false }] },
        { products: [basicProduct, { ...basicProduct, id: "usd", currency: "USD" as const }], settlementCurrency: "USD" },
        { products: [basicProduct], creditsEnabled: false },
    ]) {
        const modal = await renderWallet("topup", options);
        try {
            if (options.creditsEnabled === false) {
                expect(document.querySelector(".wallet-topup-submit-btn")).toBeNull();
                expect(document.querySelector(".wallet-topup-group-empty")?.textContent).toContain("暂未上架存储空间套餐");
                expect([...document.querySelectorAll(".wallet-topup-category button[aria-pressed]")].map((item) => item.textContent)).toEqual(["存储扩容"]);
            } else if (options.settlementCurrency) {
                expect(purchaseButton().disabled).toBe(true);
                expect(purchaseButton(options.products[1]!).disabled).toBe(false);
                expect(document.querySelector(".wallet-topup-payment-note")?.textContent).toContain("暂不支持购买 CNY 套餐");
            } else {
                expect(document.querySelector(".wallet-topup-card")).toBeNull();
                expect(document.querySelector(".wallet-topup-group-empty")?.textContent).toContain("暂未上架积分套餐");
            }
            expect(modal.creates).toHaveLength(0);
        } finally {
            await modal.close();
        }
    }
    const modal = await renderWallet("topup", { products: [basicProduct], settlementCurrency: "USD", usdCnyRate: "7.25" });
    try {
        expect(document.querySelector(".wallet-topup-card .wallet-topup-price-line strong")?.textContent).toMatch(/[¥￥]10$/);
        expect(purchaseButton().textContent).toBe("立即购买 · $1.38");
        expect(document.querySelector(".wallet-topup-payment-note")?.textContent).toContain("1 USD = 7.25 CNY");
        expect(purchaseButton().disabled).toBe(false);
        expect(modal.creates).toHaveLength(0);
    } finally {
        await modal.close();
    }
});

test("checkout and order rows show the stored charge without changing the credit grant", async () => {
    const cases: { providerId: string; mode: PaymentOrder["checkout"]["mode"]; chargeAmountFen: number; expected: string }[] = [
        { providerId: "epay", mode: "qr_code", chargeAmountFen: 1001, expected: "¥10.01" },
        { providerId: "epay", mode: "qr_code", chargeAmountFen: 1000, expected: "¥10.00" },
        { providerId: "wechat-native", mode: "qr_code", chargeAmountFen: 1001, expected: "¥10.01" },
        { providerId: "epay", mode: "redirect", chargeAmountFen: 1001, expected: "¥10.01" },
    ];
    for (const [index, scenario] of cases.entries()) {
        const order: PaymentOrder = {
            id: "charge-order-" + index,
            userId: "member",
            merchantOrderNo: "MOCK-CHARGE-" + index,
            productId: basicProduct.id,
            productRevision: basicProduct.revision,
            productName: basicProduct.name,
            productKind: "credits",
            providerId: scenario.providerId,
            amountFen: 1000,
            referenceAmountFen: 0,
            currency: "CNY",
            chargeAmountFen: scenario.chargeAmountFen,
            chargeCurrency: "CNY",
            creditsMicrocredits: basicProduct.creditsMicrocredits,
            bonusCreditsMicrocredits: 0,
            bonusStorageBytes: 0,
            status: "pending",
            checkout: { mode: scenario.mode, ...(scenario.mode === "qr_code" ? { value: "https://canvas.example/mock-qr.png" } : {}) },
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            createdAt,
            updatedAt: createdAt,
        };
        const modal = await renderWallet("topup", { products: [basicProduct], createdOrder: order });
        try {
            expect(purchaseButton().textContent).toBe("立即购买 · ¥10");
            await act(async () => purchaseButton().click());
            const checkout = document.querySelector(".workspace-wallet-payment")!;
            expect(checkout.querySelector(":scope > strong")?.textContent).toBe(scenario.expected);
            expect(checkout.querySelector(":scope > p")?.textContent).toBe("基础积分 · 100 积分");
            expect(checkout.querySelector(".payment-checkout-code") !== null).toBe(scenario.mode === "qr_code");
            expect(modal.creates).toHaveLength(1);
            expect(modal.creates[0]).toMatchObject({ productId: basicProduct.id, productRevision: basicProduct.revision });
            const close = checkout.closest(".ant-modal")?.querySelector<HTMLButtonElement>(".ant-modal-close");
            expect(close).not.toBeNull();
            await act(async () => close!.click());
            await clickButton("我的订单");
            await act(async () => {
                await new Promise((resolve) => setTimeout(resolve, 50));
            });
            const row = [...document.querySelectorAll<HTMLLIElement>(".workspace-wallet-history-scroll li")].find((item) => item.textContent?.includes(order.merchantOrderNo));
            expect(row).toBeDefined();
            expect(row!.querySelector(".workspace-wallet-order-price")?.textContent).toBe(scenario.expected);
            expect(row!.querySelector(".workspace-wallet-order-grant")?.textContent).toBe("100 积分");
            expect(row!.querySelector("strong")?.textContent).toBe(basicProduct.name);
            await act(async () => row!.querySelector<HTMLButtonElement>("button")!.click());
            expect(document.querySelector(".workspace-wallet-payment > strong")?.textContent).toBe(scenario.expected);
            expect(document.querySelector(".workspace-wallet-payment > p")?.textContent).toBe("基础积分 · 100 积分");
            expect(modal.creates).toHaveLength(1);
        } finally {
            await modal.close();
        }
    }
});

test("paid orders share a single invoice application with recharge history and clear hidden company fields", async () => {
    const order: PaymentOrder = {
        id: "invoice-order",
        userId: "member",
        merchantOrderNo: "INVOICE-ORDER",
        productId: basicProduct.id,
        productRevision: 1,
        productName: "积分套餐",
        productKind: "credits",
        providerId: "epay",
        amountFen: 1000,
        referenceAmountFen: 0,
        currency: "CNY",
        chargeAmountFen: 1001,
        chargeCurrency: "CNY",
        creditsMicrocredits: 120_000_000,
        bonusCreditsMicrocredits: 20_000_000,
        bonusStorageBytes: 0,
        status: "credited",
        checkout: { mode: "qr_code" },
        expiresAt: createdAt,
        createdAt,
        updatedAt: createdAt,
    };
    const modal = await renderWallet("orders", { products: [basicProduct], createdOrder: order });
    const fill = async (id: string, value: string) => {
        const input = document.querySelector<HTMLInputElement>(`.payment-invoice-form input[id="${id}"]`)!;
        expect(input).not.toBeNull();
        await act(async () => {
            Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, value);
            input.dispatchEvent(new dom.Event("input", { bubbles: true }));
        });
    };
    try {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 50));
        });
        await clickButton("申请发票");
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 50));
        });
        expect(document.querySelector(".payment-invoice-order strong")?.textContent).toBe("¥10.01");
        expect(document.querySelector('.payment-invoice-form input[id="taxNumber"]')).toBeNull();
        await clickButton("企业");
        await fill("taxNumber", "91310000123456789X");
        await clickButton("个人");
        await fill("title", "张三");
        await fill("email", "invalid");
        await clickButton("提交申请");
        expect(modal.invoiceSaves).toHaveLength(0);
        await fill("email", "invoice@example.invalid");
        await clickButton("提交申请");
        expect(modal.invoiceSaves).toHaveLength(1);
        expect(modal.invoiceSaves[0]).toMatchObject({ revision: 0, buyerType: "personal", invoiceType: "ordinary", title: "张三", email: "invoice@example.invalid", taxNumber: "", bankAccount: "" });
        expect(modal.invoiceSaves[0]).not.toHaveProperty("amountFen");
        await act(async () => {
            for (const request of modal.requests) request.reply([]);
        });
        const close = document.querySelector<HTMLButtonElement>(".payment-invoice-modal .ant-modal-close")!;
        await act(async () => close.click());
        expect(document.querySelector(".payment-invoice-modal")).toBeNull();
        expect(document.querySelector(".payment-invoice-action")?.textContent).toBe("待处理");
        await clickButton("充值记录");
        await act(async () =>
            modal.requests.at(-1)!.reply(
                [
                    { ...income, amountMicrocredits: order.creditsMicrocredits, paymentOrderId: order.id, invoiceEligible: true, invoiceStatus: "pending" },
                    { id: "redeem", type: "redeem", amountMicrocredits: 1000, createdAt },
                ],
                2,
                {
                    availableMicrocredits: 120_277_949,
                    topupAvailableMicrocredits: 100_000_000,
                    giftAvailableMicrocredits: 20_000_000,
                    legacyAvailableMicrocredits: 277_949,
                    topupReservedMicrocredits: 0,
                    giftReservedMicrocredits: 0,
                    legacyReservedMicrocredits: 0,
                },
            ),
        );
        expect(document.querySelectorAll(".payment-invoice-action")).toHaveLength(1);
        expect(document.querySelector(".workspace-wallet-ledger-actions b")?.textContent).toBe("+120");
        expect(document.querySelector('[data-testid="wallet-balance-value"]')?.textContent).toBe("120.28");
        const details = document.querySelector<HTMLButtonElement>(".workspace-wallet-balance.is-credits")!;
        await act(async () => details.click());
        expect(document.querySelector('[data-testid="wallet-balance-precise"]')?.textContent).toBe("120.277949");
        const sources = document.querySelector('[data-testid="wallet-credit-source-breakdown"]')?.textContent ?? "";
        expect(sources).toContain("充值 100");
        expect(sources).toContain("赠送 20");
        expect(sources).toContain("历史未拆分 0.277949");
        await act(async () => details.click());
        await clickButton("待处理");
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 50));
        });
        expect(document.querySelector<HTMLInputElement>('.payment-invoice-form input[id="title"]')?.value).toBe("张三");
        expect(modal.invoiceSaves).toHaveLength(1);
    } finally {
        await modal.close();
    }
});

test("catalog errors stay inline and retry restores the purchase action", async () => {
    const modal = await renderWallet("topup", { products: [basicProduct], catalogErrorOnce: true });
    try {
        expect(document.querySelector('.wallet-topup-error[role="alert"]')?.textContent).toContain("套餐读取失败");
        expect(document.querySelector(".wallet-topup-submit-btn")).toBeNull();
        await clickButton("重试");
        expect(modal.catalogRequests()).toBe(2);
        expect(document.querySelector(".wallet-topup-error")).toBeNull();
        expect(purchaseButton().disabled).toBe(false);
    } finally {
        await modal.close();
    }
});

test("an open wallet refreshes hidden offers without overlapping requests or accepting another user's late catalog", async () => {
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    const originalSetTimeout = window.setTimeout.bind(window);
    const originalClearTimeout = window.clearTimeout.bind(window);
    const timers = new Map<number, () => void>();
    let nextTimer = -1;
    const setTimeoutSpy = spyOn(window, "setTimeout").mockImplementation(((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
        if (delay !== 30_000 || typeof callback !== "function") return originalSetTimeout(callback, delay, ...args);
        const id = nextTimer--;
        timers.set(id, () => callback(...args));
        return id;
    }) as typeof window.setTimeout);
    const clearTimeoutSpy = spyOn(window, "clearTimeout").mockImplementation((id) => {
        if (typeof id === "number" && timers.delete(id)) return;
        originalClearTimeout(id);
    });
    const tick = async () => {
        expect(timers.size).toBe(1);
        const [id, callback] = timers.entries().next().value!;
        timers.delete(id);
        await act(async () => {
            callback();
        });
    };
    const visibility = async (value: "hidden" | "visible") => {
        await act(async () => {
            Object.defineProperty(document, "visibilityState", { configurable: true, value });
            document.dispatchEvent(new Event("visibilitychange"));
        });
    };
    let offers: TopupProduct[] = [];
    let deferNext = false;
    let reply: ((products: TopupProduct[]) => void) | undefined;
    const modal = await renderWallet("topup", {
        products: [],
        catalog: () =>
            deferNext
                ? new Promise<TopupProduct[]>((resolve) => {
                      reply = resolve;
                  })
                : offers,
    });
    try {
        expect(modal.catalogRequests()).toBe(1);
        expect(document.querySelectorAll(".wallet-topup-card")).toHaveLength(0);
        offers = [basicProduct];
        await tick();
        expect(modal.catalogRequests()).toBe(2);
        expect(document.querySelector(".wallet-topup-card")?.getAttribute("aria-label")).toContain(basicProduct.name);

        await visibility("hidden");
        expect(timers.size).toBe(0);
        expect(modal.catalogRequests()).toBe(2);
        offers = [{ ...basicProduct, revision: 2, amountFen: 1500 }];
        await visibility("visible");
        expect(modal.catalogRequests()).toBe(3);
        expect(purchaseButton().textContent).toBe("立即购买 · ¥15");

        deferNext = true;
        await tick();
        expect(modal.catalogRequests()).toBe(4);
        await visibility("hidden");
        await visibility("visible");
        expect(modal.catalogRequests()).toBe(4);
        const previousReply = reply!;
        deferNext = false;
        offers = [{ ...basicProduct, id: "other-user", name: "另一个账号的套餐" }];
        await act(async () => useUserStore.getState().setUser({ id: "other-user", username: "other-user", displayName: "Other User", role: "user", status: "active", createdAt, updatedAt: createdAt }));
        expect(modal.catalogRequests()).toBe(5);
        await act(async () => previousReply([{ ...basicProduct, name: "过期账号目录" }]));
        expect(document.querySelector(".wallet-topup-card")?.getAttribute("aria-label")).toContain("另一个账号的套餐");
        expect(document.body.textContent).not.toContain("过期账号目录");

        await clickButton("我的订单");
        expect(timers.size).toBe(0);
        await visibility("visible");
        expect(modal.catalogRequests()).toBe(5);
        await clickButton("套餐购买");
        expect(timers.size).toBe(1);
        await modal.setOpen(false);
        expect(timers.size).toBe(0);
        await visibility("visible");
        expect(modal.catalogRequests()).toBe(5);
    } finally {
        await modal.close();
        expect(timers.size).toBe(0);
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
        if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility);
        else Reflect.deleteProperty(document, "visibilityState");
    }
});

test("a changed product refreshes its revision and waits for another explicit payment", async () => {
    const modal = await renderWallet("topup", { products: [basicProduct], changedProduct: { ...basicProduct, revision: 2, amountFen: 1500 } });
    try {
        await act(async () => purchaseButton().click());
        expect(modal.creates).toHaveLength(1);
        expect(modal.creates[0]).toMatchObject({ productId: basicProduct.id, productRevision: 1 });
        expect(modal.catalogRequests()).toBe(2);
        expect(purchaseButton().textContent).toBe("立即购买 · ¥15");
        await act(async () => purchaseButton().click());
        expect(modal.creates).toHaveLength(2);
        expect(modal.creates[1]?.productRevision).toBe(2);
        expect(modal.creates[1]?.idempotencyKey).not.toBe(modal.creates[0]?.idempotencyKey);
    } finally {
        await modal.close();
    }
});

test("failed capacity requests can retry without reporting a false zero or opening the storage category", async () => {
    const modal = await renderWallet("topup", { products: [], storageErrorOnce: true, redeemPurchaseUrl: "https://canvas.example/redeem" });
    try {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
        const storage = document.querySelector<HTMLButtonElement>(".workspace-wallet-balance.is-storage")!;
        expect(storage.textContent).toContain("重试加载账号容量");
        expect(storage.textContent).not.toContain("0 B");
        await act(async () => {
            storage.click();
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
        expect(storage.textContent).toContain("0 B / 1.0 GB");
        const redeem = document.querySelector<HTMLButtonElement>(".wallet-topup-group-empty button")!;
        expect(redeem.textContent).toContain("卡密兑换");
        await act(async () => redeem.click());
        expect(document.querySelector(".workspace-wallet-content.is-redeem")).not.toBeNull();
        expect(document.activeElement?.id).toBe("wallet-tab-redeem");
        expect(modal.creates).toHaveLength(0);
    } finally {
        await modal.close();
    }
});

test("redemption requires a configured purchase URL and returns to topup when it is cleared", async () => {
    for (const redeemPurchaseUrl of ["", " \t\n "]) {
        for (const initialTab of ["topup", "redeem"] as const) {
            const modal = await renderWallet(initialTab, { products: [basicProduct], redeemPurchaseUrl });
            try {
                expect([...document.querySelectorAll('[role="tab"]')].map((item) => item.textContent)).not.toContain("卡密兑换");
                expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("套餐购买");
                expect(document.querySelector(".workspace-wallet-content.is-redeem")).toBeNull();
                expect(document.querySelector(".wallet-topup")).not.toBeNull();
            } finally {
                await modal.close();
            }
        }
    }
    const disabled = await renderWallet("redeem", { products: [basicProduct], creditsEnabled: false, redeemPurchaseUrl: "https://canvas.example/redeem" });
    try {
        expect([...document.querySelectorAll('[role="tab"]')].map((item) => item.textContent)).not.toContain("卡密兑换");
        expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("套餐购买");
        expect(document.querySelector(".workspace-wallet-content.is-redeem")).toBeNull();
    } finally {
        await disabled.close();
    }
    const configured = await renderWallet("redeem", { products: [basicProduct], redeemPurchaseUrl: "  https://canvas.example/redeem  " });
    try {
        const tabs = [...document.querySelectorAll<HTMLButtonElement>('.workspace-wallet-tabs [role="tab"]')];
        expect(tabs.map((item) => item.textContent)).toEqual(["套餐购买", "我的订单", "充值记录", "消耗明细", "卡密兑换"]);
        expect(tabs[4]!.getAttribute("aria-selected")).toBe("true");
        await act(async () => {
            tabs[4]!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Home", bubbles: true }));
        });
        expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
        expect(document.activeElement).toBe(tabs[0]!);
        await act(async () => {
            tabs[0]!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "End", bubbles: true }));
        });
        expect(tabs[4]!.getAttribute("aria-selected")).toBe("true");
        expect(document.querySelector(".workspace-wallet-redeem-link")?.getAttribute("href")).toBe("https://canvas.example/redeem");
        expect(document.querySelector('.workspace-wallet-content.is-redeem input[placeholder="输入 32 位兑换码"]')).not.toBeNull();
        await act(async () => {
            useAppearanceStore.setState({ appearance: { ...useAppearanceStore.getState().appearance, redeemPurchaseUrl: "" } });
        });
        expect([...document.querySelectorAll('[role="tab"]')].map((item) => item.textContent)).not.toContain("卡密兑换");
        expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("套餐购买");
        expect(document.querySelector(".workspace-wallet-content.is-redeem")).toBeNull();
        expect(document.querySelector(".wallet-topup")).not.toBeNull();
        expect(configured.creates).toHaveLength(0);
    } finally {
        await configured.close();
    }
});

test("income sits before expenses, paginates separately and ignores late responses from the other tab", async () => {
    const modal = await renderWallet();
    try {
        const labels = [...document.querySelectorAll('[role="tab"]')].map((item) => item.textContent);
        expect(labels.indexOf("充值记录") + 1).toBe(labels.indexOf("消耗明细"));
        expect(modal.requests[0]).toMatchObject({ type: "expenses", page: 1 });
        await act(async () => modal.requests[0]!.reply([billing], 21));
        expect(document.querySelector(".workspace-wallet-history-toolbar p, .workspace-wallet-history-count")).toBeNull();
        expect(document.body.textContent).toContain("实际消耗 0.003904 积分");
        await clickButton("下一页");
        expect(modal.requests[1]).toMatchObject({ type: "expenses", page: 2 });

        await clickButton("充值记录");
        expect(modal.requests[2]).toMatchObject({ type: "income", page: 1 });
        expect(document.body.textContent).not.toContain("实际消耗 0.003904 积分");
        await act(async () => modal.requests[2]!.reply([income], 21));
        expect(document.querySelector(".workspace-wallet-history-toolbar p, .workspace-wallet-history-count")).toBeNull();
        expect(document.body.textContent).toContain("充值渠道：微信支付");
        expect(document.body.textContent).toContain("第 1 / 2 页");
        await act(async () => modal.requests[1]!.reply([{ ...billing, note: "过期消费响应" }], 41));
        expect(document.body.textContent).not.toContain("过期消费响应");
        expect(document.body.textContent).toContain("充值渠道：微信支付");

        await clickButton("下一页");
        expect(modal.requests[3]).toMatchObject({ type: "income", page: 2 });
        await act(async () => modal.requests[3]!.reply([{ ...income, id: "redeem", type: "redeem" }], 21));
        expect(document.body.textContent).toContain("兑换码充值");
        expect(document.body.textContent).toContain("第 2 / 2 页");

        await clickButton("消耗明细");
        expect(modal.requests[4]).toMatchObject({ type: "expenses", page: 1 });
        expect(document.body.textContent).not.toContain("兑换码充值");
        await act(async () => modal.requests[4]!.reply([]));
        expect(document.body.textContent).toContain("提交生成任务后，消费与结算记录会显示在这里。");
        expect(document.body.textContent).not.toContain("还没有充值记录");
    } finally {
        await modal.close();
    }
});

test("opening income directly uses its own empty state and retry filter", async () => {
    const modal = await renderWallet("income");
    try {
        expect(modal.requests[0]).toMatchObject({ type: "income", page: 1 });
        expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("充值记录");
        await act(async () => modal.requests[0]!.fail("充值历史暂时无法读取"));
        expect(document.body.textContent).toContain("充值历史暂时无法读取");
        expect(document.body.textContent).not.toContain("还没有充值记录");
        await clickButton("重试");
        expect(modal.requests[1]).toMatchObject({ type: "income", page: 1 });
        await act(async () => modal.requests[1]!.reply([]));
        expect(document.body.textContent).toContain("还没有充值记录");
        expect(document.body.textContent).not.toContain("充值历史暂时无法读取");
        expect(document.body.textContent).not.toContain("提交生成任务后，消费与结算记录会显示在这里。");
    } finally {
        await modal.close();
    }
});

test("payment orders opens the existing order API and shows its own empty state", async () => {
    const previous = useUserStore.getState().user;
    useUserStore.getState().setUser({ id: "member", username: "member", displayName: "Member", role: "user", status: "active", createdAt, updatedAt: createdAt });
    const modal = await renderWallet("orders");
    try {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 50));
        });
        expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("我的订单");
        expect(modal.orderRequests).toEqual([1]);
        expect(document.querySelector(".workspace-wallet-history-toolbar p, .workspace-wallet-history-count")).toBeNull();
        expect(document.body.textContent).toContain("暂无充值订单");
        expect(document.body.textContent).not.toContain("还没有充值记录");
    } finally {
        await modal.close();
        useUserStore.getState().setUser(previous);
    }
});

async function renderBalance({ teamsEnabled = true, team = false, creditsEnabled = true, guest = false, sidebar = false, collapsed = false, checkin = false } = {}) {
    const previous = useUserStore.getState();
    useUserStore.setState({
        user: guest ? null : { id: "member", username: "member", displayName: "Member", role: "user", status: "active", createdAt, updatedAt: createdAt },
        features: { ...previous.features, teamsEnabled, creditsEnabled },
    });
    const requests: string[] = [];
    let replyWallet: ((account: Partial<WalletSummary["account"]>) => void) | undefined;
    let checkedInToday = false;
    apiClient.defaults.adapter = async (request) => {
        requests.push(request.url!);
        const response = (data: unknown) => ({ status: 200, statusText: "OK", headers: {}, config: request, data: { code: 0, data } });
        if (checkin && (request.url === "/wallet" || request.url === "/wallet/checkin")) {
            const claim = request.url === "/wallet/checkin";
            if (claim) checkedInToday = true;
            const account = { userId: "member", availableMicrocredits: checkedInToday ? 117_282_000 : 117_280_000, reservedMicrocredits: 0, version: checkedInToday ? 2 : 1, createdAt, updatedAt: createdAt };
            if (claim) return response({ account, granted: true });
            return response({ account, policy: { signupBonusMicrocredits: 0, checkinBonusMicrocredits: 2_000, checkedInToday }, entries: [], total: 0 });
        }
        if (request.url === "/wallet") {
            return new Promise((resolve) => {
                replyWallet = (account) => resolve(response({ account: { userId: "member", availableMicrocredits: 0, ...account }, policy: {}, entries: [], total: 0 }));
            });
        }
        if (request.url === "/teams/credit-overview") {
            return response({ personal: { availableMicrocredits: 1_000_000 }, spaces: [{ teamId: "team-1", availableMicrocredits: 9_000_000, poolAvailableMicrocredits: 100_000_000 }] });
        }
        throw new Error(`Unexpected balance request ${request.url}`);
    };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
        root.render(
            <MemoryRouter initialEntries={[team ? "/teams/team-1/canvas" : "/"]}>
                <QueryClientProvider client={queryClient}>
                    <App>
                        <WorkspaceTopBar mobileViewport={!sidebar} sidebarOpen onToggleSidebar={() => {}} />
                        {sidebar && <WorkspaceSidebarCheckin collapsed={collapsed} />}
                    </App>
                </QueryClientProvider>
            </MemoryRouter>,
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return {
        requests,
        host,
        balance: () => host.querySelector<HTMLButtonElement>(sidebar ? ".app-workspace-sidebar-checkin-balance" : ".app-workspace-topbar-credit-pill"),
        amount: () => host.querySelector(sidebar ? ".app-workspace-sidebar-checkin-balance strong .sr-only" : ".app-workspace-topbar-credit-pill strong")?.textContent,
        reply: async (account: Partial<WalletSummary["account"]>) => {
            expect(replyWallet).toBeDefined();
            await act(async () => {
                const pending = queryClient.getQueryCache().find({ queryKey: ["wallet-balance", "member"] })?.promise;
                expect(pending).toBeDefined();
                replyWallet!(account);
                await pending;
                await new Promise((resolve) => setTimeout(resolve, 0));
            });
        },
        close: async () => {
            await act(async () => root.unmount());
            queryClient.clear();
            host.remove();
            useUserStore.setState({ user: previous.user, features: previous.features });
        },
    };
}

test("personal credit entries include all credit pools with teams enabled or disabled", async () => {
    for (const sidebar of [true, false]) {
        for (const teamsEnabled of [true, false]) {
            const view = await renderBalance({ sidebar, teamsEnabled });
            try {
                expect(view.amount()).toBe("—");
                if (sidebar) {
                    expect(view.host.querySelector(".app-workspace-topbar-credit-pill")).toBeNull();
                    expect(view.host.querySelector(".app-workspace-topbar-extension")).not.toBeNull();
                }
                await view.reply({ availableMicrocredits: 1_000_000, imageAvailableMicrocredits: 2_000_000, videoAvailableMicrocredits: 3_000_000 });
                expect(view.requests).toContain("/wallet");
                expect(view.amount()).toBe("6");
                expect(view.balance()?.getAttribute("aria-label")).toBe(i18n.t("shell.openWallet", { balance: "6" }));
            } finally {
                await view.close();
            }
        }
    }
});

test("personal credit entries preserve zero, negative totals and full precision", async () => {
    for (const sidebar of [true, false]) {
        for (const [amount, visible, exact] of [
            [0, "0", "0"],
            [-1_234_567, "-1.23", "-1.234567"],
        ] as const) {
            const view = await renderBalance({ sidebar });
            try {
                await view.reply({ availableMicrocredits: amount });
                expect(view.amount()).toBe(visible);
                expect(view.balance()?.title).toBe(i18n.t("shell.openWallet", { balance: exact }));
                expect(view.balance()?.getAttribute("aria-label")).toBe(i18n.t("shell.openWallet", { balance: exact }));
            } finally {
                await view.close();
            }
        }
    }
});

test("team credit entries use the member allowance and never request the personal wallet", async () => {
    for (const sidebar of [true, false]) {
        const view = await renderBalance({ sidebar, team: true });
        try {
            await act(async () => {
                await new Promise((resolve) => setTimeout(resolve, 0));
            });
            expect(view.amount()).toBe("9");
            expect(view.host.querySelector(".app-workspace-sidebar-checkin-claim, .app-workspace-sidebar-checkin-topup")).toBeNull();
            expect(view.balance()?.getAttribute("aria-label")).toBe("本空间积分 9，查看团队积分");
            expect(view.requests).toEqual(["/teams/credit-overview"]);
        } finally {
            await view.close();
        }
    }
});

test("credit entries stay hidden for guests and when credits are disabled", async () => {
    for (const sidebar of [true, false]) {
        for (const options of [{ guest: true }, { creditsEnabled: false }]) {
            const view = await renderBalance({ ...options, sidebar });
            try {
                expect(view.balance()).toBeNull();
                expect(view.host.querySelector(".app-workspace-sidebar-checkin")).toBeNull();
                expect(view.requests).toEqual([]);
            } finally {
                await view.close();
            }
        }
    }
});

test("sidebar check-in credits once and keeps the same entry for the wallet in expanded and collapsed states", async () => {
    for (const collapsed of [false, true]) {
        const view = await renderBalance({ sidebar: true, collapsed, checkin: true, teamsEnabled: false });
        let opens = 0;
        const onOpen = () => {
            opens++;
        };
        window.addEventListener(WORKSPACE_WALLET_OPEN_EVENT, onOpen);
        try {
            await act(async () => {
                await Bun.sleep(20);
            });
            const card = view.host.querySelector(".app-workspace-sidebar-checkin");
            const claim = view.host.querySelector<HTMLButtonElement>(collapsed ? "button.app-workspace-sidebar-checkin.has-bonus" : ".app-workspace-sidebar-checkin-claim")!;
            expect(claim.getAttribute("aria-label")).toContain("0.002");
            if (!collapsed) {
                expect(view.amount()).toBe("117.28");
                expect(claim.textContent).toBe("签到");
            }
            await act(async () => {
                claim.click();
                claim.click();
                await Bun.sleep(30);
            });
            expect(view.requests.filter((path) => path === "/wallet/checkin")).toHaveLength(1);
            expect(opens).toBe(0);
            expect(view.host.querySelector(".app-workspace-sidebar-checkin")).toBe(card);
            expect(view.host.querySelector(".app-workspace-sidebar-checkin-claim, .app-workspace-sidebar-checkin.has-bonus")).toBeNull();
            const wallet = view.host.querySelector<HTMLButtonElement>(collapsed ? "button.app-workspace-sidebar-checkin" : ".app-workspace-sidebar-checkin-topup")!;
            if (collapsed) {
                expect(wallet.getAttribute("aria-label")).toContain("117.282");
            } else {
                expect(view.amount()).toBe("117.28");
                expect(view.balance()?.title).toContain("117.282");
                expect(view.balance()?.getAttribute("aria-label")).toContain("117.282");
            }
            await act(async () => wallet.click());
            expect(opens).toBe(1);
        } finally {
            window.removeEventListener(WORKSPACE_WALLET_OPEN_EVENT, onOpen);
            await view.close();
        }
    }
});

test("balance details reveal the exact reserved amount and general-only source breakdown with restricted pools", async () => {
    const modal = await renderWallet("history");
    try {
        await act(async () =>
            modal.requests[0]!.reply([], 0, {
                availableMicrocredits: 1_500_000,
                reservedMicrocredits: 300_000,
                giftAvailableMicrocredits: 500_000,
                giftReservedMicrocredits: 100_000,
                topupAvailableMicrocredits: 700_000,
                topupReservedMicrocredits: 150_000,
                legacyAvailableMicrocredits: 300_000,
                legacyReservedMicrocredits: 50_000,
                imageAvailableMicrocredits: 200_000,
                imageReservedMicrocredits: 20_000,
                videoAvailableMicrocredits: 400_000,
                videoReservedMicrocredits: 40_000,
            }),
        );
        expect(document.querySelector('[data-testid="wallet-balance-value"]')?.textContent).toBe("2.1");
        expect(document.querySelector(".workspace-wallet-stats")?.textContent).not.toContain("冻结");
        const details = document.querySelector<HTMLButtonElement>(".workspace-wallet-balance.is-credits")!;
        expect(details.getAttribute("aria-expanded")).toBe("false");
        await act(async () => details.click());
        expect(details.getAttribute("aria-expanded")).toBe("true");
        const reservedText = document.querySelector('[data-testid="wallet-balance-reserved-pools"]')?.textContent ?? "";
        expect(reservedText).toContain("冻结 0.36");
        expect(reservedText).toContain("通用 0.3");
        expect(reservedText).toContain("仅图片 0.02");
        expect(reservedText).toContain("仅视频 0.04");
        const poolsText = document.querySelector('[data-testid="wallet-balance-pools"]')?.textContent ?? "";
        expect(poolsText).toContain("通用 1.5");
        expect(poolsText).toContain("仅图片 0.2");
        expect(poolsText).toContain("仅视频 0.4");
        const sourcesText = document.querySelector('[data-testid="wallet-credit-source-breakdown"]')?.textContent ?? "";
        expect(sourcesText).toContain("已含于通用，勿重复计入总可用");
        expect(sourcesText).toContain("赠送 0.5 (冻结 0.1)");
        expect(sourcesText).toContain("充值 0.7 (冻结 0.15)");
        expect(sourcesText).toContain("历史未拆分 0.3 (冻结 0.05)");
        expect(sourcesText).toContain("仅拆通用冻结，不含专用冻结");
    } finally {
        await modal.close();
    }
});

test("balance card distinguishes initial loading, initial error, and successful zero", async () => {
    const modal = await renderWallet("history");
    try {
        expect(document.querySelector('[data-testid="wallet-balance-value"]')?.textContent).toBe("加载中…");
        expect(document.querySelector('[data-testid="wallet-balance-loading"]')?.textContent).toBe("正在加载内容");
        expect(document.querySelector('[data-testid="wallet-balance-error"]')).toBeNull();
        expect(document.querySelector('[data-testid="wallet-balance-reserved"]')).toBeNull();

        await act(async () => modal.requests[0]!.fail("余额服务暂不可用"));
        expect(document.querySelector('[data-testid="wallet-balance-value"]')?.textContent).toBe("--");
        expect(document.querySelector('[data-testid="wallet-balance-error"]')?.textContent).toContain("余额服务暂不可用");
        expect(document.querySelector('[data-testid="wallet-balance-loading"]')).toBeNull();
        expect(document.querySelector('[data-testid="wallet-balance-reserved"]')).toBeNull();

        await clickButton("重试");
        await act(async () =>
            modal.requests[1]!.reply([], 0, {
                availableMicrocredits: 0,
                reservedMicrocredits: 0,
                giftAvailableMicrocredits: 0,
                giftReservedMicrocredits: 0,
                topupAvailableMicrocredits: 0,
                topupReservedMicrocredits: 0,
                legacyAvailableMicrocredits: 0,
                legacyReservedMicrocredits: 0,
            }),
        );
        expect(document.querySelector('[data-testid="wallet-balance-value"]')?.textContent).toBe("0");
        await act(async () => document.querySelector<HTMLButtonElement>(".workspace-wallet-balance.is-credits")!.click());
        expect(document.querySelector('[data-testid="wallet-balance-reserved"]')?.textContent).toBe("冻结 0");
        expect(document.querySelector('[data-testid="wallet-balance-error"]')).toBeNull();
        expect(document.querySelector('[data-testid="wallet-balance-stale"]')).toBeNull();
    } finally {
        await modal.close();
    }
});

test("balance card keeps last loaded snapshot with stale warning when refresh fails", async () => {
    const modal = await renderWallet("history");
    try {
        await act(async () =>
            modal.requests[0]!.reply([], 0, {
                availableMicrocredits: 1_200_000,
                reservedMicrocredits: 100_000,
                giftAvailableMicrocredits: 200_000,
                giftReservedMicrocredits: 0,
                topupAvailableMicrocredits: 1_000_000,
                topupReservedMicrocredits: 100_000,
                legacyAvailableMicrocredits: 0,
                legacyReservedMicrocredits: 0,
            }),
        );
        expect(document.querySelector('[data-testid="wallet-balance-value"]')?.textContent).toBe("1.2");
        expect(document.querySelector('[data-testid="wallet-balance-stale"]')).toBeNull();

        await clickButton("刷新");
        await act(async () => modal.requests[1]!.fail("刷新超时"));
        expect(document.querySelector('[data-testid="wallet-balance-value"]')?.textContent).toBe("1.2");
        await act(async () => document.querySelector<HTMLButtonElement>(".workspace-wallet-balance.is-credits")!.click());
        expect(document.querySelector('[data-testid="wallet-balance-reserved"]')?.textContent).toBe("冻结 0.1");
        expect(document.querySelector('[data-testid="wallet-balance-error"]')).toBeNull();
        expect(document.querySelector('[data-testid="wallet-balance-stale"]')?.textContent).toContain("当前展示为上次结果");
        expect(document.querySelector('[data-testid="wallet-balance-stale"]')?.textContent).toContain("刷新超时");
    } finally {
        await modal.close();
    }
});
