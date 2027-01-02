import { http } from "./request";
import { automaticCommerceDraft, type EcommerceDraft, type EcommerceProject } from "./ecommerce";
import type { ApprovedBatchPlanningRequest } from "./ecommerce-batch-planning";
import type { QualityTarget } from "./ecommerce-quality";
import { withQueueReceipt } from "@/services/ecommerce-queue-receipt";

export type CommerceQueueKind = "quality" | "planning";
export type CommerceQueueAction = "pause" | "resume" | "cancel" | "requote" | "approve_remaining" | "retry_failed";
export type CommerceQueueSummary = {
    id: string;
    kind: CommerceQueueKind;
    version: number;
    name: string;
    status: "running" | "quoted" | "paused" | "partial" | "failed" | "cancelled" | "cancelling" | "completed";
    message?: string;
    maxChargeMicrocredits: number;
    usedMicrocredits: number;
    expiresAt: string;
    createdAt: string;
    updatedAt: string;
};
export type CommerceQueueItem = {
    id: string;
    projectId: string;
    projectName: string;
    sourceProjectId?: string;
    sourceRevision?: number;
    revision: number;
    taskId?: string;
    reviewId?: string;
    imageId?: string;
    roundId?: string;
    sourceTaskId?: string;
    outputIndex?: number;
    deliverableId?: string;
    mode?: QualityTarget["mode"];
    status: "queued" | "running" | "pending" | "succeeded" | "failed" | "blocked" | "cancelled";
    amountMicrocredits: number;
    message?: string;
};
export type CommerceQueue = CommerceQueueSummary & { items: CommerceQueueItem[] };
export type QueuePlanningInput = { planning: ApprovedBatchPlanningRequest; planningSignature: string };
export type QueueQualityInput = { quality: QualityTarget & { projectId: string; quoteKey: string } };
export type CommerceQueueInput = { idempotencyKey: string; name: string; maxChargeMicrocredits: number } & ({ kind: "quality"; items: QueueQualityInput[] } | { kind: "planning"; items: QueuePlanningInput[] });
export type PlanningTarget = {
    project: EcommerceProject;
    operation: string;
    taskId?: string;
    queueId?: string;
};

const base = "/ecommerce/queues";
const validAmount = (n: number) => Number.isSafeInteger(n) && n >= 0;
const validRevision = (n: number) => Number.isSafeInteger(n) && n > 0;
const statuses: CommerceQueueSummary["status"][] = ["running", "quoted", "paused", "partial", "failed", "cancelled", "cancelling", "completed"];
const itemStatuses: CommerceQueueItem["status"][] = ["queued", "running", "pending", "succeeded", "failed", "blocked", "cancelled"];

function validSummary(queue: CommerceQueueSummary) {
    return (
        queue?.id?.trim() &&
        validRevision(queue.version) &&
        (queue.kind === "planning" || queue.kind === "quality") &&
        statuses.includes(queue.status) &&
        validAmount(queue.maxChargeMicrocredits) &&
        validAmount(queue.usedMicrocredits) &&
        queue.usedMicrocredits <= queue.maxChargeMicrocredits &&
        Number.isFinite(Date.parse(queue.expiresAt))
    );
}

function readQueue(data: { queue: CommerceQueue }, id?: string, kind?: CommerceQueueKind) {
    const queue = data?.queue;
    if (
        !validSummary(queue) ||
        (id && id !== queue.id) ||
        (kind && kind !== queue.kind) ||
        !Array.isArray(queue.items) ||
        !queue.items.length ||
        queue.items.some((item) => !item?.id?.trim() || !item.projectId?.trim() || !validRevision(item.revision) || !itemStatuses.includes(item.status) || !validAmount(item.amountMicrocredits)) ||
        new Set(queue.items.map((item) => item.id)).size !== queue.items.length
    ) {
        throw new Error("队列回执不完整或版本不匹配，请重新读取队列记录");
    }
    return queue;
}

export async function claimPlanningTarget(sourceProjectId: string, sourceRevision: number, draft: EcommerceDraft, signal?: AbortSignal) {
    if (!sourceProjectId.trim() || !validRevision(sourceRevision)) throw new Error("缺少商品来源或保存版本");
    const result = await http.post<PlanningTarget>(base + "/planning-target", { sourceProjectId, sourceRevision, draft: automaticCommerceDraft(draft) }, { signal });
    if (!result?.operation?.trim() || !result.project?.id?.trim() || result.project.id === sourceProjectId || !validRevision(result.project.revision)) {
        throw new Error("策划目标回执不匹配，请先核对商品项目");
    }
    return result;
}

export async function listCommerceQueues(kind?: CommerceQueueKind, signal?: AbortSignal) {
    const data = await http.get<{ queues: CommerceQueueSummary[] | null }>(base, { params: kind ? { kind } : undefined, signal });
    if (data.queues === null) return [];
    if (!Array.isArray(data.queues) || data.queues.some((queue) => !validSummary(queue) || (kind && queue.kind !== kind))) throw new Error("队列记录不完整，请刷新重试");
    return data.queues;
}

export async function getCommerceQueue(id: string, kind: CommerceQueueKind, signal?: AbortSignal) {
    if (!id.trim()) throw new Error("请选择队列");
    return readQueue(await http.get<{ queue: CommerceQueue }>(base + "/" + encodeURIComponent(id), { signal }), id, kind);
}

const qualitySlot = (target: Pick<QualityTarget, "imageId" | "roundId" | "outputIndex" | "deliverableId" | "mode">, projectId: string, taskId: string) =>
    JSON.stringify([projectId, target.roundId || "", target.imageId, taskId, target.outputIndex, target.deliverableId || "", target.mode]);

export async function createCommerceQueue(input: CommerceQueueInput, signal?: AbortSignal) {
    if ((input.kind !== "quality" && input.kind !== "planning") || !input.idempotencyKey.trim() || !input.name.trim() || !validAmount(input.maxChargeMicrocredits) || !input.items.length || input.items.length > (input.kind === "planning" ? 100 : 500))
        throw new Error("请核对授权的队列、数量与费用上限");
    if (new Blob([JSON.stringify(input)]).size > 16 * 1024 * 1024) throw new Error("队列清单超过 16 MB，请减少商品数量后重新核价");
    const expected = new Set<string>();
    const identity: string[] = [];
    if (input.kind === "planning") {
        let sum = 0;
        for (const { planning, planningSignature } of input.items) {
            const id = planning.request.projectId;
            if (!id?.trim() || !validRevision(planning.projectRevision) || !planning.idempotencyKey?.trim() || !planning.quoteKey?.trim() || !validAmount(planning.maxChargeMicrocredits) || !planningSignature.trim())
                throw new Error("策划报价或保存快照缺失，请重新核价");
            sum += planning.maxChargeMicrocredits;
            expected.add(id);
            identity.push(JSON.stringify([id, planning.projectRevision, planning.idempotencyKey, planning.quoteKey]));
        }
        if (sum !== input.maxChargeMicrocredits) throw new Error("策划清单的金额与授权上限不一致，请重新核价");
    } else {
        for (const { quality } of input.items) {
            if (!quality.projectId?.trim() || !quality.imageId?.trim() || !quality.taskId?.trim() || !quality.quoteKey?.trim() || !validAmount(quality.outputIndex)) throw new Error("检查报价或作品版本缺失，请重新核价");
            const slot = qualitySlot(quality, quality.projectId, quality.taskId);
            expected.add(slot);
            identity.push(JSON.stringify([slot, quality.quoteKey]));
        }
    }
    if (expected.size !== input.items.length) throw new Error("队列中有重复项目，请调整选择");
    return withQueueReceipt([input.kind, input.maxChargeMicrocredits, identity.sort()], input.idempotencyKey, signal, async (idempotencyKey) => {
        const queue = readQueue(await http.post<{ queue: CommerceQueue }>(base, { ...input, idempotencyKey }, { signal, timeout: 180000 }), undefined, input.kind);
        if (
            queue.maxChargeMicrocredits !== input.maxChargeMicrocredits ||
            queue.items.length !== expected.size ||
            queue.items.some((row) => {
                const slot =
                    queue.kind === "planning"
                        ? row.projectId
                        : qualitySlot({ imageId: row.imageId || "", roundId: row.roundId || "", mode: row.mode!, outputIndex: row.outputIndex ?? 0, deliverableId: row.deliverableId }, row.projectId, row.sourceTaskId || "");
                return !expected.delete(slot);
            })
        )
            throw new Error("队列回执与确认的商品或预算不一致，请在队列记录中核对");
        return queue;
    });
}

export async function controlCommerceQueue(queue: CommerceQueue, action: CommerceQueueAction, signal?: AbortSignal) {
    if (!validSummary(queue) || (action === "approve_remaining" && queue.status !== "quoted")) throw new Error("请核对队列版本和待确认报价");
    const result = await http.post<{ queue: CommerceQueue }>(
        base + "/" + encodeURIComponent(queue.id) + "/control",
        {
            action,
            version: queue.version,
            ...(action === "approve_remaining" ? { maxChargeMicrocredits: queue.maxChargeMicrocredits } : {}),
        },
        { signal, timeout: 180000 },
    );
    const next = readQueue(result, action === "retry_failed" ? undefined : queue.id, queue.kind);
    if (action === "retry_failed" && next.id === queue.id) throw new Error("重做报价回执异常，请在队列记录中核对");
    return next;
}
