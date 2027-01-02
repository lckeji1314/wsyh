import { compactApiParams, http } from "@/services/api/request";

export type DramaQualityDecision = "accept" | "retake";
export type DramaQualityIssue = {
    code: string;
    severity: "warning" | "error";
    message: string;
    startMs: number;
    endMs: number;
    evidenceMs: number[];
    suggestion: string;
};

export type DramaQualityReport = {
    id: string;
    episodeId: string;
    segmentId: string;
    segmentIndex: number;
    revision: number;
    resourceId: string;
    contentDurationMs: number;
    ruleVersion: string;
    status: "passed" | "warning" | "failed" | "unavailable";
    issues: DramaQualityIssue[];
    decision: "" | DramaQualityDecision;
    note: string;
    reviewVersion: number;
    createdAt: string;
};

const qualityPath = (projectId: string) => `/dramas/${encodeURIComponent(projectId)}/quality-issues`;

export function listDramaQualityReports(projectId: string, episodeId: string, offset: number, limit: number, signal: AbortSignal) {
    return http.get<{ items: DramaQualityReport[]; total: number }>(qualityPath(projectId), {
        params: compactApiParams({ episodeId, offset, limit }),
        signal,
    });
}

/** 只申请对现有媒体做服务端检测，不重试生成任务。 */
export function scanDramaQuality(projectId: string, episodeId: string, revision: number, signal: AbortSignal) {
    return http.post<{ started: number; remaining: number }>(`${qualityPath(projectId)}/scan`, { episodeId, revision }, { signal });
}

/** 每份意见仅适用于审片人看到的资源、规则、剧情段修订和历史结论版本。 */
export function saveDramaQualityReview(projectId: string, report: DramaQualityReport, decision: DramaQualityDecision, note: string, signal: AbortSignal) {
    const { id, revision, resourceId, ruleVersion, reviewVersion } = report;
    return http.post<DramaQualityReport>(`${qualityPath(projectId)}/${encodeURIComponent(id)}/review`, { revision, resourceId, ruleVersion, reviewVersion, decision, note: note.trim() }, { signal });
}
