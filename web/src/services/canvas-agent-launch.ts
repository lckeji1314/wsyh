import { createClientUUID } from "@/lib/client-id";
import { getNodeSpec } from "@/constant/canvas";
import { appendAgentNodeReferences, mergeAgentFocusNodeIds, AGENT_ATTACHMENT_MAX } from "@/lib/canvas/agent-composer-attachments";
import { AGENT_FOCUS_NODE_LIMIT, AGENT_PROMPT_MAX_CHARS } from "@/lib/canvas/agent-outbox";
import { fitImageNodeSize, fitNodeSize } from "@/lib/canvas/canvas-node-size";
import { canvasNodeMentionToken } from "@/lib/canvas/canvas-resource-references";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { workspacePath, workspaceTeamId } from "@/lib/workspace-routes";
import { createAgentRun, getAgentProfile, getAgentRun, type AgentRun } from "@/services/api/agent";
import { resourceFileUrl, resourceIdFromStorageKey } from "@/services/api/resources";
import { logicalModelIDForConfig, modelOptionName, resolveModelRequestConfig, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import { clearCloudAgentPendingSubmission, loadCloudAgentConversations, loadCloudAgentPendingSubmission, saveCloudAgentConversations, saveCloudAgentPendingSubmission, type CloudAgentConversation } from "@/services/cloud-agent-conversations";
import { loadCloudAgentConversation } from "@/services/cloud-agent-history";
import type { CloudAgentPendingSubmission } from "@/services/cloud-agent-conversations";
import { useUserStore } from "@/stores/use-user-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const LAUNCH_KEY = "canvas-agent-launch-v1";
const LAUNCH_QUERY = "agentLaunch";

export type CanvasAgentLaunchAttachment = {
    id: string;
    kind: "image" | "video" | "audio" | "text";
    title: string;
    storageKey?: string;
    assetId?: string;
    text?: string;
    width?: number;
    height?: number;
    durationMs?: number;
    bytes?: number;
    mimeType?: string;
    mentionToken?: string;
};

export type CanvasAgentLaunchInput = {
    text: string;
    modelKey: string;
    displayText?: string;
    pinnedSkillIds?: string[];
    attachments?: CanvasAgentLaunchAttachment[];
};

export type CanvasAgentLaunchTicket = {
    version: 1;
    requestId: string;
    conversationId: string;
    canvasId: string;
    scope: string;
    text: string;
    modelKey: string;
    displayText?: string;
    pinnedSkillIds?: string[];
    attachmentNodeIds?: string[];
    createdAt: string;
    status: "ready" | "claimed" | "prepared" | "accepted";
    pending?: CloudAgentPendingSubmission;
    receipt?: { runId: string; serverConversationId?: string };
};

export type CanvasAgentLaunchClaim = { ticket: CanvasAgentLaunchTicket; release: () => void };
const claims = new Map<CanvasAgentLaunchTicket, () => void>();

function storageKey(requestId: string) {
    return `${LAUNCH_KEY}:${encodeURIComponent(requestId)}`;
}

function requireLaunchSession(scope = getActiveUserScope()) {
    const session = captureUserSession();
    if (!useUserStore.getState().hydrated || !useUserStore.getState().user?.id || scope !== session.scope || workspaceTeamId) throw new Error("请在已登录的个人空间打开画布");
    return session;
}

function requireLocks() {
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    if (!locks) throw new Error("当前浏览器无法安全交接 Agent 请求，请使用支持 Web Locks 的 HTTPS 浏览器");
    return locks;
}

async function persistTicket(ticket: CanvasAgentLaunchTicket) {
    const session = requireLaunchSession(ticket.scope);
    const storage = localForageStorageForScope(ticket.scope);
    const serialized = JSON.stringify(ticket);
    await storage.setItem(storageKey(ticket.requestId), serialized);
    assertCurrentUserSession(session);
    if ((await storage.getItem(storageKey(ticket.requestId))) !== serialized) throw new Error("浏览器未保存画布交接记录，请检查本地存储后重试");
}

export function getCanvasAgentLaunchRequestId() {
    if (typeof window === "undefined") return null;
    return new URL(window.location.href).searchParams.get(LAUNCH_QUERY);
}

/** 必须直接在用户点击内调用；首次 await 前先保留新标签，避免被弹窗策略拦截。 */
export async function openCanvasAgentLaunch(input: CanvasAgentLaunchInput) {
    const requestId = createClientUUID();
    const { text, nodes, pinnedSkillIds } = prepareLaunchContent(input, requestId);
    if (!input.modelKey.trim()) throw new Error("请先选择文本模型");
    const session = requireLaunchSession();
    requireLocks();
    const tab = window.open("about:blank", "_blank");
    if (!tab) throw new Error("浏览器拦截了新标签页，请允许此网站打开弹窗后重试");
    try {
        tab.opener = null;
        tab.document.title = "正在创建画布";
        tab.document.body.textContent = "正在创建画布，请稍候…";
        const canvasId = createClientUUID();
        const ticket: CanvasAgentLaunchTicket = {
            version: 1,
            requestId,
            conversationId: `launch-${requestId}`,
            canvasId,
            scope: session.scope,
            text,
            modelKey: input.modelKey,
            displayText: input.displayText?.trim() || input.text.trim(),
            pinnedSkillIds,
            attachmentNodeIds: nodes.map((node) => node.id),
            createdAt: new Date().toISOString(),
            status: "ready",
        };
        const [{ useCanvasStore }, { prepareCanvasForCloudAction }] = await Promise.all([import("@/stores/canvas/use-canvas-store"), import("@/services/user-data-sync")]);
        assertCurrentUserSession(session);
        if (tab.closed) throw new Error("新标签页已关闭，已停止创建画布");
        useCanvasStore.getState().createDraftProject("未命名画布", canvasId);
        if (nodes.length) useCanvasStore.getState().updateProject(canvasId, { nodes });
        await prepareCanvasForCloudAction(canvasId);
        assertCurrentUserSession(session);
        await persistTicket(ticket);
        if (tab.closed) throw new Error("画布已创建，但新标签页已关闭；可从最近画布重新打开");
        const url = new URL(workspacePath(`/canvas/${canvasId}`), window.location.origin);
        url.searchParams.set("agent", "1");
        url.searchParams.set(LAUNCH_QUERY, requestId);
        tab.location.replace(url.href);
        return { canvasId, requestId };
    } catch (cause) {
        if (!tab.closed) tab.close();
        throw cause;
    }
}

function prepareLaunchContent(input: CanvasAgentLaunchInput, requestId: string) {
    let text = input.text.trim();
    if (!text) throw new Error("请输入画布创作要求");
    const pinnedSkillIds = [...new Set(input.pinnedSkillIds || [])];
    if (pinnedSkillIds.length > 16 || pinnedSkillIds.some((id) => !id.trim() || id !== id.trim() || /[\s\u0000-\u001f\u007f]/u.test(id))) throw new Error("技能选择无效，请重新选择");
    const attachments = input.attachments || [];
    if (attachments.length > AGENT_ATTACHMENT_MAX) throw new Error(`每次最多添加 ${AGENT_ATTACHMENT_MAX} 个画布附件`);
    const seen = new Set<string>();
    const nodes: CanvasNodeData[] = attachments.map((attachment, index) => {
        if (!attachment.id || seen.has(attachment.id) || /[\]\u0000-\u001f\u007f]/u.test(attachment.id) || !attachment.title.trim()) throw new Error("附件标识无效或重复，请移除后重新添加");
        seen.add(attachment.id);
        const resourceId = resourceIdFromStorageKey(attachment.storageKey);
        if (attachment.storageKey && !resourceId) throw new Error(`「${attachment.title}」尚未上传到服务器，请上传完成后重试`);
        if (attachment.kind === "text") {
            if (!attachment.text?.trim() || (!resourceId && !attachment.assetId)) throw new Error(`「${attachment.title}」缺少可读取的文本正文或服务端资源`);
        } else if (!["image", "video", "audio"].includes(attachment.kind) || !resourceId) {
            throw new Error(`「${attachment.title}」尚未上传到服务器，请上传完成后重试`);
        }
        const id = `launch-${requestId}-${index + 1}`;
        const token = canvasNodeMentionToken(id);
        const tokens = [`@[attachment:${attachment.id}]`, ...(attachment.assetId ? [`@[asset:${attachment.assetId}]`] : []), ...(attachment.mentionToken ? [attachment.mentionToken] : [])];
        for (const source of tokens) {
            if (!/^@\[(?:attachment|asset):[^\]]+\]$/u.test(source)) throw new Error("附件引用格式无效，请重新添加");
            text = text.split(source).join(token);
        }
        const type = attachment.kind === "text" ? CanvasNodeType.Text : attachment.kind === "image" ? CanvasNodeType.Image : attachment.kind === "video" ? CanvasNodeType.Video : CanvasNodeType.Audio;
        const spec = getNodeSpec(type);
        const size = type === CanvasNodeType.Image ? fitImageNodeSize(attachment.width || spec.width, attachment.height || spec.height) : type === CanvasNodeType.Video ? fitNodeSize(attachment.width || spec.width, attachment.height || spec.height) : spec;
        return {
            id,
            type,
            title: attachment.title,
            position: { x: (index % 3) * 800, y: Math.floor(index / 3) * 600 },
            width: size.width,
            height: size.height,
            metadata: {
                ...spec.metadata,
                content: attachment.kind === "text" ? attachment.text : resourceFileUrl(resourceId!),
                ...(attachment.kind === "text" ? { prompt: attachment.text } : {}),
                storageKey: attachment.storageKey,
                assetId: attachment.assetId,
                originalFileName: attachment.title,
                mimeType: attachment.mimeType,
                bytes: attachment.bytes,
                naturalWidth: attachment.width,
                naturalHeight: attachment.height,
                durationMs: attachment.durationMs,
                status: "success",
            },
        };
    });
    text = appendAgentNodeReferences(
        text,
        nodes.map((node) => node.id),
    );
    if (/@\[(?:attachment|asset):[^\]]+\]/u.test(text)) throw new Error("有引用没有对应的附件，请重新添加或移除后发送");
    if (Array.from(text).length > AGENT_PROMPT_MAX_CHARS) throw new Error("画布要求和附件引用超过 16000 字，请精简后发送");
    return { text, nodes, pinnedSkillIds };
}

async function readTicket(canvasId: string, requestId: string, scope: string) {
    const value = await localForageStorageForScope(scope).getItem(storageKey(requestId));
    if (!value) throw new Error("画布交接记录不可用，请返回创作页重新发送");
    let ticket: CanvasAgentLaunchTicket;
    try {
        ticket = JSON.parse(value) as CanvasAgentLaunchTicket;
    } catch {
        throw new Error("画布交接记录损坏，已停止自动发送");
    }
    if (
        !ticket ||
        ticket.version !== 1 ||
        ticket.requestId !== requestId ||
        ticket.canvasId !== canvasId ||
        ticket.scope !== scope ||
        ticket.conversationId !== `launch-${requestId}` ||
        typeof ticket.text !== "string" ||
        !ticket.text.trim() ||
        typeof ticket.modelKey !== "string" ||
        !ticket.modelKey.trim() ||
        !["ready", "claimed", "prepared", "accepted"].includes(ticket.status)
    ) {
        throw new Error("画布交接记录与当前账号或画布不符，已停止自动发送");
    }
    if (ticket.pending && (!ticket.pending.request || ticket.pending.key !== requestId || ticket.pending.request.idempotencyKey !== requestId || ticket.pending.request.canvasId !== canvasId || ticket.pending.parentRunId))
        throw new Error("画布待确认请求记录无效，已停止自动发送");
    if ((ticket.status === "prepared" && !ticket.pending) || (ticket.status === "accepted" && !ticket.receipt?.runId)) throw new Error("画布交接状态不完整，已停止自动发送");
    if (ticket.displayText !== undefined && typeof ticket.displayText !== "string") throw new Error("画布展示文案格式无效，已停止自动发送");
    if (ticket.pinnedSkillIds !== undefined && (!Array.isArray(ticket.pinnedSkillIds) || ticket.pinnedSkillIds.length > 16 || ticket.pinnedSkillIds.some((id) => typeof id !== "string" || !id.trim()))) throw new Error("画布技能记录无效，已停止自动发送");
    if (ticket.attachmentNodeIds !== undefined && (!Array.isArray(ticket.attachmentNodeIds) || ticket.attachmentNodeIds.length > AGENT_ATTACHMENT_MAX || ticket.attachmentNodeIds.some((id, index) => id !== `launch-${requestId}-${index + 1}`)))
        throw new Error("画布附件记录无效，已停止自动发送");
    return ticket;
}

/** 锁持有到 release / 页面退出；其他标签等到回执落盘后只恢复相同运行。 */
export async function claimCanvasAgentLaunch(canvasId: string, requestId: string, signal?: AbortSignal): Promise<CanvasAgentLaunchClaim> {
    if (!canvasId || !requestId || requestId.length < 8 || requestId.length > 128) throw new Error("画布交接标识无效");
    const session = requireLaunchSession();
    const locks = requireLocks();
    return new Promise<CanvasAgentLaunchClaim>((resolve, reject) => {
        void locks
            .request(`${LAUNCH_KEY}:claim:${session.scope}:${requestId}`, { signal }, async () => {
                assertCurrentUserSession(session);
                signal?.throwIfAborted();
                const ticket = await readTicket(canvasId, requestId, session.scope);
                if (ticket.status === "ready") {
                    ticket.status = "claimed";
                    await persistTicket(ticket);
                }
                assertCurrentUserSession(session);
                signal?.throwIfAborted();
                await new Promise<void>((finish) => {
                    const release = () => {
                        claims.delete(ticket);
                        signal?.removeEventListener("abort", release);
                        session.signal.removeEventListener("abort", release);
                        finish();
                    };
                    claims.set(ticket, release);
                    signal?.addEventListener("abort", release, { once: true });
                    session.signal.addEventListener("abort", release, { once: true });
                    resolve({ ticket, release });
                });
            })
            .catch(reject);
    });
}

function assertClaim(ticket: CanvasAgentLaunchTicket) {
    requireLaunchSession(ticket.scope);
    if (!claims.has(ticket)) throw new Error("画布交接已离开当前标签，已停止自动发送");
}

/** 首次提交冻结完整请求；重载、超时与重试始终返回这份原始正文和幂等键。 */
export async function prepareCanvasAgentLaunch(ticket: CanvasAgentLaunchTicket, pending: CloudAgentPendingSubmission) {
    assertClaim(ticket);
    if (ticket.pending) return structuredClone(ticket.pending);
    if (ticket.receipt) throw new Error("画布请求已被接收，请恢复已有运行");
    if (!pending.request || pending.key !== ticket.requestId || pending.request.idempotencyKey !== ticket.requestId || pending.request.canvasId !== ticket.canvasId || pending.request.prompt !== ticket.text || pending.parentRunId)
        throw new Error("画布请求与原始交接不符，已停止发送");
    const frozen = structuredClone(pending);
    const next: CanvasAgentLaunchTicket = { ...ticket, status: "prepared", pending: frozen };
    await persistTicket(next);
    assertClaim(ticket);
    Object.assign(ticket, next);
    return structuredClone(frozen);
}

export async function markCanvasAgentLaunchAccepted(ticket: CanvasAgentLaunchTicket, run: AgentRun) {
    assertClaim(ticket);
    if (run.idempotencyKey !== ticket.requestId || run.canvasId !== ticket.canvasId || run.parentId) throw new Error("Agent 回执与画布交接请求不符");
    if (ticket.receipt && ticket.receipt.runId !== run.id) throw new Error("画布交接已绑定其他运行");
    const next: CanvasAgentLaunchTicket = { ...ticket, status: "accepted", receipt: { runId: run.id, serverConversationId: run.conversationId } };
    await persistTicket(next);
    assertClaim(ticket);
    Object.assign(ticket, next);
}

/** A new tab owns a fresh conversation; its first request never inherits another run. */
export async function resumeCanvasAgentLaunch(canvasId: string, requestId: string, config: AiConfig, signal: AbortSignal): Promise<CloudAgentConversation> {
    const session = requireLaunchSession();
    const claim = await claimCanvasAgentLaunch(canvasId, requestId, signal);
    const { ticket } = claim;
    const check = () => {
        signal.throwIfAborted();
        assertCurrentUserSession(session);
    };
    try {
        check();
        if (!ticket.pending && !ticket.receipt) {
            if (!selectableModelsByCapability(config, "text").includes(ticket.modelKey)) throw new Error("所选文本模型当前不可用，请返回创作台选择模型后重新发送");
            const profile = await getAgentProfile({ canvasId });
            check();
            const requestConfig = resolveModelRequestConfig({ ...config, model: ticket.modelKey }, ticket.modelKey);
            const logicalModelId = logicalModelIDForConfig({ ...config, model: ticket.modelKey });
            const request = {
                canvasId,
                prompt: ticket.text,
                idempotencyKey: requestId,
                model: modelOptionName(ticket.modelKey),
                profileRevision: profile.revision,
                ...(logicalModelId ? { logicalModelId } : requestConfig.channelId ? { channelId: requestConfig.channelId, channelModelKey: modelOptionName(ticket.modelKey) } : {}),
                permissionMode: "request_approval" as const,
                contextScope: ["canvas"],
                pinnedSkillIds: ticket.pinnedSkillIds || [],
                ...mergeAgentFocusNodeIds(ticket.attachmentNodeIds || [], [], AGENT_FOCUS_NODE_LIMIT),
                budget: { maxCredits: 200, maxGenerationTasks: 0, maxVideoSeconds: 0 },
            };
            await prepareCanvasAgentLaunch(ticket, { key: requestId, fingerprint: JSON.stringify(request), request, messageId: `user-${requestId}`, displayText: ticket.displayText });
        }
        check();
        let run: AgentRun;
        if (ticket.receipt) {
            run = (await getAgentRun(ticket.receipt.runId)).run;
            if (run.id !== ticket.receipt.runId || run.idempotencyKey !== requestId || run.canvasId !== canvasId || run.parentId) throw new Error("Agent 回执与画布交接请求不符");
        } else {
            const pending = ticket.pending!;
            await saveCloudAgentPendingSubmission(ticket.conversationId, pending, session.scope);
            const conversation: CloudAgentConversation = {
                id: ticket.conversationId,
                title: (ticket.displayText || ticket.text).slice(0, 28),
                draft: ticket.displayText || ticket.text,
                messages: [{ id: `user-${requestId}`, role: "user", text: ticket.displayText || ticket.text }],
                run: null,
                model: ticket.modelKey,
                permissionMode: "request_approval",
                skillIds: ticket.pinnedSkillIds || [],
                localNewCanvasId: canvasId,
                createdAt: ticket.createdAt,
                updatedAt: new Date().toISOString(),
            };
            await saveCloudAgentConversations(ticket.conversationId, [conversation], session.scope);
            check();
            run = (await createAgentRun(pending.request!)).run;
            check();
            await markCanvasAgentLaunchAccepted(ticket, run);
        }
        check();
        const document = await loadCloudAgentConversations(session.scope);
        const existing = document.conversations.find((item) => item.id === ticket.conversationId);
        if (existing?.serverConversationId && existing.serverConversationId !== (run.conversationId || run.id)) throw new Error("画布交接与已有对话不符，已保留原会话");
        const pending = await loadCloudAgentPendingSubmission(ticket.conversationId, session.scope);
        const firstSubmission = pending?.key === requestId;
        const remote = await loadCloudAgentConversation(run.conversationId || run.id, {
            scope: session.scope,
            signal,
            existing: existing ? { ...existing, serverConversationId: run.conversationId || run.id } : undefined,
        });
        check();
        const conversation = {
            ...remote,
            id: ticket.conversationId,
            model: existing?.model || ticket.modelKey,
            skillIds: existing?.skillIds || ticket.pinnedSkillIds || [],
            localNewCanvasId: canvasId,
            draft: firstSubmission && existing?.draft === (ticket.displayText || ticket.text) ? "" : existing?.draft || "",
        };
        await saveCloudAgentConversations(ticket.conversationId, [conversation], session.scope);
        if (firstSubmission) await clearCloudAgentPendingSubmission(ticket.conversationId, session.scope);
        check();
        return conversation;
    } finally {
        claim.release();
    }
}
