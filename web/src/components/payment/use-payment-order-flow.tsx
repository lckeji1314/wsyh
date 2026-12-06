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
    if (order.productKind === "membership") return translate("membership.confirmed");
    return order.productKind === "storage" ? translate("account.payment.grantedStorage") : translate("account.payment.grantedCredits");
}

function notGrantedText(order: PaymentOrder) {
    if (order.productKind === "membership") return translate("account.payment.orderClosed");
    return order.productKind === "storage" ? translate("account.payment.closedStorage") : translate("account.payment.closedCredits");
}

/**
 * 在线支付下单、扫码、轮询、关单与重建收银台的共用流程。
 * onGranted 对每个订单只触发一次，调用方在其中刷新余额或容量。
 */
export function usePaymentOrderFlow({ onGranted, onProductChanged }: { onGranted: (order: PaymentOrder) => Promise<void> | void; onProductChanged?: () => Promise<void> | void }) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const [order, setOrder] = useState<PaymentOrder | null>(null);
    const [open, setOpen] = useState(false);
    const [creating, setCreating] = useState(false);
    const [querying, setQuerying] = useState(false);
    const [clock, setClock] = useState(Date.now());
    const idempotencyKey = useRef("");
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
        setOrder(null);
        setOpen(false);
        setCreating(false);
        setQuerying(false);
        idempotencyKey.current = "";
        grantedOrderId.current = "";
        creatingLock.current = null;
    }, [userId]);
    const operationIsCurrent = () => {
        try {
            const session = captureUserSession();
            return () => {
                try {
                    assertCurrentUserSession(session);
                    return mounted.current && useUserStore.getState().user?.id === userId;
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
        if (!open || !order || !["created", "pending", "closing"].includes(order.status)) return;
        const interval = window.setInterval(() => {
            void refresh(order.id, true);
        }, 4_000);
        return () => window.clearInterval(interval);
    }, [open, order?.id, order?.status]);

    useEffect(() => {
        if (!open) return;
        const interval = window.setInterval(() => setClock(Date.now()), 1_000);
        return () => window.clearInterval(interval);
    }, [open]);

    /** 切换商品或支付方式后必须换新的幂等键，否则后端会拒绝“同键不同单”。 */
    const resetIdempotency = () => {
        idempotencyKey.current = "";
    };

    const start = async (productId: string, providerId: string, method: string | undefined, productRevision: number, membershipVersion?: string) => {
        if (creatingLock.current) return;
        const current = operationIsCurrent();
        if (!current()) return;
        const operation = Symbol();
        creatingLock.current = operation;
        setCreating(true);
        try {
            if (!idempotencyKey.current) idempotencyKey.current = createClientUUID();
            const result = await createPaymentOrder({ productId, productRevision, providerId, ...(method ? { method } : {}), membershipVersion, idempotencyKey: idempotencyKey.current });
            if (!current()) return;
            idempotencyKey.current = "";
            setOrder(result.order);
            void onProductChangedRef.current?.();
            await settle(result.order, current);
            if (!current()) return;
            if (result.order.checkout.mode === "redirect" && result.order.checkout.url) {
                window.location.assign(result.order.checkout.url);
                return;
            }
            setOpen(true);
        } catch (error) {
            if (current() && error instanceof ApiError && error.reason === "payment_product_changed") {
                idempotencyKey.current = "";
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
        const current = operationIsCurrent();
        if (!current()) return;
        try {
            const result = await getPaymentOrder(orderId);
            if (!current()) return;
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
            if (result.order.checkout.mode === "redirect" && result.order.checkout.url) window.location.assign(result.order.checkout.url);
        } catch (error) {
            if (current()) message.error(error instanceof Error ? error.message : t("account.payment.refreshFailed"));
        } finally {
            if (current()) setQuerying(false);
        }
    };

    const close = () => setOpen(false);

    const dialog = (
        <AppModal
            open={open}
            title={
                order?.status === "credited"
                    ? order.productKind === "membership"
                        ? t("membership.confirmed")
                        : order.productKind === "storage"
                          ? t("account.payment.storageDone")
                          : t("account.payment.topupDone")
                    : order?.checkout.mode === "qr_code"
                      ? t("account.payment.scanTitle")
                      : t("account.payment.confirmTitle")
            }
            centered
            width={430}
            onCancel={close}
            footer={paymentFooter(order, querying, close, cancel, () => refresh(), retry)}
        >
            {order ? (
                <div className="workspace-wallet-payment">
                    <span className="workspace-wallet-payment-icon">
                        <CreditCard />
                    </span>
                    <strong>{order.providerId === "epay" && order.checkout.mode === "qr_code" ? formatPaymentAmount(order.chargeAmountFen, order.chargeCurrency) : formatPaymentAmount(order.amountFen, order.currency)}</strong>
                    {order.chargeCurrency && order.chargeCurrency !== order.currency ? (
                        <span>
                            {order.exchangeRate
                                ? t("account.payment.chargeWithRate", { amount: formatPaymentAmount(order.chargeAmountFen, order.chargeCurrency), rate: order.exchangeRate })
                                : t("account.payment.charge", { amount: formatPaymentAmount(order.chargeAmountFen, order.chargeCurrency) })}
                        </span>
                    ) : null}
                    <p>
                        {order.productName} · {paymentOrderGrantLabel(order)}
                    </p>
                    {order.membershipStartsAt && order.membershipEndsAt && (
                        <p>
                            {new Date(order.membershipStartsAt).toLocaleString()} – {new Date(order.membershipEndsAt).toLocaleString()}
                        </p>
                    )}
                    {order.status === "pending" && order.checkout.mode === "qr_code" && order.checkout.value ? (
                        <>
                            <PaymentCheckoutCode value={order.checkout.value} />
                            <span>{t("account.payment.scanHint")}</span>
                        </>
                    ) : null}
                    {order.status === "pending" && order.checkout.mode === "redirect" && order.checkout.url ? (
                        <Button type="primary" href={order.checkout.url}>
                            {t("account.payment.continuePayment")}
                        </Button>
                    ) : null}
                    <PaymentStatus order={order} now={clock} />
                </div>
            ) : null}
        </AppModal>
    );

    return { order, creating, start, showOrder, resetIdempotency, dialog };
}

function PaymentStatus({ order, now }: { order: PaymentOrder; now: number }) {
    const { t } = useTranslation();
    if (order.status === "credited") return <div className="workspace-wallet-payment-status is-success">{grantedText(order)}</div>;
    if (order.status === "closed") return <div className="workspace-wallet-payment-status">{notGrantedText(order)}</div>;
    if (order.status === "create_failed") return <div className="workspace-wallet-payment-status is-error">{t("account.payment.createCheckoutFailed")}</div>;
    if (order.status === "closing" || order.status === "created") return <div className="workspace-wallet-payment-status">{t(`account.payment.status.${order.status}`)}</div>;
    const remaining = Math.max(0, Math.floor((new Date(order.expiresAt).getTime() - now) / 1000));
    const hours = Math.floor(remaining / 3600);
    const minutes = Math.floor((remaining % 3600) / 60);
    const seconds = remaining % 60;
    return <div className="workspace-wallet-payment-status">{t("account.payment.remaining", { time: `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}` })}</div>;
}

function paymentFooter(order: PaymentOrder | null, loading: boolean, close: () => void, cancel: () => Promise<void>, query: () => Promise<void>, retry: () => Promise<void>) {
    if (order && ["created", "pending", "closing"].includes(order.status))
        return [
            <Button key="cancel" danger disabled={loading} onClick={() => void cancel()}>
                {translate("account.payment.closeOrder")}
            </Button>,
            <Button key="query" type="primary" loading={loading} onClick={() => void query()}>
                {translate("account.payment.paid")}
            </Button>,
        ];
    if (order?.status === "create_failed")
        return [
            <Button key="cancel" danger disabled={loading} onClick={() => void cancel()}>
                {translate("account.payment.closeOrder")}
            </Button>,
            <Button key="retry" type="primary" loading={loading} onClick={() => void retry()}>
                {translate("account.payment.regenerate")}
            </Button>,
        ];
    return [
        <Button key="done" type="primary" onClick={close}>
            {translate("account.payment.done")}
        </Button>,
    ];
}
