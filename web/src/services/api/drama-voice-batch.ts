import { compactApiParams, http } from "./request";
import type { CreateTaskInput } from "./task-center";

export type VoiceBatchSource = {
    operationId: string;
    lineId: string;
    shotId: string;
    signature: string;
    text: string;
    model: string;
    startMs: number;
};

export type VoiceBatchInput = {
    operationId: string;
    episodeId: string;
    expectedRevision: number;
    lines: (VoiceBatchSource & { task: CreateTaskInput })[];
};

export type VoiceBatchQuote = {
    quoteRevision: string;
    totalMicrocredits: number;
    lines: { operationId: string; amountMicrocredits: number }[];
};

export type VoiceBatchLine = VoiceBatchSource & {
    batchId: string;
    status: "pending" | "queued" | "running" | "succeeded" | "failed" | "cancelled";
    taskId?: string;
    resourceId?: string;
    durationMs?: number;
    error?: string;
    adopted: boolean;
    stale: boolean;
    amountMicrocredits: number;
};

type VoiceBatchResult = { lines: VoiceBatchLine[] };
const base = (projectId: string) => `/dramas/${encodeURIComponent(projectId)}/voice-batches`;

export function listVoiceBatches(projectId: string, episodeId: string, signal: AbortSignal) {
    return http.get<VoiceBatchResult>(base(projectId), { params: compactApiParams({ episodeId }), signal });
}

export function estimateVoiceBatch(projectId: string, input: VoiceBatchInput, signal: AbortSignal) {
    return http.post<VoiceBatchQuote>(base(projectId) + "/estimate", input, { signal });
}

export function submitVoiceBatch(projectId: string, input: VoiceBatchInput, quote: VoiceBatchQuote, signal: AbortSignal) {
    return http.post<VoiceBatchResult>(base(projectId), { ...input, quoteRevision: quote.quoteRevision, maxMicrocredits: quote.totalMicrocredits }, { signal });
}

export function cancelVoiceBatch(projectId: string, batchId: string, signal: AbortSignal) {
    return http.post<VoiceBatchResult>(base(projectId) + "/" + encodeURIComponent(batchId) + "/cancel", {}, { signal });
}

export function adoptVoiceBatchLine(projectId: string, batchId: string, input: { operationId: string; expectedRevision: number; adopted: boolean; previousOperationId: string }, signal: AbortSignal) {
    return http.post<VoiceBatchResult>(base(projectId) + "/" + encodeURIComponent(batchId) + "/adopt", input, { signal });
}
