import { emptyAgentContextUsage, reduceAgentContextUsage, type AgentContextUsage } from "@/lib/canvas/agent-context-usage";
import { applyAgentEvent } from "@/lib/canvas/cloud-agent-events";
import { newestProduction } from "@/lib/canvas/agent-production";

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function recordValue(value: unknown): Record<string, unknown> {
    return isRecord(value) ? value : {};
}
import type { CloudAgentChatMessage } from "@/components/canvas/canvas-cloud-agent-chat-ui";
import { getActiveUserScope } from "@/lib/user-scope";
import { ApiError } from "@/services/api/request";
import { getAgentConversation, getAgentRun, listAgentConversations, listAgentConversationRuns, type AgentEvent, type AgentRun, type AgentConversationSummary } from "@/services/api/agent";
import { cloudAgentConversationServerId, cloudAgentConversationTitle, reconcileAgentSubmissionErrors, type CloudAgentConversation } from "@/services/cloud-agent-conversations";

/** 只缓存当前轮的上下文读数。实时消息可能已推进恢复游标，尚未合入历史事件列表。 */
export type CloudAgentHistorySnapshot = CloudAgentConversation & { contextUsage?: AgentContextUsage };

export function restoreCloudAgentContextUsage({ run, runs, lastEventSeq, contextUsage }: CloudAgentHistorySnapshot): AgentContextUsage {
    if (!run) return emptyAgentContextUsage("");
    const cursor = lastEventSeq ?? Number.MAX_SAFE_INTEGER;
    const savedSeq = contextUsage ? Math.max(contextUsage.readingSeq, contextUsage.compactionSeq) : 0;
    const saved = contextUsage?.runId === run.id && Number.isSafeInteger(savedSeq) && savedSeq <= cursor ? contextUsage : undefined;
    if (saved && savedSeq === cursor) return saved;
    const history = runs?.find((item) => item.id === run.id && item.conversationId === run.conversationId);
    // 历史只归约压力和压缩事件，不回放工具或页面操作。运行快照可能只含尾部窗口。
    const relevant = (event: AgentEvent) => event.runId === run.id && event.type?.startsWith("context_") && Number.isSafeInteger(event.seq) && event.seq > (saved ? savedSeq : 0) && event.seq <= cursor;
    const events = history !== run ? history?.events?.filter(relevant) || [] : [];
    events.push(...(run.events?.filter(relevant) || []));
    events.sort((a, b) => a.seq - b.seq);
    return events.reduce<AgentContextUsage>(reduceAgentContextUsage, saved || emptyAgentContextUsage(run.id));
}

export type CloudAgentHistoryClient = {
    listConversations: typeof listAgentConversations;
    getConversation: typeof getAgentConversation;
    listRuns: typeof listAgentConversationRuns;
    getRun: typeof getAgentRun;
};
const defaultClient: CloudAgentHistoryClient = { listConversations: listAgentConversations, getConversation: getAgentConversation, listRuns: listAgentConversationRuns, getRun: getAgentRun };
const terminal = new Set<AgentRun["status"]>(["completed", "failed", "cancelled", "rejected"]);
type HistoryOptions = { signal?: AbortSignal; scope?: string; client?: CloudAgentHistoryClient };
type RefreshHistoryOptions = HistoryOptions & { canvasId?: string; existing?: CloudAgentConversation[]; observedConversationIds?: string[] };

function checkRequest(options: HistoryOptions, scope: string) {
    options.signal?.throwIfAborted();
    if (getActiveUserScope() !== scope) throw new DOMException("账号已切换，已停止恢复原账号对话", "AbortError");
}

function confirmedMissing(cause: unknown) {
    return cause instanceof ApiError && cause.status === 404 && cause.reason === "not_found";
}

function assertConversation(conversationId: string, runs: AgentRun[]) {
    if (runs.some((run) => run.conversationId !== conversationId)) throw new Error("Agent 对话归属不一致，已停止恢复");
}

function orderRuns(runs: AgentRun[]) {
    const byId = new Map<string, AgentRun>();
    for (const run of runs) {
        const previous = byId.get(run.id);
        if (!previous || (run.revision || 0) >= (previous.revision || 0)) byId.set(run.id, run);
    }
    const ordered: AgentRun[] = [];
    const visiting = new Set<string>();
    const seen = new Set<string>();
    const visit = (run: AgentRun) => {
        if (seen.has(run.id)) return;
        if (visiting.has(run.id)) throw new Error("Agent 对话轮次关系异常，请重新读取历史");
        visiting.add(run.id);
        const parent = run.parentId ? byId.get(run.parentId) : undefined;
        if (parent) visit(parent);
        visiting.delete(run.id);
        seen.add(run.id);
        ordered.push(run);
    };
    [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).forEach(visit);
    return ordered;
}

/** 历史和实时事件使用同一归约，但历史不会触发预演或再次执行工具。 */
export function projectCloudAgentConversation(conversationId: string, sourceRuns: AgentRun[]): CloudAgentConversation {
    assertConversation(conversationId, sourceRuns);
    const runs = orderRuns(sourceRuns);
    let messages: CloudAgentChatMessage[] = [];
    for (const [runIndex, source] of runs.entries()) {
        // Replay the local prefix from zero, keeping an explicit server
        // delivery authoritative even when an old event is replayed later.
        let run: AgentRun | null = { ...source, latestSeq: 0 };
        if (source.userPrompt) messages.push({ id: `user-${source.id}`, role: "user", text: source.userPrompt });
        const seen = new Set<number>();
        for (const event of [...(source.events || [])].sort((a, b) => a.seq - b.seq)) {
            if (event.runId !== source.id || !Number.isSafeInteger(event.seq) || event.seq <= 0 || seen.has(event.seq)) continue;
            seen.add(event.seq);
            applyAgentEvent(
                event,
                (update) => {
                    messages = typeof update === "function" ? update(messages) : update;
                },
                (update) => {
                    run = typeof update === "function" ? update(run) : update;
                },
                () => {},
            );
        }
        if (!source.delivery && run?.delivery) runs[runIndex] = { ...source, delivery: run.delivery };
        if (source.activeMessage?.text)
            applyAgentEvent(
                { eventId: `${source.id}:history-message`, runId: source.id, seq: 0, type: "assistant_snapshot", payload: source.activeMessage, createdAt: source.updatedAt },
                (update) => {
                    messages = typeof update === "function" ? update(messages) : update;
                },
                () => {},
                () => {},
            );
        applyAgentEvent(
            { eventId: `${source.id}:history-status`, runId: source.id, seq: 0, type: "run_status", payload: { ...source }, createdAt: source.updatedAt },
            (update) => {
                messages = typeof update === "function" ? update(messages) : update;
            },
            () => {},
            () => {},
        );
        if (terminal.has(source.status)) messages = messages.map((message) => ({ ...message, streaming: false }));
    }
    const run = runs.at(-1) || null;
    const lastEventSeq = (run?.events || []).reduce((seq, event) => (event.runId === run?.id && event.seq > seq ? event.seq : seq), run?.latestSeq || 0);
    return {
        id: conversationId,
        serverConversationId: conversationId,
        runs,
        lastEventSeq,
        title: cloudAgentConversationTitle(messages, Boolean(run?.branchId || run?.branchFrom)),
        messages,
        run,
        model: run?.model,
        permissionMode: run?.permissionMode || "request_approval",
        skillIds: run?.skills?.map((skill) => skill.id),
        createdAt: runs[0]?.createdAt || "",
        updatedAt: run?.updatedAt || "",
    };
}

/**
 * 列表视图每轮只带尾部一窗（eventSeqBase 之后），单独看永远不是 1..N 的完整前缀。
 * 本机已恢复过的同一轮事件按 seq 不可变，与尾部窗口合并后取从 1 连续的前缀：
 * 追平 eventCount 就不发请求，否则只从前缀末尾增量读，不能把游标清零全量重拉。
 */
function knownRunPrefix(run: AgentRun, cached: AgentRun | undefined) {
    const known = new Map<number, AgentEvent>();
    for (const event of [...(cached?.id === run.id ? cached.events || [] : []), ...(run.events || [])]) if (event.runId === run.id && Number.isSafeInteger(event.seq) && event.seq > 0) known.set(event.seq, event);
    const events: AgentEvent[] = [];
    while (known.has(events.length + 1)) events.push(known.get(events.length + 1)!);
    // 本机前缀比服务端计数还长说明缓存与服务端不一致，丢弃后从第一条重新读。
    return typeof run.eventCount === "number" && events.length > run.eventCount ? [] : events;
}

async function restoreRun(run: AgentRun, cached: AgentRun | undefined, client: CloudAgentHistoryClient, options: HistoryOptions, scope: string) {
    const events = knownRunPrefix(run, cached);
    let seq = events.length;
    let snapshot = run;
    if (typeof run.eventCount === "number" && seq === run.eventCount) return { ...run, events, latestSeq: seq, eventsTruncated: false };
    do {
        checkRequest(options, scope);
        const { run: next } = await client.getRun(run.id, options.signal, { sinceSeq: seq, fromStart: seq === 0, eventLimit: 500 });
        checkRequest(options, scope);
        if (next.id !== run.id || next.conversationId !== run.conversationId) throw new Error("Agent 轮次归属不一致，已停止恢复");
        const page = [...new Map((next.events || []).filter((event) => event.runId === run.id && Number.isSafeInteger(event.seq) && event.seq > seq).map((event) => [event.seq, event])).values()].sort((a, b) => a.seq - b.seq);
        if (page.some((event, index) => event.seq !== seq + index + 1) || (!page.length && seq < (next.eventCount || 0))) throw new Error("Agent 历史事件未完整返回，请重试读取");
        snapshot = next;
        events.push(...page);
        if (!page.length) break;
        seq = page.at(-1)!.seq;
    } while (seq < (snapshot.eventCount || 0));
    return { ...snapshot, events, latestSeq: seq, eventsTruncated: false };
}

export async function loadCloudAgentConversation(conversationId: string, options: HistoryOptions & { existing?: CloudAgentConversation } = {}): Promise<CloudAgentConversation> {
    if (!conversationId.trim()) throw new Error("缺少 Agent 对话 ID");
    const scope = options.scope || getActiveUserScope();
    const client = options.client || defaultClient;
    const runs: AgentRun[] = [];
    const cursors = new Set<string>();
    let after: string | undefined;
    do {
        checkRequest(options, scope);
        const page = await client.listRuns(conversationId, { after, limit: 100, signal: options.signal }).catch((cause) => {
            checkRequest(options, scope);
            if (!after && options.existing && cloudAgentConversationServerId(options.existing) === conversationId && confirmedMissing(cause)) return null;
            throw cause;
        });
        checkRequest(options, scope);
        if (!page) return { ...options.existing!, cloudMissing: true };
        assertConversation(conversationId, page.items);
        runs.push(...page.items);
        after = page.nextCursor;
        if (after && cursors.has(after)) throw new Error("Agent 历史分页未前进，请重新读取对话");
        if (after) cursors.add(after);
    } while (after);
    const ordered = orderRuns(runs);
    // 只复用同一服务端对话的本机快照；旧缓存没有 conversationId 时 run.id 仍需逐条匹配。
    const existingId = options.existing ? cloudAgentConversationServerId(options.existing) : undefined;
    const cachedRuns = new Map(!existingId || existingId === conversationId ? (options.existing?.runs || []).map((run) => [run.id, run]) : []);
    const restored = new Array<AgentRun>(ordered.length);
    let index = 0;
    await Promise.all(
        Array.from({ length: Math.min(4, ordered.length) }, async () => {
            while (index < ordered.length) {
                const current = index++;
                restored[current] = await restoreRun(ordered[current], cachedRuns.get(ordered[current].id), client, options, scope);
            }
        }),
    );
    checkRequest(options, scope);
    const remote = projectCloudAgentConversation(conversationId, restored);
    return options.existing ? mergeCloudAgentConversation(options.existing, remote) : remote;
}

export function mergeCloudAgentConversation(local: CloudAgentConversation, remote: CloudAgentConversation): CloudAgentConversation {
    const identity = cloudAgentConversationServerId(local);
    // 旧浏览器缓存没有 conversationId 时，只能通过同一个已确认 run ID 认领，不能按文本或本地 ID 猜测。
    if (identity ? identity !== cloudAgentConversationServerId(remote) : !local.run || !remote.runs?.some((run) => run.id === local.run?.id)) throw new Error("Agent 对话归属不一致，已保留原本地对话");
    if (remote.cloudMissing) return { ...local, cloudMissing: true };
    const byId = new Map(local.messages.map((message) => [message.id, message]));
    const submittedUserIds = new Map((remote.runs || []).filter((run) => run.idempotencyKey).map((run) => [`user-${run.id}`, `user-${run.idempotencyKey}`]));
    const consumed = new Set<string>();
    const messages = remote.messages.map((message) => {
        const submittedId = message.role === "user" ? submittedUserIds.get(message.id) : undefined;
        const cached = byId.get(message.id) || (submittedId ? byId.get(submittedId) : undefined);
        if (!cached) return message;
        consumed.add(cached.id);
        const localDetail = recordValue(cached.detail);
        const remoteDetail = recordValue(message.detail);
        if (message.role === "tool" && cached.title === message.title && typeof localDetail.navigation === "string" && remoteDetail.callId && remoteDetail.callId === localDetail.callId)
            return { ...message, detail: { ...remoteDetail, navigation: localDetail.navigation } };
        // 分支入口仅属于云端当前确认的正式答复，不能从旧缓存复活已失败或待清理轮次。
        if (message.role === "assistant") return { ...cached, ...message, answerRunId: message.answerRunId, branchFrom: message.branchFrom };
        return message.role === "user" ? { ...message, ...cached, id: message.id } : { ...cached, ...message };
    });
    messages.push(...local.messages.filter((message) => !consumed.has(message.id) && !remote.messages.some((entry) => entry.id === message.id)));
    const newerLocalRun =
        local.run && remote.run?.id === local.run.id && ((local.run.revision || 0) > (remote.run.revision || 0) || (local.lastEventSeq || 0) > (remote.lastEventSeq || 0) || (terminal.has(local.run.status) && !terminal.has(remote.run.status)));
    return {
        ...local,
        ...remote,
        cloudMissing: remote.cloudMissing,
        id: local.id,
        messages: reconcileAgentSubmissionErrors(newerLocalRun ? local.messages : messages, local.id, remote.runs || []),
        ...(newerLocalRun ? { run: local.run, lastEventSeq: Math.max(local.lastEventSeq || 0, remote.lastEventSeq || 0) } : {}),
        ...(local.run?.production && remote.run?.id === local.run.id && remote.run.production?.id === local.run.production.id
            ? { run: { ...(newerLocalRun ? local.run : remote.run), production: newestProduction(local.run.production, remote.run.production) } }
            : {}),
        draft: local.draft,
        draftTarget: local.draftTarget,
        draftPrefill: local.draftPrefill,
        branchDraft: undefined,
        localNewCanvasId: local.localNewCanvasId,
        localSelectedCanvasId: local.localSelectedCanvasId,
        permissionMode: local.permissionMode,
        model: local.model || remote.model,
        skillIds: local.skillIds || remote.skillIds,
    };
}

export function mergeCloudAgentConversations(local: CloudAgentConversation[], remote: CloudAgentConversation[]) {
    const remaining = new Map(remote.map((conversation) => [cloudAgentConversationServerId(conversation), conversation]));
    const conversations = local.map((conversation) => {
        const key = cloudAgentConversationServerId(conversation);
        const restored = key ? remaining.get(key) : [...remaining.values()].find((entry) => conversation.run && entry.runs?.some((run) => run.id === conversation.run?.id));
        if (!restored) return conversation;
        remaining.delete(cloudAgentConversationServerId(restored));
        return mergeCloudAgentConversation(conversation, restored);
    });
    return [...conversations, ...remaining.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function unchanged(summary: AgentConversationSummary, cached: CloudAgentConversation | undefined) {
    const run = cached?.run;
    return run?.id === summary.latestRunId && (run.revision || 0) === summary.revision && run.status === summary.status && Boolean(run.cleanupPending) === Boolean(summary.cleanupPending);
}

// Visual checks and settlement can finish after SSE closes, without changing
// the parent revision. Refresh only the observed turn, keeping its full event
// prefix and its resume cursor intact.
async function refreshTerminalBudget(cached: CloudAgentConversation, id: string, options: RefreshHistoryOptions, client: CloudAgentHistoryClient, scope: string) {
    const run = cached.run;
    if ((!run?.budgetSummary && !run?.production) || !terminal.has(run.status) || run.cleanupPending || !options.observedConversationIds?.includes(id)) return cached;
    checkRequest(options, scope);
    const { run: next } = await client.getRun(run.id, options.signal, { sinceSeq: cached.lastEventSeq ?? run.latestSeq ?? 0, eventLimit: 1 });
    checkRequest(options, scope);
    if (next.id !== run.id || next.conversationId !== id || run.canvasId !== next.canvasId || run.branchId !== next.branchId) throw new Error("助手费用记录归属不一致，已停止恢复");
    if ((next.revision ?? 0) < (run.revision ?? 0)) return cached;
    if (next.revision !== run.revision || next.status !== run.status || next.cleanupPending || (next.eventCount ?? 0) > (cached.lastEventSeq ?? run.latestSeq ?? 0)) {
        return loadCloudAgentConversation(id, { ...options, scope, client, existing: cached });
    }
    const fields = { production: newestProduction(run.production, next.production), budgetSummary: next.budgetSummary, spentCredits: next.spentCredits, recoveryOptions: next.recoveryOptions, delivery: next.delivery ?? run.delivery };
    return { ...cached, run: { ...run, ...fields }, runs: cached.runs?.map((entry) => (entry.id === run.id ? { ...entry, ...fields } : entry)) };
}

export async function refreshCloudAgentConversations(options: RefreshHistoryOptions = {}): Promise<CloudAgentConversation[]> {
    const scope = options.scope || getActiveUserScope();
    const client = options.client || defaultClient;
    const summaries: AgentConversationSummary[] = [];
    const cursors = new Set<string>();
    let before: string | undefined;
    if (options.canvasId)
        do {
            checkRequest(options, scope);
            const page = await client.listConversations({ canvasId: options.canvasId, before, limit: 100, signal: options.signal }).catch((cause) => {
                // 画布还没存到服务端（新建草稿、首次同步未完成）时目录返回 404：服务端不会有这块画布的对话，按空目录处理；发送前会先保存画布。
                if (!before && cause instanceof ApiError && cause.status === 404) return { items: [], nextCursor: undefined };
                throw cause;
            });
            checkRequest(options, scope);
            summaries.push(...page.items);
            before = page.nextCursor;
            if (before && cursors.has(before)) throw new Error("Agent 对话目录分页未前进");
            if (before) cursors.add(before);
        } while (before);
    const byId = new Map(summaries.map((summary) => [summary.id, summary]));
    const ids = [...new Set([...byId.keys(), ...(options.observedConversationIds || [])])];
    const conversations = new Array<CloudAgentConversation>(ids.length);
    let index = 0;
    await Promise.all(
        Array.from({ length: Math.min(4, ids.length) }, async () => {
            while (index < ids.length) {
                const current = index++;
                const id = ids[current];
                const cached = options.existing?.find((conversation) => cloudAgentConversationServerId(conversation) === id);
                let summary = byId.get(id);
                // 已选对话不在当前画布目录里时，先读单条摘要判断是否变化，不能每轮重读全部轮次。
                if (!summary && cached) {
                    if (cached.cloudMissing) {
                        conversations[current] = cached;
                        continue;
                    }
                    checkRequest(options, scope);
                    const observed = await client.getConversation(id, options.signal).catch((cause) => {
                        if (confirmedMissing(cause)) return null;
                        throw cause;
                    });
                    checkRequest(options, scope);
                    if (!observed) {
                        conversations[current] = { ...cached, cloudMissing: true };
                        continue;
                    }
                    if (observed.id !== id) throw new Error("Agent 对话归属不一致，已停止恢复");
                    summary = observed;
                }
                conversations[current] =
                    summary && cached && !cached.cloudMissing && unchanged(summary, cached) ? await refreshTerminalBudget(cached, id, options, client, scope) : await loadCloudAgentConversation(id, { ...options, scope, client, existing: cached });
            }
        }),
    );
    checkRequest(options, scope);
    return conversations;
}
