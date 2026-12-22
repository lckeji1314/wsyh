import { http } from "@/services/api/request";

export type DramaArrangeEdit = { kind: "split"; shotId: string; newId: string; atMs: number; dialogueAt: number; actionAt: number } | { kind: "merge"; shotId: string; otherId: string };

export type DramaArrangeRequest = {
    revision: number;
    edits: DramaArrangeEdit[];
    segments: { sourceId: string; shotIds: string[] }[];
    confirmation?: string;
};

export type DramaArrangement = {
    applied: boolean;
    shotIds?: string[];
    confirmation: string;
    shotCount: number;
    retired: number;
    warnings: string[];
    segments: {
        index: number;
        durationMs: number;
        maxSeconds: number;
        capacity: number;
        references: number;
        changed: boolean;
        tailChanged: boolean;
        manual: boolean;
        hasVideo: boolean;
    }[];
};

export function arrangeDramaShots(projectId: string, episodeId: string, request: DramaArrangeRequest) {
    return http.post<DramaArrangement>(`/dramas/${encodeURIComponent(projectId)}/episodes/${encodeURIComponent(episodeId)}/arrange`, request);
}
