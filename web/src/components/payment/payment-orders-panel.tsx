import { useQuery } from "@tanstack/react-query";
import { Button, Pagination, Skeleton } from "antd";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { PaymentInvoiceAction } from "@/components/payment/payment-invoice-dialog";
import { currentLocale } from "@/i18n";
import { cn } from "@/lib/utils";
import { formatPaymentAmount, listPaymentOrders } from "@/services/api/payments";
import { useUserStore } from "@/stores/use-user-store";

export const paymentOrdersQueryKey = ["payment-orders"] as const;

export function PaymentOrdersPanel({ onOpen, onInvoice }: { onOpen: (id: string) => void; onInvoice: (id: string) => void }) {
    const { t } = useTranslation();
    const userId = useUserStore((state) => state.user?.id);
    const [page, setPage] = useState(1);
    const query = useQuery({ queryKey: [...paymentOrdersQueryKey, userId, page], queryFn: ({ signal }) => listPaymentOrders(page, signal), enabled: Boolean(userId) });
    return (
        <div className="workspace-wallet-content is-history is-orders">
            <div className="workspace-wallet-history-toolbar">
                <div>
                    <h3>{t("account.payment.ordersTitle")}</h3>
                    <p>{t("account.payment.ordersHint")}</p>
                </div>
                <Button type="text" icon={<RefreshCw />} loading={query.isFetching} onClick={() => void query.refetch()}>
                    {t("common.refresh")}
                </Button>
            </div>
            <div className="workspace-wallet-history-scroll">
                {query.isError ? (
                    <div role="alert" className="workspace-wallet-inline-state is-error">
                        {query.error.message}
                    </div>
                ) : query.isPending ? (
                    <Skeleton active />
                ) : query.data?.orders.length ? (
                    <ul className="workspace-wallet-order-list">
                        {query.data.orders.map((order) => (
                            <li key={order.id} className="workspace-wallet-order-row">
                                <div className="workspace-wallet-order-main">
                                    <strong>{order.productName}</strong>
                                    <p>{order.merchantOrderNo}</p>
                                    <small>{new Date(order.createdAt).toLocaleString(currentLocale(), { hour12: false })}</small>
                                </div>
                                <div className="workspace-wallet-order-actions">
                                    <span className="workspace-wallet-order-price">
                                        {order.providerId === "epay" && order.checkout.mode === "qr_code" ? formatPaymentAmount(order.chargeAmountFen, order.chargeCurrency) : formatPaymentAmount(order.amountFen, order.currency)}
                                    </span>
                                    <span className={cn("workspace-wallet-order-status", `is-${order.status}`)}>{t(`account.payment.status.${order.status}`)}</span>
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
                ) : (
                    <div className="workspace-wallet-empty">{t("account.payment.ordersEmpty")}</div>
                )}
            </div>
            <div className="workspace-wallet-orders-footer">
                <Pagination size="small" current={page} total={query.data?.total || 0} pageSize={20} showSizeChanger={false} onChange={setPage} />
            </div>
        </div>
    );
}
