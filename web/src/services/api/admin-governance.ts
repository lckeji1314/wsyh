import { compactApiParams, http } from "@/services/api/request";

/** 技能更新候选的文件变更摘要；列表只带前若干条路径，数量为完整统计。 */
export type AdminSkillUpdateSummary = {
    added?: string[];
    modified?: string[];
    removed?: string[];
    addedCount: number;
    modifiedCount: number;
    removedCount: number;
    note?: string;
};

export type AdminSkillUpdateItem = {
    id: string;
    skillId: string;
    skillName: string;
    source: string;
    sourceLabel: string;
    currentVersionId?: string;
    currentContentHash?: string;
    candidateVersionId?: string;
    candidateVersionLabel: string;
    candidateContentHash: string;
    candidateCommit?: string;
    fileCount: number;
    totalBytes: number;
    summary?: AdminSkillUpdateSummary;
    status: string;
    detectedAt: string;
    reviewedBy?: string;
    reviewedAt?: string;
    reviewNote?: string;
    appliedVersionId?: string;
};

export type AdminSkillUpdateListParams = {
    status?: string;
    source?: string;
    skillId?: string;
    page?: number;
    pageSize?: number;
};

export type AdminSkillUpdateList = {
    items: AdminSkillUpdateItem[];
    total: number;
    page: number;
    pageSize: number;
    pendingCount: number;
};

export type AdminSkillUpdateReviewInput = { note?: string };

export type AdminNotificationItem = {
    id: string;
    kind: string;
    title: string;
    body: string;
    targetType?: string;
    targetId?: string;
    link?: string;
    status: string;
    pushedAt?: string;
    pushError?: string;
    createdAt: string;
};

export type AdminNotificationListParams = {
    status?: string;
    kind?: string;
    page?: number;
    pageSize?: number;
};

export type AdminNotificationList = {
    items: AdminNotificationItem[];
    total: number;
    page: number;
    pageSize: number;
    unreadCount: number;
};

export type AdminNotificationReadResult = {
    id?: string;
    read: boolean;
    unreadCount: number;
};

function skillUpdatePath(id: string) {
    return `/admin/skill-updates/${encodeURIComponent(id)}`;
}

export function listAdminSkillUpdates(params: AdminSkillUpdateListParams = {}, signal?: AbortSignal) {
    return http.get<AdminSkillUpdateList>("/admin/skill-updates", { params: compactApiParams(params), signal });
}

export function approveAdminSkillUpdate(id: string, input: AdminSkillUpdateReviewInput = {}) {
    return http.post<{ candidate: AdminSkillUpdateItem }>(`${skillUpdatePath(id)}/approve`, { note: input.note?.trim() || "" });
}

export function rejectAdminSkillUpdate(id: string, input: AdminSkillUpdateReviewInput = {}) {
    return http.post<{ candidate: AdminSkillUpdateItem }>(`${skillUpdatePath(id)}/reject`, { note: input.note?.trim() || "" });
}

export function listAdminNotifications(params: AdminNotificationListParams = {}, signal?: AbortSignal) {
    return http.get<AdminNotificationList>("/admin/notifications", { params: compactApiParams(params), signal });
}

export function markAdminNotificationRead(id: string) {
    return http.post<AdminNotificationReadResult>(`/admin/notifications/${encodeURIComponent(id)}/read`);
}

export function markAllAdminNotificationsRead() {
    return http.post<AdminNotificationReadResult>("/admin/notifications/read-all");
}

/** 技能包 scripts/manifest.json 声明的单个脚本及审核状态。 */
export type AdminSkillScriptItem = {
    source: "library" | "ecommerce";
    skillId: string;
    skillName: string;
    skillEnabled: boolean;
    versionId: string;
    versionLabel: string;
    manifestSha256: string;
    path: string;
    title: string;
    type: string;
    requires: string[];
    readPackageFiles: string[];
    stages?: string[];
    when?: string;
    adapter?: string;
    sha256: string;
    size: number;
    available: boolean;
    sandboxReady: boolean;
    executable: boolean;
    status: string;
    reviewedBy?: string;
    reviewedAt?: string;
    reviewNote?: string;
};

export type AdminSkillScriptListParams = {
    status?: string;
    keyword?: string;
    skillId?: string;
    page?: number;
    pageSize?: number;
};

export type AdminSkillScriptList = {
    items: AdminSkillScriptItem[];
    total: number;
    page: number;
    pageSize: number;
    pendingCount: number;
    approvedCount: number;
    rejectedCount: number;
    sandboxEnabled: boolean;
    featureEnabled: boolean;
};

export type AdminSkillScriptReviewInput = {
    skillId: string;
    versionId: string;
    path: string;
    sha256: string;
    decision: "approve" | "reject";
    note?: string;
};

export type AdminSkillScriptExecutorManifest = {
    image: string;
    manifestJson: string;
    digest: string;
    allowCount: number;
    generatedAt: string;
};

export type AdminSkillScriptSyncCheckResult = {
    synced: boolean;
    sandboxEnabled: boolean;
    featureEnabled: boolean;
    expectedDigest: string;
    workerDigest?: string;
    allowCount: number;
    message: string;
};

export type AdminSkillScriptRunItem = {
    id: string;
    userId: string;
    runId: string;
    approvalId: string;
    skillId: string;
    versionId?: string;
    path?: string;
    sha256?: string;
    adapter?: string;
    status: string;
    errorCode?: string;
    outputStatus?: string;
    issueCount: number;
    outputBytes: number;
    durationMs: number;
    startedAt?: string;
    finishedAt?: string;
    createdAt: string;
};

export type AdminSkillScriptRunListParams = {
    status?: string;
    skillId?: string;
    page?: number;
    pageSize?: number;
};

export type AdminSkillScriptRunList = {
    items: AdminSkillScriptRunItem[];
    total: number;
    page: number;
    pageSize: number;
};

export function listAdminSkillScripts(params: AdminSkillScriptListParams = {}, signal?: AbortSignal) {
    return http.get<AdminSkillScriptList>("/admin/skill-scripts", { params: compactApiParams(params), signal });
}

export function reviewAdminSkillScript(input: AdminSkillScriptReviewInput) {
    return http.post<{ item: AdminSkillScriptItem }>("/admin/skill-scripts/review", {
        skillId: input.skillId,
        versionId: input.versionId,
        path: input.path,
        sha256: input.sha256,
        decision: input.decision,
        note: input.note?.trim() || "",
    });
}

export function getAdminSkillScriptExecutorManifest(image: string, signal?: AbortSignal) {
    return http.get<AdminSkillScriptExecutorManifest>("/admin/skill-scripts/executor-manifest", { params: compactApiParams({ image }), signal });
}

export function checkAdminSkillScriptSync(image: string) {
    return http.post<AdminSkillScriptSyncCheckResult>("/admin/skill-scripts/sync-check", { image });
}

export function listAdminSkillScriptRuns(params: AdminSkillScriptRunListParams = {}, signal?: AbortSignal) {
    return http.get<AdminSkillScriptRunList>("/admin/skill-scripts/runs", { params: compactApiParams(params), signal });
}
