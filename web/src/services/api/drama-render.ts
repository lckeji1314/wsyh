import { http } from "./request";

export type DramaRenderAction = "start" | "enable" | "disable" | "cancel" | "adopt";

export interface DramaRenderState {
    revision: number;
    auto: boolean;
    status: "idle" | "queued" | "running" | "failed" | "succeeded" | "stale" | "cancelled";
    taskId?: string;
    resourceId?: string;
    progress?: number;
    reason?: string;
    ready: boolean;
    subtitleSrt?: string;
    snapshot: string;
    voiceCount: number;
}

function endpoint(projectId: string, episodeId: string) {
    return `/dramas/${encodeURIComponent(projectId)}/episodes/${encodeURIComponent(episodeId)}/render`;
}

export function getDramaRender(projectId: string, episodeId: string, signal: AbortSignal) {
    return http.get<DramaRenderState>(endpoint(projectId, episodeId), { signal });
}

export function updateDramaRender(projectId: string, episodeId: string, input: { action: DramaRenderAction; expectedRevision: number; snapshot: string; operationId: string }, signal: AbortSignal) {
    return http.post<DramaRenderState>(endpoint(projectId, episodeId), input, { signal });
}
