import { Button } from "antd";
import { ClipboardCheck, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { agentRecoveryReasonLabel } from "@/lib/canvas/agent-tool-presentation";
import { sha256Hex } from "@/lib/sha256";
import { assertCurrentUserSession, captureUserSession } from "@/lib/user-scope";
import { getAgentRun, recoverAgentRun, type AgentDeliveryItem, type AgentDeliveryStatus, type AgentRecoveryAction, type AgentRecoveryOption, type AgentRecoveryResult, type AgentRun } from "@/services/api/agent";

const statuses: Record<AgentDeliveryStatus, string> = {
    pending: "待核验",
    verifying: "核验中",
    verified: "已核验",
    partial: "部分完成",
    blocked: "已暂停",
    failed: "核验失败",
    unknown: "待核对",
};
const actions: Record<AgentRecoveryAction, string> = {
    recheck: "重新核验",
    query_original: "核对原任务",
    reattach: "继续跟踪原任务",
    restore_result: "恢复原结果",
    prepare_rework: "准备局部返工",
    request_approval: "准备重新审批",
};
const subjects: Record<string, string> = {
    generate_media: "生成结果",
    generate_media_batch: "批量生成",
    image_layer_split: "图层拆分",
    canvas_apply_ops: "画布修改",
    canvas_create_character: "角色卡",
    canvas_create_storyboard: "分镜表",
    canvas_edit_storyboard: "分镜修改",
    canvas_edit_batch_table: "批量创作表",
    drama_episode_create: "短剧分镜",
    drama_shot_update: "短剧镜头",
    drama_adopt_canvas_media: "短剧素材",
    previs_apply_patch: "场景修改",
    previs_scene_create: "场景创建",
    ecommerce_quality_check: "商品检查",
    ecommerce_get_delivery: "商品成品",
    ecommerce_get_product: "商品款式",
    persona_get_profile: "数字人档案",
    remake_get_analysis: "复刻分析",
    delivery_verify: "交付结果",
};

function statusText(value: AgentDeliveryStatus) {
    return Object.hasOwn(statuses, value) ? statuses[value] : statuses.unknown;
}

function subjectText(item: AgentDeliveryItem) {
    const label = Object.hasOwn(subjects, item.tool) ? subjects[item.tool] : "操作结果";
    const output = item.outputIndex;
    return typeof output === "number" && Number.isSafeInteger(output) && output >= 0 ? `${label} · 第 ${output + 1} 个输出` : label;
}

function DeliveryRow({ item, onFocusNode }: { item: AgentDeliveryItem; onFocusNode?: (id: string) => void }) {
    const message = item.detail || agentRecoveryReasonLabel(item.reason) || item.reason;
    const fields = [
        ["计划步骤", item.stepId],
        ["任务", item.taskId],
        ["素材", item.resourceId],
        ["来源", item.sourceId],
        ["来源版本", item.sourceVersion],
        ["剧集", item.episodeId],
        ["镜头", item.shotId],
        ["检查单", item.reviewId],
        ["批次", item.batchId],
        ["实测时长", typeof item.durationMs === "number" && item.durationMs > 0 ? `${item.durationMs} 毫秒` : undefined],
        ["验证输出", typeof item.outputCount === "number" && item.outputCount > 0 ? `${item.outputCount} 项` : undefined],
    ];
    return (
        <li className="grid min-w-0 gap-1 py-2">
            <div className="flex flex-wrap items-center justify-between gap-x-2">
                <strong>{subjectText(item)}</strong>
                <span>{statusText(item.status)}</span>
            </div>
            {message && <p className="whitespace-pre-wrap break-words">{message}</p>}
            {typeof item.adopted === "boolean" && <p>{item.adopted ? "业务来源已采用" : "尚未确认正式采用"}</p>}
            <div className="flex flex-wrap items-start justify-between gap-1 text-[var(--agent-caption)]">
                {fields.some(([, v]) => v) && (
                    <details className="min-w-0 flex-1">
                        <summary className="cursor-pointer">查看核验依据</summary>
                        <dl className="grid min-w-0 gap-y-1 py-1">
                            {fields.map(([name, v]) =>
                                v ? (
                                    <div key={name} className="flex gap-2">
                                        <dt className="shrink-0">{name}</dt>
                                        <dd className="m-0 min-w-0 select-text break-all">{v}</dd>
                                    </div>
                                ) : null,
                            )}
                        </dl>
                    </details>
                )}
                {item.nodeId && onFocusNode && (
                    <button type="button" className="cursor-pointer underline underline-offset-2" onClick={() => onFocusNode(item.nodeId!)}>
                        定位节点
                    </button>
                )}
            </div>
        </li>
    );
}

function actionIdentity(revision: number | undefined, option: AgentRecoveryOption) {
    return JSON.stringify([revision, option.action, option.stepId, option.callId, option.taskId]);
}

// 只信当前运行直接返回的可执行操作。历史事件及模型文本没有恢复权限。
export function agentRecoveryOptions(run: AgentRun) {
    if (!Number.isSafeInteger(run.revision) || !run.revision || run.revision < 1 || !Array.isArray(run.recoveryOptions)) return [];
    const stopped = run.cleanupPending || run.status === "cancelled" || run.status === "rejected";
    const seen = new Set<string>();
    return run.recoveryOptions.filter((option) => {
        if (!option || typeof option.action !== "string" || !Object.hasOwn(actions, option.action) || (!option.callId && !option.stepId)) return false;
        if ((stopped || option.reason === "submission_uncertain") && option.action !== "query_original") return false;
        const id = actionIdentity(run.revision, option);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
    });
}

export type AgentDeliveryProps = {
    run: AgentRun;
    disabled?: boolean;
    onSnapshot?: (run: AgentRun, action?: AgentRecoveryAction) => void;
    onDraft?: (text: string) => void;
    onFocusNode?: (id: string) => void;
};

export function AgentDeliveryCard({ run, disabled = false, onSnapshot, onDraft, onFocusNode }: AgentDeliveryProps) {
    const [submitting, setSubmitting] = useState<string>();
    const [confirmation, setConfirmation] = useState<string>();
    const [reply, setReply] = useState<AgentRecoveryResult>();
    const [error, setError] = useState<string>();
    const [expanded, setExpanded] = useState(false);
    const controller = useRef<AbortController | null>(null);
    useEffect(() => () => controller.current?.abort(), [run.id]);
    const options = agentRecoveryOptions(run);
    const delivery = run.delivery;
    const items = Array.isArray(delivery?.items) ? delivery.items : [];
    const status = delivery?.status ?? "unknown";
    const draft = reply?.draft && (reply.action === "prepare_rework" || reply.action === "request_approval") ? reply.draft : undefined;
    const blocked = disabled || !!submitting || !onSnapshot;

    async function request(option?: AgentRecoveryOption) {
        if (blocked || controller.current || !onSnapshot || (option && (!options.includes(option) || !run.revision))) return;
        const op = option ? actionIdentity(run.revision, option) : "refresh";
        const session = captureUserSession(true);
        const abort = new AbortController();
        controller.current = abort;
        setSubmitting(op);
        setConfirmation(undefined);
        setError(undefined);
        if (option) setReply(undefined);
        let refreshing = !option;
        try {
            assertCurrentUserSession(session);
            if (option && run.revision) {
                // Repeating a click after a broken response must address the same server operation.
                const idempotencyKey = await sha256Hex(JSON.stringify(["recovery", run.id, op]));
                assertCurrentUserSession(session);
                if (abort.signal.aborted) return;
                const result = await recoverAgentRun(run.id, { action: option.action, expectedRevision: run.revision, stepId: option.stepId, callId: option.callId, idempotencyKey }, abort.signal);
                assertCurrentUserSession(session);
                if (abort.signal.aborted) return;
                setReply(result);
                refreshing = true;
            }
            const next = await getAgentRun(run.id, abort.signal);
            assertCurrentUserSession(session);
            if (abort.signal.aborted || next.run.id !== run.id) return;
            onSnapshot(next.run, option?.action ?? reply?.action);
        } catch (cause) {
            if (abort.signal.aborted || session.signal.aborted) return;
            const hint = refreshing ? "状态刷新失败，请重新读取原任务。" : "操作未确认，请先刷新原任务。";
            setError(cause instanceof Error ? `${hint} ${cause.message}` : hint);
        } finally {
            if (controller.current === abort) {
                controller.current = null;
                if (!abort.signal.aborted) setSubmitting(undefined);
            }
        }
    }

    if (!delivery && !options.length && !reply && !error && !submitting && !run.budgetSummary?.requiresReview) return null;
    return (
        <section aria-label="交付核验" data-delivery-status={status} className="grid min-w-0 gap-2 rounded-[var(--agent-radius-surface)] bg-[var(--agent-surface-soft)] p-3 text-xs leading-5 text-[var(--agent-ink)]">
            <header className="flex flex-wrap items-center justify-between gap-2">
                <strong className="inline-flex items-center gap-1.5">
                    <ClipboardCheck className="size-4" aria-hidden="true" />
                    交付核验
                </strong>
                <span role="status" className={status === "failed" ? "text-status-error" : status === "verified" ? "text-status-success" : ""}>
                    {statusText(status)}
                </span>
            </header>
            {delivery?.summary && <p className="break-words">{delivery.summary}</p>}
            {delivery?.earlierUnverified && <p>更早的结果仍有未核验项，请查看历史记录。</p>}
            {items.length > 0 && (
                <details>
                    <summary className="cursor-pointer text-[var(--agent-caption)]">
                        查看 {items.length} 项结果 · {items.filter((item) => item.status === "verified").length} 项已核验
                    </summary>
                    <ol className="my-1 divide-y divide-border">
                        {items.map((item, i) => (
                            <DeliveryRow key={`${i}-${item.callId}-${item.outputIndex}`} item={item} onFocusNode={onFocusNode} />
                        ))}
                    </ol>
                    <p className="text-[var(--agent-caption)]">文件可用性与业务采用分开核对。画面质量需另行检查。</p>
                </details>
            )}
            {(expanded ? options : options.slice(0, 4)).map((option, i) => {
                const id = actionIdentity(run.revision, option);
                const reason = agentRecoveryReasonLabel(option.reason);
                const affected = items.find((item) => (option.taskId ? item.taskId === option.taskId : option.callId ? item.callId === option.callId : item.stepId === option.stepId));
                const context = [affected ? subjectText(affected) : "", option.taskId ? `任务 ${option.taskId}` : option.stepId ? `步骤 ${option.stepId}` : "", reason].filter(Boolean).join(" · ");
                return (
                    <div key={id} className="grid min-w-0 gap-1">
                        {context && <span className="break-all text-[var(--agent-caption)]">{context}</span>}
                        {confirmation === id && option.action === "restore_result" ? (
                            <>
                                <p>将从原任务恢复已生成的结果，可能重新转存或回写目标。不会重新下单。</p>
                                <div className="flex flex-wrap gap-1">
                                    <Button type="primary" size="small" data-confirm-restore disabled={blocked} onClick={() => void request(option)}>
                                        确认恢复原结果
                                    </Button>
                                    <Button size="small" onClick={() => setConfirmation(undefined)}>
                                        取消
                                    </Button>
                                </div>
                            </>
                        ) : (
                            <Button
                                data-recovery-action={option.action}
                                className="justify-self-start"
                                size="small"
                                disabled={blocked || Boolean(error)}
                                loading={submitting === id}
                                onClick={() => (option.action === "restore_result" ? setConfirmation(id) : void request(option))}
                            >
                                {actions[option.action]}
                                {!context && options.length > 1 ? ` · ${i + 1}` : ""}
                            </Button>
                        )}
                    </div>
                );
            })}
            {options.length > 4 && (
                <button
                    type="button"
                    className="cursor-pointer justify-self-start underline underline-offset-2"
                    aria-expanded={expanded}
                    onClick={() => {
                        setConfirmation(undefined);
                        setExpanded((current) => !current);
                    }}
                >
                    {expanded ? "收起其他操作" : `查看其余 ${options.length - 4} 项恢复操作`}
                </button>
            )}
            {reply?.message && (
                <p role="status" className="break-words">
                    {reply.message}
                </p>
            )}
            {error && (
                <p role="alert" className="break-words text-status-error">
                    {error}
                </p>
            )}
            {draft && onDraft && !["running", "queued", "waiting_approval", "cancelled", "rejected"].includes(run.status) && (
                <>
                    <p className="whitespace-pre-wrap break-words">{draft}</p>
                    <Button
                        className="justify-self-start"
                        size="small"
                        disabled={blocked || Boolean(error)}
                        onClick={() => {
                            onDraft(draft);
                            setReply(undefined);
                        }}
                    >
                        填入输入框
                    </Button>
                    <p className="text-[var(--agent-caption)]">仅填入草稿，请核对后发送。收费操作需重新审批。</p>
                </>
            )}
            {onSnapshot && (error || run.budgetSummary?.requiresReview || options.length > 0 || status !== "verified") && (
                <Button type="text" className="justify-self-start" size="small" disabled={blocked} loading={submitting === "refresh"} icon={<RefreshCw aria-hidden="true" className="size-3.5" />} onClick={() => void request()}>
                    刷新原任务
                </Button>
            )}
        </section>
    );
}
