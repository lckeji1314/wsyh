// 画布 Agent 事件流的归约：把后端推送的 AgentEvent 逐条合并进面板的消息列表。
//
// 事件可能重复（断线重连会重放最近一段）也可能乱序到达，因此所有写入都按事件 ID
// 或工具调用 ID 去重合并（appendUniqueMessage / upsertTextMessage / upsertMediaToolTrace），
// 而不是简单追加。这里只处理数据，不涉及渲染。
import { newestProduction } from "./agent-production";

import { agentDelegationLabel } from "@/lib/canvas/cloud-agent-plan";
import { agentEventPayload, isAgentEvent, type AgentCollaborationEventPayload, type AgentEvent, type AgentQueueNotice, type AgentRun } from "@/services/api/agent";
import type { Dispatch, SetStateAction } from "react";
import type { CloudAgentChatMessage, CloudAgentPlanItem } from "@/components/canvas/canvas-cloud-agent-chat-ui";
import { AGENT_APPROVAL_SUPERSEDED_BY_NODE } from "@/lib/canvas/agent-media-approval";
import { agentToolRetry, mergeAgentToolRetry } from "@/lib/canvas/agent-tool-retry";
import { agentErrorPresentation } from "@/lib/canvas/agent-error-presentation";
import { mergeAgentMediaBatchProgress } from "@/lib/canvas/cloud-agent-media-batch";

const QUESTION_FIELD_TYPES = ["single_select", "multi_select", "segmented", "text", "textarea", "model_picker"] as const;
type QuestionFieldType = (typeof QUESTION_FIELD_TYPES)[number];

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function scalarString(value: unknown): string | undefined {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return undefined;
}

function textFromPayload(payload: Record<string, unknown>): string {
    return scalarString(payload.text || payload.summary || payload.message) || "";
}

function planIds(value: unknown): string[] {
    return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === "string" && !!id.trim()))] : [];
}

function parsePlanItems(payload: Record<string, unknown>): CloudAgentPlanItem[] | undefined {
    if (!Array.isArray(payload.items)) return;
    const ready = new Set(planIds(payload.readyIds));
    const blocked = new Set(planIds(payload.blockedIds));
    const items: CloudAgentPlanItem[] = [];
    const seen = new Set<string>();
    for (const raw of payload.items) {
        // 只接受完整快照。脏数据不能清空旧计划或移除某一步的依赖。
        if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim() || typeof raw.title !== "string" || !raw.title.trim() || seen.has(raw.id)) return;
        seen.add(raw.id);
        const reason = typeof raw.blockedReason === "string" ? raw.blockedReason.trim() : "";
        const blockedReason = reason || (blocked.has(raw.id) ? "等待前置步骤" : "");
        const item: CloudAgentPlanItem = { id: raw.id, title: raw.title, status: "pending" };
        if (blockedReason) item.blockedReason = blockedReason;
        else if (raw.status === "done" && raw.verification !== "unverified") item.status = "done";
        else if (raw.status === "doing") item.status = "doing";
        if (!blockedReason && item.status !== "done" && payload.replanRequired !== true && ready.has(item.id)) item.ready = true;
        if (raw.verification === "verified" || raw.verification === "reported" || raw.verification === "unverified") item.verification = raw.verification;
        if (Array.isArray(raw.dependsOn)) item.dependsOn = planIds(raw.dependsOn);
        if (Array.isArray(raw.resultRefs)) item.resultRefs = planIds(raw.resultRefs);
        if (typeof raw.role === "string") item.role = raw.role;
        if (raw.delegate === true) item.delegate = true;
        if (typeof raw.toolName === "string") item.toolName = raw.toolName;
        if (typeof raw.approvalId === "string") item.approvalId = raw.approvalId;
        items.push(item);
    }
    return items;
}

function parseQuestionOptions(value: unknown) {
    if (!Array.isArray(value)) return [];
    const options: Array<{ label: string; detail?: string; recommended?: boolean }> = [];
    for (const raw of value) {
        if (!isRecord(raw)) continue;
        const label = scalarString(raw.label)?.trim() || "";
        if (!label) continue;
        options.push({ label, detail: raw.detail === undefined ? undefined : scalarString(raw.detail), recommended: raw.recommended === true });
    }
    return options;
}

function parseQuestionFields(value: unknown) {
    if (!Array.isArray(value)) return [];
    const fields = [];
    for (const raw of value) {
        if (!isRecord(raw)) continue;
        const id = scalarString(raw.id)?.trim() || "";
        const title = scalarString(raw.title)?.trim() || scalarString(raw.label)?.trim() || "";
        if (!id || !title) continue;
        const rawType = scalarString(raw.type);
        const type: QuestionFieldType = QUESTION_FIELD_TYPES.includes(rawType as QuestionFieldType) ? (rawType as QuestionFieldType) : "single_select";
        const rawOptions = Array.isArray(raw.options) ? raw.options : undefined;
        const options = parseQuestionOptions(rawOptions).map((option, index) => {
            const rawOption = rawOptions?.[index];
            return {
                ...option,
                id: isRecord(rawOption) && rawOption.id !== undefined ? scalarString(rawOption.id) : undefined,
            };
        });
        const defaultValue = Array.isArray(raw.defaultValue) ? raw.defaultValue.map((item) => scalarString(item) || "") : scalarString(raw.defaultValue);
        fields.push({
            id,
            title,
            type,
            options: rawOptions ? options : undefined,
            defaultValue,
            required: raw.required === true,
            allowCustom: raw.allowCustom === true,
            placeholder: raw.placeholder === undefined ? undefined : scalarString(raw.placeholder),
            ...(typeof raw.section === "string" && raw.section.trim() ? { section: raw.section.trim() } : {}),
        });
    }
    return fields;
}

function parseMemoryChanges(value: unknown) {
    if (!Array.isArray(value)) return [];
    const changes: Array<{ kind: "add" | "replace" | "remove"; section: string; before?: string; after?: string }> = [];
    for (const raw of value) {
        if (!isRecord(raw)) continue;
        const kind = raw.kind === "replace" || raw.kind === "remove" ? raw.kind : "add";
        changes.push({
            kind,
            section: scalarString(raw.section) || "",
            before: raw.before === undefined ? undefined : scalarString(raw.before),
            after: raw.after === undefined ? undefined : scalarString(raw.after),
        });
    }
    return changes;
}

function parseSkillSuggestions(value: unknown) {
    if (!Array.isArray(value)) return [];
    const skills: Array<{ skillId: string; name: string; summary?: string; tag?: string }> = [];
    for (const raw of value) {
        if (!isRecord(raw)) continue;
        const skillId = scalarString(raw.skillId) || "";
        const name = scalarString(raw.name) || "";
        if (!skillId || !name) continue;
        skills.push({
            skillId,
            name,
            summary: raw.summary === undefined ? undefined : scalarString(raw.summary),
            tag: raw.tag === undefined ? undefined : scalarString(raw.tag),
        });
    }
    return skills;
}

/** 待用户处理的 Agent 审批（面板状态与事件归约共用）。 */
export type ApprovalState = { approvalId: string; detail: Record<string, unknown>; reason: string };

const CANVAS_MUTATION_TOOLS = new Set([
    "canvas_apply_ops",
    "canvas_arrange_nodes",
    "canvas_build_board",
    "canvas_create_storyboard",
    "canvas_edit_storyboard",
    "canvas_create_character",
    "canvas_edit_batch_table",
    "previs_scene_create",
    "previs_apply_patch",
]);

export function positiveNumber(value: string) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : undefined;
}

function compactionMessageID(event: AgentEvent, payload: Record<string, unknown>) {
    const compactionID = typeof payload.compactionId === "string" ? payload.compactionId.trim() : "";
    const eventKey = event.eventId || (Number.isFinite(event.seq) ? `seq-${event.seq}` : "event");
    return compactionID ? `compaction-${event.runId}-${compactionID}` : `compaction-${event.runId}-${eventKey}`;
}

function compactTokenLabel(value: unknown) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "";
    if (value >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`;
    if (value >= 1_000) return `${Math.round(value / 100) / 10}K`;
    return Math.round(value).toLocaleString("zh-CN");
}

function compactionCompletedText(payload: Record<string, unknown>) {
    const before = compactTokenLabel(payload.tokensBefore);
    const after = compactTokenLabel(payload.estimatedTokensAfter);
    return before && after ? `上下文压缩完成（${before} → ${after} Token）` : "上下文压缩完成";
}

function countValue(value: unknown) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function upsertCollaboration(messages: CloudAgentChatMessage[], event: AgentEvent, payload: AgentCollaborationEventPayload): CloudAgentChatMessage[] {
    const group = event.type.startsWith("parallel_read_");
    const key = group ? payload.groupId : payload.childId;
    if (!event.runId || typeof key !== "string" || !key.trim() || !Number.isSafeInteger(event.seq) || event.seq <= 0) return messages;
    const id = JSON.stringify([event.runId, group ? "parallel-read" : "subagent", key]);
    const index = messages.findIndex((m) => m.id === id);
    const previous = messages[index]?.collaboration;
    if (previous && event.seq <= previous.seq) return messages;

    const cancelled = event.type === "subagent_cancelled" || payload.status === "cancelled";
    const failed = event.type === "subagent_failed" || payload.status === "failed";
    const complete = event.type === "subagent_completed" || event.type === "parallel_read_completed";
    const active = !(cancelled || failed || complete);
    if (active && previous?.active === false) return messages;
    const count = group ? (countValue(payload.count) ?? previous?.count) : undefined;
    const failures = group ? countValue(payload.failed) : undefined;
    const status = cancelled ? "已取消" : complete && failures ? "已结束" : failed ? "执行失败" : complete ? "已完成" : payload.status === "queued" ? "排队中" : "进行中";
    const role = typeof payload.role === "string" ? payload.role.trim() : "";
    const label = group ? "并行读取" : role ? agentDelegationLabel(role) : (previous?.label ?? agentDelegationLabel());
    const title = typeof payload.title === "string" && payload.title.trim() ? payload.title.trim().slice(0, 120) : previous?.title;
    const collaboration = { runId: event.runId, seq: event.seq, active, label, title, count };
    const caption = [label, title, count === undefined ? undefined : `${count} 项`, status, failures ? `${failures} 项失败` : undefined].filter(Boolean).join(" · ");
    // Only public display fields are persisted. Never fold internal prompts or tool bodies into a parent reply.
    const input = payload.usageKnown === false ? undefined : countValue(payload.inputTokens);
    const output = payload.usageKnown === false ? undefined : countValue(payload.outputTokens);
    const usage = [input === undefined ? undefined : `输入 ${input}`, output === undefined ? undefined : `输出 ${output}`].filter(Boolean).join(" / ");
    const detail = typeof payload.text === "string" ? payload.text.trim().slice(0, 200) : "";
    const meta = [detail, usage ? `${usage} Token` : undefined].filter(Boolean).join(" · ") || undefined;
    const row: CloudAgentChatMessage = { id, role: "system", text: caption, meta, collaboration };
    if (index === -1) return [...messages, row];
    const next = [...messages];
    next[index] = row;
    return next;
}

function stopCollaboration(messages: CloudAgentChatMessage[], runId: string): CloudAgentChatMessage[] {
    if (!messages.some((message) => message.collaboration?.active && message.collaboration.runId === runId)) return messages;
    return messages.map((message) => {
        const work = message.collaboration;
        if (!work?.active || work.runId !== runId) return message;
        return { ...message, collaboration: { ...work, active: false }, text: [work.label, work.title, "已停止"].filter(Boolean).join(" · "), meta: undefined };
    });
}

const queueLabels: Record<AgentQueueNotice["reason"], string> = {
    waiting_capacity: "正在等待运行名额",
    queue_full: "运行队列已满，等待后台重新检查",
    queue_timeout: "等待运行名额超时，正在核对原任务",
    service_closing: "运行服务正在关闭，等待恢复",
    under_pressure: "运行服务繁忙，等待后台重新检查",
    runtime_interrupted: "运行连接中断，等待核对原任务",
    admitted: "",
};

const queueClearingEvents = new Set(["run_completed", "run_failed", "run_cancelled", "approval_requested", "approval_decided", "assistant_message", "tool_started", "user_question"]);

function queueProjection(event: AgentEvent): AgentRun["runtimeQueue"] {
    if (!Number.isSafeInteger(event.seq) || event.seq <= 0) return;
    if (queueClearingEvents.has(event.type)) return { seq: event.seq };
    if (!isAgentEvent(event, "agent_queue")) return;
    const reason = event.payload?.reason;
    if (typeof reason !== "string" || !Object.hasOwn(queueLabels, reason)) return;
    if (reason === "admitted") return { seq: event.seq };
    const text = typeof event.payload.text === "string" ? event.payload.text.trim().slice(0, 160) : "";
    return { seq: event.seq, notice: { reason, text: text || queueLabels[reason] } };
}

// 恢复历史时，以该轮真实事件为准。快照、前端重连和用户插话本身都不能证明已获得执行名额。
export function agentQueueNotice(run?: AgentRun | null): AgentQueueNotice | undefined {
    if (!run || (run.status !== "running" && run.status !== "queued") || run.cleanupPending || run.approval) return;
    if (run.runtimeQueue && run.runtimeQueue.seq >= (run.latestSeq ?? 0)) return run.runtimeQueue.notice;
    let latest = run.runtimeQueue;
    for (const event of run.events || []) {
        if (event.runId !== run.id || event.seq <= (latest?.seq ?? 0)) continue;
        latest = queueProjection(event) ?? latest;
    }
    return latest?.notice;
}

export function applyAgentEvent(
    event: AgentEvent,
    setMessages: Dispatch<SetStateAction<CloudAgentChatMessage[]>>,
    setRun: Dispatch<SetStateAction<AgentRun | null>>,
    setApproval: Dispatch<SetStateAction<ApprovalState | null>>,
    requestPreview?: (detail: Record<string, unknown>) => void,
) {
    const payload = agentEventPayload(event);
    const text = textFromPayload(payload);
    const queue = queueProjection(event);
    if (queue) {
        setRun((current) => {
            if (!current || current.id !== event.runId || current.cleanupPending || ["completed", "failed", "cancelled", "rejected"].includes(current.status) || event.seq <= Math.max(current.latestSeq ?? 0, current.runtimeQueue?.seq ?? 0)) return current;
            if (!queue.notice && !current.runtimeQueue?.notice && event.type !== "agent_queue" && !agentQueueNotice(current)) return current;
            return { ...current, runtimeQueue: queue };
        });
    }
    if (event.type === "agent_queue") return;
    if (isAgentEvent(event, "delivery_updated")) {
        const delivery = event.payload?.delivery;
        if (!delivery || typeof delivery.status !== "string" || !Array.isArray(delivery.items)) return;
        setRun((current) => {
            // Replaying an older persisted receipt must not downgrade a newer
            // server snapshot. Synthetic observations never move the cursor.
            if (!current || current.id !== event.runId || event.seq <= 0 || (current.latestSeq ?? 0) >= event.seq) return current;
            return { ...current, delivery, latestSeq: event.seq };
        });
        return;
    }
    if (
        isAgentEvent(event, "subagent_started") ||
        isAgentEvent(event, "subagent_progress") ||
        isAgentEvent(event, "subagent_completed") ||
        isAgentEvent(event, "subagent_failed") ||
        isAgentEvent(event, "subagent_cancelled") ||
        isAgentEvent(event, "parallel_read_started") ||
        isAgentEvent(event, "parallel_read_completed")
    ) {
        if (isRecord(event.payload)) setMessages((current) => upsertCollaboration(current, event, event.payload));
        return;
    }
    if (isAgentEvent(event, "run_completed") || isAgentEvent(event, "run_cancelled") || isAgentEvent(event, "run_failed") || (isAgentEvent(event, "approval_decided") && event.payload.decision === "reject")) {
        setMessages((current) => stopCollaboration(current, event.runId));
    }
    if (isAgentEvent(event, "run_status")) {
        const statusPayload = event.payload;
        const snapshotApproval = statusPayload.approval;
        const nextStatus = statusPayload.status;
        const terminal = nextStatus !== undefined && ["completed", "failed", "cancelled", "rejected"].includes(nextStatus);
        setRun((current) =>
            current && current.id === event.runId && (statusPayload.revision === undefined || statusPayload.revision >= (current.revision ?? 0))
                ? {
                      ...current,
                      status: nextStatus || current.status,
                      runtimeQueue: nextStatus && nextStatus !== "queued" && nextStatus !== "running" && current.runtimeQueue ? { seq: current.runtimeQueue.seq } : current.runtimeQueue,
                      updatedAt: event.createdAt,
                      revision: statusPayload.revision ?? current.revision,
                      cleanupPending: Boolean(statusPayload.cleanupPending),
                      failureMessage: statusPayload.failureMessage || "",
                      skills: statusPayload.skills,
                      spentCredits: statusPayload.spentCredits,
                      budgetSummary: statusPayload.budgetSummary,
                      production: newestProduction(current.production, statusPayload.production),
                      delivery: statusPayload.delivery ?? current.delivery,
                      recoveryOptions: statusPayload.recoveryOptions,
                      targetScope: statusPayload.targetScope ?? current.targetScope,
                      step: statusPayload.step ?? 0,
                      approval: snapshotApproval,
                      pendingPageObservation: statusPayload.pendingPageObservation,
                  }
                : current,
        );
        if (terminal) {
            setMessages((current) => {
                const revision = statusPayload.revision || 0;
                const answer =
                    nextStatus === "completed" && !statusPayload.cleanupPending && Number.isSafeInteger(revision) && revision > 0
                        ? current.findLast((message) => message.answerRunId === event.runId && message.role === "assistant" && !message.reasoning && !message.streaming && message.text.trim())
                        : undefined;
                return stopCollaboration(current, event.runId).map((message) => {
                    if (message.id === `plan-${event.runId}` && message.planItems?.length) return { ...message, planTerminal: true, streaming: false };
                    if (message === answer) return { ...message, branchFrom: { runId: event.runId, revision } };
                    if (message.branchFrom?.runId === event.runId) return { ...message, branchFrom: undefined };
                    return message;
                });
            });
        }
        if (nextStatus === "failed") {
            setMessages((current) => upsertRunFailure(current, event, statusPayload.failureMessage || ""));
        }
        if (snapshotApproval && !snapshotApproval.decision && snapshotApproval.approvalId) {
            setApproval((current) => ({ approvalId: snapshotApproval.approvalId, detail: snapshotApproval, reason: current?.approvalId === snapshotApproval.approvalId ? current.reason : snapshotApproval.reason || "" }));
        } else {
            setApproval(null);
        }
        return;
    }
    if (isAgentEvent(event, "approval_decided")) {
        const decidedPayload = event.payload;
        setApproval(null);
        if (decidedPayload.decision === AGENT_APPROVAL_SUPERSEDED_BY_NODE) {
            setMessages((current) =>
                appendUniqueMessage(current, {
                    id: event.eventId,
                    role: "system",
                    text: text || "你已在画布节点上直接提交了生成，本次审批已自动关闭；Agent 不会重复提交或扣费。",
                }),
            );
            return;
        }
        if (decidedPayload.decision === "reject") {
            setMessages((current) =>
                appendUniqueMessage(current, {
                    id: event.eventId,
                    role: "system",
                    text: text || "已拒绝本次操作，未写入画布。你可以告诉 Agent 修改方向后重新申请。",
                }),
            );
        }
        if (decidedPayload.decision === "approve") {
            const preview = decidedPayload.preview;
            if (preview?.title && typeof preview.title === "string" && ["workspace_form", "workspace_canvas", "admin_channel", "drama_settings", "drama_shot", "ecommerce_quality"].includes(String(preview.kind || ""))) {
                setMessages((current) => appendUniqueMessage(current, { id: event.eventId, role: "system", text: `已同意${preview.title}` }));
            }
        }
        return;
    }
    if (isAgentEvent(event, "progress_summary")) {
        setMessages((current) => appendUniqueMessage(current, { id: event.eventId, role: "system", text: text || "Agent 正在整理执行计划" }));
        return;
    }
    if (isAgentEvent(event, "assistant_delta")) {
        setMessages((current) => upsertTextMessage(current, event.payload.messageId || "assistant", text, true));
        return;
    }
    if (isAgentEvent(event, "reasoning_delta") || isAgentEvent(event, "reasoning_message")) {
        const id = event.payload.messageId || `${event.runId}:reasoning`;
        setMessages((current) => upsertTextMessage(current, id, text, event.type === "reasoning_delta").map((item) => (item.id === id ? { ...item, reasoning: true } : item)));
        return;
    }
    if (isAgentEvent(event, "media_batch_progress")) {
        const batchId = typeof payload.batchId === "string" ? payload.batchId : "";
        if (!batchId) return;
        const id = `media-batch-${event.runId}-${batchId}`;
        setMessages((current) => {
            const index = current.findIndex((entry) => entry.id === id);
            const mediaBatch = mergeAgentMediaBatchProgress(index >= 0 ? current[index].mediaBatch : undefined, payload);
            if (!mediaBatch) return current;
            const message: CloudAgentChatMessage = { id, role: "tool", text: "", mediaBatch };
            if (index < 0) return [...current, message];
            const next = [...current];
            next[index] = message;
            return next;
        });
        return;
    }
    if (isAgentEvent(event, "plan_updated")) {
        const planItems = parsePlanItems(payload);
        if (!planItems) return;
        const planRevision = event.payload.planRevision;
        if (planRevision !== undefined && (!Number.isSafeInteger(planRevision) || planRevision < 0)) return;
        const planEventSeq = Number.isSafeInteger(event.seq) && event.seq > 0 ? event.seq : undefined;
        const id = `plan-${event.runId}`;
        setMessages((current) => {
            const index = current.findIndex((entry) => entry.id === id);
            const previous = current[index];
            // 同版也可能有插话暂停或核验进度。先防版本回退，再按本轮事件序号去重。
            if (previous?.planRevision !== undefined && (planRevision === undefined || planRevision < previous.planRevision)) return current;
            if (previous?.planEventSeq !== undefined && (planEventSeq === undefined || planEventSeq <= previous.planEventSeq)) return current;
            const message: CloudAgentChatMessage = { id, role: "tool", text: "", planItems, planRevision, planEventSeq, replanRequired: payload.replanRequired === true, planTerminal: previous?.planTerminal };
            if (index < 0) return [...current, message];
            const next = [...current];
            next[index] = message;
            return next;
        });
        return;
    }
    if (isAgentEvent(event, "page_observation_requested")) {
        setMessages((current) => appendUniqueMessage(current, { id: event.eventId, role: "system", text: text || "等待浏览器页面回执" }));
        return;
    }
    if (isAgentEvent(event, "page_observation")) {
        const message: CloudAgentChatMessage = {
            id: event.eventId,
            role: "tool",
            title: typeof event.payload.toolName === "string" && event.payload.toolName ? event.payload.toolName : "workspace_page_control",
            text,
            detail: { ...event.payload, eventType: event.type },
        };
        setMessages((current) => appendUniqueMessage(current, message));
        return;
    }
    if (isAgentEvent(event, "page_observation_timeout")) {
        setMessages((current) => appendUniqueMessage(current, { id: event.eventId, role: "error", title: "页面操作未确认", text: text || "页面没有及时回传结果，操作是否完成无法确认" }));
        return;
    }
    if (isAgentEvent(event, "user_interjection")) {
        if (!text) return;
        const messageId = event.payload.messageId || event.eventId;
        // 本窗口发出的插话已有「发送中」气泡：服务端回显即表示已接收，改为等待送达，不再追加第二个。
        setMessages((current) =>
            current.some((item) => item.id === messageId)
                ? current.map((item) => (item.id === messageId ? { ...item, interjection: item.interjection === "sending" ? ("sent" as const) : item.interjection, detail: { runId: event.runId } } : item))
                : [...current, { id: messageId, role: "user", text, interjection: "sent", detail: { runId: event.runId } }],
        );
        return;
    }
    if (isAgentEvent(event, "user_interjection_dropped")) {
        const messageId = event.payload.messageId || event.eventId;
        const reason = event.payload.reason || "本轮已结束";
        // 原话不再写回输入框（会覆盖正在输入的草稿）：消息上提供「作为下一轮发送 / 编辑」。
        setMessages((current) => {
            const marked = current.map((item) => (item.id === messageId && item.interjection !== "requeued" ? { ...item, interjection: "undelivered" as const } : item));
            return appendUniqueMessage(marked, { id: `interjection-dropped-${messageId}`, role: "system", text: `${reason}，这条插话没有送到模型。可以在这条消息上选择「作为下一轮发送」。` });
        });
        return;
    }
    if (isAgentEvent(event, "user_interjection_delivered")) {
        // 送达后已进入模型上下文，撤回入口必须消失。
        const messageId = event.payload.messageId || "";
        setMessages((current) => current.map((item) => (item.id === messageId && (item.interjection === "sent" || item.interjection === "sending") ? { ...item, interjection: "delivered" as const } : item)));
        return;
    }
    if (isAgentEvent(event, "user_interjection_withdrawn")) {
        const messageId = event.payload.messageId || "";
        // 撤回的原话由发起撤回的那个窗口放回排队队首，这里只更新状态，不碰输入框。
        setMessages((current) => current.map((item) => (item.id === messageId ? { ...item, interjection: "withdrawn" as const } : item)));
        return;
    }
    if (isAgentEvent(event, "run_cancelled")) {
        setMessages((current) => appendUniqueMessage(current, { id: event.eventId, role: "system", text: text || "已停止本轮" }));
        return;
    }
    if (isAgentEvent(event, "context_compaction_requested")) {
        const id = compactionMessageID(event, payload);
        const compactionId = event.payload.compactionId;
        setMessages((current) =>
            appendUniqueMessage(current, {
                id,
                role: "system",
                text: "正在整理上下文",
                compaction: { status: "pending", compactionId, reason: event.payload.reason || "" },
            }),
        );
        return;
    }
    if (isAgentEvent(event, "context_compacted")) {
        const explicitId = event.payload.compactionId?.trim() ? `compaction-${event.runId}-${event.payload.compactionId}` : undefined;
        const fallbackId = compactionMessageID(event, payload);
        const tokensBefore = event.payload.tokensBefore;
        const estimatedTokensAfter = event.payload.estimatedTokensAfter;
        const compaction = { status: "completed" as const, compactionId: event.payload.compactionId, tokensBefore, estimatedTokensAfter, reason: event.payload.reason || "" };
        setMessages((current) => {
            const existing = explicitId
                ? current.findIndex((item) => item.id === explicitId)
                : ([...current]
                      .map((item, index) => ({ item, index }))
                      .reverse()
                      .find(({ item }) => item.compaction?.status === "pending")?.index ?? -1);
            const id = existing >= 0 ? current[existing]?.id || fallbackId : fallbackId;
            if (existing >= 0) {
                const next = [...current];
                next[existing] = { ...next[existing], text: compactionCompletedText(payload), compaction };
                return next;
            }
            return appendUniqueMessage(current, { id, role: "system", text: compactionCompletedText(payload), compaction });
        });
        return;
    }
    if (isAgentEvent(event, "context_compaction_failed")) {
        const explicitId = event.payload.compactionId?.trim() ? `compaction-${event.runId}-${event.payload.compactionId}` : undefined;
        const fallbackId = compactionMessageID(event, payload);
        const aborted = event.payload.cancelled === true || event.payload.aborted === true;
        const errorText = event.payload.errorMessage || event.payload.text || "上下文压缩失败";
        setMessages((current) => {
            const existing = explicitId
                ? current.findIndex((item) => item.id === explicitId)
                : ([...current]
                      .map((item, index) => ({ item, index }))
                      .reverse()
                      .find(({ item }) => item.compaction?.status === "pending")?.index ?? -1);
            const id = existing >= 0 ? current[existing]?.id || fallbackId : fallbackId;
            const compaction = { status: aborted ? ("aborted" as const) : ("failed" as const), compactionId: event.payload.compactionId, reason: event.payload.reason || "", errorMessage: errorText };
            if (existing >= 0) {
                const next = [...current];
                next[existing] = { ...next[existing], text: errorText, errorSeverity: "warning", compaction };
                return next;
            }
            return appendUniqueMessage(current, { id, role: "system", text: errorText, errorSeverity: "warning", compaction });
        });
        return;
    }
    if (isAgentEvent(event, "user_question")) {
        const questionPayload = event.payload;
        const options = parseQuestionOptions(questionPayload.options);
        const fields = parseQuestionFields(questionPayload.fields);
        const question = typeof questionPayload.question === "string" ? questionPayload.question.trim() : "";
        const isForm = fields.length > 0 || questionPayload.kind === "form";
        if (!question || (!isForm && options.length < 2)) return;
        const id = `question-${event.runId}:${event.seq ?? event.eventId}`;
        const questionId = scalarString(questionPayload.questionId) ?? id;
        const round = Number.isFinite(Number(questionPayload.round)) ? Number(questionPayload.round) : undefined;
        const maxRounds = Number.isFinite(Number(questionPayload.maxRounds)) ? Number(questionPayload.maxRounds) : undefined;
        setMessages((current) =>
            appendUniqueMessage(current, {
                id,
                role: "assistant",
                text: "",
                question: {
                    question,
                    options,
                    fields: isForm ? fields : undefined,
                    kind: isForm ? "form" : "choice",
                    questionId,
                    allowFreeform: questionPayload.allowFreeform !== false,
                    round,
                    maxRounds,
                    ...(isForm && questionPayload.recordDecision === true && typeof questionPayload.decisionCanvasId === "string" && questionPayload.decisionCanvasId
                        ? { recordDecision: true, decisionCanvasId: questionPayload.decisionCanvasId, decisionRunId: event.runId }
                        : {}),
                },
            }),
        );
        return;
    }
    if (isAgentEvent(event, "assistant_message") || isAgentEvent(event, "assistant_snapshot")) {
        // 同一轮可有多个工具间答复。活动快照也是 assistant_message，但游标为 0，不能作为分支来源。
        const answerRunId = event.type === "assistant_message" && event.seq > 0 && event.payload.final !== false ? event.runId : undefined;
        setMessages((current) => upsertTextMessage(current, event.payload.messageId || event.eventId, text, false, answerRunId));
        return;
    }
    if (isAgentEvent(event, "approval_requested")) {
        const approvalId = event.payload.approvalId || "";
        setApproval((current) => ({ approvalId, detail: event.payload, reason: current?.approvalId === approvalId ? current.reason : "" }));
        return;
    }
    if (isAgentEvent(event, "memory_updated")) {
        const revisionId = event.payload.revisionId || "";
        const changes = parseMemoryChanges(event.payload.changes);
        const memoryUpdate = { revisionId, status: event.payload.status === "pending_review" ? ("pending" as const) : ("applied" as const), summary: event.payload.summary || "", changes };
        setMessages((current) => appendUniqueMessage(current, { id: `memory-${revisionId || event.eventId}`, role: "system", text: text || "长期记忆已更新", memoryUpdate }));
        return;
    }
    if (isAgentEvent(event, "skill_install_suggested")) {
        const skills = parseSkillSuggestions(event.payload.skills);
        if (!skills.length) return;
        const reason = event.payload.reason || "";
        setMessages((current) => appendUniqueMessage(current, { id: `skill-suggestion-${event.runId}`, role: "system", text: reason || "Agent 推荐安装技能", skillSuggestion: { reason, skills } }));
        return;
    }
    // 这两个工具成功时已有专门的记忆卡片和安装卡片，不再重复渲染通用工具行；失败仍按工具行展示。
    if (isAgentEvent(event, "tool_completed") && (event.payload.toolName === "memory_update" || event.payload.toolName === "skill_recommend")) return;
    if (isAgentEvent(event, "tool_completed") && toolDetailRecord(event.payload.result).cacheReplay === true) return;
    if (isAgentEvent(event, "canvas_undone")) {
        const stepId = event.payload.stepId;
        setMessages((current) =>
            current.map((item) => {
                const detail = toolDetailRecord(item.detail);
                if (detail.runId !== event.runId || detail.callId !== stepId) return item;
                return { ...item, detail: { ...detail, undoStatus: "undone" } };
            }),
        );
        return;
    }
    if (isAgentEvent(event, "canvas_updated") && (Array.isArray(event.payload.actions) || event.payload.undo)) {
        const canvasPayload = event.payload;
        if (canvasPayload.operation === "generate_media_submit" || canvasPayload.operation === "generate_media_complete") return;
        const { canvasPatch: _patch, ...detail } = canvasPayload;
        const id = canvasPayload.callId ? `canvas-${event.runId}-${canvasPayload.callId}` : event.eventId;
        setMessages((current) =>
            upsertCloudAgentCanvasMutation(current, {
                id,
                role: "tool",
                title: "canvas_apply_ops",
                text: canvasPayload.text || "画布操作已完成",
                detail: { ...detail, runId: event.runId, eventType: event.type },
            }),
        );
        return;
    }
    if (event.type.startsWith("tool_") && agentToolRetry(payload)) {
        const message: CloudAgentChatMessage = { id: event.eventId, role: "tool", title: truncateToolTitle(payload), text, detail: { ...payload, eventType: event.type } };
        setMessages((current) => mergeAgentToolRetry(current, message));
        if (event.type === "tool_failed") return;
    }
    if (isAgentEvent(event, "tool_completed") && event.payload.toolName === "previs_preview") {
        const result = toolDetailRecord(event.payload.result);
        if (result.status !== "requested")
            requestPreview?.({
                sceneId: scalarString(result.sceneId) || "",
                canvasId: scalarString(result.canvasId) || "",
                shotId: scalarString(result.shotId) || "",
                duration: Number(result.duration || 0),
                fps: Number(result.fps || 0),
                previewRequestId: scalarString(result.previewRequestId) || event.payload.callId || "",
            });
        setMessages((current) =>
            appendUniqueMessage(current, {
                id: event.eventId,
                role: "tool",
                title: "previs_preview",
                text: text || "已请求世界引擎生成白模预演",
                detail: { ...event.payload, eventType: event.type },
            }),
        );
        return;
    }
    if (isAgentEvent(event, "tool_completed") && typeof event.payload.callId === "string" && CANVAS_MUTATION_TOOLS.has(event.payload.toolName || "")) {
        const id = `canvas-${event.runId}-${event.payload.callId}`;
        const message: CloudAgentChatMessage = {
            id,
            role: "tool",
            title: event.payload.toolName || "工具执行",
            text: text || "画布操作已完成",
            detail: { ...event.payload, runId: event.runId, eventType: event.type, completionEventType: event.type },
        };
        setMessages((current) => upsertCloudAgentCanvasMutation(current, message));
        return;
    }
    if (isAgentEvent(event, "generation_task_created")) {
        const message: CloudAgentChatMessage = { id: event.eventId, role: "tool", title: "generate_media", text: text || event.type, detail: { ...event.payload, eventType: event.type } };
        setMessages((current) => upsertMediaToolTrace(current, message));
        return;
    }
    if (event.type.startsWith("tool_")) {
        const message: CloudAgentChatMessage = { id: event.eventId, role: "tool", title: truncateToolTitle(payload), text: text || event.type, detail: { ...payload, eventType: event.type } };
        if (payload.toolName === "generate_media") {
            setMessages((current) => upsertMediaToolTrace(current, message));
        } else {
            setMessages((current) => appendUniqueMessage(current, message));
        }
        return;
    }
    if (isAgentEvent(event, "run_failed") || isAgentEvent(event, "error")) setMessages((current) => upsertRunFailure(current, event, text));
}

function truncateToolTitle(payload: Record<string, unknown>): string {
    if (typeof payload.toolName === "string" && payload.toolName) return payload.toolName;
    if (typeof payload.title === "string" && payload.title) return payload.title;
    return "工具执行";
}

function upsertRunFailure(current: CloudAgentChatMessage[], event: AgentEvent, text: string) {
    const id = `terminal-${event.runId}`;
    const message: CloudAgentChatMessage = { id, role: "error", ...agentErrorPresentation(text), errorSeverity: "error" };
    // 失败事件和终态快照描述的是同一次失败；重放时同时收敛已缓存的事件行。
    const next = current.filter((item) => item.role !== "error" || item.id !== event.eventId || item.id === id);
    const index = next.findIndex((item) => item.id === id);
    if (index < 0) return [...next, message];
    const previous = next[index];
    const hasDetails = message.text !== message.title;
    const hadDetails = previous.text !== previous.title;
    // 快照的公开原因优先；乱序到达的通用通知不能覆盖更完整的说明。
    if (!hasDetails || (event.type !== "run_status" && hadDetails)) return next;
    next[index] = message;
    return next;
}

export function toolDetailRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function toolDetailNodeIds(detail: unknown): Set<string> {
    const payload = toolDetailRecord(detail);
    const ids = new Set<string>();
    for (const value of [payload.nodeId, toolDetailRecord(payload.result).nodeId]) {
        if (typeof value === "string" && value) ids.add(value);
    }
    if (Array.isArray(payload.actions)) {
        for (const action of payload.actions) {
            const nodeId = toolDetailRecord(action).nodeId;
            if (typeof nodeId === "string" && nodeId) ids.add(nodeId);
        }
    }
    if (typeof payload.arguments === "string") {
        try {
            const args = toolDetailRecord(JSON.parse(payload.arguments));
            if (Array.isArray(args.ops)) {
                for (const op of args.ops) {
                    const nodeId = toolDetailRecord(op).id;
                    if (typeof nodeId === "string" && nodeId) ids.add(nodeId);
                }
            }
        } catch {
            // Tool arguments are diagnostic data; a malformed value must not break the event feed.
        }
    }
    return ids;
}

export function toolDetailTaskIds(detail: unknown): Set<string> {
    const payload = toolDetailRecord(detail);
    const ids = new Set<string>();
    for (const value of [payload.taskId, toolDetailRecord(payload.result).taskId]) {
        if (typeof value === "string" && value) ids.add(value);
    }
    return ids;
}

export function mergeToolDetails(previous: unknown, next: unknown): Record<string, unknown> {
    const previousDetail = toolDetailRecord(previous);
    const nextDetail = toolDetailRecord(next);
    return {
        ...previousDetail,
        ...nextDetail,
        actions: Array.isArray(nextDetail.actions) ? nextDetail.actions : previousDetail.actions,
        arguments: nextDetail.arguments || previousDetail.arguments,
    };
}

export function upsertMediaToolTrace(current: CloudAgentChatMessage[], message: CloudAgentChatMessage): CloudAgentChatMessage[] {
    const nextNodeIds = toolDetailNodeIds(message.detail);
    const nextTaskIds = toolDetailTaskIds(message.detail);
    const index = current.findIndex((item) => {
        if (item.role !== "tool") return false;
        const itemToolName = item.title || "";
        if (itemToolName !== "canvas_apply_ops" && itemToolName !== "generate_media") return false;
        const itemNodeIds = toolDetailNodeIds(item.detail);
        const itemTaskIds = toolDetailTaskIds(item.detail);
        return [...nextNodeIds].some((id) => itemNodeIds.has(id)) || [...nextTaskIds].some((id) => itemTaskIds.has(id));
    });
    if (index < 0) return appendUniqueMessage(current, message);
    const next = [...current];
    const previous = next[index];
    next[index] = {
        ...previous,
        ...message,
        id: previous.id,
        detail: mergeToolDetails(previous.detail, message.detail),
    };
    return next;
}

export function upsertCloudAgentCanvasMutation(current: CloudAgentChatMessage[], message: CloudAgentChatMessage): CloudAgentChatMessage[] {
    const index = current.findIndex((item) => item.id === message.id);
    if (index < 0) return [...current, message];
    const next = [...current];
    const previous = next[index];
    const previousDetail = toolDetailRecord(previous.detail);
    const nextDetail = toolDetailRecord(message.detail);
    const canvasUpdate = nextDetail.eventType === "canvas_updated" ? nextDetail : previousDetail;
    const toolCompletion = nextDetail.completionEventType === "tool_completed" ? nextDetail : previousDetail;
    next[index] = {
        ...previous,
        ...message,
        id: previous.id,
        detail: { ...canvasUpdate, ...toolCompletion, eventType: "canvas_updated", completionEventType: "tool_completed" },
    };
    return next;
}

export function appendUniqueMessage(current: CloudAgentChatMessage[], message: CloudAgentChatMessage) {
    return current.some((item) => item.id === message.id) ? current : [...current, message];
}

export function upsertTextMessage(current: CloudAgentChatMessage[], id: string, text: string, append: boolean, answerRunId?: string): CloudAgentChatMessage[] {
    const index = current.findIndex((item) => item.id === id);
    const source = answerRunId ? { answerRunId } : {};
    if (index < 0) return [...current, { id, role: "assistant" as const, text, streaming: append, ...source }];
    if (!append && current[index].text === text && !current[index].streaming && (!answerRunId || current[index].answerRunId === answerRunId)) return current;
    const next = [...current];
    const previous = next[index];
    const updated = { ...previous, text: append ? `${previous.text}${text}` : text, streaming: append, ...source };
    if (!answerRunId) delete updated.answerRunId;
    delete updated.branchFrom;
    next[index] = updated;
    return next;
}

export function appendAgentError(current: CloudAgentChatMessage[], id: string, cause: unknown, fallback?: string, options?: { severity?: CloudAgentChatMessage["errorSeverity"] }) {
    const message = agentErrorPresentation(cause, fallback);
    const last = current.at(-1);
    if (last?.role === "error" && last.title === message.title && last.text === message.text) return current;
    return appendUniqueMessage(current, { id, role: "error", ...message, ...(options?.severity ? { errorSeverity: options.severity } : {}) });
}

export function isNotFoundError(cause: unknown) {
    if (!cause || typeof cause !== "object") return false;
    const status = "status" in cause ? (cause as { status?: unknown }).status : undefined;
    return status === 404 || (cause instanceof Error && /\(404\)/u.test(cause.message));
}
