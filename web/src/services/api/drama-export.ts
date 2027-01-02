import { http } from "./request";

export const MAX_DRAMA_MANIFEST_BYTES = 20 << 20;

export type AssetPackageOptions = { episodeIds: string[]; media: boolean; prompts: boolean };
export type AssetPackagePreview = {
    revision: string;
    mediaBytes: number;
    manifestBytes: number;
    totalSegments: number;
    availableSegments: number;
    missingCount: number;
    staleCount: number;
    issues: Array<{ kind: "missing" | "stale"; label: string; reason: string }>;
};

export function previewDramaAssetPackage(projectId: string, options: AssetPackageOptions, signal: AbortSignal) {
    return http.post<AssetPackagePreview>(`/dramas/${encodeURIComponent(projectId)}/asset-package/preview`, options, { signal });
}

export type JianyingDraftOptions = { draftRoot: string; captions: boolean };
export type JianyingDraftPreview = {
    draftRoot: string;
    revision: string;
    totalSegments: number;
    availableSegments: number;
    missingSegments: number;
    staleSegments: number;
    durationMs: number;
    mediaBytes: number;
    captionCount: number;
    segments: Array<{ index: number; title: string; included: boolean; stale: boolean; reason?: string; durationMs: number; durationEstimated: boolean }>;
    warnings: string[];
};

export function previewDramaJianyingDraft(projectId: string, episodeId: string, options: JianyingDraftOptions, signal?: AbortSignal) {
    return http.post<JianyingDraftPreview>(`/dramas/${encodeURIComponent(projectId)}/episodes/${encodeURIComponent(episodeId)}/jianying-draft/preview`, options, { signal });
}
