import { useQuery } from "@tanstack/react-query";
import { Button, Skeleton } from "antd";
import { ChevronLeft, ChevronRight, CircleAlert, ReceiptText, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { PaymentInvoiceAction } from "@/components/payment/payment-invoice-dialog";
import { StatusBadge } from "@/components/ui/base/badges";
import { EmptyState } from "@/components/ui/product/empty-state";
import { currentLocale } from "@/i18n";
import { paymentOrderGrantLabel } from "@/lib/payment-order-grant";
import { formatPaymentAmount, listPaymentOrders, type PaymentOrder } from "@/services/api/payments";
import { useUserStore } from "@/stores/use-user-store";

export const paymentOrdersQueryKey = ["payment-orders"] as const;

function orderStatusTone(status: PaymentOrder["status"]): "neutral" | "success" | "warning" | "error" {
    switch (status) {
        case "credited":
            return "success";
        case "pending":
        case "created":
            return "warning";
        case "create_failed":
            return "error";
        default:
            return "neutral";
    }
}

export function PaymentOrdersPanel({ onOpen, onInvoice }: { onOpen: (id: string) => void; onInvoice: (id: string) => void }) {
    const { t } = useTranslation();
    const userId = useUserStore((state) => state.user?.id);
    const [page, setPage] = useState(1);
    const query = useQuery({ queryKey: [...paymentOrdersQueryKey, userId, page], queryFn: ({ signal }) => listPaymentOrders(page, signal), enabled: Boolean(userId) });
    const totalPages = Math.max(1, Math.ceil((query.data?.total || 0) / 20));

    return (
        <div className="workspace-wallet-content is-history is-orders">
            <div className="workspace-wallet-history-toolbar">
                <h3 className="sr-only">{t("account.payment.ordersTitle")}</h3>
                <Button size="small" icon={<RefreshCw className="size-3.5" />} loading={query.isFetching} onClick={() => void query.refetch()}>
                    {t("common.refresh")}
                </Button>
            </div>
            <div className="workspace-wallet-history-scroll">
                <div className="workspace-wallet-ledger-surface">
                    {query.isError ? (
                        <div role="alert" className="workspace-wallet-inline-state is-error">
                            <CircleAlert />
                            <div>
                                <span>{query.error.message}</span>
                            </div>
                            <Button size="small" onClick={() => void query.refetch()}>
                                {t("common.retry")}
                            </Button>
                        </div>
                    ) : query.isPending ? (
                        <div className="workspace-wallet-ledger-skeleton">
                            <Skeleton active paragraph={{ rows: 5 }} />
                        </div>
                    ) : query.data?.orders.length ? (
                        <>
                            <div className="workspace-wallet-ledger-head is-orders" aria-hidden="true">
                                <span>{t("account.payment.orderColumns.order")}</span>
                                <span>{t("account.payment.orderColumns.grant")}</span>
                                <span>{t("account.payment.orderColumns.amount")}</span>
                                <span>{t("account.payment.orderColumns.statusTime")}</span>
                                <span>{t("account.payment.orderColumns.actions")}</span>
                            </div>
                            <ul className="workspace-wallet-order-list">
                                {query.data.orders.map((order) => (
                                    <li key={order.id} className="workspace-wallet-order-row">
                                        <div className="workspace-wallet-order-main">
                                            <strong>{order.productName}</strong>
                                            <p>{order.merchantOrderNo}</p>
                                        </div>
                                        <span className="workspace-wallet-order-grant">{paymentOrderGrantLabel(order)}</span>
                                        <span className="workspace-wallet-order-price">{formatPaymentAmount(order.chargeAmountFen, order.chargeCurrency)}</span>
                                        <div className="workspace-wallet-order-status-cell">
                                            <StatusBadge size="sm" variant="filled" tone={orderStatusTone(order.status)} label={t(`account.payment.status.${order.status}`)} />
                                            <time dateTime={order.createdAt}>{new Date(order.createdAt).toLocaleString(currentLocale(), { hour12: false })}</time>
                                        </div>
                                        <div className="workspace-wallet-order-actions">
                                            <PaymentInvoiceAction
                                                eligible={order.status === "credited" && (order.productKind === "credits" || order.productKind === "storage")}
                                                status={order.invoiceStatus}
                                                deliveryStatus={order.invoiceDeliveryStatus}
                                                onOpen={() => onInvoice(order.id)}
                                            />
                                            <Button size="small" type={order.status === "pending" ? "primary" : "default"} onClick={() => onOpen(order.id)}>
                                                {t(order.status === "pending" ? "account.payment.continuePayment" : "account.payment.viewOrder")}
                                            </Button>
                                        </div>
                                    </li>
                                ))}
                            </ul>
                        </>
                    ) : (
                        <EmptyState icon={ReceiptText} title={t("account.payment.ordersEmpty")} />
                    )}
                </div>
            </div>
            <div className="workspace-wallet-pagination">
                <span>{t("account.wallet.pageOf", { page, total: totalPages })}</span>
                <button type="button" disabled={page <= 1 || query.isFetching} aria-label={t("account.layout.pagination.prev")} onClick={() => setPage((current) => current - 1)}>
                    <ChevronLeft />
                </button>
                <button type="button" disabled={page >= totalPages || query.isFetching} aria-label={t("account.layout.pagination.next")} onClick={() => setPage((current) => current + 1)}>
                    <ChevronRight />
                </button>
            </div>
        </div>
    );
}
