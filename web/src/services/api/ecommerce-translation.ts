import { http } from "./request";

export type TranslationLine = {
    original: string;
    location: string;
    locked: boolean;
};

export type TranslationOrder = {
    operationId: string;
    taskId?: string;
    state: "submitted" | "failed" | "succeeded";
    error?: string;
    local?: boolean;
};

export type TranslationTarget = {
    language: string;
    texts?: string[];
    translate?: TranslationOrder;
    render?: TranslationOrder;
    resultResourceId?: string;
    approved?: boolean;
    useModel?: boolean;
};

export type TranslationImage = {
    resourceId: string;
    name: string;
    projectId?: string;
    deliverableId?: string;
    width?: number;
    height?: number;
    recognized?: boolean;
    lines?: TranslationLine[];
    detect?: TranslationOrder;
    targets?: TranslationTarget[];
};

export type TranslationInput = {
    name: string;
    languages: string[];
    sourceLanguage: string;
    images: TranslationImage[];
};

export type TranslationSummary = {
    id: string;
    revision: number;
    name: string;
    createdAt: string;
    updatedAt: string;
};

export type TranslationBatch = TranslationInput & TranslationSummary;

const path = "/ecommerce/translations";

export async function listTranslationBatches(signal: AbortSignal) {
    const { batches } = await http.get<{ batches: TranslationSummary[] }>(path, { signal });
    return batches;
}

function batchPath(id: string) {
    if (!id.trim()) throw new Error("请选择翻译批次");
    return path + "/" + encodeURIComponent(id);
}

export async function getTranslationBatch(id: string, signal: AbortSignal) {
    const { batch } = await http.get<{ batch: TranslationBatch }>(batchPath(id), { signal });
    return batch;
}

export async function deleteTranslationBatch(batch: TranslationBatch, signal: AbortSignal) {
    const result = await http.delete<{ deleted: boolean }>(batchPath(batch.id), { params: { revision: batch.revision }, signal });
    if (result?.deleted !== true) throw new Error("未确认移除翻译记录，请刷新后核对");
}

export async function createTranslationBatch(input: TranslationInput, idempotencyKey: string, signal: AbortSignal) {
    const { batch } = await http.post<{ batch: TranslationBatch }>(path, { ...input, idempotencyKey }, { signal });
    return batch;
}

export async function saveTranslationBatch(input: TranslationBatch, signal: AbortSignal) {
    const { name, revision, images, languages, sourceLanguage } = input;
    const { batch } = await http.put<{ batch: TranslationBatch }>(batchPath(input.id), { name, revision, images, languages, sourceLanguage }, { signal });
    return batch;
}
