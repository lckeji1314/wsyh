import { compactApiParams, http } from "@/services/api/request";
import type { ThinkingRequest } from "@/lib/text-thinking";
import type { AiConfig } from "@/stores/use-config-store";
import { backendProviderConfig } from "@/services/api/generation-task";
import type { GenerationTask, ProviderCancelStatus, TaskStatus } from "@/services/api/task-center";

// 小说创作：长篇小说生成、改写、Living Bible世界观管理

export type NovelModelChoice = {
    logicalModelId?: string;
    channelId?: string;
    modelKey?: string;
    label?: string;
    priceLabel?: string;
};

export type NovelCapability = "text";
export type NovelLanguage = "zh-CN" | "en-US" | "ja-JP" | "ko-KR" | "fr-FR" | "de-DE";

/** Living Bible 世界观设定 */
export type NovelWorldBible = {
    coreWorldview: string;
    powerSystem: string;
    locations: string;
    timeline: string;
};

/** 角色卡片 */
export type NovelCharacter = {
    id: string;
    name: string;
    personality: string;
    goal: string;
    relationships: string;
};

/** 写作风格配置 */
export type NovelStyleConfig = {
    /** 语言风格：literary(文白)、modern(现代)、poetic(诗意) */
    languageStyle: "literary" | "modern" | "poetic";
    /** 叙事视角：first(第一人称)、third_limited(第三人称限知)、third_omniscient(第三人称全知) */
    perspective: "first" | "third_limited" | "third_omniscient";
    /** 节奏偏好：fast(快节奏)、balanced(均衡)、detailed(细腻) */
    pacing: "fast" | "balanced" | "detailed";
    /** 对话密度：high(对话密集)、medium(中等)、low(叙事为主) */
    dialogueDensity: "high" | "medium" | "low";
};

/** 小说技能引用 */
export type NovelSkillRef = { skillId: string; skillName: string; path: string };

export type NovelSettings = {
    language: NovelLanguage;
    worldBible: NovelWorldBible;
    characters: NovelCharacter[];
    styleConfig: NovelStyleConfig;
    chapterCount: number;
    wordsPerChapter: number;
    generationMode: "batch" | "sequential";
    writingSkill?: NovelSkillRef;
    model: NovelModelChoice;
    textThinking?: ThinkingRequest;
};

export type NovelStatus = "draft" | "planning" | "writing" | "completed" | "paused";

export type NovelProject = {
    id: string;
    name: string;
    genre: string;
    synopsis: string;
    status: NovelStatus;
    settings: NovelSettings;
    createdAt: string;
    updatedAt: string;
};

type NovelProjectResponse = Omit<NovelProject, "settings"> & { settingsJson: string };

function normalizeNovelProject({ settingsJson, ...project }: NovelProjectResponse): NovelProject {
    const invalidSettings = new Error(`小说“${project.name}”的设置数据无效，请联系管理员检查。`);
    let settings: NovelSettings;
    try {
        settings = JSON.parse(settingsJson);
    } catch {
        throw invalidSettings;
    }
    if (!settings || typeof settings !== "object" || !Number.isInteger(settings.chapterCount) || settings.chapterCount < 1 || !Number.isInteger(settings.wordsPerChapter) || settings.wordsPerChapter < 1) {
        throw invalidSettings;
    }
    return { ...project, settings };
}

export type NovelChapter = {
    id: string;
    projectId: string;
    number: number;
    title: string;
    outline: string;
    content: string;
    summary: string;
    summaryRevision: number;
    wordCount: number;
    status: "pending" | "draft" | "generating" | "completed" | "failed";
    revision: number;
    taskId: string;
    createdAt: string;
    updatedAt: string;
};

export type NovelChapterCandidate = {
    id: string;
    projectId: string;
    chapterId: string;
    taskId: string;
    requestId: string;
    batchId?: string;
    batchIndex?: number;
    baseRevision: number;
    revision: number;
    content: string;
    wordCount: number;
    status: "generating" | "ready" | "adopted" | "discarded" | "failed" | "cancelled";
    modelLabel: string;
    adoptedRevision?: number;
    taskStatus?: TaskStatus;
    taskError?: string;
    providerCancelStatus?: ProviderCancelStatus;
    operation?: NovelWritingOperation;
    referenceSources?: NovelReferenceSource[];
    storySources?: NovelStorySource[];
    refinement?: NovelChapterRefinement;
    createdAt: string;
    updatedAt: string;
};

export type NovelChapterVersion = {
    id: string;
    chapterId: string;
    revision: number;
    number: number;
    title: string;
    outline: string;
    content: string;
    summary: string;
    summaryRevision: number;
    reason: string;
    createdAt: string;
};

export type NovelChapterWorkspace = {
    chapter: NovelChapter;
    candidates: NovelChapterCandidate[];
    versions: NovelChapterVersion[];
    batches: NovelChapterBatch[];
};
export type NovelChapterBatch = Omit<NovelPlanBatch, "nodeId"> & { chapterId: string };
export type NovelChapterBatchPreview = NovelPlanBatchPreview;

export type NovelWritingContext = {
    currentChapter: boolean;
    previousChapterIds: string[];
    summaryChapterIds: string[];
    characterIds: string[];
    worldFields: (keyof NovelWorldBible)[];
    snippets: { id: string; title: string; content: string }[];
    planNodeIds?: string[];
    useDraftRefs?: NovelPlanDraftRef[];
    referenceRefs?: NovelReferenceRef[];
    storyRefs?: NovelStoryRef[];
};

export type NovelWritingOperation = {
    kind: "generate" | "expand" | "shorten" | "rewrite" | "perspective" | "dialogue" | "pacing" | "complete" | "summarize";
    applicationMode: "replace_chapter" | "replace_selection" | "insert" | "append" | "summary";
    instruction: string;
    selection?: { from: number; to: number; text: string };
    context: NovelWritingContext;
    maxOutputTokens?: number;
    auditRef?: { reportId: string; issueId: string };
};

export type NovelWritingPreview = {
    prompt: string;
    references: { kind: string; id: string; title: string; revision?: number; characters: number; referenceSource?: NovelReferenceSource; storySource?: NovelStorySource }[];
    inputCharacters: number;
    estimatedMicrocredits: number | null;
    billingMode: string;
    budgetSupported: boolean;
};

export type NovelWorkflowPhase = "generate" | "audit" | "adopt" | "extract_story" | "review_story" | "next_chapter";
export type NovelWorkflowStatus = "running" | "paused" | "waiting_author" | "blocked" | "completed" | "cancelled";
export type NovelWorkflowStop = "candidate" | "audit" | "chapter" | "range";
export type NovelWorkflowAction = "pause" | "resume" | "stop" | "retry" | "use_current";
export type NovelWorkflow = {
    id: string;
    projectId: string;
    requestId: string;
    revision: number;
    status: NovelWorkflowStatus;
    phase: NovelWorkflowPhase;
    chapterIds: string[];
    currentIndex: number;
    chapterId: string;
    currentTaskId?: string;
    candidateId?: string;
    reportId?: string;
    analysisId?: string;
    stopAfter: NovelWorkflowStop;
    budgetMicrocredits: number;
    pauseRequested: boolean;
    useCurrent: boolean;
    reason: string;
    message: string;
    createdAt: string;
    updatedAt: string;
};
export type NovelWorkflowStep = {
    id: string;
    chapterId: string;
    phase: NovelWorkflowPhase;
    attempt: number;
    status: string;
    taskId: string;
    candidateId?: string;
    reportId?: string;
    analysisId?: string;
    sourceRevision: number;
    estimatedMicrocredits: number;
    chargeLimitMicrocredits: number;
    error?: string;
    createdAt: string;
    updatedAt: string;
};
export type NovelWorkflowView = {
    workflow: NovelWorkflow;
    steps: NovelWorkflowStep[];
    model: NovelModelChoice;
    maxOutputTokens: number;
    checks: NovelAuditCheck[];
    instruction: string;
    writingContext: NovelWritingContext;
    spentMicrocredits: number;
    heldMicrocredits: number;
    frozenMicrocredits: number;
    remainingMicrocredits: number;
    providerCancelStatus?: ProviderCancelStatus;
};
export type CreateNovelWorkflowInput = {
    requestId: string;
    chapterIds: string[];
    model: NovelModelChoice;
    budgetMicrocredits: number;
    maxOutputTokens: number;
    checks: NovelAuditCheck[];
    writingContext: NovelWritingContext;
    instruction: string;
    stopAfter: NovelWorkflowStop;
    previewToken?: string;
};
export type NovelWorkflowPreview = {
    previewToken: string;
    expiresAt: string;
    chapterCount: number;
    taskCount: number;
    firstChapterId: string;
    preview: NovelWritingPreview;
    budgetMicrocredits: number;
    contextPolicy: string;
    auditCoverage?: NovelAuditCoverage[];
    highIssueCount?: number;
};
export type ControlNovelWorkflowInput = { revision: number; action: NovelWorkflowAction; previewToken?: string; budgetMicrocredits?: number };

function novelWorkflowPath(projectId: string, workflowId?: string) {
    const base = `/novels/${encodeURIComponent(projectId)}/workflows`;
    return workflowId ? `${base}/${encodeURIComponent(workflowId)}` : base;
}

export function getNovelWorkflows(projectId: string, signal?: AbortSignal) {
    return http.get<NovelWorkflowView[]>(novelWorkflowPath(projectId), { signal });
}

export function getNovelWorkflow(projectId: string, workflowId: string, signal?: AbortSignal) {
    return http.get<NovelWorkflowView>(novelWorkflowPath(projectId, workflowId), { signal });
}

export function previewNovelWorkflow(projectId: string, input: CreateNovelWorkflowInput, executionConfig: AiConfig, signal?: AbortSignal) {
    const config = backendProviderConfig({ ...executionConfig, taskWorkflowProvider: "model" }, "text");
    return http.post<NovelWorkflowPreview>(`${novelWorkflowPath(projectId)}/preview`, { ...input, config }, { signal });
}

export function createNovelWorkflow(projectId: string, input: CreateNovelWorkflowInput, executionConfig: AiConfig) {
    const config = backendProviderConfig({ ...executionConfig, taskWorkflowProvider: "model" }, "text");
    return http.post<NovelWorkflowView>(novelWorkflowPath(projectId), { ...input, config });
}

export function previewNovelWorkflowControl(projectId: string, workflowId: string, input: ControlNovelWorkflowInput, signal?: AbortSignal) {
    return http.post<NovelWorkflowPreview>(`${novelWorkflowPath(projectId, workflowId)}/preview`, input, { signal });
}

export function controlNovelWorkflow(projectId: string, workflowId: string, input: ControlNovelWorkflowInput) {
    return http.post<NovelWorkflowView>(`${novelWorkflowPath(projectId, workflowId)}/control`, input);
}

export type NovelChapterRefinement = {
    sourceCandidateId: string;
    sourceRevision: number;
    baseRevision: number;
    contentHash: string;
    content: string;
    operation?: NovelWritingOperation;
    instruction: string;
    modelLabel: string;
    createdAt: string;
    referenceSources?: NovelReferenceSource[];
    storySources?: NovelStorySource[];
};

export type SaveNovelChapterInput = Pick<NovelChapter, "title" | "outline" | "content" | "revision"> & { number?: number; summary?: string };
export type GenerateNovelCandidateInput = {
    revision: number;
    requestId: string;
    model?: NovelModelChoice;
    budgetMicrocredits?: number;
    operation?: NovelWritingOperation;
    sourceCandidate?: { id: string; revision: number };
};
export type GenerateNovelChapterBatchInput = Pick<GenerateNovelCandidateInput, "revision" | "requestId" | "budgetMicrocredits"> & {
    operation: NovelWritingOperation;
    models: GenerateNovelPlanBatchInput["models"];
};
export type NovelChapterBatchResult = { batch: NovelChapterBatch; candidates: NovelChapterCandidate[]; tasks: GenerationTask[] };

export function prepareNovelChapterBatchInput(input: Omit<GenerateNovelChapterBatchInput, "models">, models: { model: NovelModelChoice; config: AiConfig }[]): GenerateNovelChapterBatchInput {
    return structuredClone({ ...input, models: models.map(({ model, config }) => ({ model, config: backendProviderConfig({ ...config, taskWorkflowProvider: "model" }, "text") })) });
}

export type CreateNovelInput = {
    name: string;
    genre: string;
    synopsis: string;
    settings: Partial<NovelSettings>;
    budgetMicrocredits: number;
    start: boolean;
};

export type NovelEstimateInput = {
    chapterCount: number;
    wordsPerChapter: number;
    model: NovelModelChoice;
};

export type NovelEstimate = {
    totalWords: number;
    minMicrocredits: number;
    maxMicrocredits: number;
};

/** 保存小说草稿 */
export async function saveNovelDraft(projectId: string, input: CreateNovelInput, executionConfig?: AiConfig) {
    const config = input.start && executionConfig ? backendProviderConfig({ ...executionConfig, taskWorkflowProvider: "model" }, "text") : undefined;
    const project = await http.put<NovelProjectResponse>(`/novels/${projectId}/draft`, { ...input, ...(config ? { config } : {}) });
    return normalizeNovelProject(project);
}

export async function updateNovelSettings(projectId: string, input: { name: string; genre: string; synopsis: string; settings: Partial<NovelSettings>; expectedUpdatedAt: string }): Promise<NovelProject> {
    const project = await http.patch<NovelProjectResponse>(`/novels/${projectId}/settings`, input);
    return normalizeNovelProject(project);
}

/** 预估小说生成成本 */
export async function estimateNovel(input: NovelEstimateInput) {
    return http.post<NovelEstimate>("/novels/estimate", input);
}

/** 创建小说项目 */
export async function createNovel(input: CreateNovelInput, executionConfig?: AiConfig) {
    const config = input.start && executionConfig ? backendProviderConfig({ ...executionConfig, taskWorkflowProvider: "model" }, "text") : undefined;
    const project = await http.post<NovelProjectResponse>("/novels", { ...input, ...(config ? { config } : {}) });
    return normalizeNovelProject(project);
}

/** 获取小说项目列表 */
export async function getNovelProjects(params?: { status?: NovelStatus; page?: number; pageSize?: number }, signal?: AbortSignal) {
    const data = await http.get<{ projects: NovelProjectResponse[] | null; total: number }>("/novels", { params: compactApiParams(params || {}), signal });
    return { ...data, projects: (data.projects ?? []).map(normalizeNovelProject) };
}

/** 获取小说项目详情 */
export async function getNovelProject(projectId: string, signal?: AbortSignal) {
    const data = await http.get<{ project: NovelProjectResponse; chapters: NovelChapter[] | null }>(`/novels/${projectId}`, { signal });
    return { ...data, project: normalizeNovelProject(data.project), chapters: data.chapters ?? [] };
}

export function deleteNovelProject(projectId: string) {
    return http.delete<{ deleted: boolean }>(`/novels/${encodeURIComponent(projectId)}`);
}

function chapterPath(projectId: string, chapterId: string) {
    return `/novels/${encodeURIComponent(projectId)}/chapters/${encodeURIComponent(chapterId)}`;
}

export function createNovelChapter(projectId: string, input: Partial<Pick<NovelChapter, "title" | "outline" | "content">> = {}) {
    return http.post<NovelChapter>(`/novels/${encodeURIComponent(projectId)}/chapters`, input);
}

export function saveNovelChapter(projectId: string, chapterId: string, input: SaveNovelChapterInput) {
    return http.put<NovelChapter>(chapterPath(projectId, chapterId), input);
}

export async function getNovelChapterWorkspace(projectId: string, chapterId: string, signal?: AbortSignal): Promise<NovelChapterWorkspace> {
    const data = await http.get<NovelChapterWorkspace>(`${chapterPath(projectId, chapterId)}/workspace`, { signal });
    return { ...data, candidates: data.candidates ?? [], versions: data.versions ?? [], batches: data.batches ?? [] };
}

export function previewNovelChapterBatch(projectId: string, chapterId: string, input: GenerateNovelChapterBatchInput, signal?: AbortSignal) {
    return http.post<NovelChapterBatchPreview>(`${chapterPath(projectId, chapterId)}/batches/preview`, input, { signal });
}

export function generateNovelChapterBatch(projectId: string, chapterId: string, input: GenerateNovelChapterBatchInput) {
    return http.post<NovelChapterBatchResult>(`${chapterPath(projectId, chapterId)}/batches`, input);
}

export function generateNovelCandidate(projectId: string, chapterId: string, input: GenerateNovelCandidateInput, executionConfig: AiConfig) {
    const config = backendProviderConfig({ ...executionConfig, taskWorkflowProvider: "model" }, "text");
    return http.post<{ candidate: NovelChapterCandidate; task: GenerationTask }>(`${chapterPath(projectId, chapterId)}/generate`, { ...input, config });
}

export function previewNovelWriting(projectId: string, chapterId: string, input: Omit<GenerateNovelCandidateInput, "requestId">, executionConfig: AiConfig, signal?: AbortSignal) {
    const config = backendProviderConfig({ ...executionConfig, taskWorkflowProvider: "model" }, "text");
    return http.post<NovelWritingPreview>(`${chapterPath(projectId, chapterId)}/preview`, { ...input, config }, { signal });
}

export function saveNovelCandidate(projectId: string, chapterId: string, candidateId: string, input: { revision: number; content: string }) {
    return http.put<NovelChapterCandidate>(`${chapterPath(projectId, chapterId)}/candidates/${encodeURIComponent(candidateId)}`, input);
}

export function adoptNovelCandidate(projectId: string, chapterId: string, candidateId: string, input: { revision: number; chapterRevision: number; acceptStale?: boolean }) {
    return http.post<{ chapter: NovelChapter; candidate: NovelChapterCandidate }>(`${chapterPath(projectId, chapterId)}/candidates/${encodeURIComponent(candidateId)}/adopt`, input);
}

export function discardNovelCandidate(projectId: string, chapterId: string, candidateId: string, input: { revision: number }) {
    return http.post<NovelChapterCandidate>(`${chapterPath(projectId, chapterId)}/candidates/${encodeURIComponent(candidateId)}/discard`, input);
}

export function restoreNovelChapterVersion(projectId: string, chapterId: string, versionId: string, input: { revision: number }) {
    return http.post<NovelChapter>(`${chapterPath(projectId, chapterId)}/versions/${encodeURIComponent(versionId)}/restore`, input);
}

export type NovelPlanKind = "direction" | "world" | "character" | "location" | "organization" | "relationship" | "outline" | "volume" | "unit" | "chapter";
export type NovelPlanDraft = {
    title: string;
    fields: Record<string, string>;
    parentId: string;
    referenceIds: string[];
    referenceRefs?: NovelReferenceRef[];
    chapterId: string;
    strategy: "free" | "three_act" | "nine_lines" | "web_serial";
    instruction: string;
};
export type NovelPlanReference = { nodeId: string; revision: number; source: "confirmed" | "draft"; title?: string; characters?: number };
export type NovelPlanIssue = { nodeId: string; title: string; revision: number; confirmedRevision: number; reason: "unconfirmed" | "changed" | "stale" };
export type NovelPlanNode = {
    id: string;
    projectId: string;
    kind: NovelPlanKind;
    revision: number;
    confirmedRevision: number;
    draft: NovelPlanDraft;
    confirmed: NovelPlanDraft | null;
    upstreamRefs: NovelPlanReference[];
    confirmedUpstreamRefs: NovelPlanReference[];
    issues: NovelPlanIssue[];
    createdAt: string;
    updatedAt: string;
};
export type NovelPlanSchema = { kind: NovelPlanKind; label: string; description: string; parentKinds: NovelPlanKind[]; fields: { key: string; label: string }[] };
export type NovelPlanning = { nodes: NovelPlanNode[]; schemas: NovelPlanSchema[]; strategies: { id: NovelPlanDraft["strategy"]; label: string; description: string }[] };
export type NovelPlanRefinement = {
    sourceCandidateId: string;
    sourceRevision: number;
    baseRevision: number;
    contentHash: string;
    title: string;
    fields: Record<string, string>;
    scope: string[];
    instruction: string;
    modelLabel: string;
    createdAt: string;
    upstreamRefs: NovelPlanReference[];
    referenceSources?: NovelReferenceSource[];
};
export type NovelPlanCandidate = {
    id: string;
    projectId: string;
    nodeId: string;
    taskId: string;
    requestId: string;
    batchId?: string;
    batchIndex?: number;
    baseRevision: number;
    revision: number;
    title: string;
    fields: Record<string, string>;
    scope: string[];
    upstreamRefs: NovelPlanReference[];
    status: "generating" | "ready" | "invalid" | "adopted" | "discarded" | "failed" | "cancelled";
    referenceSources?: NovelReferenceSource[];
    refinement?: NovelPlanRefinement;
    error: string;
    modelLabel: string;
    taskStatus?: TaskStatus;
    taskError?: string;
    providerCancelStatus?: ProviderCancelStatus;
    createdAt: string;
    updatedAt: string;
};
export type NovelPlanVersion = { id: string; nodeId: string; revision: number; draft: NovelPlanDraft; upstreamRefs: NovelPlanReference[]; reason: string; createdAt: string };
export type NovelPlanBatch = {
    id: string;
    projectId: string;
    nodeId: string;
    requestId: string;
    baseRevision: number;
    candidateCount: number;
    budgetMicrocredits: number;
    estimatedMicrocredits: number | null;
    createdAt: string;
    status: "running" | "completed" | "partial" | "failed" | "cancelled";
    activeCount: number;
    completedCount: number;
    failedCount: number;
    cancelledCount: number;
};
export type NovelPlanWorkspace = { node: NovelPlanNode; candidates: NovelPlanCandidate[]; versions: NovelPlanVersion[]; batches: NovelPlanBatch[] };
export type NovelPlanDraftRef = { id: string; revision: number };
export type GenerateNovelPlanInput = {
    instruction?: string;
    referenceRefs?: NovelReferenceRef[] | null;
    revision: number;
    requestId: string;
    model?: NovelModelChoice;
    budgetMicrocredits?: number;
    maxOutputTokens?: number;
    scope?: string[];
    useDraftRefs?: NovelPlanDraftRef[];
    sourceCandidate?: { id: string; revision: number };
    refinementInstruction?: string;
};
export type GenerateNovelPlanBatchInput = Pick<GenerateNovelPlanInput, "revision" | "requestId" | "budgetMicrocredits" | "maxOutputTokens" | "scope" | "useDraftRefs"> & {
    models: { model: NovelModelChoice; config: ReturnType<typeof backendProviderConfig> }[];
};
export type NovelPlanBatchPreview = NovelWritingPreview & {
    models: { index: number; modelLabel: string; billingMode: string; estimatedMicrocredits: number | null }[];
    taskCount: number;
};
export type NovelPlanBatchResult = { batch: NovelPlanBatch; candidates: NovelPlanCandidate[]; tasks: GenerationTask[] };

export function prepareNovelPlanBatchInput(input: Omit<GenerateNovelPlanBatchInput, "models">, models: { model: NovelModelChoice; config: AiConfig }[]): GenerateNovelPlanBatchInput {
    return structuredClone({ ...input, models: models.map(({ model, config }) => ({ model, config: backendProviderConfig({ ...config, taskWorkflowProvider: "model" }, "text") })) });
}

function planningPath(projectId: string, nodeId?: string) {
    const base = `/novels/${encodeURIComponent(projectId)}/planning`;
    return nodeId ? `${base}/nodes/${encodeURIComponent(nodeId)}` : base;
}

export async function getNovelPlanning(projectId: string, signal?: AbortSignal): Promise<NovelPlanning> {
    const data = await http.get<NovelPlanning>(planningPath(projectId), { signal });
    return { ...data, nodes: data.nodes ?? [] };
}

export function createNovelPlanNode(projectId: string, input: { kind: NovelPlanKind; draft: NovelPlanDraft }) {
    return http.post<NovelPlanNode>(`${planningPath(projectId)}/nodes`, input);
}

export async function getNovelPlanWorkspace(projectId: string, nodeId: string, signal?: AbortSignal): Promise<NovelPlanWorkspace> {
    const data = await http.get<NovelPlanWorkspace>(planningPath(projectId, nodeId), { signal });
    return { ...data, candidates: data.candidates ?? [], versions: data.versions ?? [], batches: data.batches ?? [] };
}

export function saveNovelPlanNode(projectId: string, nodeId: string, input: { revision: number; draft: NovelPlanDraft }) {
    return http.put<NovelPlanNode>(planningPath(projectId, nodeId), input);
}

export function confirmNovelPlanNode(projectId: string, nodeId: string, input: { revision: number; useDraftRefs?: NovelPlanDraftRef[] }) {
    return http.post<NovelPlanNode>(`${planningPath(projectId, nodeId)}/confirm`, input);
}

export function applyNovelPlanToChapter(projectId: string, nodeId: string, input: { revision: number; chapterRevision: number }) {
    return http.post<NovelChapter>(`${planningPath(projectId, nodeId)}/apply-to-chapter`, input);
}

export function previewNovelPlan(projectId: string, nodeId: string, input: Omit<GenerateNovelPlanInput, "requestId">, executionConfig: AiConfig, signal?: AbortSignal) {
    const config = backendProviderConfig({ ...executionConfig, taskWorkflowProvider: "model" }, "text");
    return http.post<NovelWritingPreview>(`${planningPath(projectId, nodeId)}/preview`, { ...input, config }, { signal });
}

export function generateNovelPlan(projectId: string, nodeId: string, input: GenerateNovelPlanInput, executionConfig: AiConfig) {
    const config = backendProviderConfig({ ...executionConfig, taskWorkflowProvider: "model" }, "text");
    return http.post<{ candidate: NovelPlanCandidate; task: GenerationTask }>(`${planningPath(projectId, nodeId)}/generate`, { ...input, config });
}

export function previewNovelPlanBatch(projectId: string, nodeId: string, input: GenerateNovelPlanBatchInput, signal?: AbortSignal) {
    return http.post<NovelPlanBatchPreview>(`${planningPath(projectId, nodeId)}/batches/preview`, input, { signal });
}

export function generateNovelPlanBatch(projectId: string, nodeId: string, input: GenerateNovelPlanBatchInput) {
    return http.post<NovelPlanBatchResult>(`${planningPath(projectId, nodeId)}/batches`, input);
}

export function saveNovelPlanCandidate(projectId: string, nodeId: string, candidateId: string, input: { revision: number; title: string; fields: Record<string, string> }) {
    return http.put<NovelPlanCandidate>(`${planningPath(projectId, nodeId)}/candidates/${encodeURIComponent(candidateId)}`, input);
}

export function adoptNovelPlanCandidate(projectId: string, nodeId: string, candidateId: string, input: { revision: number; nodeRevision: number }) {
    return http.post<{ node: NovelPlanNode; candidate: NovelPlanCandidate }>(`${planningPath(projectId, nodeId)}/candidates/${encodeURIComponent(candidateId)}/adopt`, input);
}

export function discardNovelPlanCandidate(projectId: string, nodeId: string, candidateId: string, input: { revision: number }) {
    return http.post<NovelPlanCandidate>(`${planningPath(projectId, nodeId)}/candidates/${encodeURIComponent(candidateId)}/discard`, input);
}

export function restoreNovelPlanVersion(projectId: string, nodeId: string, versionId: string, input: { revision: number }) {
    return http.post<NovelPlanNode>(`${planningPath(projectId, nodeId)}/versions/${encodeURIComponent(versionId)}/restore`, input);
}

export type NovelReferenceStructureKind = "unit" | "volume" | "book" | "characters";
export type NovelReferenceKind = "chapter" | "method" | "style" | NovelReferenceStructureKind;
export type NovelReferenceInputRef = { entryId: string; revision: number };
export type NovelReferenceStructureInput = { kind: NovelReferenceStructureKind; title: string; inputRefs: NovelReferenceInputRef[] };
export type NovelReferenceRef = { entryId: string; revision: number; mode: "method" | "style" | "rhythm" | "structure" | "character"; purpose?: string };
export type NovelReferenceSource = NovelReferenceRef & {
    targetKind?: NovelPlanKind;
    kind?: NovelReferenceKind;
    chapterIds?: string[];
    inputRefs?: NovelReferenceInputRef[];
    bookId: string;
    bookTitle: string;
    chapterId: string;
    chapterNumber: number;
    sourceRevision: number;
    sourceHash: string;
    title: string;
    fields: Record<string, string>;
};
export type NovelReferenceSchema = { kind: NovelReferenceKind; label: string; fields: { key: string; label: string }[] };
export type NovelReferenceBook = {
    id: string;
    projectId: string;
    title: string;
    fileName: string;
    revision: number;
    chapterCount: number;
    createdAt: string;
    updatedAt: string;
};
export type NovelReferenceChapterSummary = { id: string; bookId: string; number: number; title: string; revision: number; contentHash: string; wordCount: number };
export type NovelReferenceChapter = NovelReferenceChapterSummary & { content: string };
export type NovelReferenceEntrySummary = {
    id: string;
    projectId: string;
    bookId: string;
    chapterId: string;
    chapterNumber: number;
    chapterIds: string[];
    inputRefs: NovelReferenceInputRef[];
    stale: boolean;
    kind: NovelReferenceKind;
    title: string;
    revision: number;
    reviewedRevision: number;
    status: "generating" | "ready" | "invalid" | "failed" | "cancelled";
    runId: string;
    taskId: string;
    sourceRevision: number;
    sourceHash: string;
    coverage: { mode: "full" | "derived"; inputCharacters: number; totalCharacters: number };
    error: string;
    modelLabel: string;
    createdAt: string;
    updatedAt: string;
};
export type NovelReferenceEvidence = { chapterId?: string; quote: string; note: string; match: "exact" | "missing" | "inference" };
export type NovelReferenceEntry = NovelReferenceEntrySummary & { fields: Record<string, string>; evidence: NovelReferenceEvidence[] };
export type NovelReferenceEntryVersion = {
    id: string;
    entryId: string;
    revision: number;
    reviewedRevision: number;
    chapterIds: string[];
    inputRefs: NovelReferenceInputRef[];
    title: string;
    fields: Record<string, string>;
    evidence: NovelReferenceEvidence[];
    createdAt: string;
};
export type NovelReferenceRun = {
    id: string;
    bookId: string;
    stage: "chapter" | "structure";
    chapterIds: string[];
    taskIds: string[];
    kinds: NovelReferenceKind[];
    mode: "missing" | "regenerate";
    status: "running" | "succeeded" | "partial" | "failed" | "cancelled";
    total: number;
    completed: number;
    failed: number;
    cancelled: number;
    budgetMicrocredits: number;
    estimatedMicrocredits: number | null;
    createdAt: string;
    updatedAt: string;
};
export type NovelReferences = { books: NovelReferenceBook[]; schemas: NovelReferenceSchema[] };
export type NovelReferenceBookWorkspace = { book: NovelReferenceBook; chapters: NovelReferenceChapterSummary[]; runs: NovelReferenceRun[]; entries: NovelReferenceEntrySummary[] };
export type NovelReferenceEntryWorkspace = { entry: NovelReferenceEntry; versions: NovelReferenceEntryVersion[] };
export type ImportNovelReferenceInput = { requestId: string; title: string; fileName: string; chapters: { number: number; title: string; content: string }[] };
export type SaveNovelReferenceEntryInput = { revision: number; title: string; fields: Record<string, string>; evidence: Pick<NovelReferenceEvidence, "chapterId" | "quote" | "note">[] };
export type AnalyzeNovelReferenceInput = {
    requestId: string;
    chapterIds: string[];
    kinds: NovelReferenceKind[];
    mode: "missing" | "regenerate";
    structure?: NovelReferenceStructureInput;
    model?: NovelModelChoice;
    budgetMicrocredits?: number;
    maxOutputTokens?: number;
};
export type NovelReferencePreview = {
    stage: "chapter" | "structure";
    chapters: { chapterId: string; number: number; title: string; kinds: NovelReferenceKind[]; inputCharacters: number; estimatedMicrocredits: number | null }[];
    skippedChapterIds: string[];
    estimatedMicrocredits: number | null;
    budgetSupported: boolean;
    billingMode: string;
    taskCount: number;
};

function referencePath(projectId: string) {
    return `/novels/${encodeURIComponent(projectId)}/references`;
}

export async function getNovelReferences(projectId: string, signal?: AbortSignal): Promise<NovelReferences> {
    const data = await http.get<NovelReferences>(referencePath(projectId), { signal });
    return { ...data, books: data.books ?? [], schemas: data.schemas ?? [] };
}

export function importNovelReferenceBook(projectId: string, input: ImportNovelReferenceInput) {
    return http.post<NovelReferenceBook>(`${referencePath(projectId)}/books`, input);
}

export async function getNovelReferenceBook(projectId: string, bookId: string, signal?: AbortSignal): Promise<NovelReferenceBookWorkspace> {
    const data = await http.get<NovelReferenceBookWorkspace>(`${referencePath(projectId)}/books/${encodeURIComponent(bookId)}`, { signal });
    return { ...data, chapters: data.chapters ?? [], entries: data.entries ?? [], runs: data.runs ?? [] };
}

export function getNovelReferenceChapter(projectId: string, bookId: string, chapterId: string, signal?: AbortSignal) {
    return http.get<NovelReferenceChapter>(`${referencePath(projectId)}/books/${encodeURIComponent(bookId)}/chapters/${encodeURIComponent(chapterId)}`, { signal });
}

export function previewNovelReferenceAnalysis(projectId: string, bookId: string, input: Omit<AnalyzeNovelReferenceInput, "requestId">, executionConfig: AiConfig, signal?: AbortSignal) {
    const config = backendProviderConfig({ ...executionConfig, taskWorkflowProvider: "model" }, "text");
    return http.post<NovelReferencePreview>(`${referencePath(projectId)}/books/${encodeURIComponent(bookId)}/preview`, { ...input, config }, { signal });
}

export function analyzeNovelReferences(projectId: string, bookId: string, input: AnalyzeNovelReferenceInput, executionConfig: AiConfig) {
    const config = backendProviderConfig({ ...executionConfig, taskWorkflowProvider: "model" }, "text");
    return http.post<{ run: NovelReferenceRun; tasks: GenerationTask[] }>(`${referencePath(projectId)}/books/${encodeURIComponent(bookId)}/analyze`, { ...input, config });
}

export async function getNovelReferenceEntry(projectId: string, entryId: string, signal?: AbortSignal): Promise<NovelReferenceEntryWorkspace> {
    const data = await http.get<NovelReferenceEntryWorkspace>(`${referencePath(projectId)}/entries/${encodeURIComponent(entryId)}`, { signal });
    return { ...data, versions: data.versions ?? [] };
}

export function saveNovelReferenceEntry(projectId: string, entryId: string, input: SaveNovelReferenceEntryInput) {
    return http.put<NovelReferenceEntry>(`${referencePath(projectId)}/entries/${encodeURIComponent(entryId)}`, input);
}

export function reviewNovelReferenceEntry(projectId: string, entryId: string, input: { revision: number }) {
    return http.post<NovelReferenceEntry>(`${referencePath(projectId)}/entries/${encodeURIComponent(entryId)}/review`, input);
}

export function reprocessNovelReferenceRun(projectId: string, runId: string) {
    return http.post<NovelReferenceRun>(`${referencePath(projectId)}/runs/${encodeURIComponent(runId)}/reprocess`, {});
}

export function cancelNovelReferenceRun(projectId: string, runId: string) {
    return http.post<NovelReferenceRun>(`${referencePath(projectId)}/runs/${encodeURIComponent(runId)}/cancel`, {});
}

export type NovelStoryCategory = "state" | "character" | "knowledge" | "relationship" | "foreshadow" | "event";
export type NovelStoryEvidence = { quote: string; from: number; to: number; match: "exact" | "missing" };
export type NovelStoryItem = {
    id: string;
    category: string;
    title: string;
    content: string;
    basis: string;
    origin: "ai" | "author";
    evidence: NovelStoryEvidence[];
};
export type SaveNovelStoryItem = Omit<NovelStoryItem, "origin" | "evidence"> & { evidence: { quote: string }[] };
export type NovelStoryAnalysisSummary = {
    id: string;
    projectId: string;
    chapterId: string;
    chapterNumber: number;
    chapterTitle: string;
    taskId: string;
    requestId: string;
    sourceRevision: number;
    sourceContentHash: string;
    revision: number;
    reviewedRevision: number;
    status: "generating" | "ready" | "invalid" | "failed" | "cancelled";
    error: string;
    modelLabel: string;
    createdAt: string;
    updatedAt: string;
    stale: boolean;
    itemCount: number;
    taskStatus?: TaskStatus;
    providerCancelStatus?: ProviderCancelStatus;
};
export type NovelStoryAnalysis = NovelStoryAnalysisSummary & { items: NovelStoryItem[] };
export type NovelStoryVersion = { id: string; analysisId: string; revision: number; reviewedRevision: number; items: NovelStoryItem[]; createdAt: string };
export type NovelStoryWorkspace = { analysis: NovelStoryAnalysis; versions: NovelStoryVersion[]; sourceContent: string; sourceAvailable: boolean };
export type NovelStory = { analyses: NovelStoryAnalysisSummary[]; categories: { id: NovelStoryCategory; label: string }[] };
export type NovelStoryRef = { analysisId: string; revision: number };
export type NovelStorySource = Pick<NovelStoryAnalysis, "chapterId" | "chapterNumber" | "chapterTitle" | "sourceRevision" | "sourceContentHash" | "items"> & NovelStoryRef;
export type GenerateNovelStoryInput = { revision: number; requestId: string; model?: NovelModelChoice; budgetMicrocredits?: number; maxOutputTokens?: number };

function storyPath(projectId: string, analysisId?: string) {
    const path = `/novels/${encodeURIComponent(projectId)}/story`;
    return analysisId ? `${path}/analyses/${encodeURIComponent(analysisId)}` : path;
}

export function getNovelStory(projectId: string, signal?: AbortSignal) {
    return http.get<NovelStory>(storyPath(projectId), { signal });
}

export function getNovelStoryAnalysis(projectId: string, analysisId: string, signal?: AbortSignal) {
    return http.get<NovelStoryWorkspace>(storyPath(projectId, analysisId), { signal });
}

export function previewNovelStory(projectId: string, chapterId: string, input: Omit<GenerateNovelStoryInput, "requestId">, executionConfig: AiConfig, signal?: AbortSignal) {
    const config = backendProviderConfig({ ...executionConfig, taskWorkflowProvider: "model" }, "text");
    return http.post<NovelWritingPreview>(`/novels/${encodeURIComponent(projectId)}/chapters/${encodeURIComponent(chapterId)}/story/preview`, { ...input, config }, { signal });
}

export function generateNovelStory(projectId: string, chapterId: string, input: GenerateNovelStoryInput, executionConfig: AiConfig) {
    const config = backendProviderConfig({ ...executionConfig, taskWorkflowProvider: "model" }, "text");
    return http.post<{ analysis: NovelStoryAnalysis; task: GenerationTask }>(`/novels/${encodeURIComponent(projectId)}/chapters/${encodeURIComponent(chapterId)}/story/generate`, { ...input, config });
}

export function saveNovelStoryAnalysis(projectId: string, analysisId: string, input: { revision: number; items: SaveNovelStoryItem[] }) {
    return http.put<NovelStoryAnalysis>(storyPath(projectId, analysisId), input);
}

export function reviewNovelStoryAnalysis(projectId: string, analysisId: string, input: { revision: number }) {
    return http.post<NovelStoryAnalysis>(`${storyPath(projectId, analysisId)}/review`, input);
}

export function reprocessNovelStoryAnalysis(projectId: string, analysisId: string) {
    return http.post<NovelStoryAnalysis>(`${storyPath(projectId, analysisId)}/reprocess`, {});
}

export type NovelAuditCheck = "outline" | "character" | "knowledge" | "timeline" | "foreshadow" | "repetition" | "style";
export type NovelAuditCoverage = { check: string; status: "checked" | "limited" | "not_checked"; reason: string };
export type NovelAuditPlanSource = { nodeId: string; revision: number; kind: NovelPlanKind; title: string; draft: NovelPlanDraft };
export type NovelAuditEvidence = { source: "current" | "candidate" | "planning" | "story"; sourceId: string; itemId?: string; field?: string; quote: string; from: number; to: number; match: "exact" | "missing" };
export type NovelAuditIssue = {
    id: string;
    check: string;
    severity: "high" | "medium" | "low";
    title: string;
    description: string;
    suggestion: string;
    evidence: NovelAuditEvidence[];
    status: "open" | "addressed" | "dismissed";
    note: string;
};
export type NovelAuditReport = {
    id: string;
    projectId: string;
    chapterId: string;
    taskId: string;
    requestId: string;
    sourceRevision: number;
    sourceCandidateId?: string;
    sourceCandidateRevision?: number;
    sourceContentHash: string;
    sourceChapterNumber: number;
    revision: number;
    status: "generating" | "ready" | "invalid" | "failed" | "cancelled";
    error: string;
    modelLabel: string;
    checks: string[];
    planNodeIds: string[];
    planSources: NovelAuditPlanSource[];
    storySources: NovelStorySource[];
    issues: NovelAuditIssue[];
    coverage: NovelAuditCoverage[];
    stale: boolean;
    staleReasons: string[];
    issueCount: number;
    taskStatus?: TaskStatus;
    providerCancelStatus?: ProviderCancelStatus;
    createdAt: string;
    updatedAt: string;
};
export type NovelAuditWorkspace = { report: NovelAuditReport; sourceContent: string; sourceAvailable: boolean };
export type NovelAuditPreview = NovelWritingPreview & { sourcesHash: string; coverage: NovelAuditCoverage[]; planSources: NovelAuditPlanSource[]; storySources: NovelStorySource[] };
export type GenerateNovelAuditInput = {
    revision: number;
    candidateId?: string;
    candidateRevision?: number;
    requestId: string;
    sourcesHash: string;
    checks: NovelAuditCheck[];
    planNodeIds: string[];
    storyRefs: NovelStoryRef[];
    model?: NovelModelChoice;
    budgetMicrocredits?: number;
    maxOutputTokens?: number;
};

function auditReportPath(projectId: string, reportId: string) {
    return `/novels/${encodeURIComponent(projectId)}/audit/reports/${encodeURIComponent(reportId)}`;
}

export function getNovelAudits(projectId: string, chapterId: string, signal?: AbortSignal) {
    return http.get<{ reports: NovelAuditReport[] }>(`/novels/${encodeURIComponent(projectId)}/chapters/${encodeURIComponent(chapterId)}/audit`, { signal });
}

export function getNovelAuditReport(projectId: string, reportId: string, signal?: AbortSignal) {
    return http.get<NovelAuditWorkspace>(auditReportPath(projectId, reportId), { signal });
}

export function previewNovelAudit(projectId: string, chapterId: string, input: Omit<GenerateNovelAuditInput, "requestId">, executionConfig: AiConfig, signal?: AbortSignal) {
    const config = backendProviderConfig({ ...executionConfig, taskWorkflowProvider: "model" }, "text");
    return http.post<NovelAuditPreview>(`/novels/${encodeURIComponent(projectId)}/chapters/${encodeURIComponent(chapterId)}/audit/preview`, { ...input, config }, { signal });
}

export function generateNovelAudit(projectId: string, chapterId: string, input: GenerateNovelAuditInput, executionConfig: AiConfig) {
    const config = backendProviderConfig({ ...executionConfig, taskWorkflowProvider: "model" }, "text");
    return http.post<{ report: NovelAuditReport; task: GenerationTask }>(`/novels/${encodeURIComponent(projectId)}/chapters/${encodeURIComponent(chapterId)}/audit/generate`, { ...input, config });
}

export function saveNovelAuditIssue(projectId: string, reportId: string, issueId: string, input: { revision: number; status: NovelAuditIssue["status"]; note: string }) {
    return http.put<NovelAuditReport>(`${auditReportPath(projectId, reportId)}/issues/${encodeURIComponent(issueId)}`, input);
}

export function reprocessNovelAuditReport(projectId: string, reportId: string) {
    return http.post<NovelAuditReport>(`${auditReportPath(projectId, reportId)}/reprocess`, {});
}

export type NovelReviewState = "pending" | "stale" | "running" | "failed" | "sync";
export type NovelReviewKind = "planning" | "candidates" | "story" | "audit";
export type NovelReviewTarget = {
    view: "body" | "planning" | "story";
    chapterId?: string;
    nodeId?: string;
    candidateId?: string;
    analysisId?: string;
    reportId?: string;
    issueId?: string;
    reviewItem?: string;
};
export type NovelReviewEntry = {
    id: string;
    title: string;
    createdAt: string;
    state: NovelReviewState;
    revision?: number;
    count: number;
    historical: boolean;
    target: NovelReviewTarget;
    task?: { id: string; status: TaskStatus; providerCancelStatus?: ProviderCancelStatus };
};
export type NovelReviewItem = {
    id: string;
    kind: NovelReviewKind;
    title: string;
    chapterId?: string;
    nodeId?: string;
    states: NovelReviewState[];
    reasons: string[];
    updatedAt: string;
    entries: NovelReviewEntry[];
};
export type NovelReview = {
    items: NovelReviewItem[];
    counts: {
        items: number;
        planningNodes: number;
        candidateRecords: number;
        staleCandidateRecords: number;
        storyRecords: number;
        auditOpenRecords: number;
        auditHistoricalOpenRecords: number;
        attentionTasks: number;
        activeTasks: number;
    };
    generatedAt: string;
};

export function getNovelReview(projectId: string, signal?: AbortSignal) {
    return http.get<NovelReview>(`/novels/${encodeURIComponent(projectId)}/review`, { signal });
}

export type NovelTaskHistoryPage = {
    tasks: GenerationTask[];
    nextCursor?: string;
    summary: {
        totalTasks: number;
        settledTasks: number;
        pendingBillingTasks: number;
        refundedTasks: number;
        uncertainTasks: number;
        unbilledTasks: number;
        chargedMicrocredits: number;
        heldMicrocredits: number;
        refundedMicrocredits: number;
    };
};

export function getNovelTasks(projectId: string, params: { pageSize?: number; cursor?: string } = {}, signal?: AbortSignal) {
    return http.get<NovelTaskHistoryPage>(`/novels/${encodeURIComponent(projectId)}/tasks`, { params: compactApiParams({ pageSize: 20, ...params }), signal });
}

export type NovelProjectPackageCounts = {
    chapters: number;
    chapterCandidates: number;
    chapterVersions: number;
    planNodes: number;
    planCandidates: number;
    planVersions: number;
    referenceBooks: number;
    referenceChapters: number;
    referenceEntries: number;
    referenceVersions: number;
    storyAnalyses: number;
    storyVersions: number;
    audits: number;
};

type NovelPackageRuntimeFields = "projectId" | "taskId" | "requestId" | "batchId" | "batchIndex" | "runId" | "error" | "taskError" | "taskStatus" | "providerCancelStatus";

export type NovelProjectPackage = {
    format: "yingce.novel-project";
    formatVersion: 1;
    exportedAt: string;
    counts: NovelProjectPackageCounts;
    project: NovelProject;
    chapters: Omit<NovelChapter, NovelPackageRuntimeFields>[];
    chapterCandidates: Omit<NovelChapterCandidate, NovelPackageRuntimeFields>[];
    chapterVersions: (NovelChapterVersion & { wordCount: number })[];
    planning: {
        nodes: Omit<NovelPlanNode, NovelPackageRuntimeFields | "issues">[];
        candidates: Omit<NovelPlanCandidate, NovelPackageRuntimeFields>[];
        versions: NovelPlanVersion[];
    };
    references: {
        books: Omit<NovelReferenceBook, NovelPackageRuntimeFields>[];
        chapters: NovelReferenceChapter[];
        entries: Omit<NovelReferenceEntry, NovelPackageRuntimeFields | "stale">[];
        versions: NovelReferenceEntryVersion[];
    };
    story: {
        analyses: Omit<NovelStoryAnalysis, NovelPackageRuntimeFields | "stale" | "itemCount" | "chapterNumber" | "chapterTitle">[];
        versions: NovelStoryVersion[];
    };
    audits: Omit<NovelAuditReport, NovelPackageRuntimeFields | "stale" | "staleReasons" | "issueCount">[];
};

export async function getNovelProjectPackage(projectId: string, signal?: AbortSignal): Promise<NovelProjectPackage> {
    const data = await http.get<NovelProjectPackage>(`/novels/${encodeURIComponent(projectId)}/export`, { signal });
    if (signal?.aborted) throw new DOMException("项目包准备已取消。", "AbortError");
    return validateNovelProjectPackage(data, projectId);
}

function validateNovelProjectPackage(value: unknown, projectId?: string): NovelProjectPackage {
    const invalidPackage = new Error("项目包数据不完整或格式不受支持，请重新准备。");
    if (!value || typeof value !== "object") throw invalidPackage;
    const data = value as NovelProjectPackage;
    if (
        data.format !== "yingce.novel-project" ||
        data.formatVersion !== 1 ||
        typeof data.project?.id !== "string" ||
        !data.project.id ||
        (projectId !== undefined && data.project.id !== projectId) ||
        typeof data.project.name !== "string" ||
        typeof data.exportedAt !== "string" ||
        !Number.isFinite(Date.parse(data.exportedAt)) ||
        !data.counts
    ) {
        throw invalidPackage;
    }
    const collections: Record<keyof NovelProjectPackageCounts, unknown> = {
        chapters: data.chapters,
        chapterCandidates: data.chapterCandidates,
        chapterVersions: data.chapterVersions,
        planNodes: data.planning?.nodes,
        planCandidates: data.planning?.candidates,
        planVersions: data.planning?.versions,
        referenceBooks: data.references?.books,
        referenceChapters: data.references?.chapters,
        referenceEntries: data.references?.entries,
        referenceVersions: data.references?.versions,
        storyAnalyses: data.story?.analyses,
        storyVersions: data.story?.versions,
        audits: data.audits,
    };
    for (const [key, rows] of Object.entries(collections)) {
        const count = data.counts[key as keyof NovelProjectPackageCounts];
        if (!Array.isArray(rows) || !Number.isSafeInteger(count) || count < 0 || count !== rows.length) throw invalidPackage;
    }
    return data;
}

export function parseNovelProjectPackage(text: string): NovelProjectPackage {
    let value: unknown;
    try {
        value = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch {
        throw new Error("文件不是有效的 JSON 项目包，请重新选择。");
    }
    return validateNovelProjectPackage(value);
}

export type NovelProjectImportIssue = { code: string; path: string; message: string };
export type NovelProjectImportPreview = {
    packageHash: string;
    formatVersion: number;
    exportedAt: string;
    projectName: string;
    language: string;
    counts: NovelProjectPackageCounts;
    canImport: boolean;
    issues: NovelProjectImportIssue[];
    warnings: NovelProjectImportIssue[];
};
export type NovelProjectImportResult = { projectId: string; projectName: string; requestId: string; createdAt: string };
export type ImportNovelProjectInput = { package: NovelProjectPackage; name: string; requestId: string; packageHash: string };

export async function previewNovelProjectImport(projectPackage: NovelProjectPackage, signal?: AbortSignal): Promise<NovelProjectImportPreview> {
    const data = await http.post<NovelProjectImportPreview>("/novels/import/preview", { package: projectPackage }, { signal });
    if (
        !data ||
        typeof data.packageHash !== "string" ||
        !/^[a-f0-9]{64}$/i.test(data.packageHash) ||
        !Number.isSafeInteger(data.formatVersion) ||
        typeof data.exportedAt !== "string" ||
        typeof data.projectName !== "string" ||
        typeof data.language !== "string" ||
        typeof data.canImport !== "boolean" ||
        !Array.isArray(data.issues) ||
        !Array.isArray(data.warnings) ||
        !data.counts ||
        (data.canImport && (data.formatVersion !== 1 || !Number.isFinite(Date.parse(data.exportedAt))))
    ) {
        throw new Error("项目包校验结果不完整，请重新校验。");
    }
    for (const key of Object.keys(projectPackage.counts) as (keyof NovelProjectPackageCounts)[]) {
        if (!Number.isSafeInteger(data.counts[key]) || data.counts[key] < 0) throw new Error("项目包资料数量无效，请重新校验。");
    }
    if ([...data.issues, ...data.warnings].some((issue) => !issue || typeof issue.code !== "string" || typeof issue.path !== "string" || typeof issue.message !== "string") || (data.canImport && data.issues.length > 0))
        throw new Error("项目包校验结果不完整，请重新校验。");
    return data;
}

function validateNovelProjectImportResult(data: NovelProjectImportResult, requestId: string): NovelProjectImportResult {
    if (!data || typeof data.projectId !== "string" || !data.projectId || typeof data.projectName !== "string" || data.requestId !== requestId || typeof data.createdAt !== "string" || !Number.isFinite(Date.parse(data.createdAt)))
        throw new Error("导入结果尚未确认，请核对结果。");
    return data;
}

export async function importNovelProject(input: ImportNovelProjectInput, signal?: AbortSignal): Promise<NovelProjectImportResult> {
    return validateNovelProjectImportResult(await http.post<NovelProjectImportResult>("/novels/import", input, { signal }), input.requestId);
}

export async function getNovelProjectImport(requestId: string, signal?: AbortSignal): Promise<NovelProjectImportResult> {
    return validateNovelProjectImportResult(await http.get<NovelProjectImportResult>(`/novels/imports/${encodeURIComponent(requestId)}`, { signal }), requestId);
}
