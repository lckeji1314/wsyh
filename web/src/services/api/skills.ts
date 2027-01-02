import { ApiError, http, apiBaseURL, compactApiParams, serializeApiParams, type ApiParams } from "@/services/api/request";
import type { CreditAccount } from "@/services/api/wallet";
import { getActiveUserScope } from "@/lib/user-scope";
import { captureSkillLibraryAccess, hasSkillAdministrationAccess, hasSkillLibraryAccess, isSkillLibraryAccessCurrent } from "@/lib/skill-access";
import { useUserStore } from "@/stores/use-user-store";

let addedSkillsRequest: { scope: string; promise: Promise<{ skills: Skill[] }> } | null = null;
let addedSkillsCache: { scope: string; value: { skills: Skill[] }; expiresAt: number } | null = null;
let addedSkillsCacheVersion = 0;
let addedSkillsAbort: AbortController | null = null;

export async function withSkillLibraryAccess<T>(request: () => Promise<T>): Promise<T> {
    const access = captureSkillLibraryAccess();
    if (!access) {
        const disabled = useUserStore.getState().user?.status === "disabled";
        throw new ApiError(disabled ? "账号已停用" : "请先登录后使用技能", { status: disabled ? 403 : 401, reason: disabled ? "forbidden" : "unauthorized", retryable: false });
    }
    const result = await request();
    if (!isSkillLibraryAccessCurrent(access)) throw new DOMException("技能访问权限已变更", "AbortError");
    return result;
}

export async function withSkillAdministrationAccess<T>(request: () => Promise<T>): Promise<T> {
    if (!hasSkillAdministrationAccess()) throw new ApiError("只有管理员可以上传和管理技能", { status: 403, reason: "admin_required", retryable: false });
    return withSkillLibraryAccess(request);
}

useUserStore.subscribe((state, previous) => {
    if (state.hydrated !== previous.hydrated || state.user?.id !== previous.user?.id || state.user?.role !== previous.user?.role || state.user?.status !== previous.user?.status) invalidateAddedSkillsCache();
});

export const SKILL_STATUS_RETIRED = 2;
export const SKILL_PURCHASE_REQUIRED_REASON = "skill_purchase_required";
export const INSUFFICIENT_TOPUP_CREDITS_REASON = "insufficient_topup_credits";
export const SKILL_PRICE_CHANGED_REASON = "skill_price_changed";
export const SKILL_ALREADY_UNLOCKED_REASON = "skill_already_unlocked";
export const SKILL_NOT_PURCHASABLE_REASON = "skill_not_purchasable";

export type SkillSort = "popular" | "new" | "updated";
export type SkillScope = "public" | "available" | "mine" | "created" | "favorites";
export type SkillPricingFilter = "all" | "free" | "paid" | "unlocked";
export type SkillUnlockSource = "free" | "purchase" | "admin_grant" | "owner" | "admin";
export type SkillMediaType = "image" | "video";

export type SkillShowcaseMedia = {
    type: SkillMediaType;
    showcaseUri: string;
    showcaseUrl: string;
};

export type Skill = {
    skillId: string;
    skillName: string;
    description: string;
    instruction?: string;
    /** 仅在读取同一份技能内容时传回服务端。 */
    readRef?: string;
    versionId?: string;
    version?: string;
    contentHash?: string;
    fileCount?: number;
    totalBytes?: number;
    sourceType?: "builtin" | "markdown" | "zip" | string;
    sourceUrl?: string;
    sourceRef?: string;
    sourceSubdir?: string;
    sourceCommit?: string;
    syncStatus?: "synced" | "failed" | "syncing" | string;
    syncError?: string;
    autoUpdate?: boolean;
    lastCheckedAt?: string;
    lastSyncedAt?: string;
    status: number;
    markdownUrl?: string;
    createdAt: string;
    updatedAt: string;
    source?: number;
    tag: string;
    sortWeight?: number;
    isPrivate: boolean;
    likeCount: number;
    isLike: boolean;
    ownerUid: string;
    effectiveUser: { name: string; avatarUrl: string; uid: string };
    originalSkillId: string | null;
    showcaseMedia: SkillShowcaseMedia[];
    addedCount: number;
    isTest: boolean;
    extraInfo: string;
    isAdded: boolean;
    isOwner: boolean;
    libraryCategoryId?: string;
    /** 已安装或自建技能的 Agent 使用方式：auto 可被 Agent 自动发现，manual 只在点名或固定时使用。 */
    agentMode?: SkillAgentMode;
    /** 是否为付费买断技能（仅允许使用实付充值积分一次购买永久解锁）。 */
    isPaid?: boolean;
    /** 解锁价格（微积分，1 积分 = 1_000_000；免费技能为 0）。 */
    priceMicrocredits?: number;
    /** 当前登录用户是否已拥有永久解锁权益（免费技能、作者、管理员或已购/已授权为 true）。 */
    isUnlocked?: boolean;
    /** 权益获取来源。 */
    unlockSource?: SkillUnlockSource;
    /** 解锁时间（ISO8601）。 */
    unlockedAt?: string;
    /** 已购买人数（可选展示统计）。 */
    purchaseCount?: number;
};

export type SkillAgentMode = "auto" | "manual";

export type SkillInstallVisualState = "owner" | "installed" | "paid_locked" | "paid_unlocked_uninstalled" | "free_uninstalled";

export function skillPriceMicrocredits(skill?: Partial<Pick<Skill, "isPaid" | "priceMicrocredits">> | null): number {
    if (!skill) return 0;
    if (skill.isPaid === false) return 0;
    return typeof skill.priceMicrocredits === "number" && Number.isFinite(skill.priceMicrocredits) ? Math.max(0, Math.trunc(skill.priceMicrocredits)) : 0;
}

export function isSkillPaid(skill?: Partial<Pick<Skill, "isPaid" | "priceMicrocredits">> | null): boolean {
    if (!skill) return false;
    const price = skillPriceMicrocredits(skill);
    if (typeof skill.isPaid === "boolean") return skill.isPaid && price > 0;
    return price > 0;
}

export function isSkillUnlocked(skill?: Partial<Pick<Skill, "isPaid" | "priceMicrocredits" | "isUnlocked" | "isAdded" | "isOwner">> | null, isAdmin = false): boolean {
    if (!skill) return false;
    if (!isSkillPaid(skill)) return true;
    if (isAdmin || skill.isOwner || skill.isAdded) return true;
    return Boolean(skill.isUnlocked);
}

export function resolveSkillInstallState(skill: Partial<Pick<Skill, "isPaid" | "priceMicrocredits" | "isUnlocked" | "isAdded" | "isOwner">>, isAdmin = false): SkillInstallVisualState {
    if (skill.isOwner) return "owner";
    if (skill.isAdded) return "installed";
    if (isSkillPaid(skill)) {
        return isSkillUnlocked(skill, isAdmin) ? "paid_unlocked_uninstalled" : "paid_locked";
    }
    return "free_uninstalled";
}

/** /skills/added 只返回运行时目录需要的引用字段，不携带编辑器和同步详情。 */
export type AddedSkillReference = Pick<Skill, "skillId" | "skillName" | "description" | "readRef" | "versionId" | "version" | "tag" | "isLike" | "isAdded" | "isOwner" | "libraryCategoryId" | "agentMode" | "isPaid" | "priceMicrocredits" | "isUnlocked"> & {
    showcaseMedia: Pick<SkillShowcaseMedia, "type" | "showcaseUrl">[];
};

/** 按行业推荐的内置技能（GET /skills/recommendations）。 */
export type SkillRecommendationItem = {
    skillId: string;
    skillName: string;
    description: string;
    tag: string;
    reason: string;
    isAdded: boolean;
    isPaid?: boolean;
    priceMicrocredits?: number;
    isUnlocked?: boolean;
};

export type SkillRecommendationIndustry = {
    industryId: string;
    name: string;
    description: string;
    icon: string;
    skills: SkillRecommendationItem[];
    installedCount: number;
};

export type SkillRecommendationList = {
    industries: SkillRecommendationIndustry[];
    /** 用户技能库里可用技能总数，前端据此决定是否主动展示推荐入口。 */
    installedTotal: number;
};

export type SkillRecommendationInstallResult = {
    industryId: string;
    installed: string[];
    skipped: string[];
    /** 因需付费确认解锁而被自动跳过的技能 ID 列表。 */
    skippedPaid?: string[];
};

export type SkillCategory = { value: string; label: string; count?: number };

export type SkillLibraryCategory = {
    id: string;
    name: string;
    scope: "personal" | "platform";
    count: number;
};

export type SkillLibraryCategoryList = {
    categories: SkillLibraryCategory[];
    totalCount: number;
    uncategorizedCount: number;
};

export type SkillLibraryCategoryMutationInput = {
    name: string;
    scope?: "personal" | "platform";
};

/**
 * 场景预设：平台只读目录（GET /skills/presets，随二进制内置）。
 * 内容是「一个起步场景 → 一组已上架技能 ID」，不含任何技能正文，也不占用用户配额。
 * 预设目录只读；选中技能作用于当前会话，缺失技能会持久安装到用户技能库。
 */
export type SkillPreset = {
    presetId: string;
    name: string;
    scene: string;
    skillIds: string[];
    rationale: string;
    source: string;
    evidence: string;
    upgrade: string;
};

export type SkillList = {
    skills: Skill[];
    totalCount: number;
    hasMore: boolean;
    nextOffset: number;
    page: number;
    pageSize: number;
    categories: SkillCategory[];
};

export type ListSkillsInput = {
    platformRootId?: string;
    platformCategoryId?: string;
    platformUncategorized?: boolean;
    page?: number;
    pageSize?: number;
    scope?: SkillScope;
    sort?: SkillSort;
    pricingFilter?: SkillPricingFilter;
    search?: string;
    tag?: string;
    libraryCategoryId?: string;
    libraryUncategorized?: boolean;
};

export type SkillMutationInput = {
    skillName: string;
    description: string;
    instruction?: string;
    tag: string;
    isPrivate: boolean;
    markdownUrl: string;
    showcaseMedia: SkillShowcaseMedia[];
    extraInfo: string;
    isPaid?: boolean;
    priceMicrocredits?: number;
};

export type SkillPackageFile = {
    path: string;
    kind: "markdown" | "code" | "text" | "image" | "video" | "audio" | "binary" | string;
    mimeType: string;
    size: number;
    sha256?: string;
};

export type SkillPackageFileContent = {
    file: SkillPackageFile;
    content: string;
    binary: boolean;
};

export type SkillPackageBundle = {
    skillId: string;
    name: string;
    description: string;
    versionId?: string;
    version?: string;
    contentHash?: string;
    files: Array<{ path: string; mimeType: string; contentBase64: string }>;
};

export type SkillFileSearchResult = { path: string; line: number; snippet: string };

export type InstallSkillUploadInput = {
    file: File;
    sourceType?: "markdown" | "zip";
    name?: string;
    description?: string;
    tag?: string;
    isPrivate?: boolean;
    isPaid?: boolean;
    priceMicrocredits?: number;
};

export type InstallGitHubSkillInput = {
    url: string;
    ref?: string;
    subdir?: string;
    tag?: string;
    isPrivate?: boolean;
    autoUpdate?: boolean;
    isPaid?: boolean;
    priceMicrocredits?: number;
};

export type SkillEntitlement = {
    id: string;
    skillId: string;
    userId: string;
    source: "purchase" | "admin_grant";
    paidMicrocredits: number;
    ledgerEntryId?: string;
    createdAt: string;
};

export type PurchaseSkillInput = {
    expectedPriceMicrocredits: number;
    autoInstall?: boolean;
};

export type SkillPurchaseResult = {
    skill: Skill;
    account?: CreditAccount;
    entitlement?: SkillEntitlement;
    alreadyUnlocked?: boolean;
};

export function listSkills(input: ListSkillsInput = {}, signal?: AbortSignal) {
    const params = serializeApiParams(compactApiParams(input as ApiParams));
    return withSkillLibraryAccess(() => http.get<SkillList>(`/skills?${params.toString()}`, { signal }));
}

export function listSkillLibraryCategories(scope: "mine" | "created" = "mine") {
    return withSkillLibraryAccess(() => http.get<SkillLibraryCategoryList>("/skills/library-categories", { params: { scope } }));
}

export function createSkillLibraryCategory(input: SkillLibraryCategoryMutationInput) {
    const withAccess = input.scope === "platform" ? withSkillAdministrationAccess : withSkillLibraryAccess;
    return withAccess(() => http.post<{ category: SkillLibraryCategory }>("/skills/library-categories", input).finally(invalidateAddedSkillsCache));
}

export function deleteSkillLibraryCategory(id: string) {
    return withSkillLibraryAccess(() => http.delete<{ deleted: boolean }>(`/skills/library-categories/${encodeURIComponent(id)}`).finally(invalidateAddedSkillsCache));
}

export function setSkillLibraryCategory(skillId: string, categoryId: string) {
    return withSkillLibraryAccess(() => http.patch<{ skill: Skill }>(`/skills/${encodeURIComponent(skillId)}/library-category`, { categoryId }).finally(invalidateAddedSkillsCache));
}

export function getSkill(id: string) {
    return withSkillLibraryAccess(() => http.get<{ skill: Skill }>(`/skills/${encodeURIComponent(id)}`));
}

/** 登录用户可读取场景预设目录。 */
export function listSkillPresets() {
    if (!hasSkillLibraryAccess()) return Promise.resolve({ presets: [] as SkillPreset[] });
    return withSkillLibraryAccess(() => http.get<{ presets: SkillPreset[] }>("/skills/presets"));
}

export function listAddedSkills() {
    if (!hasSkillLibraryAccess()) return Promise.resolve({ skills: [] as Skill[] });
    const scope = getActiveUserScope();
    const version = addedSkillsCacheVersion;
    const now = Date.now();
    if (addedSkillsCache?.scope === scope && addedSkillsCache.expiresAt > now) return Promise.resolve(addedSkillsCache.value);
    if (addedSkillsRequest?.scope === scope) return addedSkillsRequest.promise;
    const access = captureSkillLibraryAccess();
    const controller = new AbortController();
    addedSkillsAbort = controller;
    const promise = readAddedSkillsWithRetry(access, controller.signal)
        .then((value) => {
            if (version === addedSkillsCacheVersion && isSkillLibraryAccessCurrent(access)) addedSkillsCache = { scope, value, expiresAt: Date.now() + 15_000 };
            return value;
        })
        .finally(() => {
            if (addedSkillsRequest?.promise === promise) addedSkillsRequest = null;
        });
    addedSkillsRequest = { scope, promise };
    return promise;
}

async function readAddedSkillsWithRetry(access: ReturnType<typeof captureSkillLibraryAccess>, signal: AbortSignal) {
    const retryDelays = [300, 900, 1800];
    for (let attempt = 0; ; attempt += 1) {
        if (!isSkillLibraryAccessCurrent(access) || signal.aborted) return { skills: [] as Skill[] };
        try {
            const response = await http.get<{ skills: AddedSkillReference[] }>("/skills/added", { signal });
            if (!isSkillLibraryAccessCurrent(access)) return { skills: [] as Skill[] };
            return { skills: response.skills.map(normalizeAddedSkillReference) };
        } catch (cause) {
            if (!(cause instanceof ApiError) || !cause.retryable || attempt >= retryDelays.length) throw cause;
            await new Promise<void>((resolve) => globalThis.setTimeout(resolve, retryDelays[attempt]));
        }
    }
}

function normalizeAddedSkillReference(skill: AddedSkillReference): Skill {
    // 兼容旧后端/测试桩返回的最小关系对象；正式接口返回完整的轻量引用时
    // 才补齐宽 Skill 类型的展示默认值。
    if (!skill.skillName && !skill.versionId) return skill as unknown as Skill;
    return {
        skillId: skill.skillId,
        skillName: skill.skillName,
        description: skill.description,
        readRef: skill.readRef,
        versionId: skill.versionId,
        version: skill.version,
        status: 1,
        createdAt: "",
        updatedAt: "",
        tag: skill.tag,
        isPrivate: false,
        likeCount: 0,
        isLike: skill.isLike,
        ownerUid: "",
        effectiveUser: { name: "", avatarUrl: "", uid: "" },
        originalSkillId: null,
        showcaseMedia: skill.showcaseMedia.map((media) => ({ ...media, showcaseUri: "" })),
        addedCount: 0,
        isTest: false,
        extraInfo: "",
        isAdded: skill.isAdded,
        isOwner: skill.isOwner,
        libraryCategoryId: skill.libraryCategoryId || "",
        agentMode: skill.agentMode,
        ...(typeof skill.isPaid === "boolean" ? { isPaid: skill.isPaid } : {}),
        ...(typeof skill.priceMicrocredits === "number" ? { priceMicrocredits: skill.priceMicrocredits } : {}),
        ...(typeof skill.isUnlocked === "boolean" ? { isUnlocked: skill.isUnlocked } : {}),
    };
}

/** 技能写入后清空已加入技能缓存并通知页面刷新；后台技能管理同样需要调用。 */
export function invalidateAddedSkillsCache() {
    addedSkillsAbort?.abort();
    addedSkillsAbort = null;
    addedSkillsCacheVersion += 1;
    addedSkillsCache = null;
    addedSkillsRequest = null;
    if (typeof window !== "undefined") window.dispatchEvent(new Event("canvas-skills-changed"));
}

export function createSkill(input: SkillMutationInput) {
    return withSkillAdministrationAccess(() => http.post<{ skill: Skill }>("/skills", input).finally(invalidateAddedSkillsCache));
}

export function installSkillUpload(input: InstallSkillUploadInput) {
    const form = new FormData();
    form.append("file", input.file);
    if (input.sourceType) form.append("sourceType", input.sourceType);
    if (input.name) form.append("name", input.name);
    if (input.description) form.append("description", input.description);
    if (input.tag) form.append("tag", input.tag);
    form.append("isPrivate", String(Boolean(input.isPrivate)));
    if (typeof input.isPaid === "boolean") form.append("isPaid", String(input.isPaid));
    if (typeof input.priceMicrocredits === "number") form.append("priceMicrocredits", String(Math.max(0, Math.trunc(input.priceMicrocredits))));
    return withSkillAdministrationAccess(() => http.post<{ skill: Skill }>("/skills/install", form).finally(invalidateAddedSkillsCache));
}

export function installGitHubSkill(input: InstallGitHubSkillInput) {
    return withSkillAdministrationAccess(() => http.post<{ skill: Skill }>("/skills/install/github", input).finally(invalidateAddedSkillsCache));
}

export type SkillContextRequest = {
    profile: "canvas" | "creation" | "shortDrama" | "director";
    prompt: string;
    roots: { skillId: string; readRef: string; path: string }[];
};

export type SkillContextEntry = {
    skillId: string;
    name: string;
    readRef?: string;
    versionId?: string;
    version?: string;
    files: { path: string; content: string; sha256?: string; truncated?: boolean }[];
};

export type SkillContextResult = { entries: SkillContextEntry[]; warnings: string[] };

/** 单次只读准备，版本和依赖由服务端统一校验。 */
export function resolveSkillContext(input: SkillContextRequest, signal?: AbortSignal) {
    return withSkillLibraryAccess(() => http.post<SkillContextResult>("/skills/context", input, { signal }));
}

export function listSkillFiles(id: string) {
    return withSkillLibraryAccess(() => http.get<{ files: SkillPackageFile[] }>(`/skills/${encodeURIComponent(id)}/files`));
}

export function getSkillFile(id: string, path: string) {
    return withSkillLibraryAccess(() => http.get<{ file: SkillPackageFileContent }>(`/skills/${encodeURIComponent(id)}/file`, { params: { path } }));
}

export function getSkillBundle(id: string) {
    return withSkillLibraryAccess(() => http.get<{ bundle: SkillPackageBundle }>(`/skills/${encodeURIComponent(id)}/bundle`));
}

export type SkillFileOperationInput = { op: "write"; path: string; content: string } | { op: "rename"; path: string; to: string } | { op: "delete"; path: string };

export type SaveSkillFilesInput = {
    /** 编辑开始时的 versionId；服务端版本已前进时返回 409 skill_version_conflict。 */
    baseVersionId: string;
    operations: SkillFileOperationInput[];
};

export type SaveSkillFilesResult = { skill: Skill; files: SkillPackageFile[]; changed: boolean };

export const SKILL_VERSION_CONFLICT_REASON = "skill_version_conflict";

/** 作者批量保存技能包文件：后端按顺序应用操作并原子生成新版本。 */
export function saveSkillFiles(id: string, input: SaveSkillFilesInput) {
    return withSkillAdministrationAccess(() => http.put<SaveSkillFilesResult>(`/skills/${encodeURIComponent(id)}/files`, input).finally(invalidateAddedSkillsCache));
}

export function searchSkillFiles(id: string, query: string) {
    return withSkillLibraryAccess(() => http.get<{ results: SkillFileSearchResult[] }>(`/skills/${encodeURIComponent(id)}/search`, { params: { q: query } }));
}

export function syncSkill(id: string) {
    return withSkillAdministrationAccess(() => http.post<{ skill: Skill }>(`/skills/${encodeURIComponent(id)}/sync`).finally(invalidateAddedSkillsCache));
}

export function skillFileRawURL(id: string, path: string) {
    if (!hasSkillLibraryAccess()) throw new ApiError("当前账号无法读取技能文件", { status: 403, reason: "forbidden", retryable: false });
    const base = String(apiBaseURL).replace(/\/$/, "");
    return `${base}/skills/${encodeURIComponent(id)}/file/raw?path=${encodeURIComponent(path)}`;
}

export function updateSkill(id: string, input: SkillMutationInput) {
    return withSkillAdministrationAccess(() => http.put<{ skill: Skill }>(`/skills/${encodeURIComponent(id)}`, input).finally(invalidateAddedSkillsCache));
}

export function deleteSkill(id: string) {
    return withSkillAdministrationAccess(() => http.delete<{ deleted: boolean }>(`/skills/${encodeURIComponent(id)}`).finally(invalidateAddedSkillsCache));
}

export function addSkill(id: string) {
    return withSkillLibraryAccess(() => http.post<{ skill: Skill }>(`/skills/${encodeURIComponent(id)}/add`).finally(invalidateAddedSkillsCache));
}

/** 使用实付充值积分解锁付费技能；一次购买永久解锁，默认解锁后自动安装到我的技能库。 */
export function purchaseSkill(id: string, input: PurchaseSkillInput) {
    return withSkillLibraryAccess(() =>
        http
            .post<SkillPurchaseResult>(`/skills/${encodeURIComponent(id)}/purchase`, {
                expectedPriceMicrocredits: Math.max(0, Math.trunc(input.expectedPriceMicrocredits)),
                autoInstall: input.autoInstall ?? true,
            })
            .then((result) => {
                if (typeof window !== "undefined") window.dispatchEvent(new Event("wallet:updated"));
                return result;
            })
            .finally(invalidateAddedSkillsCache),
    );
}

export function removeSkill(id: string) {
    return withSkillLibraryAccess(() => http.delete<{ skill: Skill }>(`/skills/${encodeURIComponent(id)}/add`).finally(invalidateAddedSkillsCache));
}

export function likeSkill(id: string) {
    return withSkillLibraryAccess(() => http.post<{ skill: Skill }>(`/skills/${encodeURIComponent(id)}/like`));
}

export function unlikeSkill(id: string) {
    return withSkillLibraryAccess(() => http.delete<{ skill: Skill }>(`/skills/${encodeURIComponent(id)}/like`));
}

/** 设置已安装技能是否允许 Agent 自动发现。 */
export function setSkillAgentMode(id: string, mode: SkillAgentMode) {
    return withSkillLibraryAccess(() => http.patch<{ skill: Skill }>(`/skills/${encodeURIComponent(id)}/agent-mode`, { mode }).finally(invalidateAddedSkillsCache));
}

export function listSkillRecommendations(signal?: AbortSignal) {
    return withSkillLibraryAccess(() => http.get<SkillRecommendationList>("/skills/recommendations", { signal }));
}

/** 安装某个行业的推荐技能；skillIds 为空时安装该行业全部推荐。 */
export function installSkillRecommendations(industryId: string, skillIds: string[] = []) {
    return withSkillLibraryAccess(() => http.post<SkillRecommendationInstallResult>(`/skills/recommendations/${encodeURIComponent(industryId)}/install`, { skillIds }).finally(invalidateAddedSkillsCache));
}
