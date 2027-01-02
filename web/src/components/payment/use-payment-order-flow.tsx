import { App, Button } from "antd";
import { CreditCard } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { PaymentCheckoutCode } from "@/components/payment-checkout-code";
import { AppModal } from "@/components/ui/product/app-modal";
import { translate } from "@/i18n";
import { createClientUUID } from "@/lib/client-id";
import { paymentOrderGrantLabel } from "@/lib/payment-order-grant";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { ApiError } from "@/services/api/request";
import { useUserStore } from "@/stores/use-user-store";
import { closePaymentOrder, createPaymentOrder, formatPaymentAmount, getPaymentOrder, queryPaymentOrder, refreshPaymentCheckout, type PaymentOrder } from "@/services/api/payments";

function grantedText(order: PaymentOrder) {
    return order.productKind === "storage" ? translate("account.payment.grantedStorage") : translate("account.payment.grantedCredits");
}

function notGrantedText(order: PaymentOrder) {
    return order.productKind === "storage" ? translate("account.payment.closedStorage") : translate("account.payment.closedCredits");
}

function checkoutAvailable(order: PaymentOrder, now: number) {
    return order.status === "pending" && Date.parse(order.expiresAt) > now && (!order.checkout.expiresAt || Date.parse(order.checkout.expiresAt) > now);
}

/**
 * 在线支付下单、扫码、轮询、关单与重建收银台的共用流程。
 * onGranted 对每个订单只触发一次，调用方在其中刷新余额或容量。
 */
export function usePaymentOrderFlow({ active, onGranted, onProductChanged }: { active: boolean; onGranted: (order: PaymentOrder) => Promise<void> | void; onProductChanged?: () => Promise<void> | void }) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const [order, setOrder] = useState<PaymentOrder | null>(null);
    const [open, setOpen] = useState(false);
    const [creating, setCreating] = useState(false);
    const [querying, setQuerying] = useState(false);
    const [clock, setClock] = useState(Date.now());
    // 网络失败后仍要用同一个键查回原单，期间可以切换商品或支付渠道。
    const retryKeys = useRef(new Map<string, string>());
    const operationVersion = useRef(0);
    const grantedOrderId = useRef("");
    const onGrantedRef = useRef(onGranted);
    onGrantedRef.current = onGranted;
    const onProductChangedRef = useRef(onProductChanged);
    onProductChangedRef.current = onProductChanged;
    const mounted = useRef(true);
    const creatingLock = useRef<symbol | null>(null);
    const userId = useUserStore((state) => state.user?.id || "");
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    useEffect(() => {
        retryKeys.current.clear();
        grantedOrderId.current = "";
    }, [userId]);
    useEffect(() => {
        operationVersion.current++;
        setOrder(null);
        setOpen(false);
        setCreating(false);
        setQuerying(false);
        creatingLock.current = null;
    }, [active, userId]);
    const operationIsCurrent = () => {
        try {
            const version = operationVersion.current;
            const session = captureUserSession();
            return () => {
                try {
                    assertCurrentUserSession(session);
                    return active && version === operationVersion.current && mounted.current && useUserStore.getState().user?.id === userId;
                } catch {
                    return false;
                }
            };
        } catch {
            return () => false;
        }
    };

    const settle = async (next: PaymentOrder, current: () => boolean) => {
        if (next.status !== "credited" || grantedOrderId.current === next.id) return;
        grantedOrderId.current = next.id;
        try {
            await onGrantedRef.current(next);
        } catch {
            if (current()) message.warning("支付已确认，账户摘要暂未刷新，请稍后刷新权益。");
        }
    };

    useEffect(() => {
        if (!open || querying || !order || !["created", "pending", "closing"].includes(order.status)) return;
        const interval = window.setInterval(() => {
            void refresh(order.id, true);
        }, 4_000);
        return () => window.clearInterval(interval);
    }, [open, querying, order?.id, order?.status]);

    useEffect(() => {
        if (!open) return;
        const interval = window.setInterval(() => setClock(Date.now()), 1_000);
        return () => window.clearInterval(interval);
    }, [open]);

    const start = async (productId: string, providerId: string, method: string | undefined, productRevision: number) => {
        if (creatingLock.current) return;
        operationVersion.current++;
        const current = operationIsCurrent();
        if (!current()) return;
        const attempt = JSON.stringify([productId, productRevision, providerId, method]);
        const operation = Symbol();
        creatingLock.current = operation;
        setCreating(true);
        try {
            const idempotencyKey = retryKeys.current.get(attempt) ?? createClientUUID();
            retryKeys.current.set(attempt, idempotencyKey);
            const result = await createPaymentOrder({ productId, productRevision, providerId, ...(method ? { method } : {}), idempotencyKey });
            if (!current()) return;
            retryKeys.current.delete(attempt);
            setClock(Date.now());
            setOrder(result.order);
            void onProductChangedRef.current?.();
            await settle(result.order, current);
            if (!current()) return;
            if (checkoutAvailable(result.order, Date.now()) && result.order.checkout.mode === "redirect" && result.order.checkout.url) {
                window.location.assign(result.order.checkout.url);
                return;
            }
            setOpen(true);
        } catch (error) {
            if (current() && error instanceof ApiError && error.reason === "payment_product_changed") {
                retryKeys.current.delete(attempt);
                message.warning(error.message);
                try {
                    await onProductChangedRef.current?.();
                } catch (reloadError) {
                    if (current()) message.error(reloadError instanceof Error ? reloadError.message : t("account.wallet.configLoadFailed"));
                }
                return;
            }
            if (current()) message.error(error instanceof Error ? error.message : t("account.payment.createFailed"));
        } finally {
            if (creatingLock.current === operation) {
                creatingLock.current = null;
                if (mounted.current && useUserStore.getState().user?.id === userId) setCreating(false);
            }
        }
    };

    /** 支付跳转返回后展示指定订单的结果。 */
    const showOrder = async (orderId: string) => {
        if (creatingLock.current) return;
        operationVersion.current++;
        const current = operationIsCurrent();
        if (!current()) return;
        try {
            const result = await getPaymentOrder(orderId);
            if (!current()) return;
            setClock(Date.now());
            setOrder(result.order);
            setOpen(true);
            await settle(result.order, current);
        } catch (error) {
            if (current()) message.error(error instanceof Error ? error.message : t("account.payment.loadFailed"));
        }
    };

    async function refresh(orderId = order?.id, silent = false) {
        if (!orderId || querying) return;
        const current = operationIsCurrent();
        if (!current()) return;
        setQuerying(true);
        try {
            const result = await queryPaymentOrder(orderId);
            if (!current()) return;
            setOrder(result.order);
            if (result.order.status === "credited") {
                await settle(result.order, current);
                if (!current()) return;
                if (!silent) message.success(grantedText(result.order));
            } else if (!silent && result.order.status === "closed") message.warning(notGrantedText(result.order));
            else if (!silent) message.info(t("account.payment.notConfirmed"));
        } catch (error) {
            if (current() && !silent) message.error(error instanceof Error ? error.message : t("account.payment.queryFailed"));
        } finally {
            if (current()) setQuerying(false);
        }
    }

    const cancel = async () => {
        if (!order) return;
        const current = operationIsCurrent();
        if (!current()) return;
        setQuerying(true);
        try {
            const result = await closePaymentOrder(order.id);
            if (!current()) return;
            setOrder(result.order);
            if (result.order.status === "credited") await settle(result.order, current);
            else if (result.order.status === "closed") {
                message.success(t("account.payment.orderClosed"));
                void onProductChangedRef.current?.();
            }
        } catch (error) {
            if (current()) message.error(error instanceof Error ? error.message : t("account.payment.closeFailed"));
        } finally {
            if (current()) setQuerying(false);
        }
    };

    const retry = async () => {
        if (!order) return;
        const current = operationIsCurrent();
        if (!current()) return;
        setQuerying(true);
        try {
            const result = await refreshPaymentCheckout(order.id);
            if (!current()) return;
            setOrder(result.order);
            await settle(result.order, current);
            if (current() && checkoutAvailable(result.order, Date.now()) && result.order.checkout.mode === "redirect" && result.order.checkout.url) window.location.assign(result.order.checkout.url);
        } catch (error) {
            if (current()) message.error(error instanceof Error ? error.message : t("account.payment.refreshFailed"));
        } finally {
            if (current()) setQuerying(false);
        }
    };

    const close = () => {
        operationVersion.current++;
        setQuerying(false);
        setOpen(false);
    };
    const canPay = order && checkoutAvailable(order, clock);

    const dialog = (
        <AppModal
            open={active && open}
            title={
                order?.status === "credited"
                    ? order.productKind === "storage"
                        ? t("account.payment.storageDone")
                        : t("account.payment.topupDone")
                    : canPay && order?.checkout.mode === "qr_code"
                      ? t("account.payment.scanTitle")
                      : t("account.payment.confirmTitle")
            }
            centered
            width="min(430px, calc(100vw - 24px))"
            onCancel={close}
            footer={paymentFooter(order, clock, querying, close, cancel, () => refresh(), retry)}
        >
            {order ? (
                <div className="workspace-wallet-payment">
                    <span className="workspace-wallet-payment-icon">
                        <CreditCard />
                    </span>
                    <strong>{formatPaymentAmount(order.chargeAmountFen, order.chargeCurrency)}</strong>
                    {order.chargeCurrency !== order.currency || order.chargeAmountFen !== order.amountFen ? (
                        <span>
                            {order.chargeCurrency !== order.currency && order.exchangeRate
                                ? t("account.payment.priceWithRate", { amount: formatPaymentAmount(order.amountFen, order.currency), rate: order.exchangeRate })
                                : t("account.payment.price", { amount: formatPaymentAmount(order.amountFen, order.currency) })}
                        </span>
                    ) : null}
                    <p>
                        {order.productName} · {paymentOrderGrantLabel(order)}
                    </p>
                    {canPay && order.checkout.mode === "qr_code" && order.checkout.value ? (
                        <>
                            <PaymentCheckoutCode value={order.checkout.value} />
                            <span>{t("account.payment.scanHint")}</span>
                        </>
                    ) : null}
                    {canPay && order.checkout.mode === "redirect" && order.checkout.url ? (
                        <Button type="primary" href={order.checkout.url}>
                            {t("account.payment.continuePayment")}
                        </Button>
                    ) : null}
                    <PaymentStatus order={order} now={clock} />
                </div>
            ) : null}
        </AppModal>
    );

    return { order, creating, open, start, showOrder, dialog };
}

function PaymentStatus({ order, now }: { order: PaymentOrder; now: number }) {
    const { t } = useTranslation();
    if (order.status === "credited") return <div className="workspace-wallet-payment-status is-success">{grantedText(order)}</div>;
    if (order.status === "closed") return <div className="workspace-wallet-payment-status">{notGrantedText(order)}</div>;
    if (order.status === "closing" || order.status === "created") return <div className="workspace-wallet-payment-status">{t(`account.payment.status.${order.status}`)}</div>;
    if (Date.parse(order.expiresAt) <= now) return <div className="workspace-wallet-payment-status">{t("account.payment.expired")}</div>;
    if (order.status === "create_failed" || !checkoutAvailable(order, now)) return <div className="workspace-wallet-payment-status is-error">{t("account.payment.createCheckoutFailed")}</div>;
    const remaining = Math.ceil((Date.parse(order.expiresAt) - now) / 1000);
    const hours = Math.floor(remaining / 3600);
    const minutes = Math.floor((remaining % 3600) / 60);
    const seconds = remaining % 60;
    return <div className="workspace-wallet-payment-status">{t("account.payment.remaining", { time: `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}` })}</div>;
}

function paymentFooter(order: PaymentOrder | null, now: number, loading: boolean, close: () => void, cancel: () => Promise<void>, query: () => Promise<void>, retry: () => Promise<void>) {
    const canRefresh = order && Date.parse(order.expiresAt) > now && (order.status === "create_failed" || (order.status === "pending" && !checkoutAvailable(order, now)));
    if (order && ["created", "pending", "closing", "create_failed"].includes(order.status))
        return [
            <Button key="cancel" danger disabled={loading} onClick={() => void cancel()}>
                {translate("account.payment.closeOrder")}
            </Button>,
            <Button key={canRefresh ? "retry" : "query"} type="primary" loading={loading} onClick={() => void (canRefresh ? retry() : query())}>
                {translate(canRefresh ? "account.payment.regenerate" : "account.payment.paid")}
            </Button>,
        ];
    return [
        <Button key="done" type="primary" onClick={close}>
            {translate("account.payment.done")}
        </Button>,
    ];
}
