import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Input } from "antd";
import { ScanSearch, RefreshCw } from "lucide-react";
import { StatusBadge } from "@/components/ui/base/badges";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { AppModal } from "@/components/ui/product/app-modal";
import { Callout } from "@/components/ui/product/callout";
import { getActiveUserScope } from "@/lib/user-scope";
import { ApiError } from "@/services/api/request";
import type { EcommercePlanImage } from "@/services/api/ecommerce";
import type { EcommerceDeliverable } from "@/services/api/ecommerce-delivery";
import type { GenerationTask } from "@/services/api/task-center";
import { requestCommerceQuality, type QualityDecision, type QualityMode, type QualityTarget, type QualityView } from "@/services/api/ecommerce-quality";
import { QualityEvidence } from "./quality-evidence";
import { qualityCheckLabels, qualityCheckRows, qualityVerdict, qualityVerdictLabels, qualityDecisionLabels, qualityPending, qualityAmount, qualityError, qualityStatusText } from "./quality-review";
import { qualityQueryKey, readQualityStatus, useQualityPublisher } from "./quality-review-events";
import "./quality-review.css";

type ReviewProps = {
    projectId: string;
    projectRevision?: number;
    image: EcommercePlanImage;
    task: GenerationTask;
    roundId?: string;
    deliverableId?: string;
    selectionRevision?: number;
    sourceResourceId?: string;
    deliverable?: EcommerceDeliverable;
    disabled?: boolean;
    onRevise?: () => void;
};

const tones = { pass: "success", risk: "warning", mismatch: "error", unknown: "neutral" } as const;
type Write = Parameters<typeof requestCommerceQuality>[2];

export function CommerceQualityReview(props: ReviewProps) {
    const { image, task, projectId, projectRevision, roundId, deliverable, deliverableId } = props;
    const output = task?.outputs?.find((item) => item.materializedAssetId);
    if (!projectId || !image.taskId || !output?.materializedAssetId || task.id !== image.taskId || task.status !== "succeeded") return null;
    if (deliverable && (deliverable.projectId !== projectId || deliverable.taskId !== task.id || (deliverableId && deliverableId !== deliverable.id))) return null;
    const scope = getActiveUserScope();
    const source = {
        roundId: image.roundId || roundId || "",
        imageId: image.id,
        taskId: task.id,
        outputIndex: output.outputIndex,
        deliverableId: deliverableId || deliverable?.id || undefined,
        selectionRevision: props.selectionRevision ?? deliverable?.selectionRevision,
        sourceResourceId: props.sourceResourceId || deliverable?.sourceResourceId,
    };
    const identity = JSON.stringify([scope, projectId, projectRevision, source, output.materializedAssetId, image.skuId, image.productReferenceIds, task.attempts]);
    return <ReviewCard key={identity} {...props} scope={scope} source={source} assetId={deliverable?.assetId ?? output.materializedAssetId} />;
}

function ReviewCard({ scope, source, projectId, projectRevision, disabled, onRevise, image, assetId }: ReviewProps & { scope: string; assetId: string; source: Omit<QualityTarget, "mode"> }) {
    const [open, setOpen] = useState(false);
    const [visible, setVisible] = useState(false);
    const [mode, setMode] = useState<QualityMode>("standard");
    const [action, setAction] = useState<Write["action"]>();
    const [error, setError] = useState("");
    const [conflict, setConflict] = useState("");
    const card = useRef<HTMLSpanElement>(null);
    const pending = useRef<AbortController | null>(null);
    const submitted = useRef(new Set<string>());
    const target = { ...source, mode };
    const publish = useQualityPublisher(projectRevision);
    useEffect(() => {
        if (!card.current || typeof IntersectionObserver === "undefined") return;
        const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
        observer.observe(card.current);
        return () => observer.disconnect();
    }, []);
    useEffect(() => () => pending.current?.abort(), []);

    const query = useQuery({
        queryKey: qualityQueryKey(scope, projectId, target, projectRevision, assetId),
        queryFn: ({ signal }) => readQualityStatus(scope, projectId, target, signal),
        enabled: (visible || open) && !action && !error,
        staleTime: 30_000,
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        refetchInterval: ({ state }) => (!state.error && qualityPending(state.data) ? 4000 : false),
    });
    const view = query.data;
    useEffect(() => {
        // Only refresh a settlement this card submitted. Opening a gallery can read many historical reports.
        if (!view?.taskId || qualityPending(view) || !submitted.current.delete(view.taskId) || getActiveUserScope() !== scope) return;
        window.dispatchEvent(new CustomEvent("wallet:updated"));
    }, [view, scope]);
    const message = error || (query.isError ? qualityError(query.error) : "");
    const status = message ? "待重新读取" : view ? qualityStatusText(view) : query.isFetching ? "正在查询" : "查看报告";
    const verdict = view && !message ? qualityVerdict(view) : undefined;
    const refresh = () => {
        if (pending.current) return;
        setError("");
        setConflict("");
        void query.refetch({ cancelRefetch: false });
    };
    const write = async (request: Write) => {
        if (pending.current || disabled || query.isFetching || getActiveUserScope() !== scope) return;
        const controller = new AbortController();
        pending.current = controller;
        setConflict("");
        setAction(request.action);
        setError("");
        try {
            const latest = await requestCommerceQuality(projectId, target, request, controller.signal);
            if (request.action === "submit" && getActiveUserScope() === scope) {
                if (latest.taskId && qualityPending(latest)) submitted.current.add(latest.taskId);
                window.dispatchEvent(new CustomEvent("wallet:updated"));
            }
            if (!controller.signal.aborted) publish(projectId, target, latest, assetId);
        } catch (cause) {
            if (!controller.signal.aborted && cause instanceof ApiError && cause.status === 409) {
                setConflict("作品或人工决定已更新，正在核对服务端最新记录。请核对后再操作。");
                const latest = await query.refetch({ cancelRefetch: true });
                if (!controller.signal.aborted) {
                    setConflict(latest.isError ? "成品选择或项目版本已变化，请刷新作品后重试。" : "已重新读取最新检查记录，刚才的操作未生效。请核对后再操作。");
                }
                return;
            }
            if (!controller.signal.aborted) setError((request.action === "submit" ? "提交结果待核对，请先查询原检查。" : "") + qualityError(cause));
        } finally {
            pending.current = null;
            if (!controller.signal.aborted) setAction(undefined);
        }
    };
    const locked = Boolean(disabled || action || query.isFetching);
    const ready = view?.status === "succeeded" || view?.status === "unavailable";
    return (
        <span className="ecs-quality-entry" ref={card}>
            <Button
                size="small"
                type="text"
                icon={<ScanSearch size={14} aria-hidden />}
                onClick={() => {
                    setOpen(true);
                    refresh();
                }}
                aria-haspopup="dialog"
            >
                商品质检
                <span data-verdict={verdict}>{status}</span>
            </Button>
            {!message && ready && view?.decision && view.decision !== "pending" && <small>{qualityDecisionLabels[view.decision]}</small>}
            {open && (
                <AppModal open centered width="min(1072px, calc(100vw - 24px))" title="商品一致性检查" footer={null} onCancel={() => setOpen(false)}>
                    <div className="ecs-quality-review" data-canvas-no-zoom data-canvas-wheel-scroll>
                        <div className="ecs-quality-toolbar">
                            <SegmentedControl<QualityMode>
                                value={mode}
                                options={[
                                    { value: "standard", label: "标准检查" },
                                    { value: "deep", label: "深度检查" },
                                ]}
                                ariaLabel="检查方式"
                                disabled={!!action}
                                onChange={(value) => {
                                    setConflict("");
                                    setMode(value);
                                    setError("");
                                }}
                            />
                            <span>
                                {source.deliverableId ? "排版成品" : "生成原图"} · {image.goal || image.theme || image.imageType}
                            </span>
                            <Button size="small" icon={<RefreshCw size={14} aria-hidden />} onClick={refresh} loading={query.isFetching} disabled={!!action}>
                                重新读取
                            </Button>
                        </div>
                        {conflict && (
                            <Callout role="alert" tone="warning">
                                {conflict}
                            </Callout>
                        )}
                        {message ? (
                            <Callout role="alert" tone="error">
                                {message}
                            </Callout>
                        ) : !view ? (
                            <p role="status">正在读取本版本的检查记录…</p>
                        ) : (
                            <>
                                <div className="ecs-quality-meta" aria-live="polite">
                                    <StatusBadge tone={verdict ? tones[verdict] : qualityPending(view) ? "loading" : "neutral"} label={status} />
                                    {view.model && <span>{view.model}</span>}
                                    {view.taskId && (
                                        <details>
                                            <summary>检查回执</summary>
                                            <code>{view.taskId}</code>
                                        </details>
                                    )}
                                    {view.inputs?.length ? <span>送审 {view.inputs.length} 张图</span> : null}
                                    {view.actualMicrocredits != null && <span>实扣 {qualityAmount(view.actualMicrocredits)} 积分</span>}
                                    {view.elapsedMs != null && <span>耗时 {(view.elapsedMs / 1000).toFixed(1)} 秒</span>}
                                </div>
                                {view.message && <p>{view.message}</p>}
                                {qualityPending(view) && <p>后台正在处理。可关闭窗口，稍后回来查看同一任务的结果。</p>}
                                {view.status === "succeeded" ? (
                                    <QualityReportPanel key={view.reviewId} view={view} />
                                ) : (
                                    <>
                                        {!!view.inputs?.length && <QualityEvidence key={mode + view.reviewId} inputs={view.inputs} evidence={[]} />}
                                        {!qualityPending(view) && <QualityQuote view={view} mode={mode} locked={locked} action={action} write={write} />}
                                    </>
                                )}
                                {ready && view.reviewId && view.decisionRevision != null && (
                                    <HumanReview
                                        key={JSON.stringify([view.reviewId, view.decisionRevision, view.decision, view.note])}
                                        view={view}
                                        disabled={locked}
                                        onDecide={(decision, note) => write({ action: "decision", reviewId: view.reviewId!, expectedDecisionRevision: view.decisionRevision!, decision, note })}
                                        onRevise={
                                            onRevise
                                                ? () => {
                                                      setOpen(false);
                                                      onRevise();
                                                  }
                                                : undefined
                                        }
                                    />
                                )}
                            </>
                        )}
                    </div>
                </AppModal>
            )}
        </span>
    );
}

function QualityQuote({ view, mode, locked, action, write }: { view: QualityView; mode: QualityMode; locked: boolean; action?: Write["action"]; write: (request: Write) => void }) {
    const expiry = view.expiresAt ? Date.parse(view.expiresAt) : NaN;
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        if (view.status !== "quoted" || !Number.isFinite(expiry)) return;
        const timer = setTimeout(() => setNow(Date.now()), Math.max(0, expiry - Date.now()) + 100);
        return () => clearTimeout(timer);
    }, [view.status, expiry]);
    const quoted = view.status === "quoted";
    const expired = quoted && (!Number.isFinite(expiry) || now >= expiry);
    const amount = quoted && view.amountMicrocredits != null ? qualityAmount(view.amountMicrocredits) : "";
    return (
        <div className="ecs-quality-quote">
            <p>{mode === "standard" ? "逐项核对外形、颜色、包装、SKU 与文字，检查是否混入参考图商品。" : "额外比对小字、商标边缘与细小零件。深度检查单独报价。"} 报价不会启动模型，确认后提交一次检查。</p>
            {quoted && !expired ? (
                <>
                    <strong>
                        {view.estimated ? "预计最多" : "本次"} {amount} 积分
                    </strong>
                    <span>报价有效至 {new Date(expiry).toLocaleTimeString()}</span>
                    <Button type="primary" disabled={locked} loading={action === "submit"} onClick={() => (Date.now() < expiry ? write({ action: "submit", quoteKey: view.quoteKey! }) : setNow(Date.now()))}>
                        确认检查 · {amount} 积分
                    </Button>
                </>
            ) : (
                <>
                    {expired && <span>报价已过期</span>}
                    <Button type="primary" disabled={locked} loading={action === "quote"} onClick={() => write({ action: "quote" })}>
                        {view.status === "idle" ? "获取检查报价" : "重新报价"}
                    </Button>
                </>
            )}
        </div>
    );
}

function QualityReportPanel({ view }: { view: QualityView }) {
    const rows = qualityCheckRows(view);
    const [selected, setSelected] = useState<string>();
    const verdict = qualityVerdict(view);
    const active = rows.find((item) => item.code === selected) ?? rows.find((item) => item.verdict === verdict) ?? rows[0];
    return (
        <>
            <p>{view.report?.summary}</p>
            <div className="ecs-quality-detail">
                <div className="ecs-quality-checks" role="group" aria-label="选择分项查看证据">
                    {rows.map((item) => (
                        <button key={item.code} type="button" aria-pressed={item === active} onClick={() => setSelected(item.code)}>
                            {qualityCheckLabels[item.code]}
                            <span data-verdict={item.verdict}>{qualityVerdictLabels[item.verdict]}</span>
                        </button>
                    ))}
                </div>
                <div className="ecs-quality-inspection">
                    <div aria-live="polite">
                        <strong>
                            {qualityCheckLabels[active.code]} · {qualityVerdictLabels[active.verdict]}
                        </strong>
                        <p>{active.description}</p>
                    </div>
                    <QualityEvidence key={active.code} inputs={view.inputs ?? []} evidence={active.evidence} />
                </div>
            </div>
        </>
    );
}

function HumanReview({ view, disabled, onDecide, onRevise }: { view: QualityView; disabled: boolean; onDecide: (decision: QualityDecision, note: string) => void; onRevise?: () => void }) {
    const [note, setNote] = useState(view.note ?? "");
    const current = view.decision ?? "pending";
    const exception = qualityVerdict(view) !== "pass";
    return (
        <section className="ecs-quality-decision" aria-label="人工确认">
            <strong>{qualityDecisionLabels[current]}</strong>
            <span>人工决定单独保存，保留模型判断。返修需另行确认费用。</span>
            <Input.TextArea
                aria-label="人工核对意见"
                maxLength={500}
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder={exception ? "可填写人工核查依据或接受此版本的原因" : "填写核对意见（选填）"}
                autoSize={{ minRows: 1, maxRows: 4 }}
                disabled={disabled}
            />
            <div className="ecs-quality-actions">
                {current !== "pending" && (
                    <Button disabled={disabled} onClick={() => onDecide("pending", note.trim())}>
                        撤回决定
                    </Button>
                )}
                {onRevise && (
                    <Button disabled={disabled} onClick={onRevise}>
                        编辑返修
                    </Button>
                )}
                <Button disabled={disabled || (current === "rejected" && note.trim() === (view.note ?? ""))} onClick={() => onDecide("rejected", note.trim())}>
                    拒绝此版
                </Button>
                <Button type="primary" disabled={disabled || (current === "approved" && note.trim() === (view.note ?? ""))} onClick={() => onDecide("approved", note.trim())}>
                    确认接受此版
                </Button>
            </div>
        </section>
    );
}
