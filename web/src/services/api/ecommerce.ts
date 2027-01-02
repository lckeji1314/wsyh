import { hasSkillLibraryAccess } from "@/lib/skill-access";
import { compactApiParams, http, serializeApiParams } from "@/services/api/request";

export type EcommerceReferenceRole = "primary" | "detail" | "sku" | "style" | "logo" | "package" | "competitor" | "model";
export type EcommerceReference = { resourceId: string; role: EcommerceReferenceRole; view?: string; name?: string; catalogId?: string; width?: number; height?: number };
export type EcommerceReferenceMode = "product" | "style" | "detail";
export type EcommerceReferenceScreen = {
    sourceResourceId: string;
    screenIndex: number;
    top: number;
    bottom: number;
    content: string;
    layout: string;
    visual: string;
    sourceCopy?: string;
    resourceId?: string;
};
export type EcommerceSku = { id: string; skuCode?: string; name: string; color: string; spec: string; modelNumber?: string; expectedQuantity?: number; packaging: string; claims: string; price: string; resourceId?: string; count: number };
export type EcommerceCreativeOptions = {
    textMode: "auto" | "rich" | "concise" | "none";
    copyTone: "professional" | "brand" | "lifestyle" | "technical" | "editorial" | "campaign";
    fontStyle: "auto" | "modern-sans" | "geometric" | "editorial-serif" | "rounded" | "display";
    colorRhythm: "unified" | "tonal" | "alternating" | "contrast" | "scene";
    informationDensity: "auto" | "airy" | "balanced" | "detailed";
    layoutStyle: "auto" | "editorial" | "feature-cards" | "immersive" | "minimal" | "comparison";
};
export const defaultEcommerceCreativeOptions: EcommerceCreativeOptions = {
    textMode: "auto",
    copyTone: "professional",
    fontStyle: "auto",
    colorRhythm: "unified",
    informationDensity: "balanced",
    layoutStyle: "auto",
};
export type EcommerceProductionGroupId = "main" | "set" | "detail";
export type EcommerceProductionGroup = { id: EcommerceProductionGroupId; count: number; ratio: string; instruction?: string };
export type EcommerceDraft = {
    productionGroups?: EcommerceProductionGroup[];
    productProfile?: {
        keepStyle: boolean;
        keepModel: boolean;
        keepInstruction: boolean;
        style?: string;
        stylePrompt?: string;
        primaryModelResourceId?: string;
        modelEnabled?: boolean;
    };
    productName: string;
    productCode?: string;
    category: string;
    brand: string;
    brandText?: string;
    modelNumber?: string;
    forbiddenContent?: string;
    /** Expected number of physical products visible in one image, independent of the output count. */
    expectedQuantity?: number;
    description: string;
    claims: string;
    materials: string;
    colors: string;
    specifications: string;
    packaging: string;
    dimensions: string;
    audience: string;
    scene: string;
    pricePosition: string;
    lockedDetails: string;
    platform: string;
    region: string;
    imageType: string;
    count: number;
    language: string;
    noText: boolean;
    agentModel: string;
    imageModel: string;
    ratio: string;
    resolution: string;
    style: string;
    stylePrompt: string;
    fidelity: string;
    instruction: string;
    skillIds: string[];
    planningTaskId?: string;
    modelEnabled: boolean;
    primaryModelResourceId?: string;
    references: EcommerceReference[];
    /** Saved with the product, excluded from this round's planning and generation inputs. */
    reserveReferences?: EcommerceReference[];
    layoutReferences?: EcommerceReference[];
    skus: EcommerceSku[];
    typeOptions?: Record<string, string>;
    creativeOptions?: EcommerceCreativeOptions;
    cloneOptions?: {
        kind: "single" | "set" | "detail";
        focus: "overall" | "layout" | "style" | "copy";
        copyMode: "rewrite" | "none";
        ratioMode: "follow" | "selected";
    };
    referenceMode?: EcommerceReferenceMode;
    directionsTaskId?: string;
    creativeRecommendationId?: string;
    creativeDirectionId?: string;
    layoutReferenceId?: string;
};
export type EcommerceImageVersion = {
    productReferenceIds?: string[];
    editRequest?: string;
    id: string;
    taskId: string;
    prompt: string;
    copy: string;
    negativePrompt: string;
    manualPrompt?: boolean;
    imageModel: string;
    ratio: string;
    resolution: string;
    createdAt?: string;
};
export type EcommercePlanImage = {
    layoutMode?: "precise";
    /** Omitted means inherit all active product photos from this round. */
    productReferenceIds?: string[];
    groupId?: EcommerceProductionGroupId;
    reused?: boolean;
    id: string;
    imageType: string;
    platform: string;
    language: string;
    goal: string;
    theme: string;
    composition: string;
    displayAssignment?: string;
    mainVisual: string;
    verifiedClaims: string;
    performanceAngle?: string;
    informationComponent?: string;
    copy: string;
    lighting: string;
    fidelity: string;
    prompt: string;
    negativePrompt: string;
    imageModel: string;
    ratio: string;
    resolution: string;
    skuId?: string;
    taskId?: string;
    manualPrompt?: boolean;
    assetId?: string;
    resourceId?: string;
    deliveryStatus?: "pending" | "delivered";
    referenceScreen?: EcommerceReferenceScreen;
    /** Single and set remakes use the original layout asset, even when editing a historical version. */
    layoutReferenceId?: string;
    sourceDraft?: EcommerceDraft;
    /** Set only on images read from an archived round; edits must patch that round. */
    roundId?: string;
    /** Candidate versions generated for this slot via single-image refinement. */
    versions?: EcommerceImageVersion[];
};
export type EcommercePlan = {
    trialImageId?: string;
    sample?: { imageId: string; taskId: string; resourceId: string; groupId?: string; description: string };
    productSummary: string;
    confirmedFacts: string[];
    uncertainFacts: string[];
    visualStrategy: string;
    qualityChecks: string[];
    images: EcommercePlanImage[];
    inputSignature?: string;
    referenceSummary?: string;
    previousImages?: EcommercePlanImage[];
};
/** Reviewable execution details of a recommended style; absent on older recommendations. */
export type EcommerceDirectionVisual = {
    style: string;
    why: string;
    palette: string[];
    typography?: string;
    layout?: string;
    scene?: string;
    lighting?: string;
    camera?: string;
    props?: string;
    colorGrade?: string;
    benchmark?: string;
};
/** `group` is set on style library entries ("preset:<key>"); recommended directions have none. */
export type EcommerceCreativeDirection = { id: string; name: string; summary: string; tags: string[]; categoryFit?: string; visual?: EcommerceDirectionVisual; group?: string };
export type EcommerceKnowledgeEvidence = { title: string; knowledgeType: string; sourceUrl: string; license: string; trustLevel: string };
export type EcommerceCreativeDirectionsResponse = {
    recommendationId: string;
    directions: EcommerceCreativeDirection[];
    evidence: EcommerceKnowledgeEvidence[];
    retrievalStatus: "ready" | "degraded";
    productCategory: string;
    /** Ready-made styles grouped by `group`; absent on older recommendations. */
    styleLibrary?: EcommerceCreativeDirection[];
};
/** `direction` is the confirmed style as the server stored it (a preset or a typed style is expanded there). */
export type EcommerceCreativeDirectionSelection = { recommendationId: string; directionId: string; status: string; planningContext?: Record<string, unknown>; direction?: EcommerceCreativeDirection };
/** The user's own wording of the confirmed style; sent only when it differs from the stored one. */
export type EcommerceStyleRewrite = { name: string; description: string };
export type EcommerceProject = {
    id: string;
    name: string;
    status: string;
    revision: number;
    draftJson: string;
    planJson: string;
    activeRoundId?: string;
    roundCount?: number;
    coverTaskIds?: string[];
    createdAt: string;
    updatedAt: string;
};
export type EcommerceRound = {
    id: string;
    projectId: string;
    draft?: EcommerceDraft;
    ordinal: number;
    imageCount: number;
    version: number;
    createdAt: string;
    updatedAt: string;
    plan: EcommercePlan | null;
};
export type EcommerceRoundPage = { rounds: EcommerceRound[]; total: number; hasMore: boolean };
export type EcommerceRoundConversion = { createdRounds: number; totalRounds: number; totalImages: number };
export type EcommerceSaveOptions = { historyMode?: "rounds"; advanceRound?: boolean; activeRoundId?: string };

export const emptyEcommerceDraft = (imageType: "single" | "set" = "set"): EcommerceDraft => ({
    productName: "",
    category: "",
    brand: "",
    description: "",
    claims: "",
    materials: "",
    colors: "",
    specifications: "",
    packaging: "",
    dimensions: "",
    audience: "",
    scene: "",
    pricePosition: "",
    lockedDetails: "",
    platform: "taobao",
    region: "",
    imageType,
    count: 1,
    language: "zh-CN",
    noText: false,
    agentModel: "",
    imageModel: "",
    ratio: "1:1",
    resolution: "1k",
    style: "commercial",
    fidelity: "standard",
    stylePrompt: "",
    instruction: "",
    skillIds: [],
    modelEnabled: false,
    references: [],
    layoutReferences: [],
    skus: [],
    creativeOptions: { ...defaultEcommerceCreativeOptions },
    referenceMode: "product",
});

/** Keep product identity separate from inspiration, including when reopening older projects. */
export function normalizeEcommerceReferenceGroups(draft: EcommerceDraft): EcommerceDraft {
    const references = Array.isArray(draft.references) ? draft.references : [];
    const isLayout = (reference: EcommerceReference) => reference.role === "style" || reference.role === "competitor";
    const layoutReferences = Array.isArray(draft.layoutReferences) ? draft.layoutReferences : references.filter(isLayout);
    return { ...draft, skus: draft.skus ?? [], skillIds: hasSkillLibraryAccess() ? draft.skillIds : [], references: references.filter((reference) => !isLayout(reference)), layoutReferences: layoutReferences.filter(isLayout) };
}

function validImageList(images: unknown) {
    if (!Array.isArray(images)) return false;
    for (const image of images) {
        if (typeof image?.id !== "string" || !image.id.trim()) return false;
        if (image.versions == null) continue;
        if (!Array.isArray(image.versions) || image.versions.some((version: EcommerceImageVersion) => typeof version?.taskId !== "string" || !version.taskId.trim())) return false;
    }
    return true;
}

export function validEcommercePlanImages(plan: EcommercePlan | null) {
    return plan === null || (validImageList(plan?.images) && (plan.previousImages == null || validImageList(plan.previousImages)));
}

export class EcommerceDraftParseError extends Error {
    constructor(projectId: string, cause: unknown) {
        super(`商品草稿无法读取（项目 ${projectId}）：${cause instanceof Error ? cause.message : String(cause)}`);
        this.name = "EcommerceDraftParseError";
    }
}

// 只有历史卡片、已提交需求等只读预览可跳过损坏的草稿。恢复和写入不能用空草稿覆盖原项目。
// 旧项目和浏览器缓存可能含已下线的手选字段。只清理新一轮的工作副本。
export function automaticCommerceDraft(draft: EcommerceDraft): EcommerceDraft {
    const current = { ...draft, skillIds: [] } as EcommerceDraft & { skillMode?: string; videoSkillMode?: string; videoSkillIds?: string[] };
    delete current.skillMode;
    delete current.videoSkillMode;
    delete current.videoSkillIds;
    return current;
}

// 与原方案的比较只忽略下线的选项，不重写作品、已提交的提示词或其他输入。
export function automaticCommercePlan(plan: EcommercePlan | null): EcommercePlan | null {
    if (!plan) return null;
    // A restored or cached project may contain Go nil slices. Preserve the
    // original images but never authorize a paid run from an incomplete plan.
    const validList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
    if (!validList(plan.confirmedFacts) || !validList(plan.uncertainFacts) || !validList(plan.qualityChecks)) {
        const warning = "原方案的商品事实或质检清单不完整，请重新策划后再生成。";
        return {
            ...plan,
            inputSignature: "",
            confirmedFacts: validList(plan.confirmedFacts) ? plan.confirmedFacts : [],
            uncertainFacts: validList(plan.uncertainFacts) ? plan.uncertainFacts : [],
            qualityChecks: [...(validList(plan.qualityChecks) ? plan.qualityChecks : []), warning],
        };
    }
    if (!plan.inputSignature) return plan;
    try {
        const signature = JSON.parse(plan.inputSignature);
        if (!Array.isArray(signature?.skillIds) || (!signature.skillIds.length && !signature.skillMode)) return plan;
        signature.skillIds = [];
        delete signature.skillMode;
        return { ...plan, inputSignature: JSON.stringify(signature) };
    } catch {
        return plan;
    }
}

export function projectDraft(project: EcommerceProject, mode?: "restore"): EcommerceDraft;
export function projectDraft(project: EcommerceProject, mode: "preview"): EcommerceDraft | undefined;
export function projectDraft(project: EcommerceProject, mode: "restore" | "preview" = "restore"): EcommerceDraft | undefined {
    try {
        const saved = JSON.parse(project.draftJson);
        if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("草稿格式无效");
        return { ...emptyEcommerceDraft(), ...automaticCommerceDraft(normalizeEcommerceReferenceGroups(saved)), creativeOptions: { ...defaultEcommerceCreativeOptions, ...saved.creativeOptions } };
    } catch (cause) {
        if (mode === "preview") return undefined;
        throw new EcommerceDraftParseError(project.id, cause);
    }
}

export function projectPlan(project: EcommerceProject, mode?: "restore"): EcommercePlan | null {
    try {
        const plan = JSON.parse(project.planJson);
        if (validEcommercePlanImages(plan)) return automaticCommercePlan(plan);
        if (plan?.images === null && validImageList(plan.previousImages ?? [])) return null;
        if (plan && typeof plan === "object" && !Array.isArray(plan) && !Object.keys(plan).length) return null;
    } catch {
        // 无法解析的方案与空项目分开处理。
    }
    if (mode === "restore") throw new Error("无法读取商品方案");
    return null;
}

export function listEcommerceProjects() {
    return http.get<{ projects: EcommerceProject[] }>("/ecommerce/projects").then(({ projects }) => projects || []);
}
export function listEcommerceProjectPage(page: number, pageSize: 20 | 50 | 100, q?: string, signal?: AbortSignal) {
    const query = serializeApiParams(compactApiParams({ page, pageSize, q: q?.trim() }));
    return http.get<{ projects: EcommerceProject[]; total: number; page: number; pageSize: number }>(`/ecommerce/projects?${query}`, { signal });
}
export function deleteEcommerceProjects(request: { ids?: string[]; all?: boolean; expectedTotal: number }) {
    return http.deleteWithBody<{ deleted: number }>("/ecommerce/projects", request);
}
export function createEcommerceProject() {
    return http.post<EcommerceProject>("/ecommerce/projects", {});
}
export function getEcommerceProject(id: string, options?: { history?: "active" }) {
    const suffix = options?.history ? `?history=${encodeURIComponent(options.history)}` : "";
    return http.get<EcommerceProject>(`/ecommerce/projects/${encodeURIComponent(id)}${suffix}`);
}
export type EcommerceMCPShot = { goal: string; seconds: number; description: string; camera: string; voiceover: string };
export type EcommerceMCPScript = { sharedAt: string; shots: EcommerceMCPShot[] };
function ecommerceScriptPath(projectId: string) {
    return `/ecommerce/projects/${encodeURIComponent(projectId)}/mcp-script`;
}

export function getEcommerceMCPScript(projectId: string, signal?: AbortSignal) {
    return http.get<EcommerceMCPScript>(ecommerceScriptPath(projectId), { signal });
}
export function syncEcommerceScript(projectId: string, expectedSharedAt: string, shots: EcommerceMCPShot[], signal?: AbortSignal) {
    return http.put<EcommerceMCPScript>(ecommerceScriptPath(projectId), { expectedSharedAt, shots }, { signal });
}

export function saveEcommerceProject(project: EcommerceProject, draft: EcommerceDraft, plan: EcommercePlan | null, options?: EcommerceSaveOptions) {
    return http.put<EcommerceProject>(`/ecommerce/projects/${encodeURIComponent(project.id)}`, {
        revision: project.revision,
        name: draft.productName || project.name,
        draft: automaticCommerceDraft(draft),
        // Round-mode saves never upload archived rounds. The active plan is the
        // only plan the server stores on the project row.
        ...(plan ? { plan: options?.historyMode === "rounds" ? { ...plan, previousImages: undefined } : plan } : {}),
        ...(options?.historyMode ? { historyMode: options.historyMode, advanceRound: Boolean(options.advanceRound), ...(options.activeRoundId ? { activeRoundId: options.activeRoundId } : {}) } : {}),
    });
}
/** Idempotently converts legacy inline history into round rows. 404 on older servers. */
export function convertEcommerceProjectRounds(id: string, revision: number) {
    return http.post<{ project: EcommerceProject; conversion: EcommerceRoundConversion }>(`/ecommerce/projects/${encodeURIComponent(id)}/rounds-convert`, { revision });
}
export function listEcommerceRounds(id: string, options?: { limit?: number; before?: number }) {
    const params = new URLSearchParams();
    if (options?.limit) params.set("limit", String(options.limit));
    if (options?.before) params.set("before", String(options.before));
    const query = params.toString();
    return http.get<EcommerceRoundPage>(`/ecommerce/projects/${encodeURIComponent(id)}/rounds${query ? `?${query}` : ""}`);
}
export function patchEcommerceRoundImage(projectId: string, roundId: string, imageId: string, update: { version: number; image?: EcommercePlanImage; remove?: boolean }) {
    return http.patch<EcommerceRound>(`/ecommerce/projects/${encodeURIComponent(projectId)}/rounds/${encodeURIComponent(roundId)}/images/${encodeURIComponent(imageId)}`, update);
}

export function getEcommerceSkillPrompt(skillIds: string[]) {
    if (!hasSkillLibraryAccess() || !skillIds.length) return Promise.resolve("");
    return http.post<{ prompt: string }>("/ecommerce/skills/prompt", { skillIds }).then(({ prompt }) => prompt);
}

// The analysis model is chosen by the administrator; the server rejects a
// client-supplied model for this endpoint.
export function recommendEcommerceCreativeDirections(draft: EcommerceDraft, projectId: string) {
    return http.post<EcommerceCreativeDirectionsResponse>("/ecommerce/creative-directions", {
        projectId,
        productName: draft.productName,
        category: draft.category,
        description: draft.description,
        claims: draft.claims,
        materials: draft.materials,
        colors: draft.colors,
        specifications: draft.specifications,
        platform: draft.platform,
        region: draft.region,
        language: draft.language,
        imageType: draft.imageType,
        count: draft.count,
        instruction: draft.instruction,
        style: draft.style,
        stylePrompt: draft.stylePrompt,
        referenceMode: draft.referenceMode === "detail" ? "detail" : draft.layoutReferences?.length ? "style" : draft.referenceMode,
        materialPlan: draft.typeOptions?.materialPlan || "",
        referenceCount: draft.references.length,
    });
}

/** `directionId` is a recommended direction, a library style ("preset:<key>") or "custom". */
export function selectEcommerceCreativeDirection(recommendationId: string, directionId: string, rewrite?: EcommerceStyleRewrite) {
    return http.post<EcommerceCreativeDirectionSelection>(`/ecommerce/creative-directions/${encodeURIComponent(recommendationId)}/select`, { directionId, ...rewrite });
}
