import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Checkbox, DatePicker, Form, Input, Skeleton } from "antd";
import type { ColumnsType } from "antd/es/table";
import dayjs, { type Dayjs } from "dayjs";
import { saveAs } from "file-saver";
import { useEffect, useRef, useState } from "react";

import { Select } from "@/components/ui/base/select";
import { captureUserSession, assertCurrentUserSession } from "@/lib/user-scope";
import { AdminDataTable, AdminStatusBadge, AdminTableEmpty, PaginationBar } from "@/pages/admin/components/admin-ui";
import { parseSaleInput } from "@/pages/admin/components/channel-model-pricing";
import { AdminDrawer } from "@/pages/admin/ui/overlays";
import { AdminRecordCell, AdminRecordFacts, AdminRecordTime } from "@/pages/admin/ui/record";
import {
    adminInvoiceQueryKey,
    downloadAdminPaymentInvoice,
    getAdminPaymentInvoice,
    issueAdminPaymentInvoice,
    listAdminPaymentInvoices,
    sendAdminPaymentInvoice,
    updateAdminPaymentInvoice,
    type PaymentInvoice,
    type PaymentInvoiceStatus,
} from "@/services/api/payment-invoices";
import { formatPaymentAmount } from "@/services/api/payments";
import { ApiError } from "@/services/api/request";
import { useUserStore } from "@/stores/use-user-store";

const statuses = { pending: { label: "待处理", tone: "warning" as const }, processing: { label: "处理中", tone: "info" as const }, rejected: { label: "已退回", tone: "error" as const }, issued: { label: "已开具", tone: "success" as const } };
const deliveries = { not_sent: "未发送", sending: "发送中", sent: "已发送", failed: "发送失败", unknown: "发送结果待核对" };

export function PaymentInvoicesPanel({ active }: { active: boolean }) {
    const userId = useUserStore((state) => state.user?.id || "");
    const [page, setPage] = useState(1);
    const [status, setStatus] = useState<PaymentInvoiceStatus | "">("");
    const [selectedId, setSelectedId] = useState("");
    const query = useQuery({ queryKey: [...adminInvoiceQueryKey(userId), page, status], queryFn: ({ signal }) => listAdminPaymentInvoices({ page, pageSize: 20, status: status || undefined }, signal), enabled: active && Boolean(userId) });
    useEffect(() => {
        setSelectedId("");
        setPage(1);
    }, [userId]);
    const columns: ColumnsType<PaymentInvoice> = [
        { title: "申请时间", dataIndex: "createdAt", width: 120, render: (value) => <AdminRecordTime value={value} /> },
        { title: "订单", width: 220, render: (_, invoice) => <AdminRecordCell primary={invoice.order.productName} secondary={invoice.order.merchantOrderNo} /> },
        { title: "抬头 / 票种", width: 230, render: (_, invoice) => <AdminRecordCell primary={invoice.title} secondary={`${invoice.buyerType === "company" ? "企业" : "个人"} · ${invoice.invoiceType === "special" ? "增值税专用发票" : "普通发票"}`} /> },
        { title: "收票邮箱", dataIndex: "email", width: 210 },
        { title: "实收金额", width: 120, align: "right", render: (_, invoice) => formatPaymentAmount(invoice.order.chargeAmountFen, invoice.order.chargeCurrency) },
        { title: "状态", width: 110, render: (_, invoice) => <AdminStatusBadge {...statuses[invoice.status]} /> },
        { title: "邮件", width: 130, render: (_, invoice) => deliveries[invoice.deliveryStatus] },
        {
            title: "操作",
            width: 85,
            fixed: "right",
            render: (_, invoice) => (
                <Button type="text" size="small" onClick={() => setSelectedId(invoice.id)}>
                    处理
                </Button>
            ),
        },
    ];
    return (
        <>
            {query.isError ? (
                <div className="admin-invoice-error" role="alert">
                    {query.error.message}
                    <Button onClick={() => void query.refetch()}>重试</Button>
                </div>
            ) : null}
            <AdminDataTable
                toolbar={
                    <Select
                        ariaLabel="发票申请状态"
                        value={status}
                        onChange={(value) => {
                            setStatus(value);
                            setPage(1);
                        }}
                        options={[{ value: "", label: "全部申请" }, ...Object.entries(statuses).map(([value, item]) => ({ value, label: item.label }))]}
                    />
                }
                trailing={
                    <Button loading={query.isFetching} onClick={() => void query.refetch()}>
                        刷新
                    </Button>
                }
                table={{ columns, dataSource: query.data?.invoices || [], rowKey: "id", loading: query.isPending, pagination: false, scroll: { x: 1220 } }}
                empty={<AdminTableEmpty title="暂无发票申请" />}
                footer={<PaginationBar alwaysShow current={page} pageSize={20} total={query.data?.total || 0} onChange={setPage} />}
            />
            {selectedId ? <InvoiceProcessingDrawer key={`${userId}:${selectedId}`} invoiceId={selectedId} userId={userId} onClose={() => setSelectedId("")} /> : null}
        </>
    );
}

function InvoiceProcessingDrawer({ invoiceId, userId, onClose }: { invoiceId: string; userId: string; onClose: () => void }) {
    const queryClient = useQueryClient();
    const queryKey = [...adminInvoiceQueryKey(userId), "detail", invoiceId];
    const query = useQuery({ queryKey, queryFn: ({ signal }) => getAdminPaymentInvoice(invoiceId, signal), enabled: Boolean(userId) });
    const invoice = query.data?.invoice;
    const [form] = Form.useForm<{ invoiceNumber: string; invoiceDate: Dayjs; amount: string }>();
    const [file, setFile] = useState<File | null>(null);
    const [rejectionReason, setRejectionReason] = useState("");
    const [confirmedUnknown, setConfirmedUnknown] = useState(false);
    const [busy, setBusy] = useState("");
    const busyRef = useRef(false);
    const mounted = useRef(true);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    useEffect(() => {
        if (!invoice) return;
        form.setFieldsValue({
            invoiceNumber: invoice.invoiceNumber,
            invoiceDate: invoice.invoiceDate ? dayjs(invoice.invoiceDate) : dayjs(),
            amount: invoice.invoiceAmountFen ? (invoice.invoiceAmountFen / 100).toFixed(2) : invoice.order.chargeCurrency === "CNY" ? (invoice.order.chargeAmountFen / 100).toFixed(2) : "",
        });
        setRejectionReason(invoice.rejectionReason || "");
        setConfirmedUnknown(false);
    }, [invoice?.revision, form]);
    const actOnInvoice = async (action: string, operation: () => Promise<{ invoice: PaymentInvoice }>) => {
        if (busyRef.current || !invoice) return;
        const session = captureUserSession();
        busyRef.current = true;
        setBusy(action);
        setError("");
        setNotice("");
        try {
            const result = await operation();
            assertCurrentUserSession(session);
            if (!mounted.current) return;
            queryClient.setQueryData(queryKey, result);
            setNotice(action === "send" ? deliveries[result.invoice.deliveryStatus] : "已保存");
            await queryClient.invalidateQueries({ queryKey: adminInvoiceQueryKey(userId) });
        } catch (cause) {
            if (!mounted.current || session.signal.aborted) return;
            setError(cause instanceof Error ? cause.message : "操作失败，请重试");
            if (cause instanceof ApiError && cause.status === 409) await query.refetch();
        } finally {
            busyRef.current = false;
            if (mounted.current) setBusy("");
        }
    };
    const issue = async () => {
        if (!invoice || busyRef.current) return;
        const values = await form.validateFields().catch(() => undefined);
        if (!values) return;
        if (!file) {
            setError("请选择已开具的 PDF 发票文件");
            return;
        }
        let amountFen: number;
        try {
            if (!/^\d+(?:\.\d{1,2})?$/.test(values.amount.trim())) throw new Error("请输入大于零且最多两位小数的人民币开票金额");
            amountFen = parseSaleInput(values.amount.trim()) / 10_000;
            if (!Number.isSafeInteger(amountFen) || amountFen <= 0) throw new Error("开票金额超出有效范围");
        } catch (cause) {
            setError((cause as Error).message);
            return;
        }
        await actOnInvoice("issue", () => issueAdminPaymentInvoice(invoice.id, { revision: invoice.revision, invoiceNumber: values.invoiceNumber.trim(), invoiceDate: values.invoiceDate.format("YYYY-MM-DD"), invoiceAmountFen: amountFen, file }));
    };
    const download = async () => {
        if (!invoice || busyRef.current) return;
        const session = captureUserSession();
        busyRef.current = true;
        setBusy("download");
        setError("");
        try {
            const blob = await downloadAdminPaymentInvoice(invoice.id);
            assertCurrentUserSession(session);
            if (mounted.current) saveAs(blob, invoice.fileName || "invoice.pdf");
        } catch (cause) {
            if (mounted.current && !session.signal.aborted) setError(cause instanceof Error ? cause.message : "下载失败");
        } finally {
            busyRef.current = false;
            if (mounted.current) setBusy("");
        }
    };
    return (
        <AdminDrawer
            open
            width={620}
            title="处理发票申请"
            onClose={() => {
                if (!busy) onClose();
            }}
        >
            {query.isPending ? (
                <Skeleton active paragraph={{ rows: 8 }} />
            ) : query.isError ? (
                <div className="admin-invoice-error" role="alert">
                    {query.error.message}
                    <Button onClick={() => void query.refetch()}>重试</Button>
                </div>
            ) : invoice ? (
                <div className="admin-invoice-detail">
                    <div className="admin-invoice-status">
                        <AdminStatusBadge {...statuses[invoice.status]} />
                        <span>{deliveries[invoice.deliveryStatus]}</span>
                    </div>
                    <AdminRecordFacts
                        title="申请信息"
                        entries={[
                            ["订单号", invoice.order.merchantOrderNo],
                            ["商品", invoice.order.productName],
                            ["原订单实收", formatPaymentAmount(invoice.order.chargeAmountFen, invoice.order.chargeCurrency)],
                            ["用户 ID", invoice.userId],
                            ["抬头", invoice.title],
                            ["类型", `${invoice.buyerType === "company" ? "企业" : "个人"} · ${invoice.invoiceType === "special" ? "增值税专用发票" : "普通发票"}`],
                            ["税号", invoice.taxNumber || "—"],
                            ["收票邮箱", invoice.email],
                            ["地址", invoice.address || "—"],
                            ["电话", invoice.phone || "—"],
                            ["开户银行", invoice.bankName || "—"],
                            ["银行账号", invoice.bankAccount || "—"],
                            ["备注", invoice.note || "—"],
                        ]}
                    />
                    {error ? (
                        <p className="admin-invoice-error" role="alert">
                            {error}
                        </p>
                    ) : null}
                    {notice ? (
                        <p className="admin-invoice-notice" role="status">
                            {notice}
                        </p>
                    ) : null}
                    {invoice.status === "rejected" ? (
                        <p className="admin-invoice-notice">{invoice.rejectionReason}。等待用户修改并重新提交。</p>
                    ) : invoice.status !== "issued" ? (
                        <>
                            <div className="admin-invoice-actions">
                                <Button
                                    disabled={Boolean(busy) || invoice.status === "processing"}
                                    loading={busy === "process"}
                                    onClick={() => void actOnInvoice("process", () => updateAdminPaymentInvoice(invoice.id, { revision: invoice.revision, status: "processing" }))}
                                >
                                    开始处理
                                </Button>
                            </div>
                            <Form form={form} layout="vertical" disabled={Boolean(busy)} className="admin-invoice-form">
                                <Form.Item name="invoiceNumber" label="发票号码" rules={[{ required: true, whitespace: true, message: "请输入已开具的发票号码" }]}>
                                    <Input />
                                </Form.Item>
                                <div className="admin-product-fields">
                                    <Form.Item name="invoiceDate" label="开票日期" rules={[{ required: true, message: "请选择开票日期" }]}>
                                        <DatePicker className="w-full" />
                                    </Form.Item>
                                    <Form.Item name="amount" label="开票金额（人民币元）" rules={[{ required: true, message: "请输入人工核定的开票金额" }]}>
                                        <Input inputMode="decimal" />
                                    </Form.Item>
                                </div>
                                {invoice.order.chargeCurrency !== "CNY" ? <p className="admin-invoice-notice">此订单使用外币支付。请人工核定人民币开票金额，系统不自动换算。</p> : null}
                                <label className="admin-invoice-file">
                                    已开具发票 PDF（不超过 10 MB）
                                    <input
                                        type="file"
                                        accept="application/pdf,.pdf"
                                        disabled={Boolean(busy)}
                                        onChange={(event) => {
                                            const selected = event.target.files?.[0];
                                            if (!selected) {
                                                setFile(null);
                                                return;
                                            }
                                            if (!selected.name.toLowerCase().endsWith(".pdf") || selected.size > 10 * 1024 * 1024 || !selected.size) {
                                                setError("请选择不超过 10 MB 的 PDF 文件");
                                                event.target.value = "";
                                                setFile(null);
                                                return;
                                            }
                                            setError("");
                                            setFile(selected);
                                        }}
                                    />
                                </label>
                                <Button type="primary" loading={busy === "issue"} disabled={Boolean(busy) || invoice.status !== "processing"} onClick={() => void issue()}>
                                    保存已开具发票
                                </Button>
                            </Form>
                            <details className="admin-invoice-reject">
                                <summary>退回申请</summary>
                                <Input.TextArea rows={2} value={rejectionReason} disabled={Boolean(busy)} onChange={(event) => setRejectionReason(event.target.value)} placeholder="填写需补充或修改的信息" />
                                <Button
                                    danger
                                    disabled={Boolean(busy) || !rejectionReason.trim()}
                                    loading={busy === "reject"}
                                    onClick={() => void actOnInvoice("reject", () => updateAdminPaymentInvoice(invoice.id, { revision: invoice.revision, status: "rejected", rejectionReason: rejectionReason.trim() }))}
                                >
                                    确认退回
                                </Button>
                            </details>
                        </>
                    ) : (
                        <>
                            <AdminRecordFacts
                                title="已开具发票"
                                entries={[
                                    ["发票号码", invoice.invoiceNumber],
                                    ["开票日期", invoice.invoiceDate],
                                    ["开票金额", formatPaymentAmount(invoice.invoiceAmountFen, "CNY")],
                                    ["文件", invoice.fileName],
                                    ["发送时间", invoice.sentAt ? dayjs(invoice.sentAt).format("YYYY-MM-DD HH:mm") : "—"],
                                ]}
                            />
                            {invoice.deliveryError ? (
                                <p className="admin-invoice-error" role="alert">
                                    {invoice.deliveryError}
                                </p>
                            ) : null}
                            {invoice.deliveryStatus === "unknown" ? (
                                <Checkbox checked={confirmedUnknown} disabled={Boolean(busy)} onChange={(event) => setConfirmedUnknown(event.target.checked)}>
                                    已核对邮箱和发送记录，确认需要再次发送
                                </Checkbox>
                            ) : null}
                            <p className="admin-invoice-notice">邮件将发送至 {invoice.email}。已开具后抬头与附件不可修改。</p>
                            <div className="admin-invoice-actions">
                                <Button loading={busy === "download"} disabled={Boolean(busy)} onClick={() => void download()}>
                                    下载 PDF
                                </Button>
                                <Button
                                    type="primary"
                                    loading={busy === "send"}
                                    disabled={Boolean(busy) || invoice.deliveryStatus === "sending" || (invoice.deliveryStatus === "unknown" && !confirmedUnknown)}
                                    onClick={() => void actOnInvoice("send", () => sendAdminPaymentInvoice(invoice.id, invoice.revision))}
                                >
                                    {invoice.deliveryStatus === "sent" ? "再次发送邮件" : invoice.deliveryStatus === "failed" || invoice.deliveryStatus === "unknown" ? "重新发送邮件" : "发送至收票邮箱"}
                                </Button>
                            </div>
                        </>
                    )}
                </div>
            ) : null}
        </AdminDrawer>
    );
}
