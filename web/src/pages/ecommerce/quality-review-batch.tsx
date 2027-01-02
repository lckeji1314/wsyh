import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createClientUUID } from "@/lib/client-id";
import { createCommerceQueue } from "@/services/api/ecommerce-queue";
import { ApiError } from "@/services/api/request";
import { CommerceQueueHistory, CommerceQueueMonitor } from "./queue-monitor";
import { Button, Pagination } from "antd";
import { CachedResourceImage } from "@/components/cached-resource-image";
import { SegmentedControl } from "@/components/ui/base/segmented-control";
import { AppModal } from "@/components/ui/product/app-modal";
import { assertCurrentUserSession, captureUserSession, getActiveUserScope } from "@/lib/user-scope";
import { requestCommerceQuality, type QualityMode, type QualityTarget, type QualityView } from "@/services/api/ecommerce-quality";
import { resourceStorageKey } from "@/services/api/resources";
import type { EcommerceExportItem } from "./export";
import { qualityAmount, qualityError, qualityPending, qualityStatusText } from "./quality-review";
import { useQualityPublisher } from "./quality-review-events";
import "./quality-review-batch.css";

type Props = {
    projectId: string;
    activeRoundId?: string;
    projectRevision?: number;
    items: EcommerceExportItem[];
    disabled?: boolean;
};

type Submission = Parameters<typeof createCommerceQueue>[0];
const pageSize = 20;
type Receipt = { view?: QualityView; error?: string; quoting?: boolean };
type Action = "status" | "quote" | "submit";

function validQuote(view?: QualityView): view is QualityView & { quoteKey: string; amountMicrocredits: number } {
    return view?.status === "quoted" && !!view.reviewId && !!view.quoteKey && typeof view.estimated === "boolean" && Number.isSafeInteger(view.amountMicrocredits) && view.amountMicrocredits! >= 0 && Date.parse(view.expiresAt ?? "") > Date.now();
}

export function BatchQualityReview(props: Props) {
    const [open, setOpen] = useState(false);
    const { projectId, activeRoundId, projectRevision, items, disabled } = props;
    if (items.length < 2) return null;
    const key = JSON.stringify([
        getActiveUserScope(),
        projectId,
        projectRevision,
        activeRoundId,
        items.map(({ image, assetId, resourceId, deliverableId, outputIndex, selectionRevision, sourceResourceId }) => [
            image.roundId,
            image.id,
            image.taskId,
            image.skuId,
            image.language,
            assetId,
            resourceId,
            deliverableId,
            outputIndex,
            selectionRevision,
            sourceResourceId,
        ]),
    ]);
    return (
        <>
            <Button disabled={disabled || !projectId} onClick={() => setOpen(true)}>
                批量质检
            </Button>
            {open && !disabled && <QualityDialog key={key} {...props} close={() => setOpen(false)} />}
        </>
    );
}

function QualityDialog({ projectId, activeRoundId, items, projectRevision, close }: Props & { close: () => void }) {
    const [mode, setMode] = useState<QualityMode>("standard");
    const [rows, setRows] = useState<Receipt[]>([]);
    const [phase, setPhase] = useState<Action>();
    const [message, setMessage] = useState("");
    const [quoteId, setQuoteId] = useState("");
    const [unconfirmed, setUnconfirmed] = useState<Submission>();
    const [queueId, setQueueId] = useState("");
    const [page, setPage] = useState(1);
    const pageStart = (page - 1) * pageSize;
    const list = useRef<HTMLOListElement>(null);
    const [historyOpen, setHistoryOpen] = useState(false);
    const active = useRef<AbortController | null>(null);
    const publish = useQualityPublisher(projectRevision);
    const client = useQueryClient();
    const scope = getActiveUserScope();
    const refreshGallery = useCallback(() => {
        if (getActiveUserScope() === scope) void client.invalidateQueries({ queryKey: ["ecommerce-quality", scope, projectId] });
    }, [client, scope, projectId]);

    const targets: QualityTarget[] = items.map(({ image, outputIndex, deliverableId, selectionRevision, sourceResourceId }) => ({
        roundId: image.roundId || activeRoundId || "",
        imageId: image.id,
        taskId: image.taskId || "",
        outputIndex: outputIndex ?? 0,
        deliverableId,
        selectionRevision,
        sourceResourceId,
        mode,
    }));
    const invalid =
        items.length > 500
            ? "单次最多质检 500 张，请分批选择。"
            : items.some((item, i) => !item.resourceId || !item.assetId || !targets[i].taskId || !targets[i].imageId || !Number.isSafeInteger(targets[i].outputIndex) || targets[i].outputIndex < 0) ||
                new Set(targets.map((t) => JSON.stringify(t))).size !== targets.length
              ? "部分作品缺少成品或版本信息，或图位重复，请重新选择。"
              : "";
    const ready = rows.flatMap(({ view }, i) => (validQuote(view) ? [{ index: i, view }] : []));
    const total = ready.reduce((sum, row) => sum + row.view.amountMicrocredits, 0);
    const pending = rows.some((row) => qualityPending(row.view));
    const expired = rows.some(({ view }) => view?.status === "quoted" && !validQuote(view));
    const blocked = rows.some((row) => row.error);
    const canSubmit = !!quoteId && rows.length === targets.length && ready.length > 0 && Number.isSafeInteger(total) && !pending && !expired && !blocked;
    const busy = !!phase;

    // Only read/quote operations run in the page. Closing it cannot cancel an admitted queue.
    async function readRows(action: "status" | "quote") {
        if (active.current || invalid || unconfirmed) return;
        const controller = new AbortController();
        const { signal } = controller;
        active.current = controller;
        setPhase(action);
        setMessage("");
        setQuoteId("");
        setRows(targets.map(() => ({ quoting: action === "quote" })));
        if (action === "quote") setPage(1);
        try {
            const owner = captureUserSession();
            let cursor = 0;
            const update = (index: number, value: Receipt) => {
                if (!signal.aborted)
                    setRows((current) => {
                        const next = [...current];
                        next[index] = value;
                        return next;
                    });
            };
            async function readNext() {
                while (!signal.aborted && cursor < targets.length) {
                    const index = cursor++;
                    const target = targets[index];
                    const previous = rows[index]?.view;
                    const quoting = action === "quote" && !qualityPending(previous) && previous?.status !== "succeeded";
                    try {
                        assertCurrentUserSession(owner);
                        const view = await requestCommerceQuality(projectId, target, { action: quoting ? "quote" : "status" }, signal);
                        if (signal.aborted) return;
                        assertCurrentUserSession(owner);
                        if (view.inputs?.[0]?.resourceId && view.inputs[0].resourceId !== items[index].resourceId) throw new Error("作品版本有变化，请重新选择");
                        if (view.status === "quoted" && (!view.reviewId || view.inputs?.[0]?.role !== "result" || view.inputs[0].resourceId !== items[index].resourceId)) throw new Error("检查报价缺少有效回执或成品不匹配，请重新核对。");
                        update(index, { view });
                        publish(projectId, target, view, items[index].assetId);
                    } catch (error) {
                        if (signal.aborted) return;
                        update(index, { error: qualityError(error) });
                    }
                }
            }
            await Promise.all([readNext(), readNext()]);
            assertCurrentUserSession(owner);
            if (!signal.aborted && action === "quote") setQuoteId(createClientUUID());
        } catch (error) {
            if (!signal.aborted) setMessage(qualityError(error));
        } finally {
            if (active.current === controller) {
                active.current = null;
                setPhase(undefined);
            }
        }
    }

    async function submit() {
        if (active.current || invalid || (!unconfirmed && !canSubmit)) return;
        if (!unconfirmed && !ready.every(({ view }) => validQuote(view))) {
            setQuoteId("");
            setMessage("报价已到期，请重新核价。");
            return;
        }
        const request: Submission = unconfirmed ?? {
            kind: "quality",
            name: "商品成图质检 · " + ready.length + " 项",
            idempotencyKey: quoteId,
            items: ready.map(({ index, view }) => ({ quality: { ...targets[index], projectId, quoteKey: view.quoteKey } })).sort((a, b) => (a.quality.quoteKey < b.quality.quoteKey ? -1 : a.quality.quoteKey > b.quality.quoteKey ? 1 : 0)),
            maxChargeMicrocredits: total,
        };
        const controller = new AbortController();
        const { signal } = controller;
        active.current = controller;
        setPhase("submit");
        setMessage("");
        setQuoteId("");
        try {
            const owner = captureUserSession();
            const queue = await createCommerceQueue(request, signal);
            if (signal.aborted) return;
            assertCurrentUserSession(owner);
            if (queue.kind !== "quality" || !queue.id) throw new Error("未收到匹配的质检批次编号");
            setUnconfirmed(undefined);
            setHistoryOpen(false);
            setQueueId(queue.id);
            refreshGallery();
        } catch (error) {
            if (signal.aborted || scope !== getActiveUserScope()) return;
            const rejected = error instanceof ApiError && error.details?.taskCreated !== true && [400, 401, 403, 404, 409, 413, 422, 429].includes(error.status ?? 0);
            // A transport failure may have followed a successful admission. Replay the exact same approved body only.
            setUnconfirmed(rejected ? undefined : request);
            setMessage((rejected ? "未能确认本批次，请核对进度与费用。" : "提交回执待核对，请查看历史或核对原提交。") + qualityError(error));
        } finally {
            if (active.current === controller) {
                active.current = null;
                setPhase(undefined);
            }
        }
    }

    useEffect(() => {
        void readRows("status");
        return () => {
            active.current?.abort();
            active.current = null;
        };
    }, [mode]);
    useEffect(() => {
        if (!quoteId) return;
        const dates = rows.flatMap(({ view }) => (view?.status === "quoted" ? [Date.parse(view.expiresAt ?? "")] : []));
        if (!dates.length) return;
        const timer = setTimeout(
            () => {
                setQuoteId("");
                setMessage("报价已到期，请重新核价。");
            },
            Math.max(0, Math.min(...dates) - Date.now()),
        );
        return () => clearTimeout(timer);
    }, [quoteId, rows]);

    if (queueId)
        return (
            <AppModal open centered title="批量质检进度" width="min(840px, calc(100vw - 24px))" footer={null} onCancel={close}>
                <p>关闭页面后后台继续处理。可在批量生产的「策划和质检」中查看进度。</p>
                <CommerceQueueMonitor queueId={queueId} kind="quality" onRefresh={refreshGallery} />
                <Button
                    onClick={() => {
                        setQueueId("");
                        void readRows("status");
                    }}
                >
                    返回作品清单
                </Button>
            </AppModal>
        );

    return (
        <AppModal open centered title={`批量质检 · ${items.length} 张`} width="min(720px, calc(100vw - 24px))" footer={null} onCancel={close}>
            <section className="ecs-quality-batch" aria-label="商品视觉质检">
                <header>
                    <SegmentedControl<QualityMode>
                        value={mode}
                        size="sm"
                        disabled={busy || !!unconfirmed}
                        options={[
                            { value: "standard", label: "标准检查" },
                            { value: "deep", label: "深度检查" },
                        ]}
                        ariaLabel="检查方式"
                        onChange={(value) => {
                            setRows([]);
                            setQuoteId("");
                            setMode(value);
                        }}
                    />
                    <span>
                        {phase === "quote" || phase === "status"
                            ? (phase === "quote" ? "核价" : "查询") + " " + rows.filter((row) => row.error || row.view).length + " / " + items.length
                            : rows.filter((row) => row.view?.status === "succeeded").length + " 份报告 · 已有结果不重复计费"}
                    </span>
                </header>
                <p>
                    {mode === "deep" ? "加强包装文字与零部件复核。" : "对照商品原图、SKU 与参考图。"}
                    {items.length > pageSize ? "核价及提交涵盖所有分页的已选作品。" : ""}确认后由后台按报价处理，关闭页面仍会继续。可在批量生产的「策划和质检」中暂停或恢复。
                </p>
                {items.length > pageSize && (
                    <Pagination
                        size="small"
                        current={page}
                        total={items.length}
                        pageSize={pageSize}
                        showSizeChanger={false}
                        showLessItems
                        simple
                        onChange={(next) => {
                            setPage(next);
                            if (list.current) list.current.scrollTop = 0;
                        }}
                    />
                )}
                <ol ref={list}>
                    {items.slice(pageStart, pageStart + pageSize).map(({ image, resourceId, deliverableId }, offset) => {
                        const i = pageStart + offset;
                        const row = rows[i];
                        const view = row?.view;
                        const version = (image.versions?.findIndex((item) => item.taskId === image.taskId) ?? -1) + 1;
                        const label = row?.error || (row?.quoting ? "正在核价" : !view ? "读取中" : view.status === "quoted" && !validQuote(view) ? "请重新核价" : qualityStatusText(view));
                        return (
                            <li key={i}>
                                <div className="ecs-quality-batch-thumb">{resourceId && <CachedResourceImage storageKey={resourceStorageKey(resourceId)} variant="thumbnail" alt="" />}</div>
                                <div>
                                    <strong>
                                        {i + 1}. {image.goal || image.theme || "商品图"}
                                    </strong>
                                    <small>
                                        {image.roundId ? "历史" : "本轮"} · 版本 {version || 1}
                                        {deliverableId ? " · 排版成品" : ""}
                                        {view?.model && ` · ${view.model}`}
                                    </small>
                                </div>
                                <div data-error={!!row?.error}>
                                    <span>{label}</span>
                                    {view?.status === "quoted" && validQuote(view) ? (
                                        <small>
                                            {view.estimated ? "预估" : "报价"} {qualityAmount(view.amountMicrocredits)} 积分
                                        </small>
                                    ) : view?.actualMicrocredits != null ? (
                                        <small>实扣 {qualityAmount(view.actualMicrocredits)} 积分</small>
                                    ) : view?.message ? (
                                        <small>{view.message}</small>
                                    ) : null}
                                </div>
                            </li>
                        );
                    })}
                </ol>
                {(invalid || message || blocked) && <p role="alert">{invalid || message || "部分作品的回执未读取成功，请刷新进度。"}</p>}
                <footer>
                    <span aria-live="polite">
                        {phase === "submit"
                            ? "正在核对批次回执…"
                            : unconfirmed
                              ? "仅使用原授权核对，避免重复下单"
                              : pending
                                ? "已有任务执行中，请刷新进度"
                                : canSubmit
                                  ? "本次最多扣除 " + qualityAmount(total) + " 积分，以实际结算为准"
                                  : "核价和查询进度均不扣费"}
                    </span>
                    {unconfirmed ? (
                        <Button loading={phase === "submit"} disabled={busy} onClick={() => void submit()}>
                            核对原提交
                        </Button>
                    ) : (
                        <>
                            <Button loading={phase === "status"} disabled={busy || !!invalid} onClick={() => void readRows("status")}>
                                刷新进度
                            </Button>
                            <Button type={canSubmit ? "default" : "primary"} disabled={busy || !!invalid || pending || blocked} loading={phase === "quote"} onClick={() => void readRows("quote")}>
                                {quoteId ? "重新核价" : "批量核价"}
                            </Button>
                            {(canSubmit || phase === "submit") && (
                                <Button type="primary" loading={phase === "submit"} disabled={busy} onClick={() => void submit()}>
                                    确认检查 {ready.length} 张
                                </Button>
                            )}
                        </>
                    )}
                </footer>
                <details className="ecs-quality-queue-history" open={historyOpen} onToggle={(event) => setHistoryOpen(event.currentTarget.open)}>
                    <summary>最近的质检批次</summary>
                    {historyOpen && <CommerceQueueHistory kind="quality" />}
                </details>
            </section>
        </AppModal>
    );
}
