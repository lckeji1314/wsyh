import { http } from "./request";
import type { CreateTaskInput } from "./task-center";

export type EcommerceVideoQualityTarget = {
    resourceId: string;
    skuId?: string;
    taskId?: string;
    outputIndex?: number;
    roundId: string;
    projectRevision: number;
    policyVersion: string;
    script?: { goal?: string; shots: { goal?: string; description?: string; voiceover?: string }[] };
    request: CreateTaskInput;
};

export type EcommerceVideoQualityView = {
    reviewId?: string;
    taskId?: string;
    status: "idle" | "quoted" | "queued" | "running" | "succeeded" | "failed" | "cancelled" | "unavailable";
    quoteKey?: string;
    expiresAt?: string;
    amountMicrocredits?: number;
    estimated?: boolean;
    actualMicrocredits?: number;
    reviewedAt?: number;
    message?: string;
    reportText?: string;
};

export type VideoQualityQuote = EcommerceVideoQualityView & Required<Pick<EcommerceVideoQualityView, "reviewId" | "quoteKey" | "expiresAt" | "amountMicrocredits" | "estimated">> & { status: "quoted" };
export type VideoQualityAction = { action: "status" | "quote" } | { action: "submit"; quoteKey: string; maxChargeMicrocredits: number } | { action: "decision"; reviewId: string };

function amount(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
export function validVideoQualityQuote(view: EcommerceVideoQualityView): view is VideoQualityQuote {
    return view.status === "quoted" && !!view.reviewId?.trim() && !!view.quoteKey?.trim() && amount(view.amountMicrocredits) && typeof view.estimated === "boolean" && !!view.expiresAt && Number.isFinite(Date.parse(view.expiresAt));
}

export async function videoQualityRequest(projectId: string, target: EcommerceVideoQualityTarget, operation: VideoQualityAction, signal?: AbortSignal) {
    if (!projectId.trim() || target.request.projectId !== projectId || !target.resourceId.trim() || !Number.isSafeInteger(target.projectRevision) || target.projectRevision < 1 || !target.policyVersion.trim()) throw new Error("请先保存当前商品和成片");
    if (target.taskId ? !target.taskId.trim() || !amount(target.outputIndex) : target.outputIndex != null) throw new Error("成片版本不完整，请重新选择");
    if (operation.action === "submit" && (!operation.quoteKey.trim() || !amount(operation.maxChargeMicrocredits))) throw new Error("请重新核对成片检查报价");
    if (operation.action === "decision" && !operation.reviewId.trim()) throw new Error("缺少成片检查记录");
    const { action, ...body } = operation;
    const view = await http.post<EcommerceVideoQualityView>(`/ecommerce/projects/${encodeURIComponent(projectId)}/video-quality/${action}`, { ...target, ...body }, { signal });
    if (!view || !["idle", "quoted", "queued", "running", "succeeded", "failed", "cancelled", "unavailable"].includes(view.status)) throw new Error("检查回执不完整，请重新查询");
    if (view.status === "quoted" && !validVideoQualityQuote(view)) throw new Error("未取得有效的成片检查报价");
    if (["queued", "running", "succeeded", "failed", "cancelled"].includes(view.status) && (!view.reviewId?.trim() || !view.taskId?.trim())) throw new Error("检查记录缺少任务编号，请重新查询");
    if (view.actualMicrocredits != null && !amount(view.actualMicrocredits)) throw new Error("无法确认本次检查实扣，请核对账单");
    if (view.reviewedAt != null && !amount(view.reviewedAt)) throw new Error("复核时间无效，请重新读取检查记录");
    if (operation.action === "decision" && (view.reviewId !== operation.reviewId || view.status !== "succeeded" || !view.reviewedAt)) throw new Error("人工复核回执不匹配，请重新读取检查记录");
    return view;
}
