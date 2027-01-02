import { useEffect, useRef, useState } from "react";
import { Button, Flex, Typography } from "antd";
import { createClientUUID } from "@/lib/client-id";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import type { ThinkingRequest } from "@/lib/text-thinking";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { projectDraft, projectPlan, type EcommerceProject } from "@/services/api/ecommerce";
import { quoteBatchPlanning } from "@/services/api/ecommerce-batch-planning";
import { claimPlanningTarget, createCommerceQueue, type QueuePlanningInput } from "@/services/api/ecommerce-queue";
import { prepareBackendGenerationTask } from "@/services/api/generation-task";
import { ApiError } from "@/services/api/request";
import { useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useCommerceAdminModels } from "./admin-models";
import { labelOf, languages } from "./catalog";
import { normalizeCreativeOptions } from "./creative-controls";
import { commerceInputSignature } from "./planner";
import { assertCommerceImageReferenceCapacity, commerceMinimumImageReferenceCount, commercePlanningPayload } from "./workflow";
import type { BatchPlanInput } from "./batch-planning-draft";
import { CommerceQueueMonitor } from "./queue-monitor";

type Props = { items: BatchPlanInput[]; disabled?: boolean; onBusyChange?: (busy: boolean) => void; onPlanned: (projects: EcommerceProject[]) => void };
type Row = { item: BatchPlanInput; status: string; price?: QueuePlanningInput; project?: EcommerceProject; queueId?: string; error?: boolean };
type Context = { config: AiConfig; model: string; thinkingLevel?: ThinkingRequest; signal: AbortSignal; check: () => void; waiting: (seconds: number) => void };
const credits = (amount: number) => (amount / 1_000_000).toLocaleString("zh-CN", { maximumFractionDigits: 6 });

// Only the idempotent draft claim and the charge-free price lookup can wait
// through an explicit 429. Never repeat a queue purchase without a user action.
async function readWithCooldown<T>(ctx: Context, read: () => Promise<T>) {
    for (let attempt = 0; ; attempt++) {
        ctx.check();
        try {
            return await read();
        } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 429 || attempt >= 2) throw error;
            ctx.check();
            const wait = Math.max(1000, error.retryAfterMs || 61000);
            ctx.waiting(Math.ceil(wait / 1000));
            await new Promise<void>((resolve, reject) => {
                const abort = () => {
                    clearTimeout(timer);
                    reject(ctx.signal.reason);
                };
                const timer = window.setTimeout(() => {
                    ctx.signal.removeEventListener("abort", abort);
                    resolve();
                }, wait);
                ctx.signal.addEventListener("abort", abort, { once: true });
            });
        }
    }
}
async function prepare(ctx: Context, item: BatchPlanInput): Promise<Row> {
    const draft = { ...item.draft, agentModel: ctx.model, creativeOptions: normalizeCreativeOptions(item.draft), planningTaskId: undefined };
    if (!item.sourceId || !item.key || !draft.references.some((ref) => ref.role === "primary")) throw new Error("请先补齐商品主图和项目资料");
    if (draft.cloneOptions || (draft.referenceMode && draft.referenceMode !== "product")) throw new Error("参考创作请在单商品中完成策划，再加入批次");
    const textProfile = modelCapabilityConfigFor(ctx.config, ctx.model).text;
    const maxImages = textProfile?.references.maxImages || 0;
    assertCommerceImageReferenceCapacity(commerceMinimumImageReferenceCount(draft), modelCapabilityConfigFor(ctx.config, draft.imageModel).image?.references.maxImages || 0);
    commercePlanningPayload(draft, maxImages);
    const { project, operation, taskId, queueId } = await readWithCooldown(ctx, () => claimPlanningTarget(item.sourceId, item.sourceRevision, draft, ctx.signal));
    ctx.check();
    const snapshot = projectDraft(project);
    const planningSignature = commerceInputSignature(snapshot);
    if (planningSignature !== commerceInputSignature(draft)) throw new Error("原商品与服务端的策划版本不一致，请重新选择");
    const plan = projectPlan(project, "restore");
    if (plan?.images.length) {
        if (!taskId || plan.inputSignature !== planningSignature || plan.images.some((image) => image.taskId)) throw new Error("已保存的方案发生变化或已经提交，请在商品中核对");
        return { item, project, status: "已恢复服务器方案" };
    }
    // A queue may have been accepted without its first task having a receipt yet.
    if (queueId) return { item, queueId, status: "已有后台队列" };
    if (taskId || snapshot.planningTaskId) throw new Error("服务器已有策划回执，请在后台队列记录中核对，未再次提交");
    const payload = commercePlanningPayload(snapshot, maxImages);
    const request = await prepareBackendGenerationTask({
        ...payload,
        prompt:
            payload.prompt +
            "\n批量商品核对：先按输入图序逐张核对商品身份。忽略光影和背景差异，区分同款多视角、已指定 SKU、配件与不同商品。风格、竞品和人物图不作为商品本体。发现混入不同商品、款式冲突或证据不足时，在 uncertainFacts 标出具体图号、差异和待核实项，在 productSummary 中简述疑点，禁止混合各款特征或擅自推断规格。",
        projectId: project.id,
        mode: "text",
        config: { ...ctx.config, model: ctx.model },
        thinkingLevel: ctx.thinkingLevel,
        streamText: textProfile?.streaming !== false,
        signal: ctx.signal,
        metadata: { source: "ecommerce-agent", stage: "planning", ecommerceProjectId: project.id, ecommerceDraft: snapshot },
    });
    ctx.check();
    const params = { request: { ...request, operation: "text" }, projectRevision: project.revision };
    const quote = await readWithCooldown(ctx, () => quoteBatchPlanning(params, ctx.signal));
    return { item, status: "待确认", price: { planningSignature, planning: { ...params, ...quote, idempotencyKey: operation } } };
}

export function CommerceBatchAIPlanning({ items, disabled, onBusyChange, onPlanned }: Props) {
    const config = useEffectiveConfig();
    const admin = useCommerceAdminModels(config);
    const scope = getActiveUserScope();
    const signature = JSON.stringify([scope, admin.planningModel, admin.planningThinkingLevel, items]);
    const active = useRef<AbortController | null>(null);
    const [busy, setBusy] = useState(false);
    const [quoting, setQuoting] = useState(false);
    const [result, setResult] = useState<{ signature: string; rows: Row[]; key?: string; unknown?: boolean }>();
    const [progress, setProgress] = useState("");
    const [selected, setSelected] = useState<string>();
    const current = result?.signature === signature ? result : undefined;
    const rows = current?.rows ?? [];
    const priced = rows.flatMap((row) => (row.price ? [row.price] : []));
    const total = priced.reduce((sum, p) => sum + p.planning.maxChargeMicrocredits, 0);
    const completed = rows.flatMap((row) => (row.project ? [row.project] : []));
    const queues = [...new Set(rows.flatMap((row) => (row.queueId ? [row.queueId] : [])))];
    const queueId = queues.find((id) => id === selected) ?? queues[0];
    const canQuote = !!items.length && !disabled && admin.loaded && !!admin.planningModel && !admin.problem;
    const canApprove = !!priced.length && !!current?.key && Number.isSafeInteger(total) && total >= 0 && canQuote;
    useEffect(() => {
        setSelected(undefined);
        setProgress("");
        setResult(undefined);
        return () => active.current?.abort();
    }, [signature]);

    async function run(approve: boolean) {
        if (active.current || !canQuote || (approve && !canApprove)) return;
        const session = captureUserSession();
        const controller = new AbortController();
        const signal = AbortSignal.any([session.signal, controller.signal]);
        const check = () => {
            assertCurrentUserSession(session);
            signal.throwIfAborted();
            if (scope !== session.scope) throw new Error("账号已切换");
        };
        active.current = controller;
        setBusy(true);
        setQuoting(!approve);
        onBusyChange?.(true);
        try {
            check();
            if (approve && current?.key) {
                setProgress(current.unknown ? "正在核对原队列…" : "正在确认策划清单…");
                const queue = await createCommerceQueue(
                    {
                        kind: "planning",
                        name: (items[0].draft.productName.slice(0, 65) || "商品") + " · 策划 " + priced.length + " 项",
                        idempotencyKey: current.key,
                        items: priced,
                        maxChargeMicrocredits: total,
                    },
                    signal,
                );
                check();
                setSelected(queue.id);
                setResult({ signature, rows: rows.map((row) => (row.price ? { item: row.item, queueId: queue.id, status: "已交后台" } : row)) });
                setProgress("已确认策划清单。关闭页面后仍可在“策划和质检”查看进度。");
                return;
            }
            setResult(undefined);
            setSelected(undefined);
            const ctx = { config, model: admin.planningModel, thinkingLevel: admin.planningThinkingLevel, signal, check, waiting: (seconds: number) => setProgress("已达询价频率上限，约 " + seconds + " 秒后继续，不会自动提交。") };
            const next: Row[] = [];
            for (const [index, item] of items.entries()) {
                check();
                setProgress("正在核价并核对原任务 " + (index + 1) + " / " + items.length + " · " + item.name);
                try {
                    next.push(await prepare(ctx, item));
                } catch (error) {
                    check();
                    next.push({ item, error: true, status: error instanceof Error ? error.message : "核价失败，请重新确认" });
                    if (error instanceof ApiError && error.status === 429) {
                        setResult({ signature, rows: next });
                        setProgress("已达请求频率上限。未提交新任务，请稍后重新核价。");
                        return;
                    }
                }
            }
            check();
            setResult({ signature, rows: next, key: createClientUUID() });
            setProgress(next.some((r) => r.error) ? "异常项暂不提交。确认前请核对下方清单。" : "");
        } catch (error) {
            if (signal.aborted) return;
            if (approve && current) {
                const rejected = error instanceof ApiError && [400, 401, 403, 404, 409, 413, 422, 429].includes(error.status ?? 0);
                setResult({ ...current, unknown: !rejected, key: rejected ? undefined : current.key });
                setProgress((rejected ? "未确认此项授权，请重新核价。" : "提交状态未确认，请先查看原队列或核对原提交。") + (error instanceof Error ? error.message : ""));
            } else setProgress(error instanceof Error ? error.message : "策划中断");
        } finally {
            if (active.current === controller) {
                active.current = null;
                setBusy(false);
                setQuoting(false);
                onBusyChange?.(false);
            }
        }
    }
    return (
        <Flex vertical gap="small">
            <Typography.Text type="secondary">同一商品版本复用服务器的策划项目。确认报价后由后台派发，关页后继续，报价失效时暂停。费用不含出图。</Typography.Text>
            {admin.problem && <Typography.Text type="danger">{admin.problem}</Typography.Text>}
            <Flex gap="small" wrap align="center">
                <Button disabled={!canQuote || busy} onClick={() => void run(false)}>
                    保存草稿并核价 / 恢复
                </Button>
                {busy && quoting && (
                    <Button
                        onClick={() => {
                            active.current?.abort();
                            setProgress("已停止询价，没有提交新任务。");
                        }}
                    >
                        停止询价
                    </Button>
                )}
                {!busy && canApprove && (
                    <Button type="primary" onClick={() => void run(true)}>
                        {current?.unknown ? "核对原提交" : "确认策划 " + priced.length + " 项 · 最多 " + credits(total) + " 积分"}
                    </Button>
                )}
                {!busy && completed.length > 0 && (
                    <Button disabled={disabled} onClick={() => onPlanned(completed)}>
                        采用已恢复方案 {completed.length} / {items.length}
                    </Button>
                )}
            </Flex>
            <span role="status">{progress}</span>
            {rows.length > 0 && (
                <details open={rows.some((row) => row.error)}>
                    <summary>
                        策划明细 · 已恢复 {completed.length} 项，异常 {rows.filter((row) => row.error).length} 项
                    </summary>
                    {rows.map(({ item, status, price, error }) => (
                        <div key={item.key}>
                            <Typography.Text type={error ? "danger" : undefined}>
                                {item.name} · {labelOf(languages, item.draft.language)} · {status}
                                {price ? " · " + credits(price.planning.maxChargeMicrocredits) + " 积分" : ""}
                            </Typography.Text>
                        </div>
                    ))}
                </details>
            )}
            {queues.length > 1 && (
                <Flex gap="small" wrap>
                    {queues.map((id, i) => (
                        <Button key={id} aria-pressed={id === queueId} onClick={() => setSelected(id)}>
                            队列 {i + 1}
                        </Button>
                    ))}
                </Flex>
            )}
            {queueId && <CommerceQueueMonitor queueId={queueId} kind="planning" onPlanned={onPlanned} />}
        </Flex>
    );
}
