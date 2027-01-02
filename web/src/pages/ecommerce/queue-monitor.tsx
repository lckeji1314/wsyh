import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Pagination, Popconfirm, Select, Spin } from "antd";
import { RefreshCw } from "lucide-react";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { getEcommerceProject, projectDraft, projectPlan, type EcommerceProject } from "@/services/api/ecommerce";
import { controlCommerceQueue, getCommerceQueue, listCommerceQueues, type CommerceQueue, type CommerceQueueAction, type CommerceQueueItem, type CommerceQueueKind, type CommerceQueueSummary } from "@/services/api/ecommerce-queue";
import { formatCommerceCredits } from "./catalog";
import { commerceInputSignature } from "./planner";
import "./queue-monitor.css";

const kinds = { planning: "AI 策划", quality: "商品质检" };
const statusLabels: Record<CommerceQueue["status"], string> = { running: "执行中", paused: "已暂停", completed: "已完成", partial: "部分完成", failed: "失败", cancelling: "取消中", cancelled: "已取消", quoted: "待确认报价" };
const itemLabels: Record<CommerceQueueItem["status"], string> = { pending: "待派发", queued: "排队中", running: "执行中", succeeded: "已完成", failed: "失败", blocked: "待核对", cancelled: "已取消" };
const pageSize = 20;
const credits = (value: number) => formatCommerceCredits(value / 1_000_000) + " 积分";
const detailKey = (scope: string, id: string) => ["commerce-queue", scope, id] as const;
const historyKey = (scope: string) => ["commerce-queues", scope] as const;
const isActive = (queue: CommerceQueueSummary) => queue.status === "running" || queue.status === "cancelling";
const hasInflight = (queue: CommerceQueue) => queue.items.some((item) => item.status === "queued" || item.status === "running");
type Actions = {
    onOpenProject?: (id: string) => void;
    onRefresh?: () => void;
    onPlanned?: (projects: EcommerceProject[]) => void;
};

export function CommerceQueueHistory({ kind, ...actions }: Actions & { kind?: CommerceQueueKind }) {
    const scope = getActiveUserScope();
    const [selected, setSelected] = useState<string>();
    const query = useQuery({
        queryKey: [...historyKey(scope), kind],
        queryFn: ({ signal }) => listCommerceQueues(kind, signal),
        retry: false,
        refetchInterval: (q) => (q.state.data?.some(isActive) ? 10000 : false),
    });
    const queues = query.data || [];
    const current = queues.find((row) => row.id === selected) ?? queues[0];
    return (
        <section aria-label="后台队列记录" className="ecs-queue">
            <div className="ecs-queue-bar">
                <Select
                    aria-label="选择后台队列"
                    className="ecs-queue-picker"
                    value={current?.id}
                    onChange={setSelected}
                    loading={query.isFetching}
                    disabled={!queues.length}
                    placeholder="查看已提交的队列"
                    showSearch={{ optionFilterProp: "label" }}
                    options={queues.map((row) => ({ value: row.id, label: [kinds[row.kind], row.name, statusLabels[row.status], new Date(row.createdAt).toLocaleString("zh-CN")].join(" · ") }))}
                />
                <Button size="small" icon={<RefreshCw size={14} />} onClick={() => void query.refetch()}>
                    刷新列表
                </Button>
            </div>
            {query.isError ? (
                <p role="alert">队列记录暂时不可用，请刷新列表。</p>
            ) : current ? (
                <CommerceQueueMonitor key={current.id} queueId={current.id} kind={current.kind} {...actions} />
            ) : query.isLoading ? (
                <Spin />
            ) : (
                <p>暂无已确认的{kind ? kinds[kind] : "策划或质检"}队列。</p>
            )}
        </section>
    );
}

export function CommerceQueueMonitor({ queueId, kind, ...actions }: Actions & { queueId: string; kind: CommerceQueueKind }) {
    // Failed-only retry returns a new quote, keeping the original queue immutable.
    const [retry, setRetry] = useState<{ parent: string; id: string }>();
    const id = retry?.parent === queueId ? retry.id : queueId;
    return <QueueDetails key={id} queueId={id} kind={kind} {...actions} onReplacement={(next) => setRetry({ parent: queueId, id: next })} />;
}

function QueueDetails({ queueId, kind, onRefresh, onReplacement, onOpenProject, onPlanned }: Actions & { queueId: string; kind: CommerceQueueKind; onReplacement: (id: string) => void }) {
    const scope = getActiveUserScope();
    const client = useQueryClient();
    const [page, setPage] = useState(1);
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState("");
    const [now, setNow] = useState(Date.now);
    const active = useRef<AbortController | null>(null);
    const refresh = useRef(onRefresh);
    refresh.current = onRefresh;
    const key = detailKey(scope, queueId);
    const query = useQuery({
        queryKey: key,
        queryFn: ({ signal }) => getCommerceQueue(queueId, kind, signal),
        enabled: !busy,
        retry: false,
        refetchInterval: (q) => (q.state.data && (isActive(q.state.data) || hasInflight(q.state.data)) ? (q.state.error ? 15000 : 4000) : false),
    });
    const queue = query.data?.kind === kind && query.data.id === queueId ? query.data : undefined;
    useEffect(() => () => active.current?.abort(), []);
    useEffect(() => {
        if (!queue || isActive(queue) || hasInflight(queue)) return;
        refresh.current?.();
        void client.invalidateQueries({ queryKey: historyKey(scope) });
        if (kind === "planning") void client.invalidateQueries({ queryKey: ["commerce-batch-projects", scope] });
        window.dispatchEvent(new CustomEvent("wallet:updated"));
    }, [queue?.version, queue?.status, scope, kind, client]);
    useEffect(() => {
        if (!queue || !["quoted", "paused"].includes(queue.status)) return;
        setNow(Date.now());
        const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, Date.parse(queue.expiresAt) - Date.now() + 10));
        return () => clearTimeout(timer);
    }, [queue?.expiresAt, queue?.status]);
    if (!queue)
        return query.isLoading ? (
            <Spin />
        ) : (
            <p role="alert">
                读取进度失败。
                <Button size="small" onClick={() => void query.refetch()}>
                    重试读取
                </Button>
            </p>
        );
    const items = queue.items;
    const done = items.filter((item) => item.status === "succeeded");
    const failed = items.filter((item) => item.status === "failed");
    const blocked = items.filter((item) => item.status === "blocked");
    const expired = Date.parse(queue.expiresAt) <= now;
    const disabled = busy || query.isError;
    const count = items.length;
    const first = (page - 1) * pageSize;
    async function run(action: CommerceQueueAction | "adopt") {
        if (disabled || active.current || !queue) return;
        const session = captureUserSession();
        const ctl = new AbortController();
        active.current = ctl;
        const signal = AbortSignal.any([ctl.signal, session.signal]);
        const check = () => {
            assertCurrentUserSession(session);
            signal.throwIfAborted();
            if (session.scope !== scope) throw new Error("账号已切换");
        };
        setBusy(true);
        setProblem("");
        try {
            check();
            await client.cancelQueries({ queryKey: key, exact: true });
            check();
            if (action === "adopt") {
                const projects: EcommerceProject[] = [];
                // Re-read the exact task target and revision before replacing the local selection.
                for (const item of done) {
                    check();
                    const p = await getEcommerceProject(item.projectId, { history: "active" });
                    check();
                    const draft = projectDraft(p);
                    const plan = projectPlan(p, "restore");
                    if (!item.taskId || p.id !== item.projectId || p.revision !== item.revision + 1 || draft.planningTaskId || !plan?.images.length || plan.inputSignature !== commerceInputSignature(draft) || plan.images.some((image) => !!image.taskId)) {
                        throw new Error("“" + item.projectName + "”的方案已变更或已出图，请打开商品核对。已保留当前清单。");
                    }
                    projects.push(p);
                }
                if (projects.length) onPlanned?.(projects);
                return;
            }
            const result = await controlCommerceQueue(queue, action, signal);
            check();
            client.setQueryData(detailKey(scope, result.id), result);
            void client.invalidateQueries({ queryKey: historyKey(scope) });
            if (result.id !== queue.id) onReplacement(result.id);
        } catch (error) {
            if (!signal.aborted) {
                setProblem(error instanceof Error ? error.message : "未取得回执，请核对原队列");
                void client.invalidateQueries({ queryKey: key });
            }
        } finally {
            if (active.current === ctl) {
                active.current = null;
                if (!signal.aborted) setBusy(false);
            }
        }
    }
    return (
        <section className="ecs-queue" aria-label={kinds[kind] + "队列进度"}>
            <div className="ecs-queue-bar">
                <strong>{queue.name}</strong>
                <span role="status">
                    {statusLabels[queue.status]} · 完成 {done.length}/{count} · 失败 {failed.length} · 待核对 {blocked.length}
                </span>
                <Button size="small" type="text" icon={<RefreshCw size={14} />} disabled={busy} loading={query.isFetching} onClick={() => void query.refetch()}>
                    刷新进度
                </Button>
            </div>
            <p>
                {queue.status === "quoted" ? "待确认上限" : "授权上限"} {credits(queue.maxChargeMicrocredits)} · 已受理占用 {credits(queue.usedMicrocredits)} · 实扣以账单为准
            </p>
            {queue.message && <p>{queue.message}</p>}
            {(query.isError || problem) && <p role="alert">{query.isError ? "无法读取最新进度，请刷新后核对" : problem}</p>}
            <div className="ecs-queue-bar">
                {queue.status === "running" && (
                    <Button size="small" disabled={disabled} onClick={() => void run("pause")}>
                        暂停派发
                    </Button>
                )}
                {queue.status === "paused" && !expired && items.some((item) => item.status === "pending") && (
                    <Button size="small" disabled={disabled} onClick={() => void run("resume")}>
                        继续派发
                    </Button>
                )}
                {(queue.status === "paused" || queue.status === "quoted") && items.some((item) => item.status === "pending") && (
                    <>
                        <small>{expired ? "报价已过期，请重新核价" : "报价有效至 " + new Date(queue.expiresAt).toLocaleString("zh-CN")}</small>
                        <Button size="small" disabled={disabled} onClick={() => void run("requote")}>
                            重新核价余项
                        </Button>
                    </>
                )}
                {queue.status === "quoted" && !expired && items.some((item) => item.status === "pending") && (
                    <Button size="small" type="primary" disabled={disabled} onClick={() => void run("approve_remaining")}>
                        确认派发 · 上限 {credits(queue.maxChargeMicrocredits)}
                    </Button>
                )}
                {["running", "paused", "quoted"].includes(queue.status) && (
                    <Popconfirm title="取消尚未派发的任务？" description="已提交的任务继续核对回执，已完成结果保留。" okText="取消后续任务" cancelText="返回" onConfirm={() => run("cancel")}>
                        <Button size="small" disabled={disabled}>
                            取消队列
                        </Button>
                    </Popconfirm>
                )}
                {(queue.status === "partial" || queue.status === "failed") && failed.length > 0 && (
                    <Button size="small" disabled={disabled} onClick={() => void run("retry_failed")}>
                        只为失败项重新核价
                    </Button>
                )}
                {!!onPlanned && kind === "planning" && done.length > 0 && !isActive(queue) && (
                    <Popconfirm title="将已完成方案作为本次出图清单？" description="将替换当前清单，原商品项目及已完成作品保留。" okText="采用" cancelText="返回" onConfirm={() => run("adopt")}>
                        <Button size="small" disabled={disabled}>
                            采用已完成方案 {done.length} / {count}
                        </Button>
                    </Popconfirm>
                )}
            </div>
            {isActive(queue) && <p>关页后后台继续派发。需要停止时请先暂停或取消队列。</p>}
            <ol className="ecs-queue-items" start={first + 1} data-canvas-wheel-scroll>
                {items.slice(first, first + pageSize).map((item, index) => (
                    <li key={item.id}>
                        <div>
                            <strong>
                                {first + index + 1}. {item.projectName || "商品"}
                            </strong>
                            <small>
                                {item.imageId && "图位 " + item.imageId + " · "}
                                {item.mode === "deep" ? "深度检查 · " : item.mode === "standard" ? "标准检查 · " : ""}
                                {item.message || itemLabels[item.status]}
                            </small>
                        </div>
                        <span>
                            {itemLabels[item.status]} · {credits(item.amountMicrocredits)}
                        </span>
                        {onOpenProject && (
                            <Button size="small" type="link" disabled={busy} onClick={() => onOpenProject(item.projectId)}>
                                打开商品
                            </Button>
                        )}
                    </li>
                ))}
            </ol>
            {count > pageSize && <Pagination size="small" total={count} pageSize={pageSize} current={page} showSizeChanger={false} onChange={setPage} />}
        </section>
    );
}
