import { compactApiParams, http } from "@/services/api/request";

export type DramaPreflightIssue = {
    code: string;
    shotId: string;
    factIds?: string[];
    openingOnly?: boolean;
    message: string;
    evidence: string;
    suggestion: string;
    blocking: boolean;
    waivable: boolean;
    waived: boolean;
    reason: string;
};

export type DramaSegmentPreflight = {
    segmentId: string;
    index: number;
    revision: number;
    status: "ready" | "blocked" | "warning" | "waiting";
    wait: string;
    issues: DramaPreflightIssue[];
    fingerprint: string;
};

export type DramaPreflightReview = Pick<DramaSegmentPreflight, "segmentId" | "fingerprint"> &
    Pick<DramaPreflightIssue, "code" | "shotId" | "reason"> & {
        episodeId: string;
        waive: boolean;
    };

export type DramaDependency = {
    kind: "image" | "audio" | "first_frame" | "shot" | "asset" | "fact";
    castId: string;
    factId?: string;
    resourceId: string;
    shotId: string;
    label: string;
    revision: number;
};

export type DramaDependencySnapshot = {
    taskId: string;
    revision: number;
    fingerprint: string;
    createdAt: string;
    dependencies: DramaDependency[];
};

const base = (projectId: string) => `/dramas/${encodeURIComponent(projectId)}`;

export function checkDramaPreflight(projectId: string, input: { episodeId: string; segmentId?: string }, signal?: AbortSignal) {
    return http.post<{ segments: DramaSegmentPreflight[] }>(`${base(projectId)}/preflight`, input, { signal });
}

export function reviewDramaPreflight(projectId: string, input: DramaPreflightReview) {
    return http.post<{ segments: DramaSegmentPreflight[] }>(`${base(projectId)}/preflight/review`, input);
}

export function getDramaDependencies(projectId: string, episodeId: string, segmentId: string, signal?: AbortSignal) {
    return http.get<{ snapshots: DramaDependencySnapshot[] }>(`${base(projectId)}/dependencies`, { params: compactApiParams({ episodeId, segmentId }), signal });
}
