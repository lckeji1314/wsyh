import { http } from "./request";
import type { NarrationCue, NarrationMarker } from "@/lib/digital-human/narration-cues";
import type { AiConfig } from "@/stores/use-config-store";

export type VideoSeriesSource = "digital-human" | "ecommerce";
export type VideoSeriesMode = "smart" | "continuous" | "independent";
export type VideoSeriesReference = { resourceId: string; kind: "image" | "video" | "audio"; role?: string };
export type VideoSeriesPerformance = { format: "act" | "silent" | "speak" | "drive"; prompt: string };
export type VideoSeriesNarration = {
    resourceId: string;
    fingerprint: string;
    sampleRate: number;
    totalSamples: number;
    boundaries: number[];
    mode: "reference" | "overlay";
    consent: boolean;
    validUntil?: string;
    cues?: NarrationCue[];
    markers?: NarrationMarker[];
    binding?: string;
};
export type VideoSeriesPart = { prompt: string; seconds: number; useMs: number; link: boolean; autoLinkPrompt?: boolean; generateAudio?: boolean; references?: VideoSeriesReference[] };
export type VideoSeriesPlan = {
    source: VideoSeriesSource;
    projectId?: string;
    title: string;
    mode: VideoSeriesMode;
    model: string;
    channelId?: string;
    logicalModelId?: string;
    ratio: string;
    resolution?: string;
    generateAudio?: boolean;
    personaId?: string;
    personaVersion?: number;
    performance?: VideoSeriesPerformance;
    narration?: VideoSeriesNarration;
    totalSeconds: number;
    baseResourceId?: string;
    merge: boolean;
    parts: VideoSeriesPart[];
};
export type VideoSeriesView = {
    id: string;
    version: number;
    status: "quoted" | "running" | "paused" | "failed" | "done" | "cancelling" | "cancelled";
    plan: VideoSeriesPlan;
    state: {
        parts: { status: "waiting" | "running" | "failed" | "done"; amountMicrocredits: number; taskId?: string; resourceId?: string; tailResourceId?: string }[];
        durationLimitMs?: number;
        batchEnds?: number[];
        budgetMicrocredits?: number;
        consentWithdrawn?: boolean;
        outputResourceId?: string;
        mergeTaskId?: string;
        stage: string;
        error?: string;
        amountMicrocredits: number;
    };
    updatedAt: string;
};

// 页面只在内存中传递创作上下文。提交前只挑出计划所需的公开字段。
export type VideoSeriesSeed = {
    source: VideoSeriesSource;
    projectId?: string;
    config: AiConfig;
    model: string; // 完整的已选模型标识
    ratio: string;
    resolution?: string;
    generateAudio?: boolean;
    personaId?: string;
    personaVersion?: number;
    performance?: VideoSeriesPerformance;
    title: string;
    baseResourceId?: string;
    baseDurationMs?: number;
    prefix?: string;
    blocks: { text: string; seconds?: number; references?: VideoSeriesReference[]; cut?: boolean; generateAudio?: boolean }[];
    spoken?: boolean;
    totalSeconds?: number;
};

const root = "/video-series";
export function listVideoSeries(source: VideoSeriesSource, projectId?: string, signal?: AbortSignal, page = 1) {
    return http.get<VideoSeriesView[]>(root, { params: { source, projectId, page }, signal });
}
export function getVideoSeries(id: string, signal?: AbortSignal) {
    return http.get<VideoSeriesView>(root + "/" + encodeURIComponent(id), { signal });
}
export function quoteVideoSeries(plan: VideoSeriesPlan, signal?: AbortSignal) {
    return http.post<VideoSeriesView>(root + "/quote", plan, { signal });
}
export function controlVideoSeries(item: VideoSeriesView, action: "start" | "pause" | "requote" | "cancel" | "revoke", signal?: AbortSignal) {
    return http.post<VideoSeriesView>(root + "/" + encodeURIComponent(item.id) + "/" + action, { version: item.version }, { signal });
}
export function quoteNarrationRetake(item: VideoSeriesView, partIndex: number, signal?: AbortSignal) {
    return http.post<VideoSeriesView>(root + "/" + encodeURIComponent(item.id) + "/retake", { version: item.version, partIndex }, { signal });
}
