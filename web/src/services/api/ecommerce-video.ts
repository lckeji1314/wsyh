import { compactApiParams, http } from "./request";
import type { EcommerceVideoDraft } from "./ecommerce";
import type { GenerationTask } from "./task-center";

export type EcommerceVideoInput = Omit<EcommerceVideoDraft, "modelSelection" | "count" | "skillRefs"> & {
    projectId?: string;
    modelSelection: { model: string; logicalModelId?: string; channelId?: string };
    skillRefs?: NonNullable<EcommerceVideoDraft["skillRefs"]>;
};

export type EcommerceVideoQuote = {
    targetSeconds: number;
    segmentCount: number;
    segments: Array<{ index: number; generateSeconds: number; keepSeconds: number }>;
    videoMicrocredits: number;
    textMicrocredits: number;
    totalMicrocredits: number;
    quoteSignature: string;
};

export type EcommerceVideoRun = {
    id: string;
    idempotencyKey: string;
    projectId: string;
    prompt: string;
    toolName?: string;
    modelSelection: EcommerceVideoInput["modelSelection"];
    input?: EcommerceVideoInput;
    status: "queued" | "running" | "completed" | "failed" | "stopped";
    stage: "planning" | "generating" | "extracting" | "rendering" | "completed";
    currentSegment: number;
    segmentCount: number;
    targetSeconds: number;
    error?: string;
    segments: Array<{ index: number; generateSeconds: number; keepSeconds: number; prompt?: string; taskId?: string; resourceId?: string; tailFrameResourceId?: string }>;
    taskId?: string;
    result?: GenerationTask;
    canRetry: boolean;
    createdAt: string;
    updatedAt: string;
};

export const quoteEcommerceVideo = (input: EcommerceVideoInput, signal?: AbortSignal) => http.post<{ quote: EcommerceVideoQuote }>("/ecommerce/video/quote", input, { signal });
export const createEcommerceVideoRun = (input: EcommerceVideoInput & { projectId: string; idempotencyKey: string; quoteSignature: string }) => http.post<{ run: EcommerceVideoRun }>("/ecommerce/video/runs", input);
export const listEcommerceVideoRuns = (projectId: string, before?: string, signal?: AbortSignal) => http.get<{ runs: EcommerceVideoRun[] }>("/ecommerce/video/runs", { params: compactApiParams({ projectId, before, limit: 100 }), signal });
export const retryEcommerceVideoRun = (id: string) => http.post<{ run: EcommerceVideoRun }>(`/ecommerce/video/runs/${encodeURIComponent(id)}/retry`, {});
export const stopEcommerceVideoRun = (id: string) => http.post<{ run: EcommerceVideoRun }>(`/ecommerce/video/runs/${encodeURIComponent(id)}/stop`, {});
