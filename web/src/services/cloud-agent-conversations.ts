import { localForageStorageForScope } from "@/lib/localforage-storage";
import { validProductionInput } from "@/lib/canvas/agent-production";
import { isAgentTargetScope, isProfessionalSources } from "@/lib/canvas/agent-target-scope";
import { markdownPlainText } from "@/lib/markdown-plain-text";
import { getActiveUserScope } from "@/lib/user-scope";
import type { AgentBranchSource, AgentPermissionMode, AgentRun, AgentTargetScope } from "@/services/api/agent";
import { isAgentPageContext, sameAgentRequestTarget, type AgentRequestTarget } from "@/lib/agent-page-context";

export type CloudAgentMessagePresentation = {
    displayText?: string;
    canvasReferenceNodeId?: string;
};

export type CloudAgentDraftPrefill = CloudAgentMessagePresentation & {
    text: string;
    target: AgentRequestTarget;
    requiresVision?: boolean;
};

export type CloudAgentPlanItem = {
    id: string;
    title: string;
    status: "pending" | "doing" | "done";
    dependsOn?: string[];
    blockedReason?: string;
    ready?: boolean;
    role?: string;
    delegate?: boolean;
    toolName?: string;
    resultRefs?: string[];
    approvalId?: string;
    verification?: "verified" | "reported" | "unverified";
};

export type CloudAgentPlanState = {
    planItems?: CloudAgentPlanItem[];
    planRevision?: number;
    planEventSeq?: number;
    replanRequired?: boolean;
    /** 本轮已经结束。历史恢复时不能把未完成的步骤重新显示为执行中。 */
    planTerminal?: boolean;
};

/** 协作进度按父轮次与子任务或读取组归并，历史与实时事件共用。 */
export type CloudAgentCollaboration = {
    runId: string;
    seq: number;
    active: boolean;
    label: string;
    title?: string;
    count?: number;
};

export type CloudAgentAnswerSource = {
    /** 仅由持久化的正式答复提供，不能从消息 ID 或活动快照猜测。 */
    answerRunId?: string;
    branchFrom?: AgentBranchSource;
};

export type CloudAgentConversationMessage = CloudAgentPlanState &
    CloudAgentAnswerSource & {
        collaboration?: CloudAgentCollaboration;
        id: string;
        role: "user" | "assistant" | "system" | "tool" | "error";
        title?: string;
        text: string;
        streaming?: boolean;
        reasoning?: boolean;
        question?: { question: string; options: Array<{ label: string; detail?: string }>; allowFreeform?: boolean };
        meta?: string;
        detail?: unknown;
        attachments?: Array<{ id: string; name: string; url: string }>;
        interjection?: CloudAgentInterjectionState;
    };

/**
 * 插话气泡状态。sending：请求还没返回（只在内存里，不写入本机快照）；
 * requeued：未送达后已转为下一轮（重新进入队列），不再提供转发入口。
 */
export type CloudAgentInterjectionState = "sending" | "sent" | "delivered" | "undelivered" | "withdrawn" | "requeued";

export type CloudAgentBranchDraft = { source: AgentBranchSource; target: AgentRequestTarget };

/** 只冻结定位信息。历史文本和可用权限由服务端在首发时重新校验。 */
export function cloudAgentBranchDraft(source: AgentBranchSource, run: AgentRun, conversationId: string | undefined, target: AgentRequestTarget): CloudAgentBranchDraft {
    if (!isBranchSource(source) || run.id !== source.runId || !conversationId || conversationId !== run.conversationId || run.status !== "completed" || run.cleanupPending || run.revision !== source.revision)
        throw new Error("这轮答复已变化或尚未完成，请重新打开历史对话后选择");
    if (!sameAgentRequestTarget(run, target)) throw new Error("请回到这轮答复所在的画布或页面再创建分支");
    return { source: { runId: run.id, revision: source.revision }, target: { canvasId: run.canvasId, ...(run.pageContext ? { pageContext: run.pageContext } : {}) } };
}

export type CloudAgentConversation = {
    id: string;
    serverConversationId?: string;
    cloudMissing?: true;
    runs?: AgentRun[];
    lastEventSeq?: number;
    /** 未发送草稿和主动选中的会话只属于本机，不由云端覆盖。 */
    draft?: string;
    draftTarget?: { canvasId: string; targetScope: AgentTargetScope };
    /** 页面讨论的完整要求与原目标，随本机草稿保存，刷新不能改投当前页。 */
    draftPrefill?: CloudAgentDraftPrefill;
    branchDraft?: CloudAgentBranchDraft;
    localNewCanvasId?: string;
    localSelectedCanvasId?: string;
    title: string;
    messages: CloudAgentConversationMessage[];
    run: AgentRun | null;
    model?: string;
    permissionMode: AgentPermissionMode;
    skillIds?: string[];
    createdAt: string;
    updatedAt: string;
};

type CloudAgentConversationDocument = {
    version: 1;
    activeId: string | null;
    conversations: CloudAgentConversation[];
    deletedIds?: string[];
};

export type CloudAgentPendingSubmission = CloudAgentMessagePresentation & {
    fingerprint: string;
    key: string;
    request?: import("@/services/api/agent").CreateAgentRunInput;
    parentRunId?: string;
    messageId?: string;
};

const CLOUD_AGENT_CONVERSATIONS_KEY = "cloud-agent-conversations-v2";

// 平台只有一个 Agent：对话按账号保存，不再按画布分桶。每轮绑定哪个画布由发送时所在页面决定。
export async function loadCloudAgentConversations(scope = getActiveUserScope()): Promise<CloudAgentConversationDocument> {
    await documentWrites.get(scope);
    const document = await readConversationDocument(scope);
    const activeId = readTabActiveId(scope, document.activeId);
    return { ...document, activeId: document.conversations.some((conversation) => conversation.id === activeId) ? activeId : null };
}

async function readConversationDocument(scope: string): Promise<CloudAgentConversationDocument> {
    const value = await localForageStorageForScope(scope).getItem(storageKey());
    if (!value) return emptyDocument();

    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
    } catch {
        throw new Error("Agent 对话历史已损坏");
    }
    if (!isConversationDocument(parsed)) throw new Error("Agent 对话历史格式无效");
    for (const conversation of parsed.conversations) {
        const target = conversation.draftTarget;
        if (target === undefined || (target && typeof target.canvasId === "string" && target.canvasId.trim() && isAgentTargetScope(target.targetScope))) continue;
        // Keep a damaged selection from turning a scoped draft into an
        // unrestricted request. Only visible draft text may be recovered.
        const draft = typeof conversation.draft === "string" ? conversation.draft : "";
        delete conversation.draftTarget;
        delete conversation.draft;
        delete conversation.draftPrefill;
        const id = `invalid-target-${conversation.id}`;
        conversation.messages = conversation.messages.filter((message) => message.id !== id);
        conversation.messages.push({ id, role: "error", text: "草稿的操作范围已损坏，请重新锁定后再发送。" + (draft ? "\n原草稿：" + draft : "") });
    }
    return parsed;
}

const documentWrites = new Map<string, Promise<unknown>>();
const tabActiveIds = new Map<string, string | null>();

function readTabActiveId(scope: string, initialId: string | null) {
    try {
        const value = typeof window === "undefined" ? null : window.sessionStorage.getItem(`${storageKey()}:active:${scope}`);
        if (value !== null) return value || null;
    } catch {
        // 禁用 sessionStorage 时仍只保留当前标签的选择，不回写账号共享快照。
    }
    if (tabActiveIds.has(scope)) return tabActiveIds.get(scope) ?? null;
    writeTabActiveId(scope, initialId);
    return initialId;
}

function writeTabActiveId(scope: string, activeId: string | null) {
    tabActiveIds.set(scope, activeId);
    try {
        if (typeof window !== "undefined") window.sessionStorage.setItem(`${storageKey()}:active:${scope}`, activeId || "");
    } catch {
        // 内存选择仍有效；刷新后从本标签可恢复的对话重新选择。
    }
}

export async function saveCloudAgentConversations(activeId: string | null, conversations: CloudAgentConversation[], scope = getActiveUserScope(), options: { deletedIds?: string[] } = {}) {
    // 流式标记只属于内存中的观察状态。若网络在最后一个 delta 后断开，
    // 也不能让下次恢复把思考卡片误判为仍在实时展开。
    // 发送中的插话气泡同理：结果未知，刷新后由事件回放补回已被接收的那条，原文仍在本机队列里。
    const persistedConversations = conversations.map((conversation) => ({
        ...conversation,
        messages: conversation.messages.filter((message) => message.interjection !== "sending").map((message) => ({ ...message, streaming: false })),
    }));
    writeTabActiveId(scope, activeId);
    const persist = async () => {
        const previous = await readConversationDocument(scope);
        // 缺席不等于删除：另一标签可能刚建对话。显式墓碑防止旧标签的自动保存复活已删对话。
        const deletedIds = new Set([...(previous.deletedIds ?? []), ...(options.deletedIds ?? [])]);
        const merged = new Map(previous.conversations.filter((conversation) => !deletedIds.has(conversation.id)).map((conversation) => [conversation.id, conversation]));
        for (const conversation of persistedConversations) {
            if (deletedIds.has(conversation.id)) continue;
            const current = merged.get(conversation.id);
            if (!current || conversation.updatedAt >= current.updatedAt) merged.set(conversation.id, conversation);
        }
        const document: CloudAgentConversationDocument = { version: 1, activeId: null, conversations: [...merged.values()], deletedIds: [...deletedIds] };
        await localForageStorageForScope(scope).setItem(storageKey(), JSON.stringify(document));
    };
    const write = (documentWrites.get(scope) || Promise.resolve())
        .catch(() => undefined)
        .then(() => {
            const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
            if (locks) return locks.request(`${storageKey()}:write:${scope}`, persist);
            // 非浏览器测试可串行执行；真实浏览器不能把单标签队列冒充跨标签互斥。
            if (typeof window !== "undefined") throw new Error("当前浏览器无法安全保存多标签 Agent 对话，请使用支持 Web Locks 的 HTTPS 浏览器");
            return persist();
        });
    documentWrites.set(scope, write);
    try {
        await write;
    } finally {
        if (documentWrites.get(scope) === write) documentWrites.delete(scope);
    }
}

// Keep the retry key outside the chat snapshot. If the response is lost, a
// page refresh can safely repeat the same request without creating another
// billed Agent turn.
export async function loadCloudAgentPendingSubmission(conversationId: string, scope = getActiveUserScope()) {
    if (!conversationId) return null;
    const value = await localForageStorageForScope(scope).getItem(pendingStorageKey(conversationId));
    if (value === null || value === undefined) return null;
    // A corrupt recovery record is not proof that the previous POST never ran.
    // Fail closed rather than discarding its identity and risking another charge.
    try {
        const parsed = JSON.parse(value) as Partial<CloudAgentPendingSubmission> | null;
        if (!parsed || typeof parsed.fingerprint !== "string" || typeof parsed.key !== "string" || parsed.key.length < 8) throw new Error("invalid identity");
        if (parsed.request !== undefined && (!parsed.request || parsed.request.idempotencyKey !== parsed.key || typeof parsed.request.canvasId !== "string" || typeof parsed.request.prompt !== "string")) throw new Error("invalid request");
        if (parsed.parentRunId !== undefined && typeof parsed.parentRunId !== "string") throw new Error("invalid parent");
        if (parsed.request?.branchFrom !== undefined && (parsed.parentRunId || !isBranchSource(parsed.request.branchFrom))) throw new Error("invalid branch source");
        if (parsed.request?.targetScope !== undefined && (!parsed.request.canvasId.trim() || !isAgentTargetScope(parsed.request.targetScope))) throw new Error("invalid frozen target");
        if (parsed.request?.professionalSources !== undefined && !isProfessionalSources(parsed.request.professionalSources)) throw new Error("invalid frozen sources");
        if (parsed.request?.production !== undefined && !validProductionInput(parsed.request.production)) throw new Error("invalid frozen production");
        if (parsed.messageId !== undefined && typeof parsed.messageId !== "string") throw new Error("invalid message");
        return {
            fingerprint: parsed.fingerprint,
            key: parsed.key,
            request: renameLegacySkillIds(parsed.request),
            parentRunId: parsed.parentRunId,
            messageId: parsed.messageId,
            displayText: parsed.displayText,
            canvasReferenceNodeId: parsed.canvasReferenceNodeId,
        } satisfies CloudAgentPendingSubmission;
    } catch {
        throw new Error("待确认请求记录损坏，已暂停本对话发送；请先在任务中心核对原运行，不要直接重复生成");
    }
}

// 请求字段已改名为 pinnedSkillIds，后端拒绝未知字段：升级前保存、尚未发出的待确认请求改名后再重放，
// 否则这条对话会一直卡在“上一条请求待确认”。
function renameLegacySkillIds(request: CloudAgentPendingSubmission["request"]) {
    if (!request || !("skillIds" in request)) return request;
    const { skillIds, ...rest } = request as typeof request & { skillIds?: string[] };
    return { ...rest, pinnedSkillIds: rest.pinnedSkillIds ?? skillIds };
}

export async function saveCloudAgentPendingSubmission(conversationId: string, pending: CloudAgentPendingSubmission, scope = getActiveUserScope()) {
    if (!conversationId) throw new Error("缺少 Agent 对话范围，无法保存幂等提交");
    await localForageStorageForScope(scope).setItem(pendingStorageKey(conversationId), JSON.stringify(pending));
}

export async function clearCloudAgentPendingSubmission(conversationId: string, scope = getActiveUserScope()) {
    if (!conversationId) return;
    await localForageStorageForScope(scope).removeItem(pendingStorageKey(conversationId));
}

export function cloudAgentConversationServerId(conversation: CloudAgentConversation) {
    return conversation.serverConversationId || conversation.run?.conversationId;
}

export function cloudAgentPendingMatchesRun(pending: CloudAgentPendingSubmission | null, run: AgentRun | null) {
    return Boolean(pending?.key && run?.idempotencyKey && pending.key === run.idempotencyKey);
}

export function reconcileAgentSubmissionErrors<Message extends Pick<CloudAgentConversationMessage, "id" | "role">>(messages: Message[], conversationId: string, confirmedRuns: AgentRun[], replayedKey?: string) {
    const confirmed = new Set(confirmedRuns.flatMap((run) => (run.idempotencyKey ? [`submit-error-${conversationId}-${run.idempotencyKey}`] : [])));
    const replay = replayedKey && confirmedRuns.find((run) => run.idempotencyKey === replayedKey);
    let userId: string | undefined;
    return messages.filter((message) => {
        if (message.role === "user") userId = message.id;
        if (message.role !== "error") return true;
        if (confirmed.has(message.id)) return false;
        return !(replay && message.id === `submit-error-${conversationId}` && (userId === `user-${replay.id}` || userId === `user-${replayedKey}`));
    });
}

export function cloudAgentConversationTitle(messages: CloudAgentConversationMessage[], branch = false) {
    const firstPrompt = displayConversationTitle(messages.find((message) => message.role === "user")?.text || "");
    const title = firstPrompt.length > 28 ? `${firstPrompt.slice(0, 28)}...` : firstPrompt;
    return branch ? `分支 · ${title}` : title;
}

function displayConversationTitle(value: string) {
    return markdownPlainText(value.replace(/@\[skill:[^\]]+\]/gu, "技能包")) || "新对话";
}

function storageKey() {
    return `${CLOUD_AGENT_CONVERSATIONS_KEY}:global`;
}

function pendingStorageKey(conversationId: string) {
    return `${CLOUD_AGENT_CONVERSATIONS_KEY}:pending:${encodeURIComponent(conversationId)}`;
}

function emptyDocument(): CloudAgentConversationDocument {
    return { version: 1, activeId: null, conversations: [] };
}

function isConversationDocument(value: unknown): value is CloudAgentConversationDocument {
    if (!value || typeof value !== "object") return false;
    const document = value as Partial<CloudAgentConversationDocument>;
    if (document.version !== 1 || !Array.isArray(document.conversations)) return false;
    if (document.deletedIds !== undefined && (!Array.isArray(document.deletedIds) || !document.deletedIds.every((id) => typeof id === "string"))) return false;
    return document.conversations.every((conversation) => {
        if (!conversation || typeof conversation !== "object") return false;
        const candidate = conversation as Partial<CloudAgentConversation>;
        return (
            typeof candidate.id === "string" &&
            typeof candidate.title === "string" &&
            Array.isArray(candidate.messages) &&
            typeof candidate.createdAt === "string" &&
            typeof candidate.updatedAt === "string" &&
            (candidate.draftPrefill === undefined || isDraftPrefill(candidate.draftPrefill)) &&
            (candidate.branchDraft === undefined || (isBranchSource(candidate.branchDraft?.source) && isDraftTarget(candidate.branchDraft.target))) &&
            ["read_only", "auto", "request_approval"].includes(candidate.permissionMode || "")
        );
    });
}

function isBranchSource(source?: AgentBranchSource) {
    return Boolean(source && typeof source.runId === "string" && source.runId.trim() && Number.isSafeInteger(source.revision) && source.revision > 0);
}

function isDraftTarget(target?: AgentRequestTarget) {
    return Boolean(target && typeof target.canvasId === "string" && (target.pageContext === undefined || (!target.canvasId && isAgentPageContext(target.pageContext))));
}

function isDraftPrefill(value: unknown): value is CloudAgentDraftPrefill {
    if (!value || typeof value !== "object") return false;
    const candidate = value as Partial<CloudAgentDraftPrefill>;
    const target = candidate.target;
    return (
        typeof candidate.text === "string" &&
        typeof candidate.displayText === "string" &&
        isDraftTarget(target) &&
        (candidate.requiresVision === undefined || typeof candidate.requiresVision === "boolean") &&
        (candidate.canvasReferenceNodeId === undefined || typeof candidate.canvasReferenceNodeId === "string")
    );
}
