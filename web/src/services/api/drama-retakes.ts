import { http } from "./request";

export type RetakeDraft = {
    episodeId: string;
    segmentId: string;
    sourceResourceId: string;
    expectedRevision: number;
    fromMs: number;
    toMs: number;
    patchResourceId?: string;
    patchFromMs?: number;
    prompt?: string;
};

export type RetakeQuote = {
    sourceDurationMs: number;
    fromMs: number;
    toMs: number;
    sourceFps: number;
    outputFps: number;
    generateSeconds: number;
    patchFromMs: number;
    keepAudio: boolean;
    costMicrocredits: number;
    quoteRevision: string;
    model?: string;
    blocked?: string;
};

export type RetakeItem = {
    id: string;
    operationId: string;
    costMicrocredits: number;
    segmentId: string;
    sourceResourceId: string;
    revision: number;
    fromMs: number;
    toMs: number;
    status: "generating" | "rendering" | "ready" | "failed" | "adopted";
    resourceId?: string;
    error?: string;
    createdAt: string;
    patchResourceId?: string;
};

const base = (projectId: string) => `/dramas/${encodeURIComponent(projectId)}/retakes`;

export function listDramaRetakes(projectId: string, segmentId: string, signal?: AbortSignal) {
    return http.get<{ items: RetakeItem[] }>(base(projectId), { params: { segmentId }, signal });
}

export function estimateDramaRetake(projectId: string, draft: RetakeDraft, signal: AbortSignal) {
    return http.post<RetakeQuote>(`${base(projectId)}/estimate`, draft, { signal, timeout: 120_000 });
}

export function createDramaRetake(projectId: string, request: RetakeDraft & { operationId: string; quoteRevision: string; maxMicrocredits: number }) {
    return http.post<RetakeItem>(base(projectId), request, { timeout: 180_000 });
}

export function adoptDramaRetake(projectId: string, id: string, request: { expectedRevision: number; sourceResourceId: string; resourceId: string }) {
    return http.post<RetakeItem>(`${base(projectId)}/${encodeURIComponent(id)}/adopt`, request, { timeout: 300_000 });
}
