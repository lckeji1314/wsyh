import { http } from "./request";
import type { WorkbenchTaskIntent } from "./workbench";

export type CommerceBatchInputItem = {
    projectId: string;
    revision: number;
    imageId: string;
    layoutMode?: "precise";
    request: WorkbenchTaskIntent;
};

export type CommerceBatchQuote = {
    idempotencyKey: string;
    name: string;
    concurrency: number;
    sampleFirst: boolean;
    items: CommerceBatchInputItem[];
};

export type CommerceBatchItem = {
    id: string;
    projectId: string;
    imageId: string;
    projectName: string;
    imageName: string;
    skuId?: string;
    skuName?: string;
    language: string;
    groupId?: string;
    layoutMode?: "precise";
    status: "pending" | "queued" | "running" | "succeeded" | "failed" | "cancelled" | "blocked";
    taskId?: string;
    resourceId?: string;
    amountMicrocredits: number;
    isSample: boolean;
    message?: string;
};

export type CommerceBatchSummary = {
    id: string;
    name: string;
    status: "quoted" | "running" | "awaiting_approval" | "paused" | "completed" | "partial" | "failed" | "cancelling" | "cancelled";
    version: number;
    concurrency: number;
    sampleFirst: boolean;
    approved: boolean;
    amountMicrocredits: number;
    usedMicrocredits: number;
    message?: string;
    createdAt: string;
    updatedAt: string;
};
export type CommerceBatch = CommerceBatchSummary & { items: CommerceBatchItem[] };
export type CommerceBatchAction = "start" | "approve" | "pause" | "resume" | "cancel" | "retry_failed" | "requote";

const base = "/ecommerce/batches";

export async function listCommerceBatches(signal?: AbortSignal) {
    const { batches } = await http.get<{ batches: CommerceBatchSummary[] | null }>(base, { signal });
    return batches ?? [];
}

function readBatch(data: { batch: CommerceBatch }, id?: string) {
    const batch = data?.batch;
    if (!batch?.id?.trim() || (id && id !== batch.id) || !Number.isSafeInteger(batch.version) || batch.version < 1 || !Array.isArray(batch.items) || !batch.items.length) {
        throw new Error("批次回执不完整，请刷新批次记录后核对");
    }
    return batch;
}

export async function getCommerceBatch(id: string, signal?: AbortSignal) {
    if (!id?.trim()) throw new Error("请选择要查看的批次");
    return readBatch(await http.get<{ batch: CommerceBatch }>(base + "/" + encodeURIComponent(id), { signal }), id);
}

export async function quoteCommerceBatch(input: CommerceBatchQuote) {
    if (
        !input.idempotencyKey?.trim() ||
        !input.items.length ||
        input.items.some((item) => !item.projectId?.trim() || !item.imageId?.trim() || !Number.isSafeInteger(item.revision) || item.revision < 1 || item.request.ecommerceProjectId !== item.projectId)
    )
        throw new Error("核价前请核对项目、图位和保存版本");
    const batch = readBatch(await http.post<{ batch: CommerceBatch }>(base + "/quote", input, { timeout: 180000 }));
    if (
        batch.items.length !== input.items.length ||
        batch.sampleFirst !== input.sampleFirst ||
        batch.concurrency !== input.concurrency ||
        batch.items.some((item, index) => item.projectId !== input.items[index].projectId || item.imageId !== input.items[index].imageId || item.layoutMode !== input.items[index].layoutMode)
    ) {
        throw new Error("报价与提交的商品清单不符，请在批次记录中核对");
    }
    return batch;
}

// Quote approval always carries the exact revision and cap shown before the user confirmed.
export async function controlCommerceBatch(batch: CommerceBatch, action: CommerceBatchAction) {
    if (!batch.id?.trim() || !Number.isSafeInteger(batch.version) || batch.version < 1) throw new Error("批次或操作版本不完整，请刷新重试");
    const needsBudget = action === "start" || action === "approve" || action === "retry_failed";
    if (needsBudget && (!Number.isSafeInteger(batch.amountMicrocredits) || batch.amountMicrocredits < 0)) {
        throw new Error("报价不完整，请重新核价");
    }
    const response = await http.post<{ batch: CommerceBatch }>(
        base + "/" + encodeURIComponent(batch.id) + "/control",
        {
            version: batch.version,
            action,
            ...(needsBudget ? { maxChargeMicrocredits: batch.amountMicrocredits } : {}),
        },
        { timeout: 180000 },
    );
    return readBatch(response, batch.id);
}
