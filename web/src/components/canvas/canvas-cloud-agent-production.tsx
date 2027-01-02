import { useEffect, useRef, useState } from "react";
import { Button, Checkbox, Input, Select } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import { sha256Hex } from "@/lib/sha256";
import { parseProductionCredits, productionKinds, validProductionInput } from "@/lib/canvas/agent-production";
import { controlAgentProduction, getAgentProduction, listAgentProductions, type AgentProduction, type AgentProductionInput, type AgentProductionKind, type AgentProductionPage, type ProductionControl } from "@/services/api/agent-production";
import { AgentProductionReview } from "./canvas-cloud-agent-production-review";

type Props = {
    current?: AgentProduction;
    draft?: AgentProductionInput;
    prompt: string;
    projectId?: string;
    disabled: boolean;
    canCreate: boolean;
    canvasOnly: boolean;
    onClose: () => void;
    onBind: (input?: AgentProductionInput) => void;
    onOpen: (production: AgentProduction) => void;
    onChange: (production: AgentProduction) => void;
    onDraft: (text: string) => void;
};

const creditsHint = "填写大于 0 且不超过 100 万的积分数，最多 6 位小数。";
function Setup({ draft, prompt, projectId, onBind, canCreate, canvasOnly }: Props) {
    const [kind, setKind] = useState<AgentProductionKind>(canvasOnly ? "canvas" : (draft?.kind ?? "general"));
    const [goal, setGoal] = useState(draft?.goal ?? prompt.trim());
    const [credits, setCredits] = useState(draft ? String(draft.maxCredits) : "");
    const [bindProject, setBindProject] = useState(Boolean(draft?.projectId));
    const maxCredits = parseProductionCredits(credits);
    const validGoal = goal.trim() && [...goal.trim()].length <= 2000;
    const submit = () => {
        if (!canCreate || !validGoal || !maxCredits) return;
        const input = { kind, goal: goal.trim(), maxCredits, ...(projectId && bindProject ? { projectId } : {}) };
        if (validProductionInput(input)) onBind(input);
    };
    return (
        <div className="grid min-w-0 gap-3 text-sm">
            <label className="grid gap-1">
                作品类型
                <Select<AgentProductionKind> aria-label="作品类型" value={kind} disabled={canvasOnly} onChange={setKind} options={(Object.keys(productionKinds) as AgentProductionKind[]).map((value) => ({ value, label: productionKinds[value] }))} />
            </label>
            <label className="grid gap-1">
                交付目标
                <Input.TextArea aria-label="交付目标" autoSize={{ minRows: 3, maxRows: 6 }} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="例如，制作 30 秒竖屏商品视频，先给我确认分镜。" />
                {[...goal.trim()].length > 2000 && (
                    <span role="alert" className="text-xs text-status-error">
                        交付目标请控制在 2,000 字以内。
                    </span>
                )}
            </label>
            {projectId && (
                <Checkbox checked={bindProject} onChange={(e) => setBindProject(e.target.checked)}>
                    关联当前项目
                </Checkbox>
            )}
            <label className="grid gap-1">
                作品总预算（积分）
                <Input aria-label="作品总预算（积分）" inputMode="decimal" value={credits} onChange={(e) => setCredits(e.target.value)} placeholder="请输入上限" />
                {credits && !maxCredits && (
                    <span role="alert" className="text-xs text-status-error">
                        {creditsHint}
                    </span>
                )}
            </label>
            <p className="text-xs leading-5 text-muted-foreground">作品总额与每轮上限同时生效。发送时才创建作品，付费操作仍需相应授权。请通过“专业来源”选定商品、数字人和参考资料。</p>
            <div className="flex flex-wrap justify-end gap-2">
                {draft && <Button onClick={() => onBind(undefined)}>解除草稿绑定</Button>}
                <Button type="primary" disabled={!canCreate || !validGoal || !maxCredits} onClick={submit}>
                    确认目标与预算
                </Button>
            </div>
        </div>
    );
}

function ProductionList({ onInspect }: { onInspect: (v: AgentProduction) => void }) {
    const [items, setItems] = useState<AgentProduction[]>([]);
    const [cursor, setCursor] = useState<string>();
    const [next, setNext] = useState<string>();
    const [retry, setRetry] = useState(0);
    const [busy, setBusy] = useState(true);
    const [error, setError] = useState("");
    useEffect(() => {
        const controller = new AbortController();
        setBusy(true);
        setError("");
        void listAgentProductions(cursor, controller.signal)
            .then((result) => {
                if (controller.signal.aborted) return;
                setItems(result.items ?? []);
                setNext(result.nextCursor);
            })
            .catch(() => {
                if (!controller.signal.aborted) setError("作品列表读取失败，请重试。");
            })
            .finally(() => {
                if (!controller.signal.aborted) setBusy(false);
            });
        return () => controller.abort();
    }, [cursor, retry]);
    if (error)
        return (
            <div role="alert">
                {error}
                <Button onClick={() => setRetry((n) => n + 1)}>重试</Button>
            </div>
        );
    return (
        <div className="grid gap-2">
            {busy ? (
                <p role="status">正在读取作品…</p>
            ) : !items.length ? (
                <p>暂无作品</p>
            ) : (
                items.map((item) => (
                    <button type="button" key={item.id} className="grid min-w-0 cursor-pointer gap-1 rounded-lg bg-foreground/[.04] px-3 py-2 text-left focus-visible:outline-2" onClick={() => onInspect(item)}>
                        <span className="text-xs text-muted-foreground">
                            {productionKinds[item.kind] ?? "专业制作"} · {item.maxCredits} 积分{item.stopped ? " · 已停止" : item.paused ? " · 已暂停" : ""}
                        </span>
                        <span className="line-clamp-2 break-words">{item.goal}</span>
                    </button>
                ))
            )}
            <div className="flex gap-2">
                {cursor && (
                    <Button size="small" disabled={busy} onClick={() => setCursor(undefined)}>
                        返回最新
                    </Button>
                )}
                {next && next !== cursor && (
                    <Button size="small" disabled={busy} onClick={() => setCursor(next)}>
                        更早的作品
                    </Button>
                )}
            </div>
        </div>
    );
}

function Detail({ selected, current, disabled, onOpen, onChange, onDraft }: Props & { selected: AgentProduction }) {
    const [page, setPage] = useState<AgentProductionPage>();
    const [cursor, setCursor] = useState<string>();
    const [version, refresh] = useState(0);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [confirmation, setConfirmation] = useState<"budget" | "stop">();
    const [credits, setCredits] = useState("");
    const active = current?.id === selected.id;
    const request = useRef<AbortController | null>(null);
    const notify = useRef(onChange);
    notify.current = onChange;
    useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        setError("");
        void getAgentProduction(selected.id, cursor, controller.signal)
            .then((next) => {
                if (controller.signal.aborted) return;
                setPage(next);
                if (active) notify.current(next.production);
            })
            .catch(() => {
                if (!controller.signal.aborted) setError("无法读取最新制作状态，请刷新核对。");
            })
            .finally(() => {
                if (!controller.signal.aborted) setLoading(false);
            });
        return () => controller.abort();
    }, [selected.id, active, cursor, version, active ? current?.revision : undefined]);
    useEffect(
        () => () => {
            request.current?.abort();
        },
        [],
    );
    const header = page?.production;
    const stale = Boolean(header && active && current && header.revision < current.revision);
    const locked = !!request.current || loading || busy || stale || !!error || disabled;
    const newLimit = parseProductionCredits(credits);
    const control = async (action: ProductionControl["action"]) => {
        if (locked || !active || !header || header.stopped || request.current || (action === "budget" && !newLimit)) return;
        const controller = new AbortController();
        request.current = controller;
        setBusy(true);
        setNotice("");
        try {
            const { id, revision } = header;
            const maxCredits = action === "budget" ? newLimit : undefined;
            const idempotencyKey = await sha256Hex(JSON.stringify(["production", id, revision, action, maxCredits]));
            if (controller.signal.aborted) return;
            const next = await controlAgentProduction(id, { action, revision, idempotencyKey, ...(maxCredits !== undefined ? { maxCredits } : {}) }, controller.signal);
            if (controller.signal.aborted) return;
            notify.current(next);
            setNotice(next.stopped ? "已停止后续制作。" : next.paused ? "作品已暂停。" : "已更新作品。");
        } catch {
            if (!controller.signal.aborted) setNotice("操作结果待核对，已请求重新读取作品。请确认最新状态后再操作。");
        } finally {
            if (!controller.signal.aborted) {
                request.current = null;
                setBusy(false);
                setConfirmation(undefined);
                setCursor(undefined);
                refresh((n) => n + 1);
            }
        }
    };
    return (
        <div className="grid min-w-0 gap-3">
            {header && (
                <div>
                    <h3 className="text-sm font-medium">
                        {productionKinds[header.kind] ?? "专业制作"} · {header.maxCredits} 积分{header.stopped ? " · 已停止" : header.paused ? " · 已暂停" : ""}
                    </h3>
                    <p className="whitespace-pre-wrap break-words text-sm">{header.goal}</p>
                </div>
            )}
            {notice && (
                <p role="status" className="text-xs">
                    {notice}
                </p>
            )}
            {(error || stale) && <p role="alert">{error || "作品版本已变化，请刷新。"}</p>}
            <div className="flex flex-wrap items-center gap-2">
                <Button
                    size="small"
                    loading={loading}
                    disabled={busy}
                    onClick={() => {
                        setConfirmation(undefined);
                        refresh((n) => n + 1);
                    }}
                >
                    刷新状态
                </Button>
                {header && !active && (
                    <Button size="small" type="primary" disabled={locked} onClick={() => onOpen(header)}>
                        打开原对话
                    </Button>
                )}
                {active && header && !header.stopped && (
                    <>
                        <Button size="small" disabled={locked} onClick={() => void control(header.paused ? "resume" : "pause")}>
                            {header.paused ? "继续制作" : "暂停后续制作"}
                        </Button>
                        <Button
                            size="small"
                            disabled={locked}
                            onClick={() => {
                                setConfirmation("budget");
                                setCredits(String(header.maxCredits));
                            }}
                        >
                            调整总预算
                        </Button>
                        <Button size="small" danger disabled={locked} onClick={() => setConfirmation("stop")}>
                            停止制作
                        </Button>
                    </>
                )}
            </div>
            {confirmation === "budget" && header && (
                <div className="grid gap-2">
                    <label className="grid gap-1">
                        新总预算（积分）
                        <Input aria-label="新总预算（积分）" inputMode="decimal" value={credits} onChange={(event) => setCredits(event.target.value)} />
                    </label>
                    <p className="text-xs">{newLimit ? "只调整上限，已授权项目不退回额度。" : creditsHint}</p>
                    <div className="flex gap-2">
                        <Button onClick={() => setConfirmation(undefined)}>取消</Button>
                        <Button type="primary" disabled={locked || !newLimit || newLimit === header.maxCredits} onClick={() => void control("budget")}>
                            确认调整
                        </Button>
                    </div>
                </div>
            )}
            {confirmation === "stop" && (
                <div className="grid gap-2">
                    <p role="alert">停止后不能恢复此作品的后续制作。已提交项目仍需核对原任务及费用。</p>
                    <div className="flex gap-2">
                        <Button onClick={() => setConfirmation(undefined)}>返回</Button>
                        <Button danger disabled={locked} onClick={() => void control("stop")}>
                            确认停止
                        </Button>
                    </div>
                </div>
            )}
            {active && <p className="text-xs text-muted-foreground">暂停或停止只限制后续派发。已提交的任务仍按原订单处理。返工与采用会先写入输入框，确认内容后再发送。</p>}
            {page && !error && !stale && (
                <>
                    <AgentProductionReview items={page.items ?? []} budget={page.budget} selectedOutputBindingId={header?.selectedOutputBindingId} disabled={locked || !!header?.paused || !!header?.stopped} onDraft={active ? onDraft : undefined} />
                    <div className="flex gap-2">
                        {cursor && (
                            <Button size="small" disabled={loading || busy} onClick={() => setCursor(undefined)}>
                                返回最新
                            </Button>
                        )}
                        {page.nextCursor && page.nextCursor !== cursor && (
                            <Button size="small" disabled={loading || busy} onClick={() => setCursor(page.nextCursor)}>
                                更早的步骤
                            </Button>
                        )}
                    </div>
                </>
            )}
        </div>
    );
}

export function AgentProductionDialog(props: Props) {
    const [tab, setTab] = useState<"create" | "list" | "detail">(props.current ? "detail" : props.canCreate ? "create" : "list");
    const [selected, setSelected] = useState(props.current);
    return (
        <AppModal open title="专业制作" centered width={590} footer={null} onCancel={props.onClose}>
            <div className="grid max-h-[72dvh] min-w-0 gap-4 overflow-y-auto overscroll-contain" data-canvas-no-zoom data-canvas-wheel-scroll>
                <div className="flex flex-wrap gap-2">
                    {props.current && (
                        <Button
                            size="small"
                            aria-pressed={tab === "detail" && selected?.id === props.current.id}
                            onClick={() => {
                                setSelected(props.current);
                                setTab("detail");
                            }}
                        >
                            当前作品
                        </Button>
                    )}
                    {!props.current && props.canCreate && (
                        <Button size="small" aria-pressed={tab === "create"} onClick={() => setTab("create")}>
                            新建作品
                        </Button>
                    )}
                    <Button size="small" aria-pressed={tab === "list"} onClick={() => setTab("list")}>
                        我的作品
                    </Button>
                </div>
                {tab === "create" && <Setup {...props} />}
                {tab === "list" && (
                    <ProductionList
                        onInspect={(item) => {
                            setSelected(item);
                            setTab("detail");
                        }}
                    />
                )}
                {tab === "detail" && selected && <Detail key={selected.id} {...props} selected={selected} />}
            </div>
        </AppModal>
    );
}
