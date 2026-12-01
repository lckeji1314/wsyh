import { compactApiParams, http } from "@/services/api/request";
import type { PaymentOrder } from "@/services/api/payments";

export type PaymentInvoiceStatus = "pending" | "processing" | "rejected" | "issued";
export type PaymentInvoiceDeliveryStatus = "not_sent" | "sending" | "sent" | "failed" | "unknown";
export type InvoiceOrder = Pick<PaymentOrder, "id" | "merchantOrderNo" | "productName" | "chargeAmountFen" | "chargeCurrency" | "status">;
export type InvoiceApplication = {
    revision: number;
    buyerType: "personal" | "company";
    invoiceType: "ordinary" | "special";
    title: string;
    taxNumber: string;
    address: string;
    phone: string;
    bankName: string;
    bankAccount: string;
    email: string;
    note: string;
};
export type PaymentInvoice = InvoiceApplication & {
    id: string;
    paymentOrderId: string;
    userId: string;
    status: PaymentInvoiceStatus;
    rejectionReason: string;
    invoiceNumber: string;
    invoiceDate: string;
    invoiceAmountFen: number;
    deliveryStatus: PaymentInvoiceDeliveryStatus;
    deliveryError: string;
    fileName: string;
    fileSize: number;
    issuedAt?: string;
    sentAt?: string;
    createdAt: string;
    updatedAt: string;
    order: InvoiceOrder;
};

export const paymentInvoiceQueryKey = (userId: string, orderId: string) => ["payment-invoice", userId, orderId] as const;
export const adminInvoiceQueryKey = (userId: string) => ["admin-payment-invoices", userId] as const;

export function getPaymentInvoice(orderId: string, signal?: AbortSignal) {
    return http.get<{ order: InvoiceOrder; invoice: PaymentInvoice | null }>(`/payments/orders/${encodeURIComponent(orderId)}/invoice`, { signal });
}
export function savePaymentInvoice(orderId: string, input: InvoiceApplication) {
    return http.put<{ invoice: PaymentInvoice }>(`/payments/orders/${encodeURIComponent(orderId)}/invoice`, input);
}
export function listAdminPaymentInvoices(params: { page: number; pageSize: number; status?: PaymentInvoiceStatus }, signal?: AbortSignal) {
    return http.get<{ invoices: PaymentInvoice[]; total: number; page: number; pageSize: number }>("/admin/payments/invoices", { params: compactApiParams(params), signal });
}
export function getAdminPaymentInvoice(id: string, signal?: AbortSignal) {
    return http.get<{ invoice: PaymentInvoice }>(`/admin/payments/invoices/${encodeURIComponent(id)}`, { signal });
}
export function updateAdminPaymentInvoice(id: string, input: { revision: number; status: "processing" | "rejected"; rejectionReason?: string }) {
    return http.patch<{ invoice: PaymentInvoice }>(`/admin/payments/invoices/${encodeURIComponent(id)}`, input);
}
export function issueAdminPaymentInvoice(id: string, input: { revision: number; invoiceNumber: string; invoiceDate: string; invoiceAmountFen: number; file: File }) {
    const data = new FormData();
    data.append("revision", String(input.revision));
    data.append("invoiceNumber", input.invoiceNumber);
    data.append("invoiceDate", input.invoiceDate);
    data.append("invoiceAmountFen", String(input.invoiceAmountFen));
    data.append("file", input.file);
    return http.post<{ invoice: PaymentInvoice }>(`/admin/payments/invoices/${encodeURIComponent(id)}/issue`, data);
}
export function sendAdminPaymentInvoice(id: string, revision: number) {
    return http.post<{ invoice: PaymentInvoice }>(`/admin/payments/invoices/${encodeURIComponent(id)}/send`, { revision });
}
export async function downloadPaymentInvoice(orderId: string) {
    const response = await http.raw<Blob>({ method: "get", url: `/payments/orders/${encodeURIComponent(orderId)}/invoice/file`, responseType: "blob" });
    return response.data;
}
export async function downloadAdminPaymentInvoice(id: string) {
    const response = await http.raw<Blob>({ method: "get", url: `/admin/payments/invoices/${encodeURIComponent(id)}/file`, responseType: "blob" });
    return response.data;
}
