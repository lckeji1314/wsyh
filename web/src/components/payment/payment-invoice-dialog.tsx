import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Form, Input, Radio, Skeleton } from "antd";
import { saveAs } from "file-saver";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { AppModal } from "@/components/ui/product/app-modal";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { currentLocale } from "@/i18n";
import { captureUserSession, assertCurrentUserSession } from "@/lib/user-scope";
import { downloadPaymentInvoice, getPaymentInvoice, paymentInvoiceQueryKey, savePaymentInvoice, type InvoiceApplication } from "@/services/api/payment-invoices";
import { formatPaymentAmount } from "@/services/api/payments";
import { ApiError } from "@/services/api/request";
import { useUserStore } from "@/stores/use-user-store";
import "./payment-invoice-dialog.css";

export function PaymentInvoiceAction({ eligible, status, deliveryStatus, onOpen }: { eligible: boolean; status?: string; deliveryStatus?: string; onOpen: () => void }) {
    const { t } = useTranslation();
    if (!eligible && !status) return null;
    return (
        <Button type="text" size="small" className="payment-invoice-action" onClick={onOpen}>
            {status ? t(deliveryStatus === "sent" ? "account.invoice.sent" : `account.invoice.status.${status}`) : t("account.invoice.apply")}
        </Button>
    );
}

export function PaymentInvoiceDialog({ orderId, onClose, onSaved }: { orderId: string; onClose: () => void; onSaved: () => Promise<void> | void }) {
    const { t } = useTranslation();
    const user = useUserStore((state) => state.user);
    const queryClient = useQueryClient();
    const queryKey = paymentInvoiceQueryKey(user?.id || "", orderId);
    const query = useQuery({ queryKey, queryFn: ({ signal }) => getPaymentInvoice(orderId, signal), enabled: Boolean(user?.id && orderId) });
    const [form] = Form.useForm<InvoiceApplication>();
    const buyerType = Form.useWatch("buyerType", form) || "personal";
    const [saving, setSaving] = useState(false);
    const [downloading, setDownloading] = useState(false);
    const [error, setError] = useState("");
    const [saved, setSaved] = useState(false);
    const busy = useRef(false);
    const mounted = useRef(true);
    const invoice = query.data?.invoice;
    const editable = query.data?.order.status === "credited" && (!invoice || invoice.status === "pending" || invoice.status === "rejected");

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    useEffect(() => {
        if (!query.data) return;
        form.resetFields();
        form.setFieldsValue(invoice || { buyerType: "personal", invoiceType: "ordinary", title: "", email: user?.email || "", taxNumber: "", address: "", phone: "", bankName: "", bankAccount: "", note: "" });
    }, [form, invoice?.revision, query.data?.order.id]);

    const save = async () => {
        if (busy.current || !editable || !query.data) return;
        const values = await form.validateFields().catch(() => undefined);
        if (!values || busy.current) return;
        const session = captureUserSession();
        busy.current = true;
        setSaving(true);
        setError("");
        setSaved(false);
        try {
            const company = values.buyerType === "company";
            const result = await savePaymentInvoice(orderId, {
                revision: invoice?.revision || 0,
                buyerType: values.buyerType,
                invoiceType: company ? values.invoiceType : "ordinary",
                title: values.title.trim(),
                email: values.email.trim(),
                note: values.note?.trim() || "",
                taxNumber: company ? values.taxNumber.trim() : "",
                address: company ? values.address?.trim() || "" : "",
                phone: company ? values.phone?.trim() || "" : "",
                bankName: company ? values.bankName?.trim() || "" : "",
                bankAccount: company ? values.bankAccount?.trim() || "" : "",
            });
            assertCurrentUserSession(session);
            if (!mounted.current) return;
            queryClient.setQueryData(queryKey, { ...query.data, invoice: result.invoice });
            setSaved(true);
            await onSaved();
        } catch (cause) {
            if (!mounted.current || session.signal.aborted) return;
            setError(cause instanceof Error ? cause.message : t("account.invoice.saveFailed"));
            if (cause instanceof ApiError && cause.status === 409) await query.refetch();
        } finally {
            busy.current = false;
            if (mounted.current) setSaving(false);
        }
    };
    const download = async () => {
        if (busy.current) return;
        const session = captureUserSession();
        busy.current = true;
        setDownloading(true);
        setError("");
        try {
            const blob = await downloadPaymentInvoice(orderId);
            assertCurrentUserSession(session);
            if (mounted.current) saveAs(blob, invoice?.fileName || "invoice.pdf");
        } catch (cause) {
            if (mounted.current && !session.signal.aborted) setError(cause instanceof Error ? cause.message : t("account.invoice.downloadFailed"));
        } finally {
            busy.current = false;
            if (mounted.current) setDownloading(false);
        }
    };
    const required = { required: true, whitespace: true, message: t("account.invoice.required") };
    return (
        <AppModal
            open
            title={t(invoice ? "account.invoice.application" : "account.invoice.apply")}
            width="min(560px, calc(100vw - 24px))"
            onCancel={() => {
                if (!saving) onClose();
            }}
            footer={[
                <Button key="close" disabled={saving} onClick={onClose}>
                    {t("common.close")}
                </Button>,
                ...(invoice?.status === "issued"
                    ? [
                          <Button key="download" loading={downloading} onClick={() => void download()}>
                              {t("account.invoice.download")}
                          </Button>,
                      ]
                    : []),
                ...(editable
                    ? [
                          <Button key="save" type="primary" loading={saving} disabled={query.isFetching} onClick={() => void save()}>
                              {t(invoice ? "account.invoice.save" : "account.invoice.submit")}
                          </Button>,
                      ]
                    : []),
            ]}
            rootClassName="payment-invoice-modal"
        >
            {query.isPending ? (
                <Skeleton active paragraph={{ rows: 5 }} />
            ) : query.isError ? (
                <div className="payment-invoice-error" role="alert">
                    <span>{query.error.message}</span>
                    <Button onClick={() => void query.refetch()}>{t("common.retry")}</Button>
                </div>
            ) : query.data ? (
                <>
                    <div className="payment-invoice-order">
                        <span>{query.data.order.productName}</span>
                        <strong>{formatPaymentAmount(query.data.order.chargeAmountFen, query.data.order.chargeCurrency)}</strong>
                        <small>{query.data.order.merchantOrderNo}</small>
                    </div>
                    {invoice ? (
                        <div className="payment-invoice-status" role="status">
                            <span>{t(`account.invoice.status.${invoice.status}`)}</span>
                            {invoice.status === "issued" ? <span>{t(`account.invoice.delivery.${invoice.deliveryStatus}`)}</span> : null}
                        </div>
                    ) : null}
                    {invoice?.rejectionReason ? (
                        <p className="payment-invoice-error" role="alert">
                            {invoice.rejectionReason}
                        </p>
                    ) : null}
                    {saved ? (
                        <p className="payment-invoice-notice" role="status">
                            {t("account.invoice.saved")}
                        </p>
                    ) : null}
                    {error ? (
                        <p className="payment-invoice-error" role="alert">
                            {error}
                        </p>
                    ) : null}
                    {editable ? (
                        <Form form={form} layout="vertical" requiredMark="optional" disabled={saving} className="payment-invoice-form">
                            <Form.Item name="buyerType" label={t("account.invoice.buyerType")} rules={[{ required: true }]}>
                                <SegmentedControl
                                    options={[
                                        { value: "personal", label: t("account.invoice.personal") },
                                        { value: "company", label: t("account.invoice.company") },
                                    ]}
                                    onChange={(value) => {
                                        if (value === "personal") form.setFieldsValue({ invoiceType: "ordinary", taxNumber: "", address: "", phone: "", bankName: "", bankAccount: "" });
                                    }}
                                />
                            </Form.Item>
                            <Form.Item name="invoiceType" label={t("account.invoice.invoiceType")} rules={[{ required: true }]}>
                                <Radio.Group options={[{ value: "ordinary", label: t("account.invoice.ordinary") }, ...(buyerType === "company" ? [{ value: "special", label: t("account.invoice.special") }] : [])]} />
                            </Form.Item>
                            <Form.Item name="title" label={t(buyerType === "company" ? "account.invoice.companyTitle" : "account.invoice.personalTitle")} rules={[required]}>
                                <Input autoComplete="name" maxLength={200} />
                            </Form.Item>
                            {buyerType === "company" ? (
                                <Form.Item name="taxNumber" label={t("account.invoice.taxNumber")} preserve={false} rules={[required]}>
                                    <Input maxLength={40} />
                                </Form.Item>
                            ) : null}
                            <Form.Item name="email" label={t("account.invoice.email")} rules={[required, { type: "email", message: t("account.invoice.invalidEmail") }]}>
                                <Input type="email" autoComplete="email" maxLength={254} />
                            </Form.Item>
                            {buyerType === "company" ? (
                                <details className="payment-invoice-extra">
                                    <summary>{t("account.invoice.optionalDetails")}</summary>
                                    <div className="payment-invoice-fields">
                                        {(["address", "phone", "bankName", "bankAccount"] as const).map((field) => (
                                            <Form.Item key={field} name={field} preserve={false} label={t(`account.invoice.${field}`)}>
                                                <Input maxLength={{ address: 300, phone: 60, bankName: 200, bankAccount: 80 }[field]} />
                                            </Form.Item>
                                        ))}
                                    </div>
                                </details>
                            ) : null}
                            <Form.Item name="note" label={t("account.invoice.note")}>
                                <Input.TextArea rows={2} maxLength={1000} />
                            </Form.Item>
                        </Form>
                    ) : invoice ? (
                        <dl className="payment-invoice-facts">
                            <div>
                                <dt>{t("account.invoice.buyerType")}</dt>
                                <dd>
                                    {t(`account.invoice.${invoice.buyerType}`)} · {t(`account.invoice.${invoice.invoiceType}`)}
                                </dd>
                            </div>
                            {(["title", "taxNumber", "email", "address", "phone", "bankName", "bankAccount", "note"] as const)
                                .filter((field) => invoice[field])
                                .map((field) => (
                                    <div key={field}>
                                        <dt>{t(`account.invoice.${field}`)}</dt>
                                        <dd>{invoice[field]}</dd>
                                    </div>
                                ))}
                            {invoice.status === "issued" ? (
                                <>
                                    <div>
                                        <dt>{t("account.invoice.invoiceNumber")}</dt>
                                        <dd>{invoice.invoiceNumber}</dd>
                                    </div>
                                    <div>
                                        <dt>{t("account.invoice.invoiceDate")}</dt>
                                        <dd>{invoice.invoiceDate}</dd>
                                    </div>
                                    <div>
                                        <dt>{t("account.invoice.invoiceAmount")}</dt>
                                        <dd>{formatPaymentAmount(invoice.invoiceAmountFen, "CNY")}</dd>
                                    </div>
                                </>
                            ) : null}
                            {invoice.sentAt ? (
                                <div>
                                    <dt>{t("account.invoice.sentAt")}</dt>
                                    <dd>{new Date(invoice.sentAt).toLocaleString(currentLocale())}</dd>
                                </div>
                            ) : null}
                        </dl>
                    ) : (
                        <p className="payment-invoice-notice">{t("account.invoice.ineligible")}</p>
                    )}
                </>
            ) : null}
        </AppModal>
    );
}
