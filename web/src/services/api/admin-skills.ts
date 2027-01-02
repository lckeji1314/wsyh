import { apiBaseURL, compactApiParams, http } from "@/services/api/request";
import { invalidateAddedSkillsCache, type SaveSkillFilesInput, type Skill, type SkillCategory, type SkillPackageFile, type SkillPackageFileContent, type SkillShowcaseMedia } from "@/services/api/skills";

/** 仅后台读写的展示设置。人数输入始终使用初始值，避免反复保存时累加。 */
export type AdminSkillPresentation = {
    customAuthorName?: string;
    initialAddedCount?: number;
    initialLikeCount?: number;
    initialPurchaseCount?: number;
};

export type AdminSkill = Skill &
    AdminSkillPresentation & {
        enabled: boolean;
        /** GitHub 技能以仓库为准，后台只能浏览文件。 */
        contentEditable: boolean;
        adminInfoEditedAt?: string;
        adminContentEditedAt?: string;
        /** 实付购买人数。 */
        purchaseCount?: number;
        /** 初始购买人数与实付人数之和，仅供展示。 */
        displayPurchaseCount: number;
        /** 管理员免费授权人数。 */
        grantCount?: number;
        /** 累计实付积分收入（微积分）。 */
        revenueMicrocredits?: number;
    };

export type AdminSkillStatusFilter = "" | "enabled" | "disabled" | "retired";
export type AdminSkillSourceFilter = "" | "builtin" | "markdown" | "zip" | "github";
export type AdminSkillPricingFilter = "" | "free" | "paid";

export type AdminSkillListParams = {
    keyword?: string;
    status?: AdminSkillStatusFilter;
    sourceType?: AdminSkillSourceFilter;
    pricing?: AdminSkillPricingFilter;
    tag?: string;
    page?: number;
    pageSize?: number;
};

export type AdminSkillList = {
    skills: AdminSkill[];
    total: number;
    page: number;
    pageSize: number;
    categories: SkillCategory[];
};

/** 正文由技能工作台单独保存。 */
export type AdminSkillInfoInput = AdminSkillPresentation & {
    isPrivate?: boolean;
    skillName: string;
    description: string;
    tag: string;
    markdownUrl: string;
    showcaseMedia: SkillShowcaseMedia[];
    extraInfo: string;
    isPaid?: boolean;
    priceMicrocredits?: number;
};

export type AdminSkillPurchaseSourceFilter = "" | "purchase" | "admin_grant";

export type AdminSkillPurchaseListParams = {
    source?: AdminSkillPurchaseSourceFilter;
    keyword?: string;
    page?: number;
    pageSize?: number;
};

export type AdminSkillPurchaseRecord = {
    id: string;
    skillId: string;
    userId: string;
    username: string;
    displayName: string;
    email?: string;
    avatarUrl?: string;
    source: "purchase" | "admin_grant";
    /** 成交价格：实付购买为扣费微积分，管理员赠送为 0。 */
    paidMicrocredits: number;
    ledgerEntryId?: string;
    grantedByUserId?: string;
    grantedByName?: string;
    note?: string;
    createdAt: string;
};

export type AdminSkillPurchasesSummary = {
    skillId: string;
    skillName: string;
    isPaid: boolean;
    priceMicrocredits: number;
    totalUnlockedCount: number;
    purchaseCount: number;
    grantCount: number;
    revenueMicrocredits: number;
};

export type AdminSkillPurchasesResponse = {
    summary: AdminSkillPurchasesSummary;
    records: AdminSkillPurchaseRecord[];
    total: number;
    page: number;
    pageSize: number;
};

export type AdminSkillGrantInput = {
    userIds: string[];
    autoInstall?: boolean;
    note?: string;
};

export type AdminSkillGrantResult = {
    grantedUserIds: string[];
    alreadyUnlockedUserIds: string[];
};

export type AdminSaveSkillFilesResult = { skill: AdminSkill; files: SkillPackageFile[]; changed: boolean };

export type AdminSkillVersion = {
    id: string;
    versionLabel: string;
    contentHash: string;
    fileCount: number;
    totalBytes: number;
    sourceCommit?: string;
    createdAt: string;
};

export type AdminSkillVersionList = {
    skillId: string;
    currentVersionId: string;
    items: AdminSkillVersion[];
    total: number;
    page: number;
    pageSize: number;
};

function skillPath(id: string) {
    return `/admin/skills/${encodeURIComponent(id)}`;
}

export function listAdminSkills(params: AdminSkillListParams, signal?: AbortSignal) {
    return http.get<AdminSkillList>("/admin/skills", { params: compactApiParams(params), signal });
}

export function getAdminSkill(id: string, signal?: AbortSignal) {
    return http.get<{ skill: AdminSkill }>(skillPath(id), { signal });
}

export function listAdminSkillVersions(id: string, page: number, pageSize: number, signal?: AbortSignal) {
    return http.get<AdminSkillVersionList>(`${skillPath(id)}/versions`, { params: compactApiParams({ page, pageSize }), signal });
}

export function checkAdminSkillUpdates(skillId: string, signal?: AbortSignal) {
    return http.post<{ skillId: string; pending: boolean }>("/admin/skills/check-updates", { skillId }, { signal, timeout: 120_000 });
}

export function rollbackAdminSkillVersion(id: string, input: { versionId: string; currentVersionId: string }) {
    return http.post<{ skillId: string; versionId: string }>(`${skillPath(id)}/rollback`, input).finally(invalidateAddedSkillsCache);
}

export function updateAdminSkillInfo(id: string, input: AdminSkillInfoInput) {
    return http.put<{ skill: AdminSkill }>(skillPath(id), input).finally(invalidateAddedSkillsCache);
}

export function setAdminSkillEnabled(id: string, enabled: boolean) {
    return http.patch<{ skill: AdminSkill }>(`${skillPath(id)}/status`, { enabled }).finally(invalidateAddedSkillsCache);
}

export function deleteAdminSkill(id: string) {
    return http.delete<{ deleted: boolean }>(skillPath(id)).finally(invalidateAddedSkillsCache);
}

export function listAdminSkillFiles(id: string) {
    return http.get<{ files: SkillPackageFile[] }>(`${skillPath(id)}/files`);
}

export function getAdminSkillFile(id: string, path: string) {
    return http.get<{ file: SkillPackageFileContent }>(`${skillPath(id)}/file`, { params: { path } });
}

export function saveAdminSkillFiles(id: string, input: SaveSkillFilesInput) {
    return http.put<AdminSaveSkillFilesResult>(`${skillPath(id)}/files`, input).finally(invalidateAddedSkillsCache);
}

export function adminSkillFileRawURL(id: string, path: string) {
    const base = String(apiBaseURL).replace(/\/$/, "");
    return `${base}${skillPath(id)}/file/raw?path=${encodeURIComponent(path)}`;
}

export function listAdminSkillPurchases(id: string, params: AdminSkillPurchaseListParams = {}, signal?: AbortSignal) {
    return http.get<AdminSkillPurchasesResponse>(`${skillPath(id)}/purchases`, { params: compactApiParams(params), signal });
}

export function grantAdminSkill(id: string, input: AdminSkillGrantInput) {
    return http
        .post<AdminSkillGrantResult>(`${skillPath(id)}/grants`, {
            userIds: input.userIds,
            autoInstall: input.autoInstall ?? true,
            ...(input.note?.trim() ? { note: input.note.trim() } : {}),
        })
        .finally(invalidateAddedSkillsCache);
}
