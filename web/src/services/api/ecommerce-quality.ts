import { http } from "./request";

export type QualityMode = "standard" | "deep";
export type QualityVerdict = "pass" | "risk" | "mismatch" | "unknown";
export type QualityDecision = "approved" | "rejected" | "pending";
export type QualityTarget = {
    roundId: string;
    imageId: string;
    taskId: string;
    outputIndex: number;
    deliverableId?: string;
    selectionRevision?: number;
    sourceResourceId?: string;
    mode: QualityMode;
};

export type QualityInput = { resourceId: string; role: string; label: string };
// input is one-based. Rectangle coordinates are normalized against the original image.
export type QualityEvidenceItem = { input: number; box?: number[]; description: string };
export type QualityCheck = { code: string; verdict: QualityVerdict; description: string; evidence: QualityEvidenceItem[] };
export type QualityReport = { verdict: QualityVerdict; summary: string; checks: QualityCheck[] };
export type QualityView = {
    reviewId?: string;
    taskId?: string;
    status: "idle" | "quoted" | "queued" | "running" | "succeeded" | "failed" | "cancelled" | "unavailable";
    message?: string;
    quoteKey?: string;
    amountMicrocredits?: number;
    estimated?: boolean;
    expiresAt?: string;
    actualMicrocredits?: number;
    elapsedMs?: number;
    model?: string;
    inputs?: QualityInput[];
    report?: QualityReport;
    decisionRevision?: number;
    decision?: QualityDecision;
    note?: string;
};

type QualityRequest = { action: "quote" | "status" } | { action: "submit"; quoteKey: string } | { action: "decision"; reviewId: string; expectedDecisionRevision: number; decision: QualityDecision; note?: string };

export async function requestCommerceQuality(projectId: string, target: QualityTarget, request: QualityRequest, signal?: AbortSignal) {
    if (!projectId.trim() || !target.taskId.trim() || !target.imageId.trim() || !Number.isSafeInteger(target.outputIndex) || target.outputIndex < 0) throw new Error("请先保存项目和对应的作品版本");
    if (request.action === "submit" && !request.quoteKey.trim()) throw new Error("请重新获取检查报价");
    if (target.selectionRevision !== undefined && (!Number.isSafeInteger(target.selectionRevision) || target.selectionRevision < 0)) throw new Error("请重新核对采用的成品版本");
    if (request.action === "decision" && (!request.reviewId.trim() || !Number.isSafeInteger(request.expectedDecisionRevision) || request.expectedDecisionRevision < 0)) throw new Error("请先读取检查报告");
    const { action, ...extra } = request;
    const view = await http.post<QualityView>(`/ecommerce/projects/${encodeURIComponent(projectId)}/quality/${action}`, { ...target, ...extra }, { signal });
    if (!view || !["idle", "quoted", "queued", "running", "succeeded", "failed", "cancelled", "unavailable"].includes(view.status)) throw new Error("检查回执不完整，请重新查询进度");
    if (view.reviewId && (view.decisionRevision == null || !Number.isSafeInteger(view.decisionRevision) || view.decisionRevision < 0)) throw new Error("未收到有效的决定版本，请重新读取");
    if (
        request.action === "decision" &&
        (view.reviewId !== request.reviewId ||
            view.decision !== request.decision ||
            (view.note ?? "") !== (request.note ?? "").trim() ||
            (view.decisionRevision !== request.expectedDecisionRevision && view.decisionRevision !== request.expectedDecisionRevision + 1))
    )
        throw new Error("人工确认回执与本版本不符，请重新读取");
    if (view.inputs != null && (!Array.isArray(view.inputs) || view.inputs.some((input) => !input || typeof input.resourceId !== "string" || !input.resourceId.trim() || typeof input.role !== "string" || typeof input.label !== "string")))
        throw new Error("检查图片记录有误，请重新读取");
    if (view.status === "quoted" && (!view.quoteKey?.trim() || typeof view.estimated !== "boolean" || !view.expiresAt || !Number.isFinite(Date.parse(view.expiresAt)) || !Number.isSafeInteger(view.amountMicrocredits) || view.amountMicrocredits! < 0))
        throw new Error("未取得有效报价，请重新核价");
    if (view.status === "succeeded" && (!view.reviewId?.trim() || !Array.isArray(view.report?.checks) || typeof view.report?.summary !== "string" || !Array.isArray(view.inputs))) throw new Error("检查报告缺少版本或证据，请重新读取");
    return view;
}
