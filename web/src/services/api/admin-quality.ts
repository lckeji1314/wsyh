import { compactApiParams, http } from "@/services/api/request";

export type QualitySource = "drama" | "ecommerce" | "remake" | "task";
export type QualitySeverity = "warning" | "error";
export type QualityStatus = "open" | "acknowledged" | "fixing" | "verifying" | "resolved" | "dismissed";
export type QualityFixAction = "prompt_template" | "style_profile" | "skill_version" | "model_route" | "retake" | "manual";

export type AdminQualityIssue = {
    id: string;
    source: QualitySource;
    userId: string;
    projectId: string;
    refType: string;
    refId: string;
    evidenceRef?: { id: string };
    code: string;
    severity: QualitySeverity;
    status: QualityStatus;
    safeSummary: string;
    occurrences: number;
    revision: number;
    fixAction?: QualityFixAction;
    fixNote?: string;
    fixRefId?: string;
    createdAt: string;
    updatedAt: string;
    lastSeenAt: string;
    acknowledgedBy?: string;
    acknowledgedAt?: string;
    fixedBy?: string;
    fixedAt?: string;
    verifyingBy?: string;
    verifyingAt?: string;
    resolvedAt?: string;
    dismissedBy?: string;
    dismissedAt?: string;
};

type QualityFilters = {
    source?: QualitySource;
    severity?: QualitySeverity;
    status?: QualityStatus;
    projectId?: string;
    code?: string;
};

export type AdminQualityCommand = { action: "ack" | "verify" } | { action: "fix"; fixAction: QualityFixAction; fixNote: string; fixRefId?: string } | { action: "dismiss"; fixNote: string };

type QualityList = { items: AdminQualityIssue[]; page: number; pageSize: number; total: number };
type QualitySummary = Record<QualityStatus | "total", number>;
const qualityIssues = "/admin/quality-issues";

function qualityIssuePath(id: string) {
    if (!/^[A-Za-z0-9_.:-]{1,36}$/.test(id) || id === "." || id === ".." || id === "summary") throw new Error("问题单标识无效，请从列表重新打开。");
    return `${qualityIssues}/${encodeURIComponent(id)}`;
}

export function listAdminQualityIssues(params: QualityFilters & { page: number; pageSize: number }, signal?: AbortSignal) {
    return http.get<QualityList>(qualityIssues, { params: compactApiParams(params), signal });
}

export function getAdminQualitySummary(params: QualityFilters, signal?: AbortSignal) {
    return http.get<QualitySummary>(`${qualityIssues}/summary`, { params: compactApiParams(params), signal });
}

export function getAdminQualityIssue(id: string, signal?: AbortSignal) {
    return http.get<{ issue: AdminQualityIssue }>(qualityIssuePath(id), { signal });
}

export function updateAdminQualityIssue(issue: Pick<AdminQualityIssue, "id" | "revision">, command: AdminQualityCommand) {
    const { action, ...params } = command;
    return http.post<{ issue: AdminQualityIssue }>(`${qualityIssuePath(issue.id)}/${action}`, { ...params, revision: issue.revision });
}
